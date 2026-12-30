"""阶段 45：平台身份同步到旧 SaaS 的 outbox 事件表。"""

# 导入 datetime 类型用于时间字段
from datetime import datetime
# 导入 uuid4 生成事件主键
from uuid import uuid4

# 导入 SQLAlchemy 字段类型与函数
from sqlalchemy import JSON, DateTime, ForeignKey, Integer, String, func
# 导入 ORM 映射声明工具
from sqlalchemy.orm import Mapped, mapped_column

# 导入统一声明基类
from app.db.base import Base


# 旧 SaaS 身份同步事件模型：同一事务内写入，失败可由 CLI 重试
class SaasSyncEvent(Base):
    """平台租户/用户/角色同步到旧 SaaS 的幂等事件（outbox）。"""

    # 数据库表名
    __tablename__ = "saas_sync_events"

    # 事件主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 平台租户 ID（tenant_id 隔离键）
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 平台用户 ID（可空，用于租户级事件）
    user_id: Mapped[str | None] = mapped_column(String(36), index=True, nullable=True)
    # 事件类型：identity.upsert
    event_type: Mapped[str] = mapped_column(String(40), nullable=False, default="identity.upsert")
    # 事件负载（同步到 SaaS 的身份快照）
    payload_json: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    # 处理状态：pending / synced / failed
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="pending", index=True)
    # 已尝试投递次数
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    # 最近一次失败原因摘要
    last_error: Mapped[str] = mapped_column(String(500), nullable=False, default="")
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 最后更新时间
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )