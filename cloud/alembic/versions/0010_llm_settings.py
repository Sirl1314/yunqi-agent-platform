"""阶段13补强十三：新增租户级云端模型配置表（可手动设置试用额度）

Revision ID: 0010
Revises: 0009
Create Date: 2026-12-24
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0010"
down_revision: str | None = "0009"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """创建 tenant_llm_settings 表，保存租户级试用额度配置。"""
    # 每个租户一行配置，tenant_id 为主键并外键关联租户
    op.create_table(
        "tenant_llm_settings",
        sa.Column("tenant_id", sa.String(length=36), nullable=False),
        # NULL 表示未自定义，回落到云端配置默认值
        sa.Column("trial_token_quota", sa.Integer(), nullable=True),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(["tenant_id"], ["tenants.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("tenant_id"),
    )


def downgrade() -> None:
    """回滚时删除租户云端模型配置表。"""
    op.drop_table("tenant_llm_settings")