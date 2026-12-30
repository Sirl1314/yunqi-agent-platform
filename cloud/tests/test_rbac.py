"""RBAC 权限校验测试：repository 查询与 require_permission 依赖。"""

import pytest
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import require_permission
from app.core.permissions import ROLE_USER, Permissions
from app.core.security import create_access_token, hash_password
from app.modules.auth import repository as auth_repo
from app.modules.auth.models import Permission, Role, RolePermission, UserRole
from app.modules.tenants.models import Tenant
from app.modules.users.models import User


async def _seed_rbac(
    db: AsyncSession,
    *,
    tenant_slug: str,
    role_name: str = "admin",
    perm_codes: list[str],
) -> tuple[Tenant, User]:
    """建租户、角色、权限、用户并绑定，返回租户和用户。"""
    # 建租户
    tenant = Tenant(name=tenant_slug, slug=tenant_slug)
    db.add(tenant)
    await db.flush()

    # 建平台级权限点
    perm_ids: list[str] = []
    for code in perm_codes:
        perm = Permission(code=code, description=code)
        db.add(perm)
        await db.flush()
        perm_ids.append(perm.id)

    # 建租户级角色并绑权限
    role = Role(tenant_id=tenant.id, name=role_name, is_system=True)
    db.add(role)
    await db.flush()
    for pid in perm_ids:
        db.add(RolePermission(role_id=role.id, permission_id=pid))

    # 建用户并绑角色
    user = User(
        tenant_id=tenant.id,
        email=f"u@{tenant_slug}.com",
        password_hash=hash_password("pass123"),
        name="用户",
        status="active",
    )
    db.add(user)
    await db.flush()
    db.add(UserRole(user_id=user.id, role_id=role.id))
    return tenant, user


async def test_get_user_permissions_returns_granted(db_session: AsyncSession) -> None:
    _, user = await _seed_rbac(
        db_session,
        tenant_slug="t1",
        perm_codes=[Permissions.MODEL_MANAGE, Permissions.MCP_MANAGE],
    )
    perms = await auth_repo.get_user_permissions(
        db_session, user_id=user.id, tenant_id=user.tenant_id
    )
    assert perms == {Permissions.MODEL_MANAGE, Permissions.MCP_MANAGE}


async def test_get_user_permissions_tenant_isolation(db_session: AsyncSession) -> None:
    """跨租户角色不泄漏权限：租户 1 的用户拿不到租户 2 的权限。"""
    _, user1 = await _seed_rbac(
        db_session, tenant_slug="t1", perm_codes=[Permissions.MODEL_MANAGE]
    )
    _, user2 = await _seed_rbac(
        db_session, tenant_slug="t2", perm_codes=[Permissions.SKILL_MANAGE]
    )

    perms1 = await auth_repo.get_user_permissions(
        db_session, user_id=user1.id, tenant_id=user1.tenant_id
    )
    perms2 = await auth_repo.get_user_permissions(
        db_session, user_id=user2.id, tenant_id=user2.tenant_id
    )

    assert perms1 == {Permissions.MODEL_MANAGE}
    assert Permissions.SKILL_MANAGE not in perms1
    assert perms2 == {Permissions.SKILL_MANAGE}


async def test_get_user_role_name_defaults_to_user(db_session: AsyncSession) -> None:
    """没有绑定任何角色时按普通「用户」返回，不再回退旧英文 member。"""
    tenant = Tenant(name="无角色租户", slug="no-role")
    db_session.add(tenant)
    await db_session.flush()
    user = User(
        tenant_id=tenant.id,
        email="norole@example.com",
        password_hash=hash_password("pass123"),
        name="普通人",
        status="active",
    )
    db_session.add(user)
    await db_session.flush()
    role_name = await auth_repo.get_user_role_name(
        db_session, user_id=user.id, tenant_id=tenant.id
    )
    assert role_name == ROLE_USER


async def test_require_permission_allows(db_session: AsyncSession) -> None:
    """有权限的 token 通过校验，返回 claims。"""
    _, user = await _seed_rbac(
        db_session, tenant_slug="t1", perm_codes=[Permissions.MODEL_MANAGE]
    )
    token = create_access_token(subject=user.id, tenant_id=user.tenant_id, role="管理员")

    dep = require_permission(Permissions.MODEL_MANAGE)
    claims = await dep(authorization=f"Bearer {token}", db=db_session)

    assert claims["sub"] == user.id
    assert claims["tenant_id"] == user.tenant_id


async def test_require_permission_denies(db_session: AsyncSession) -> None:
    """无权限的 token 抛 403。"""
    _, user = await _seed_rbac(
        db_session, tenant_slug="t1", perm_codes=[Permissions.MODEL_MANAGE]
    )
    token = create_access_token(subject=user.id, tenant_id=user.tenant_id, role="管理员")

    dep = require_permission(Permissions.AUDIT_VIEW)
    with pytest.raises(HTTPException) as exc_info:
        await dep(authorization=f"Bearer {token}", db=db_session)

    assert exc_info.value.status_code == 403


async def test_require_permission_rejects_bad_token(db_session: AsyncSession) -> None:
    """无效 token 抛 401。"""
    dep = require_permission(Permissions.MODEL_MANAGE)
    with pytest.raises(HTTPException) as exc_info:
        await dep(authorization="Bearer bad-token", db=db_session)
    assert exc_info.value.status_code == 401
