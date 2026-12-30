"""阶段 47 / Stage C：报告质检归因 LangGraph 工作流测试。"""

from __future__ import annotations

from typing import Any

import pytest
from langgraph.checkpoint.memory import InMemorySaver
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.modules.training import models as training_models
from app.modules.training.seed import seed_training_content
from app.modules.workflows import service
from app.modules.workflows.schemas import ReportReviewResumeRequest, ReportReviewStartRequest

TENANT = "tenant-workflow-a"
USER = "user-workflow-a"
OTHER = "user-workflow-b"
AUTHOR = "user-workflow-author"

COMPLETE_REPORT = (
    "致估价委托人函\n估价师声明\n估价假设和限制条件\n估价结果\n估价技术报告\n附件\n"
    "报告编号：BG-2026-001\n价值时点：2026年12月1日\n注册房地产估价师：张三 签字\n"
    "根据《房地产估价规范》第3.2.1条，本次采用市场法，提供三个可比案例并注明数据来源。"
)


async def _seed_training(db: AsyncSession) -> None:
    """初始化工作流所在租户的培训知识点。"""
    # 幂等写入培训内容
    await seed_training_content(db, tenant_id=TENANT, operator_id=USER)


def _complete_payload(**overrides: Any) -> ReportReviewStartRequest:
    """构造完整合规报告启动请求。"""
    # 默认请求
    data: dict[str, Any] = {
        "report_id": "R-001",
        "report_title": "某住宅估价报告",
        "report_text": COMPLETE_REPORT,
        "report_meta": {
            "report_no": "BG-2026-001",
            "value_date": "2026-12-01",
            "appraisers": ["张三", "李四"],
        },
        "review_id": "review-1",
    }
    # 覆盖字段
    data.update(overrides)
    # 返回请求对象
    return ReportReviewStartRequest(**data)


async def test_pass_report_completes_without_training(db_session: AsyncSession) -> None:
    """完整合规报告直接通过，不生成培训任务。"""
    # 种子
    await _seed_training(db_session)
    # 启动
    view = await service.start_report_review(
        db_session, tenant_id=TENANT, user_id=USER, payload=_complete_payload(), checkpointer=InMemorySaver()
    )
    # 断言
    assert view.status == "completed"
    assert view.decision == "pass"
    assert view.issues == []
    assert view.result is not None
    assert view.result["status"] == "passed"
    assert view.training_assignment_id is None


async def test_revise_report_attributes_knowledge_points_and_creates_assignment(db_session: AsyncSession) -> None:
    """一般问题自动归因知识点并创建培训任务，且 review_id 幂等。"""
    # 种子
    await _seed_training(db_session)
    # 构造缺少编号与落款的一般问题报告
    payload = ReportReviewStartRequest(
        report_id="R-002",
        report_title="某商铺估价报告",
        report_text="\n".join(
            [
                "致估价委托人函",
                "估价师声明",
                "估价假设和限制条件",
                "估价结果",
                "估价技术报告",
                "附件",
                "本报告采用市场法，选取三个可比案例并注明数据来源，过程可追溯。",
            ]
        ),
        report_meta={"value_date": "2026-12-01"},
        author_user_id=AUTHOR,
        review_id="review-2",
    )
    # 启动（使用独立内存 saver）
    saver = InMemorySaver()
    view = await service.start_report_review(
        db_session, tenant_id=TENANT, user_id=USER, payload=payload, checkpointer=saver
    )
    # 一般问题走 revise，不中断
    assert view.status == "completed"
    assert view.decision == "revise"
    assert view.result is not None
    assert view.result["status"] == "training_assigned"
    assert view.knowledge_points
    # 任务已联动培训模块
    assert view.training_assignment_id is not None
    assignment = (
        await db_session.execute(
            select(training_models.TrainingAssignment).where(
                training_models.TrainingAssignment.id == view.training_assignment_id
            )
        )
    ).scalar_one_or_none()
    assert assignment is not None
    assert assignment.source == "report_review"
    assert assignment.user_id == AUTHOR
    # 幂等：相同 review_id 返回同一条流程
    again = await service.start_report_review(
        db_session, tenant_id=TENANT, user_id=USER, payload=payload, checkpointer=saver
    )
    assert again.run_id == view.run_id
    listing = await service.list_report_reviews(db_session, tenant_id=TENANT, user_id=USER)
    assert len(listing.items) == 1


