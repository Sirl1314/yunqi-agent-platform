"""阶段 46 / Stage B：员工培训仓储层，所有租户级查询强制带 tenant_id。"""

from __future__ import annotations

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.training import models as m


async def list_positions(db: AsyncSession, *, tenant_id: str) -> list[m.TrainingPosition]:
    # 按租户读取岗位并按固定顺序返回
    rows = await db.execute(
        select(m.TrainingPosition).where(m.TrainingPosition.tenant_id == tenant_id).order_by(m.TrainingPosition.code)
    )
    return list(rows.scalars().all())


async def get_position_by_code(db: AsyncSession, *, tenant_id: str, code: str) -> m.TrainingPosition | None:
    # 按租户 + 编码查岗位
    rows = await db.execute(
        select(m.TrainingPosition).where(m.TrainingPosition.tenant_id == tenant_id, m.TrainingPosition.code == code)
    )
    return rows.scalar_one_or_none()


async def get_position(db: AsyncSession, *, tenant_id: str, position_id: str) -> m.TrainingPosition | None:
    # 按租户 + 主键查岗位，防止跨租户读取
    rows = await db.execute(
        select(m.TrainingPosition).where(m.TrainingPosition.tenant_id == tenant_id, m.TrainingPosition.id == position_id)
    )
    return rows.scalar_one_or_none()


async def list_knowledge_points(db: AsyncSession, *, tenant_id: str) -> list[m.TrainingKnowledgePoint]:
    # 列出本租户全部知识点
    rows = await db.execute(
        select(m.TrainingKnowledgePoint)
        .where(m.TrainingKnowledgePoint.tenant_id == tenant_id)
        .order_by(m.TrainingKnowledgePoint.code)
    )
    return list(rows.scalars().all())


async def get_knowledge_point_by_code(db: AsyncSession, *, tenant_id: str, code: str) -> m.TrainingKnowledgePoint | None:
    # 按编码取知识点
    rows = await db.execute(
        select(m.TrainingKnowledgePoint).where(
            m.TrainingKnowledgePoint.tenant_id == tenant_id, m.TrainingKnowledgePoint.code == code
        )
    )
    return rows.scalar_one_or_none()


async def list_knowledge_points_by_ids(
    db: AsyncSession, *, tenant_id: str, ids: list[str]
) -> list[m.TrainingKnowledgePoint]:
    # 空列表直接返回，避免 IN 条件异常
    if not ids:
        return []
    # 只允许取本租户知识点
    rows = await db.execute(
        select(m.TrainingKnowledgePoint).where(
            m.TrainingKnowledgePoint.tenant_id == tenant_id, m.TrainingKnowledgePoint.id.in_(ids)
        )
    )
    return list(rows.scalars().all())


async def list_position_points(db: AsyncSession, *, tenant_id: str, position_id: str) -> list[m.TrainingPositionPoint]:
    # 读取岗位能力要求
    rows = await db.execute(
        select(m.TrainingPositionPoint).where(
            m.TrainingPositionPoint.tenant_id == tenant_id, m.TrainingPositionPoint.position_id == position_id
        )
    )
    return list(rows.scalars().all())


async def list_courses(
    db: AsyncSession, *, tenant_id: str, include_draft: bool = False
) -> list[m.TrainingCourse]:
    # 查询课程，学员只看已发布
    stmt = select(m.TrainingCourse).where(m.TrainingCourse.tenant_id == tenant_id)
    if not include_draft:
        # 过滤掉草稿课程
        stmt = stmt.where(m.TrainingCourse.status == "published")
    rows = await db.execute(stmt.order_by(m.TrainingCourse.order_no, m.TrainingCourse.created_at))
    return list(rows.scalars().all())


async def get_course(
    db: AsyncSession, *, tenant_id: str, course_id: str, include_draft: bool = True
) -> m.TrainingCourse | None:
    # 按租户 + 主键查课程
    stmt = select(m.TrainingCourse).where(
        m.TrainingCourse.tenant_id == tenant_id, m.TrainingCourse.id == course_id
    )
    if not include_draft:
        # 学员只允许读取已发布课程
        stmt = stmt.where(m.TrainingCourse.status == "published")
    rows = await db.execute(stmt)
    return rows.scalar_one_or_none()


