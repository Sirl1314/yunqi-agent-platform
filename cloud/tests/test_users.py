"""users 个人资料查看与更新单元测试。"""

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.core.security import hash_password
from app.modules.tenants.models import Tenant
from app.modules.users import service
from app.modules.users.models import User
from app.modules.users.schemas import UpdateProfileRequest


async def _seed_user(
    db: AsyncSession,
    phone: str | None = "13800000000",
    email: str | None = None,
    name: str = "张三",
) -> User:
    # 建一个测试租户
    tenant = Tenant(name="测试租户", slug="test-users-slug")
    db.add(tenant)
    await db.flush()

    # 建一个测试用户
    user = User(
        tenant_id=tenant.id,
        email=email,
        phone=phone,
        password_hash=hash_password("pass123"),
        name=name,
        status="active",
    )
    db.add(user)
    await db.flush()
    return user


async def test_get_me_by_phone(db_session: AsyncSession) -> None:
    # 手机号用户：account 返回手机号
    user = await _seed_user(db_session)
    profile = await service.get_me(db_session, user.id, user.tenant_id)

    assert profile.user_id == user.id
    assert profile.account == "13800000000"
    assert profile.name == "张三"
    assert profile.has_email is False
    # 资料接口带租户名称，和登录响应同源
    assert profile.tenant_name == "测试租户"


async def test_get_me_by_email(db_session: AsyncSession) -> None:
    # 邮箱用户：account 返回邮箱
    user = await _seed_user(db_session, phone=None, email="a@b.com")
    profile = await service.get_me(db_session, user.id, user.tenant_id)

    assert profile.account == "a@b.com"
    assert profile.has_email is True


async def test_get_me_cross_tenant_404(db_session: AsyncSession) -> None:
    # 用别的 tenant_id 查询应查不到，防跨租户越权
    user = await _seed_user(db_session)
    with pytest.raises(AppError) as exc_info:
        await service.get_me(db_session, user.id, "other-tenant")
    assert exc_info.value.code == "USER_NOT_FOUND"


async def test_update_me(db_session: AsyncSession) -> None:
    # 改昵称后应立即生效并落库
    user = await _seed_user(db_session)
    profile = await service.update_me(
        db_session, user.id, user.tenant_id, UpdateProfileRequest(name="新昵称")
    )
    assert profile.name == "新昵称"

    # 再查一次确认已持久化
    again = await service.get_me(db_session, user.id, user.tenant_id)
    assert again.name == "新昵称"
