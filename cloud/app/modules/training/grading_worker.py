"""阶段 60：培训考试异步阅卷 worker（可恢复扫描 + 行锁领取 + 失败重试转人工）。"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db.session import async_session_factory
from app.modules.training import models as m
from app.modules.training import repository as repo
from app.modules.training import service

# 模块日志器
logger = logging.getLogger(__name__)

# 进程内活跃任务集合，防止任务对象被垃圾回收
_background_tasks: set[asyncio.Task[Any]] = set()


async def _grade_claimed(db: AsyncSession, *, tenant_id: str, attempt: m.TrainingAttempt) -> bool:
    """对已领取并锁定在事务中的阅卷中答卷执行评分，返回是否处理成功。"""
    # 读取所属试卷
    exam = await repo.get_exam(db, tenant_id=tenant_id, exam_id=attempt.exam_id)
    if exam is None:
        # 试卷不存在时记录错误并退回，不消耗重试
        attempt.grading_error = "试卷不存在，无法阅卷"
        await db.commit()
        return False
    # 从快照答案还原提交项
    answers = [
        service.AnswerSubmitItem(question_id=str(qid), answer=value)
        for qid, value in (attempt.draft_answers or {}).items()
    ]
    # 已达最大重试次数时跳过模型，直接走人工兜底
    manual_fallback = int(attempt.grading_attempts or 0) >= settings.training_grading_max_retries
    try:
        # 执行完整阅卷与闭环落库
        await service._finalize_attempt(
            db,
            tenant_id=tenant_id,
            user_id=attempt.user_id,
            exam=exam,
            attempt=attempt,
            answers=answers,
            auto_submitted=bool(attempt.auto_submitted),
            focus_violations=int(attempt.focus_violations or 0),
            focus_events=list(attempt.focus_events or []),
            manual_fallback=manual_fallback,
        )
        # 提交整份答卷阅卷事务
        await db.commit()
        # 记录成功日志
        logger.info("training grading finished attempt=%s status=%s", attempt.id, attempt.status)
        return True
    except Exception as exc:  # noqa: BLE001
        # 回滚本次阅卷事务，保持 grading 状态供后续重试
        await db.rollback()
        # 记录异常日志
        logger.exception("training grading failed attempt=%s", attempt.id)
        # 单独事务累计重试次数与错误摘要
        async with async_session_factory() as err_db:
            # 重新读取答卷行
            failed = await repo.get_attempt(err_db, tenant_id=tenant_id, attempt_id=attempt.id)
            if failed is not None and failed.status == "grading":
                # 重试次数加一
                failed.grading_attempts = int(failed.grading_attempts or 0) + 1
                # 保存截断后的错误摘要
                failed.grading_error = str(exc)[:500]
                # 提交错误记录
                await err_db.commit()
        return False


async def grade_attempt_with_session(db: AsyncSession, *, tenant_id: str, attempt_id: str) -> bool:
    """阶段 60：在给定数据库会话中立即处理一份阅卷中答卷（供单元测试与同步重试调用）。"""
    # 读取答卷
    attempt = await repo.get_attempt(db, tenant_id=tenant_id, attempt_id=attempt_id)
    if attempt is None or attempt.status != "grading":
        return False
    # 处理并返回结果
    return await _grade_claimed(db, tenant_id=tenant_id, attempt=attempt)


async def process_pending_grading(*, limit: int | None = None) -> int:
    """阶段 60：扫描并处理所有租户的待阅卷答卷，返回实际处理数量。"""
    # 单轮处理上限
    max_items = limit or settings.training_grading_scan_limit
    # 已处理数量
    processed = 0
    # 读取存在待阅卷答卷的租户列表
    async with async_session_factory() as scan_db:
        rows = await scan_db.execute(
            select(m.TrainingAttempt.tenant_id).where(m.TrainingAttempt.status == "grading").distinct()
        )
        tenant_ids = list(rows.scalars().all())
    # 逐租户逐份领取并阅卷
    for tenant_id in tenant_ids:
        while processed < max_items:
            # 每个答卷使用独立事务与行锁
            async with async_session_factory() as db:
                attempt = await repo.claim_grading_attempt(db, tenant_id=tenant_id)
                if attempt is None:
                    break
                # 执行阅卷（内部失败会回滚并记录重试）
                await _grade_claimed(db, tenant_id=tenant_id, attempt=attempt)
                processed += 1
    return processed


async def schedule_attempt_grading(tenant_id: str, attempt_id: str) -> None:
    """阶段 60：提交后立即唤醒一次后台阅卷，不阻塞 HTTP 响应。"""
    # 尝试异步处理
    try:
        async with async_session_factory() as db:
            # 领取指定答卷，避免与定时扫描重复
            attempt = await repo.claim_grading_attempt(db, tenant_id=tenant_id, attempt_id=attempt_id)
            if attempt is not None:
                await _grade_claimed(db, tenant_id=tenant_id, attempt=attempt)
    except Exception:  # noqa: BLE001
        # 立即任务失败不影响主流程，定时扫描会兜底恢复
        logger.exception("training grading immediate wake failed attempt=%s", attempt_id)


def wake_grading_task(tenant_id: str, attempt_id: str) -> None:
    """阶段 60：在当前事件循环创建后台阅卷任务并保留引用。"""
    # 获取运行中事件循环
    loop = asyncio.get_running_loop()
    # 创建后台任务
    task = loop.create_task(schedule_attempt_grading(tenant_id, attempt_id))
    # 保留引用防止被回收
    _background_tasks.add(task)
    # 完成后移除引用
    task.add_done_callback(_background_tasks.discard)


async def run_grading_worker(stop_event: asyncio.Event) -> None:
    """阶段 60：应用生命周期内运行的可恢复阅卷扫描循环。"""
    # 记录 worker 启动
    logger.info("training grading worker started")
    # 循环直到应用关闭
    while not stop_event.is_set():
        try:
            # 扫描处理失败/重启遗留的 grading 答卷
            await process_pending_grading()
        except Exception:  # noqa: BLE001
            # 扫描失败只记日志，保持循环继续
            logger.exception("training grading scan failed")
        try:
            # 等待下一轮扫描或收到停止信号
            await asyncio.wait_for(stop_event.wait(), timeout=settings.training_grading_poll_seconds)
        except asyncio.TimeoutError:
            # 正常轮询超时后继续
            continue
    # 记录 worker 退出
    logger.info("training grading worker stopped")
