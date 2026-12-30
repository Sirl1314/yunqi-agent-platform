"""mcp_gateway 模型：MCP 服务器、租户授权与工具调用记录。

设计要点：
- mcp_servers.tenant_id 为空表示平台托管，非空表示租户私有；
- mcp_grants 记录某租户对某 MCP 的订阅/授权、工具白名单、月调用额度与有效期；
- mcp_tool_calls 只记元数据（工具名、状态、耗时、计费），不存请求参数与业务返回正文。
"""

from datetime import datetime
from uuid import uuid4

from sqlalchemy import JSON, DateTime, ForeignKey, Integer, String, Text, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class McpServer(Base):
    """MCP 服务器注册表：平台托管或租户私有，保存上游地址与加密凭证。"""

    __tablename__ = "mcp_servers"

    # 服务器主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 所属租户：NULL 为平台托管，非空为该租户私有
    tenant_id: Mapped[str | None] = mapped_column(String(36), index=True, nullable=True)
    # 展示名称
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    # 描述说明
    description: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 上游传输协议：streamable-http / sse（本阶段网关统一用 JSON-RPC HTTP 转发，先保留字段）
    transport: Mapped[str] = mapped_column(String(20), default="streamable-http", nullable=False)
    # 上游 MCP 端点完整地址
    upstream_url: Mapped[str] = mapped_column(String(500), nullable=False)
    # 凭证注入的请求头名称，默认 Authorization
    auth_header: Mapped[str] = mapped_column(String(100), default="Authorization", nullable=False)
    # 注入凭证密文（Fernet）；空串表示不注入
    credential_encrypted: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 服务器声明支持的工具名列表；NULL 表示不限制
    tools_json: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    # 状态：active 可用 / disabled 停用
    status: Mapped[str] = mapped_column(String(20), default="active", index=True, nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 更新时间
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class McpGrant(Base):
    """租户 MCP 授权：订阅状态、工具白名单、月调用额度与到期时间。"""

    __tablename__ = "mcp_grants"
    __table_args__ = (UniqueConstraint("tenant_id", "server_id", name="uq_mcp_grants_tenant_server"),)

    # 授权主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 被授权租户
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 被授权服务器
    server_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("mcp_servers.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 状态：active 生效 / disabled 停用
    status: Mapped[str] = mapped_column(String(20), default="active", index=True, nullable=False)
    # 工具白名单；NULL 表示继承服务器配置（服务器也 NULL 则不限工具），空数组表示一个都不允许
    allowed_tools_json: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    # 每月成功调用上限；0 表示不限
    monthly_call_quota: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 授权到期时间；NULL 表示长期有效
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 更新时间
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class McpToolCall(Base):
    """MCP 工具调用记录：只记元数据，不存参数与业务返回正文。"""

    __tablename__ = "mcp_tool_calls"

    # 调用记录主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 发起用户
    user_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("users.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 目标服务器 ID
    server_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 工具名
    tool_name: Mapped[str] = mapped_column(String(120), index=True, nullable=False)
    # 调用状态：success / error
    status: Mapped[str] = mapped_column(String(20), default="success", index=True, nullable=False)
    # 失败错误码
    error_code: Mapped[str | None] = mapped_column(String(60), nullable=True)
    # 耗时（毫秒）
    latency_ms: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 本次扣除的平台额度
    cost: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 调用时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), index=True, nullable=False
    )
class McpGatewaySession(Base):
    """阶段 9：MCP 网关会话，落库后支持多实例共享与上游会话续接。"""

    __tablename__ = "mcp_gateway_sessions"

    # 网关对外的会话 ID，不暴露上游会话 ID
    session_id: Mapped[str] = mapped_column(String(80), primary_key=True)
    # 所属租户
    tenant_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 对应的 MCP 服务器
    server_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 发起初始化的用户
    user_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 上游服务端返回的会话 ID，可为空
    upstream_session_id: Mapped[str | None] = mapped_column(String(200), nullable=True)
    # 上游协议版本
    protocol_version: Mapped[str | None] = mapped_column(String(40), nullable=True)
    # 会话过期时间
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class McpRateBucket(Base):
    """阶段 9：MCP 网关固定窗口限流计数，使用数据库原子累加支持多实例。"""

    __tablename__ = "mcp_rate_buckets"

    # 所属租户
    tenant_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    # 对应的 MCP 服务器
    server_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    # 固定窗口起始时间（按分钟对齐）
    window_start: Mapped[datetime] = mapped_column(DateTime(timezone=True), primary_key=True)
    # 当前窗口已计数次数
    count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
