"""官方智能体路由：普通用户只读列表/详情，平台管理员/开发者发布管理。"""

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_claims, get_db, require_permission
from app.core.errors import AppError
from app.core.permissions import Permissions
from app.modules.official_agents import service as official_agent_service
from app.modules.official_agents.schemas import (
    OfficialAgentAdminView,
    OfficialAgentCreateRequest,
    OfficialAgentRuntimeView,
    OfficialAgentUpdateRequest,
    OfficialAgentView,
)

router = APIRouter(prefix="/official-agents", tags=["official-agents"])


def _tenant_id(claims: dict) -> str:
    """取当前激活租户 ID。"""
    # 读取
    tenant_id = claims.get("tenant_id")
    # 校验
    if not tenant_id:
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户", 403)
    # 返回字符串
    return str(tenant_id)


def _user_id(claims: dict) -> str:
    """取当前登录用户 ID。"""
    # 读取
    user_id = claims.get("sub")
    # 校验
    if not user_id:
        raise AppError("USER_REQUIRED", "当前账号信息不完整", 403)
    # 返回字符串
    return str(user_id)


@router.get("/ping")
async def ping() -> dict:
    """模块健康检查。"""
    return {"module": "official-agents", "status": "ok"}


@router.get("/admin/items", response_model=list[OfficialAgentAdminView])
async def admin_list_agents(
    claims: dict = Depends(require_permission(Permissions.PLATFORM_MARKET_UPLOAD)),
    db: AsyncSession = Depends(get_db),
) -> list[OfficialAgentAdminView]:
    """平台管理员/开发者查看全部官方智能体（含已下架）。"""
    # 调服务层
    return await official_agent_service.admin_list_agents(db, tenant_id=_tenant_id(claims))


@router.post("/admin/items", response_model=OfficialAgentAdminView, status_code=201)
async def admin_create_agent(
    payload: OfficialAgentCreateRequest,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_MARKET_UPLOAD)),
    db: AsyncSession = Depends(get_db),
) -> OfficialAgentAdminView:
    """平台管理员/开发者发布官方智能体。"""
    # 调服务层创建
    return await official_agent_service.create_agent(
        db,
        tenant_id=_tenant_id(claims),
        operator_id=_user_id(claims),
        payload=payload,
    )


@router.put("/admin/items/{agent_id}", response_model=OfficialAgentAdminView)
async def admin_update_agent(
    agent_id: str,
    payload: OfficialAgentUpdateRequest,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_MARKET_UPLOAD)),
    db: AsyncSession = Depends(get_db),
) -> OfficialAgentAdminView:
    """平台管理员/开发者更新官方智能体配置或上下架状态。"""
    # 调服务层更新
    return await official_agent_service.update_agent(
        db,
        tenant_id=_tenant_id(claims),
        operator_id=_user_id(claims),
        agent_id=agent_id,
        payload=payload,
    )


@router.delete("/admin/items/{agent_id}")
async def admin_delete_agent(
    agent_id: str,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_MARKET_UPLOAD)),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """平台管理员/开发者删除官方智能体。"""
    # 调服务层删除
    await official_agent_service.delete_agent(
        db,
        tenant_id=_tenant_id(claims),
        operator_id=_user_id(claims),
        agent_id=agent_id,
    )
    # 返回成功
    return {"ok": True}


@router.get("", response_model=list[OfficialAgentView])
async def list_official_agents(
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> list[OfficialAgentView]:
    """普通用户只读查看已发布官方智能体列表（含能力订阅状态）。"""
    # 调服务层
    return await official_agent_service.list_public_agents(
        db, viewer_tenant_id=_tenant_id(claims), viewer_user_id=_user_id(claims)
    )


@router.get("/{agent_id}/runtime", response_model=OfficialAgentRuntimeView)
async def get_official_agent_runtime(
    agent_id: str,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> OfficialAgentRuntimeView:
    """阶段 27：当前用户订阅齐全后，读取官方智能体完整运行配置。"""
    # 调服务层并校验响应模型
    data = await official_agent_service.get_runtime_agent(
        db,
        agent_id=agent_id,
        viewer_tenant_id=_tenant_id(claims),
        viewer_user_id=_user_id(claims),
    )
    # 转响应模型
    return OfficialAgentRuntimeView(**data)


@router.get("/{agent_id}", response_model=OfficialAgentView)
async def get_official_agent(
    agent_id: str,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> OfficialAgentView:
    """普通用户只读查看单个已发布官方智能体详情（含能力订阅状态）。"""
    # 调服务层
    return await official_agent_service.get_public_agent(
        db,
        agent_id=agent_id,
        viewer_tenant_id=_tenant_id(claims),
        viewer_user_id=_user_id(claims),
    )