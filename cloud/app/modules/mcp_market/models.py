"""mcp_market SQLAlchemy 模型：管理员上传的官方 MCP 市场条目。"""

from datetime import datetime
from uuid import uuid4

from sqlalchemy import JSON, DateTime, Float, ForeignKey, Integer, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class McpMarketItem(Base):
    """租户级官方 MCP 条目：管理员上传后同租户所有账号都能在官方市场看到。"""

    __tablename__ = "mcp_market_items"

    # 条目主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 发布者所属租户，所有查询都带 tenant_id 隔离
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 显示名称
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    # 描述
    description: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 版本号
    version: Mapped[str] = mapped_column(String(40), default="1.0.0", nullable=False)
    # 发布者显示名
    publisher: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    # 传输协议：stdio / streamable-http / sse
    transport: Mapped[str] = mapped_column(String(30), default="streamable-http", nullable=False)
    # stdio 启动命令
    command: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    # stdio 启动参数
    args_json: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 远程 MCP 地址
    url: Mapped[str] = mapped_column(String(1000), default="", nullable=False)
    # 需要的环境变量键名（只存键名，不存敏感值）
    env_keys_json: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 阶段 45：网关鉴权模式 none / cloud_gateway（cloud_gateway 由桌面端注入云端登录令牌）
    auth_type: Mapped[str] = mapped_column(String(30), default="none", nullable=False)
    # 需要的请求头键名（只存键名，不存敏感值）
    header_keys_json: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 工具名列表
    tools_json: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 权限预览（network/commands/files/envKeys/headerKeys/tools/summary）
    permissions_json: Mapped[dict] = mapped_column(JSON, default=dict, nullable=False)
    # 上传管理员用户 ID
    created_by: Mapped[str] = mapped_column(String(36), nullable=False)
    # 上传时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 阶段 20F：审核状态（pending 待审核 / approved 已上架 / rejected 已驳回）
    status: Mapped[str] = mapped_column(String(20), default="pending", index=True, nullable=False)
    # 阶段 20F：审核备注（驳回原因或通过说明，未审核为空）
    review_note: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 阶段 20F：审核人用户 ID（未审核为空）
    reviewed_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 阶段 20F：审核时间
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 阶段 25：订阅方式（free 免费 / time 按时间 / per_task 按次任务）
    subscription_type: Mapped[str] = mapped_column(String(20), default="free", nullable=False)
    # 阶段 25：按时间订阅有效天数（仅 time 有值）
    duration_days: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # 阶段 25：按次订阅每人总次数（仅 per_task 有值）
    total_calls: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # 阶段 25：参考价（人民币，首期仅展示不走在线支付）
    reference_price: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)