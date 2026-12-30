"""auth 登录、刷新、登出单元测试。"""

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.core.security import hash_password
from app.modules.auth import service
from app.modules.auth.schemas import LoginRequest
from app.modules.tenants.models import Tenant
from app.modules.users.models import User


async def _seed_user(
    db: AsyncSession,
    email: str = "a@b.com",
    phone: str | None = None,
    password: str = "pass123",
) -> User:
    # 建一个测试租户
    tenant = Tenant(name="测试租户", slug="test-slug")
    db.add(tenant)
    await db.flush()

    # 建一个测试用户，手机号可选
    user = User(
        tenant_id=tenant.id,
        email=email,
        phone=phone,
        password_hash=hash_password(password),
        name="张三",
        status="active",
    )
    db.add(user)
    await db.flush()
    return user


async def test_login_success(db_session: AsyncSession) -> None:
    user = await _seed_user(db_session)
    resp = await service.login(db_session, LoginRequest(account="a@b.com", password="pass123"))

    assert resp.access_token
    assert resp.refresh_token
    assert resp.tenant_id == user.tenant_id
    assert resp.user_id == user.id
    assert resp.token_type == "bearer"
    # 登录响应带租户名称，供桌面端侧栏与聊天页展示
    assert resp.tenant_name == "测试租户"


async def test_login_by_phone(db_session: AsyncSession) -> None:
    # 手机号登录：用手机号作为 account，应能正常登录
    user = await _seed_user(db_session, phone="13800000000")
    resp = await service.login(
        db_session, LoginRequest(account="13800000000", password="pass123")
    )

    assert resp.access_token
    assert resp.user_id == user.id


async def test_login_wrong_password(db_session: AsyncSession) -> None:
    await _seed_user(db_session)
    with pytest.raises(AppError) as exc_info:
        await service.login(db_session, LoginRequest(account="a@b.com", password="wrong"))
    assert exc_info.value.code == "INVALID_CREDENTIALS"


async def test_login_unknown_account(db_session: AsyncSession) -> None:
    await _seed_user(db_session)
    with pytest.raises(AppError):
        await service.login(db_session, LoginRequest(account="no@body.com", password="pass123"))


async def test_refresh_rotates_token(db_session: AsyncSession) -> None:
    await _seed_user(db_session)
    first = await service.login(db_session, LoginRequest(account="a@b.com", password="pass123"))

    second = await service.refresh(db_session, first.refresh_token)
    assert second.access_token
    assert second.user_id == first.user_id

    # 旋转后旧 refresh token 应失效
    with pytest.raises(AppError):
        await service.refresh(db_session, first.refresh_token)


async def test_logout_revokes_token(db_session: AsyncSession) -> None:
    await _seed_user(db_session)
    resp = await service.login(db_session, LoginRequest(account="a@b.com", password="pass123"))

    await service.logout(db_session, resp.refresh_token)

    with pytest.raises(AppError):
        await service.refresh(db_session, resp.refresh_token)


async def test_login_disabled_account(db_session: AsyncSession) -> None:
    user = await _seed_user(db_session)
    user.status = "disabled"
    await db_session.flush()

    with pytest.raises(AppError) as exc_info:
        await service.login(db_session, LoginRequest(account="a@b.com", password="pass123"))
    assert exc_info.value.code == "ACCOUNT_DISABLED"
