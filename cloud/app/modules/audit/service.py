"""audit 业务规则：写日志、查日志。"""

from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.audit import repository as audit_repo
from app.modules.audit.schemas import AuditLogView


async def record(
    db: AsyncSession,
    *,
    action: str,
    tenant_id: str | None = None,
    user_id: str | None = None,
    detail: dict[str, Any] | None = None,
) -> AuditLogView:
    """写入一条审计日志，返回视图。"""
    # 阶段 18A：按租户治理策略在写入前对敏感数据脱敏，哈希基于脱敏后的元数据计算
    stored_detail = detail
    if detail is not None:
        try:
            # 惰性导入避免 audit 与 governance 模块循环依赖
            from app.modules.governance import repository as gov_repo

            policy = await gov_repo.get_policy(db, tenant_id=tenant_id) if tenant_id else None
            if policy is None or policy.redaction_enabled:
                from app.modules.governance.redaction import redact_value

                stored_detail = redact_value(detail)
        except Exception:
            # 策略读取异常时默认启用脱敏，避免敏感信息裸奔
            from app.modules.governance.redaction import redact_value

            stored_detail = redact_value(detail)
    log = await audit_repo.create_log(
        db, action=action, tenant_id=tenant_id, user_id=user_id, detail=stored_detail
    )
    return AuditLogView.model_validate(log)


def verify_chain_rows(
    logs: list[Any],
) -> dict[str, Any]:
    """校验按时间正序排列的审计日志哈希链，返回校验摘要。"""
    # 期望的上一条哈希，链从空串开始
    expected_prev = ""
    # 已校验的带哈希日志数
    checked = 0
    # 历史空哈希日志数（迁移前写入，跳过但计数）
    legacy = 0
    # 逐条校验
    for log in logs:
        # 空哈希视为迁移前历史日志，不参与校验
        if not log.entry_hash:
            legacy += 1
            continue
        # 重新计算当前记录的哈希
        computed = audit_repo.compute_entry_hash(
            prev_hash=log.prev_hash,
            action=log.action,
            tenant_id=log.tenant_id,
            user_id=log.user_id,
            detail=log.detail,
            created_at=log.created_at,
        )
        # 前向哈希不匹配或自身哈希被改动都视为链断裂
        if log.prev_hash != expected_prev or computed != log.entry_hash:
            return {
                "valid": False,
                "checked": checked,
                "legacy": legacy,
                "broken_id": log.id,
                "message": f"审计哈希链在第 {checked + 1} 条带哈希记录处断裂",
            }
        # 更新期望的上一条哈希
        expected_prev = log.entry_hash
        # 校验数量加一
        checked += 1
    # 全部通过
    return {
        "valid": True,
        "checked": checked,
        "legacy": legacy,
        "broken_id": None,
        "message": f"审计哈希链校验通过，共校验 {checked} 条记录",
    }


async def verify_chain(db: AsyncSession, *, tenant_id: str | None) -> dict[str, Any]:
    """校验指定租户范围的审计日志哈希链。"""
    # 按正序取出全部日志
    logs = await audit_repo.list_all_for_verify(db, tenant_id=tenant_id)
    # 复用纯校验函数
    return verify_chain_rows(logs)


async def list_logs(
    db: AsyncSession, *, tenant_id: str | None, limit: int = 100, offset: int = 0
) -> list[AuditLogView]:
    """列出审计日志，按租户隔离。"""
    logs = await audit_repo.list_logs(db, tenant_id=tenant_id, limit=limit, offset=offset)
    return [AuditLogView.model_validate(log) for log in logs]