async def get_course_by_code(db: AsyncSession, *, tenant_id: str, code: str) -> m.TrainingCourse | None:
    # 种子幂等按编码查课程
    rows = await db.execute(
        select(m.TrainingCourse).where(m.TrainingCourse.tenant_id == tenant_id, m.TrainingCourse.code == code)
    )
    return rows.scalar_one_or_none()


async def list_lessons(db: AsyncSession, *, tenant_id: str, course_id: str) -> list[m.TrainingLesson]:
    # 读取某课程课时并保持顺序
    rows = await db.execute(
        select(m.TrainingLesson)
        .where(m.TrainingLesson.tenant_id == tenant_id, m.TrainingLesson.course_id == course_id)
        .order_by(m.TrainingLesson.order_no, m.TrainingLesson.created_at)
    )
    return list(rows.scalars().all())


async def list_lessons_for_tenant(db: AsyncSession, *, tenant_id: str) -> list[m.TrainingLesson]:
    # 读取租户全部课时，供学习路径与任务匹配
    rows = await db.execute(select(m.TrainingLesson).where(m.TrainingLesson.tenant_id == tenant_id))
    return list(rows.scalars().all())


async def get_lesson(db: AsyncSession, *, tenant_id: str, lesson_id: str) -> m.TrainingLesson | None:
    # 按租户 + 主键取课时
    rows = await db.execute(
        select(m.TrainingLesson).where(m.TrainingLesson.tenant_id == tenant_id, m.TrainingLesson.id == lesson_id)
    )
    return rows.scalar_one_or_none()


async def list_completed_lesson_ids(
    db: AsyncSession, *, tenant_id: str, user_id: str, course_id: str | None = None
) -> set[str]:
    # 读取员工已完成的课时 ID 集合
    stmt = select(m.TrainingLessonProgress.lesson_id).where(
        m.TrainingLessonProgress.tenant_id == tenant_id, m.TrainingLessonProgress.user_id == user_id
    )
    if course_id:
        # 可按课程过滤
        stmt = stmt.where(m.TrainingLessonProgress.course_id == course_id)
    rows = await db.execute(stmt)
    return set(rows.scalars().all())


async def get_lesson_progress(
    db: AsyncSession, *, tenant_id: str, user_id: str, lesson_id: str
) -> m.TrainingLessonProgress | None:
    # 幂等查询某课时完成记录
    rows = await db.execute(
        select(m.TrainingLessonProgress).where(
            m.TrainingLessonProgress.tenant_id == tenant_id,
            m.TrainingLessonProgress.user_id == user_id,
            m.TrainingLessonProgress.lesson_id == lesson_id,
        )
    )
    return rows.scalar_one_or_none()


async def list_questions(
    db: AsyncSession, *, tenant_id: str, status: str | None = None, knowledge_point_id: str | None = None
) -> list[m.TrainingQuestion]:
    # 查询题库，支持状态与知识点过滤
    stmt = select(m.TrainingQuestion).where(m.TrainingQuestion.tenant_id == tenant_id)
    if status:
        # 按状态过滤
        stmt = stmt.where(m.TrainingQuestion.status == status)
    rows = await db.execute(stmt.order_by(m.TrainingQuestion.created_at))
    items = list(rows.scalars().all())
    if knowledge_point_id:
        # JSON 数组包含判断在 Python 侧完成，兼容 SQLite 与 PostgreSQL
        items = [q for q in items if knowledge_point_id in (q.knowledge_point_ids or [])]
    return items


async def get_question(db: AsyncSession, *, tenant_id: str, question_id: str) -> m.TrainingQuestion | None:
    # 按租户 + 主键取题目
    rows = await db.execute(
        select(m.TrainingQuestion).where(
            m.TrainingQuestion.tenant_id == tenant_id, m.TrainingQuestion.id == question_id
        )
    )
    return rows.scalar_one_or_none()


async def list_questions_by_ids(db: AsyncSession, *, tenant_id: str, ids: list[str]) -> list[m.TrainingQuestion]:
    # 空列表直接返回
    if not ids:
        return []
    # 只取本租户题目
    rows = await db.execute(
        select(m.TrainingQuestion).where(m.TrainingQuestion.tenant_id == tenant_id, m.TrainingQuestion.id.in_(ids))
    )
    return list(rows.scalars().all())


