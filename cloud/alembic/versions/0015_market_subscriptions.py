"""阶段 25：市场订阅策略、个人订阅与任务完成计次台账

Revision ID: 0015
Revises: 0014
Create Date: 2026-12-26

说明：
- mcp_market_items / skill_market_items 增加订阅策略字段（free / time / per_task、天数、总次数、参考价）；
- 新增 market_subscriptions（个人订阅与审批/到期/次数状态）；
- 新增 market_subscription_usages（任务级预占/提交/释放流水，同订阅同任务唯一）。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0015"
down_revision: str | None = "0014"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _add_policy_columns(table: str) -> None:
    """给市场条目表补订阅策略列（默认免费订阅，兼容已有数据）。"""
    # 订阅方式
    op.add_column(table, sa.Column("subscription_type", sa.String(length=20), nullable=False, server_default="free"))
    # 按时间天数
    op.add_column(table, sa.Column("duration_days", sa.Integer(), nullable=True))
    # 按次总次数
    op.add_column(table, sa.Column("total_calls", sa.Integer(), nullable=True))
    # 参考价
    op.add_column(table, sa.Column("reference_price", sa.Float(), nullable=False, server_default="0"))


def _drop_policy_columns(table: str) -> None:
    """回滚市场条目表的订阅策略列。"""
    # 逐列删除
    op.drop_column(table, "reference_price")
    op.drop_column(table, "total_calls")
    op.drop_column(table, "duration_days")
    op.drop_column(table, "subscription_type")


def upgrade() -> None:
    """新增订阅策略列、订阅表与任务计次流水表。"""
    # 两个市场共用同一套策略字段
    _add_policy_columns("mcp_market_items")
    _add_policy_columns("skill_market_items")
    # 个人订阅表
    op.create_table(
        "market_subscriptions",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column("tenant_id", sa.String(length=36), sa.ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False),
        sa.Column("user_id", sa.String(length=36), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("item_type", sa.String(length=20), nullable=False),
        sa.Column("item_id", sa.String(length=36), nullable=False),
        sa.Column("item_name", sa.String(length=120), nullable=False, server_default=""),
        sa.Column("item_publisher", sa.String(length=120), nullable=False, server_default=""),
        sa.Column("subscription_type", sa.String(length=20), nullable=False, server_default="free"),
        sa.Column("duration_days", sa.Integer(), nullable=True),
        sa.Column("total_calls", sa.Integer(), nullable=True),
        sa.Column("reference_price", sa.Float(), nullable=False, server_default="0"),
        sa.Column("status", sa.String(length=20), nullable=False, server_default="pending"),
        sa.Column("used_calls", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("reserved_calls", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("review_note", sa.Text(), nullable=False, server_default=""),
        sa.Column("reviewed_by", sa.String(length=36), nullable=True),
        sa.Column("reviewed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    # 索引：租户/用户/条目/状态
    op.create_index("ix_market_subscriptions_tenant_id", "market_subscriptions", ["tenant_id"])
    op.create_index("ix_market_subscriptions_user_id", "market_subscriptions", ["user_id"])
    op.create_index("ix_market_subscriptions_item_id", "market_subscriptions", ["item_id"])
    op.create_index("ix_market_subscriptions_item_type", "market_subscriptions", ["item_type"])
    op.create_index("ix_market_subscriptions_status", "market_subscriptions", ["status"])
    op.create_index("ix_market_sub_user_item", "market_subscriptions", ["tenant_id", "user_id", "item_type", "item_id"])
    # 任务计次流水表
    op.create_table(
        "market_subscription_usages",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column(
            "subscription_id",
            sa.String(length=36),
            sa.ForeignKey("market_subscriptions.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("tenant_id", sa.String(length=36), nullable=False),
        sa.Column("user_id", sa.String(length=36), nullable=False),
        sa.Column("item_type", sa.String(length=20), nullable=False),
        sa.Column("item_id", sa.String(length=36), nullable=False),
        sa.Column("task_id", sa.String(length=120), nullable=False),
        sa.Column("status", sa.String(length=20), nullable=False, server_default="reserved"),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("settled_at", sa.DateTime(timezone=True), nullable=True),
        sa.UniqueConstraint("subscription_id", "task_id", name="uq_market_sub_usage_sub_task"),
    )
    # 索引：订阅、任务、状态
    op.create_index("ix_market_subscription_usages_subscription_id", "market_subscription_usages", ["subscription_id"])
    op.create_index("ix_market_subscription_usages_task_id", "market_subscription_usages", ["task_id"])
    op.create_index("ix_market_subscription_usages_status", "market_subscription_usages", ["status"])
    op.create_index("ix_market_sub_usage_task", "market_subscription_usages", ["tenant_id", "user_id", "task_id"])


def downgrade() -> None:
    """回滚订阅表与策略列。"""
    # 先删流水再删订阅
    op.drop_table("market_subscription_usages")
    op.drop_table("market_subscriptions")
    # 删除策略列
    _drop_policy_columns("skill_market_items")
    _drop_policy_columns("mcp_market_items")