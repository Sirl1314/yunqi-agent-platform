"""usage 额度账本模型：所有模型/工具调用的额度发放与消耗都记流水，余额由流水汇总得出。"""

from datetime import datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import JSON, DateTime, ForeignKey, Integer, String, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class UsageLedger(Base):
    """额度流水：grant 发放 / consume 消耗 / refund 退回，amount 恒为正数。"""

    __tablename__ = "usage_ledger"
    # 同一租户下幂等键唯一，防止重试或重复回调造成重复扣费
    __table_args__ = (
        UniqueConstraint("tenant_id", "idempotency_key", name="uq_usage_ledger_tenant_idem"),
    )

    # 流水主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 所属租户，租户级流水必填，repository 查询强制带 tenant_id
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 触发流水的账号；账号级试用/消耗必填，租户级旧流水可能为空
    user_id: Mapped[str | None] = mapped_column(String(36), index=True, nullable=True)
    # 流水类型：grant 发放 / consume 消耗 / refund 退回
    type: Mapped[str] = mapped_column(String(20), index=True, nullable=False)
    # 数量（token 数），恒为正数，余额 = grant + refund - consume
    amount: Mapped[int] = mapped_column(Integer, nullable=False)
    # 计量维度，默认按模型 token 计
    meter: Mapped[str] = mapped_column(String(50), default="chat.tokens", nullable=False)
    # 幂等键：如 trial-grant:<tenant_id>:<user_id>、llm_call:<call_id>
    idempotency_key: Mapped[str] = mapped_column(String(120), nullable=False)
    # 关联业务对象 ID（如 llm_calls.id），可空
    ref_id: Mapped[str | None] = mapped_column(String(36), index=True, nullable=True)
    # 附加元数据（模型名等），不落敏感信息
    meta: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class TokenGrantBatch(Base):
    """平台总管理员 Token 发放批次：一次发放一条，记录范围、人数、总量与发放人。"""

    __tablename__ = "token_grant_batches"

    # 批次主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 发放操作人用户 ID
    granted_by: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 发放范围：all 全平台 / tenant 指定租户 / user 指定个人
    scope: Mapped[str] = mapped_column(String(20), nullable=False)
    # 目标租户 ID（scope=tenant 或 user 时记录）
    scope_tenant_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 目标用户 ID（scope=user 时记录）
    scope_user_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 目标范围显示名称快照
    scope_label: Mapped[str] = mapped_column(String(200), default="", nullable=False)
    # 每人发放数量
    amount_per_user: Mapped[int] = mapped_column(Integer, nullable=False)
    # 实际发放人数
    recipient_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 发放总量
    total_amount: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 发放原因/备注
    reason: Mapped[str] = mapped_column(String(200), default="", nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )