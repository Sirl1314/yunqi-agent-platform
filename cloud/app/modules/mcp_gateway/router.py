"""mcp_gateway 路由：租户管理接口与 Streamable HTTP JSON-RPC 代理端点。"""

from typing import Any

from fastapi import APIRouter, Body, Depends, Header, Query, Response
from fastapi.responses import JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_claims, get_db, require_permission
from app.core.errors import AppError
from app.core.permissions import Permissions
from app.modules.mcp_gateway import service as mcp_service
from app.modules.mcp_gateway.schemas import (
    McpGrantCreate,
    McpGrantUpdate,
    McpGrantView,
    McpServerCreate,
    McpServerUpdate,
    McpServerView,
    McpToolCallView,
)

router = APIRouter(prefix="/mcp-gateway", tags=["mcp_gateway"])


def _tenant_id(claims: dict[str, Any]) -> str:
    """从 claims 取租户 ID，缺失直接拒绝。"""
    # 租户是 MCP 授权与服务器归属的核心边界
    tenant_id = claims.get("tenant_id")
    # 没有租户不允许操作
    if not tenant_id:
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户", 403)
    # 返回字符串
    return str(tenant_id)


@router.get("/ping")
async def ping() -> dict:
    """模块健康检查。"""
    return {"module": "mcp_gateway", "status": "ok"}


@router.get("/servers", response_model=list[McpServerView])
async def list_servers(
    claims: dict = Depends(require_permission(Permissions.MCP_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> list[McpServerView]:
    """列出当前租户可见的 MCP 服务器（平台托管 + 租户私有）。"""
    # 只返回当前租户可见范围
    return await mcp_service.list_servers(db, tenant_id=_tenant_id(claims))


@router.post("/servers", response_model=McpServerView)
async def create_server(
    payload: McpServerCreate,
    claims: dict = Depends(require_permission(Permissions.MCP_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> McpServerView:
    """新增租户私有 MCP 服务器。"""
    # tenant_id 强制取 token 内租户，防止越权给别的租户建服务器
    return await mcp_service.create_server(db, tenant_id=_tenant_id(claims), payload=payload)


@router.patch("/servers/{server_id}", response_model=McpServerView)
async def update_server(
    server_id: str,
    payload: McpServerUpdate,
    claims: dict = Depends(require_permission(Permissions.MCP_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> McpServerView:
    """更新租户私有 MCP 服务器；平台托管服务器只读。"""
    # 服务层校验归属
    return await mcp_service.update_server(
        db, tenant_id=_tenant_id(claims), server_id=server_id, payload=payload
    )


@router.delete("/servers/{server_id}")
async def delete_server(
    server_id: str,
    claims: dict = Depends(require_permission(Permissions.MCP_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """删除租户私有 MCP 服务器。"""
    # 服务层校验归属
    await mcp_service.delete_server(db, tenant_id=_tenant_id(claims), server_id=server_id)
    # 返回删除结果
    return {"ok": True}


@router.get("/grants", response_model=list[McpGrantView])
async def list_grants(
    claims: dict = Depends(require_permission(Permissions.MCP_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> list[McpGrantView]:
    """列出当前租户的 MCP 授权。"""
    # 租户隔离查询
    return await mcp_service.list_grants(db, tenant_id=_tenant_id(claims))


@router.post("/grants", response_model=McpGrantView)
async def create_grant(
    payload: McpGrantCreate,
    claims: dict = Depends(require_permission(Permissions.MCP_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> McpGrantView:
    """为当前租户授权某个 MCP 服务器。"""
    # tenant_id 强制取 token 内租户
    return await mcp_service.create_grant(db, tenant_id=_tenant_id(claims), payload=payload)


@router.patch("/grants/{grant_id}", response_model=McpGrantView)
async def update_grant(
    grant_id: str,
    payload: McpGrantUpdate,
    claims: dict = Depends(require_permission(Permissions.MCP_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> McpGrantView:
    """更新当前租户的 MCP 授权。"""
    # 服务层按租户 + 授权 ID 校验归属
    return await mcp_service.update_grant(
        db, tenant_id=_tenant_id(claims), grant_id=grant_id, payload=payload
    )


@router.delete("/grants/{grant_id}")
async def delete_grant(
    grant_id: str,
    claims: dict = Depends(require_permission(Permissions.MCP_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """删除当前租户的 MCP 授权。"""
    # 服务层按租户 + 授权 ID 校验归属
    await mcp_service.delete_grant(db, tenant_id=_tenant_id(claims), grant_id=grant_id)
    # 返回删除结果
    return {"ok": True}


@router.get("/calls", response_model=list[McpToolCallView])
async def list_calls(
    limit: int = Query(default=50, ge=1, le=200),
    claims: dict = Depends(require_permission(Permissions.MCP_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> list[McpToolCallView]:
    """列出当前租户最近的 MCP 工具调用记录。"""
    # 查询租户隔离的调用记录
    calls = await mcp_service.list_tool_calls(db, tenant_id=_tenant_id(claims), limit=limit)
    # 转视图
    return [McpToolCallView.model_validate(item) for item in calls]


@router.post("/servers/{server_id}/mcp")
async def proxy_mcp(
    server_id: str,
    payload: Any = Body(...),
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
    mcp_session_id: str | None = Header(default=None, alias="Mcp-Session-Id"),
    mcp_protocol_version: str | None = Header(default=None, alias="MCP-Protocol-Version"),
    accept: str | None = Header(default=None, alias="Accept"),
) -> Response:
    """Streamable HTTP JSON-RPC 代理端点：校验平台 Token、订阅、额度并转发到上游 MCP。"""
    # 交给服务层完成鉴权、会话、白名单、限流、计量与审计
    status_code, content, headers = await mcp_service.handle_rpc(
        db,
        claims,
        server_id,
        payload,
        session_id=mcp_session_id,
        protocol_version=mcp_protocol_version,
        accept=accept,
    )
    # 无响应体的通知返回空响应
    if content is None:
        return Response(status_code=status_code, headers=headers)
    # 返回 JSON-RPC 响应与协议头
    return JSONResponse(content=content, status_code=status_code, headers=headers)