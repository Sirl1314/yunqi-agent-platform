"""租户模型：平台的核心隔离单元。"""

from datetime import datetime
from uuid import uuid4

from sqlalchemy import Boolean, DateTime, ForeignKey, String, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class Tenant(Base):
    __tablename__ = "tenants"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    name: Mapped[str] = mapped_column(String(200))
    slug: Mapped[str] = mapped_column(String(100), unique=True, index=True)
    # 状态：active 正常 / trial 试用 / suspended 已停用（停用后全员禁止登录调用）
    status: Mapped[str] = mapped_column(String(20), default="active")
    plan: Mapped[str] = mapped_column(String(50), default="trial")
    # 阶段 21G：平台方自用租户标记（platform.* 权限只属于该租户账号）
    is_platform: Mapped[bool] = mapped_column(default=False, nullable=False)
    # 阶段 21G：商务联系人（平台开客户时录入，客户自助注册为空）
    contact_name: Mapped[str | None] = mapped_column(String(100), nullable=True)
    contact_phone: Mapped[str | None] = mapped_column(String(20), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 阶段 80：软删除时间（为空表示未删除；删除后默认列表隐藏，可恢复）
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class TenantMembership(Base):
    """阶段 21B：租户成员关系——一个账号可以属于多个租户，每个租户内独立角色。

    status：pending = 管理员已邀请、被邀者未接受；active = 已加入。
    同一用户在同一个租户只有一条记录（唯一约束）。
    """

    __tablename__ = "tenant_memberships"
    __table_args__ = (UniqueConstraint("user_id", "tenant_id", name="uq_membership_user_tenant"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    user_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("users.id", ondelete="CASCADE"), index=True, nullable=False
    )
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 该租户内的固定角色：管理员 / 用户
    role: Mapped[str] = mapped_column(String(20), nullable=False)
    # pending = 邀请待接受；active = 已加入
    status: Mapped[str] = mapped_column(String(20), default="pending", nullable=False)
    # 邀请人用户 ID（注册自建租户时为空）
    invited_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 接受邀请时间（pending 时为空）
    joined_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
