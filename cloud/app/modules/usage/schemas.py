"""usage Pydantic 请求与响应模型。"""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class UsageBalance(BaseModel):
    """账号额度余额视图：余额 = max(0, 发放 + 退回 - 消耗)，不出现负数；租户汇总视图 user_id 为空。"""

    # 租户 ID
    tenant_id: str
    # 账号 ID；租户级汇总视图为空
    user_id: str | None = None
    # 当前可用余额（token 数，最小为 0，不是预透支）
    balance: int
    # 累计发放 + 退回
    granted: int
    # 累计消耗
    consumed: int


class UsageReportRequest(BaseModel):
    """桌面端本地直连模型的用量上报：一次调用一条，用幂等键防重复扣费。"""

    # 本次调用的模型 ID
    model: str = Field(min_length=1, max_length=120)
    # 输入 token 数
    prompt_tokens: int = Field(default=0, ge=0)
    # 输出 token 数
    completion_tokens: int = Field(default=0, ge=0)
    # 幂等键，桌面端每次调用生成的唯一 ID
    idempotency_key: str = Field(min_length=8, max_length=120)
    # 关联的本地会话 ID，可空
    conversation_id: str | None = Field(default=None, max_length=64)
    # 调用耗时（毫秒）
    latency_ms: int = Field(default=0, ge=0)


class UsageReportResult(BaseModel):
    """用量上报结果：重复上报不会重复扣费，同时返回最新余额。"""

    # 是否成功
    ok: bool = True
    # 是否因为幂等键已存在而跳过扣费
    duplicate: bool
    # 扣费后的最新余额
    balance: int


class UsageLedgerView(BaseModel):
    """额度流水视图，供界面查明细。"""

    # 允许直接从 ORM 对象转换
    model_config = ConfigDict(from_attributes=True)

    # 流水 ID
    id: str
    # 流水类型：grant / consume / refund
    type: str
    # 数量（token 数）
    amount: int
    # 计量维度
    meter: str
    # 幂等键
    idempotency_key: str
    # 关联业务对象 ID
    ref_id: str | None = None
    # 附加业务元数据（例如管理员发放批次、原因），只读返回
    meta: dict | None = None
    # 创建时间
    created_at: datetime


class TokenGrantRecipientTenant(BaseModel):
    """Token 发放可选租户及活跃用户数。"""

    # 租户 ID
    id: str
    # 租户名称
    name: str
    # 活跃用户数
    user_count: int


class TokenGrantRecipientUser(BaseModel):
    """Token 发放可选用户。"""

    # 用户 ID
    id: str
    # 显示名
    name: str
    # 登录账号（脱敏前的邮箱或手机号，仅平台总管理员可见）
    account: str
    # 所属租户 ID
    tenant_id: str
    # 所属租户名称
    tenant_name: str
    # 账号状态
    status: str


class TokenGrantRecipientsView(BaseModel):
    """Token 发放对象选择数据。"""

    # 可发放租户列表
    tenants: list[TokenGrantRecipientTenant]
    # 可发放用户列表
    users: list[TokenGrantRecipientUser]


class TokenGrantRequest(BaseModel):
    """平台总管理员发放 Token 请求体。"""

    # 发放范围
    scope: Literal["all", "tenant", "user"]
    # 目标租户 ID（scope=tenant 必填；scope=user 可由后端反查）
    tenant_id: str | None = Field(default=None, max_length=36)
    # 目标用户 ID（scope=user 必填）
    user_id: str | None = Field(default=None, max_length=36)
    # 每人发放数量（1 ~ 10 亿）
    amount: int = Field(gt=0, le=1_000_000_000)
    # 发放备注
    reason: str = Field(default="", max_length=200)


class TokenGrantResult(BaseModel):
    """Token 发放结果。"""

    # 是否成功
    ok: bool = True
    # 发放批次 ID
    batch_id: str
    # 发放范围
    scope: str
    # 目标范围显示名称
    scope_label: str
    # 每人发放数量
    amount_per_user: int
    # 接收人数
    recipient_count: int
    # 发放总量
    total_amount: int
    # 给用户看的提示
    message: str


class TokenGrantBatchView(BaseModel):
    """Token 发放历史记录视图。"""

    model_config = ConfigDict(from_attributes=True)

    # 批次 ID
    id: str
    # 发放人 ID
    granted_by: str
    # 发放人显示名
    granted_by_name: str = ""
    # 发放范围
    scope: str
    # 目标范围显示名称
    scope_label: str
    # 每人发放数量
    amount_per_user: int
    # 接收人数
    recipient_count: int
    # 发放总量
    total_amount: int
    # 备注
    reason: str
    # 发放时间
    created_at: datetime