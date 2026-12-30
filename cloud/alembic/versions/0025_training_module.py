"""阶段 46 / Stage B：员工培训模块结构化表。

Revision ID: 0025
Revises: 0024
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0025"
down_revision: str | None = "0024"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _id() -> sa.Column:
    # 统一 36 位 UUID 主键列
    return sa.Column("id", sa.String(36), primary_key=True)


def _ts(name: str, nullable: bool = False) -> sa.Column:
    # 统一带时区创建时间列，默认数据库当前时间
    return sa.Column(name, sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=nullable)


def upgrade() -> None:
    """创建培训模块全部结构化表。"""
    # 岗位表
    op.create_table(
        "training_positions",
        _id(),
        sa.Column("tenant_id", sa.String(36), sa.ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False),
        sa.Column("code", sa.String(60), nullable=False),
        sa.Column("name", sa.String(100), nullable=False),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        _ts("created_at"),
        sa.UniqueConstraint("tenant_id", "code", name="uq_training_position_code"),
    )
    op.create_index("ix_training_positions_tenant_id", "training_positions", ["tenant_id"])
    # 知识点表
    op.create_table(
        "training_knowledge_points",
        _id(),
        sa.Column("tenant_id", sa.String(36), sa.ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False),
        sa.Column("code", sa.String(80), nullable=False),
        sa.Column("title", sa.String(200), nullable=False),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        sa.Column("space", sa.String(32), nullable=False, server_default="training"),
        sa.Column("ref_chunk_ids", sa.JSON(), nullable=False),
        _ts("created_at"),
        sa.UniqueConstraint("tenant_id", "code", name="uq_training_knowledge_point_code"),
    )
    op.create_index("ix_training_knowledge_points_tenant_id", "training_knowledge_points", ["tenant_id"])
    # 岗位能力模型表
    op.create_table(
        "training_position_points",
        _id(),
        sa.Column("tenant_id", sa.String(36), nullable=False),
        sa.Column("position_id", sa.String(36), sa.ForeignKey("training_positions.id", ondelete="CASCADE"), nullable=False),
        sa.Column("knowledge_point_id", sa.String(36), sa.ForeignKey("training_knowledge_points.id", ondelete="CASCADE"), nullable=False),
        sa.Column("required_level", sa.Integer(), nullable=False, server_default="2"),
        sa.UniqueConstraint("position_id", "knowledge_point_id", name="uq_training_position_point"),
    )
    op.create_index("ix_training_position_points_tenant_id", "training_position_points", ["tenant_id"])
    # 课程表
    op.create_table(
        "training_courses",
        _id(),
        sa.Column("tenant_id", sa.String(36), sa.ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False),
        sa.Column("code", sa.String(80), nullable=False),
        sa.Column("title", sa.String(200), nullable=False),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        sa.Column("position_codes", sa.JSON(), nullable=False),
        sa.Column("status", sa.String(20), nullable=False, server_default="published"),
        sa.Column("owner_user_id", sa.String(36), nullable=True),
        sa.Column("order_no", sa.Integer(), nullable=False, server_default="0"),
        _ts("created_at"),
        _ts("updated_at"),
        sa.UniqueConstraint("tenant_id", "code", name="uq_training_course_code"),
    )
    op.create_index("ix_training_courses_tenant_id", "training_courses", ["tenant_id"])
    # 课时表
    op.create_table(
        "training_lessons",
        _id(),
        sa.Column("tenant_id", sa.String(36), nullable=False),
        sa.Column("course_id", sa.String(36), sa.ForeignKey("training_courses.id", ondelete="CASCADE"), nullable=False),
        sa.Column("title", sa.String(200), nullable=False),
        sa.Column("content_md", sa.Text(), nullable=False, server_default=""),
        sa.Column("order_no", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("knowledge_point_ids", sa.JSON(), nullable=False),
        sa.Column("kb_chunk_ids", sa.JSON(), nullable=False),
        sa.Column("duration_minutes", sa.Integer(), nullable=False, server_default="10"),
        _ts("created_at"),
    )
    op.create_index("ix_training_lessons_course_id", "training_lessons", ["course_id"])
    # 课时学习进度表
    op.create_table(
        "training_lesson_progress",
        _id(),
        sa.Column("tenant_id", sa.String(36), nullable=False),
        sa.Column("user_id", sa.String(36), nullable=False),
        sa.Column("lesson_id", sa.String(36), sa.ForeignKey("training_lessons.id", ondelete="CASCADE"), nullable=False),
        sa.Column("course_id", sa.String(36), nullable=False),
        _ts("completed_at"),
        sa.UniqueConstraint("tenant_id", "user_id", "lesson_id", name="uq_training_lesson_progress"),
    )
    op.create_index("ix_training_lesson_progress_user", "training_lesson_progress", ["tenant_id", "user_id"])
    # 题库表
    op.create_table(
        "training_questions",
        _id(),
        sa.Column("tenant_id", sa.String(36), sa.ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False),
        sa.Column("type", sa.String(20), nullable=False),
        sa.Column("stem", sa.Text(), nullable=False),
        sa.Column("options", sa.JSON(), nullable=False),
        sa.Column("answer", sa.JSON(), nullable=False),
        sa.Column("explanation", sa.Text(), nullable=False, server_default=""),
        sa.Column("difficulty", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("knowledge_point_ids", sa.JSON(), nullable=False),
        sa.Column("source_chunk_ids", sa.JSON(), nullable=False),
        sa.Column("source_label", sa.String(300), nullable=False, server_default=""),
        sa.Column("status", sa.String(20), nullable=False, server_default="draft"),
        sa.Column("valid_until", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_by", sa.String(36), nullable=True),
        _ts("created_at"),
        _ts("updated_at"),
    )
    op.create_index("ix_training_questions_tenant_status", "training_questions", ["tenant_id", "status"])
    # 试卷表
    op.create_table(
        "training_exams",
        _id(),
        sa.Column("tenant_id", sa.String(36), sa.ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False),
        sa.Column("title", sa.String(200), nullable=False),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        sa.Column("blueprint", sa.JSON(), nullable=False),
        sa.Column("pass_score", sa.Integer(), nullable=False, server_default="60"),
        sa.Column("duration_minutes", sa.Integer(), nullable=False, server_default="30"),
        sa.Column("status", sa.String(20), nullable=False, server_default="published"),
        sa.Column("created_by", sa.String(36), nullable=True),
        _ts("created_at"),
    )
    op.create_index("ix_training_exams_tenant_id", "training_exams", ["tenant_id"])
    # 试卷题目关联表
    op.create_table(
        "training_exam_questions",
        _id(),
        sa.Column("tenant_id", sa.String(36), nullable=False),
        sa.Column("exam_id", sa.String(36), sa.ForeignKey("training_exams.id", ondelete="CASCADE"), nullable=False),
        sa.Column("question_id", sa.String(36), sa.ForeignKey("training_questions.id", ondelete="CASCADE"), nullable=False),
        sa.Column("score", sa.Float(), nullable=False, server_default="5"),
        sa.Column("order_no", sa.Integer(), nullable=False, server_default="0"),
        sa.UniqueConstraint("exam_id", "question_id", name="uq_training_exam_question"),
    )
    op.create_index("ix_training_exam_questions_exam_id", "training_exam_questions", ["exam_id"])
    # 考试作答记录表
    op.create_table(
        "training_attempts",
        _id(),
        sa.Column("tenant_id", sa.String(36), nullable=False),
        sa.Column("user_id", sa.String(36), nullable=False),
        sa.Column("exam_id", sa.String(36), sa.ForeignKey("training_exams.id", ondelete="CASCADE"), nullable=False),
        sa.Column("score", sa.Float(), nullable=False, server_default="0"),
        sa.Column("passed", sa.Boolean(), nullable=False, server_default="false"),
        _ts("started_at"),
        sa.Column("submitted_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index("ix_training_attempts_user", "training_attempts", ["tenant_id", "user_id"])
    # 作答明细表
    op.create_table(
        "training_answers",
        _id(),
        sa.Column("tenant_id", sa.String(36), nullable=False),
        sa.Column("attempt_id", sa.String(36), sa.ForeignKey("training_attempts.id", ondelete="CASCADE"), nullable=False),
        sa.Column("user_id", sa.String(36), nullable=False),
        sa.Column("question_id", sa.String(36), sa.ForeignKey("training_questions.id", ondelete="CASCADE"), nullable=False),
        sa.Column("answer", sa.JSON(), nullable=False),
        sa.Column("correct", sa.Boolean(), nullable=False, server_default="false"),
        sa.Column("score", sa.Float(), nullable=False, server_default="0"),
        sa.Column("max_score", sa.Float(), nullable=False, server_default="5"),
        sa.Column("feedback", sa.Text(), nullable=False, server_default=""),
        _ts("created_at"),
        sa.UniqueConstraint("attempt_id", "question_id", name="uq_training_answer"),
    )
    op.create_index("ix_training_answers_user_question", "training_answers", ["tenant_id", "user_id", "question_id"])
    # 单题练习记录表
    op.create_table(
        "training_practice_records",
        _id(),
        sa.Column("tenant_id", sa.String(36), nullable=False),
        sa.Column("user_id", sa.String(36), nullable=False),
        sa.Column("question_id", sa.String(36), sa.ForeignKey("training_questions.id", ondelete="CASCADE"), nullable=False),
        sa.Column("answer", sa.JSON(), nullable=False),
        sa.Column("correct", sa.Boolean(), nullable=False, server_default="false"),
        sa.Column("score", sa.Float(), nullable=False, server_default="0"),
        sa.Column("feedback", sa.Text(), nullable=False, server_default=""),
        _ts("created_at"),
    )
    op.create_index("ix_training_practice_records_user", "training_practice_records", ["tenant_id", "user_id"])
    # 培训任务表
    op.create_table(
        "training_assignments",
        _id(),
        sa.Column("tenant_id", sa.String(36), nullable=False),
        sa.Column("user_id", sa.String(36), nullable=False),
        sa.Column("title", sa.String(200), nullable=False, server_default=""),
        sa.Column("source", sa.String(30), nullable=False, server_default="manual"),
        sa.Column("source_ref", sa.String(120), nullable=False, server_default=""),
        sa.Column("knowledge_point_ids", sa.JSON(), nullable=False),
        sa.Column("course_ids", sa.JSON(), nullable=False),
        sa.Column("question_ids", sa.JSON(), nullable=False),
        sa.Column("scenario_ids", sa.JSON(), nullable=False),
        sa.Column("status", sa.String(20), nullable=False, server_default="open"),
        sa.Column("due_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_by", sa.String(36), nullable=True),
        _ts("created_at"),
        _ts("updated_at"),
    )
    op.create_index("ix_training_assignments_user", "training_assignments", ["tenant_id", "user_id"])
    # 陪练场景表
    op.create_table(
        "training_scenarios",
        _id(),
        sa.Column("tenant_id", sa.String(36), sa.ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False),
        sa.Column("code", sa.String(80), nullable=False),
        sa.Column("title", sa.String(200), nullable=False),
        sa.Column("role", sa.String(100), nullable=False, server_default=""),
        sa.Column("customer_role", sa.String(100), nullable=False, server_default=""),
        sa.Column("background", sa.Text(), nullable=False, server_default=""),
        sa.Column("script", sa.JSON(), nullable=False),
        sa.Column("rubric", sa.JSON(), nullable=False),
        sa.Column("knowledge_point_ids", sa.JSON(), nullable=False),
        sa.Column("status", sa.String(20), nullable=False, server_default="published"),
        _ts("created_at"),
        sa.UniqueConstraint("tenant_id", "code", name="uq_training_scenario_code"),
    )
    # 陪练记录表
    op.create_table(
        "training_roleplay_sessions",
        _id(),
        sa.Column("tenant_id", sa.String(36), nullable=False),
        sa.Column("user_id", sa.String(36), nullable=False),
        sa.Column("scenario_id", sa.String(36), sa.ForeignKey("training_scenarios.id", ondelete="CASCADE"), nullable=False),
        sa.Column("transcript", sa.JSON(), nullable=False),
        sa.Column("score", sa.JSON(), nullable=False),
        sa.Column("feedback", sa.Text(), nullable=False, server_default=""),
        _ts("created_at"),
    )
    op.create_index("ix_training_roleplay_sessions_user", "training_roleplay_sessions", ["tenant_id", "user_id"])
    # 业务事件表
    op.create_table(
        "training_events",
        _id(),
        sa.Column("tenant_id", sa.String(36), nullable=False),
        sa.Column("user_id", sa.String(36), nullable=False),
        sa.Column("event_type", sa.String(40), nullable=False),
        sa.Column("payload", sa.JSON(), nullable=False),
        sa.Column("knowledge_point_ids", sa.JSON(), nullable=False),
        sa.Column("processed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_by", sa.String(36), nullable=True),
        _ts("created_at"),
    )
    op.create_index("ix_training_events_tenant_user", "training_events", ["tenant_id", "user_id"])
    # 证书表
    op.create_table(
        "training_certificates",
        _id(),
        sa.Column("tenant_id", sa.String(36), nullable=False),
        sa.Column("user_id", sa.String(36), nullable=False),
        sa.Column("cert_type", sa.String(40), nullable=False, server_default="course_completion"),
        sa.Column("title", sa.String(200), nullable=False),
        sa.Column("hours", sa.Float(), nullable=False, server_default="0"),
        _ts("issued_at"),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("source", sa.String(120), nullable=False, server_default=""),
        _ts("created_at"),
    )
    op.create_index("ix_training_certificates_user", "training_certificates", ["tenant_id", "user_id"])
    # 学时表
    op.create_table(
        "training_hours",
        _id(),
        sa.Column("tenant_id", sa.String(36), nullable=False),
        sa.Column("user_id", sa.String(36), nullable=False),
        sa.Column("title", sa.String(200), nullable=False),
        sa.Column("hours", sa.Float(), nullable=False, server_default="0"),
        sa.Column("source", sa.String(120), nullable=False, server_default="manual"),
        _ts("occurred_at"),
        _ts("created_at"),
    )
    op.create_index("ix_training_hours_user", "training_hours", ["tenant_id", "user_id"])


def downgrade() -> None:
    """按依赖逆序删除培训模块表。"""
    # 逐表删除
    for table in (
        "training_hours",
        "training_certificates",
        "training_events",
        "training_roleplay_sessions",
        "training_scenarios",
        "training_assignments",
        "training_practice_records",
        "training_answers",
        "training_attempts",
        "training_exam_questions",
        "training_exams",
        "training_questions",
        "training_lesson_progress",
        "training_lessons",
        "training_courses",
        "training_position_points",
        "training_knowledge_points",
        "training_positions",
    ):
        # 删除单表
        op.drop_table(table)