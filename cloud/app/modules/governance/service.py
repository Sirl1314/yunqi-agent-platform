"""企业治理业务：集中策略、审计导出、脱敏、成本告警与留存摘要。"""

import csv
import io
import json
from datetime import datetime, timedelta, timezone

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.audit import repository as audit_repo
from app.modules.audit import service as audit_service
from app.modules.audit.models import AuditLog
from app.modules.governance import repository as gov_repo
from app.modules.governance.models import TenantGovernancePolicy
from app.modules.governance.redaction import redact_value
from app.modules.governance.schemas import (
    GovernanceOverviewView,
    GovernancePolicyUpdate,
    GovernancePolicyView,
    RetentionSummaryView,
)
from app.modules.usage import service as usage_service

# 默认治理策略常量（集中配置，不散落魔法数字）
DEFAULT_RETENTION_DAYS = 180
DEFAULT_AUDIT_EXPORT_MAX_ROWS = 5000
DEFAULT_COST_ALERT_THRESHOLD_RATIO = 80
# 成本告警等级
ALERT_NORMAL = "normal"
ALERT_WARNING = "warning"
ALERT_EXCEEDED = "exceeded"


def _policy_to_view(tenant_id: str, policy: TenantGovernancePolicy | None) -> GovernancePolicyView:
    """把策略行或默认值转换为视图。"""
    if policy is None:
        return GovernancePolicyView(
            tenant_id=tenant_id,
            retention_days=DEFAULT_RETENTION_DAYS,
            audit_export_max_rows=DEFAULT_AUDIT_EXPORT_MAX_ROWS,
            redaction_enabled=True,
            cost_alert_threshold_ratio=DEFAULT_COST_ALERT_THRESHOLD_RATIO,
            updated_by=None,
            updated_at=None,
        )
    return GovernancePolicyView.model_validate(policy)


async def get_policy_view(db: AsyncSession, *, tenant_id: str) -> GovernancePolicyView:
    """查询租户治理策略（未配置返回默认值，不产生脏写）。"""
    policy = await gov_repo.get_policy(db, tenant_id=tenant_id)
    return _policy_to_view(tenant_id, policy)


async def update_policy(
    db: AsyncSession, *, tenant_id: str, user_id: str | None, payload: GovernancePolicyUpdate
) -> GovernancePolicyView:
    """更新租户治理策略并写审计记录。"""
    policy = await gov_repo.get_policy(db, tenant_id=tenant_id)
    if policy is None:
        policy = TenantGovernancePolicy(tenant_id=tenant_id)
        policy.retention_days = payload.retention_days
        policy.audit_export_max_rows = payload.audit_export_max_rows
        policy.redaction_enabled = payload.redaction_enabled
        policy.cost_alert_threshold_ratio = payload.cost_alert_threshold_ratio
        policy.updated_by = user_id
        await gov_repo.create_policy(db, policy=policy)
    else:
        policy.retention_days = payload.retention_days
        policy.audit_export_max_rows = payload.audit_export_max_rows
        policy.redaction_enabled = payload.redaction_enabled
        policy.cost_alert_threshold_ratio = payload.cost_alert_threshold_ratio
        policy.updated_by = user_id
        await db.flush()
    await audit_service.record(
        db,
        action="governance.policy.update",
        tenant_id=tenant_id,
        user_id=user_id,
        detail={
            "retention_days": payload.retention_days,
            "audit_export_max_rows": payload.audit_export_max_rows,
            "redaction_enabled": payload.redaction_enabled,
            "cost_alert_threshold_ratio": payload.cost_alert_threshold_ratio,
        },
    )
    return _policy_to_view(tenant_id, policy)


async def _audit_stats(db: AsyncSession, *, tenant_id: str, retention_days: int) -> tuple[int, int, datetime | None]:
    """统计租户审计日志总数、超过留存期的数量与最早时间。"""
    total = await db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.tenant_id == tenant_id)) or 0
    oldest = await db.scalar(select(func.min(AuditLog.created_at)).where(AuditLog.tenant_id == tenant_id))
    cutoff = datetime.now(timezone.utc) - timedelta(days=retention_days)
    expired = await db.scalar(
        select(func.count())
        .select_from(AuditLog)
        .where(AuditLog.tenant_id == tenant_id, AuditLog.created_at < cutoff)
    ) or 0
    return int(expired), int(total), oldest


