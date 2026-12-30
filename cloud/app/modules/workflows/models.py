"""阶段 47 / Stage C：云端工作流运行记录 ORM 模型。"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import JSON, DateTime, ForeignKey, String, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class WorkflowRun(Base):
    """LangGraph 工作流运行记录：保存输入、当前状态、中断载荷与最终结果，支持幂等与查询。"""

    __tablename__ = "workflow_runs"
    # 同一租户同一用户同一幂等键只允许一个流程
    __table_args__ = (
        UniqueConstraint("tenant_id", "user_id", "idempotency_key", name="uq_workflow_run_idempotency"),
    )

    # 主键，同时也是 LangGraph thread_id
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 发起用户
    user_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 工作流类型
    workflow_type: Mapped[str] = mapped_column(String(60), default="report_review_training", index=True, nullable=False)
    # 状态：running / waiting_approval / completed / failed
    status: Mapped[str] = mapped_column(String(30), default="running", index=True, nullable=False)
    # 幂等键（可空）
    idempotency_key: Mapped[str | None] = mapped_column(String(120), nullable=True)
    # 启动输入
    input: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    # 当前图状态快照
    state: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    # 人工复核中断载荷
    interrupt: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    # 最终结果
    result: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    # 失败原因
    error: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    # 更新时间
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )
    # 完成时间
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)