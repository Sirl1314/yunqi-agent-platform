"""audit 审计日志测试：登录/登出留痕、账号脱敏、租户过滤。"""

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.core.security import hash_password
from app.modules.audit import service as audit_service
from app.modules.audit.models import AuditLog
from app.modules.auth import service as auth_service
from app.modules.auth.schemas import LoginRequest
from app.modules.tenants.models import Tenant
from app.modules.users.models import User


async def _seed_user(db: AsyncSession, email: str = "a@b.com", slug: str = "t") -> User:
    """建一个测试租户和用户。"""
    tenant = Tenant(name=slug, slug=slug)
    db.add(tenant)
    await db.flush()
    user = User(
        tenant_id=tenant.id,
        email=email,
        password_hash=hash_password("pass123"),
        name="用户",
        status="active",
    )
    db.add(user)
    await db.flush()
    return user


async def _actions(db: AsyncSession) -> list[str]:
    result = await db.execute(select(AuditLog.action).order_by(AuditLog.created_at))
    return list(result.scalars().all())


async def test_login_writes_audit(db_session: AsyncSession) -> None:
    user = await _seed_user(db_session)
    await auth_service.login(db_session, LoginRequest(account="a@b.com", password="pass123"))
    assert "auth.login" in await _actions(db_session)


async def test_login_failed_writes_masked_audit(db_session: AsyncSession) -> None:
    """登录失败也留痕，且账号已脱敏，不落原始账号。"""
    await _seed_user(db_session)
    with pytest.raises(AppError):
        await auth_service.login(db_session, LoginRequest(account="a@b.com", password="wrong"))

    result = await db_session.execute(
        select(AuditLog).where(AuditLog.action == "auth.login_failed")
    )
    log = result.scalar_one()
    assert "***" in log.detail["account"]
    assert "a@b.com" not in log.detail["account"]


async def test_logout_writes_audit(db_session: AsyncSession) -> None:
    await _seed_user(db_session)
    resp = await auth_service.login(db_session, LoginRequest(account="a@b.com", password="pass123"))
    await auth_service.logout(db_session, resp.refresh_token)
    assert "auth.logout" in await _actions(db_session)


async def test_list_logs_tenant_filter(db_session: AsyncSession) -> None:
    """审计列表按租户隔离，租户 2 看不到租户 1 的日志。"""
    user1 = await _seed_user(db_session, email="a@b.com", slug="t1")
    user2 = await _seed_user(db_session, email="c@d.com", slug="t2")
    await audit_service.record(
        db_session, action="test.event", tenant_id=user1.tenant_id, user_id=user1.id
    )

    logs1 = await audit_service.list_logs(db_session, tenant_id=user1.tenant_id)
    logs2 = await audit_service.list_logs(db_session, tenant_id=user2.tenant_id)
    assert any(log.action == "test.event" for log in logs1)
    assert all(log.action != "test.event" for log in logs2)


async def test_audit_hash_chain_verify_and_tamper_detection(db_session: AsyncSession) -> None:
    """阶段 9：审计日志按租户串成哈希链，篡改任一条记录后校验能定位断点。"""
    user = await _seed_user(db_session, email="chain@b.com", slug="chain")
    # 连续写三条审计，验证链首尾相接
    await audit_service.record(
        db_session,
        action="test.chain.1",
        tenant_id=user.tenant_id,
        user_id=user.id,
        detail={"step": 1, "中文": "一"},
    )
    await audit_service.record(
        db_session,
        action="test.chain.2",
        tenant_id=user.tenant_id,
        user_id=user.id,
        detail={"step": 2},
    )
    await audit_service.record(
        db_session,
        action="test.chain.3",
        tenant_id=user.tenant_id,
        user_id=user.id,
        detail={"step": 3},
    )
    # 正常链校验通过
    result = await audit_service.verify_chain(db_session, tenant_id=user.tenant_id)
    assert result["valid"] is True
    assert result["checked"] >= 3
    # 查出三条链日志，确认前后哈希相接
    rows = (
        await db_session.execute(
            select(AuditLog)
            .where(AuditLog.tenant_id == user.tenant_id, AuditLog.entry_hash != "")
            .order_by(AuditLog.created_at.asc())
        )
    ).scalars().all()
    assert len([row for row in rows if row.action.startswith("test.chain.")]) == 3
    assert rows[1].prev_hash == rows[0].entry_hash
    assert rows[2].prev_hash == rows[1].entry_hash
    # 篡改第一条的元数据，不重新计算哈希
    first = next(row for row in rows if row.action == "test.chain.1")
    first.detail = {"step": 999}
    await db_session.flush()
    # 校验必须失败并指出被篡改的记录 ID
    tampered = await audit_service.verify_chain(db_session, tenant_id=user.tenant_id)
    assert tampered["valid"] is False
    assert tampered["broken_id"] == first.id
