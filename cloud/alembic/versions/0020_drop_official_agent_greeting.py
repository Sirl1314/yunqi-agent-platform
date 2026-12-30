"""移除官方智能体未接入运行链路的建议开场白字段

Revision ID: 0020
Revises: 0019
Create Date: 2026-12-27
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0020"
down_revision: str | None = "0019"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """删除 official_agents.greeting 列：该字段从未被对话链路消费，避免留下死数据。"""
    # 删除建议开场白列
    op.drop_column("official_agents", "greeting")


def downgrade() -> None:
    """回滚：恢复 official_agents.greeting 列（非空、默认空串，兼容旧版本写入）。"""
    # 恢复建议开场白列
    op.add_column(
        "official_agents",
        # 与 0017 原始定义保持一致：长度 500、非空、默认空串
        sa.Column("greeting", sa.String(length=500), nullable=False, server_default=""),
    )