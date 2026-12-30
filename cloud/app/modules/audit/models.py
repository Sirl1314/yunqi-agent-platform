"""audit 审计日志模型：只存事件元数据，不存业务正文与敏感信息。"""

from datetime import datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import JSON, DateTime, String, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class AuditLog(Base):
    """审计日志：登录、管理操作、模型/工具/Skill 调用等事件留痕。"""

    __tablename__ = "audit_logs"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 平台级事件可无租户，所以允许为空
    tenant_id: Mapped[str | None] = mapped_column(String(36), index=True, nullable=True)
    # 匿名/失败登录可能无用户，所以允许为空
    user_id: Mapped[str | None] = mapped_column(String(36), index=True, nullable=True)
    # 动作标识，如 auth.login / auth.logout / device.register
    action: Mapped[str] = mapped_column(String(100), index=True, nullable=False)
    # 脱敏后的元数据，不落密码、令牌、业务正文
    detail: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    # 阶段 9：上一条同租户审计日志的哈希，用于串联防篡改链
    prev_hash: Mapped[str] = mapped_column(String(64), nullable=False, default="", server_default="")
    # 阶段 9：本条审计日志的 SHA-256 哈希
    entry_hash: Mapped[str] = mapped_column(String(64), nullable=False, default="", server_default="")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
