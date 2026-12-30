"""阶段 60：培训考试异步阅卷状态与重试字段。

Revision ID: 0028
Revises: 0027
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0028"
down_revision: str | None = "0027"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """为答卷增加异步阅卷重试次数与错误摘要字段。"""
    # 已尝试的后台阅卷次数，用于限制重试并在超限时转人工
    op.add_column("training_attempts", sa.Column("grading_attempts", sa.Integer(), nullable=False, server_default="0"))
    # 最近一次后台阅卷错误摘要，成功阅卷后清空
    op.add_column("training_attempts", sa.Column("grading_error", sa.String(500), nullable=False, server_default=""))
    # 按状态与提交时间扫描待阅卷答卷的复合索引
    op.create_index("ix_training_attempts_status_submitted", "training_attempts", ["status", "submitted_at"])


def downgrade() -> None:
    """回退异步阅卷字段与索引。"""
    # 删除复合索引
    op.drop_index("ix_training_attempts_status_submitted", table_name="training_attempts")
    # 删除错误摘要字段
    op.drop_column("training_attempts", "grading_error")
    # 删除重试次数字段
    op.drop_column("training_attempts", "grading_attempts")
