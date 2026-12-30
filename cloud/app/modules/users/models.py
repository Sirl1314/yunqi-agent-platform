"""用户模型：属于某个租户，用手机号或邮箱登录。"""

from datetime import datetime
from uuid import uuid4

from sqlalchemy import Boolean, DateTime, ForeignKey, String, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class User(Base):
    __tablename__ = "users"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 邮箱可作为登录标识，纯手机号用户可为空；唯一约束允许多个 NULL
    email: Mapped[str | None] = mapped_column(String(320), unique=True, index=True, nullable=True)
    # 手机号作为登录标识之一，可为空（纯邮箱用户没有）；唯一约束允许多个 NULL
    phone: Mapped[str | None] = mapped_column(String(20), unique=True, index=True, nullable=True)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    name: Mapped[str] = mapped_column(String(100), default="")
    status: Mapped[str] = mapped_column(String(20), default="active")
    # 阶段 20E：MFA TOTP 密钥密文（Fernet 加密存储，未绑定为空）
    mfa_secret_encrypted: Mapped[str | None] = mapped_column(String(512), nullable=True)
    # 阶段 20E：MFA 是否已启用（启用后密码登录必须二次验证）
    mfa_enabled: Mapped[bool] = mapped_column(default=False, nullable=False)
    # 阶段 20E：外部目录同步标识（SCIM externalId），用于幂等映射；唯一约束允许多个 NULL
    external_id: Mapped[str | None] = mapped_column(String(128), unique=True, index=True, nullable=True)
    # 阶段 21G：管理员建号默认置位，首次登录强制改密（21G-2 实现改密流程）
    must_change_password: Mapped[bool] = mapped_column(default=False, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 阶段 80：软删除时间（为空表示未删除；删除后默认列表隐藏，可恢复）
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
