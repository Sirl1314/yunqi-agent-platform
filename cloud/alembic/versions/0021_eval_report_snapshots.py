"""阶段 42：新增云端集中评测报表快照表

Revision ID: 0021
Revises: 0020
Create Date: 2026-12-27
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0021"
down_revision: str | None = "0020"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """创建 eval_report_snapshots 表与索引：按租户+账号+类型+业务键唯一。"""
    # 创建报表快照表
    op.create_table(
        "eval_report_snapshots",
        # 主键
        sa.Column("id", sa.String(length=36), nullable=False),
        # 所属租户（外键级联删除）
        sa.Column("tenant_id", sa.String(length=36), nullable=False),
        # 所属账号
        sa.Column("user_id", sa.String(length=36), nullable=False),
        # 报表类型
        sa.Column("report_type", sa.String(length=40), nullable=False),
        # 业务键
        sa.Column("report_key", sa.String(length=120), nullable=False),
        # 可读标题
        sa.Column("title", sa.String(length=200), nullable=False, server_default=""),
        # 报表载荷 JSON
        sa.Column("payload", sa.JSON(), nullable=False),
        # 创建时间
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        # 更新时间
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        # 外键指向租户
        sa.ForeignKeyConstraint(["tenant_id"], ["tenants.id"], ondelete="CASCADE"),
        # 主键约束
        sa.PrimaryKeyConstraint("id"),
        # 同账号同类型同业务键唯一
        sa.UniqueConstraint("tenant_id", "user_id", "report_type", "report_key", name="uq_eval_report_scope_key"),
    )
    # 租户维度索引（平台/租户视图按租户过滤）
    op.create_index("ix_eval_report_snapshots_tenant_id", "eval_report_snapshots", ["tenant_id"])
    # 账号维度索引
    op.create_index("ix_eval_report_snapshots_user_id", "eval_report_snapshots", ["user_id"])
    # 报表类型索引
    op.create_index("ix_eval_report_snapshots_report_type", "eval_report_snapshots", ["report_type"])


def downgrade() -> None:
    """回滚：删除索引与表。"""
    # 删除索引
    op.drop_index("ix_eval_report_snapshots_report_type", table_name="eval_report_snapshots")
    op.drop_index("ix_eval_report_snapshots_user_id", table_name="eval_report_snapshots")
    op.drop_index("ix_eval_report_snapshots_tenant_id", table_name="eval_report_snapshots")
    # 删除表
    op.drop_table("eval_report_snapshots")