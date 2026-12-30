"""阶段13补强十：角色精简为「管理员」「用户」两个固定角色，并把旧权限点收敛为 6 个

Revision ID: 0008
Revises: 0007
Create Date: 2026-12-24
"""
from typing import Sequence, Union
from uuid import uuid4

import sqlalchemy as sa
from alembic import op

revision: str = "0008"
down_revision: Union[str, None] = "0007"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

# 角色名称：旧库里的系统角色先改名为「管理员」，再给每个租户补建「用户」
LEGACY_ADMIN_ROLE = "租户管理员"
ADMIN_ROLE = "管理员"
USER_ROLE = "用户"

# 保留的 6 个权限点（code -> 最新描述），seed 里的 PERMISSION_DEFS 与此保持一致
KEPT_PERMISSIONS: list[tuple[str, str]] = [
    ("agent.run", "使用智能体"),
    ("model.manage", "模型渠道管理"),
    ("mcp.manage", "上传与管理官方 MCP"),
    ("skill.manage", "上传与管理官方 Skill"),
    ("audit.view", "查看审计"),
    ("device.manage", "设备管理"),
]

# 普通用户只保留基础使用权限；其余全部归管理员
USER_PERMISSION_CODES: set[str] = {"agent.run"}

# 精简掉的旧权限点：租户/用户/角色/订阅管理不再需要，报告生成合并进普通对话能力
REMOVED_PERMISSION_CODES: tuple[str, ...] = (
    "tenant.manage",
    "user.manage",
    "role.manage",
    "subscription.manage",
    "report.create",
)


def upgrade() -> None:
    # 使用同步连接做数据迁移：兼容 PostgreSQL 与本项目现有迁移写法
    conn = op.get_bind()

    # 1. 旧系统角色「租户管理员」统一改名为「管理员」，不再保留旧称谓
    conn.execute(
        sa.text("UPDATE roles SET name = :admin, is_system = true WHERE name = :legacy"),
        {"admin": ADMIN_ROLE, "legacy": LEGACY_ADMIN_ROLE},
    )

    # 2. 同步保留的权限点：不存在则补建，存在则更新描述
    permission_ids: dict[str, str] = {}
    for code, description in KEPT_PERMISSIONS:
        row = conn.execute(
            sa.text("SELECT id FROM permissions WHERE code = :code"), {"code": code}
        ).first()
        if row is None:
            # 新库直接升级到 head 时权限表为空，这里主动补建，保证后续 seed/注册有基础权限
            permission_id = str(uuid4())
            conn.execute(
                sa.text(
                    "INSERT INTO permissions (id, code, description) "
                    "VALUES (:id, :code, :description)"
                ),
                {"id": permission_id, "code": code, "description": description},
            )
        else:
            permission_id = row[0]
            conn.execute(
                sa.text("UPDATE permissions SET description = :description WHERE code = :code"),
                {"description": description, "code": code},
            )
        permission_ids[code] = permission_id

    # 3. 清理不再使用的旧权限点及角色绑定，避免旧权限残留导致「管理员有奇怪权限」
    for code in REMOVED_PERMISSION_CODES:
        conn.execute(
            sa.text(
                "DELETE FROM role_permissions WHERE permission_id IN "
                "(SELECT id FROM permissions WHERE code = :code)"
            ),
            {"code": code},
        )
        conn.execute(sa.text("DELETE FROM permissions WHERE code = :code"), {"code": code})

    # 4. 逐租户补齐「管理员」「用户」两个系统角色，并保证权限绑定精确
    tenant_ids = [row[0] for row in conn.execute(sa.text("SELECT id FROM tenants")).all()]
    for tenant_id in tenant_ids:
        def _ensure_role(name: str) -> str:
            """按租户 + 角色名查角色，不存在则新建并返回角色 ID。"""
            # 同一租户同名角色取第一条，避免历史重复数据造成多行
            row = conn.execute(
                sa.text(
                    "SELECT id FROM roles WHERE tenant_id = :tenant_id AND name = :name "
                    "ORDER BY created_at, id LIMIT 1"
                ),
                {"tenant_id": tenant_id, "name": name},
            ).first()
            if row is not None:
                return row[0]
            # 新角色固定为系统角色
            role_id = str(uuid4())
            conn.execute(
                sa.text(
                    "INSERT INTO roles (id, tenant_id, name, is_system) "
                    "VALUES (:id, :tenant_id, :name, true)"
                ),
                {"id": role_id, "tenant_id": tenant_id, "name": name},
            )
            return role_id

        admin_role_id = _ensure_role(ADMIN_ROLE)
        user_role_id = _ensure_role(USER_ROLE)

        # 只保留管理员/用户两个角色：其他历史角色上的用户改绑用户角色后删除该角色
        other_roles = conn.execute(
            sa.text(
                "SELECT id FROM roles WHERE tenant_id = :tenant_id "
                "AND name NOT IN (:admin, :user)"
            ),
            {"tenant_id": tenant_id, "admin": ADMIN_ROLE, "user": USER_ROLE},
        ).all()
        for (other_role_id,) in other_roles:
            # 先给持有旧角色的用户补绑「用户」角色，防止用户失去全部角色
            conn.execute(
                sa.text(
                    "INSERT INTO user_roles (user_id, role_id) "
                    "SELECT ur.user_id, :user_role FROM user_roles ur "
                    "WHERE ur.role_id = :old_role ON CONFLICT DO NOTHING"
                ),
                {"user_role": user_role_id, "old_role": other_role_id},
            )
            conn.execute(
                sa.text("DELETE FROM user_roles WHERE role_id = :old_role"),
                {"old_role": other_role_id},
            )
            conn.execute(
                sa.text("DELETE FROM role_permissions WHERE role_id = :old_role"),
                {"old_role": other_role_id},
            )
            conn.execute(sa.text("DELETE FROM roles WHERE id = :old_role"), {"old_role": other_role_id})

        # 未绑定任何角色的用户兜底绑定「用户」角色
        conn.execute(
            sa.text(
                "INSERT INTO user_roles (user_id, role_id) "
                "SELECT u.id, :user_role FROM users u WHERE u.tenant_id = :tenant_id "
                "AND NOT EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id) "
                "ON CONFLICT DO NOTHING"
            ),
            {"user_role": user_role_id, "tenant_id": tenant_id},
        )

        # 重建两个角色的权限绑定：管理员拿全部 6 项，用户只拿 agent.run
        for role_id, codes in (
            (admin_role_id, set(permission_ids)),
            (user_role_id, USER_PERMISSION_CODES & set(permission_ids)),
        ):
            conn.execute(
                sa.text("DELETE FROM role_permissions WHERE role_id = :role_id"),
                {"role_id": role_id},
            )
            for code in codes:
                conn.execute(
                    sa.text(
                        "INSERT INTO role_permissions (role_id, permission_id) "
                        "VALUES (:role_id, :permission_id) ON CONFLICT DO NOTHING"
                    ),
                    {"role_id": role_id, "permission_id": permission_ids[code]},
                )


