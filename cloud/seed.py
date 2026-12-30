"""开发环境种子数据：平台租户（管理员/开发者/用户三角色）+ 演示客户租户 + 权限点。

阶段 21G：seed 同时建立「平台租户」（平台方自用，管理员持 platform.* 权限）
与「演示租户」（普通客户租户，管理员只持租户层权限），用于本地开发与真实链路自测。

用法（需先起 PostgreSQL 并跑迁移）：
    uv run alembic upgrade head
    uv run python seed.py
"""

import asyncio

from sqlalchemy import select

from app.core.permissions import (
    DEVELOPER_ROLE_PERMISSION_CODES,
    PERMISSION_DEFS,
    PLATFORM_ADMIN_ROLE_PERMISSION_CODES,
    ROLE_ADMIN,
    ROLE_DEVELOPER,
    ROLE_USER,
    TENANT_ADMIN_ROLE_PERMISSION_CODES,
    USER_ROLE_PERMISSION_CODES,
)
from app.core.security import hash_password
from app.db.session import async_session_factory
from app.modules.auth.models import Permission, Role, RolePermission, UserRole
from app.modules.tenants.models import Tenant
from app.modules.users.models import User

# 平台租户：平台方自用，is_platform 标记保证 platform.* 权限只属于它
PLATFORM_TENANT = {"name": "云栖平台", "slug": "platform", "is_platform": True}
# 阶段 28：账号统一为邮箱登录；其余演示角色初始密码统一为 123456
PLATFORM_ADMIN = {
    "email": "admin@example.com",
    "password": "admin123456",
    "name": "平台管理员",
}
# 平台开发者演示账号：可上传官方 MCP / Skill
PLATFORM_DEVELOPER = {
    "email": "dev@yunqi.com",
    "password": "123456",
    "name": "平台开发者",
}

# 演示客户租户：模拟一家银行客户，管理员只有租户层权限
DEMO_TENANT = {"name": "演示租户", "slug": "demo"}
# 演示租户管理员
DEMO_ADMIN = {
    "email": "demo-admin@yunqi.com",
    "password": "123456",
    "name": "演示管理员",
}
# 演示租户普通用户
DEMO_USER = {
    "email": "demo-user@yunqi.com",
    "password": "123456",
    "name": "演示客户",
}


async def _ensure_role(db, tenant_id: str, name: str) -> Role:
    """按租户 + 角色名查固定系统角色，不存在则新建；角色表无唯一约束，所以取第一条。"""
    result = await db.execute(
        select(Role).where(Role.tenant_id == tenant_id, Role.name == name).limit(1)
    )
    role = result.scalar_one_or_none()
    if role is None:
        # 固定角色由系统维护，is_system 恒为 True
        role = Role(tenant_id=tenant_id, name=name, is_system=True)
        db.add(role)
        await db.flush()
    return role


async def _sync_role_permissions(
    db, *, role: Role, allowed_codes: set[str], perm_map: dict[str, Permission]
) -> None:
    """按目标权限集合幂等同步角色的权限绑定：补齐缺失并清理多余（升级后老角色自动收紧）。"""
    # 查出角色已绑定的权限，按权限 ID 建索引
    existing = {
        row.permission_id: row
        for row in (
            await db.execute(select(RolePermission).where(RolePermission.role_id == role.id))
        )
        .scalars()
        .all()
    }
    # 遍历全部权限点：该给就补，不该给就删
    for code, perm in perm_map.items():
        if code in allowed_codes and perm.id not in existing:
            db.add(RolePermission(role_id=role.id, permission_id=perm.id))
        elif code not in allowed_codes and perm.id in existing:
            await db.delete(existing[perm.id])


async def _ensure_admin_user(db, *, tenant: Tenant, admin: dict, admin_role: Role) -> User:
    """确保普通账号存在并绑定指定角色（幂等，重复执行不重复建号；阶段 28 账号统一为邮箱）。"""
    user = (
        await db.execute(select(User).where(User.email == admin["email"]))
    ).scalar_one_or_none()
    if user is None:
        user = User(
            tenant_id=tenant.id,
            email=admin["email"],
            password_hash=hash_password(admin["password"]),
            name=admin["name"],
            status="active",
        )
        db.add(user)
        await db.flush()
    # 无论用户是否已存在，都确保其绑定了目标角色（幂等）
    binding = (
        await db.execute(
            select(UserRole).where(UserRole.user_id == user.id, UserRole.role_id == admin_role.id)
        )
    ).scalar_one_or_none()
    if binding is None:
        db.add(UserRole(user_id=user.id, role_id=admin_role.id))
    return user