async def test_high_risk_report_interrupts_and_resumes_approve(db_session: AsyncSession) -> None:
    """高风险问题进入人工复核中断，approve 后生成培训任务。"""
    # 种子
    await _seed_training(db_session)
    # 构造含红线措辞的报告
    payload = ReportReviewStartRequest(
        report_id="R-003",
        report_title="某厂房估价报告",
        report_text=COMPLETE_REPORT + "\n请按客户要求做高评估价。",
        report_meta={"report_no": "BG-003", "value_date": "2026-12-01", "appraisers": ["张三"]},
        author_user_id=AUTHOR,
        review_id="review-3",
    )
    # 共享 saver 以恢复中断
    saver = InMemorySaver()
    view = await service.start_report_review(
        db_session, tenant_id=TENANT, user_id=USER, payload=payload, checkpointer=saver
    )
    # 中断等待人工
    assert view.status == "waiting_approval"
    assert view.interrupt is not None
    assert view.decision == "human_review"
    assert any(i["code"] == "compliance_redline" for i in view.issues)
    # 其他用户不能查看/恢复
    with pytest.raises(AppError):
        await service.resume_report_review(
            db_session,
            tenant_id=TENANT,
            user_id=OTHER,
            run_id=view.run_id,
            payload=ReportReviewResumeRequest(decision="approve"),
            checkpointer=saver,
        )
    # 恢复并批准
    resumed = await service.resume_report_review(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        run_id=view.run_id,
        payload=ReportReviewResumeRequest(decision="approve", note="确需人工复核"),
        checkpointer=saver,
    )
    # 断言完成并生成任务
    assert resumed.status == "completed"
    assert resumed.result is not None
    assert resumed.result["status"] == "training_assigned"
    assert resumed.training_assignment_id is not None
    assert any(kp["code"] == "LEG-02" for kp in resumed.knowledge_points)
    # 已完成的流程不可重复恢复
    with pytest.raises(AppError):
        await service.resume_report_review(
            db_session,
            tenant_id=TENANT,
            user_id=USER,
            run_id=view.run_id,
            payload=ReportReviewResumeRequest(decision="reject"),
            checkpointer=saver,
        )


async def test_human_review_reject_does_not_create_assignment(db_session: AsyncSession) -> None:
    """人工复核驳回后流程完成但不创建培训任务。"""
    # 种子
    await _seed_training(db_session)
    # 高风险报告
    payload = ReportReviewStartRequest(
        report_id="R-004",
        report_title="某商业估价报告",
        report_text=COMPLETE_REPORT + "\n本报告引用已废止政策。",
        report_meta={"report_no": "BG-004", "value_date": "2026-12-01", "appraisers": ["张三"]},
        review_id="review-4",
    )
    # 启动
    saver = InMemorySaver()
    view = await service.start_report_review(
        db_session, tenant_id=TENANT, user_id=USER, payload=payload, checkpointer=saver
    )
    # 人工驳回
    assert view.status == "waiting_approval"
    resumed = await service.resume_report_review(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        run_id=view.run_id,
        payload=ReportReviewResumeRequest(decision="reject", note="退回重写"),
        checkpointer=saver,
    )
    # 断言
    assert resumed.status == "completed"
    assert resumed.result is not None
    assert resumed.result["status"] == "rejected"
    assert resumed.training_assignment_id is None


