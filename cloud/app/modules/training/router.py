"""阶段 46 / Stage B：员工培训 HTTP 接口（学习端 + 管理端 + MCP 服务身份接口）。"""

from __future__ import annotations

import hmac

from fastapi import APIRouter, Depends, Header, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.deps import get_db, require_permission
from app.core.errors import AppError
from app.core.permissions import Permissions
from app.modules.auth import repository as auth_repo
from app.modules.tenants import repository as tenants_repo
from app.modules.training import grading_worker, service
from app.modules.training.schemas import (
    AssignmentCreateRequest,
    AssignmentStatusRequest,
    AssignmentView,
    AttemptResultView,
    AttemptView,
    ExamSaveRequest,
    ExamStartResponse,
    ExamSubmitRequest,
    ExamUpdateRequest,
    ManualReviewItemView,
    ManualReviewRequest,
    QuestionUpdateRequest,
    LessonUpdateRequest,
    TrainingUserView,
    UserPositionSetRequest,
    CourseCreateRequest,
    CourseDetailView,
    CourseUpdateRequest,
    CourseView,
    EventCreateRequest,
    EventResultView,
    ExamCreateRequest,
    ExamDetailView,
    ExamSubmitRequest,
    ExamSubmitResponse,
    ExamView,
    KnowledgePointCreateRequest,
    KnowledgePointUpdateRequest,
    KnowledgePointView,
    LearningPathView,
    LessonCreateRequest,
    LessonView,
    PositionCreateRequest,
    PositionView,
    PositionUpdateRequest,
    PracticeResultView,
    PracticeSubmitRequest,
    ProgressView,
    QuestionCreateRequest,
    QuestionReviewRequest,
    QuestionView,
    RoleplayReplyRequest,
    RoleplayReplyView,
    RoleplayResultView,
    RoleplaySubmitRequest,
    ScenarioCreateRequest,
    ScenarioView,
    ScenarioUpdateRequest,
    TrainingOverviewView,
    WrongQuestionView,
)

router = APIRouter(prefix="/training", tags=["training"])


def _tenant_id(claims: dict) -> str:
    """取当前激活租户 ID，缺失直接拒绝。"""
    # 读取 tenant_id
    tenant_id = claims.get("tenant_id")
    # 校验存在
    if not tenant_id:
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户", 403)
    # 返回字符串
    return str(tenant_id)


def _user_id(claims: dict) -> str:
    """取当前登录用户 ID，缺失直接拒绝。"""
    # 读取 sub
    user_id = claims.get("sub")
    # 校验存在
    if not user_id:
        raise AppError("USER_REQUIRED", "当前账号信息不完整", 403)
    # 返回字符串
    return str(user_id)


async def _can_manage(db: AsyncSession, claims: dict) -> bool:
    """判断当前账号是否有培训管理权限。"""
    # 查权限集合
    perms = await auth_repo.get_user_permissions(db, user_id=_user_id(claims), tenant_id=_tenant_id(claims))
    # 管理员或评审可看管理数据
    return Permissions.TRAINING_MANAGE in perms or Permissions.TRAINING_REVIEW in perms


@router.get("/ping")
async def ping() -> dict:
    """模块健康检查。"""
    # 返回状态
    return {"module": "training", "status": "ok"}


