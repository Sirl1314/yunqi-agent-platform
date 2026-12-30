"""mcp_market 路由：市场浏览、管理员官方上传、社区发布与审核闭环。"""

from typing import Any

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_claims, get_db, require_permission
from app.core.errors import AppError
from app.core.permissions import ROLE_ADMIN, Permissions
from app.modules.auth import repository as auth_repo
from app.modules.mcp_market import service as mcp_market_service
from app.modules.mcp_market.models import McpMarketItem
from app.modules.mcp_market.schemas import (
    MarketReviewRequest,
    McpMarketDeleteResult,
    McpMarketItemCreate,
    McpMarketItemView,
)

router = APIRouter(prefix="/market/mcp", tags=["mcp_market"])


def _tenant_id(claims: dict[str, Any]) -> str:
    """从 claims 取租户 ID，缺失直接拒绝。"""
    # 市场条目按租户隔离
    tenant_id = claims.get("tenant_id")
    if not tenant_id:
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户", 403)
    return str(tenant_id)


async def _build_view(db: AsyncSession, item: McpMarketItem, users_by_id: dict[str, Any]) -> McpMarketItemView:
    """阶段 21G：组装条目视图并补上传者署名（开发者账号名）。"""
    # 从模型转视图
    view = McpMarketItemView.model_validate(item)
    # 按 created_by 查上传者
    uploader = users_by_id.get(item.created_by)
    if uploader is not None:
        # 补显示名与登录账号
        view.uploader_name = uploader.name
        view.uploader_account = uploader.email or uploader.phone or ""
    return view


async def _build_views(db: AsyncSession, items: list[McpMarketItem]) -> list[McpMarketItemView]:
    """批量组装视图：一次查询补齐全部上传者，避免 N+1。"""
    # 收集全部上传者 ID
    creator_ids = {item.created_by for item in items}
    # 批量查用户
    users_by_id = {user.id: user for user in await auth_repo.list_users_by_ids(db, creator_ids)}
    # 逐条组装
    return [await _build_view(db, item, users_by_id) for item in items]


@router.get("/ping")
async def ping() -> dict:
    return {"module": "mcp_market", "status": "ok"}


@router.get("/items", response_model=list[McpMarketItemView])
async def list_items(
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> list[McpMarketItemView]:
    """列出市场条目：管理员看全部，普通账号看已上架 + 本人发布。"""
    # 按角色判断管理员
    is_admin = claims.get("role") == ROLE_ADMIN
    # 按租户 + 可见规则过滤
    items = await mcp_market_service.list_items(
        db, tenant_id=_tenant_id(claims), viewer_id=str(claims["sub"]), is_admin=is_admin
    )
    # 批量补上传者署名后返回
    return await _build_views(db, items)


@router.post("/items", response_model=McpMarketItemView, status_code=201)
async def upload_item(
    payload: McpMarketItemCreate,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_MARKET_UPLOAD)),
    db: AsyncSession = Depends(get_db),
) -> McpMarketItemView:
    """平台管理员/开发者上传官方 MCP 条目（校验 platform.market.upload），直接上架并全平台可见。"""
    # 权限依赖已校验管理员身份，这里按租户与用户落库
    item = await mcp_market_service.create_item(
        db,
        tenant_id=_tenant_id(claims),
        user_id=str(claims["sub"]),
        payload=payload,
    )
    # 单条补上传者署名（上传者就是当前用户）
    return (await _build_views(db, [item]))[0]


@router.post("/items/publish", response_model=McpMarketItemView, status_code=201)
async def publish_item(
    payload: McpMarketItemCreate,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> McpMarketItemView:
    """普通用户发布 MCP：登录即可提交，状态 pending 待管理员审核。"""
    # 社区发布走审核流程
    item = await mcp_market_service.publish_item(
        db,
        tenant_id=_tenant_id(claims),
        user_id=str(claims["sub"]),
        payload=payload,
    )
    # 补上传者署名
    return (await _build_views(db, [item]))[0]


@router.post("/items/{item_id}/review", response_model=McpMarketItemView)
async def review_item(
    item_id: str,
    payload: MarketReviewRequest,
    claims: dict = Depends(require_permission(Permissions.MCP_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> McpMarketItemView:
    """管理员审核社区发布：approve 上架 / reject 驳回（必须带原因）。"""
    # 调用审核服务
    item = await mcp_market_service.review_item(
        db,
        tenant_id=_tenant_id(claims),
        reviewer_id=str(claims["sub"]),
        item_id=item_id,
        action=payload.action,
        note=payload.note,
    )
    # 补上传者署名
    return (await _build_views(db, [item]))[0]


@router.delete("/items/{item_id}", response_model=McpMarketDeleteResult)
async def delete_item(
    item_id: str,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_MARKET_UPLOAD)),
    db: AsyncSession = Depends(get_db),
) -> McpMarketDeleteResult:
    """平台管理员/开发者删除官方 MCP 条目，并自动取消该条目所有未结束订阅。"""
    # 复用官方内容管理权限，客户租户管理员无法调用
    return await mcp_market_service.delete_item(
        db,
        tenant_id=_tenant_id(claims),
        user_id=str(claims["sub"]),
        item_id=item_id,
    )