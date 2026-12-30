"""阶段 47 / Stage C：报告质检归因工作流服务层（运行记录、幂等启动、中断恢复、培训任务联动）。"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any
from uuid import uuid4

from fastapi.encoders import jsonable_encoder
from langgraph.types import Command
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.errors import AppError
from app.modules.knowledge import service as knowledge_service
from app.modules.training import service as training_service
from app.modules.training.schemas import EventCreateRequest
from app.modules.workflows import report_review
from app.modules.workflows.checkpointer import get_checkpointer
from app.modules.workflows.models import WorkflowRun
from app.modules.workflows.schemas import (
    ReportReviewResumeRequest,
    ReportReviewRunList,
    ReportReviewRunView,
    ReportReviewStartRequest,
)

WORKFLOW_TYPE = "report_review_training"


def _now() -> datetime:
    """当前 UTC 时间。"""
    # 返回带时区当前时间
    return datetime.now(timezone.utc)


def _safe_state(state: dict[str, Any]) -> dict[str, Any]:
    """过滤 LangGraph 内部字段并转成可 JSON 序列化结构。"""
    # 移除 __interrupt__ 等内部字段
    cleaned = {k: v for k, v in dict(state or {}).items() if not str(k).startswith("__")}
    # 转 JSON 兼容类型
    return jsonable_encoder(cleaned)


def _extract_interrupt(state: dict[str, Any]) -> dict[str, Any] | None:
    """从 LangGraph 输出提取中断载荷。"""
    # 取 __interrupt__ 列表
    raw = state.get("__interrupt__") or []
    # 无中断返回 None
    if not raw:
        return None
    # 取第一个中断
    first = raw[0] if isinstance(raw, (list, tuple)) else raw
    # LangGraph Interrupt 对象带 value
    value = getattr(first, "value", first)
    # 转 JSON 兼容结构
    encoded = jsonable_encoder(value)
    # 字典直接返回，其余包一层
    return encoded if isinstance(encoded, dict) else {"value": encoded}


def _run_to_view(run: WorkflowRun) -> ReportReviewRunView:
    """把 ORM 运行记录转为响应视图。"""
    # 状态与结果
    state = run.state or {}
    result = run.result or {}
    # 报告标题与 ID
    report_id = str(result.get("report_id") or (run.input or {}).get("report_id") or "")
    report_title = str(result.get("report_title") or (run.input or {}).get("report_title") or "")
    # 返回视图
    return ReportReviewRunView(
        run_id=run.id,
        workflow_type=run.workflow_type,
        status=run.status,
        review_id=str(result.get("review_id") or (run.input or {}).get("review_id") or ""),
        report_id=report_id,
        report_title=report_title,
        decision=str(result.get("decision") or state.get("decision") or ""),
        issues=list(result.get("issues") or state.get("review_issues") or []),
        knowledge_points=list(result.get("knowledge_points") or state.get("knowledge_points") or []),
        policy_evidence=list(result.get("policy_evidence") or state.get("policy_evidence") or []),
        interrupt=run.interrupt,
        result=run.result,
        training_assignment_id=str(result.get("training_assignment_id") or "") or None,
        # 阶段 52：返回培训任务标题，前端不再只显示原始 ID
        training_assignment_title=str(result.get("training_assignment_title") or ""),
        training_event_id=str(result.get("training_event_id") or "") or None,
        error=run.error or "",
        created_at=run.created_at,
        updated_at=run.updated_at,
        completed_at=run.completed_at,
    )


async def _find_run(db: AsyncSession, *, tenant_id: str, user_id: str, run_id: str) -> WorkflowRun:
    """按租户/用户/run_id 查询运行记录，越权按不存在处理。"""
    # 构造查询
    stmt = select(WorkflowRun).where(
        WorkflowRun.id == run_id,
        WorkflowRun.tenant_id == tenant_id,
        WorkflowRun.user_id == user_id,
    )
    # 执行查询
    result = await db.execute(stmt)
    # 取记录
    run = result.scalar_one_or_none()
    # 不存在抛 404
    if run is None:
        raise AppError("WORKFLOW_RUN_NOT_FOUND", "工作流运行记录不存在", 404)
    # 返回
    return run


def _build_knowledge_retriever(db: AsyncSession, *, tenant_id: str, user_id: str):
    """构造绑定当前 DB 会话的知识库检索回调。"""
    # 闭包函数
    async def retriever(query: str, top_k: int) -> list[dict[str, Any]]:
        # 调知识检索服务
        response = await knowledge_service.search_knowledge(
            db, tenant_id=tenant_id, user_id=user_id, query=query, top_k=top_k
        )
        # 转成统一证据结构
        items: list[dict[str, Any]] = []
        for chunk in response.chunks:
            # 取引用元数据
            citation = chunk.citation
            items.append(
                {
                    "chunk_id": citation.chunk_id,
                    "title": citation.title,
                    "doc_no": citation.doc_no,
                    "article_no": citation.article_no,
                    "quote": citation.quote or chunk.content,
                    "source_url": citation.source_url,
                    "score": citation.score,
                }
            )
        # 返回证据
        return items

    # 返回回调
    return retriever


async def _finalize_training(db: AsyncSession, run: WorkflowRun, state: dict[str, Any]) -> None:
    """在流程完成后将归因结果写入培训业务事件与培训任务。"""
    # 取结果
    result = run.result or {}
    # 只有需要生成培训任务且存在草稿时处理
    if result.get("status") != "training_assigned":
        return
    # 任务草稿
    drafts = result.get("training_assignments") or []
    if not drafts:
        return
    # 取第一份草稿
    draft = drafts[0]
    # 知识点编码
    codes = list(draft.get("knowledge_point_codes") or [])
    if not codes:
        return
    # 目标员工
    target = str(draft.get("assignee_user_id") or state.get("author_user_id") or state.get("user_id") or "")
    try:
        # 写入业务事件并生成培训任务
        event_result = await training_service.ingest_event(
            db,
            tenant_id=run.tenant_id,
            creator_id=str(state.get("user_id") or run.user_id),
            payload=EventCreateRequest(
                user_id=target,
                event_type="report_rejected",
                payload={
                    "workflow_run_id": run.id,
                    "report_id": result.get("report_id", ""),
                    "review_id": result.get("review_id", ""),
                    "issue_count": result.get("issue_count", 0),
                    "issue_codes": [str(i.get("code", "")) for i in result.get("issues") or []],
                },
                knowledge_point_codes=codes,
                title=str(draft.get("title") or "报告质检补学"),
                due_days=int(draft.get("due_days") or settings.training_assignment_default_due_days),
                source_ref=run.id,
            ),
            target_user_id=target,
        )
        # 记录培训事件与任务 ID
        result["training_event_id"] = event_result.event_id
        result["training_assignment_id"] = event_result.assignment.id if event_result.assignment else None
        # 阶段 52：同时记录任务标题供列表/详情展示
        result["training_assignment_title"] = event_result.assignment.title if event_result.assignment else ""
    except Exception as exc:  # noqa: BLE001
        # 培训联动失败保留质检结果并记录错误，避免丢失已生成审核结论
        result["training_error"] = str(exc)[:300]
    # 写回结果
    run.result = result


async def _default_llm_reviewer(
    db: AsyncSession, *, tenant_id: str, user_id: str
) -> report_review.ReviewerFn | None:
    """阶段 53：构造真实 LLM 报告质检审核器；租户没有可用模型渠道时返回 None（走确定性规则并标记 deterministic）。"""
    # 延迟导入避免模块加载期循环依赖
    from app.modules.llm_gateway import service as llm_gateway_service

    # 优先使用配置的质检模型，其次内部默认模型
    preferred = settings.workflow_review_model or settings.internal_llm_model
    try:
        # 探测租户是否有可用模型渠道
        await llm_gateway_service.resolve_internal_model(db, tenant_id=tenant_id, preferred=preferred)
    except Exception:  # noqa: BLE001
        # 无可用模型时退回确定性规则复核
        return None

    async def reviewer(review_input: dict[str, Any]) -> str:
        """把报告、规则基线问题与政策证据交给模型，要求返回严格 JSON 数组。"""
        # 知识点候选清单
        kp_catalog = "；".join(f"{code}={title}" for code, title in report_review.KP_TITLES.items())
        # 允许引用的证据块 ID
        allowed_ids = "、".join(review_input.get("allowed_chunk_ids") or []) or "（无可用证据块，chunk_ids 一律返回空数组）"
        # 证据裁剪到关键字段，避免上下文过大
        evidence_slim = [
            {
                "chunk_id": e.get("chunk_id"),
                "title": e.get("title"),
                "doc_no": e.get("doc_no"),
                "article_no": e.get("article_no"),
                "quote": str(e.get("quote") or "")[:500],
            }
            for e in (review_input.get("policy_evidence") or [])
        ]
        # 系统提示词
        system_prompt = (
            "你是房地产估价报告质检审核专家。根据规则基线问题与政策证据，找出报告正文中额外的实质性质量问题"
            "（如政策引用失效/口径错误、缺少必备章节、估值依据不充分、迎合不当估值要求、数据前后矛盾等）。\n"
            "只输出一个 JSON 数组，不要输出 Markdown 代码块或任何解释文字。数组元素结构："
            '{"code":"英文下划线短码","severity":"high|medium|low","title":"问题标题",'
            '"evidence":"原文证据摘录","suggestion":"修改建议","knowledge_point_code":"知识点编码","chunk_ids":["引用的证据块ID"]}。\n'
            f"知识点编码只能从以下清单选择：{kp_catalog}。\n"
            f"chunk_ids 只能引用以下证据块 ID：{allowed_ids}。没有问题时返回 []。"
        )
        # 用户消息：报告与基线
        user_content = (
            f"报告标题：{review_input.get('report_title') or ''}\n"
            f"报告元数据：{jsonable_encoder(review_input.get('report_meta') or {})}\n"
            f"规则基线问题：{jsonable_encoder(review_input.get('rule_issues') or [])}\n"
            f"政策证据：{jsonable_encoder(evidence_slim)}\n"
            f"报告正文（超长截断）：\n{str(review_input.get('report_text') or '')[: settings.workflow_review_text_limit]}"
        )
        # 调云端模型
        return await llm_gateway_service.complete_text(
            db,
            tenant_id=tenant_id,
            user_id=user_id,
            messages=[{"role": "system", "content": system_prompt}, {"role": "user", "content": user_content}],
            model=preferred,
            temperature=0.1,
            max_tokens=settings.workflow_review_max_tokens,
        )

    # 返回审核器
    return reviewer


async def _execute_graph(
    db: AsyncSession,
    run: WorkflowRun,
    graph_input: Any,
    *,
    checkpointer: Any | None = None,
    reviewer: report_review.ReviewerFn | None = None,
    retriever: report_review.RetrieverFn | None = None,
) -> WorkflowRun:
    """执行一次图调用并同步运行记录状态。"""
    # 获取 checkpointer
    saver = checkpointer or await get_checkpointer()
    # 绑定知识库检索器（调用方未显式传入时使用）
    effective_retriever = retriever or _build_knowledge_retriever(db, tenant_id=run.tenant_id, user_id=run.user_id)
    # 阶段 53：未显式注入审核器时尝试绑定真实 LLM 审核器，无可用模型时退回确定性规则
    effective_reviewer = reviewer
    if effective_reviewer is None:
        # 自动构造
        effective_reviewer = await _default_llm_reviewer(db, tenant_id=run.tenant_id, user_id=run.user_id)
    # 编译图
    graph = report_review.build_report_review_graph(
        saver, retriever=effective_retriever, reviewer=effective_reviewer
    )
    # 图配置
    config = {
        "configurable": {"thread_id": run.id},
        "recursion_limit": settings.workflow_recursion_limit,
    }
    try:
        # 调用图
        output = await graph.ainvoke(graph_input, config=config)
    except Exception as exc:  # noqa: BLE001
        # 标记失败
        run.status = "failed"
        run.error = str(exc)[:500]
        run.completed_at = _now()
        # 提交状态
        await db.flush()
        # 抛业务错误
        raise AppError("WORKFLOW_EXECUTION_FAILED", f"工作流执行失败：{run.error}", 500) from exc
    # 保存状态快照
    safe = _safe_state(output)
    run.state = safe
    # 判断是否中断等待人工
    interrupt_payload = _extract_interrupt(output)
    if interrupt_payload is not None:
        # 等待人工复核
        run.status = "waiting_approval"
        run.interrupt = interrupt_payload
        run.error = ""
    else:
        # 已完成
        run.status = "completed"
        run.interrupt = None
        run.error = ""
        run.completed_at = _now()
        run.result = safe.get("final_result")
        # 联动培训模块
        await _finalize_training(db, run, safe)
    # 更新时间
    run.updated_at = _now()
    # flush 让列表/详情可见
    await db.flush()
    # 返回运行记录
    return run


async def start_report_review(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    payload: ReportReviewStartRequest,
    checkpointer: Any | None = None,
    retriever: report_review.RetrieverFn | None = None,
    reviewer: report_review.ReviewerFn | None = None,
) -> ReportReviewRunView:
    """启动报告质检工作流；相同 review_id 幂等返回已有流程。"""
    # 幂等键
    idempotency_key = payload.review_id.strip() or None
    if idempotency_key:
        # 查询已有流程
        stmt = select(WorkflowRun).where(
            WorkflowRun.tenant_id == tenant_id,
            WorkflowRun.user_id == user_id,
            WorkflowRun.idempotency_key == idempotency_key,
        )
        # 执行
        existing = (await db.execute(stmt)).scalar_one_or_none()
        if existing is not None:
            # 幂等直接返回
            return _run_to_view(existing)
    # 生成 run_id（同时作为 thread_id）
    run_id = str(uuid4())
    # 审核 ID
    review_id = payload.review_id.strip() or payload.report_id.strip() or run_id
    # 启动输入
    input_snapshot = {
        "tenant_id": tenant_id,
        "user_id": user_id,
        "author_user_id": payload.author_user_id or user_id,
        "report_id": payload.report_id,
        "review_id": review_id,
        "report_title": payload.report_title,
        "report_meta": payload.report_meta,
        "policy_evidence": payload.policy_evidence,
    }
    # 创建运行记录
    run = WorkflowRun(
        id=run_id,
        tenant_id=tenant_id,
        user_id=user_id,
        workflow_type=WORKFLOW_TYPE,
        status="running",
        idempotency_key=idempotency_key,
        input=jsonable_encoder(input_snapshot),
        state={},
        result=None,
    )
    # 入库
    db.add(run)
    # flush 保证记录存在
    await db.flush()
    # 构造初始状态
    initial_state = {
        **input_snapshot,
        "report_text": payload.report_text,
        "rule_issues": [],
        "policy_evidence": payload.policy_evidence,
        "review_issues": [],
        "degraded_reasons": [],
        "knowledge_points": [],
        "training_assignments": [],
        "audit": [],
    }
    # 执行工作流
    await _execute_graph(
        db,
        run,
        initial_state,
        checkpointer=checkpointer,
        retriever=retriever,
        reviewer=reviewer,
    )
    # 返回视图
    return _run_to_view(run)


async def resume_report_review(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    run_id: str,
    payload: ReportReviewResumeRequest,
    checkpointer: Any | None = None,
    retriever: report_review.RetrieverFn | None = None,
    reviewer: report_review.ReviewerFn | None = None,
) -> ReportReviewRunView:
    """人工复核恢复工作流：approve 生成培训任务，reject 驳回归档。"""
    # 查询流程（租户/用户隔离）
    run = await _find_run(db, tenant_id=tenant_id, user_id=user_id, run_id=run_id)
    # 只有等待审批状态才允许恢复
    if run.status != "waiting_approval":
        raise AppError("WORKFLOW_NOT_WAITING", f"当前流程状态为 {run.status}，不可人工复核恢复", 409)
    # 构造恢复载荷
    resume_value: dict[str, Any] = {
        "decision": payload.decision,
        "note": payload.note,
        "assignee_user_id": payload.assignee_user_id,
        "due_days": payload.due_days,
    }
    # 执行恢复
    await _execute_graph(
        db,
        run,
        Command(resume=resume_value),
        checkpointer=checkpointer,
        retriever=retriever,
        reviewer=reviewer,
    )
    # 返回视图
    return _run_to_view(run)


async def get_report_review(
    db: AsyncSession, *, tenant_id: str, user_id: str, run_id: str
) -> ReportReviewRunView:
    """查询报告质检流程详情。"""
    # 查询记录
    run = await _find_run(db, tenant_id=tenant_id, user_id=user_id, run_id=run_id)
    # 返回视图
    return _run_to_view(run)


async def list_report_reviews(
    db: AsyncSession, *, tenant_id: str, user_id: str, limit: int | None = None
) -> ReportReviewRunList:
    """列出当前用户最近的报告质检流程。"""
    # 计算条数上限
    safe_limit = max(1, min(int(limit or settings.workflow_list_limit), settings.workflow_list_limit))
    # 查询
    stmt = (
        select(WorkflowRun)
        .where(
            WorkflowRun.tenant_id == tenant_id,
            WorkflowRun.user_id == user_id,
            WorkflowRun.workflow_type == WORKFLOW_TYPE,
        )
        .order_by(desc(WorkflowRun.created_at))
        .limit(safe_limit)
    )
    # 执行
    rows = (await db.execute(stmt)).scalars().all()
    # 转视图
    return ReportReviewRunList(items=[_run_to_view(row) for row in rows])