"""阶段13补强十一：新增官方市场 MCP 与 Skill 条目表

Revision ID: 0009
Revises: 0008
Create Date: 2026-12-24
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0009"
down_revision: str | None = "0008"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """创建租户级官方 MCP 条目表与官方 Skill 包表。"""
    # 官方 MCP 条目表
    op.create_table(
        "mcp_market_items",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("tenant_id", sa.String(length=36), nullable=False),
        sa.Column("name", sa.String(length=120), nullable=False),
        sa.Column("description", sa.Text(), nullable=False),
        sa.Column("version", sa.String(length=40), nullable=False),
        sa.Column("publisher", sa.String(length=120), nullable=False),
        sa.Column("transport", sa.String(length=30), nullable=False),
        sa.Column("command", sa.String(length=500), nullable=False),
        sa.Column("args_json", sa.JSON(), nullable=False),
        sa.Column("url", sa.String(length=1000), nullable=False),
        sa.Column("env_keys_json", sa.JSON(), nullable=False),
        sa.Column("header_keys_json", sa.JSON(), nullable=False),
        sa.Column("tools_json", sa.JSON(), nullable=False),
        sa.Column("permissions_json", sa.JSON(), nullable=False),
        sa.Column("created_by", sa.String(length=36), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.ForeignKeyConstraint(["tenant_id"], ["tenants.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_mcp_market_items_tenant_id", "mcp_market_items", ["tenant_id"])
    # 官方 Skill 包表
    op.create_table(
        "skill_market_items",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("tenant_id", sa.String(length=36), nullable=False),
        sa.Column("name", sa.String(length=120), nullable=False),
        sa.Column("description", sa.Text(), nullable=False),
        sa.Column("version", sa.String(length=40), nullable=False),
        sa.Column("publisher", sa.String(length=120), nullable=False),
        sa.Column("file_name", sa.String(length=255), nullable=False),
        sa.Column("package_size", sa.Integer(), nullable=False),
        sa.Column("package_data", sa.LargeBinary(), nullable=False),
        sa.Column("created_by", sa.String(length=36), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.ForeignKeyConstraint(["tenant_id"], ["tenants.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_skill_market_items_tenant_id", "skill_market_items", ["tenant_id"])


def downgrade() -> None:
    """回滚时删除两张官方市场表。"""
    op.drop_index("ix_skill_market_items_tenant_id", table_name="skill_market_items")
    op.drop_table("skill_market_items")
    op.drop_index("ix_mcp_market_items_tenant_id", table_name="mcp_market_items")
    op.drop_table("mcp_market_items")