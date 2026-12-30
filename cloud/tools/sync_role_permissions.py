"""阶段 43：把 PERMISSION_DEFS 与固定系统角色权限同步到已有数据库（幂等）。

背景：`ensure_permissions` 只会补齐权限点记录，不会给已存在的租户角色补绑新增权限；
新租户注册时才会按常量绑定，导致升级后老租户的管理员/用户缺少新增权限点。
本脚本按角色名与租户类型（平台租户 slug=platform）对照 `app.core.permissions`
里的单一事实来源，幂等补齐并清理固定系统角色的权限绑定。

用法（在 cloud 容器内）：
    uv run python -m tools.sync_role_permissions
或直接通过 stdin 运行。
"""

from __future__ import annotations

import asyncio

# 查询 ORM 角色与租户
from sqlalchemy import select

# 权限常量（单一事实来源）
from app.core.permissions import (
    DEVELOPER_ROLE_PERMISSION_CODES,
    PLATFORM_ADMIN_ROLE_PERMISSION_CODES,
    ROLE_ADMIN,
    ROLE_DEVELOPER,
    ROLE_USER,
    TENANT_ADMIN_ROLE_PERMISSION_CODES,
    USER_ROLE_PERMISSION_CODES,
)
# 数据库会话
from app.db import models as _db_models  # noqa: F401
from app.db.session import async_session_factory
# 权限点补齐与角色权限模型
from app.modules.auth import repository as auth_repo
from app.modules.auth.models import Role, RolePermission
from app.modules.tenants.models import Tenant


async def sync_all_roles() -> None:
    """同步全部固定系统角色的权限绑定。"""
    # 打开数据库会话
    async with async_session_factory() as db:
        # 补齐权限点定义并拿到全量映射
        perms = await auth_repo.ensure_permissions(db)
        # 权限 code -> 权限对象
        perm_map = {perm.code: perm for perm in perms}
        # 平台租户 ID 集合（平台管理员额外拥有 platform.*）
        platform_ids = set(
            (
                await db.execute(select(Tenant.id).where(Tenant.is_platform.is_(True)))
            ).scalars().all()
        )
        # 遍历全部角色
        roles = (await db.execute(select(Role))).scalars().all()
        for role in roles:
            # 按角色名确定目标权限集合
            if role.name == ROLE_ADMIN:
                # 平台租户管理员持有平台层权限，客户租户管理员只持有租户层权限
                allowed = (
                    set(PLATFORM_ADMIN_ROLE_PERMISSION_CODES)
                    if role.tenant_id in platform_ids
                    else set(TENANT_ADMIN_ROLE_PERMISSION_CODES)
                )
            elif role.name == ROLE_USER:
                # 普通用户
                allowed = set(USER_ROLE_PERMISSION_CODES)
            elif role.name == ROLE_DEVELOPER:
                # 平台开发者
                allowed = set(DEVELOPER_ROLE_PERMISSION_CODES)
            else:
                # 非系统自定义角色不动
                continue
            # 当前已绑定权限 ID -> 绑定行
            existing = {
                row.permission_id: row
                for row in (
                    await db.execute(
                        select(RolePermission).where(RolePermission.role_id == role.id)
                    )
                )
                .scalars()
                .all()
            }
            # 补缺删余，保持与常量一致
            for code, perm in perm_map.items():
                # 该给且还没绑
                if code in allowed and perm.id not in existing:
                    # 新增绑定
                    db.add(RolePermission(role_id=role.id, permission_id=perm.id))
                    # 打印增量
                    print(f"[add] role={role.name} tenant={role.tenant_id} perm={code}")
                # 不该给却绑了
                elif code not in allowed and perm.id in existing:
                    # 删除绑定
                    await db.delete(existing[perm.id])
                    # 打印清理
                    print(f"[remove] role={role.name} tenant={role.tenant_id} perm={code}")
        # 提交事务
        await db.commit()
        # 完成提示
        print(f"同步完成：permissions={len(perm_map)} roles={len(roles)}")


if __name__ == "__main__":
    # 入口
    asyncio.run(sync_all_roles())