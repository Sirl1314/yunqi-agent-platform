"""阶段 18A：新增租户治理策略表（留存、导出上限、脱敏与成本告警阈值）

Revision ID: 0011
Revises: 0010
Create Date: 2026-12-24
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0011"
down_revision: str | None = "0010"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """创建 tenant_governance_policies 表，每租户一行集中治理策略。"""
    op.create_table(
        "tenant_governance_policies",
        sa.Column("tenant_id", sa.String(length=36), nullable=False),
        sa.Column("retention_days", sa.Integer(), server_default="180", nullable=False),
        sa.Column("audit_export_max_rows", sa.Integer(), server_default="5000", nullable=False),
        sa.Column("redaction_enabled", sa.Boolean(), server_default="1", nullable=False),
        sa.Column("cost_alert_threshold_ratio", sa.Integer(), server_default="80", nullable=False),
        sa.Column("updated_by", sa.String(length=36), nullable=True),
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
    """回滚时删除租户治理策略表。"""
    op.drop_table("tenant_governance_policies")