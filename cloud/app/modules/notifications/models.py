"""信息中心 SQLAlchemy 模型：官方公告、公告已读回执与个人系统通知。"""

from datetime import datetime
from uuid import uuid4

from sqlalchemy import Boolean, DateTime, ForeignKey, Index, String, Text, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class Announcement(Base):
    """平台管理员发布的官方公告，支持全员、指定租户或指定用户可见。"""

    __tablename__ = "announcements"

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 公告标题
    title: Mapped[str] = mapped_column(String(120), nullable=False)
    # 公告正文（纯文本，前端展示时保留换行）
    content: Mapped[str] = mapped_column(Text, nullable=False)
    # 级别：normal 普通 / important 重要 / warning 提醒
    level: Mapped[str] = mapped_column(String(20), default="normal", nullable=False)
    # 可见范围：all 全平台 / tenant 指定租户 / user 指定用户
    audience_type: Mapped[str] = mapped_column(String(20), default="all", index=True, nullable=False)
    # 指定租户 ID（audience_type=tenant 时有值）
    audience_tenant_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 指定用户 ID（audience_type=user 时有值）
    audience_user_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 是否置顶
    pinned: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # 是否在登录后弹窗提醒（仅未读时弹一次）
    show_on_login: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # 状态：published 已发布 / offline 已下架
    status: Mapped[str] = mapped_column(String(20), default="published", index=True, nullable=False)
    # 发布人用户 ID
    published_by: Mapped[str] = mapped_column(String(36), nullable=False)
    # 发布时间
    published_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 过期时间（为空表示长期有效）
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 更新时间
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class AnnouncementRead(Base):
    """用户对官方公告的已读回执：同一用户同一公告只保留一条。"""

    __tablename__ = "announcement_reads"
    __table_args__ = (
        UniqueConstraint("announcement_id", "user_id", name="uq_announcement_read_user"),
        Index("ix_announcement_read_user", "tenant_id", "user_id"),
    )

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 公告 ID
    announcement_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("announcements.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 阅读人租户
    tenant_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 阅读人用户 ID
    user_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 阅读时间
    read_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class UserNotification(Base):
    """个人系统通知：Token 到账、订阅审批结果、系统提醒等。"""

    __tablename__ = "user_notifications"
    __table_args__ = (
        Index("ix_user_notifications_user_time", "tenant_id", "user_id", "created_at"),
    )

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 接收人租户
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 接收人用户 ID
    user_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("users.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 通知类型：token_grant / subscription / system
    kind: Mapped[str] = mapped_column(String(30), default="system", nullable=False)
    # 标题
    title: Mapped[str] = mapped_column(String(120), nullable=False)
    # 正文
    content: Mapped[str] = mapped_column(Text, nullable=False)
    # 已读时间（为空表示未读）
    read_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )