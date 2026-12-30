"""新增 MCP Gateway 表与模型渠道管理权限点

Revision ID: 0006
Revises: 0005
Create Date: 2026-12-23
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0006"
down_revision: Union[str, None] = "0005"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

# 迁移里使用固定 ID 写入权限点，保证幂等
MODEL_MANAGE_PERMISSION_ID = "00000000-0000-4000-8000-000000000006"


def upgrade() -> None:
    # MCP 服务器表：tenant_id 为空是平台托管，非空是租户私有
    op.create_table(
        "mcp_servers",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("tenant_id", sa.String(36), nullable=True),
        sa.Column("name", sa.String(100), nullable=False),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        sa.Column("transport", sa.String(20), nullable=False, server_default="streamable-http"),
        sa.Column("upstream_url", sa.String(500), nullable=False),
        sa.Column("auth_header", sa.String(100), nullable=False, server_default="Authorization"),
        sa.Column("credential_encrypted", sa.Text(), nullable=False, server_default=""),
        sa.Column("tools_json", sa.JSON(), nullable=True),
        sa.Column("status", sa.String(20), nullable=False, server_default="active"),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    )
    # 服务器常用索引
    op.create_index("ix_mcp_servers_tenant_id", "mcp_servers", ["tenant_id"])
    op.create_index("ix_mcp_servers_status", "mcp_servers", ["status"])

    # 租户 MCP 授权表：订阅状态、工具白名单、月调用额度与有效期
    op.create_table(
        "mcp_grants",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "tenant_id",
            sa.String(36),
            sa.ForeignKey("tenants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "server_id",
            sa.String(36),
            sa.ForeignKey("mcp_servers.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("status", sa.String(20), nullable=False, server_default="active"),
        sa.Column("allowed_tools_json", sa.JSON(), nullable=True),
        sa.Column("monthly_call_quota", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.UniqueConstraint("tenant_id", "server_id", name="uq_mcp_grants_tenant_server"),
    )
    # 授权常用索引
    op.create_index("ix_mcp_grants_tenant_id", "mcp_grants", ["tenant_id"])
    op.create_index("ix_mcp_grants_server_id", "mcp_grants", ["server_id"])
    op.create_index("ix_mcp_grants_status", "mcp_grants", ["status"])

    # MCP 工具调用记录表：只存元数据，不存参数与业务返回正文
    op.create_table(
        "mcp_tool_calls",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "tenant_id",
            sa.String(36),
            sa.ForeignKey("tenants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "user_id",
            sa.String(36),
            sa.ForeignKey("users.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("server_id", sa.String(36), nullable=False),
        sa.Column("tool_name", sa.String(120), nullable=False),
        sa.Column("status", sa.String(20), nullable=False, server_default="success"),
        sa.Column("error_code", sa.String(60), nullable=True),
        sa.Column("latency_ms", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("cost", sa.Integer(), nullable=False, server_default="0"),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    )
    # 调用记录常用索引
    op.create_index("ix_mcp_tool_calls_tenant_id", "mcp_tool_calls", ["tenant_id"])
    op.create_index("ix_mcp_tool_calls_user_id", "mcp_tool_calls", ["user_id"])
    op.create_index("ix_mcp_tool_calls_server_id", "mcp_tool_calls", ["server_id"])
    op.create_index("ix_mcp_tool_calls_tool_name", "mcp_tool_calls", ["tool_name"])
    op.create_index("ix_mcp_tool_calls_status", "mcp_tool_calls", ["status"])
    op.create_index("ix_mcp_tool_calls_created_at", "mcp_tool_calls", ["created_at"])

    # 新增模型渠道管理权限点，并授予已有租户管理员角色
    op.execute(
        sa.text(
            "INSERT INTO permissions (id, code, description) "
            "VALUES (:id, 'model.manage', '模型渠道管理') "
            "ON CONFLICT (code) DO NOTHING"
        ).bindparams(id=MODEL_MANAGE_PERMISSION_ID)
    )
    op.execute(
        sa.text(
            "INSERT INTO role_permissions (role_id, permission_id) "
            "SELECT r.id, :pid FROM roles r "
            "WHERE r.name = '租户管理员' "
            "AND NOT EXISTS ("
            "SELECT 1 FROM role_permissions rp "
            "WHERE rp.role_id = r.id AND rp.permission_id = :pid"
            ")"
        ).bindparams(pid=MODEL_MANAGE_PERMISSION_ID)
    )


def downgrade() -> None:
    # 回滚：先移除权限绑定与权限点，再按依赖反序删表
    op.execute(
        sa.text("DELETE FROM role_permissions WHERE permission_id = :pid").bindparams(
            pid=MODEL_MANAGE_PERMISSION_ID
        )
    )
    op.execute(
        sa.text("DELETE FROM permissions WHERE id = :pid").bindparams(
            pid=MODEL_MANAGE_PERMISSION_ID
        )
    )
    op.drop_table("mcp_tool_calls")
    op.drop_table("mcp_grants")
    op.drop_table("mcp_servers")