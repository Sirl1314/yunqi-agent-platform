"""阶段 58：考试答卷状态机、智能阅卷与员工岗位。

Revision ID: 0027
Revises: 0026
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0027"
down_revision: str | None = "0026"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """扩展试卷/答卷/作答表字段并新增员工岗位映射表。"""
    # 试卷：考试模式、乱序、时间窗、次数、范围、专注阈值
    op.add_column("training_exams", sa.Column("exam_mode", sa.String(20), nullable=False, server_default="standard"))
    op.add_column("training_exams", sa.Column("shuffle_questions", sa.Boolean(), nullable=False, server_default=sa.text("false")))
    op.add_column("training_exams", sa.Column("shuffle_options", sa.Boolean(), nullable=False, server_default=sa.text("false")))
    op.add_column("training_exams", sa.Column("start_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("training_exams", sa.Column("end_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("training_exams", sa.Column("max_attempts", sa.Integer(), nullable=False, server_default="0"))
    op.add_column("training_exams", sa.Column("scope_type", sa.String(20), nullable=False, server_default="all"))
    op.add_column("training_exams", sa.Column("target_user_ids", sa.JSON(), nullable=False, server_default=sa.text("'[]'::json")))
    op.add_column("training_exams", sa.Column("target_position_codes", sa.JSON(), nullable=False, server_default=sa.text("'[]'::json")))
    op.add_column("training_exams", sa.Column("focus_violation_limit", sa.Integer(), nullable=False, server_default="3"))
    # 答卷：状态机、服务端计时、随机卷快照、草稿、切屏与复核字段
    op.add_column("training_attempts", sa.Column("status", sa.String(20), nullable=False, server_default="graded"))
    op.add_column("training_attempts", sa.Column("deadline_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("training_attempts", sa.Column("question_order", sa.JSON(), nullable=False, server_default=sa.text("'[]'::json")))
    op.add_column("training_attempts", sa.Column("option_shuffle", sa.JSON(), nullable=False, server_default=sa.text("'{}'::json")))
    op.add_column("training_attempts", sa.Column("draft_answers", sa.JSON(), nullable=False, server_default=sa.text("'{}'::json")))
    op.add_column("training_attempts", sa.Column("focus_violations", sa.Integer(), nullable=False, server_default="0"))
    op.add_column("training_attempts", sa.Column("focus_events", sa.JSON(), nullable=False, server_default=sa.text("'[]'::json")))
    op.add_column("training_attempts", sa.Column("auto_submitted", sa.Boolean(), nullable=False, server_default=sa.text("false")))
    op.add_column("training_attempts", sa.Column("needs_manual_review", sa.Boolean(), nullable=False, server_default=sa.text("false")))
    op.add_column("training_attempts", sa.Column("manual_review_status", sa.String(20), nullable=False, server_default=""))
    op.add_column("training_attempts", sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False))
    op.create_index("ix_training_attempts_status", "training_attempts", ["status"])
    # 作答明细：判分方式、AI 置信度/明细、人工复核字段
    op.add_column("training_answers", sa.Column("grading_method", sa.String(20), nullable=False, server_default="rule"))
    op.add_column("training_answers", sa.Column("ai_confidence", sa.Float(), nullable=True))
    op.add_column("training_answers", sa.Column("ai_detail", sa.JSON(), nullable=False, server_default=sa.text("'{}'::json")))
    op.add_column("training_answers", sa.Column("needs_manual_review", sa.Boolean(), nullable=False, server_default=sa.text("false")))
    op.add_column("training_answers", sa.Column("manual_score", sa.Float(), nullable=True))
    op.add_column("training_answers", sa.Column("manual_note", sa.Text(), nullable=False, server_default=""))
    # 员工岗位映射表
    op.create_table(
        "training_user_positions",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("tenant_id", sa.String(36), nullable=False),
        sa.Column("user_id", sa.String(36), nullable=False),
        sa.Column("position_code", sa.String(80), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.UniqueConstraint("tenant_id", "user_id", "position_code", name="uq_training_user_position"),
    )
    op.create_index("ix_training_user_positions_tenant_id", "training_user_positions", ["tenant_id"])
    op.create_index("ix_training_user_positions_user_id", "training_user_positions", ["user_id"])


def downgrade() -> None:
    """回滚阶段 58 字段与表。"""
    op.drop_table("training_user_positions")
    for column in ("manual_note", "manual_score", "needs_manual_review", "ai_detail", "ai_confidence", "grading_method"):
        op.drop_column("training_answers", column)
    op.drop_index("ix_training_attempts_status", table_name="training_attempts")
    for column in (
        "updated_at",
        "manual_review_status",
        "needs_manual_review",
        "auto_submitted",
        "focus_events",
        "focus_violations",
        "draft_answers",
        "option_shuffle",
        "question_order",
        "deadline_at",
        "status",
    ):
        op.drop_column("training_attempts", column)
    for column in (
        "focus_violation_limit",
        "target_position_codes",
        "target_user_ids",
        "scope_type",
        "max_attempts",
        "end_at",
        "start_at",
        "shuffle_options",
        "shuffle_questions",
        "exam_mode",
    ):
        op.drop_column("training_exams", column)