async def list_exams(db: AsyncSession, *, tenant_id: str, include_draft: bool = False) -> list[m.TrainingExam]:
    # 查询试卷列表
    stmt = select(m.TrainingExam).where(m.TrainingExam.tenant_id == tenant_id)
    if not include_draft:
        # 学员只看已发布试卷
        stmt = stmt.where(m.TrainingExam.status == "published")
    rows = await db.execute(stmt.order_by(m.TrainingExam.created_at.desc()))
    return list(rows.scalars().all())


async def get_exam(db: AsyncSession, *, tenant_id: str, exam_id: str) -> m.TrainingExam | None:
    # 按租户 + 主键取试卷
    rows = await db.execute(
        select(m.TrainingExam).where(m.TrainingExam.tenant_id == tenant_id, m.TrainingExam.id == exam_id)
    )
    return rows.scalar_one_or_none()


async def list_exam_questions(db: AsyncSession, *, tenant_id: str, exam_id: str) -> list[m.TrainingExamQuestion]:
    # 取试卷题目关联并按顺序排序
    rows = await db.execute(
        select(m.TrainingExamQuestion)
        .where(m.TrainingExamQuestion.tenant_id == tenant_id, m.TrainingExamQuestion.exam_id == exam_id)
        .order_by(m.TrainingExamQuestion.order_no)
    )
    return list(rows.scalars().all())


async def list_attempts_for_user(db: AsyncSession, *, tenant_id: str, user_id: str) -> list[m.TrainingAttempt]:
    # 读取本人考试记录（最新在前）
    rows = await db.execute(
        select(m.TrainingAttempt)
        .where(m.TrainingAttempt.tenant_id == tenant_id, m.TrainingAttempt.user_id == user_id)
        .order_by(m.TrainingAttempt.started_at.desc())
    )
    return list(rows.scalars().all())


async def list_attempts_for_tenant(db: AsyncSession, *, tenant_id: str) -> list[m.TrainingAttempt]:
    # 读取租户全部考试记录供管理概览
    rows = await db.execute(select(m.TrainingAttempt).where(m.TrainingAttempt.tenant_id == tenant_id))
    return list(rows.scalars().all())


async def list_wrong_answers_for_user(db: AsyncSession, *, tenant_id: str, user_id: str) -> list[m.TrainingAnswer]:
    # 读取本人错题作答明细
    rows = await db.execute(
        select(m.TrainingAnswer)
        .where(
            m.TrainingAnswer.tenant_id == tenant_id,
            m.TrainingAnswer.user_id == user_id,
            m.TrainingAnswer.correct.is_(False),
        )
        .order_by(m.TrainingAnswer.created_at.desc())
    )
    return list(rows.scalars().all())


async def list_practice_records_for_user(
    db: AsyncSession, *, tenant_id: str, user_id: str
) -> list[m.TrainingPracticeRecord]:
    # 读取本人单题练习记录
    rows = await db.execute(
        select(m.TrainingPracticeRecord)
        .where(m.TrainingPracticeRecord.tenant_id == tenant_id, m.TrainingPracticeRecord.user_id == user_id)
        .order_by(m.TrainingPracticeRecord.created_at.desc())
    )
    return list(rows.scalars().all())


async def list_assignments(
    db: AsyncSession, *, tenant_id: str, user_id: str | None = None
) -> list[m.TrainingAssignment]:
    # 查询培训任务，管理员可不限用户
    stmt = select(m.TrainingAssignment).where(m.TrainingAssignment.tenant_id == tenant_id)
    if user_id:
        # 员工只读本人任务
        stmt = stmt.where(m.TrainingAssignment.user_id == user_id)
    rows = await db.execute(stmt.order_by(m.TrainingAssignment.created_at.desc()))
    return list(rows.scalars().all())


async def get_assignment(db: AsyncSession, *, tenant_id: str, assignment_id: str) -> m.TrainingAssignment | None:
    # 按租户 + 主键取任务
    rows = await db.execute(
        select(m.TrainingAssignment).where(
            m.TrainingAssignment.tenant_id == tenant_id, m.TrainingAssignment.id == assignment_id
        )
    )
    return rows.scalar_one_or_none()