async def _ensure_tenant(db, *, tenant_spec: dict) -> Tenant:
    """按 slug 查租户，不存在则新建，重复执行保持原租户。"""
    tenant = (
        await db.execute(select(Tenant).where(Tenant.slug == tenant_spec["slug"]))
    ).scalar_one_or_none()
    if tenant is None:
        tenant = Tenant(**tenant_spec)
        db.add(tenant)
        await db.flush()
    return tenant


async def main() -> None:
    async with async_session_factory() as db:
        # 同步权限点：不存在就建，存在则更新描述，保持与 PERMISSION_DEFS 单一事实来源一致
        perm_map: dict[str, Permission] = {}
        for code, desc in PERMISSION_DEFS:
            perm = (
                await db.execute(select(Permission).where(Permission.code == code))
            ).scalar_one_or_none()
            if perm is None:
                perm = Permission(code=code, description=desc)
                db.add(perm)
                await db.flush()
            elif perm.description != desc:
                perm.description = desc
            perm_map[code] = perm

        # 平台租户：管理员 / 开发者 / 用户 三个固定角色
        platform_tenant = await _ensure_tenant(db, tenant_spec=PLATFORM_TENANT)
        platform_admin_role = await _ensure_role(db, platform_tenant.id, ROLE_ADMIN)
        platform_dev_role = await _ensure_role(db, platform_tenant.id, ROLE_DEVELOPER)
        platform_user_role = await _ensure_role(db, platform_tenant.id, ROLE_USER)
        await _sync_role_permissions(
            db,
            role=platform_admin_role,
            allowed_codes=set(PLATFORM_ADMIN_ROLE_PERMISSION_CODES),
            perm_map=perm_map,
        )
        await _sync_role_permissions(
            db,
            role=platform_dev_role,
            allowed_codes=set(DEVELOPER_ROLE_PERMISSION_CODES),
            perm_map=perm_map,
        )
        await _sync_role_permissions(
            db,
            role=platform_user_role,
            allowed_codes=set(USER_ROLE_PERMISSION_CODES),
            perm_map=perm_map,
        )
        await _ensure_admin_user(
            db, tenant=platform_tenant, admin=PLATFORM_ADMIN, admin_role=platform_admin_role
        )
        await _ensure_admin_user(
            db, tenant=platform_tenant, admin=PLATFORM_DEVELOPER, admin_role=platform_dev_role
        )

        # 演示客户租户：管理员（租户层权限）/ 用户 两个固定角色
        demo_tenant = await _ensure_tenant(db, tenant_spec=DEMO_TENANT)
        demo_admin_role = await _ensure_role(db, demo_tenant.id, ROLE_ADMIN)
        demo_user_role = await _ensure_role(db, demo_tenant.id, ROLE_USER)
        await _sync_role_permissions(
            db,
            role=demo_admin_role,
            allowed_codes=set(TENANT_ADMIN_ROLE_PERMISSION_CODES),
            perm_map=perm_map,
        )
        await _sync_role_permissions(
            db,
            role=demo_user_role,
            allowed_codes=set(USER_ROLE_PERMISSION_CODES),
            perm_map=perm_map,
        )
        await _ensure_admin_user(
            db, tenant=demo_tenant, admin=DEMO_ADMIN, admin_role=demo_admin_role
        )
        await _ensure_admin_user(
            db, tenant=demo_tenant, admin=DEMO_USER, admin_role=demo_user_role
        )

        await db.commit()
        print(
            f"种子完成：平台租户={platform_tenant.slug}"
            f"（管理员={PLATFORM_ADMIN['email']}，开发者={PLATFORM_DEVELOPER['email']}）"
            f"；演示租户={demo_tenant.slug}（管理员={DEMO_ADMIN['email']}，用户={DEMO_USER['email']}）"
        )


if __name__ == "__main__":
    asyncio.run(main())
