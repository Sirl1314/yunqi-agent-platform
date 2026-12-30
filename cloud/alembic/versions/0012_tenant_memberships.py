"""阶段 21B：新增租户成员关系表 + 刷新令牌绑定激活租户

Revision ID: 0012
Revises: 0011
Create Date: 2026-12-25
"""

from collections.abc import Sequence
from uuid import uuid4

import sqlalchemy as sa
from alembic import op

revision: str = "0012"
down_revision: str | None = "0011"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """创建 tenant_memberships 表；refresh_tokens 加 tenant_id 列；存量用户回填主租户成员关系。"""
    op.create_table(
        "tenant_memberships",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("user_id", sa.String(length=36), nullable=False),
        sa.Column("tenant_id", sa.String(length=36), nullable=False),
        sa.Column("role", sa.String(length=20), nullable=False),
        sa.Column("status", sa.String(length=20), nullable=False),
        sa.Column("invited_by", sa.String(length=36), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.Column("joined_at", sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(["tenant_id"], ["tenants.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("user_id", "tenant_id", name="uq_membership_user_tenant"),
    )
    op.create_index(op.f("ix_tenant_memberships_tenant_id"), "tenant_memberships", ["tenant_id"])
    op.create_index(op.f("ix_tenant_memberships_user_id"), "tenant_memberships", ["user_id"])
    # 刷新令牌记录签发时的激活租户（空 = 主租户）
    op.add_column("refresh_tokens", sa.Column("tenant_id", sa.String(length=36), nullable=True))

    # 数据回填：每个存量用户建主租户 active 成员关系（角色按现有 user_roles 映射，缺失回退普通用户）
    conn = op.get_bind()
    rows = conn.execute(
        sa.text(
            "SELECT u.id AS user_id, u.tenant_id, r.name AS role_name "
            "FROM users u "
            "LEFT JOIN user_roles ur ON ur.user_id = u.id "
            "LEFT JOIN roles r ON r.id = ur.role_id"
        )
    ).fetchall()
    for user_id, tenant_id, role_name in rows:
        # 角色缺失回退普通用户
        role = role_name or "用户"
        # 生成主键
        membership_id = str(uuid4())
        # 插入 active 关系
        conn.execute(
            sa.text(
                "INSERT INTO tenant_memberships "
                "(id, user_id, tenant_id, role, status, invited_by, created_at, joined_at) "
                "VALUES (:id, :user_id, :tenant_id, :role, 'active', NULL, now(), now())"
            ),
            {"id": membership_id, "user_id": user_id, "tenant_id": tenant_id, "role": role},
        )


def downgrade() -> None:
    """删除 tenant_id 列与成员关系表。"""
    op.drop_column("refresh_tokens", "tenant_id")
    op.drop_index(op.f("ix_tenant_memberships_user_id"), table_name="tenant_memberships")
    op.drop_index(op.f("ix_tenant_memberships_tenant_id"), table_name="tenant_memberships")
    op.drop_table("tenant_memberships")
