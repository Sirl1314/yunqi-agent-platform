"""阶段 47 / Stage C：工作流运行记录表。

Revision ID: 0026
Revises: 0025
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0026"
down_revision: str | None = "0025"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """创建 workflow_runs 表与索引。"""
    # 工作流运行记录表
    op.create_table(
        "workflow_runs",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("tenant_id", sa.String(36), sa.ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False),
        sa.Column("user_id", sa.String(36), nullable=False),
        sa.Column("workflow_type", sa.String(60), nullable=False, server_default="report_review_training"),
        sa.Column("status", sa.String(30), nullable=False, server_default="running"),
        sa.Column("idempotency_key", sa.String(120), nullable=True),
        sa.Column("input", sa.JSON(), nullable=False),
        sa.Column("state", sa.JSON(), nullable=False),
        sa.Column("interrupt", sa.JSON(), nullable=True),
        sa.Column("result", sa.JSON(), nullable=True),
        sa.Column("error", sa.String(500), nullable=False, server_default=""),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.Column("completed_at", sa.DateTime(timezone=True), nullable=True),
        sa.UniqueConstraint("tenant_id", "user_id", "idempotency_key", name="uq_workflow_run_idempotency"),
    )
    # 租户查询索引
    op.create_index("ix_workflow_runs_tenant_user", "workflow_runs", ["tenant_id", "user_id"])
    # 状态查询索引
    op.create_index("ix_workflow_runs_status", "workflow_runs", ["status"])


def downgrade() -> None:
    """删除工作流运行记录表。"""
    # 删除表
    op.drop_table("workflow_runs")