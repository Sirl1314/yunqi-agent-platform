"""llm_gateway 路由：OpenAI 兼容代理、模型列表与租户渠道管理。"""

from typing import Any

from fastapi import APIRouter, Body, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_claims, get_db, require_permission
from app.core.errors import AppError
from app.core.permissions import Permissions
from app.modules.llm_gateway import service as llm_service
# 阶段 21H：创建渠道前判断当前租户是否平台租户（官方渠道全平台可见）
from app.modules.tenants import repository as tenants_repository
from app.modules.llm_gateway.schemas import (
    LlmChannelCreate,
    LlmChannelUpdate,
    LlmChannelView,
    LlmModelDiscoverRequest,
    LlmModelDiscoverView,
    LlmTenantSettingsUpdate,
    LlmTenantSettingsView,
)

router = APIRouter(prefix="/llm", tags=["llm_gateway"])


def _tenant_id(claims: dict[str, Any]) -> str:
    """从 claims 取租户 ID，缺失直接拒绝。"""
    # 租户是渠道归属与模型列表的边界
    tenant_id = claims.get("tenant_id")
    # 没有租户不允许操作
    if not tenant_id:
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户", 403)
    # 返回字符串
    return str(tenant_id)


async def _is_platform_tenant(db: AsyncSession, tenant_id: str) -> bool:
    """查询租户是否平台租户；查不到按 False 处理。"""
    # 按 ID 查租户
    tenant = await tenants_repository.get_tenant_by_id(db, tenant_id)
    # 返回平台标记
    return bool(tenant and tenant.is_platform)


@router.get("/ping")
async def ping() -> dict:
    """模块健康检查。"""
    return {"module": "llm_gateway", "status": "ok"}


@router.get("/v1/models")
async def list_models(
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """OpenAI 兼容模型列表：返回当前租户可用模型，桌面云端网关用它拉模型。"""
    # 交给服务层按租户过滤
    return await llm_service.list_models(db, claims)


@router.post("/v1/chat/completions")
async def chat_completions(
    payload: dict[str, Any] = Body(...),
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """OpenAI 兼容对话补全：校验登录、按模型选渠道、校验额度、转发上游并记账。"""
    # 请求体整体透传给上游，由服务层做必填校验与额度/渠道判断
    return await llm_service.chat_completions(db, claims, payload)


@router.get("/settings", response_model=LlmTenantSettingsView)
async def get_llm_settings(
    claims: dict = Depends(require_permission(Permissions.MODEL_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> LlmTenantSettingsView:
    """读取当前租户的云端模型配置，管理员专用。"""
    # 只读本租户配置
    return await llm_service.get_tenant_settings(db, tenant_id=_tenant_id(claims))


@router.patch("/settings", response_model=LlmTenantSettingsView)
async def update_llm_settings(
    payload: LlmTenantSettingsUpdate,
    claims: dict = Depends(require_permission(Permissions.MODEL_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> LlmTenantSettingsView:
    """管理员手动设置当前租户的试用额度。"""
    # 写配置并同步试用流水
    return await llm_service.update_tenant_settings(
        db,
        tenant_id=_tenant_id(claims),
        user_id=str(claims.get("sub") or ""),
        payload=payload,
    )


@router.get("/channels", response_model=list[LlmChannelView])
async def list_channels(
    claims: dict = Depends(require_permission(Permissions.MODEL_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> list[LlmChannelView]:
    """列出当前租户可见的模型渠道（平台托管只读 + 本租户私有）。"""
    # 租户隔离查询
    return await llm_service.list_channels(db, tenant_id=_tenant_id(claims))


@router.post("/channels", response_model=LlmChannelView)
async def create_channel(
    payload: LlmChannelCreate,
    claims: dict = Depends(require_permission(Permissions.MODEL_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> LlmChannelView:
    """新增模型渠道：平台租户管理员建官方托管渠道（全平台可见），普通租户建私有渠道。"""
    # 当前租户 ID
    tenant_id = _tenant_id(claims)
    # 查询当前租户是否平台租户（阶段 21H：平台租户的渠道对所有客户租户可见）
    is_platform = await _is_platform_tenant(db, tenant_id)
    # 平台租户建渠道时绑定为官方托管渠道
    return await llm_service.create_channel(
        db, tenant_id=tenant_id, payload=payload, is_platform=is_platform
    )


@router.post("/channels/discover-models", response_model=LlmModelDiscoverView)
async def discover_channel_models(
    payload: LlmModelDiscoverRequest,
    claims: dict = Depends(require_permission(Permissions.MODEL_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> LlmModelDiscoverView:
    """管理员自动拉取上游 OpenAI 兼容 /models 列表，用于回填渠道模型 ID。"""
    # 当前租户 ID
    tenant_id = _tenant_id(claims)
    # 平台租户可复用官方渠道已保存的 Key
    is_platform = await _is_platform_tenant(db, tenant_id)
    # 服务层负责复用已保存 Key 与解析上游返回
    return await llm_service.discover_models(
        db,
        tenant_id=tenant_id,
        payload=payload,
        is_platform=is_platform,
    )


@router.patch("/channels/{channel_id}", response_model=LlmChannelView)
async def update_channel(
    channel_id: str,
    payload: LlmChannelUpdate,
    claims: dict = Depends(require_permission(Permissions.MODEL_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> LlmChannelView:
    """更新模型渠道：平台托管渠道只有平台租户管理员可改，普通租户只读。"""
    # 当前租户 ID
    tenant_id = _tenant_id(claims)
    # 平台租户可改官方渠道
    is_platform = await _is_platform_tenant(db, tenant_id)
    # 服务层校验归属
    return await llm_service.update_channel(
        db, tenant_id=tenant_id, channel_id=channel_id, payload=payload, is_platform=is_platform
    )


@router.delete("/channels/{channel_id}")
async def delete_channel(
    channel_id: str,
    claims: dict = Depends(require_permission(Permissions.MODEL_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """删除模型渠道：平台托管渠道只有平台租户管理员可删。"""
    # 当前租户 ID
    tenant_id = _tenant_id(claims)
    # 平台租户可删官方渠道
    is_platform = await _is_platform_tenant(db, tenant_id)
    # 服务层校验归属
    await llm_service.delete_channel(db, tenant_id=tenant_id, channel_id=channel_id, is_platform=is_platform)
    # 返回删除结果
    return {"ok": True}