async def get_retention_summary(db: AsyncSession, *, tenant_id: str) -> RetentionSummaryView:
    """查询留存摘要：只统计过期数量，不破坏审计哈希链。"""
    policy = await get_policy_view(db, tenant_id=tenant_id)
    expired, total, oldest = await _audit_stats(
        db, tenant_id=tenant_id, retention_days=policy.retention_days
    )
    return RetentionSummaryView(
        retention_days=policy.retention_days,
        expired_logs=expired,
        total_logs=total,
        oldest_log_at=oldest,
    )


async def get_overview(db: AsyncSession, *, tenant_id: str) -> GovernanceOverviewView:
    """汇总策略、成本告警与留存摘要。"""
    policy = await get_policy_view(db, tenant_id=tenant_id)
    # 为租户内所有正常状态账号补齐账号级试用发放
    await usage_service.ensure_tenant_trial_grants(db, tenant_id)
    # 汇总所有账号级流水得到租户级用量，避免旧版单条租户发放被重复计算
    balance = await usage_service.get_tenant_balance(db, tenant_id)
    consumed = int(balance.consumed)
    granted = int(balance.granted)
    percent = 100 if granted <= 0 and consumed > 0 else (int(consumed * 100 / granted) if granted > 0 else 0)
    if consumed >= granted and granted > 0 or percent >= 100:
        alert_level = ALERT_EXCEEDED
    elif percent >= policy.cost_alert_threshold_ratio:
        alert_level = ALERT_WARNING
    else:
        alert_level = ALERT_NORMAL
    expired, total, oldest = await _audit_stats(
        db, tenant_id=tenant_id, retention_days=policy.retention_days
    )
    return GovernanceOverviewView(
        policy=policy,
        consumed_tokens=consumed,
        granted_tokens=granted,
        usage_percent=percent,
        alert_level=alert_level,
        alert_threshold_ratio=policy.cost_alert_threshold_ratio,
        expired_audit_logs=expired,
        total_audit_logs=total,
        oldest_audit_at=oldest,
    )


async def export_audit_logs(
    db: AsyncSession, *, tenant_id: str, user_id: str | None, fmt: str = "csv"
) -> tuple[str, str, int, bool, str]:
    """按租户导出审计日志，强制脱敏后返回 (内容, 文件名, 行数, 是否截断, media_type)。"""
    policy = await get_policy_view(db, tenant_id=tenant_id)
    stmt = (
        select(AuditLog)
        .where(AuditLog.tenant_id == tenant_id)
        .order_by(AuditLog.created_at.desc())
        .limit(policy.audit_export_max_rows + 1)
    )
    rows = list((await db.execute(stmt)).scalars().all())
    truncated = len(rows) > policy.audit_export_max_rows
    rows = rows[: policy.audit_export_max_rows]
    normalized = fmt.lower()
    if normalized not in {"csv", "jsonl"}:
        raise ValueError("仅支持 csv 或 jsonl 导出格式")
    buffer = io.StringIO()
    if normalized == "jsonl":
        for row in rows:
            record = {
                "id": row.id,
                "created_at": row.created_at.isoformat() if row.created_at else None,
                "user_id": row.user_id,
                "action": row.action,
                "detail": redact_value(row.detail),
                "prev_hash": row.prev_hash,
                "entry_hash": row.entry_hash,
            }
            buffer.write(json.dumps(record, ensure_ascii=False, default=str) + "\n")
        media_type = "application/x-ndjson; charset=utf-8"
        filename = f"audit-{tenant_id}.jsonl"
    else:
        writer = csv.writer(buffer)
        writer.writerow(["id", "created_at", "user_id", "action", "detail", "prev_hash", "entry_hash"])
        for row in rows:
            detail = json.dumps(redact_value(row.detail), ensure_ascii=False, default=str)
            writer.writerow(
                [
                    row.id,
                    row.created_at.isoformat() if row.created_at else "",
                    row.user_id or "",
                    row.action,
                    detail,
                    row.prev_hash,
                    row.entry_hash,
                ]
            )
        media_type = "text/csv; charset=utf-8"
        filename = f"audit-{tenant_id}.csv"
    await audit_service.record(
        db,
        action="audit.export",
        tenant_id=tenant_id,
        user_id=user_id,
        detail={"format": normalized, "rows": len(rows), "truncated": truncated},
    )
    return buffer.getvalue(), filename, len(rows), truncated, media_type