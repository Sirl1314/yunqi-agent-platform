"""llm_gateway 模型：模型渠道（平台托管 / 租户私有）与调用记录。"""

from datetime import datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import JSON, Boolean, DateTime, ForeignKey, Integer, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class LlmChannel(Base):
    """模型渠道：tenant_id 为空表示平台托管渠道，非空表示该租户私有渠道。"""

    __tablename__ = "llm_channels"

    # 渠道主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 所属租户：NULL 为平台托管（所有租户可用），非空为该租户私有渠道
    tenant_id: Mapped[str | None] = mapped_column(String(36), index=True, nullable=True)
    # 渠道名称，便于识别
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    # 供应商类型，如 openai / deepseek / ollama
    provider: Mapped[str] = mapped_column(String(50), default="", nullable=False)
    # OpenAI 兼容地址，例如 https://api.deepseek.com/v1
    base_url: Mapped[str] = mapped_column(String(500), nullable=False)
    # 加密后的 API Key（Fernet 密文，不落明文，也不下发桌面端）
    api_key_encrypted: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 该渠道支持的模型 ID 列表，如 ["deepseek-chat", "deepseek-reasoner"]
    models_json: Mapped[list[str]] = mapped_column(JSON, default=list, nullable=False)
    # 同优先级渠道的权重，越大越优先
    weight: Mapped[int] = mapped_column(Integer, default=100, nullable=False)
    # 状态：active 可用 / disabled 停用
    status: Mapped[str] = mapped_column(String(20), default="active", index=True, nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 更新时间，渠道变更时自动刷新
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class TenantLlmSetting(Base):
    """租户级云端模型配置：覆盖试用额度等租户可调参数。"""

    __tablename__ = "tenant_llm_settings"

    # 租户主键，同时作为外键级联删除依据
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), primary_key=True
    )
    # 试用额度（token）；NULL 表示沿用云端环境默认值
    trial_token_quota: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # 最近更新时间
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class LlmCall(Base):
    """模型调用记录：每次经网关的调用记一条，用于计量、对账与排障，不存对话正文。"""

    __tablename__ = "llm_calls"

    # 调用记录主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 所属租户，租户级表查询强制带 tenant_id
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 发起调用的用户
    user_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("users.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 设备标识，可空
    device_id: Mapped[str | None] = mapped_column(String(200), nullable=True)
    # 命中的渠道 ID，可空（渠道删除后仍保留调用记录）
    channel_id: Mapped[str | None] = mapped_column(String(36), index=True, nullable=True)
    # 请求的模型 ID
    model: Mapped[str] = mapped_column(String(120), index=True, nullable=False)
    # 调用状态：success / error
    status: Mapped[str] = mapped_column(String(20), default="success", index=True, nullable=False)
    # 失败时的错误码，成功为空
    error_code: Mapped[str | None] = mapped_column(String(60), nullable=True)
    # 是否流式调用
    streamed: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # 输入 token 数
    prompt_tokens: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 输出 token 数
    completion_tokens: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 总 token 数
    total_tokens: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 本次消耗的额度（与 usage_ledger.amount 同单位：1 token = 1 额度）
    cost: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 调用耗时（毫秒）
    latency_ms: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 调用时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), index=True, nullable=False
    )