async def list_scenarios(db: AsyncSession, *, tenant_id: str, include_draft: bool = False) -> list[m.TrainingScenario]:
    # 查询陪练场景
    stmt = select(m.TrainingScenario).where(m.TrainingScenario.tenant_id == tenant_id)
    if not include_draft:
        # 员工只看已发布场景
        stmt = stmt.where(m.TrainingScenario.status == "published")
    rows = await db.execute(stmt.order_by(m.TrainingScenario.created_at))
    return list(rows.scalars().all())


async def get_scenario(db: AsyncSession, *, tenant_id: str, scenario_id: str) -> m.TrainingScenario | None:
    # 按租户 + 主键取场景
    rows = await db.execute(
        select(m.TrainingScenario).where(
            m.TrainingScenario.tenant_id == tenant_id, m.TrainingScenario.id == scenario_id
        )
    )
    return rows.scalar_one_or_none()


async def get_scenario_by_code(db: AsyncSession, *, tenant_id: str, code: str) -> m.TrainingScenario | None:
    # 种子幂等按编码查场景
    rows = await db.execute(
        select(m.TrainingScenario).where(m.TrainingScenario.tenant_id == tenant_id, m.TrainingScenario.code == code)
    )
    return rows.scalar_one_or_none()


async def list_roleplay_sessions(db: AsyncSession, *, tenant_id: str, user_id: str) -> list[m.TrainingRoleplaySession]:
    # 读取本人陪练记录
    rows = await db.execute(
        select(m.TrainingRoleplaySession)
        .where(
            m.TrainingRoleplaySession.tenant_id == tenant_id, m.TrainingRoleplaySession.user_id == user_id
        )
        .order_by(m.TrainingRoleplaySession.created_at.desc())
    )
    return list(rows.scalars().all())


async def count_roleplay_sessions_for_tenant(db: AsyncSession, *, tenant_id: str) -> int:
    # 统计租户陪练场次
    rows = await db.execute(
        select(func.count()).select_from(m.TrainingRoleplaySession).where(m.TrainingRoleplaySession.tenant_id == tenant_id)
    )
    return int(rows.scalar_one())


async def list_certificates(db: AsyncSession, *, tenant_id: str, user_id: str) -> list[m.TrainingCertificate]:
    # 读取本人员证书
    rows = await db.execute(
        select(m.TrainingCertificate)
        .where(m.TrainingCertificate.tenant_id == tenant_id, m.TrainingCertificate.user_id == user_id)
        .order_by(m.TrainingCertificate.issued_at.desc())
    )
    return list(rows.scalars().all())


async def get_certificate_by_source(
    db: AsyncSession, *, tenant_id: str, user_id: str, source: str
) -> m.TrainingCertificate | None:
    # 证书幂等查询
    rows = await db.execute(
        select(m.TrainingCertificate).where(
            m.TrainingCertificate.tenant_id == tenant_id,
            m.TrainingCertificate.user_id == user_id,
            m.TrainingCertificate.source == source,
        )
    )
    return rows.scalar_one_or_none()


async def list_hours(db: AsyncSession, *, tenant_id: str, user_id: str) -> list[m.TrainingHour]:
    # 读取本人员学时记录
    rows = await db.execute(
        select(m.TrainingHour)
        .where(m.TrainingHour.tenant_id == tenant_id, m.TrainingHour.user_id == user_id)
        .order_by(m.TrainingHour.occurred_at.desc())
    )
    return list(rows.scalars().all())

# ===== 阶段 58：考试状态机、人工复核与员工岗位仓储函数 =====

async def get_attempt(db: AsyncSession, *, tenant_id: str, attempt_id: str) -> m.TrainingAttempt | None:
    # 按租户 + 主键读取答卷
    rows = await db.execute(
        select(m.TrainingAttempt).where(m.TrainingAttempt.tenant_id == tenant_id, m.TrainingAttempt.id == attempt_id)
    )
    return rows.scalar_one_or_none()


async def get_in_progress_attempt(
    db: AsyncSession, *, tenant_id: str, user_id: str, exam_id: str
) -> m.TrainingAttempt | None:
    # 查本人该试卷最近一条进行中答卷
    rows = await db.execute(
        select(m.TrainingAttempt)
        .where(
            m.TrainingAttempt.tenant_id == tenant_id,
            m.TrainingAttempt.user_id == user_id,
            m.TrainingAttempt.exam_id == exam_id,
            m.TrainingAttempt.status == "in_progress",
        )
        .order_by(m.TrainingAttempt.started_at.desc())
    )
    return rows.scalars().first()