@router.get("/positions", response_model=list[PositionView])
async def list_positions(
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> list[PositionView]:
    """列出岗位与岗位能力模型。"""
    # 调服务
    return await service.list_positions(db, tenant_id=_tenant_id(claims))


@router.get("/knowledge-points", response_model=list[KnowledgePointView])
async def list_knowledge_points(
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> list[KnowledgePointView]:
    """列出本租户知识点。"""
    # 调服务
    return await service.list_knowledge_points(db, tenant_id=_tenant_id(claims))


@router.post("/knowledge-points", response_model=KnowledgePointView, status_code=201)
async def create_knowledge_point(
    payload: KnowledgePointCreateRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> KnowledgePointView:
    """阶段 61：管理端新增知识点。"""
    # 调服务（要求 training.manage 权限）
    return await service.create_knowledge_point(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), payload=payload
    )


@router.patch("/knowledge-points/{knowledge_point_id}", response_model=KnowledgePointView)
async def update_knowledge_point(
    knowledge_point_id: str,
    payload: KnowledgePointUpdateRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> KnowledgePointView:
    """阶段 61：管理端更新知识点与关联知识库文档。"""
    # 调服务
    return await service.update_knowledge_point(
        db,
        tenant_id=_tenant_id(claims),
        user_id=_user_id(claims),
        knowledge_point_id=knowledge_point_id,
        payload=payload,
    )


@router.delete("/knowledge-points/{knowledge_point_id}")
async def delete_knowledge_point(
    knowledge_point_id: str,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """阶段 61：管理端删除知识点（有引用时返回 409 可读提示）。"""
    # 调服务
    return await service.delete_knowledge_point(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), knowledge_point_id=knowledge_point_id
    )


@router.post("/positions", response_model=PositionView, status_code=201)
async def create_position(
    payload: PositionCreateRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> PositionView:
    """阶段 61：管理端新增岗位及岗位能力要求。"""
    # 调服务
    return await service.create_position(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), payload=payload
    )


@router.patch("/positions/{position_id}", response_model=PositionView)
async def update_position(
    position_id: str,
    payload: PositionUpdateRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> PositionView:
    """阶段 61：管理端更新岗位及岗位能力要求。"""
    # 调服务
    return await service.update_position(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), position_id=position_id, payload=payload
    )


@router.delete("/positions/{position_id}")
async def delete_position(
    position_id: str,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """阶段 61：管理端删除岗位（有引用时返回 409 可读提示）。"""
    # 调服务
    return await service.delete_position(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), position_id=position_id
    )


@router.get("/courses", response_model=list[CourseView])
async def list_courses(
    include_draft: bool = Query(default=False),
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> list[CourseView]:
    """列出课程及本人完成进度；include_draft 仅管理端可见。"""
    # 取租户与账号
    tenant_id = _tenant_id(claims)
    user_id = _user_id(claims)
    # 非管理员强制只看已发布
    if include_draft and not await _can_manage(db, claims):
        raise AppError("TRAINING_FORBIDDEN", "无权查看草稿课程", 403)
    # 调服务
    return await service.list_courses(db, tenant_id=tenant_id, user_id=user_id, include_draft=include_draft)


@router.post("/courses", response_model=CourseDetailView, status_code=201)
async def create_course(
    payload: CourseCreateRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> CourseDetailView:
    """管理端创建课程与课时。"""
    # 调服务
    return await service.create_course(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), payload=payload
    )


@router.get("/courses/{course_id}", response_model=CourseDetailView)
async def get_course(
    course_id: str,
    include_draft: bool = Query(default=False),
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> CourseDetailView:
    """读取课程详情与课时完成状态。"""
    # 取租户与账号
    tenant_id = _tenant_id(claims)
    user_id = _user_id(claims)
    # 草稿仅管理端可读
    if include_draft and not await _can_manage(db, claims):
        raise AppError("TRAINING_FORBIDDEN", "无权查看草稿课程", 403)
    # 调服务
    return await service.get_course_detail(
        db, tenant_id=tenant_id, course_id=course_id, user_id=user_id, include_draft=include_draft
    )


@router.patch("/courses/{course_id}", response_model=CourseDetailView)
async def update_course(
    course_id: str,
    payload: CourseUpdateRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> CourseDetailView:
    """管理端更新课程元数据。"""
    # 调服务
    return await service.update_course(
        db,
        tenant_id=_tenant_id(claims),
        user_id=_user_id(claims),
        course_id=course_id,
        payload=payload,
    )


@router.post("/courses/{course_id}/lessons", response_model=LessonView, status_code=201)
async def create_lesson(
    course_id: str,
    payload: LessonCreateRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> LessonView:
    """管理端为课程新增课时。"""
    # 取租户
    tenant_id = _tenant_id(claims)
    # 调服务创建课时
    lesson = await service.create_lesson(db, tenant_id=tenant_id, course_id=course_id, payload=payload)
    # 返回课时视图
    return LessonView(
        id=lesson.id,
        course_id=lesson.course_id,
        title=lesson.title,
        content_md=lesson.content_md,
        order_no=lesson.order_no,
        knowledge_point_ids=list(lesson.knowledge_point_ids or []),
        kb_chunk_ids=list(lesson.kb_chunk_ids or []),
        duration_minutes=lesson.duration_minutes,
    )


@router.post("/lessons/{lesson_id}/complete")
async def complete_lesson(
    lesson_id: str,
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """标记本人课时完成（课时 ID 以路径参数为准，不再接收请求体避免 {} 触发 422）。"""
    # 调用服务写入完成记录
    return await service.complete_lesson(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), lesson_id=lesson_id
    )


@router.get("/questions", response_model=list[QuestionView])
async def list_questions(
    status: str | None = Query(default=None),
    knowledge_point_id: str | None = Query(default=None),
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> list[QuestionView]:
    """管理端查看题库。"""
    # 调服务
    return await service.list_questions(
        db, tenant_id=_tenant_id(claims), status=status, knowledge_point_id=knowledge_point_id
    )


@router.post("/questions", response_model=QuestionView, status_code=201)
async def create_question(
    payload: QuestionCreateRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> QuestionView:
    """新增题目：普通接口强制 draft，需审核通过后入卷。"""
    # 调服务
    return await service.create_question(
        db,
        tenant_id=_tenant_id(claims),
        user_id=_user_id(claims),
        payload=payload,
        allow_status=False,
    )


@router.patch("/questions/{question_id}/review", response_model=QuestionView)
async def review_question(
    question_id: str,
    payload: QuestionReviewRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_REVIEW)),
    db: AsyncSession = Depends(get_db),
) -> QuestionView:
    """审核题目状态（approved 才可进正式考试）。"""
    # 调服务
    return await service.review_question(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), question_id=question_id, status=payload.status
    )


@router.post("/practice", response_model=PracticeResultView)
async def submit_practice(
    payload: PracticeSubmitRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> PracticeResultView:
    """提交单题随堂练习。"""
    # 调服务
    return await service.submit_practice(
        db,
        tenant_id=_tenant_id(claims),
        user_id=_user_id(claims),
        question_id=payload.question_id,
        answer=payload.answer,
    )


@router.get("/exams", response_model=list[ExamView])
async def list_exams(
    include_draft: bool = Query(default=False),
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> list[ExamView]:
    """列出试卷；草稿仅管理端可见。"""
    # 校验管理权限
    if include_draft and not await _can_manage(db, claims):
        raise AppError("TRAINING_FORBIDDEN", "无权查看草稿试卷", 403)
    # 调服务
    return await service.list_exams(
        db, tenant_id=_tenant_id(claims), include_draft=include_draft, user_id=_user_id(claims)
    )


@router.post("/exams", response_model=ExamDetailView, status_code=201)
async def create_exam(
    payload: ExamCreateRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> ExamDetailView:
    """管理端组卷（仅已审核题目可入卷）。"""
    # 调服务
    return await service.create_exam(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), payload=payload
    )


@router.get("/exams/{exam_id}", response_model=ExamDetailView)
async def get_exam(
    exam_id: str,
    include_draft: bool = Query(default=False),
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> ExamDetailView:
    """读取试卷详情（学员题目脱敏）。"""
    # 校验草稿权限
    if include_draft and not await _can_manage(db, claims):
        raise AppError("TRAINING_FORBIDDEN", "无权查看草稿试卷", 403)
    # 调服务
    return await service.get_exam_detail(
        db,
        tenant_id=_tenant_id(claims),
        exam_id=exam_id,
        include_draft=include_draft,
        user_id=_user_id(claims),
    )


@router.post("/exams/{exam_id}/submit", response_model=ExamSubmitResponse)
async def submit_exam(
    exam_id: str,
    payload: ExamSubmitRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> ExamSubmitResponse:
    """提交整卷：纯客观题同步判分，含主观题立即返回 grading 并后台阅卷。"""
    # 调服务
    result = await service.submit_exam(
        db,
        tenant_id=_tenant_id(claims),
        user_id=_user_id(claims),
        exam_id=exam_id,
        answers=payload.answers,
        auto_submitted=payload.auto_submitted,
        focus_violations=payload.focus_violations,
        focus_events=payload.focus_events,
    )
    # 阶段 60：主观题答卷立即唤醒后台阅卷
    if result.status == "grading":
        # 非阻塞创建后台任务
        grading_worker.wake_grading_task(_tenant_id(claims), result.attempt_id)
    # 返回交卷结果
    return result


@router.post("/exams/{exam_id}/start", response_model=ExamStartResponse)
async def start_exam(
    exam_id: str,
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> ExamStartResponse:
    """阶段 58：开始或恢复考试（服务端计时 + 随机卷快照）。"""
    # 调服务
    return await service.start_exam(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), exam_id=exam_id
    )


@router.put("/exams/{exam_id}/draft")
async def save_exam_draft(
    exam_id: str,
    payload: ExamSaveRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """阶段 58：自动保存答卷草稿与专注模式切屏上报。"""
    # 调服务
    result = await service.save_exam_answers(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), exam_id=exam_id, payload=payload
    )
    # 阶段 60：超时/专注超限触发的主观题答卷同样后台阅卷
    grading_result = result.get("result") if isinstance(result, dict) else None
    if isinstance(grading_result, dict) and grading_result.get("status") == "grading":
        # 后台阅卷不阻塞自动保存响应
        grading_worker.wake_grading_task(_tenant_id(claims), str(grading_result.get("attempt_id") or ""))
    # 返回保存结果
    return result


@router.get("/attempts", response_model=list[AttemptView])
async def list_attempts(
    exam_id: str | None = Query(default=None),
    user_id: str | None = Query(default=None),
    all_users: bool = Query(default=False),
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> list[AttemptView]:
    """阶段 58：列出答卷：管理员 all_users=true 查看全租户，员工只看本人。"""
    # 管理端权限校验
    manage = bool(all_users and await _can_manage(db, claims))
    # 调服务
    return await service.list_attempts(
        db,
        tenant_id=_tenant_id(claims),
        user_id=user_id if manage else _user_id(claims),
        exam_id=exam_id,
        manage=manage,
    )


@router.get("/attempts/{attempt_id}", response_model=AttemptResultView)
async def get_attempt_result(
    attempt_id: str,
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> AttemptResultView:
    """阶段 58：成绩页详情（逐题解析/薄弱知识点/复核状态）。"""
    # 管理端可看本租户任意答卷
    manage = await _can_manage(db, claims)
    # 调服务
    return await service.get_attempt_result(
        db, tenant_id=_tenant_id(claims), attempt_id=attempt_id, viewer_user_id=_user_id(claims), manage=manage
    )


@router.get("/manual-reviews", response_model=list[ManualReviewItemView])
async def list_manual_reviews(
    exam_id: str | None = Query(default=None),
    claims: dict = Depends(require_permission(Permissions.TRAINING_REVIEW)),
    db: AsyncSession = Depends(get_db),
) -> list[ManualReviewItemView]:
    """阶段 58：管理端主观题待复核列表。"""
    # 调服务
    return await service.list_pending_reviews(db, tenant_id=_tenant_id(claims), exam_id=exam_id)


@router.post("/manual-reviews/{answer_id}", response_model=AttemptResultView)
async def review_manual_answer(
    answer_id: str,
    payload: ManualReviewRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_REVIEW)),
    db: AsyncSession = Depends(get_db),
) -> AttemptResultView:
    """阶段 58：人工复核定分并重算总分/通过状态。"""
    # 调服务
    return await service.review_answer(
        db,
        tenant_id=_tenant_id(claims),
        reviewer_id=_user_id(claims),
        answer_id=answer_id,
        payload=payload,
    )


@router.patch("/exams/{exam_id}", response_model=ExamDetailView)
async def update_exam(
    exam_id: str,
    payload: ExamUpdateRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> ExamDetailView:
    """阶段 58：更新试卷配置/状态/题目列表。"""
    # 调服务
    return await service.update_exam(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), exam_id=exam_id, payload=payload
    )


@router.delete("/exams/{exam_id}")
async def delete_exam(
    exam_id: str,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """阶段 58：删除未产生答卷的试卷。"""
    # 调服务
    return await service.delete_exam(db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), exam_id=exam_id)


@router.patch("/questions/{question_id}", response_model=QuestionView)
async def update_question(
    question_id: str,
    payload: QuestionUpdateRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> QuestionView:
    """阶段 58：编辑题目。"""
    # 调服务
    return await service.update_question(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), question_id=question_id, payload=payload
    )


@router.delete("/questions/{question_id}")
async def delete_question(
    question_id: str,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """阶段 58：删除未被试卷引用的题目。"""
    # 调服务
    return await service.delete_question(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), question_id=question_id
    )


@router.patch("/lessons/{lesson_id}", response_model=LessonView)
async def update_lesson(
    lesson_id: str,
    payload: LessonUpdateRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> LessonView:
    """阶段 58：编辑课时正文/时长。"""
    # 调服务
    return await service.update_lesson(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), lesson_id=lesson_id, payload=payload
    )


@router.delete("/lessons/{lesson_id}")
async def delete_lesson(
    lesson_id: str,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """阶段 58：删除课时。"""
    # 调服务
    return await service.delete_lesson(db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), lesson_id=lesson_id)


@router.delete("/courses/{course_id}")
async def delete_course(
    course_id: str,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """阶段 58：删除课程。"""
    # 调服务
    return await service.delete_course(db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), course_id=course_id)


@router.get("/users", response_model=list[TrainingUserView])
async def list_training_users(
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> list[TrainingUserView]:
    """阶段 58：管理端读取本租户员工及岗位（任务指派/范围选择）。"""
    # 调服务
    return await service.list_training_users(db, tenant_id=_tenant_id(claims))


@router.put("/users/{user_id}/positions", response_model=TrainingUserView)
async def set_user_positions(
    user_id: str,
    payload: UserPositionSetRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> TrainingUserView:
    """阶段 58：管理员设置员工培训岗位。"""
    # 调服务
    return await service.set_user_positions(
        db, tenant_id=_tenant_id(claims), operator_id=_user_id(claims), target_user_id=user_id, payload=payload
    )


@router.put("/me/positions", response_model=TrainingUserView)
async def set_my_positions(
    payload: UserPositionSetRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> TrainingUserView:
    """阶段 58：员工设置自己的培训岗位（用于岗位范围考试与学习路径）。"""
    # 调服务
    return await service.set_user_positions(
        db,
        tenant_id=_tenant_id(claims),
        operator_id=_user_id(claims),
        target_user_id=_user_id(claims),
        payload=payload,
    )


@router.get("/learning-path", response_model=LearningPathView)
async def get_learning_path(
    position_code: str | None = Query(default=None),
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> LearningPathView:
    """按岗位与薄弱点生成学习路径。"""
    # 调服务
    return await service.get_learning_path(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), position_code=position_code
    )


@router.get("/me/wrong-questions", response_model=list[WrongQuestionView])
async def wrong_questions(
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> list[WrongQuestionView]:
    """本人错题本。"""
    # 调服务
    return await service.get_wrong_questions(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims)
    )


@router.get("/me/progress", response_model=ProgressView)
async def my_progress(
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> ProgressView:
    """本人学习进度总览。"""
    # 调服务
    return await service.get_progress(db, tenant_id=_tenant_id(claims), user_id=_user_id(claims))


@router.get("/assignments", response_model=list[AssignmentView])
async def list_assignments(
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> list[AssignmentView]:
    """列出培训任务：员工只读本人，管理员可读全租户。"""
    # 判断管理权限
    manage = await _can_manage(db, claims)
    # 调服务
    return await service.list_assignments(
        db, tenant_id=_tenant_id(claims), user_id=None if manage else _user_id(claims)
    )


@router.post("/assignments", response_model=AssignmentView, status_code=201)
async def create_assignment(
    payload: AssignmentCreateRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> AssignmentView:
    """管理端手动创建培训任务。"""
    # 调服务
    return await service.create_assignment(
        db, tenant_id=_tenant_id(claims), creator_id=_user_id(claims), payload=payload
    )


@router.patch("/assignments/{assignment_id}", response_model=AssignmentView)
async def update_assignment(
    assignment_id: str,
    payload: AssignmentStatusRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> AssignmentView:
    """更新培训任务状态：员工只能更新自己的任务。"""
    # 取租户与账号
    tenant_id = _tenant_id(claims)
    user_id = _user_id(claims)
    # 校验归属（管理员可改任意）
    manage = await _can_manage(db, claims)
    # 查任务
    from app.modules.training import repository as repo

    assignment = await repo.get_assignment(db, tenant_id=tenant_id, assignment_id=assignment_id)
    if assignment is None:
        raise AppError("ASSIGNMENT_NOT_FOUND", "培训任务不存在", 404)
    # 非管理员只能操作本人任务
    if not manage and assignment.user_id != user_id:
        raise AppError("TRAINING_FORBIDDEN", "无权操作他人的培训任务", 403)
    # 调服务
    return await service.update_assignment_status(
        db, tenant_id=tenant_id, user_id=user_id, assignment_id=assignment_id, status=payload.status
    )


@router.post("/events", response_model=EventResultView, status_code=201)
async def ingest_event(
    payload: EventCreateRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> EventResultView:
    """写入业务事件并自动生成培训任务。"""
    # 调服务
    return await service.ingest_event(
        db, tenant_id=_tenant_id(claims), creator_id=_user_id(claims), payload=payload
    )


@router.get("/scenarios", response_model=list[ScenarioView])
async def list_scenarios(
    include_draft: bool = Query(default=False),
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> list[ScenarioView]:
    """列出陪练场景。"""
    # 校验草稿权限
    if include_draft and not await _can_manage(db, claims):
        raise AppError("TRAINING_FORBIDDEN", "无权查看草稿场景", 403)
    # 调服务
    return await service.list_scenarios(db, tenant_id=_tenant_id(claims), include_draft=include_draft)


@router.get("/scenarios/{scenario_id}", response_model=ScenarioView)
async def get_scenario(
    scenario_id: str,
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> ScenarioView:
    """读取已发布陪练场景。"""
    # 调服务
    return await service.get_scenario(db, tenant_id=_tenant_id(claims), scenario_id=scenario_id)


@router.post("/scenarios", response_model=ScenarioView, status_code=201)
async def create_scenario(
    payload: ScenarioCreateRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> ScenarioView:
    """阶段 61：管理端新增陪练场景（支持草稿/发布）。"""
    # 调服务
    return await service.create_scenario(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), payload=payload
    )


@router.patch("/scenarios/{scenario_id}", response_model=ScenarioView)
async def update_scenario(
    scenario_id: str,
    payload: ScenarioUpdateRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> ScenarioView:
    """阶段 61：管理端编辑/发布/归档陪练场景。"""
    # 调服务
    return await service.update_scenario(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), scenario_id=scenario_id, payload=payload
    )


@router.delete("/scenarios/{scenario_id}")
async def delete_scenario(
    scenario_id: str,
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """阶段 61：管理端删除陪练场景（有陪练记录或任务引用时返回 409）。"""
    # 调服务
    return await service.delete_scenario(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), scenario_id=scenario_id
    )


@router.post("/roleplay/reply", response_model=RoleplayReplyView)
async def reply_roleplay(
    payload: RoleplayReplyRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> RoleplayReplyView:
    """阶段 53：AI 陪练多轮回复（按场景角色与历史对话生成下一条回复）。"""
    # 调用服务生成回复
    return await service.reply_roleplay(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), payload=payload
    )


@router.post("/roleplay/submit", response_model=RoleplayResultView)
async def submit_roleplay(
    payload: RoleplaySubmitRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> RoleplayResultView:
    """提交陪练记录并评分。"""
    # 调服务
    return await service.submit_roleplay(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), payload=payload
    )


@router.get("/overview", response_model=TrainingOverviewView)
async def overview(
    claims: dict = Depends(require_permission(Permissions.TRAINING_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> TrainingOverviewView:
    """管理端团队培训概览。"""
    # 调服务
    return await service.get_overview(db, tenant_id=_tenant_id(claims))


async def _authenticate_mcp_service(
    db: AsyncSession,
    *,
    service_token: str | None,
    tenant_id: str | None,
    user_id: str | None,
) -> tuple[str, str]:
    """校验 MCP 服务身份：共享令牌 + 网关透传租户/账号 + 培训学习权限。"""
    # 共享令牌
    expected = settings.knowledge_mcp_service_token or ""
    # 未配置或缺失令牌
    if not expected or not service_token:
        raise AppError("MCP_SERVICE_UNAUTHORIZED", "MCP 服务身份校验失败", 401)
    # 常量时间比较
    if not hmac.compare_digest(service_token, expected):
        raise AppError("MCP_SERVICE_UNAUTHORIZED", "MCP 服务身份校验失败", 401)
    # 身份头必须齐全
    if not tenant_id or not user_id:
        raise AppError("MCP_IDENTITY_REQUIRED", "缺少网关透传的租户或账号身份", 401)
    # 租户必须存在且未被停用
    tenant = await tenants_repo.get_tenant_by_id(db, tenant_id)
    if tenant is None or tenant.status == "suspended":
        raise AppError("TENANT_UNAVAILABLE", "所在租户不存在或已停用", 403)
    # 账号需有培训学习权限
    perms = await auth_repo.get_user_permissions(db, user_id=user_id, tenant_id=tenant_id)
    if Permissions.TRAINING_LEARN not in perms:
        raise AppError("MCP_FORBIDDEN", "当前账号没有培训学习权限", 403)
    # 返回身份
    return tenant_id, user_id


@router.post("/mcp/path", response_model=LearningPathView)
async def mcp_path(
    payload: dict,
    x_yunqi_service_token: str | None = Header(default=None),
    x_yunqi_tenant_id: str | None = Header(default=None),
    x_yunqi_user_id: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
) -> LearningPathView:
    """MCP training_get_path：按岗位与薄弱点返回学习路径。"""
    # 校验身份
    tenant_id, user_id = await _authenticate_mcp_service(
        db, service_token=x_yunqi_service_token, tenant_id=x_yunqi_tenant_id, user_id=x_yunqi_user_id
    )
    # 岗位编码
    position_code = payload.get("position_code")
    # 调服务
    return await service.get_learning_path(
        db, tenant_id=tenant_id, user_id=user_id, position_code=str(position_code) if position_code else None
    )


@router.post("/mcp/progress", response_model=ProgressView)
async def mcp_progress(
    payload: dict | None = None,
    x_yunqi_service_token: str | None = Header(default=None),
    x_yunqi_tenant_id: str | None = Header(default=None),
    x_yunqi_user_id: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
) -> ProgressView:
    """MCP training_progress_get：读取本人学习进度。"""
    # 校验身份
    tenant_id, user_id = await _authenticate_mcp_service(
        db, service_token=x_yunqi_service_token, tenant_id=x_yunqi_tenant_id, user_id=x_yunqi_user_id
    )
    # 调服务
    return await service.get_progress(db, tenant_id=tenant_id, user_id=user_id)


@router.post("/mcp/quiz-submit", response_model=PracticeResultView)
async def mcp_quiz_submit(
    payload: PracticeSubmitRequest,
    x_yunqi_service_token: str | None = Header(default=None),
    x_yunqi_tenant_id: str | None = Header(default=None),
    x_yunqi_user_id: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
) -> PracticeResultView:
    """MCP training_quiz_submit：提交单题并返回判分与解析。"""
    # 校验身份
    tenant_id, user_id = await _authenticate_mcp_service(
        db, service_token=x_yunqi_service_token, tenant_id=x_yunqi_tenant_id, user_id=x_yunqi_user_id
    )
    # 调服务
    return await service.submit_practice(
        db, tenant_id=tenant_id, user_id=user_id, question_id=payload.question_id, answer=payload.answer
    )


@router.post("/mcp/scenario", response_model=ScenarioView)
async def mcp_scenario(
    payload: dict,
    x_yunqi_service_token: str | None = Header(default=None),
    x_yunqi_tenant_id: str | None = Header(default=None),
    x_yunqi_user_id: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
) -> ScenarioView:
    """MCP training_scenario_get：读取指定或首个已发布陪练场景。"""
    # 校验身份
    tenant_id, _ = await _authenticate_mcp_service(
        db, service_token=x_yunqi_service_token, tenant_id=x_yunqi_tenant_id, user_id=x_yunqi_user_id
    )
    # 指定场景 ID
    scenario_id = payload.get("scenario_id")
    if scenario_id:
        # 按 ID 读取
        return await service.get_scenario(db, tenant_id=tenant_id, scenario_id=str(scenario_id))
    # 未指定时取首个已发布场景
    scenarios = await service.list_scenarios(db, tenant_id=tenant_id, include_draft=False)
    if not scenarios:
        raise AppError("SCENARIO_NOT_FOUND", "当前租户尚未配置陪练场景", 404)
    # 返回首个场景
    return scenarios[0]


@router.post("/mcp/roleplay-submit", response_model=RoleplayResultView)
async def mcp_roleplay_submit(
    payload: RoleplaySubmitRequest,
    x_yunqi_service_token: str | None = Header(default=None),
    x_yunqi_tenant_id: str | None = Header(default=None),
    x_yunqi_user_id: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
) -> RoleplayResultView:
    """MCP training_roleplay_submit：提交陪练记录并评分。"""
    # 校验身份
    tenant_id, user_id = await _authenticate_mcp_service(
        db, service_token=x_yunqi_service_token, tenant_id=x_yunqi_tenant_id, user_id=x_yunqi_user_id
    )
    # 调服务
    return await service.submit_roleplay(
        db, tenant_id=tenant_id, user_id=user_id, payload=payload
    )