"""阶段 27：Token 发放批次、信息中心（公告/已读/个人通知）与官方智能体表

Revision ID: 0017
Revises: 0016
Create Date: 2026-12-26
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0017"
down_revision: str | None = "0016"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """创建阶段 27 的 5 张新表与查询索引。"""
    # Token 发放批次
    op.create_table(
        "token_grant_batches",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column("granted_by", sa.String(length=36), nullable=False),
        sa.Column("scope", sa.String(length=20), nullable=False),
        sa.Column("scope_tenant_id", sa.String(length=36), nullable=True),
        sa.Column("scope_user_id", sa.String(length=36), nullable=True),
        sa.Column("scope_label", sa.String(length=200), nullable=False, server_default=""),
        sa.Column("amount_per_user", sa.Integer(), nullable=False),
        sa.Column("recipient_count", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("total_amount", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("reason", sa.String(length=200), nullable=False, server_default=""),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_token_grant_batches_granted_by", "token_grant_batches", ["granted_by"])

    # 官方公告
    op.create_table(
        "announcements",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column("title", sa.String(length=120), nullable=False),
        sa.Column("content", sa.Text(), nullable=False),
        sa.Column("level", sa.String(length=20), nullable=False, server_default="normal"),
        sa.Column("audience_type", sa.String(length=20), nullable=False, server_default="all"),
        sa.Column("audience_tenant_id", sa.String(length=36), nullable=True),
        sa.Column("audience_user_id", sa.String(length=36), nullable=True),
        sa.Column("pinned", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("show_on_login", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("status", sa.String(length=20), nullable=False, server_default="published"),
        sa.Column("published_by", sa.String(length=36), nullable=False),
        sa.Column("published_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_announcements_audience_type", "announcements", ["audience_type"])
    op.create_index("ix_announcements_status", "announcements", ["status"])

    # 公告已读回执
    op.create_table(
        "announcement_reads",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column("announcement_id", sa.String(length=36), sa.ForeignKey("announcements.id", ondelete="CASCADE"), nullable=False),
        sa.Column("tenant_id", sa.String(length=36), nullable=False),
        sa.Column("user_id", sa.String(length=36), nullable=False),
        sa.Column("read_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.UniqueConstraint("announcement_id", "user_id", name="uq_announcement_read_user"),
    )
    op.create_index("ix_announcement_reads_announcement_id", "announcement_reads", ["announcement_id"])
    op.create_index("ix_announcement_reads_tenant_id", "announcement_reads", ["tenant_id"])
    op.create_index("ix_announcement_reads_user_id", "announcement_reads", ["user_id"])
    op.create_index("ix_announcement_read_user", "announcement_reads", ["tenant_id", "user_id"])

    # 个人通知
    op.create_table(
        "user_notifications",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column("tenant_id", sa.String(length=36), sa.ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False),
        sa.Column("user_id", sa.String(length=36), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("kind", sa.String(length=30), nullable=False, server_default="system"),
        sa.Column("title", sa.String(length=120), nullable=False),
        sa.Column("content", sa.Text(), nullable=False),
        sa.Column("read_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_user_notifications_tenant_id", "user_notifications", ["tenant_id"])
    op.create_index("ix_user_notifications_user_id", "user_notifications", ["user_id"])
    op.create_index("ix_user_notifications_user_time", "user_notifications", ["tenant_id", "user_id", "created_at"])

    # 官方智能体
    op.create_table(
        "official_agents",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column("tenant_id", sa.String(length=36), sa.ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False),
        sa.Column("name", sa.String(length=80), nullable=False),
        sa.Column("icon", sa.String(length=16), nullable=False, server_default="🤖"),
        sa.Column("description", sa.String(length=200), nullable=False, server_default=""),
        sa.Column("system_prompt", sa.Text(), nullable=False),
        sa.Column("model_id", sa.String(length=120), nullable=False, server_default=""),
        sa.Column("model_name", sa.String(length=120), nullable=False, server_default=""),
        sa.Column("temperature", sa.Float(), nullable=False, server_default="0.7"),
        sa.Column("mcp_item_ids", sa.JSON(), nullable=False),
        sa.Column("skill_item_ids", sa.JSON(), nullable=False),
        sa.Column("capability_notes", sa.Text(), nullable=False, server_default=""),
        sa.Column("greeting", sa.String(length=500), nullable=False, server_default=""),
        sa.Column("status", sa.String(length=20), nullable=False, server_default="published"),
        sa.Column("created_by", sa.String(length=36), nullable=False),
        sa.Column("updated_by", sa.String(length=36), nullable=False, server_default=""),
        sa.Column("published_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_official_agents_tenant_id", "official_agents", ["tenant_id"])
    op.create_index("ix_official_agents_status", "official_agents", ["status"])


def downgrade() -> None:
    """回滚阶段 27 新表。"""
    op.drop_table("official_agents")
    op.drop_table("user_notifications")
    op.drop_table("announcement_reads")
    op.drop_table("announcements")
    op.drop_table("token_grant_batches")