async def list_attempts_by_exam(
    db: AsyncSession, *, tenant_id: str, exam_id: str, user_id: str | None = None
) -> list[m.TrainingAttempt]:
    # 按试卷读取答卷，可按员工过滤
    stmt = select(m.TrainingAttempt).where(
        m.TrainingAttempt.tenant_id == tenant_id, m.TrainingAttempt.exam_id == exam_id
    )
    if user_id:
        stmt = stmt.where(m.TrainingAttempt.user_id == user_id)
    rows = await db.execute(stmt.order_by(m.TrainingAttempt.started_at.desc()))
    return list(rows.scalars().all())


async def list_answers_by_attempt(
    db: AsyncSession, *, tenant_id: str, attempt_id: str
) -> list[m.TrainingAnswer]:
    # 读取某次答卷全部作答明细
    rows = await db.execute(
        select(m.TrainingAnswer)
        .where(m.TrainingAnswer.tenant_id == tenant_id, m.TrainingAnswer.attempt_id == attempt_id)
        .order_by(m.TrainingAnswer.created_at)
    )
    return list(rows.scalars().all())


async def get_answer(db: AsyncSession, *, tenant_id: str, answer_id: str) -> m.TrainingAnswer | None:
    # 按租户 + 主键读取作答明细
    rows = await db.execute(
        select(m.TrainingAnswer).where(m.TrainingAnswer.tenant_id == tenant_id, m.TrainingAnswer.id == answer_id)
    )
    return rows.scalar_one_or_none()


async def list_pending_review_answers(
    db: AsyncSession, *, tenant_id: str, exam_id: str | None = None
) -> list[m.TrainingAnswer]:
    # 读取待人工复核作答，可按试卷过滤
    stmt = select(m.TrainingAnswer).where(
        m.TrainingAnswer.tenant_id == tenant_id,
        m.TrainingAnswer.needs_manual_review.is_(True),
    )
    if exam_id:
        stmt = stmt.join(m.TrainingAttempt, m.TrainingAttempt.id == m.TrainingAnswer.attempt_id).where(
            m.TrainingAttempt.exam_id == exam_id
        )
    rows = await db.execute(stmt.order_by(m.TrainingAnswer.created_at.desc()))
    return list(rows.scalars().all())


async def list_user_positions(
    db: AsyncSession, *, tenant_id: str, user_id: str | None = None
) -> list[m.TrainingUserPosition]:
    # 读取员工岗位映射，按员工过滤
    stmt = select(m.TrainingUserPosition).where(m.TrainingUserPosition.tenant_id == tenant_id)
    if user_id:
        stmt = stmt.where(m.TrainingUserPosition.user_id == user_id)
    rows = await db.execute(stmt)
    return list(rows.scalars().all())


async def list_tenant_users(db: AsyncSession, *, tenant_id: str) -> list[dict[str, str]]:
    # 读取本租户有效员工简要信息（管理端任务指派/范围选择使用）
    from app.modules.users.models import User

    rows = await db.execute(select(User).where(User.tenant_id == tenant_id, User.status == "active").order_by(User.name))
    return [
        {"id": u.id, "name": u.name or "", "email": u.email or "", "phone": u.phone or ""}
        for u in rows.scalars().all()
    ]


async def list_grading_attempts(
    db: AsyncSession, *, tenant_id: str, limit: int = 20
) -> list[m.TrainingAttempt]:
    """阶段 60：按提交时间扫描待后台阅卷的答卷。"""
    # 查询本租户处于 grading 状态且按提交时间最早的答卷
    rows = await db.execute(
        select(m.TrainingAttempt)
        .where(m.TrainingAttempt.tenant_id == tenant_id, m.TrainingAttempt.status == "grading")
        .order_by(m.TrainingAttempt.submitted_at.asc(), m.TrainingAttempt.started_at.asc())
        .limit(limit)
    )
    # 返回待阅卷答卷列表
    return list(rows.scalars().all())


