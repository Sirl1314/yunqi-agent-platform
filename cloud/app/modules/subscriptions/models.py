"""subscriptions SQLAlchemy 模型：官方市场条目的个人订阅与「任务完成」计次台账。

规则：
- 订阅按「租户 + 用户 + 条目」独立持有，同一用户多设备共用本人额度；
- 免费订阅提交即生效；按时间 / 按次订阅提交后 pending，平台管理员审批通过后 active；
- 按时间到期变 expired；按次用完后变 exhausted，可重新申请；
- 每次 Agent 任务首次使用条目时预占一次，任务成功提交即扣 1 次，失败/取消释放，不重复扣。
"""

from datetime import datetime
from uuid import uuid4

from sqlalchemy import DateTime, Float, ForeignKey, Index, Integer, String, Text, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class MarketSubscription(Base):
    """个人市场订阅：记录策略快照、审批状态、到期时间与已用/预占次数。"""

    __tablename__ = "market_subscriptions"
    # 常用查询：按用户 + 条目过滤本人订阅
    __table_args__ = (
        Index("ix_market_sub_user_item", "tenant_id", "user_id", "item_type", "item_id"),
    )

    # 订阅主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 订阅人所属租户
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 订阅人用户 ID（每人独立订阅与额度）
    user_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("users.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 条目类型：mcp / skill
    item_type: Mapped[str] = mapped_column(String(20), index=True, nullable=False)
    # 市场条目 ID（官方 MCP 或 Skill）
    item_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 条目名称快照（条目后续改名不影响历史订阅展示）
    item_name: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    # 发布者快照
    item_publisher: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    # 订阅方式快照：free / time / per_task
    subscription_type: Mapped[str] = mapped_column(String(20), default="free", nullable=False)
    # 按时间订阅有效天数快照
    duration_days: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # 按次订阅每人总次数快照
    total_calls: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # 参考价快照（仅展示）
    reference_price: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    # 状态：pending 待审批 / active 生效 / rejected 已驳回 / expired 已到期 / exhausted 已用完 / cancelled 已取消
    status: Mapped[str] = mapped_column(String(20), default="pending", index=True, nullable=False)
    # 已完成任务扣除次数（按次订阅额度消耗）
    used_calls: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 运行中任务预占次数（防止并发超额；失败/取消释放）
    reserved_calls: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 到期时间（按时间订阅审批通过时计算；免费/按次为空）
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 审批备注（驳回原因等）
    review_note: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 审批人用户 ID
    reviewed_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 审批时间
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 创建/申请时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 最近更新时间
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class MarketSubscriptionUsage(Base):
    """任务级计次流水：一个任务对同一条目最多预占/扣减一次。"""

    __tablename__ = "market_subscription_usages"
    # 同一订阅同一任务只允许一条记录，重复调用不重复扣次
    __table_args__ = (
        UniqueConstraint("subscription_id", "task_id", name="uq_market_sub_usage_sub_task"),
        Index("ix_market_sub_usage_task", "tenant_id", "user_id", "task_id"),
    )

    # 流水主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 对应订阅
    subscription_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("market_subscriptions.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 订阅人租户（冗余便于按任务查询）
    tenant_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 订阅人用户 ID
    user_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 条目类型：mcp / skill
    item_type: Mapped[str] = mapped_column(String(20), nullable=False)
    # 条目 ID
    item_id: Mapped[str] = mapped_column(String(36), nullable=False)
    # 桌面端 Agent 任务 ID（一次完整任务稳定不变）
    task_id: Mapped[str] = mapped_column(String(120), index=True, nullable=False)
    # 状态：reserved 预占 / committed 已扣次 / released 已释放
    status: Mapped[str] = mapped_column(String(20), default="reserved", index=True, nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 最近更新时间（用于预占超时清理）
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )
    # 结算时间（提交或释放）
    settled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)