async def test_llm_review_only_allows_retrieved_chunk_citations(db_session: AsyncSession) -> None:
    """审核结果引用未检索到的块时标记高风险并转人工复核。"""
    # 种子
    await _seed_training(db_session)

    # 固定检索证据
    async def retriever(query: str, top_k: int) -> list[dict[str, Any]]:
        # 返回唯一允许引用的块
        return [
            {
                "chunk_id": "chunk-ok",
                "title": "房地产估价规范",
                "doc_no": "GB/T 50291-2015",
                "article_no": "3.2.1",
                "quote": "可比实例应符合相关要求",
                "score": 0.9,
            }
        ]

    # 审核器返回伪引用
    async def reviewer(payload: dict[str, Any]) -> dict[str, Any]:
        # 引用不存在的块
        return {
            "issues": [
                {
                    "code": "llm_policy_ref",
                    "severity": "low",
                    "title": "政策引用需核对",
                    "evidence": "报告引用条款",
                    "suggestion": "核对现行条款",
                    "knowledge_point_code": "MAN-09",
                    "chunk_ids": ["chunk-not-retrieved"],
                }
            ]
        }

    # 启动
    view = await service.start_report_review(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=_complete_payload(review_id="review-5", report_id="R-005"),
        checkpointer=InMemorySaver(),
        retriever=retriever,
        reviewer=reviewer,
    )
    # 未验证引用升级为高风险
    assert view.status == "waiting_approval"
    assert view.policy_evidence and view.policy_evidence[0]["chunk_id"] == "chunk-ok"
    target = [i for i in view.issues if i["code"] == "llm_policy_ref"][0]
    assert target["citation_unverified"] is True
    assert target["severity"] == "high"
    assert target["chunk_ids"] == []
    # 审核只能引用允许的块
    assert all(cid == "chunk-ok" for e in view.policy_evidence for cid in [e["chunk_id"]])


async def test_reviewer_parse_failure_retries_once_and_falls_back(db_session: AsyncSession) -> None:
    """审核器连续两次失败后重试一次并降级为确定性结果。"""
    # 种子
    await _seed_training(db_session)
    # 调用次数
    calls = {"count": 0}

    # 始终抛错
    async def broken_reviewer(payload: dict[str, Any]) -> str:
        # 计数
        calls["count"] += 1
        # 抛错
        raise ValueError("bad json")

    # 启动
    view = await service.start_report_review(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        payload=_complete_payload(review_id="review-6", report_id="R-006"),
        checkpointer=InMemorySaver(),
        reviewer=broken_reviewer,
    )
    # 重试一次共两次调用
    assert calls["count"] == 2
    assert view.status == "completed"
    assert view.result is not None
    assert view.result["review_mode"] == "deterministic_fallback"
    assert any("llm_review_attempt_2_failed" in x for x in view.result["degraded_reasons"])
async def test_default_llm_reviewer_used_when_channel_available(db_session: AsyncSession, monkeypatch) -> None:
    """阶段 53：租户有可用模型渠道时报告质检自动接入 LLM 审核器。"""
    # 延迟导入
    from app.modules.llm_gateway import service as llm_gateway_service

    # 种子
    await _seed_training(db_session)

    async def fake_resolve(db, *, tenant_id, preferred=""):
        """模拟存在可用模型渠道。"""
        return "mock-chat-model"

    async def fake_complete(db, *, tenant_id, user_id, messages, model=None, temperature=0.2, max_tokens=800, **kwargs):
        """模拟模型返回一条 JSON 审核问题。"""
        assert "房地产估价报告质检审核专家" in messages[0]["content"]
        return '[{"code":"llm_missing_trace","severity":"low","title":"缺少底稿留存说明","evidence":"未提及底稿归档","suggestion":"补充底稿留存与复核记录","knowledge_point_code":"MAN-07","chunk_ids":[]}]'

    # 替换网关函数
    monkeypatch.setattr(llm_gateway_service, "resolve_internal_model", fake_resolve)
    monkeypatch.setattr(llm_gateway_service, "complete_text", fake_complete)
    # 启动工作流（不显式注入 reviewer）
    view = await service.start_report_review(
        db_session, tenant_id=TENANT, user_id=USER, payload=_complete_payload(review_id="review-llm"), checkpointer=InMemorySaver()
    )
    assert view.result is not None
    assert view.result["review_mode"] == "llm_review"
    assert any(issue.get("code") == "llm_missing_trace" for issue in view.issues)