async def claim_grading_attempt(
    db: AsyncSession, *, tenant_id: str, attempt_id: str | None = None, limit: int = 20
) -> m.TrainingAttempt | None:
    """阶段 60：以行级锁领取一份待阅卷答卷（Postgres 使用 SKIP LOCKED 防重复）。"""
    # 构造仅锁定 grading 状态答卷的查询
    stmt = (
        select(m.TrainingAttempt)
        .where(m.TrainingAttempt.tenant_id == tenant_id, m.TrainingAttempt.status == "grading")
        .order_by(m.TrainingAttempt.submitted_at.asc(), m.TrainingAttempt.started_at.asc())
        .limit(limit)
    )
    # 指定答卷时增加主键条件
    if attempt_id:
        # 只领取指定答卷
        stmt = stmt.where(m.TrainingAttempt.id == attempt_id)
    # 数据库级跳过已被其他 worker 锁定的行
    rows = await db.execute(stmt.with_for_update(skip_locked=True))
    # 返回首个可领取答卷
    return rows.scalars().first()


async def get_knowledge_point(db: AsyncSession, *, tenant_id: str, knowledge_point_id: str) -> m.TrainingKnowledgePoint | None:
    """阶段 61：按租户 + 主键读取知识点，防止跨租户访问。"""
    # 查询本租户指定知识点
    rows = await db.execute(
        select(m.TrainingKnowledgePoint).where(
            m.TrainingKnowledgePoint.tenant_id == tenant_id,
            m.TrainingKnowledgePoint.id == knowledge_point_id,
        )
    )
    # 返回单条或空
    return rows.scalar_one_or_none()


async def list_position_points_for_tenant(db: AsyncSession, *, tenant_id: str) -> list[m.TrainingPositionPoint]:
    """阶段 61：读取租户全部岗位能力要求，用于知识点删除前引用检查。"""
    # 查询本租户全部岗位能力点
    rows = await db.execute(
        select(m.TrainingPositionPoint).where(m.TrainingPositionPoint.tenant_id == tenant_id)
    )
    # 返回列表
    return list(rows.scalars().all())


async def delete_position_points(db: AsyncSession, *, tenant_id: str, position_id: str) -> None:
    """阶段 61：删除某个岗位的全部能力要求（更新岗位知识点时整组替换）。"""
    # 取出该岗位现有能力点逐条删除，兼容 SQLite 与 PostgreSQL
    rows = await db.execute(
        select(m.TrainingPositionPoint).where(
            m.TrainingPositionPoint.tenant_id == tenant_id,
            m.TrainingPositionPoint.position_id == position_id,
        )
    )
    # 逐条移除
    for row in rows.scalars().all():
        # 标记删除
        await db.delete(row)
    # 立即 flush 保证后续同键插入不冲突
    await db.flush()


async def list_user_positions_for_tenant(db: AsyncSession, *, tenant_id: str) -> list[m.TrainingUserPosition]:
    """阶段 61：读取租户全部员工岗位归属，用于岗位删除前引用检查。"""
    # 查询本租户员工岗位绑定
    rows = await db.execute(
        select(m.TrainingUserPosition).where(m.TrainingUserPosition.tenant_id == tenant_id)
    )
    # 返回列表
    return list(rows.scalars().all())


async def list_accessible_document_ids(
    db: AsyncSession, *, tenant_id: str, ids: list[str]
) -> list[str]:
    """阶段 61：过滤出当前租户可引用的知识库文档 ID（本租户文档或平台公共库文档）。"""
    # 空列表直接返回
    if not ids:
        return []
    # 延迟导入知识库文档模型，避免模块加载顺序耦合
    from app.modules.knowledge.models import KbDocument

    # 只承认存在且属于本租户或平台公共库的文档
    rows = await db.execute(
        select(KbDocument.id).where(
            KbDocument.id.in_(list(dict.fromkeys(ids))),
            (KbDocument.tenant_id == tenant_id) | ((KbDocument.scope == "platform") & (KbDocument.tenant_id.is_(None))),
        )
    )
    # 返回有效 ID 列表
    return [str(item) for item in rows.scalars().all()]


async def count_roleplay_sessions_for_scenario(db: AsyncSession, *, tenant_id: str, scenario_id: str) -> int:
    """阶段 61：统计某陪练场景的历史陪练记录数，用于删除前保护。"""
    # 统计本租户该场景记录数
    rows = await db.execute(
        select(func.count())
        .select_from(m.TrainingRoleplaySession)
        .where(
            m.TrainingRoleplaySession.tenant_id == tenant_id,
            m.TrainingRoleplaySession.scenario_id == scenario_id,
        )
    )
    # 返回整数
    return int(rows.scalar_one())
