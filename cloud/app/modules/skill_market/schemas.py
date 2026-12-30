"""skill_market Pydantic 请求与响应模型。"""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class SkillMarketItemView(BaseModel):
    """返回给桌面端官方市场的 Skill 条目视图（不含 ZIP 二进制）。"""

    model_config = ConfigDict(from_attributes=True)

    # 条目 ID
    id: str
    # Skill 名称
    name: str
    # 描述
    description: str
    # 版本号
    version: str
    # 发布者
    publisher: str
    # 原始文件名
    file_name: str
    # 包大小（字节）
    package_size: int
    # 上传时间
    created_at: datetime
    # 阶段 20F：审核状态（pending 待审核 / approved 已上架 / rejected 已驳回）
    status: str
    # 阶段 20F：审核备注（驳回原因或通过说明，未审核为空）
    review_note: str = ""
    # 阶段 21G：上传者显示名（开发者署名，市场列表展示「谁传的」）
    uploader_name: str = ""
    # 阶段 21G：上传者登录账号（手机号或邮箱，责任定位与审计）
    uploader_account: str = ""
    # 阶段 25：订阅方式（free / time / per_task）
    subscription_type: str = "free"
    # 阶段 25：按时间订阅有效天数
    duration_days: int | None = None
    # 阶段 25：按次订阅每人总次数
    total_calls: int | None = None
    # 阶段 25：参考价
    reference_price: float = 0.0


class SkillReviewRequest(BaseModel):
    """阶段 20F：管理员审核 Skill 条目的请求体。"""

    # 审核动作：通过或驳回
    action: Literal["approve", "reject"]
    # 审核备注：驳回时必填原因
    note: str = Field(default="", max_length=1000)


class SkillMarketDeleteResult(BaseModel):
    """删除官方 Skill 条目的返回结果。"""

    # 是否成功
    ok: bool = True
    # 被删除的条目 ID
    item_id: str
    # 被删除的条目名称
    name: str
    # 同时自动取消的生效中/待审批订阅数量
    cancelled_subscriptions: int = 0