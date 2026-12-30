"""官方智能体 SQLAlchemy 模型：平台管理员/开发者发布，普通用户只读使用。"""

from datetime import datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import JSON, DateTime, Float, ForeignKey, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class OfficialAgent(Base):
    """官方智能体配置：存云端，桌面端只读拉取并材质化为受保护的本机运行配置。"""

    __tablename__ = "official_agents"

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 所属平台租户
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 显示名称
    name: Mapped[str] = mapped_column(String(80), nullable=False)
    # 图标（emoji 或短文本）
    icon: Mapped[str] = mapped_column(String(16), default="🤖", nullable=False)
    # 简介
    description: Mapped[str] = mapped_column(String(200), default="", nullable=False)
    # 系统提示词（仅管理端与运行材质化使用，普通用户只返回摘要）
    system_prompt: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 默认模型 ID（为空表示跟随用户当前模型）
    model_id: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    # 默认模型显示名快照
    model_name: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    # 采样温度
    temperature: Mapped[float] = mapped_column(Float, default=0.7, nullable=False)
    # 引用的官方 MCP 条目 ID 列表
    mcp_item_ids: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 引用的官方 Skill 条目 ID 列表
    skill_item_ids: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 能力与使用说明（普通用户可见）
    capability_notes: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 状态：published 已发布 / offline 已下架
    status: Mapped[str] = mapped_column(String(20), default="published", index=True, nullable=False)
    # 创建人
    created_by: Mapped[str] = mapped_column(String(36), nullable=False)
    # 最近修改人
    updated_by: Mapped[str] = mapped_column(String(36), default="", nullable=False)
    # 最近一次发布时间（首次发布或编辑后继续发布都会刷新）
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 更新时间
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )