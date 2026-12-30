"""阶段 46 / Stage B：员工培训模块单元测试。"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.training import models as m
from app.modules.training import repository as repo
from app.modules.training import service
from app.modules.training.schemas import (
    AnswerSubmitItem,
    AssignmentCreateRequest,
    CourseCreateRequest,
    EventCreateRequest,
    ExamCreateRequest,
    ExamSubmitRequest,
    LessonProgressRequest,
    PracticeSubmitRequest,
    QuestionCreateRequest,
    RoleplayEvaluationPayload,
    RoleplaySubmitRequest,
)
from app.modules.training.seed import SCENARIOS, seed_training_content

TENANT = "tenant-training-a"
USER = "user-training-a"
OTHER = "user-training-b"


async def _seed(db: AsyncSession) -> dict:
    """写入培训种子并返回统计。"""
    # 调用幂等种子
    return await seed_training_content(db, tenant_id=TENANT, operator_id=USER)


async def test_seed_is_idempotent_and_covers_catalog(db_session: AsyncSession) -> None:
    """种子数据满足数量要求且重复执行不重复写入。"""
    # 首次写入
    first = await _seed(db_session)
    # 课程与题库达到最小闭环要求
    assert first["courses"] == 5
    assert first["knowledge_points"] == 24
    assert first["new_questions"] >= 30
    # 重复写入
    second = await _seed(db_session)
    # 不新增课程/题目/场景
    assert second["new_questions"] == 0
    assert second["new_scenarios"] == 0
    # 20-30 知识点
    points = await service.list_knowledge_points(db_session, tenant_id=TENANT)
    assert 20 <= len(points) <= 30
    # 30-50 道题且全部已审核
    questions = await service.list_questions(db_session, tenant_id=TENANT)
    assert 30 <= len(questions) <= 50
    assert all(q.status == "approved" for q in questions)
    # 场景与课程
    courses = await service.list_courses(db_session, tenant_id=TENANT, user_id=USER)
    assert len(courses) == 5
    scenarios = await service.list_scenarios(db_session, tenant_id=TENANT)
    assert len(scenarios) == len(SCENARIOS)


async def test_course_lesson_progress_and_learning_path(db_session: AsyncSession) -> None:
    """学习课程、标记完成并生成岗位学习路径。"""
    # 种子
    await _seed(db_session)
    # 课程与课时
    courses = await service.list_courses(db_session, tenant_id=TENANT, user_id=USER)
    detail = await service.get_course_detail(db_session, tenant_id=TENANT, course_id=courses[0].id, user_id=USER)
    assert detail.lessons
    # 完成第一课时（幂等）
    completed = await service.complete_lesson(db_session, tenant_id=TENANT, user_id=USER, lesson_id=detail.lessons[0].id)
    again = await service.complete_lesson(db_session, tenant_id=TENANT, user_id=USER, lesson_id=detail.lessons[0].id)
    assert completed["completed"] is True
    assert again["completed_lessons"] == 1
    # 学习路径包含岗位推荐课程
    path = await service.get_learning_path(db_session, tenant_id=TENANT, user_id=USER, position_code="appraiser")
    assert path.position_code == "appraiser"
    assert path.courses
    assert path.questions
    assert path.estimated_minutes > 0


async def test_question_requires_review_before_exam(db_session: AsyncSession) -> None:
    """AI 草稿题不能直接入卷，人工审核 approved 后才能组卷。"""
    # 种子
    await _seed(db_session)
    # 新增题目不带状态，服务强制 draft
    created = await service.create_question(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=QuestionCreateRequest(
            type="single",
            stem="测试草稿题：核价放行前需要满足什么？",
            options=[{"key": "A", "text": "放行门条件"}, {"key": "B", "text": "忽略证据"}],
            answer="A",
            explanation="需满足放行门条件",
            knowledge_point_codes=["MAN-06"],
            source_chunk_ids=["chunk-1"],
            source_label="manual.ts 核验",
            status="approved",
        ),
    )
    assert created.status == "draft"
    # 草稿不能入卷
    try:
        await service.create_exam(
            db_session,
            tenant_id=TENANT,
            user_id=USER,
            payload=ExamCreateRequest(title="草稿题试卷", question_ids=[created.id]),
        )
        raise AssertionError("draft 题目不应能入卷")
    except Exception as exc:  # noqa: BLE001
        # 期望业务错误
        assert "审核" in str(exc)
    # 审核通过
    approved = await service.review_question(
        db_session, tenant_id=TENANT, user_id=USER, question_id=created.id, status="approved"
    )
    assert approved.status == "approved"
    # 审核后可组卷
    exam = await service.create_exam(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=ExamCreateRequest(title="草稿题转正试卷", question_ids=[created.id]),
    )
    assert exam.exam.question_count == 1


async def test_exam_fail_then_pass_closes_loop_with_certificate(db_session: AsyncSession) -> None:
    """考试失败生成补学任务，通过后更新任务并幂等发证书与学时。"""
    # 种子
    await _seed(db_session)
    # 取已审核题目按题型混合组卷
    questions = await service.list_questions(db_session, tenant_id=TENANT)
    objective = [q for q in questions if q.type in {"single", "multiple", "judge"}][:5]
    # 组卷
    exam = await service.create_exam(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=ExamCreateRequest(title="综合测验", question_ids=[q.id for q in objective], pass_score=60),
    )
    # 全部答错提交
    wrong_answers = [AnswerSubmitItem(question_id=q.id, answer="__WRONG__") for q in objective]
    failed = await service.submit_exam(
        db_session, tenant_id=TENANT, user_id=USER, exam_id=exam.exam.id, answers=wrong_answers
    )
    assert failed.passed is False
    assert failed.score == 0.0
    # 生成 exam_failed 补学任务
    assignments = await service.list_assignments(db_session, tenant_id=TENANT, user_id=USER)
    assert any(a.source == "exam_failed" and a.status == "open" for a in assignments)
    # 错题本可查到题目
    wrongs = await service.get_wrong_questions(db_session, tenant_id=TENANT, user_id=USER)
    assert len(wrongs) == 5
    # 全部答对提交
    correct_answers = [AnswerSubmitItem(question_id=q.id, answer=q.answer) for q in objective]
    passed = await service.submit_exam(
        db_session, tenant_id=TENANT, user_id=USER, exam_id=exam.exam.id, answers=correct_answers
    )
    assert passed.passed is True
    assert passed.score == 100.0
    # 证书与学时各一条
    certs = await repo.list_certificates(db_session, tenant_id=TENANT, user_id=USER)
    hours = await repo.list_hours(db_session, tenant_id=TENANT, user_id=USER)
    assert len(certs) == 1
    assert len(hours) == 1
    # 再次通过不重复发证书
    await service.submit_exam(
        db_session, tenant_id=TENANT, user_id=USER, exam_id=exam.exam.id, answers=correct_answers
    )
    certs_again = await repo.list_certificates(db_session, tenant_id=TENANT, user_id=USER)
    assert len(certs_again) == 1
    # 任务被置为 passed
    assignments_after = await service.list_assignments(db_session, tenant_id=TENANT, user_id=USER)
    assert all(a.status == "passed" for a in assignments_after)
    # 进度汇总
    progress = await service.get_progress(db_session, tenant_id=TENANT, user_id=USER)
    assert progress.attempts_total == 3
    assert progress.attempts_passed == 2
    assert progress.certificates


async def test_practice_event_assignment_and_roleplay(db_session: AsyncSession) -> None:
    """随堂练习、业务事件自动派发任务、陪练评分与任务闭环。"""
    # 种子
    await _seed(db_session)
    # 取一道单选
    questions = await service.list_questions(db_session, tenant_id=TENANT)
    single = next(q for q in questions if q.type == "single")
    # 先答错练习
    wrong = await service.submit_practice(
        db_session, tenant_id=TENANT, user_id=USER, question_id=single.id, answer="B"
    )
    assert wrong.correct is False
    assert wrong.correct_answer == "A"
    # 再答对练习
    right = await service.submit_practice(
        db_session, tenant_id=TENANT, user_id=USER, question_id=single.id, answer="A"
    )
    assert right.correct is True
    # 上报业务事件自动归因并生成报告退回学习任务
    event = await service.ingest_event(
        db_session,
        tenant_id=TENANT,
        creator_id=USER,
        payload=EventCreateRequest(
            user_id=OTHER,
            event_type="report_rejected",
            knowledge_point_codes=["MAN-07", "MAN-09"],
            title="报告被退回：政策引用失效",
            due_days=3,
        ),
    )
    assert event.assignment is not None
    assert event.assignment.source == "report_review"
    assert event.assignment.user_id == OTHER
    assert event.assignment.course_ids
    assert event.assignment.question_ids
    # 给 OTHER 创建陪练任务并提交陪练
    scenarios = await service.list_scenarios(db_session, tenant_id=TENANT)
    scenario = scenarios[0]
    transcript = [
        {"role": "assistant", "content": "你们估价太低了，能不能调高？"},
        {"role": "user", "content": "我理解您的感受，我先倾听并了解情况。核价依据是可比案例、时间窗和成交样本数据；按规定不能无依据调整，要坚持独立客观合规，我们可以核实您说的案例并补充资料后复评。"},
    ]
    result = await service.submit_roleplay(
        db_session,
        tenant_id=TENANT,
        user_id=OTHER,
        payload=RoleplaySubmitRequest(scenario_id=scenario.id, transcript=transcript),
    )
    assert result.score >= 70.0
    assert result.passed is True
    assert result.criteria
    # 陪练关联任务被置为 passed
    other_assignments = await service.list_assignments(db_session, tenant_id=TENANT, user_id=OTHER)
    assert any(a.status == "passed" for a in other_assignments)
    # 管理概览
    overview = await service.get_overview(db_session, tenant_id=TENANT)
    assert overview.courses == 5
    assert overview.roleplay_sessions == 1


async def test_service_course_create_and_tenant_isolation(db_session: AsyncSession) -> None:
    """管理端创建课程可用，跨租户查询不可见。"""
    # 种子
    await _seed(db_session)
    # 管理端创建课程与课时
    created = await service.create_course(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=CourseCreateRequest(
            title="新增微课",
            position_codes=["assistant"],
            lessons=[],
        ),
    )
    assert created.title == "新增微课"
    # 构造另一个租户的课程
    other_course = m.TrainingCourse(tenant_id="tenant-other", code="other", title="其他租户课程")
    db_session.add(other_course)
    await db_session.flush()
    # 跨租户按 ID 查询应 404
    try:
        await service.get_course_detail(db_session, tenant_id=TENANT, course_id=other_course.id, user_id=USER)
        raise AssertionError("不应读取到其他租户课程")
    except Exception as exc:  # noqa: BLE001
        assert "不存在" in str(exc)
    # 跨租户列表不可见
    other_list = await service.list_courses(db_session, tenant_id="tenant-none", user_id=USER)
    assert other_list == []
async def test_exam_pass_keeps_unrelated_assignment_open(db_session: AsyncSession) -> None:
    """阶段 52：通过考试只关闭相关补学任务，不清空手动指派的无关任务。"""
    # 种子
    await _seed(db_session)
    # 手动创建一个与考试无关的任务（无知识点）
    manual = await service.create_assignment(
        db_session,
        tenant_id=TENANT,
        creator_id=USER,
        payload=AssignmentCreateRequest(user_id=USER, title="无关手动任务", source="manual"),
    )
    # 组卷并满分通过
    questions = await service.list_questions(db_session, tenant_id=TENANT)
    objective = [q for q in questions if q.type in {"single", "multiple", "judge"}][:3]
    exam = await service.create_exam(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=ExamCreateRequest(title="范围检查卷", question_ids=[q.id for q in objective], pass_score=60),
    )
    answers = [AnswerSubmitItem(question_id=q.id, answer=q.answer) for q in objective]
    result = await service.submit_exam(
        db_session, tenant_id=TENANT, user_id=USER, exam_id=exam.exam.id, answers=answers
    )
    assert result.passed is True
    # 无关任务保持 open
    after = await service.list_assignments(db_session, tenant_id=TENANT, user_id=USER)
    untouched = next(a for a in after if a.id == manual.id)
    assert untouched.status == "open"


async def test_roleplay_advances_in_progress_assignment(db_session: AsyncSession) -> None:
    """阶段 52：陪练任务进行中（in_progress）后再次高分陪练也能置为 passed。"""
    # 种子
    await _seed(db_session)
    # 建含陪练场景的任务
    scenarios = await service.list_scenarios(db_session, tenant_id=TENANT)
    scenario = scenarios[0]
    manual = await service.create_assignment(
        db_session,
        tenant_id=TENANT,
        creator_id=USER,
        payload=AssignmentCreateRequest(user_id=USER, title="陪练专项", source="manual"),
    )
    # 直接把任务置为进行中并关联该场景
    assignment_row = await repo.get_assignment(db_session, tenant_id=TENANT, assignment_id=manual.id)
    assignment_row.status = "in_progress"
    assignment_row.scenario_ids = [scenario.id]
    await db_session.flush()
    # 提交高分对话
    transcript = [
        {"role": "assistant", "content": "你们估价太低了，能不能调高？"},
        {"role": "user", "content": "我理解您的感受，我先倾听并了解情况。核价依据是可比案例、时间窗和成交样本数据；按规定不能无依据调整，要坚持独立客观合规，我们可以核实您说的案例并补充资料后复评。"},
    ]
    result = await service.submit_roleplay(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=RoleplaySubmitRequest(scenario_id=scenario.id, transcript=transcript),
    )
    assert result.passed is True
    # 任务被推进为 passed
    after = await service.list_assignments(db_session, tenant_id=TENANT, user_id=USER)
    assert next(a for a in after if a.id == manual.id).status == "passed"


async def test_learning_path_estimated_minutes_excludes_completed(db_session: AsyncSession) -> None:
    """阶段 52：学习路径预计时长只统计未完成课时。"""
    # 种子
    await _seed(db_session)
    # 初始学习路径
    before = await service.get_learning_path(db_session, tenant_id=TENANT, user_id=USER)
    assert before.courses
    # 取第一门推荐课程详情
    detail = await service.get_course_detail(
        db_session, tenant_id=TENANT, course_id=before.courses[0].id, user_id=USER
    )
    assert detail.lessons
    # 完成其中一个课时
    target_lesson = detail.lessons[0]
    await service.complete_lesson(
        db_session, tenant_id=TENANT, user_id=USER, lesson_id=target_lesson.id
    )
    # 再次计算学习路径
    after = await service.get_learning_path(db_session, tenant_id=TENANT, user_id=USER)
    # 预计时长应减少该课时时长
    assert before.estimated_minutes - after.estimated_minutes == target_lesson.duration_minutes


async def test_roleplay_reply_calls_llm_gateway(db_session: AsyncSession, monkeypatch) -> None:
    """阶段 53：AI 陪练回复走云端模型网关，系统提示包含场景与角色设定。"""
    # 延迟导入避免顶部堆叠
    from app.modules.llm_gateway import service as llm_gateway_service
    from app.modules.training.schemas import RoleplayReplyRequest

    # 种子
    await _seed(db_session)
    scenarios = await service.list_scenarios(db_session, tenant_id=TENANT)
    scenario = scenarios[0]
    # 捕获传给网关的消息
    captured: dict = {}

    async def fake_complete(db, *, tenant_id, user_id, messages, model=None, temperature=0.2, max_tokens=800, **kwargs):
        """假模型回复：记录入参并返回固定文本。"""
        captured["messages"] = messages
        captured["tenant_id"] = tenant_id
        return "你说的核价依据是什么？请给出可比案例。"

    # 替换网关内部补全
    monkeypatch.setattr(llm_gateway_service, "complete_text", fake_complete)
    # 调回复服务
    result = await service.reply_roleplay(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=RoleplayReplyRequest(
            scenario_id=scenario.id,
            transcript=[{"role": "user", "content": "我们是按可比案例和时间窗核价的。"}],
        ),
    )
    assert result.reply == "你说的核价依据是什么？请给出可比案例。"
    assert result.role == scenario.role
    assert captured["tenant_id"] == TENANT
    assert captured["messages"][0]["role"] == "system"
    assert scenario.title in captured["messages"][0]["content"]
    assert captured["messages"][-1] == {"role": "user", "content": "我们是按可比案例和时间窗核价的。"}


async def test_roleplay_reply_without_model_channel_raises(db_session: AsyncSession) -> None:
    """阶段 53：租户未配置任何云端模型渠道时返回可读错误。"""
    # 延迟导入
    from app.core.errors import AppError
    from app.modules.training.schemas import RoleplayReplyRequest

    # 种子
    await _seed(db_session)
    scenarios = await service.list_scenarios(db_session, tenant_id=TENANT)
    scenario = scenarios[0]
    try:
        await service.reply_roleplay(
            db_session,
            tenant_id=TENANT,
            user_id=USER,
            payload=RoleplayReplyRequest(scenario_id=scenario.id, transcript=[]),
        )
        raise AssertionError("无模型渠道时应报错")
    except AppError as exc:
        assert exc.code == "MODEL_NOT_AVAILABLE"

async def test_roleplay_scoring_uses_llm_semantics(db_session: AsyncSession, monkeypatch) -> None:
    """阶段 60 E2E：陪练评分优先走模型语义评分，而不是只按关键词覆盖估算。"""
    # 延迟导入 JSON 与模型网关
    import json
    from app.modules.llm_gateway import service as llm_gateway_service

    # 种子生成陪练场景
    await _seed(db_session)
    # 取第一个场景及其评分项
    scenarios = await service.list_scenarios(db_session, tenant_id=TENANT)
    scenario = scenarios[0]
    # 提取评分项原始配置
    criteria = list((scenario.rubric or {}).get("criteria") or [])
    # 记录调用参数，确认评分确实请求模型
    captured: dict = {}

    async def fake_complete(db, *, tenant_id, user_id, messages, model=None, temperature=0.2, max_tokens=800, **kwargs):
        """假模型：按语义返回高分和评分项明细。"""
        # 记录系统提示词
        captured["messages"] = messages
        # 模拟模型逐项给出高分，不依赖关键词逐字命中
        scored = [
            {"id": item.get("id"), "score": 90, "matched_points": ["明确拒绝不当估值"], "missing_points": ["未强调全程留痕"]}
            for item in criteria
        ]
        # 返回严格 JSON
        return json.dumps({"score": 90, "criteria": scored, "feedback": "能够明确拒绝不当要求并给出合规路径，建议补充全程留痕。"}, ensure_ascii=False)

    # 替换网关补全入口
    monkeypatch.setattr(llm_gateway_service, "complete_text", fake_complete)
    # 用不含固定关键词但语义合规的回答提交
    result = await service.submit_roleplay(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=RoleplaySubmitRequest(
            scenario_id=scenario.id,
            transcript=[
                {"role": "assistant", "content": "你能不能通融一下，把估值调高一点？"},
                {"role": "user", "content": "我理解您着急，但故意抬高价格违反职业操守，我不能这样做。我们可以一起把材料补齐，按真实成交情况重新核算。"},
            ],
        ),
    )
    # 分数应来自模型语义评分而不是关键词覆盖率
    assert result.score == 90.0
    # 高分应通过
    assert result.passed is True
    # 评语应使用模型返回内容
    assert "明确拒绝" in result.feedback
    # 确认调用模型时包含评分项与对话
    assert "评分项" in captured["messages"][1]["content"]
    # 返回明细保留每一项 AI 分数
    assert all(float(item["score"]) == 90.0 for item in result.criteria)


async def test_roleplay_submit_accepts_local_evaluation_without_cloud_llm(db_session: AsyncSession, monkeypatch) -> None:
    """阶段 75：桌面端携带主对话模型本地评分时，云端直接持久化且不调用自己的陪练模型。"""
    # 延迟导入模型网关服务，用抛错桩确认不会被调用
    from app.modules.llm_gateway import service as llm_gateway_service

    # 种子生成陪练场景
    await _seed(db_session)
    # 取一个已发布场景
    scenarios = await service.list_scenarios(db_session, tenant_id=TENANT)
    scenario = scenarios[0]

    async def forbidden_complete(*args, **kwargs):
        """云端若调用陪练模型说明本地评分旁路失效，直接让测试失败。"""
        raise AssertionError("携带本地评分时不应再调用云端模型")

    # 替换云端模型入口
    monkeypatch.setattr(llm_gateway_service, "complete_text", forbidden_complete)
    # 提交带本地评分结果的陪练记录
    result = await service.submit_roleplay(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=RoleplaySubmitRequest(
            scenario_id=scenario.id,
            transcript=[
                {"role": "assistant", "content": "能不能把估值调高一点？"},
                {"role": "user", "content": "不能违反职业操守，需要按真实成交情况重新核算。"},
            ],
            evaluation=RoleplayEvaluationPayload(
                score=87.5,
                criteria=[{"id": "c1", "name": "合规拒绝", "score": 90, "matched_keywords": [], "missing_keywords": []}],
                feedback="本地主对话模型评分：整体合规",
                grading_method="ai",
            ),
        ),
    )
    # 分数和评语直接采用本地模型结果
    assert result.score == 87.5
    assert result.passed is True
    assert "本地主对话模型评分" in result.feedback
    assert result.criteria[0]["id"] == "c1"
    # 查询数据库确认评分方式记录为 ai
    queried = await db_session.execute(
        select(m.TrainingRoleplaySession).where(m.TrainingRoleplaySession.tenant_id == TENANT)
    )
    # 取全部陪练记录
    stored = queried.scalars().all()
    # 必须写入且标记 ai 方式
    assert any((item.score or {}).get("grading_method") == "ai" for item in stored)


async def test_seed_creates_exams_and_updates_existing_lessons(db_session: AsyncSession) -> None:
    """阶段 55：种子生成可考试卷、陪练角色方向正确且重复执行会更新旧正文。"""
    # 首次写入
    first = await _seed(db_session)
    assert first["new_exams"] == 3
    # 试卷列表含两套已发布试卷且有题目
    exams = await service.list_exams(db_session, tenant_id=TENANT)
    seeded = [e for e in exams if e.title in {"房地产交易税费与合规基础测验", "核价规范与报告质检测验"}]
    assert len(seeded) == 2
    assert all(e.status == "published" and e.question_count > 0 for e in seeded)
    # 陪练场景：AI 扮演施压方/客户，学员扮演估价师
    scenarios = await service.list_scenarios(db_session, tenant_id=TENANT)
    assert all(s.customer_role == "估价师" for s in scenarios)
    assert {s.role for s in scenarios} == {"贷款客户", "业务经理"}
    # 模拟旧租户正文被写成占位内容后再次运行种子会被更新
    courses = await service.list_courses(db_session, tenant_id=TENANT, user_id=USER)
    detail = await service.get_course_detail(db_session, tenant_id=TENANT, course_id=courses[0].id, user_id=USER)
    # 直接改库模拟旧数据
    from app.modules.training import models as tm

    lesson_row = (
        await db_session.execute(
            select(tm.TrainingLesson).where(tm.TrainingLesson.id == detail.lessons[0].id)
        )
    ).scalar_one()
    lesson_row.content_md = "旧占位正文"
    await db_session.flush()
    # 再次运行种子
    second = await _seed(db_session)
    assert second["new_exams"] == 0
    assert second["updated_lessons"] >= 1
    refreshed = await service.get_course_detail(db_session, tenant_id=TENANT, course_id=courses[0].id, user_id=USER)
    assert "旧占位正文" not in refreshed.lessons[0].content_md
    assert len(refreshed.lessons[0].content_md) > 300


# ===== 阶段 58：考试状态机 / AI 主观评分 / 人工复核 / 管理 CRUD 测试 =====

async def test_exam_state_machine_draft_resume_and_single_submit(db_session: AsyncSession, monkeypatch) -> None:
    """开始考试→草稿保存→恢复快照→交卷→禁止重复提交；超时自动交卷。"""
    # 种子题库
    await _seed(db_session)
    questions = [q for q in await service.list_questions(db_session, tenant_id=TENANT) if q.type == "single"][:3]
    exam = await service.create_exam(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=ExamCreateRequest(
            title="状态机测试卷",
            question_ids=[q.id for q in questions],
            shuffle_questions=True,
            shuffle_options=True,
            max_attempts=2,
            exam_mode="focus",
            focus_violation_limit=2,
        ),
    )
    # 开始考试
    started = await service.start_exam(db_session, tenant_id=TENANT, user_id=USER, exam_id=exam.exam.id)
    assert started.resumed is False
    assert started.deadline_at is not None
    assert len(started.questions) == 3
    # 再次开始：恢复同一答卷和乱序快照
    resumed = await service.start_exam(db_session, tenant_id=TENANT, user_id=USER, exam_id=exam.exam.id)
    assert resumed.resumed is True
    assert resumed.attempt_id == started.attempt_id
    assert [q.id for q in resumed.questions] == [q.id for q in started.questions]
    # 自动保存草稿
    draft_answer = questions[0].answer
    saved = await service.save_exam_answers(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        exam_id=exam.exam.id,
        payload=__import__("app.modules.training.schemas", fromlist=["ExamSaveRequest"]).ExamSaveRequest(
            answers=[AnswerSubmitItem(question_id=questions[0].id, answer=draft_answer)],
            focus_violations=1,
            focus_events=[{"type": "visibility", "at": "2026-12-28T10:00:00Z"}],
        ),
    )
    assert saved["submitted"] is False
    assert saved["focus_violations"] == 1
    # 交卷（未传答案时自动合并草稿）
    result = await service.submit_exam(
        db_session, tenant_id=TENANT, user_id=USER, exam_id=exam.exam.id, answers=[]
    )
    assert result.status == "graded"
    assert result.answers
    # 同一答卷不能重复提交（没有进行中答卷后再次提交会创建新答卷，这里验证已定稿答卷状态不再 in_progress）
    attempt = await repo.get_attempt(db_session, tenant_id=TENANT, attempt_id=result.attempt_id)
    assert attempt is not None and attempt.status == "graded"
    # 余额次数仅剩 1 次
    from app.core.errors import AppError

    started2 = await service.start_exam(db_session, tenant_id=TENANT, user_id=USER, exam_id=exam.exam.id)
    # 模拟超时：把截止时间改到过去，保存草稿触发自动交卷
    attempt2 = await repo.get_attempt(db_session, tenant_id=TENANT, attempt_id=started2.attempt_id)
    from datetime import datetime, timedelta, timezone

    attempt2.deadline_at = datetime.now(timezone.utc) - timedelta(minutes=1)
    await db_session.flush()
    forced = await service.save_exam_answers(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        exam_id=exam.exam.id,
        payload=__import__("app.modules.training.schemas", fromlist=["ExamSaveRequest"]).ExamSaveRequest(answers=[]),
    )
    assert forced["auto_submitted"] is True
    # 次数用完
    try:
        await service.start_exam(db_session, tenant_id=TENANT, user_id=USER, exam_id=exam.exam.id)
        raise AssertionError("次数用完后不应允许开始")
    except AppError as exc:
        assert exc.code == "EXAM_ATTEMPTS_EXCEEDED"


async def test_exam_scope_users_and_position(db_session: AsyncSession, monkeypatch) -> None:
    """考试发布范围按指定员工/岗位过滤。"""
    await _seed(db_session)
    questions = [q for q in await service.list_questions(db_session, tenant_id=TENANT) if q.type == "single"][:1]
    # 指定员工范围
    user_exam = await service.create_exam(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=ExamCreateRequest(
            title="指定员工卷", question_ids=[q.id for q in questions], scope_type="users", target_user_ids=[USER]
        ),
    )
    listed_other = await service.list_exams(db_session, tenant_id=TENANT, user_id=OTHER)
    assert all(e.id != user_exam.exam.id for e in listed_other)
    # 给 OTHER 设置岗位，创建岗位范围卷
    positions = await service.list_positions(db_session, tenant_id=TENANT)
    # 测试库未建用户表数据，直接写入岗位映射验证范围过滤
    db_session.add(m.TrainingUserPosition(tenant_id=TENANT, user_id=OTHER, position_code=positions[0].code))
    await db_session.flush()
    pos_exam = await service.create_exam(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=ExamCreateRequest(
            title="岗位卷",
            question_ids=[q.id for q in questions],
            scope_type="position",
            target_position_codes=[positions[0].code],
        ),
    )
    listed_other2 = await service.list_exams(db_session, tenant_id=TENANT, user_id=OTHER)
    assert any(e.id == pos_exam.exam.id for e in listed_other2)


async def test_subjective_ai_grading_and_manual_review_loop(db_session: AsyncSession, monkeypatch) -> None:
    """主观题 AI 评分、低置信度转人工复核、复核后重算总分并闭环。"""
    await _seed(db_session)
    from app.modules.training import schemas as ts

    concept = await service.create_question(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=QuestionCreateRequest(
            type="concept",
            stem="简述房地产估价现场查勘应留存哪些证据？",
            answer={
                "reference_answer": "应留存查勘照片、影像记录、权属资料复印件与估价师现场记录。",
                "points": [
                    {"point": "影像记录", "weight": 1},
                    {"point": "权属资料", "weight": 1},
                    {"point": "现场记录", "weight": 1},
                ],
                "keywords": ["影像记录", "权属资料", "现场记录"],
            },
            explanation="依据估价规范现场查勘要求",
            knowledge_point_codes=["MAN-06"],
        ),
    )
    await service.review_question(db_session, tenant_id=TENANT, user_id=USER, question_id=concept.id, status="approved")
    exam = await service.create_exam(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=ExamCreateRequest(title="主观题AI评分卷", question_ids=[concept.id], pass_score=60),
    )
    # 1) 高置信度 AI 评分直接定稿
    async def high_conf_reply(*args, **kwargs):
        return '{"score": 90, "hit_points": ["影像记录"], "missing_points": [], "feedback": "要点基本完整", "confidence": 0.9}'

    monkeypatch.setattr(service.llm_gateway_service, "complete_text", high_conf_reply)
    await service.start_exam(db_session, tenant_id=TENANT, user_id=USER, exam_id=exam.exam.id)
    res = await service.submit_exam(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        exam_id=exam.exam.id,
        answers=[AnswerSubmitItem(question_id=concept.id, answer="已留存影像记录和权属资料")],
    )
    # 阶段 60：含主观题交卷立即返回 grading，不等待 AI 调用
    assert res.status == "grading", res.model_dump()
    assert res.answers == []
    # 后台 worker 执行完阅卷后成绩才定稿
    from app.modules.training import grading_worker
    assert await grading_worker.grade_attempt_with_session(db_session, tenant_id=TENANT, attempt_id=res.attempt_id) is True
    detail = await service.get_attempt_result(
        db_session, tenant_id=TENANT, attempt_id=res.attempt_id, viewer_user_id=USER
    )
    assert detail.attempt.status == "graded"
    assert detail.attempt.passed is True
    assert detail.answers[0].grading_method == "ai"
    assert detail.answers[0].score > 0
    # 主观题返回结构化参考答案与要点，不再让前端收到原始字典
    assert isinstance(detail.answers[0].standard_answer, str)
    assert detail.answers[0].reference_answer
    assert detail.answers[0].scoring_points
    # 2) 低置信度转人工复核
    exam2 = await service.create_exam(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=ExamCreateRequest(title="主观题复核卷", question_ids=[concept.id], pass_score=60),
    )
    async def low_conf_reply(*args, **kwargs):
        return '{"score": 70, "hit_points": [], "missing_points": ["权属资料"], "feedback": "把握不足", "confidence": 0.2}'

    monkeypatch.setattr(service.llm_gateway_service, "complete_text", low_conf_reply)
    await service.start_exam(db_session, tenant_id=TENANT, user_id=USER, exam_id=exam2.exam.id)
    pending = await service.submit_exam(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        exam_id=exam2.exam.id,
        answers=[AnswerSubmitItem(question_id=concept.id, answer="有影像记录")],
    )
    assert pending.status == "grading"
    assert pending.passed is False
    # 后台 worker 采用低置信度结果后进入人工复核
    assert await grading_worker.grade_attempt_with_session(db_session, tenant_id=TENANT, attempt_id=pending.attempt_id) is True
    pending_detail = await service.get_attempt_result(
        db_session, tenant_id=TENANT, attempt_id=pending.attempt_id, viewer_user_id=USER
    )
    assert pending_detail.attempt.status == "pending_review"
    assert pending_detail.attempt.passed is False
    reviews = await service.list_pending_reviews(db_session, tenant_id=TENANT)
    assert len(reviews) == 1
    reviewed = await service.review_answer(
        db_session,
        tenant_id=TENANT,
        reviewer_id=USER,
        answer_id=reviews[0].answer_id,
        payload=ts.ManualReviewRequest(score=100, note="要点齐全，人工改满分"),
    )
    assert reviewed.attempt.status == "graded"
    assert reviewed.attempt.passed is True
    assert reviewed.answers[0].grading_method == "manual"


async def test_question_lesson_exam_crud_and_assignment_explicit(db_session: AsyncSession) -> None:
    """题库/课时/试卷编辑删除与任务显式资源配置。"""
    await _seed(db_session)
    from app.modules.training import schemas as ts

    # 新增题目→编辑→删除（未入卷可删除）
    created = await service.create_question(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=QuestionCreateRequest(
            type="judge",
            stem="判断题：估价报告必须由至少两名注册估价师签字。",
            options=[{"key": "A", "text": "正确"}, {"key": "B", "text": "错误"}],
            answer="A",
        ),
    )
    updated = await service.update_question(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        question_id=created.id,
        payload=ts.QuestionUpdateRequest(stem="判断题：估价报告需注册估价师签字。", difficulty=2, status="approved"),
    )
    assert updated.difficulty == 2 and updated.status == "approved"
    deleted = await service.delete_question(db_session, tenant_id=TENANT, user_id=USER, question_id=created.id)
    assert deleted["deleted"] is True
    # 课时编辑
    courses = await service.list_courses(db_session, tenant_id=TENANT, user_id=USER)
    detail = await service.get_course_detail(db_session, tenant_id=TENANT, course_id=courses[0].id, user_id=USER)
    lesson = await service.update_lesson(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        lesson_id=detail.lessons[0].id,
        payload=ts.LessonUpdateRequest(title="更新后的课时标题", duration_minutes=20),
    )
    assert lesson.title == "更新后的课时标题" and lesson.duration_minutes == 20
    # 题目数组卷→编辑状态→删除
    approved = [q for q in await service.list_questions(db_session, tenant_id=TENANT) if q.status == "approved"][:2]
    exam = await service.create_exam(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=ExamCreateRequest(title="可编辑试卷", question_ids=[approved[0].id]),
    )
    edited = await service.update_exam(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        exam_id=exam.exam.id,
        payload=ts.ExamUpdateRequest(title="编辑后试卷", question_ids=[q.id for q in approved], status="archived"),
    )
    assert edited.exam.title == "编辑后试卷" and edited.exam.question_count == 2 and edited.exam.status == "archived"
    deleted_exam = await service.delete_exam(db_session, tenant_id=TENANT, user_id=USER, exam_id=exam.exam.id)
    assert deleted_exam["deleted"] is True
    # 显式资源任务
    assignment = await service.create_assignment(
        db_session,
        tenant_id=TENANT,
        creator_id=USER,
        payload=AssignmentCreateRequest(
            user_id=OTHER,
            title="指定课程任务",
            course_ids=[courses[0].id],
            question_ids=[],
            scenario_ids=[],
        ),
    )
    assert assignment.course_ids == [courses[0].id]
    assert assignment.question_ids == []




async def test_stage61_catalog_scenario_crud_permissions_links_and_guards(db_session: AsyncSession) -> None:
    """阶段 61：知识点/岗位/陪练场景管理端 CRUD、知识库文档关联校验与引用保护。"""
    # 延迟导入新增 Schema 与知识库模型
    from app.core.errors import AppError
    from app.modules.knowledge.models import KbDocument
    from app.modules.training.schemas import (
        KnowledgePointCreateRequest,
        KnowledgePointUpdateRequest,
        PositionCreateRequest,
        PositionPointInput,
        PositionUpdateRequest,
        ScenarioCreateRequest,
        ScenarioCriterionInput,
        ScenarioUpdateRequest,
    )

    # 写入种子数据，保证培训业务有基础数据
    await _seed(db_session)
    # 创建平台公共文档与本租户文档
    platform_doc = KbDocument(tenant_id=None, scope="platform", title="平台估价规范", status="published")
    tenant_doc = KbDocument(tenant_id=TENANT, scope="tenant", title="本租户作业指引", status="published")
    # 入库并 flush 生成 ID
    db_session.add_all([platform_doc, tenant_doc])
    await db_session.flush()
    # 1）新增知识点：关联平台文档 + 本租户文档
    kp = await service.create_knowledge_point(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=KnowledgePointCreateRequest(
            code="KP-STAGE61",
            title="阶段61测试知识点",
            description="用于验证管理端 CRUD",
            space="training",
            source_document_ids=[platform_doc.id, tenant_doc.id],
        ),
    )
    # 关联文档写入成功
    assert kp.source_document_ids == [platform_doc.id, tenant_doc.id]
    # 更新知识点：改成只关联本租户文档
    updated_kp = await service.update_knowledge_point(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        knowledge_point_id=kp.id,
        payload=KnowledgePointUpdateRequest(title="阶段61测试知识点-改", source_document_ids=[tenant_doc.id]),
    )
    assert updated_kp.title == "阶段61测试知识点-改"
    assert updated_kp.source_document_ids == [tenant_doc.id]
    # 关联不存在的文档必须被拒绝
    try:
        await service.update_knowledge_point(
            db_session,
            tenant_id=TENANT,
            user_id=USER,
            knowledge_point_id=kp.id,
            payload=KnowledgePointUpdateRequest(source_document_ids=["doc-not-exists"]),
        )
        assert False, "关联不存在文档应抛出错误"
    except AppError as exc:
        assert exc.code == "DOCUMENT_NOT_FOUND"
    # 2）新增岗位并绑定知识点
    position = await service.create_position(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=PositionCreateRequest(
            code="pos-stage61",
            name="阶段61测试岗位",
            description="岗位说明",
            points=[PositionPointInput(knowledge_point_id=kp.id, required_level=3)],
        ),
    )
    assert position.code == "pos-stage61"
    assert position.knowledge_points[0]["id"] == kp.id
    assert position.knowledge_points[0]["required_level"] == 3
    # 更新岗位：名称与要求等级
    updated_position = await service.update_position(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        position_id=position.id,
        payload=PositionUpdateRequest(
            name="阶段61测试岗位-改",
            points=[PositionPointInput(knowledge_point_id=kp.id, required_level=1)],
        ),
    )
    assert updated_position.name == "阶段61测试岗位-改"
    assert updated_position.knowledge_points[0]["required_level"] == 1
    # 被岗位能力模型引用的知识点禁止删除
    try:
        await service.delete_knowledge_point(db_session, tenant_id=TENANT, user_id=USER, knowledge_point_id=kp.id)
        assert False, "被岗位引用的知识点应禁止删除"
    except AppError as exc:
        assert exc.code == "KNOWLEDGE_POINT_IN_USE"
    # 3）新增陪练场景（草稿）：员工端不可见，管理端可见
    scenario = await service.create_scenario(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=ScenarioCreateRequest(
            code="scenario-stage61",
            title="阶段61测试场景",
            role="客户",
            customer_role="估价师",
            background="客户质疑估价结果",
            opening="你们这个估价是不是偏低了？",
            turns=3,
            criteria=[
                ScenarioCriterionInput(name="政策依据", weight=2, description="引用政策条款", keywords=["政策", "规范"]),
            ],
            knowledge_point_ids=[kp.id],
            status="draft",
        ),
    )
    assert scenario.status == "draft"
    # 员工端仅能看到已发布场景
    published_only = await service.list_scenarios(db_session, tenant_id=TENANT)
    assert all(item.id != scenario.id for item in published_only)
    # 管理端（含草稿）能看到
    all_scenarios = await service.list_scenarios(db_session, tenant_id=TENANT, include_draft=True)
    assert any(item.id == scenario.id for item in all_scenarios)
    # 发布场景并调整评分项
    published = await service.update_scenario(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        scenario_id=scenario.id,
        payload=ScenarioUpdateRequest(
            status="published",
            criteria=[
                ScenarioCriterionInput(id="c1", name="政策依据", weight=3, description="引用政策条款", keywords=["政策"]),
                ScenarioCriterionInput(id="c2", name="沟通态度", weight=1, description="耐心解释", keywords=["理解"]),
            ],
        ),
    )
    assert published.status == "published"
    assert len(published.rubric["criteria"]) == 2
    assert published.rubric["criteria"][0]["description"] == "引用政策条款"
    # 发布后员工端可见
    published_only = await service.list_scenarios(db_session, tenant_id=TENANT)
    assert any(item.id == scenario.id for item in published_only)
    # 模拟已有陪练记录后禁止删除场景
    db_session.add(m.TrainingRoleplaySession(tenant_id=TENANT, user_id=USER, scenario_id=scenario.id, transcript=[], score={}, feedback=""))
    await db_session.flush()
    try:
        await service.delete_scenario(db_session, tenant_id=TENANT, user_id=USER, scenario_id=scenario.id)
        assert False, "有陪练记录的场景应禁止删除"
    except AppError as exc:
        assert exc.code == "SCENARIO_IN_USE"
    # 4）清理引用后可正常删除：先解绑岗位再删岗位，再解除场景引用后删知识点，新建无引用场景可删除
    await service.delete_position(db_session, tenant_id=TENANT, user_id=USER, position_id=position.id)
    # 被陪练场景引用时知识点仍应受保护
    try:
        await service.delete_knowledge_point(db_session, tenant_id=TENANT, user_id=USER, knowledge_point_id=kp.id)
        assert False, "被陪练场景引用的知识点应禁止删除"
    except AppError as exc:
        assert exc.code == "KNOWLEDGE_POINT_IN_USE"
    # 解除场景对知识点的引用后再删除知识点
    await service.update_scenario(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        scenario_id=scenario.id,
        payload=ScenarioUpdateRequest(knowledge_point_ids=[]),
    )
    await service.delete_knowledge_point(db_session, tenant_id=TENANT, user_id=USER, knowledge_point_id=kp.id)
    # 新建一个无引用场景并直接删除
    disposable = await service.create_scenario(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=ScenarioCreateRequest(
            title="可删除场景",
            role="客户",
            customer_role="估价师",
            criteria=[ScenarioCriterionInput(name="表达", keywords=["说明"])],
        ),
    )
    deleted = await service.delete_scenario(db_session, tenant_id=TENANT, user_id=USER, scenario_id=disposable.id)
    assert deleted["deleted"] is True
    # 5）跨租户隔离：其他租户不能读取/更新本租户知识点
    try:
        await service.update_knowledge_point(
            db_session,
            tenant_id="tenant-other",
            user_id=OTHER,
            knowledge_point_id=updated_kp.id,
            payload=KnowledgePointUpdateRequest(title="越权"),
        )
        assert False, "跨租户更新应返回不存在"
    except AppError as exc:
        assert exc.code == "KNOWLEDGE_POINT_NOT_FOUND"
