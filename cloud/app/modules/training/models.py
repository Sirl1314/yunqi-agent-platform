"""阶段 46 / Stage B：员工培训模块 ORM 模型。

培训运行数据全部落 PostgreSQL 结构化表，不进入向量库；所有租户级表强制 tenant_id 隔离。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import JSON, Boolean, DateTime, Float, ForeignKey, Integer, String, Text, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


def _uuid() -> str:
    # 统一 36 位 UUID 主键
    return str(uuid4())


class TrainingPosition(Base):
    """岗位定义：租户内岗位能力模型入口。"""

    __tablename__ = "training_positions"
    # 同一租户岗位编码唯一
    __table_args__ = (UniqueConstraint("tenant_id", "code", name="uq_training_position_code"),)

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 岗位编码
    code: Mapped[str] = mapped_column(String(60), nullable=False)
    # 岗位名称
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    # 岗位说明
    description: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class TrainingKnowledgePoint(Base):
    """知识点：课程、题库、任务和业务事件归因共用。"""

    __tablename__ = "training_knowledge_points"
    # 同一租户知识点编码唯一
    __table_args__ = (UniqueConstraint("tenant_id", "code", name="uq_training_knowledge_point_code"),)

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 知识点编码
    code: Mapped[str] = mapped_column(String(80), nullable=False)
    # 知识点标题
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    # 知识点说明
    description: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 所属知识空间
    space: Mapped[str] = mapped_column(String(32), default="training", nullable=False)
    # 关联知识库块 ID 列表
    ref_chunk_ids: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 阶段 61：关联知识库文档 ID 列表（企业知识库或平台公共库文档，作为知识点的学习依据来源）
    source_document_ids: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class TrainingPositionPoint(Base):
    """岗位能力模型：岗位与知识点要求等级映射。"""

    __tablename__ = "training_position_points"
    # 同一岗位同一知识点只保留一条
    __table_args__ = (UniqueConstraint("position_id", "knowledge_point_id", name="uq_training_position_point"),)

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 岗位 ID
    position_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("training_positions.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 知识点 ID
    knowledge_point_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("training_knowledge_points.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 要求等级：1 了解 / 2 掌握 / 3 精通
    required_level: Mapped[int] = mapped_column(Integer, default=2, nullable=False)


class TrainingCourse(Base):
    """课程：含若干 Markdown 微课。"""

    __tablename__ = "training_courses"
    # 同一租户课程编码唯一
    __table_args__ = (UniqueConstraint("tenant_id", "code", name="uq_training_course_code"),)

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 课程编码
    code: Mapped[str] = mapped_column(String(80), nullable=False)
    # 课程标题
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    # 课程简介
    description: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 适用岗位编码列表
    position_codes: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 状态：draft / published
    status: Mapped[str] = mapped_column(String(20), default="published", index=True, nullable=False)
    # 课程负责人
    owner_user_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 排序
    order_no: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    # 更新时间
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class TrainingLesson(Base):
    """课时/微课：Markdown 正文，关联知识点与知识库块。"""

    __tablename__ = "training_lessons"

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 所属课程
    course_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("training_courses.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 课时标题
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    # Markdown 正文
    content_md: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 课时顺序
    order_no: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 关联知识点 ID 列表
    knowledge_point_ids: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 关联知识库块 ID 列表
    kb_chunk_ids: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 预计学习分钟数
    duration_minutes: Mapped[int] = mapped_column(Integer, default=10, nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class TrainingLessonProgress(Base):
    """员工课时学习进度：完成记录幂等。"""

    __tablename__ = "training_lesson_progress"
    # 同一员工同一课时只保留一条完成记录
    __table_args__ = (UniqueConstraint("tenant_id", "user_id", "lesson_id", name="uq_training_lesson_progress"),)

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 员工账号
    user_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 课时 ID
    lesson_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("training_lessons.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 课程 ID
    course_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 完成时间
    completed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class TrainingQuestion(Base):
    """题库：AI 生成只能 draft，人工审核 approved 后才能进正式考试。"""

    __tablename__ = "training_questions"

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 题型：single / multiple / judge / concept / essay / case / report_fix
    type: Mapped[str] = mapped_column(String(20), nullable=False)
    # 题干
    stem: Mapped[str] = mapped_column(Text, nullable=False)
    # 选项列表 [{key,text}]
    options: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list, nullable=False)
    # 标准答案（单选/判断为字符串，多选为字符串数组，案例为参考答案文本）
    answer: Mapped[Any] = mapped_column(JSON, default=dict, nullable=False)
    # 解析
    explanation: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 难度 1 易 / 2 中 / 3 难
    difficulty: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    # 关联知识点 ID 列表
    knowledge_point_ids: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 来源知识块 ID 列表
    source_chunk_ids: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 来源标注（种子或人工可读来源说明）
    source_label: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    # 状态：draft / approved / expired
    status: Mapped[str] = mapped_column(String(20), default="draft", index=True, nullable=False)
    # 有效期
    valid_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 创建人
    created_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    # 更新时间
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class TrainingExam(Base):
    """试卷/考试配置：支持蓝图组卷与人工指定题目。"""

    __tablename__ = "training_exams"

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 试卷标题
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    # 试卷说明
    description: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 蓝图配置（题数、知识点、难度等）
    blueprint: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    # 及格分数线（百分制）
    pass_score: Mapped[int] = mapped_column(Integer, default=60, nullable=False)
    # 考试时长（分钟）
    duration_minutes: Mapped[int] = mapped_column(Integer, default=30, nullable=False)
    # 状态：draft / published / archived
    status: Mapped[str] = mapped_column(String(20), default="published", index=True, nullable=False)
    # 阶段 58：考试模式 standard 普通测验 / focus 专注模式
    exam_mode: Mapped[str] = mapped_column(String(20), default="standard", nullable=False)
    # 阶段 58：题目乱序
    shuffle_questions: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # 阶段 58：选项乱序
    shuffle_options: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # 阶段 58：开考时间（空不限制）
    start_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 阶段 58：截止时间（空不限制）
    end_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 阶段 58：可考次数（0 表示不限）
    max_attempts: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 阶段 58：发布范围 all 全员 / users 指定员工 / position 岗位
    scope_type: Mapped[str] = mapped_column(String(20), default="all", nullable=False)
    # 阶段 58：指定员工 ID 列表
    target_user_ids: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 阶段 58：目标岗位编码列表
    target_position_codes: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 阶段 58：专注模式切屏超限强制交卷阈值
    focus_violation_limit: Mapped[int] = mapped_column(Integer, default=3, nullable=False)
    # 创建人
    created_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class TrainingExamQuestion(Base):
    """试卷题目关联与分值。"""

    __tablename__ = "training_exam_questions"
    # 同一试卷同一题目只出现一次
    __table_args__ = (UniqueConstraint("exam_id", "question_id", name="uq_training_exam_question"),)

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 试卷 ID
    exam_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("training_exams.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 题目 ID
    question_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("training_questions.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 分值
    score: Mapped[float] = mapped_column(Float, default=5.0, nullable=False)
    # 顺序
    order_no: Mapped[int] = mapped_column(Integer, default=0, nullable=False)


class TrainingAttempt(Base):
    """考试作答记录：一次提交对应一条记录。"""

    __tablename__ = "training_attempts"

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 员工账号
    user_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 试卷 ID
    exam_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("training_exams.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 得分（百分制）
    score: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    # 是否通过
    passed: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # 开始时间
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    # 提交时间
    submitted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 阶段 58：答卷状态 in_progress / pending_review / graded
    status: Mapped[str] = mapped_column(String(20), default="in_progress", index=True, nullable=False)
    # 阶段 58：服务端截止时间
    deadline_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 阶段 58：随机卷快照 [{question_id, score, order_no}]
    question_order: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list, nullable=False)
    # 阶段 58：选项乱序快照 {question_id: [key,...]}
    option_shuffle: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    # 阶段 58：自动保存的草稿答案 {question_id: answer}
    draft_answers: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    # 阶段 58：专注模式切屏次数
    focus_violations: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 阶段 58：切屏事件明细
    focus_events: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list, nullable=False)
    # 阶段 58：是否因超时/切屏自动交卷
    auto_submitted: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # 阶段 58：是否需要人工复核
    needs_manual_review: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # 阶段 58：人工复核状态 pending / completed（空为不需要）
    manual_review_status: Mapped[str] = mapped_column(String(20), default="", nullable=False)
    # 阶段 60：异步阅卷已尝试次数（用于限制失败重试并转人工兜底）
    grading_attempts: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 阶段 60：最近一次异步阅卷异常摘要（成功时清空）
    grading_error: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    # 阶段 58：最近更新时间
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class TrainingAnswer(Base):
    """考试作答明细：错题本来源。"""

    __tablename__ = "training_answers"
    # 同一次作答同一题只保留一条
    __table_args__ = (UniqueConstraint("attempt_id", "question_id", name="uq_training_answer"),)

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 作答记录 ID
    attempt_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("training_attempts.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 员工账号（冗余便于错题查询）
    user_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 题目 ID
    question_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("training_questions.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 用户作答
    answer: Mapped[Any] = mapped_column(JSON, default=dict, nullable=False)
    # 是否正确
    correct: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # 本题得分
    score: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    # 题目满分
    max_score: Mapped[float] = mapped_column(Float, default=5.0, nullable=False)
    # 反馈/讲解
    feedback: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 阶段 58：判分方式 rule / ai / fallback / manual
    grading_method: Mapped[str] = mapped_column(String(20), default="rule", nullable=False)
    # 阶段 58：AI 评分置信度
    ai_confidence: Mapped[float | None] = mapped_column(Float, nullable=True)
    # 阶段 58：AI 评分明细（命中/缺失要点等）
    ai_detail: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    # 阶段 58：是否需要人工复核
    needs_manual_review: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # 阶段 58：人工复核分数
    manual_score: Mapped[float | None] = mapped_column(Float, nullable=True)
    # 阶段 58：人工复核备注
    manual_note: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class TrainingPracticeRecord(Base):
    """单题练习记录：供 MCP 随堂测验与错题统计使用。"""

    __tablename__ = "training_practice_records"

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 员工账号
    user_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 题目 ID
    question_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("training_questions.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 用户作答
    answer: Mapped[Any] = mapped_column(JSON, default=dict, nullable=False)
    # 是否正确
    correct: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # 得分
    score: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    # 反馈
    feedback: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class TrainingAssignment(Base):
    """培训任务：由业务事件、考试失败或人工创建。"""

    __tablename__ = "training_assignments"

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 指派员工
    user_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 任务标题
    title: Mapped[str] = mapped_column(String(200), default="", nullable=False)
    # 来源：report_review / policy_update / manual / exam_failed
    source: Mapped[str] = mapped_column(String(30), default="manual", nullable=False)
    # 来源业务引用 ID
    source_ref: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    # 关联知识点 ID
    knowledge_point_ids: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 推荐课程 ID
    course_ids: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 推荐题目 ID
    question_ids: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 推荐陪练场景 ID
    scenario_ids: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 状态：open / in_progress / passed / overdue
    status: Mapped[str] = mapped_column(String(20), default="open", index=True, nullable=False)
    # 截止时间
    due_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 创建人
    created_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    # 更新时间
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class TrainingScenario(Base):
    """AI 陪练场景剧本与评分 Rubric。"""

    __tablename__ = "training_scenarios"
    # 同一租户场景编码唯一
    __table_args__ = (UniqueConstraint("tenant_id", "code", name="uq_training_scenario_code"),)

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 场景编码
    code: Mapped[str] = mapped_column(String(80), nullable=False)
    # 场景标题
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    # AI 扮演角色
    role: Mapped[str] = mapped_column(String(100), default="", nullable=False)
    # 用户扮演角色
    customer_role: Mapped[str] = mapped_column(String(100), default="", nullable=False)
    # 背景说明
    background: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 对话剧本（阶段/开场白/提示）
    script: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    # 评分 Rubric（criteria: [{id,name,keywords,weight}]）
    rubric: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    # 关联知识点 ID
    knowledge_point_ids: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 状态：published / archived
    status: Mapped[str] = mapped_column(String(20), default="published", index=True, nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class TrainingRoleplaySession(Base):
    """陪练记录与评分。"""

    __tablename__ = "training_roleplay_sessions"

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 员工账号
    user_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 场景 ID
    scenario_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("training_scenarios.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 对话记录
    transcript: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list, nullable=False)
    # 评分明细
    score: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    # 反馈建议
    feedback: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class TrainingEvent(Base):
    """业务事件：报告退回、质检扣分、低置信、客诉、政策更新等。"""

    __tablename__ = "training_events"

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 目标员工账号
    user_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 事件类型
    event_type: Mapped[str] = mapped_column(String(40), index=True, nullable=False)
    # 事件负载
    payload: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    # 归因知识点 ID
    knowledge_point_ids: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 处理时间（已生成任务）
    processed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 创建人
    created_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class TrainingCertificate(Base):
    """培训证书/认证记录。"""

    __tablename__ = "training_certificates"

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 员工账号
    user_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 证书类型
    cert_type: Mapped[str] = mapped_column(String(40), default="course_completion", nullable=False)
    # 证书标题
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    # 学时数
    hours: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    # 颁发时间
    issued_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    # 到期时间
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 来源标识（幂等键，如 exam:<id>）
    source: Mapped[str] = mapped_column(String(120), default="", index=True, nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class TrainingHour(Base):
    """继续教育学时记录。"""

    __tablename__ = "training_hours"

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 员工账号
    user_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 学时标题
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    # 学时数
    hours: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    # 来源
    source: Mapped[str] = mapped_column(String(120), default="manual", nullable=False)
    # 发生时间
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class TrainingUserPosition(Base):
    """阶段 58：员工培训岗位归属，用于考试/任务按岗位范围过滤。"""

    __tablename__ = "training_user_positions"
    # 同一租户同一员工同一岗位只保留一条
    __table_args__ = (UniqueConstraint("tenant_id", "user_id", "position_code", name="uq_training_user_position"),)

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 员工账号
    user_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 岗位编码
    position_code: Mapped[str] = mapped_column(String(80), nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
