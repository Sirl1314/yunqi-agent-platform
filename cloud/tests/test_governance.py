"""阶段 18A 企业治理测试：脱敏、策略集中管理、审计导出、成本告警与留存摘要。"""

from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import hash_password
from app.modules.audit import service as audit_service
from app.modules.audit.models import AuditLog
from app.modules.governance import service as gov_service
from app.modules.governance.redaction import redact_text, redact_value
from app.modules.governance.schemas import GovernancePolicyUpdate
from app.modules.tenants.models import Tenant
from app.modules.usage.models import UsageLedger
from app.modules.users.models import User


async def _seed(db: AsyncSession, slug: str = "gov") -> User:
    """建测试租户与用户。"""
    tenant = Tenant(name=slug, slug=slug)
    db.add(tenant)
    await db.flush()
    user = User(
        tenant_id=tenant.id,
        email=f"{slug}@b.com",
        password_hash=hash_password("pass123"),
        name="管理员",
        status="active",
    )
    db.add(user)
    await db.flush()
    return user


def test_redaction_masks_secrets_and_pii() -> None:
    """敏感字段、手机号、邮箱、身份证与银行卡都应脱敏。"""
    raw = {
        "password": "p@ss",
        "api_key": "sk-123456",
        "nested": {"note": "联系 13812345678 或 a@b.com，身份证 110101199001011234"},
        "list": ["银行卡 6222021234567890123"],
        "normal": "普通文本",
    }
    redacted = redact_value(raw)
    assert redacted["password"] == "[已脱敏]"
    assert redacted["api_key"] == "[已脱敏]"
    assert "13812345678" not in redacted["nested"]["note"]
    assert "a@b.com" not in redacted["nested"]["note"]
    assert "110101199001011234" not in redacted["nested"]["note"]
    assert "6222021234567890123" not in redacted["list"][0]
    assert redacted["normal"] == "普通文本"
    assert redact_text("无敏感信息") == "无敏感信息"
    # 原对象不被修改
    assert raw["password"] == "p@ss"


async def test_audit_redacts_before_hash_and_chain_valid(db_session: AsyncSession) -> None:
    """审计写入前脱敏，且哈希链仍校验通过。"""
    user = await _seed(db_session, "redact")
    await audit_service.record(
        db_session,
        action="test.secret",
        tenant_id=user.tenant_id,
        user_id=user.id,
        detail={"token": "abc", "phone": "13812345678"},
    )
    log = (
        await db_session.execute(select(AuditLog).where(AuditLog.action == "test.secret"))
    ).scalar_one()
    assert log.detail["token"] == "[已脱敏]"
    assert "13812345678" not in str(log.detail)
    assert (await audit_service.verify_chain(db_session, tenant_id=user.tenant_id))["valid"] is True


async def test_policy_defaults_update_and_isolation(db_session: AsyncSession) -> None:
    """未配置返回默认策略；更新落库并写审计；其他租户互不影响。"""
    user1 = await _seed(db_session, "p1")
    user2 = await _seed(db_session, "p2")
    default = await gov_service.get_policy_view(db_session, tenant_id=user1.tenant_id)
    assert default.retention_days == 180
    assert default.redaction_enabled is True

    updated = await gov_service.update_policy(
        db_session,
        tenant_id=user1.tenant_id,
        user_id=user1.id,
        payload=GovernancePolicyUpdate(
            retention_days=90,
            audit_export_max_rows=1000,
            redaction_enabled=True,
            cost_alert_threshold_ratio=70,
        ),
    )
    assert updated.retention_days == 90
    assert updated.cost_alert_threshold_ratio == 70
    other = await gov_service.get_policy_view(db_session, tenant_id=user2.tenant_id)
    assert other.retention_days == 180
    logs = await audit_service.list_logs(db_session, tenant_id=user1.tenant_id)
    assert any(log.action == "governance.policy.update" for log in logs)


async def test_audit_export_tenant_isolated_and_redacted(db_session: AsyncSession) -> None:
    """审计导出只包含当前租户、强制脱敏，并记录导出审计。"""
    user1 = await _seed(db_session, "e1")
    user2 = await _seed(db_session, "e2")
    await audit_service.record(
        db_session, action="tenant1.event", tenant_id=user1.tenant_id, user_id=user1.id, detail={"phone": "13900001111"}
    )
    await audit_service.record(
        db_session, action="tenant2.event", tenant_id=user2.tenant_id, user_id=user2.id, detail={"ok": True}
    )
    content, filename, rows, truncated, media_type = await gov_service.export_audit_logs(
        db_session, tenant_id=user1.tenant_id, user_id=user1.id, fmt="csv"
    )
    assert filename.endswith(".csv")
    assert "text/csv" in media_type
    assert truncated is False
    assert rows >= 1
    assert "tenant1.event" in content
    assert "tenant2.event" not in content
    assert "13900001111" not in content
    logs = await audit_service.list_logs(db_session, tenant_id=user1.tenant_id)
    assert any(log.action == "audit.export" for log in logs)

    jsonl, _, _, _, _ = await gov_service.export_audit_logs(
        db_session, tenant_id=user1.tenant_id, user_id=user1.id, fmt="jsonl"
    )
    assert "tenant1.event" in jsonl
    assert "tenant2.event" not in jsonl


async def test_overview_cost_alert_and_retention(db_session: AsyncSession) -> None:
    """成本告警按阈值分级；留存摘要统计过期审计且不删除记录。"""
    user = await _seed(db_session, "alert")
    await gov_service.update_policy(
        db_session,
        tenant_id=user.tenant_id,
        user_id=user.id,
        payload=GovernancePolicyUpdate(
            retention_days=30,
            audit_export_max_rows=500,
            redaction_enabled=True,
            cost_alert_threshold_ratio=10,
        ),
    )
    # 先补一条消耗流水（试用额度 100000，消耗 20000 => 20%，超过 10% 阈值 => warning）
    db_session.add(
        UsageLedger(
            tenant_id=user.tenant_id,
            user_id=user.id,
            type="consume",
            amount=20000,
            meter="chat.tokens",
            idempotency_key="consume-alert-1",
        )
    )
    await db_session.flush()
    overview = await gov_service.get_overview(db_session, tenant_id=user.tenant_id)
    assert overview.usage_percent == 20
    assert overview.alert_level == gov_service.ALERT_WARNING
    assert overview.alert_threshold_ratio == 10

    # 再消耗 90000 => 超过额度 => exceeded
    db_session.add(
        UsageLedger(
            tenant_id=user.tenant_id,
            user_id=user.id,
            type="consume",
            amount=90000,
            meter="chat.tokens",
            idempotency_key="consume-alert-2",
        )
    )
    await db_session.flush()
    exceeded = await gov_service.get_overview(db_session, tenant_id=user.tenant_id)
    assert exceeded.alert_level == gov_service.ALERT_EXCEEDED

    # 写入一条 40 天前的旧审计，留存 30 天应统计为过期但不删除
    old_log = await audit_service.record(
        db_session, action="old.event", tenant_id=user.tenant_id, user_id=user.id, detail={"k": 1}
    )
    row = (await db_session.execute(select(AuditLog).where(AuditLog.id == old_log.id))).scalar_one()
    row.created_at = datetime.now(timezone.utc) - timedelta(days=40)
    await db_session.flush()
    summary = await gov_service.get_retention_summary(db_session, tenant_id=user.tenant_id)
    assert summary.expired_logs >= 1
    assert summary.total_logs >= 1
    still_exists = (await db_session.execute(select(AuditLog).where(AuditLog.id == old_log.id))).scalar_one_or_none()
    assert still_exists is not None