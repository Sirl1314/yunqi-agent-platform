"""mcp_market Pydantic 请求与响应模型。"""

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class McpMarketItemCreate(BaseModel):
    """管理员上传官方 MCP 的请求体（JSON 配置结构化后的字段）。"""

    # 显示名称
    name: str = Field(min_length=1, max_length=120)
    # 描述
    description: str = Field(default="", max_length=2000)
    # 版本号
    version: str = Field(default="1.0.0", max_length=40)
    # 发布者显示名
    publisher: str = Field(default="", max_length=120)
    # 传输协议
    transport: Literal["stdio", "streamable-http", "sse"] = "streamable-http"
    # stdio 启动命令
    command: str = Field(default="", max_length=500)
    # stdio 启动参数
    args: list[str] = Field(default_factory=list)
    # 远程 MCP 地址
    url: str = Field(default="", max_length=1000)
    # 环境变量键名
    env_keys: list[str] = Field(default_factory=list)
    # 请求头键名
    header_keys: list[str] = Field(default_factory=list)
    # 阶段 45：鉴权模式 none / cloud_gateway
    auth_type: Literal["none", "cloud_gateway"] = "none"
    # 工具名列表
    tools: list[str] = Field(default_factory=list)
    # 权限预览
    permissions: dict[str, Any] = Field(default_factory=dict)
    # 阶段 25：订阅方式（free / time / per_task）
    subscription_type: Literal["free", "time", "per_task"] = "free"
    # 阶段 25：按时间订阅有效天数
    duration_days: int | None = None
    # 阶段 25：按次订阅每人总次数
    total_calls: int | None = None
    # 阶段 25：参考价
    reference_price: float = 0.0


class McpMarketItemView(BaseModel):
    """返回给桌面端官方市场的 MCP 条目视图。"""

    model_config = ConfigDict(from_attributes=True)

    # 条目 ID
    id: str
    # 显示名称
    name: str
    # 描述
    description: str
    # 版本号
    version: str
    # 发布者
    publisher: str
    # 传输协议
    transport: str
    # stdio 启动命令
    command: str
    # stdio 启动参数
    args_json: list[str]
    # 远程 MCP 地址
    url: str
    # 环境变量键名
    env_keys_json: list[str]
    # 请求头键名
    header_keys_json: list[str]
    # 阶段 45：鉴权模式 none / cloud_gateway
    auth_type: str = "none"
    # 工具名
    tools_json: list[str]
    # 权限预览
    permissions_json: dict[str, Any]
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


class MarketReviewRequest(BaseModel):
    """阶段 20F：管理员审核市场条目的请求体。"""

    # 审核动作：通过或驳回
    action: Literal["approve", "reject"]
    # 审核备注：驳回时必填原因
    note: str = Field(default="", max_length=1000)


class McpMarketDeleteResult(BaseModel):
    """删除官方 MCP 条目的返回结果。"""

    # 是否成功
    ok: bool = True
    # 被删除的条目 ID
    item_id: str
    # 被删除的条目名称
    name: str
    # 同时自动取消的生效中/待审批订阅数量
    cancelled_subscriptions: int = 0