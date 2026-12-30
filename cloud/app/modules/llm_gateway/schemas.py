"""llm_gateway Pydantic 请求与响应模型。"""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, field_validator

# 渠道状态只能是启用或停用
ChannelStatusLiteral = Literal["active", "disabled"]


def _check_base_url(value: str) -> str:
    """校验渠道地址必须是 http/https 绝对地址。"""
    # 去首尾空格
    url = value.strip()
    # 只接受 http/https
    if not url.startswith(("http://", "https://")):
        raise ValueError("base_url 必须以 http:// 或 https:// 开头")
    # 返回规范化结果
    return url


def _clean_models(value: list[str]) -> list[str]:
    """清洗模型列表：去空格、去重并保持顺序，至少保留一个。"""
    # 结果列表
    cleaned: list[str] = []
    # 逐个处理
    for item in value:
        # 去空格
        model = item.strip()
        # 跳过空值
        if model and model not in cleaned:
            cleaned.append(model)
    # 至少一个模型
    if not cleaned:
        raise ValueError("models 至少包含一个模型 ID")
    # 返回清洗结果
    return cleaned


class LlmChannelCreate(BaseModel):
    """新增租户私有模型渠道。"""

    # 渠道名称
    name: str = Field(min_length=1, max_length=100)
    # 供应商类型，例如 openai-compatible / deepseek
    provider: str = Field(default="", max_length=50)
    # OpenAI 兼容根地址
    base_url: str = Field(min_length=8, max_length=500)
    # 上游 API Key，明文只用于服务端加密落库，不回显
    api_key: str = Field(default="", max_length=4000)
    # 支持的模型 ID 列表
    models: list[str] = Field(min_length=1)
    # 权重，越大越优先
    weight: int = Field(default=100, ge=0, le=10000)
    # 状态
    status: ChannelStatusLiteral = "active"

    @field_validator("base_url")
    @classmethod
    def validate_base_url(cls, value: str) -> str:
        """校验根地址协议。"""
        # 复用统一校验
        return _check_base_url(value)

    @field_validator("models")
    @classmethod
    def validate_models(cls, value: list[str]) -> list[str]:
        """清洗模型列表。"""
        # 复用统一清洗
        return _clean_models(value)


class LlmChannelUpdate(BaseModel):
    """更新租户私有模型渠道；未传字段保持原值。"""

    # 渠道名称
    name: str | None = Field(default=None, min_length=1, max_length=100)
    # 供应商类型
    provider: str | None = Field(default=None, max_length=50)
    # 根地址
    base_url: str | None = Field(default=None, min_length=8, max_length=500)
    # 新 API Key；留空表示保留原值
    api_key: str | None = Field(default=None, max_length=4000)
    # 是否清空已有 API Key
    clear_api_key: bool = False
    # 支持的模型 ID 列表
    models: list[str] | None = None
    # 权重
    weight: int | None = Field(default=None, ge=0, le=10000)
    # 状态
    status: ChannelStatusLiteral | None = None

    @field_validator("base_url")
    @classmethod
    def validate_base_url(cls, value: str | None) -> str | None:
        """校验根地址协议。"""
        # 未传时不校验
        if value is None:
            return value
        # 复用统一校验
        return _check_base_url(value)

    @field_validator("models")
    @classmethod
    def validate_models(cls, value: list[str] | None) -> list[str] | None:
        """清洗模型列表。"""
        # 未传时不校验
        if value is None:
            return value
        # 复用统一清洗
        return _clean_models(value)


class LlmChannelView(BaseModel):
    """模型渠道对外视图：不返回 API Key 明文。"""

    # 渠道 ID
    id: str
    # 所属租户；平台托管为 None
    tenant_id: str | None
    # 可见范围标记：platform / tenant
    scope: str
    # 渠道名称
    name: str
    # 供应商类型
    provider: str
    # 根地址
    base_url: str
    # 是否配置了 API Key
    has_api_key: bool
    # 支持的模型 ID 列表
    models: list[str]
    # 权重
    weight: int
    # 状态
    status: str
    # 创建时间
    created_at: datetime
    # 更新时间
    updated_at: datetime


class LlmTenantSettingsView(BaseModel):
    """租户级云端模型配置视图。"""

    # 当前租户 ID
    tenant_id: str
    # 当前生效的试用额度（token）
    trial_token_quota: int
    # 环境首次默认配置值（用于界面提示来源）
    default_trial_token_quota: int
    # 是否由管理员在当前租户内手动覆盖
    is_custom: bool


class LlmTenantSettingsUpdate(BaseModel):
    """管理员手动修改租户级云端模型配置。"""

    # 试用额度至少 1 token，最大 10 亿防止整数溢出
    trial_token_quota: int = Field(ge=1, le=1_000_000_000)


class LlmModelDiscoverRequest(BaseModel):
    """管理员自动拉取上游模型列表的请求体。"""

    # 上游 OpenAI 兼容根地址
    base_url: str = Field(min_length=8, max_length=500)
    # 本次临时填写的 API Key；为空时尝试复用 channel_id 对应渠道已保存的 Key
    api_key: str = Field(default="", max_length=4000)
    # 编辑已有租户私有渠道时传入，用于复用云端加密保存的 Key
    channel_id: str | None = Field(default=None, max_length=64)

    @field_validator("base_url")
    @classmethod
    def validate_base_url(cls, value: str) -> str:
        """校验根地址协议。"""
        # 复用统一校验，只允许 http/https
        return _check_base_url(value)


class LlmModelDiscoverView(BaseModel):
    """自动拉取模型列表的结果视图。"""

    # 实际请求的 /models 地址（不含任何鉴权信息）
    endpoint: str
    # 解析去重后的模型 ID 列表
    models: list[str]