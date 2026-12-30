"""mcp_gateway Pydantic 请求与响应模型。"""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

# 允许的上游传输协议：新版 Streamable HTTP 与旧版 HTTP+SSE
McpTransportLiteral = Literal["streamable-http", "sse"]
# 允许的状态值
StatusLiteral = Literal["active", "disabled"]


def _check_http_url(value: str) -> str:
    """校验上游地址必须是 http/https 绝对地址。"""
    # 去首尾空格
    url = value.strip()
    # 只接受 http/https，防止 file:// 等协议被网关转发
    if not url.startswith(("http://", "https://")):
        raise ValueError("upstream_url 必须以 http:// 或 https:// 开头")
    # 返回规范化结果
    return url


class McpServerCreate(BaseModel):
    """新增租户私有 MCP 服务器。"""

    # 显示名称
    name: str = Field(min_length=1, max_length=100)
    # 描述
    description: str = Field(default="", max_length=2000)
    # 传输协议
    transport: McpTransportLiteral = "streamable-http"
    # 上游地址
    upstream_url: str = Field(min_length=8, max_length=500)
    # 是否使用凭证注入；凭证只加密落库，不回显
    credential: str = Field(default="", max_length=4000)
    # 凭证注入的请求头
    auth_header: str = Field(default="Authorization", min_length=1, max_length=100)
    # 服务器声明的工具列表；None 表示不限制
    tools: list[str] | None = None
    # 状态
    status: StatusLiteral = "active"

    @field_validator("upstream_url")
    @classmethod
    def validate_upstream_url(cls, value: str) -> str:
        """校验上游地址协议。"""
        # 复用统一校验
        return _check_http_url(value)


class McpServerUpdate(BaseModel):
    """更新租户私有 MCP 服务器；未传字段保持原值。"""

    # 显示名称
    name: str | None = Field(default=None, min_length=1, max_length=100)
    # 描述
    description: str | None = Field(default=None, max_length=2000)
    # 传输协议
    transport: McpTransportLiteral | None = None
    # 上游地址
    upstream_url: str | None = Field(default=None, min_length=8, max_length=500)
    # 新凭证；留空表示不修改，需显式清空用 clear_credential
    credential: str | None = Field(default=None, max_length=4000)
    # 是否清空已有凭证
    clear_credential: bool = False
    # 凭证注入的请求头
    auth_header: str | None = Field(default=None, min_length=1, max_length=100)
    # 服务器声明的工具列表；显式传 null 表示不限制
    tools: list[str] | None = None
    # 状态
    status: StatusLiteral | None = None

    @field_validator("upstream_url")
    @classmethod
    def validate_upstream_url(cls, value: str | None) -> str | None:
        """校验上游地址协议。"""
        # 未传时不校验
        if value is None:
            return value
        # 复用统一校验
        return _check_http_url(value)


class McpServerView(BaseModel):
    """MCP 服务器对外视图：不返回凭证明文。"""

    # 服务器 ID
    id: str
    # 所属租户；平台托管为 None
    tenant_id: str | None
    # 可见范围标记：platform / tenant
    scope: str
    # 显示名称
    name: str
    # 描述
    description: str
    # 传输协议
    transport: str
    # 上游地址
    upstream_url: str
    # 凭证注入头
    auth_header: str
    # 是否已配置凭证
    has_credential: bool
    # 服务器工具列表
    tools: list[str] | None
    # 状态
    status: str
    # 创建时间
    created_at: datetime
    # 更新时间
    updated_at: datetime


class McpGrantCreate(BaseModel):
    """为当前租户授权某个 MCP 服务器。"""

    # 目标服务器 ID
    server_id: str = Field(min_length=1, max_length=36)
    # 授权状态
    status: StatusLiteral = "active"
    # 工具白名单；None 表示继承服务器配置，空数组表示全部拒绝
    allowed_tools: list[str] | None = None
    # 每月成功调用上限；0 表示不限
    monthly_call_quota: int = Field(default=0, ge=0)
    # 到期时间；None 表示长期有效
    expires_at: datetime | None = None


class McpGrantUpdate(BaseModel):
    """更新当前租户已有的 MCP 授权。"""

    # 授权状态
    status: StatusLiteral | None = None
    # 工具白名单
    allowed_tools: list[str] | None = None
    # 每月成功调用上限
    monthly_call_quota: int | None = Field(default=None, ge=0)
    # 到期时间；显式传 null 表示清空
    expires_at: datetime | None = None


class McpGrantView(BaseModel):
    """租户 MCP 授权视图。"""

    # 授权 ID
    id: str
    # 租户 ID
    tenant_id: str
    # 服务器 ID
    server_id: str
    # 服务器名称，便于管理界面直接展示
    server_name: str
    # 状态
    status: str
    # 工具白名单
    allowed_tools: list[str] | None
    # 每月成功调用上限
    monthly_call_quota: int
    # 到期时间
    expires_at: datetime | None
    # 创建时间
    created_at: datetime
    # 更新时间
    updated_at: datetime


class McpToolCallView(BaseModel):
    """MCP 工具调用记录视图（不含参数与返回正文）。"""

    # 允许直接从 ORM 对象转换
    model_config = ConfigDict(from_attributes=True)

    # 记录 ID
    id: str
    # 租户 ID
    tenant_id: str
    # 用户 ID
    user_id: str
    # 服务器 ID
    server_id: str
    # 工具名
    tool_name: str
    # 状态：success / error
    status: str
    # 错误码
    error_code: str | None = None
    # 耗时（毫秒）
    latency_ms: int
    # 本次扣除额度
    cost: int
    # 调用时间
    created_at: datetime