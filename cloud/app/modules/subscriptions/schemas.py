"""subscriptions Pydantic 请求与响应模型。"""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class SubscriptionRequestCreate(BaseModel):
    """用户申请订阅官方市场条目。"""

    # 条目类型：MCP 或 Skill
    item_type: Literal["mcp", "skill"]
    # 市场条目 ID
    item_id: str = Field(min_length=1, max_length=36)


class SubscriptionReserveRequest(BaseModel):
    """任务使用条目前的额度预占请求。"""

    # 条目类型
    item_type: Literal["mcp", "skill"]
    # 市场条目 ID
    item_id: str = Field(min_length=1, max_length=36)
    # 桌面端 Agent 任务 ID
    task_id: str = Field(min_length=1, max_length=120)


class SubscriptionReleaseRequest(BaseModel):
    """单条目调用失败时释放预占（同任务已有成功使用则保留）。"""

    # 条目类型
    item_type: Literal["mcp", "skill"]
    # 市场条目 ID
    item_id: str = Field(min_length=1, max_length=36)
    # 桌面端 Agent 任务 ID
    task_id: str = Field(min_length=1, max_length=120)


class SubscriptionSettleRequest(BaseModel):
    """任务结束时统一结算：成功提交扣次，失败/取消释放。"""

    # 桌面端 Agent 任务 ID
    task_id: str = Field(min_length=1, max_length=120)
    # 任务是否成功完成
    success: bool = True


class SubscriptionReviewRequest(BaseModel):
    """平台管理员审批订阅申请。"""

    # 审批动作：通过或驳回
    action: Literal["approve", "reject"]
    # 审批备注（驳回必填）
    note: str = Field(default="", max_length=1000)


class MarketSubscriptionView(BaseModel):
    """订阅记录对外视图（含展示用的申请人信息与剩余次数）。"""

    model_config = ConfigDict(from_attributes=True)

    # 订阅 ID
    id: str
    # 订阅人租户 ID
    tenant_id: str
    # 订阅人用户 ID
    user_id: str
    # 条目类型
    item_type: str
    # 条目 ID
    item_id: str
    # 条目名称快照
    item_name: str
    # 发布者快照
    item_publisher: str
    # 订阅方式
    subscription_type: str
    # 按时间订阅天数
    duration_days: int | None = None
    # 按次订阅总次数
    total_calls: int | None = None
    # 参考价
    reference_price: float = 0.0
    # 状态
    status: str
    # 已扣除次数
    used_calls: int = 0
    # 预占次数
    reserved_calls: int = 0
    # 按次剩余可用次数（非按次为空）
    remaining_calls: int | None = None
    # 到期时间
    expires_at: datetime | None = None
    # 审批备注
    review_note: str = ""
    # 审批人
    reviewed_by: str | None = None
    # 审批时间
    reviewed_at: datetime | None = None
    # 申请时间
    created_at: datetime
    # 申请人显示名
    applicant_name: str = ""
    # 申请人登录账号
    applicant_account: str = ""
    # 申请人所在租户名
    tenant_name: str = ""


class SubscriptionReserveResult(BaseModel):
    """预占结果：成功时返回对应订阅与预占流水。"""

    # 是否允许使用
    allowed: bool
    # 对应订阅 ID
    subscription_id: str
    # 是否新建了预占（同任务重复使用时为 False）
    reserved_now: bool
    # 订阅剩余可用信息
    subscription: MarketSubscriptionView


class SubscriptionAccessResult(BaseModel):
    """安装前权益检查结果。"""

    # 是否已订阅且当前可用
    allowed: bool
    # 不可用时的原因码（SUBSCRIPTION_REQUIRED / SUBSCRIPTION_PENDING / SUBSCRIPTION_EXPIRED 等）
    reason: str = ""
    # 命中的生效订阅（未命中为空）
    subscription: MarketSubscriptionView | None = None


class SubscriptionSettleResult(BaseModel):
    """任务结算结果统计。"""

    # 本次任务提交扣减的条目数
    committed: int = 0
    # 本次任务释放的预占数
    released: int = 0