def downgrade() -> None:
    # 回滚：恢复旧权限点，管理员角色改回旧名并绑定全部权限，删除「用户」角色
    conn = op.get_bind()

    # 1. 恢复被清理的旧权限点
    for code in REMOVED_PERMISSION_CODES:
        exists = conn.execute(
            sa.text("SELECT id FROM permissions WHERE code = :code"), {"code": code}
        ).first()
        if exists is None:
            conn.execute(
                sa.text(
                    "INSERT INTO permissions (id, code, description) "
                    "VALUES (:id, :code, :description)"
                ),
                {"id": str(uuid4()), "code": code, "description": code},
            )

    # 2. 管理员角色改回「租户管理员」
    conn.execute(
        sa.text("UPDATE roles SET name = :legacy WHERE name = :admin"),
        {"legacy": LEGACY_ADMIN_ROLE, "admin": ADMIN_ROLE},
    )

    # 3. 把「用户」角色上的用户迁移到旧管理员角色后删除「用户」角色
    all_permission_ids = [
        row[0] for row in conn.execute(sa.text("SELECT id FROM permissions")).all()
    ]
    tenants = conn.execute(sa.text("SELECT id FROM tenants")).all()
    for (tenant_id,) in tenants:
        admin_row = conn.execute(
            sa.text(
                "SELECT id FROM roles WHERE tenant_id = :tenant_id AND name = :legacy LIMIT 1"
            ),
            {"tenant_id": tenant_id, "legacy": LEGACY_ADMIN_ROLE},
        ).first()
        user_row = conn.execute(
            sa.text("SELECT id FROM roles WHERE tenant_id = :tenant_id AND name = :user LIMIT 1"),
            {"tenant_id": tenant_id, "user": USER_ROLE},
        ).first()
        if admin_row is not None:
            # 旧体系管理员原本拥有全部权限点，回滚时补回
            for permission_id in all_permission_ids:
                conn.execute(
                    sa.text(
                        "INSERT INTO role_permissions (role_id, permission_id) "
                        "VALUES (:role_id, :permission_id) ON CONFLICT DO NOTHING"
                    ),
                    {"role_id": admin_row[0], "permission_id": permission_id},
                )
        if user_row is not None:
            if admin_row is not None:
                conn.execute(
                    sa.text(
                        "INSERT INTO user_roles (user_id, role_id) "
                        "SELECT user_id, :admin_role FROM user_roles "
                        "WHERE role_id = :user_role ON CONFLICT DO NOTHING"
                    ),
                    {"admin_role": admin_row[0], "user_role": user_row[0]},
                )
            conn.execute(sa.text("DELETE FROM user_roles WHERE role_id = :role"), {"role": user_row[0]})
            conn.execute(
                sa.text("DELETE FROM role_permissions WHERE role_id = :role"), {"role": user_row[0]}
            )
            conn.execute(sa.text("DELETE FROM roles WHERE id = :role"), {"role": user_row[0]})