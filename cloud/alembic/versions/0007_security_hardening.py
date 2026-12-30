"""阶段 9：MCP 网关会话与限流落库，审计日志增加哈希链字段

Revision ID: 0007
Revises: 0006
Create Date: 2026-12-23
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0007"
down_revision: Union[str, None] = "0006"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # MCP 网关会话表：多实例共享，记录上游会话与过期时间
    op.create_table(
        "mcp_gateway_sessions",
        sa.Column("session_id", sa.String(80), primary_key=True),
        sa.Column("tenant_id", sa.String(36), nullable=False),
        sa.Column("server_id", sa.String(36), nullable=False),
        sa.Column("user_id", sa.String(36), nullable=True),
        sa.Column("upstream_session_id", sa.String(200), nullable=True),
        sa.Column("protocol_version", sa.String(40), nullable=True),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
    )
    # 会话查询索引
    op.create_index("ix_mcp_gateway_sessions_tenant_id", "mcp_gateway_sessions", ["tenant_id"])
    op.create_index("ix_mcp_gateway_sessions_server_id", "mcp_gateway_sessions", ["server_id"])
    op.create_index("ix_mcp_gateway_sessions_expires_at", "mcp_gateway_sessions", ["expires_at"])

    # MCP 固定窗口限流计数表：主键保证同一租户+服务器+窗口唯一
    op.create_table(
        "mcp_rate_buckets",
        sa.Column("tenant_id", sa.String(36), primary_key=True),
        sa.Column("server_id", sa.String(36), primary_key=True),
        sa.Column("window_start", sa.DateTime(timezone=True), primary_key=True),
        sa.Column("count", sa.Integer(), nullable=False, server_default="0"),
    )

    # 审计日志哈希链字段，历史记录默认空串，新记录从空串开始串成链
    op.add_column(
        "audit_logs",
        sa.Column("prev_hash", sa.String(64), nullable=False, server_default=""),
    )
    op.add_column(
        "audit_logs",
        sa.Column("entry_hash", sa.String(64), nullable=False, server_default=""),
    )


def downgrade() -> None:
    # 回滚先删审计哈希字段
    op.drop_column("audit_logs", "entry_hash")
    op.drop_column("audit_logs", "prev_hash")
    # 再删限流与会话表
    op.drop_table("mcp_rate_buckets")
    op.drop_index("ix_mcp_gateway_sessions_expires_at", table_name="mcp_gateway_sessions")
    op.drop_index("ix_mcp_gateway_sessions_server_id", table_name="mcp_gateway_sessions")
    op.drop_index("ix_mcp_gateway_sessions_tenant_id", table_name="mcp_gateway_sessions")
    op.drop_table("mcp_gateway_sessions")