"""注册租户 + 管理员/用户两个固定角色测试。"""

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.main import app
from app.core.permissions import PERMISSION_DEFS, ROLE_ADMIN, ROLE_USER, TENANT_ADMIN_ROLE_PERMISSION_CODES, Permissions
from app.modules.auth import repository as auth_repo
from app.modules.auth import service
from app.modules.auth.models import Permission, Role, RolePermission, UserRole
from app.modules.auth.schemas import LoginRequest, RegisterRequest
from app.modules.tenants.models import Tenant
from app.modules.users.models import User


async def test_register_by_phone(db_session: AsyncSession) -> None:
    """手机号注册：建租户 + 管理员，邮箱为空。"""
    resp = await service.register(
        db_session,
        RegisterRequest(tenant_name="测试评估公司", account="13900000000", password="pass123456", name="老板"),
    )
    assert resp.access_token
    assert resp.name == "老板"
    # 登录响应里带上租户名称，供桌面端统一展示
    assert resp.tenant_name == "测试评估公司"

    user = (await db_session.execute(select(User).where(User.phone == "13900000000"))).scalar_one()
    assert user.email is None
    tenant = (await db_session.execute(select(Tenant).where(Tenant.id == user.tenant_id))).scalar_one()
    assert tenant.name == "测试评估公司"


async def test_register_by_email(db_session: AsyncSession) -> None:
    """邮箱注册：手机号为空。"""
    resp = await service.register(
        db_session,
        RegisterRequest(tenant_name="某公司", account="boss@acme.com", password="pass123456"),
    )
    assert resp.access_token
    user = (await db_session.execute(select(User).where(User.email == "boss@acme.com"))).scalar_one()
    assert user.phone is None


async def test_register_duplicate_account(db_session: AsyncSession) -> None:
    """账号（手机号）重复注册返回 409。"""
    await service.register(
        db_session,
        RegisterRequest(tenant_name="A公司", account="13900000000", password="pass123456"),
    )
    with pytest.raises(AppError) as exc_info:
        await service.register(
            db_session,
            RegisterRequest(tenant_name="B公司", account="13900000000", password="pass123456"),
        )
    assert exc_info.value.code == "ACCOUNT_EXISTS"


async def test_register_then_login(db_session: AsyncSession) -> None:
    """注册后能用同一账号密码登录。"""
    resp = await service.register(
        db_session,
        RegisterRequest(tenant_name="C公司", account="13700000000", password="pass123456"),
    )
    login = await service.login(
        db_session, LoginRequest(account="13700000000", password="pass123456")
    )
    assert login.tenant_id == resp.tenant_id
    assert login.user_id == resp.user_id


async def test_register_binds_tenant_admin_permissions(db_session: AsyncSession) -> None:
    """阶段 21G：注册租户管理员只绑租户层管理权限，platform.* 只属于平台租户账号。"""
    # 先建两个自定义权限点，模拟库内已有历史权限点
    db_session.add_all(
        [Permission(code="a.run", description="a"), Permission(code="b.manage", description="b")]
    )
    await db_session.flush()

    resp = await service.register(
        db_session,
        RegisterRequest(tenant_name="D公司", account="13600000000", password="pass123456"),
    )
    perms = await auth_repo.get_user_permissions(
        db_session, user_id=resp.user_id, tenant_id=resp.tenant_id
    )
    # 只绑租户管理员集合；自定义点与 platform.* 都不在集合内，不会绑上
    assert perms == set(TENANT_ADMIN_ROLE_PERMISSION_CODES)


async def test_register_creates_admin_and_user_roles_with_split_permissions(
    db_session: AsyncSession,
) -> None:
    """注册只建「管理员」「用户」两个系统角色；注册人绑定管理员，用户只拿 agent.run。"""
    # 先准备三个权限点：基础使用权限 + 两个管理员专属权限
    db_session.add_all(
        [
            Permission(code=Permissions.AGENT_RUN, description="使用智能体"),
            Permission(code=Permissions.MCP_MANAGE, description="上传与管理官方 MCP"),
            Permission(code=Permissions.SKILL_MANAGE, description="上传与管理官方 Skill"),
        ]
    )
    await db_session.flush()

    resp = await service.register(
        db_session,
        RegisterRequest(tenant_name="E公司", account="13500000000", password="pass123456"),
    )
    # 租户下只能有管理员、用户两个系统角色
    roles = (
        await db_session.execute(select(Role).where(Role.tenant_id == resp.tenant_id))
    ).scalars().all()
    assert {role.name for role in roles} == {ROLE_ADMIN, ROLE_USER}
    assert all(role.is_system for role in roles)
    role_by_name = {role.name: role for role in roles}

    async def _role_permissions(role_id: str) -> set[str]:
        """查询某角色绑定的权限点 code 集合。"""
        rows = await db_session.execute(
            select(Permission.code)
            .join(RolePermission, RolePermission.permission_id == Permission.id)
            .where(RolePermission.role_id == role_id)
        )
        return set(rows.scalars().all())

    # 管理员拥有全部租户层权限点，用户拥有基础 agent.run 以及阶段 43 新增的知识检索、员工学习权限
    assert await _role_permissions(role_by_name[ROLE_ADMIN].id) == set(TENANT_ADMIN_ROLE_PERMISSION_CODES)
    # 阶段 43：用户角色权限集合由共享常量 USER_ROLE_PERMISSION_CODES 定义
    assert await _role_permissions(role_by_name[ROLE_USER].id) == {
        Permissions.AGENT_RUN,
        Permissions.KNOWLEDGE_READ,
        Permissions.TRAINING_LEARN,
    }

    # 注册账号本身绑定管理员角色
    bound_role = (
        await db_session.execute(
            select(Role.name)
            .join(UserRole, UserRole.role_id == Role.id)
            .where(UserRole.user_id == resp.user_id, Role.tenant_id == resp.tenant_id)
        )
    ).scalar_one()
    assert bound_role == ROLE_ADMIN


def test_http_register_disabled() -> None:
    """阶段 21L：HTTP 公开自助注册入口已关闭，调用 POST /api/v1/auth/register 返回 403。"""
    # 同步 TestClient 覆盖路由层拒绝逻辑（不触达 service.register）
    client = TestClient(app)
    # 携带合法注册入参，确认仍被 403 拒绝而不是 422
    response = client.post(
        "/api/v1/auth/register",
        json={"tenant_name": "某公司", "account": "13900000000", "password": "pass123456"},
    )
    # 断言拒绝状态码与提示文案
    assert response.status_code == 403
    assert "自助注册已关闭" in response.json()["detail"]
