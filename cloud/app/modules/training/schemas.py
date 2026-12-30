"""阶段 46 / Stage B：员工培训模块请求与响应 Schema。"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

from app.core.config import settings


class PositionView(BaseModel):
    """岗位视图。"""

    id: str
    code: str
    name: str
    description: str
    knowledge_points: list[dict[str, Any]] = Field(default_factory=list)


class KnowledgePointView(BaseModel):
    """知识点视图。"""

    id: str
    code: str
    title: str
    description: str
    space: str
    ref_chunk_ids: list[str]
    # 阶段 61：关联知识库文档 ID 列表
    source_document_ids: list[str] = Field(default_factory=list)


class KnowledgePointCreateRequest(BaseModel):
    """阶段 61：新增知识点请求。"""

    # 知识点编码，留空时由服务端生成
    code: str | None = Field(default=None, max_length=80)
    # 知识点标题
    title: str = Field(min_length=1, max_length=200)
    # 知识点说明
    description: str = ""
    # 所属知识空间：policy/manual/case/training 等
    space: str = Field(default="training", max_length=32)
    # 关联知识库文档 ID 列表
    source_document_ids: list[str] = Field(default_factory=list)


class KnowledgePointUpdateRequest(BaseModel):
    """阶段 61：更新知识点请求（仅传需要修改的字段）。"""

    # 知识点标题
    title: str | None = Field(default=None, min_length=1, max_length=200)
    # 知识点说明
    description: str | None = None
    # 所属知识空间
    space: str | None = Field(default=None, max_length=32)
    # 关联知识库文档 ID 列表
    source_document_ids: list[str] | None = None


class PositionPointInput(BaseModel):
    """阶段 61：岗位要求的单个知识点与要求等级。"""

    # 知识点 ID
    knowledge_point_id: str
    # 要求等级：1 了解 / 2 掌握 / 3 精通
    required_level: int = Field(default=2, ge=1, le=3)


class PositionCreateRequest(BaseModel):
    """阶段 61：新增岗位请求。"""

    # 岗位编码，留空时由服务端生成
    code: str | None = Field(default=None, max_length=60)
    # 岗位名称
    name: str = Field(min_length=1, max_length=100)
    # 岗位说明
    description: str = ""
    # 岗位要求知识点
    points: list[PositionPointInput] = Field(default_factory=list)


class PositionUpdateRequest(BaseModel):
    """阶段 61：更新岗位请求（仅传需要修改的字段）。"""

    # 岗位名称
    name: str | None = Field(default=None, min_length=1, max_length=100)
    # 岗位说明
    description: str | None = None
    # 岗位要求知识点（传入时整组替换）
    points: list[PositionPointInput] | None = None


class LessonView(BaseModel):
    """课时视图。"""

    id: str
    course_id: str
    title: str
    content_md: str
    order_no: int
    knowledge_point_ids: list[str]
    kb_chunk_ids: list[str]
    duration_minutes: int
    completed: bool = False


class CourseView(BaseModel):
    """课程视图（列表不含课时正文）。"""

    id: str
    code: str
    title: str
    description: str
    position_codes: list[str]
    status: str
    order_no: int
    lesson_count: int = 0
    completed_lessons: int = 0


class CourseDetailView(CourseView):
    """课程详情：含课时正文与完成状态。"""

    lessons: list[LessonView] = Field(default_factory=list)


class LessonCreateRequest(BaseModel):
    """新增/更新课时请求。"""

    title: str = Field(min_length=1, max_length=200)
    content_md: str = ""
    order_no: int = 0
    knowledge_point_ids: list[str] = Field(default_factory=list)
    kb_chunk_ids: list[str] = Field(default_factory=list)
    duration_minutes: int = Field(default=10, ge=1, le=600)


class CourseCreateRequest(BaseModel):
    """新增课程请求。"""

    code: str | None = Field(default=None, max_length=80)
    title: str = Field(min_length=1, max_length=200)
    description: str = ""
    position_codes: list[str] = Field(default_factory=list)
    status: Literal["draft", "published"] = "published"
    order_no: int = 0
    lessons: list[LessonCreateRequest] = Field(default_factory=list)


class CourseUpdateRequest(BaseModel):
    """更新课程元数据请求。"""

    title: str | None = Field(default=None, max_length=200)
    description: str | None = None
    position_codes: list[str] | None = None
    status: Literal["draft", "published"] | None = None
    order_no: int | None = None


class LessonUpdateRequest(BaseModel):
    """阶段 58：更新课时请求。"""

    # 可选更新字段
    title: str | None = Field(default=None, min_length=1, max_length=200)
    content_md: str | None = None
    order_no: int | None = None
    knowledge_point_ids: list[str] | None = None
    kb_chunk_ids: list[str] | None = None
    duration_minutes: int | None = Field(default=None, ge=1, le=600)


class QuestionCreateRequest(BaseModel):
    """新增题目请求；AI 生成只能为 draft，人工审核请求会改状态。"""

    type: Literal["single", "multiple", "judge", "concept", "essay", "case", "report_fix"]
    stem: str = Field(min_length=1)
    options: list[dict[str, Any]] = Field(default_factory=list)
    answer: Any
    explanation: str = ""
    difficulty: int = Field(default=1, ge=1, le=3)
    knowledge_point_ids: list[str] = Field(default_factory=list)
    knowledge_point_codes: list[str] = Field(default_factory=list)
    source_chunk_ids: list[str] = Field(default_factory=list)
    source_label: str = Field(default="", max_length=300)
    status: Literal["draft", "approved", "expired"] = "draft"
    valid_until: datetime | None = None


class QuestionUpdateRequest(BaseModel):
    """阶段 58：管理端编辑题目请求。"""

    # 可选更新字段
    type: Literal["single", "multiple", "judge", "concept", "essay", "case", "report_fix"] | None = None
    stem: str | None = Field(default=None, min_length=1)
    options: list[dict[str, Any]] | None = None
    answer: Any | None = None
    explanation: str | None = None
    difficulty: int | None = Field(default=None, ge=1, le=3)
    knowledge_point_ids: list[str] | None = None
    source_label: str | None = Field(default=None, max_length=300)
    status: Literal["draft", "approved", "expired"] | None = None


class QuestionReviewRequest(BaseModel):
    """题目审核请求：approved 才能进正式考试。"""

    status: Literal["draft", "approved", "expired"]


class QuestionView(BaseModel):
    """管理端题目完整视图。"""

    id: str
    type: str
    stem: str
    options: list[dict[str, Any]]
    answer: Any
    explanation: str
    difficulty: int
    knowledge_point_ids: list[str]
    source_chunk_ids: list[str]
    source_label: str
    status: str
    valid_until: datetime | None = None
    created_at: datetime | None = None


class QuestionPublicView(BaseModel):
    """考生题目视图：不返回标准答案与解析。"""

    id: str
    type: str
    stem: str
    options: list[dict[str, Any]]
    difficulty: int
    knowledge_point_ids: list[str]
    score: float = 0.0


class ExamCreateRequest(BaseModel):
    """创建试卷请求：支持指定题目或按知识点/题型/难度蓝图自动抽题。"""

    title: str = Field(min_length=1, max_length=200)
    description: str = ""
    question_ids: list[str] = Field(default_factory=list)
    blueprint: dict[str, Any] = Field(default_factory=dict)
    pass_score: int = Field(default=60, ge=0, le=100)
    # 阶段 52：默认考试时长改为读取共享配置，避免写死 30 分钟
    duration_minutes: int = Field(
        default_factory=lambda: settings.training_exam_default_duration_minutes, ge=1, le=600
    )
    status: Literal["draft", "published", "archived"] = "published"
    # 阶段 58：考试模式与防作弊/乱序/次数/时间窗/范围配置
    exam_mode: Literal["standard", "focus"] = "standard"
    shuffle_questions: bool = False
    shuffle_options: bool = False
    start_at: datetime | None = None
    end_at: datetime | None = None
    max_attempts: int = Field(default=0, ge=0, le=100)
    scope_type: Literal["all", "users", "position"] = "all"
    target_user_ids: list[str] = Field(default_factory=list)
    target_position_codes: list[str] = Field(default_factory=list)
    focus_violation_limit: int = Field(default_factory=lambda: settings.training_exam_default_focus_violation_limit, ge=1, le=20)


class ExamUpdateRequest(BaseModel):
    """阶段 58：更新试卷配置/状态/题目列表。"""

    title: str | None = Field(default=None, min_length=1, max_length=200)
    description: str | None = None
    question_ids: list[str] | None = None
    blueprint: dict[str, Any] | None = None
    pass_score: int | None = Field(default=None, ge=0, le=100)
    duration_minutes: int | None = Field(default=None, ge=1, le=600)
    status: Literal["draft", "published", "archived"] | None = None
    exam_mode: Literal["standard", "focus"] | None = None
    shuffle_questions: bool | None = None
    shuffle_options: bool | None = None
    start_at: datetime | None = None
    end_at: datetime | None = None
    max_attempts: int | None = Field(default=None, ge=0, le=100)
    scope_type: Literal["all", "users", "position"] | None = None
    target_user_ids: list[str] | None = None
    target_position_codes: list[str] | None = None
    focus_violation_limit: int | None = Field(default=None, ge=1, le=20)


class ExamView(BaseModel):
    """试卷列表视图。"""

    id: str
    title: str
    description: str
    blueprint: dict[str, Any]
    pass_score: int
    duration_minutes: int
    status: str
    question_count: int = 0
    # 阶段 58：考试配置与窗口信息
    exam_mode: str = "standard"
    shuffle_questions: bool = False
    shuffle_options: bool = False
    start_at: datetime | None = None
    end_at: datetime | None = None
    max_attempts: int = 0
    scope_type: str = "all"
    target_user_ids: list[str] = Field(default_factory=list)
    target_position_codes: list[str] = Field(default_factory=list)
    focus_violation_limit: int = 3
    # 阶段 58：是否在开考窗口内 / 当前账号已用次数（学员列表计算）
    window_state: str = "open"
    attempts_used: int = 0


class ExamDetailView(BaseModel):
    """考生试卷详情：题目脱敏。"""

    exam: ExamView
    questions: list[QuestionPublicView]


class AnswerSubmitItem(BaseModel):
    """单题作答。"""

    question_id: str
    answer: Any


class ExamSubmitRequest(BaseModel):
    """整卷提交。"""

    answers: list[AnswerSubmitItem]


class AnswerResultView(BaseModel):
    """单题判分结果。"""

    question_id: str
    correct: bool
    score: float
    max_score: float
    answer: Any
    standard_answer: Any
    explanation: str
    feedback: str


class ExamSubmitResponse(BaseModel):
    """整卷提交结果。"""

    attempt_id: str
    exam_id: str
    score: float
    passed: bool
    answers: list[AnswerResultView]


class ExamStartRequest(BaseModel):
    """阶段 58：开始考试请求（空对象即可）。"""

    # 预留扩展字段
    extra: dict[str, Any] = Field(default_factory=dict)


class ExamStartResponse(BaseModel):
    """阶段 58：开始/恢复考试返回服务端计时、随机卷与草稿。"""

    # 作答记录 ID
    attempt_id: str
    # 试卷视图
    exam: ExamView
    # 本次快照题目（已按乱序规则排列，选项已按快照重排）
    questions: list[QuestionPublicView]
    # 开始时间
    started_at: datetime
    # 服务端截止时间
    deadline_at: datetime | None = None
    # 已自动保存的草稿答案
    draft_answers: dict[str, Any] = Field(default_factory=dict)
    # 当前切屏次数
    focus_violations: int = 0
    # 是否恢复已存在的进行中答卷
    resumed: bool = False


class ExamSaveRequest(BaseModel):
    """阶段 58：自动保存草稿与专注模式切屏上报。"""

    # 当前全部答案
    answers: list["AnswerSubmitItem"] = Field(default_factory=list)
    # 切屏次数（客户端累计）
    focus_violations: int = Field(default=0, ge=0)
    # 切屏事件
    focus_events: list[dict[str, Any]] = Field(default_factory=list)


class AnswerResultView(BaseModel):
    """单题判分结果。"""

    question_id: str
    correct: bool
    score: float
    max_score: float
    answer: Any
    standard_answer: Any
    explanation: str
    feedback: str
    # 阶段 58：题目回显（题干/题型/选项），用于成绩页逐题解析
    stem: str = ""
    question_type: str = ""
    options: list[dict[str, Any]] = Field(default_factory=list)
    # 阶段 58：判分方式与人工复核/置信度
    grading_method: str = "rule"
    ai_confidence: float | None = None
    needs_manual_review: bool = False
    ai_detail: dict[str, Any] = Field(default_factory=dict)
    # 阶段 60：主观题结构化评分标准，避免前端直接展示原始 JSON
    reference_answer: str = ""
    scoring_points: list[dict[str, Any]] = Field(default_factory=list)
    keywords: list[str] = Field(default_factory=list)
    # 阶段 60：异步阅卷状态提示（grading 时用于成绩页说明）
    grading_message: str = ""


class ExamSubmitResponse(BaseModel):
    """整卷提交结果。"""

    attempt_id: str
    exam_id: str
    score: float
    passed: bool
    answers: list[AnswerResultView]
    # 阶段 58：答卷状态与复核标记
    status: str = "graded"
    needs_manual_review: bool = False
    auto_submitted: bool = False


class ExamSubmitRequest(BaseModel):
    """阶段 58：整卷提交（可携带切屏上报与自动交卷标记）。"""

    answers: list["AnswerSubmitItem"]
    auto_submitted: bool = False
    focus_violations: int = Field(default=0, ge=0)
    focus_events: list[dict[str, Any]] = Field(default_factory=list)


class AttemptView(BaseModel):
    """阶段 58：答卷列表/详情视图。"""

    id: str
    exam_id: str
    exam_title: str = ""
    user_id: str
    user_name: str = ""
    score: float
    passed: bool
    status: str
    started_at: datetime | None = None
    submitted_at: datetime | None = None
    deadline_at: datetime | None = None
    needs_manual_review: bool = False
    manual_review_status: str = ""
    focus_violations: int = 0
    auto_submitted: bool = False


class AttemptResultView(BaseModel):
    """阶段 58：成绩页详情（含逐题解析与薄弱点）。"""

    attempt: AttemptView
    answers: list[AnswerResultView] = Field(default_factory=list)
    weak_points: list["WeakPointView"] = Field(default_factory=list)


class ManualReviewItemView(BaseModel):
    """阶段 58：主观题人工复核列表项。"""

    answer_id: str
    attempt_id: str
    exam_id: str
    exam_title: str
    user_id: str
    user_name: str
    question_id: str
    question_type: str
    stem: str
    answer: Any
    standard_answer: Any
    score: float
    max_score: float
    feedback: str
    grading_method: str
    ai_confidence: float | None = None
    ai_detail: dict[str, Any] = Field(default_factory=dict)
    needs_manual_review: bool = False
    manual_score: float | None = None
    manual_note: str = ""
    # 阶段 60：主观题结构化参考答案与评分要点
    reference_answer: str = ""
    scoring_points: list[dict[str, Any]] = Field(default_factory=list)
    keywords: list[str] = Field(default_factory=list)


class ManualReviewRequest(BaseModel):
    """阶段 58：人工复核改分请求。"""

    score: float = Field(ge=0)
    note: str = Field(default="", max_length=1000)


class UserPositionSetRequest(BaseModel):
    """阶段 58：设置员工培训岗位。"""

    position_codes: list[str] = Field(default_factory=list)


class TrainingUserView(BaseModel):
    """阶段 58：租户员工简要信息（任务指派/指定范围/岗位设置用）。"""

    id: str
    name: str
    email: str = ""
    phone: str = ""
    position_codes: list[str] = Field(default_factory=list)


class OverviewExtraView(BaseModel):
    """阶段 58：管理端额外待处理统计。"""

    pending_reviews: int = 0
    in_progress_attempts: int = 0


class LessonProgressRequest(BaseModel):
    """标记课时完成请求。"""

    lesson_id: str


class WeakPointView(BaseModel):
    """薄弱知识点。"""

    id: str
    code: str
    title: str
    wrong_count: int


class LearningPathView(BaseModel):
    """学习路径推荐结果。"""

    position_code: str
    weak_points: list[WeakPointView]
    courses: list[CourseView]
    questions: list[QuestionPublicView]
    scenarios: list[dict[str, Any]]
    estimated_minutes: int


class AssignmentCreateRequest(BaseModel):
    """创建培训任务请求。"""

    user_id: str | None = None
    title: str = Field(default="补充学习任务", max_length=200)
    source: Literal["report_review", "policy_update", "manual", "exam_failed"] = "manual"
    source_ref: str = Field(default="", max_length=120)
    knowledge_point_ids: list[str] = Field(default_factory=list)
    knowledge_point_codes: list[str] = Field(default_factory=list)
    due_days: int | None = Field(default=None, ge=1, le=365)
    # 阶段 58：管理员可显式指定推荐课程/题目/陪练，不传时按知识点自动推荐
    course_ids: list[str] | None = None
    question_ids: list[str] | None = None
    scenario_ids: list[str] | None = None


class AssignmentView(BaseModel):
    """培训任务视图。"""

    id: str
    user_id: str
    # 阶段 52：任务归属人显示名（管理员查看全租户任务时展示，避免只看到原始用户 ID）
    user_name: str = ""
    title: str
    source: str
    source_ref: str
    knowledge_point_ids: list[str]
    course_ids: list[str]
    question_ids: list[str]
    scenario_ids: list[str]
    status: str
    due_at: datetime | None = None
    created_at: datetime | None = None


class AssignmentStatusRequest(BaseModel):
    """更新培训任务状态请求。"""

    status: Literal["open", "in_progress", "passed", "overdue"]


class EventCreateRequest(BaseModel):
    """业务事件上报请求：归因知识点并自动生成培训任务。"""

    user_id: str | None = None
    event_type: Literal["report_rejected", "qa_defect", "low_confidence", "complaint", "policy_updated", "exam_failed"]
    payload: dict[str, Any] = Field(default_factory=dict)
    knowledge_point_ids: list[str] = Field(default_factory=list)
    knowledge_point_codes: list[str] = Field(default_factory=list)
    title: str = ""
    due_days: int | None = Field(default=None, ge=1, le=365)
    source_ref: str = Field(default="", max_length=120)


class EventResultView(BaseModel):
    """业务事件处理结果。"""

    event_id: str
    event_type: str
    knowledge_point_ids: list[str]
    assignment: AssignmentView | None = None


class ScenarioCriterionInput(BaseModel):
    """阶段 61：陪练评分项（结构化 rubric 条目）。"""

    # 评分项 ID，留空时由服务端生成；已有评分项可回传保持稳定
    id: str | None = Field(default=None, max_length=60)
    # 评分项名称
    name: str = Field(min_length=1, max_length=80)
    # 评分项权重（越高占比越大）
    weight: float = Field(default=1.0, ge=0.1, le=10)
    # 评分要点说明，供 AI 语义评分参考
    description: str = Field(default="", max_length=500)
    # 关键词（模型不可用时按关键词兜底估算）
    keywords: list[str] = Field(default_factory=list)


class ScenarioCreateRequest(BaseModel):
    """阶段 61：新增陪练场景请求。"""

    # 场景编码，留空时由服务端生成
    code: str | None = Field(default=None, max_length=80)
    # 场景标题
    title: str = Field(min_length=1, max_length=200)
    # AI 扮演角色
    role: str = Field(min_length=1, max_length=100)
    # 学员扮演角色
    customer_role: str = Field(min_length=1, max_length=100)
    # 场景背景
    background: str = Field(default="", max_length=2000)
    # 开场白（AI 第一句话）
    opening: str = Field(default="", max_length=1000)
    # 建议对话轮数
    turns: int = Field(default=4, ge=1, le=50)
    # 评分项列表
    criteria: list[ScenarioCriterionInput] = Field(min_length=1)
    # 关联知识点 ID 列表
    knowledge_point_ids: list[str] = Field(default_factory=list)
    # 状态：draft 草稿 / published 已发布 / archived 已归档
    status: Literal["draft", "published", "archived"] = "draft"


class ScenarioUpdateRequest(BaseModel):
    """阶段 61：更新陪练场景请求（仅传需要修改的字段）。"""

    # 场景标题
    title: str | None = Field(default=None, min_length=1, max_length=200)
    # AI 扮演角色
    role: str | None = Field(default=None, min_length=1, max_length=100)
    # 学员扮演角色
    customer_role: str | None = Field(default=None, min_length=1, max_length=100)
    # 场景背景
    background: str | None = Field(default=None, max_length=2000)
    # 开场白
    opening: str | None = Field(default=None, max_length=1000)
    # 建议对话轮数
    turns: int | None = Field(default=None, ge=1, le=50)
    # 评分项列表（传入时整组替换）
    criteria: list[ScenarioCriterionInput] | None = Field(default=None, min_length=1)
    # 关联知识点 ID 列表
    knowledge_point_ids: list[str] | None = None
    # 状态：draft 草稿 / published 已发布 / archived 已归档
    status: Literal["draft", "published", "archived"] | None = None


class ScenarioView(BaseModel):
    """陪练场景视图。"""

    id: str
    code: str
    title: str
    role: str
    customer_role: str
    background: str
    script: dict[str, Any]
    rubric: dict[str, Any]
    knowledge_point_ids: list[str]
    # 阶段 61：场景状态（草稿/已发布/已归档）
    status: str = "published"
    # 阶段 61：创建时间，便于管理端排序展示
    created_at: datetime | None = None


class RoleplayReplyRequest(BaseModel):
    """阶段 53：AI 陪练多轮回复请求。"""

    # 陪练场景 ID
    scenario_id: str
    # 当前对话记录（role=assistant/user）
    transcript: list[dict[str, Any]] = Field(default_factory=list)


class RoleplayReplyView(BaseModel):
    """阶段 53：AI 陪练回复结果。"""

    # 场景 ID
    scenario_id: str
    # AI 扮演的角色名
    role: str
    # AI 回复文本
    reply: str


class RoleplayEvaluationPayload(BaseModel):
    """阶段 75：桌面端使用主对话模型在本地完成的陪练评分结果。"""

    # 0-100 总分，服务端仍会二次限制范围
    score: float = Field(ge=0, le=100)
    # 评分项明细，保持与前端已有字段兼容
    criteria: list[dict[str, Any]] = Field(default_factory=list)
    # 中文评语
    feedback: str = ""
    # 评分方式：ai=模型语义评分，rule=规则返回，fallback=关键词降级
    grading_method: str = "ai"


class RoleplaySubmitRequest(BaseModel):
    """提交陪练对话请求。"""

    # 陪练场景 ID
    scenario_id: str
    # 当前对话记录
    transcript: list[dict[str, Any]] = Field(default_factory=list)
    # 阶段 75：桌面端本地模型评分结果；为空时保持旧逻辑由云端模型评分
    evaluation: RoleplayEvaluationPayload | None = None


class RoleplayResultView(BaseModel):
    """陪练评分结果。"""

    session_id: str
    scenario_id: str
    score: float
    passed: bool
    feedback: str
    criteria: list[dict[str, Any]]


class PracticeSubmitRequest(BaseModel):
    """单题练习提交请求。"""

    question_id: str
    answer: Any


class PracticeResultView(BaseModel):
    """单题练习判分结果。"""

    question_id: str
    correct: bool
    score: float
    correct_answer: Any
    explanation: str
    feedback: str
    knowledge_point_ids: list[str]


class WrongQuestionView(BaseModel):
    """错题视图。"""

    question_id: str
    stem: str
    type: str
    options: list[dict[str, Any]]
    answer: Any
    explanation: str
    wrong_count: int
    last_feedback: str


class ProgressView(BaseModel):
    """个人学习进度总览。"""

    lessons_total: int
    lessons_completed: int
    attempts_total: int
    attempts_passed: int
    wrong_count: int
    assignments_open: int
    assignments_passed: int
    roleplay_count: int
    roleplay_avg_score: float
    certificates: list[dict[str, Any]]
    hours_total: float
    weak_points: list[WeakPointView]


class TrainingOverviewView(BaseModel):
    """培训管理员团队概览。"""

    courses: int
    lessons: int
    approved_questions: int
    draft_questions: int
    exams: int
    attempts: int
    pass_rate: float
    assignments_open: int
    assignments_passed: int
    roleplay_sessions: int
    # 阶段 58：待人工复核主观题数与进行中答卷数
    pending_reviews: int = 0
    in_progress_attempts: int = 0

# 阶段 58：解析前向引用模型
ExamSaveRequest.model_rebuild()
ExamSubmitRequest.model_rebuild()
AttemptResultView.model_rebuild()
