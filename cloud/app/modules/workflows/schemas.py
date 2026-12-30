"""阶段 47 / Stage C：报告质检归因工作流请求与响应 Schema。"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field


class ReportReviewStartRequest(BaseModel):
    """启动报告质检工作流请求。"""

    # 业务报告 ID（可选）
    report_id: str = Field(default="", max_length=120)
    # 报告标题
    report_title: str = Field(default="估价报告", max_length=200)
    # 报告正文
    report_text: str = Field(min_length=1)
    # 报告元数据（编号、估价师、价值时点等）
    report_meta: dict[str, Any] = Field(default_factory=dict)
    # 报告作者（培训任务默认指派对象，缺省为当前用户）
    author_user_id: str | None = Field(default=None, max_length=36)
    # 幂等键：同一用户相同 review_id 重复启动返回已有流程
    review_id: str = Field(default="", max_length=120)
    # 可选：调用方已检索到的政策证据
    policy_evidence: list[dict[str, Any]] = Field(default_factory=list)


class ReportReviewResumeRequest(BaseModel):
    """人工复核恢复请求。"""

    # approve 通过并生成培训任务 / reject 驳回不生成任务
    decision: Literal["approve", "reject"]
    # 审核意见
    note: str = Field(default="", max_length=1000)
    # 可选覆盖培训任务指派对象
    assignee_user_id: str | None = Field(default=None, max_length=36)
    # 任务截止天数
    due_days: int | None = Field(default=None, ge=1, le=365)


class ReportReviewRunView(BaseModel):
    """工作流运行状态视图。"""

    run_id: str
    workflow_type: str
    status: str
    review_id: str = ""
    report_id: str = ""
    report_title: str = ""
    decision: str = ""
    issues: list[dict[str, Any]] = Field(default_factory=list)
    knowledge_points: list[dict[str, Any]] = Field(default_factory=list)
    policy_evidence: list[dict[str, Any]] = Field(default_factory=list)
    interrupt: dict[str, Any] | None = None
    result: dict[str, Any] | None = None
    training_assignment_id: str | None = None
    # 阶段 52：生成的培训任务标题，避免前端只展示原始 UUID
    training_assignment_title: str = ""
    training_event_id: str | None = None
    error: str = ""
    created_at: datetime | None = None
    updated_at: datetime | None = None
    completed_at: datetime | None = None


class ReportReviewRunList(BaseModel):
    """工作流运行列表响应。"""

    items: list[ReportReviewRunView]