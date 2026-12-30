"""mcp_gateway 业务规则：服务器/授权管理、鉴权、凭证注入、限流、转发与审计。"""

import json
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import uuid4

import httpx
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.crypto import decrypt_secret, encrypt_secret
from app.core.errors import AppError
from app.modules.audit import service as audit_service
from app.modules.mcp_gateway import repository as mcp_repo
from app.modules.mcp_gateway.models import McpGrant, McpServer, McpToolCall
from app.modules.mcp_gateway.schemas import (
    McpGrantCreate,
    McpGrantUpdate,
    McpGrantView,
    McpServerCreate,
    McpServerUpdate,
    McpServerView,
)
# 阶段 45：工具调用时签发旧 SaaS 短期委托令牌
from app.modules.saas_bridge import service as saas_bridge_service

# HTTP 客户端工厂类型：测试可注入 httpx.MockTransport 构造的客户端
ClientFactory = Callable[[], httpx.AsyncClient]

# 网关会话默认有效期（秒）
SESSION_TTL_SECONDS = 3600

# 需要拦截并计量的工具调用方法
METHOD_TOOLS_LIST = "tools/list"
METHOD_TOOLS_CALL = "tools/call"
METHOD_INITIALIZE = "initialize"


def default_client_factory() -> httpx.AsyncClient:
    """创建默认上游客户端：连接超时 10 秒，读超时取配置值。"""
    # 上游 MCP 可能耗时较长，但不应无限等待
    timeout = httpx.Timeout(
        connect=10.0,
        read=float(settings.mcp_upstream_timeout_seconds),
        write=30.0,
        pool=10.0,
    )
    # 返回异步客户端
    return httpx.AsyncClient(timeout=timeout)


@dataclass
class GatewaySession:
    """网关会话：把客户端持有的 Mcp-Session-Id 映射到上游会话与租户身份。"""

    # 所属租户
    tenant_id: str
    # 发起用户
    user_id: str
    # 目标服务器
    server_id: str
    # 上游返回的会话 ID，可能为空
    upstream_session_id: str | None
    # 过期时间戳（秒）
    expires_at: float


# 阶段 9：网关会话与限流计数已全部落库（mcp_gateway_sessions / mcp_rate_buckets），
# 多实例共享同一份数据库状态，进程重启后客户端会话仍可按有效期续接。
# 保留 reset_gateway_state 兼容旧测试夹具，该函数不再持有进程内状态。
def reset_gateway_state() -> None:
    """兼容旧测试夹具：当前会话与限流都在数据库，无需清理进程内字典。"""
    # 阶段 9 后无进程内状态可清理
    return None


def _ensure_aware(dt: datetime) -> datetime:
    """SQLite 读回的 datetime 是 naive，归一化为 UTC aware，保证与 PG 行为一致。"""
    # naive 时间补 UTC 时区
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt


def _require_identity(claims: dict[str, Any]) -> tuple[str, str]:
    """从 token claims 取租户与用户，缺任一直接拒绝。"""
    # 取租户与用户
    tenant_id = claims.get("tenant_id")
    user_id = claims.get("sub")
    # 缺少身份信息不允许访问网关
    if not tenant_id or not user_id:
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户或用户", 403)
    # 返回身份二元组
    return str(tenant_id), str(user_id)


def _server_view(server: McpServer) -> McpServerView:
    """ORM 服务器对象转对外视图，不暴露凭证明文。"""
    # 组装视图
    return McpServerView(
        id=server.id,
        tenant_id=server.tenant_id,
        scope="platform" if server.tenant_id is None else "tenant",
        name=server.name,
        description=server.description,
        transport=server.transport,
        upstream_url=server.upstream_url,
        auth_header=server.auth_header,
        has_credential=bool(server.credential_encrypted),
        tools=server.tools_json,
        status=server.status,
        created_at=server.created_at,
        updated_at=server.updated_at,
    )


def _grant_view(grant: McpGrant, server_name: str) -> McpGrantView:
    """ORM 授权对象转对外视图。"""
    # 组装视图
    return McpGrantView(
        id=grant.id,
        tenant_id=grant.tenant_id,
        server_id=grant.server_id,
        server_name=server_name,
        status=grant.status,
        allowed_tools=grant.allowed_tools_json,
        monthly_call_quota=grant.monthly_call_quota,
        expires_at=grant.expires_at,
        created_at=grant.created_at,
        updated_at=grant.updated_at,
    )


async def list_servers(db: AsyncSession, *, tenant_id: str) -> list[McpServerView]:
    """列出当前租户可见的 MCP 服务器。"""
    # 查平台托管 + 本租户私有
    servers = await mcp_repo.list_visible_servers(db, tenant_id=tenant_id)
    # 转视图返回
    return [_server_view(item) for item in servers]


async def create_server(
    db: AsyncSession, *, tenant_id: str, payload: McpServerCreate
) -> McpServerView:
    """新增租户私有 MCP 服务器，凭证加密落库。"""
    # 凭证非空时加密
    encrypted = encrypt_secret(payload.credential) if payload.credential else ""
    # 写库
    server = await mcp_repo.create_server(
        db,
        tenant_id=tenant_id,
        name=payload.name.strip(),
        description=payload.description.strip(),
        transport=payload.transport,
        upstream_url=payload.upstream_url.strip(),
        auth_header=payload.auth_header.strip(),
        credential_encrypted=encrypted,
        tools_json=payload.tools,
        status=payload.status,
    )
    # 审计服务器变更，不记凭证明文
    await audit_service.record(
        db,
        action="mcp.server.created",
        tenant_id=tenant_id,
        detail={"server_id": server.id, "name": server.name, "upstream_url": server.upstream_url},
    )
    # 返回视图
    return _server_view(server)


async def update_server(
    db: AsyncSession, *, tenant_id: str, server_id: str, payload: McpServerUpdate
) -> McpServerView:
    """更新租户私有 MCP 服务器；平台托管服务器不可由租户修改。"""
    # 查可见服务器
    server = await mcp_repo.get_visible_server(db, tenant_id=tenant_id, server_id=server_id)
    # 不存在按 404 处理
    if server is None:
        raise AppError("MCP_SERVER_NOT_FOUND", "MCP 服务器不存在", 404)
    # 平台托管服务器只读
    if server.tenant_id != tenant_id:
        raise AppError("MCP_SERVER_READONLY", "平台托管 MCP 服务器不能由租户修改", 403)
    # 只处理显式传入的字段
    fields = payload.model_fields_set
    # 逐项覆盖
    if "name" in fields and payload.name is not None:
        server.name = payload.name.strip()
    if "description" in fields and payload.description is not None:
        server.description = payload.description.strip()
    if "transport" in fields and payload.transport is not None:
        server.transport = payload.transport
    if "upstream_url" in fields and payload.upstream_url is not None:
        server.upstream_url = payload.upstream_url.strip()
    if "auth_header" in fields and payload.auth_header is not None:
        server.auth_header = payload.auth_header.strip()
    if "tools" in fields:
        server.tools_json = payload.tools
    if "status" in fields and payload.status is not None:
        server.status = payload.status
    # 凭证：显式清空优先，其次填入新值
    if payload.clear_credential:
        server.credential_encrypted = ""
    elif payload.credential:
        server.credential_encrypted = encrypt_secret(payload.credential)
    # flush 更新
    await db.flush()
    # 刷新服务端生成的 updated_at，避免异步会话里同步访问过期属性报错
    await db.refresh(server)
    # 审计更新
    await audit_service.record(
        db,
        action="mcp.server.updated",
        tenant_id=tenant_id,
        detail={"server_id": server.id, "name": server.name, "status": server.status},
    )
    # 返回最新视图
    return _server_view(server)


async def delete_server(db: AsyncSession, *, tenant_id: str, server_id: str) -> None:
    """删除租户私有 MCP 服务器。"""
    # 查可见服务器
    server = await mcp_repo.get_visible_server(db, tenant_id=tenant_id, server_id=server_id)
    # 不存在按 404 处理
    if server is None:
        raise AppError("MCP_SERVER_NOT_FOUND", "MCP 服务器不存在", 404)
    # 平台托管服务器不能删
    if server.tenant_id != tenant_id:
        raise AppError("MCP_SERVER_READONLY", "平台托管 MCP 服务器不能由租户删除", 403)
    # 删除
    await mcp_repo.delete_server(db, server)
    # 审计删除
    await audit_service.record(
        db,
        action="mcp.server.deleted",
        tenant_id=tenant_id,
        detail={"server_id": server_id, "name": server.name},
    )


async def list_grants(db: AsyncSession, *, tenant_id: str) -> list[McpGrantView]:
    """列出当前租户的 MCP 授权。"""
    # 查租户授权
    grants = await mcp_repo.list_grants(db, tenant_id=tenant_id)
    # 查可见服务器名称
    servers = await mcp_repo.list_visible_servers(db, tenant_id=tenant_id)
    # 名称映射
    names = {item.id: item.name for item in servers}
    # 转视图返回，找不到服务器名时用服务器 ID 兜底
    return [_grant_view(item, names.get(item.server_id, item.server_id)) for item in grants]


def _validate_allowed_tools(server: McpServer, allowed_tools: list[str] | None) -> list[str] | None:
    """校验白名单中的工具确实在服务器声明列表内。"""
    # None 表示继承
    if allowed_tools is None:
        return None
    # 去空去重并保持顺序
    cleaned: list[str] = []
    # 逐个处理
    for name in allowed_tools:
        # 去空格
        tool = name.strip()
        # 空名跳过
        if tool and tool not in cleaned:
            cleaned.append(tool)
    # 服务器声明了工具列表时才校验
    if server.tools_json is not None:
        # 找出未声明的工具
        unknown = [item for item in cleaned if item not in server.tools_json]
        # 存在未知工具直接拒绝
        if unknown:
            raise AppError("MCP_TOOL_UNKNOWN", f"服务器未声明工具：{', '.join(unknown)}", 400)
    # 返回清洗后的白名单
    return cleaned


async def create_grant(
    db: AsyncSession, *, tenant_id: str, payload: McpGrantCreate
) -> McpGrantView:
    """为当前租户新增 MCP 授权；已存在同一服务器授权时返回冲突。"""
    # 校验服务器可见
    server = await mcp_repo.get_visible_server(db, tenant_id=tenant_id, server_id=payload.server_id)
    # 不可见按 404 处理
    if server is None:
        raise AppError("MCP_SERVER_NOT_FOUND", "MCP 服务器不存在", 404)
    # 唯一性检查
    existing = await mcp_repo.get_grant(db, tenant_id=tenant_id, server_id=payload.server_id)
    # 已存在返回 409，提示改用更新
    if existing is not None:
        raise AppError("MCP_GRANT_EXISTS", "该 MCP 授权已存在，请直接更新", 409)
    # 校验工具白名单
    allowed = _validate_allowed_tools(server, payload.allowed_tools)
    # 写库
    grant = await mcp_repo.create_grant(
        db,
        tenant_id=tenant_id,
        server_id=payload.server_id,
        allowed_tools_json=allowed,
        monthly_call_quota=payload.monthly_call_quota,
        expires_at=payload.expires_at,
        status=payload.status,
    )
    # 审计授权变更
    await audit_service.record(
        db,
        action="mcp.grant.created",
        tenant_id=tenant_id,
        detail={"server_id": payload.server_id, "status": grant.status},
    )
    # 返回视图
    return _grant_view(grant, server.name)


async def update_grant(
    db: AsyncSession, *, tenant_id: str, grant_id: str, payload: McpGrantUpdate
) -> McpGrantView:
    """更新当前租户的 MCP 授权，只修改显式传入字段。"""
    # 按租户查授权
    grant = await mcp_repo.get_grant_by_id(db, tenant_id=tenant_id, grant_id=grant_id)
    # 不存在按 404 处理
    if grant is None:
        raise AppError("MCP_GRANT_NOT_FOUND", "MCP 授权不存在", 404)
    # 取服务器
    server = await mcp_repo.get_visible_server(db, tenant_id=tenant_id, server_id=grant.server_id)
    # 服务器缺失时兜底名称
    server_name = server.name if server is not None else grant.server_id
    # 显式传入字段
    fields = payload.model_fields_set
    # 状态
    if "status" in fields and payload.status is not None:
        grant.status = payload.status
    # 工具白名单；显式传 null 表示继承服务器配置
    if "allowed_tools" in fields and server is not None:
        grant.allowed_tools_json = _validate_allowed_tools(server, payload.allowed_tools)
    # 月额度
    if "monthly_call_quota" in fields and payload.monthly_call_quota is not None:
        grant.monthly_call_quota = payload.monthly_call_quota
    # 到期时间；显式传 null 表示长期有效
    if "expires_at" in fields:
        grant.expires_at = payload.expires_at
    # flush 更新
    await db.flush()
    # 刷新服务端生成的 updated_at，避免异步会话里同步访问过期属性报错
    await db.refresh(grant)
    # 审计变更
    await audit_service.record(
        db,
        action="mcp.grant.updated",
        tenant_id=tenant_id,
        detail={"server_id": grant.server_id, "grant_id": grant.id, "status": grant.status},
    )
    # 返回视图
    return _grant_view(grant, server_name)


async def delete_grant(db: AsyncSession, *, tenant_id: str, grant_id: str) -> None:
    """删除当前租户的 MCP 授权。"""
    # 按租户查授权
    grant = await mcp_repo.get_grant_by_id(db, tenant_id=tenant_id, grant_id=grant_id)
    # 不存在按 404 处理
    if grant is None:
        raise AppError("MCP_GRANT_NOT_FOUND", "MCP 授权不存在", 404)
    # 删除
    await mcp_repo.delete_grant(db, grant)
    # 审计
    await audit_service.record(
        db,
        action="mcp.grant.deleted",
        tenant_id=tenant_id,
        detail={"server_id": grant.server_id, "grant_id": grant_id},
    )


async def list_tool_calls(
    db: AsyncSession, *, tenant_id: str, limit: int = 50
) -> list[McpToolCall]:
    """列出当前租户最近 MCP 工具调用记录。"""
    # 限制单次最多 200 条
    safe_limit = max(1, min(limit, 200))
    # 查询
    return await mcp_repo.list_tool_calls(db, tenant_id=tenant_id, limit=safe_limit)


def _effective_allowed_tools(server: McpServer, grant: McpGrant) -> list[str] | None:
    """计算租户对该服务器真正生效的白名单：授权白名单优先，其次服务器声明。"""
    # 授权显式配置了白名单（包括空数组）就按它执行
    if grant.allowed_tools_json is not None:
        return grant.allowed_tools_json
    # 否则继承服务器配置
    return server.tools_json


async def _load_active_grant(
    db: AsyncSession, *, tenant_id: str, server_id: str
) -> tuple[McpServer, McpGrant]:
    """校验服务器可见、启用、授权有效且未过期，返回服务器与授权。"""
    # 取可见服务器
    server = await mcp_repo.get_visible_server(db, tenant_id=tenant_id, server_id=server_id)
    # 不存在或已停用
    if server is None or server.status != "active":
        raise AppError("MCP_SERVER_NOT_AVAILABLE", "MCP 服务不存在或已停用", 404)
    # 取租户授权
    grant = await mcp_repo.get_grant(db, tenant_id=tenant_id, server_id=server_id)
    # 未订阅或已停用
    if grant is None or grant.status != "active":
        raise AppError("MCP_NOT_ENTITLED", "当前租户未订阅该 MCP 服务", 403)
    # 到期校验
    if grant.expires_at is not None and _ensure_aware(grant.expires_at) < datetime.now(timezone.utc):
        raise AppError("MCP_GRANT_EXPIRED", "该 MCP 授权已到期", 403)
    # 返回
    return server, grant


async def _check_rate_limit(db: AsyncSession, *, tenant_id: str, server_id: str) -> None:
    """阶段 9：按租户 + 服务器做数据库固定窗口限流，超限抛 429。"""
    # 读取配置上限；0 或负数表示关闭
    limit = settings.mcp_rate_limit_per_minute
    if limit <= 0:
        return
    # 当前 UTC 时间
    now = datetime.now(timezone.utc)
    # 计算按分钟对齐的固定窗口起点
    window_start = datetime.fromtimestamp((int(now.timestamp()) // 60) * 60, tz=timezone.utc)
    # 原子累加当前窗口计数并拿到最新值
    count = await mcp_repo.increment_rate_bucket(
        db, tenant_id=tenant_id, server_id=server_id, window_start=window_start
    )
    # 超过上限抛 429
    if count > limit:
        raise AppError("MCP_RATE_LIMITED", "MCP 调用过于频繁，请稍后再试", 429)


async def _record_tool_call(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    server_id: str,
    tool_name: str,
    status: str,
    error_code: str | None,
    latency_ms: int,
    commit_on_error: bool = False,
) -> McpToolCall:
    """写工具调用记录与审计；工具调用与模型额度解耦，不扣减模型 Token 额度。"""
    # 写调用记录
    call = await mcp_repo.create_tool_call(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        server_id=server_id,
        tool_name=tool_name,
        status=status,
        error_code=error_code,
        latency_ms=latency_ms,
        # 工具是工具、模型是模型：调用记录保留 cost 列但恒写 0，不再占用模型 Token 账本
        cost=0,
    )
    # 写审计日志，只记元数据，不记参数与返回正文
    await audit_service.record(
        db,
        action="mcp.tool.call",
        tenant_id=tenant_id,
        user_id=user_id,
        detail={
            "server_id": server_id,
            "tool_name": tool_name,
            "status": status,
            "error_code": error_code,
            "latency_ms": latency_ms,
        },
    )
    # 失败路径随后要抛 AppError，需先提交避免被请求级事务回滚
    if status != "success" and commit_on_error:
        await db.commit()
    # 返回记录
    return call


def _upstream_headers(
    server: McpServer,
    *,
    accept: str | None,
    protocol_version: str | None,
    upstream_session_id: str | None,
    tenant_id: str | None = None,
    user_id: str | None = None,
    delegated_token: str | None = None,
) -> dict[str, str]:
    """组装转发给上游的请求头：只透传协议头，凭证由网关注入，绝不转发客户端 Authorization。"""
    # 固定 JSON 请求头与标准 Accept
    headers: dict[str, str] = {
        "Content-Type": "application/json",
        "Accept": accept or "application/json, text/event-stream",
    }
    # 阶段 43：按配置把网关注入的调用者身份透传给上游 MCP（供知识库等工具调用云端服务身份接口）
    if settings.mcp_gateway_forward_identity and tenant_id and user_id:
        # 租户身份头
        headers["X-Yunqi-Tenant-Id"] = tenant_id
        # 账号身份头
        headers["X-Yunqi-User-Id"] = user_id
    # 阶段 45：把网关签发的旧 SaaS 临时委托令牌注入上游（仅 tools/call 携带）
    if settings.saas_bridge_enabled and delegated_token:
        # 委托令牌头：旧 SaaS 只认云端 RS256 公钥签名
        headers["X-Yunqi-Delegated-Token"] = delegated_token
    # 透传协议版本
    if protocol_version:
        headers["MCP-Protocol-Version"] = protocol_version
    # 透传上游会话 ID
    if upstream_session_id:
        headers["Mcp-Session-Id"] = upstream_session_id
    # 解密并注入租户/平台凭证
    if server.credential_encrypted:
        # 解密失败按未配置处理，避免泄露异常细节
        secret = decrypt_secret(server.credential_encrypted)
        # 有明文才注入
        if secret:
            # 头名取配置，默认 Authorization
            header_name = server.auth_header or "Authorization"
            # Authorization 头自动补 Bearer 前缀
            if header_name.lower() == "authorization" and not secret.lower().startswith(
                ("bearer ", "basic ")
            ):
                secret = f"Bearer {secret}"
            # 写入注入头
            headers[header_name] = secret
    # 返回请求头
    return headers


def _parse_sse_json(text: str) -> dict[str, Any] | None:
    """从上游 SSE 响应文本里取最后一条 JSON-RPC 事件。"""
    # 记录最后解析出的字典
    last: dict[str, Any] | None = None
    # 逐行扫描
    for line in text.splitlines():
        # 只看 data: 行
        stripped = line.strip()
        if not stripped.startswith("data:"):
            continue
        # 取负载
        raw = stripped[5:].strip()
        # 跳过空与结束标记
        if not raw or raw == "[DONE]":
            continue
        # 尝试解析 JSON
        try:
            parsed = json.loads(raw)
        except ValueError:
            continue
        # 只收字典
        if isinstance(parsed, dict):
            last = parsed
    # 返回最后一条
    return last


def _parse_upstream_body(resp: httpx.Response) -> dict[str, Any] | None:
    """解析上游响应体：支持 JSON 与 SSE 两种 Streamable HTTP 返回格式。"""
    # 204/202 或空正文返回 None
    if resp.status_code in (202, 204) or not resp.content:
        return None
    # 读取内容类型
    content_type = resp.headers.get("content-type", "")
    # SSE 流式响应
    if "text/event-stream" in content_type:
        return _parse_sse_json(resp.text)
    # 标准 JSON 响应
    try:
        data = resp.json()
    except ValueError:
        raise AppError("MCP_UPSTREAM_BAD_RESPONSE", "MCP 服务返回了无法解析的内容", 502)
    # 只接受字典
    if not isinstance(data, dict):
        raise AppError("MCP_UPSTREAM_BAD_RESPONSE", "MCP 服务返回了无法解析的内容", 502)
    # 返回
    return data


async def _forward(
    *,
    client: httpx.AsyncClient,
    server: McpServer,
    body: dict[str, Any],
    accept: str | None,
    protocol_version: str | None,
    upstream_session_id: str | None,
    tenant_id: str | None = None,
    user_id: str | None = None,
    delegated_token: str | None = None,
) -> httpx.Response:
    """把 JSON-RPC 请求转发到上游 MCP 端点；网络错误与 HTTP 错误统一转 502。"""
    # 组装请求头
    headers = _upstream_headers(
        server,
        accept=accept,
        protocol_version=protocol_version,
        upstream_session_id=upstream_session_id,
        tenant_id=tenant_id,
        user_id=user_id,
        delegated_token=delegated_token,
    )
    try:
        # 发起 POST
        resp = await client.post(server.upstream_url, json=body, headers=headers)
    except httpx.HTTPError:
        # 网络层错误统一 502
        raise AppError("MCP_UPSTREAM_UNREACHABLE", "无法连接 MCP 服务", 502)
    # 上游非 2xx
    if resp.status_code >= 400:
        # 统一暴露 502，不泄露上游细节
        raise AppError("MCP_UPSTREAM_ERROR", f"MCP 服务返回错误（HTTP {resp.status_code}）", 502)
    # 返回响应
    return resp


def _validate_rpc(body: Any) -> dict[str, Any]:
    """校验 JSON-RPC 2.0 请求结构。"""
    # 必须是字典
    if not isinstance(body, dict):
        raise AppError("INVALID_REQUEST", "请求体必须是 JSON-RPC 2.0 对象", 400)
    # 版本必须是 2.0
    if body.get("jsonrpc") != "2.0":
        raise AppError("INVALID_REQUEST", "jsonrpc 必须为 2.0", 400)
    # 方法名必须非空
    if not isinstance(body.get("method"), str) or not body["method"].strip():
        raise AppError("INVALID_REQUEST", "缺少 method", 400)
    # 返回请求
    return body


async def _resolve_gateway_session(
    db: AsyncSession,
    *,
    session_id: str | None,
    tenant_id: str,
    user_id: str,
    server_id: str,
) -> GatewaySession:
    """阶段 9：从数据库校验客户端携带的网关会话：存在、未过期且属于当前租户/用户/服务器。"""
    # 必须带会话 ID
    if not session_id:
        raise AppError("MCP_SESSION_REQUIRED", "缺少 Mcp-Session-Id", 400)
    # 从数据库查会话（内部已限制租户、服务器与未过期）
    row = await mcp_repo.get_gateway_session(
        db, session_id=session_id, tenant_id=tenant_id, server_id=server_id
    )
    # 不存在、已过期或用户不匹配都按 404 处理，避免泄漏会话是否存在
    if row is None or row.user_id != user_id:
        raise AppError("MCP_SESSION_NOT_FOUND", "MCP 会话不存在或已过期，请重新连接", 404)
    # 转成服务内部会话对象
    return GatewaySession(
        tenant_id=row.tenant_id,
        user_id=row.user_id or "",
        server_id=row.server_id,
        upstream_session_id=row.upstream_session_id,
        expires_at=_ensure_aware(row.expires_at).timestamp(),
    )


async def handle_rpc(
    db: AsyncSession,
    claims: dict[str, Any],
    server_id: str,
    body: Any,
    *,
    session_id: str | None = None,
    protocol_version: str | None = None,
    accept: str | None = None,
    client_factory: ClientFactory | None = None,
) -> tuple[int, dict[str, Any] | None, dict[str, str]]:
    """处理一次 MCP JSON-RPC 请求，返回 (HTTP 状态码, 响应体, 响应头)。"""
    # 校验身份
    tenant_id, user_id = _require_identity(claims)
    # 校验 JSON-RPC 结构
    rpc = _validate_rpc(body)
    # 取方法与消息 ID
    method = rpc["method"].strip()
    rpc_id = rpc.get("id")
    # 是否通知（无 id）
    is_notification = "id" not in rpc
    # 创建上游客户端
    client = (client_factory or default_client_factory)()
    try:
        # 初始化：建立网关会话并转发
        if method == METHOD_INITIALIZE:
            # 订阅校验（不查平台余额）
            server, _grant = await _load_active_grant(db, tenant_id=tenant_id, server_id=server_id)
            # 转发 initialize，透传网关身份头供严格模式校验身份
            resp = await _forward(
                client=client,
                server=server,
                body=rpc,
                accept=accept,
                protocol_version=protocol_version,
                upstream_session_id=None,
                tenant_id=tenant_id,
                user_id=user_id,
            )
            # 解析响应体
            data = _parse_upstream_body(resp)
            # 上游可能返回会话 ID
            upstream_sid = resp.headers.get("mcp-session-id")
            # 生成网关自己的会话 ID
            gateway_sid = uuid4().hex
            # 透传协议版本（优先上游响应）
            version = resp.headers.get("mcp-protocol-version") or protocol_version
            # 阶段 9：会话写入数据库，设置过期时间，供多实例共享与重启续接
            await mcp_repo.create_gateway_session(
                db,
                session_id=gateway_sid,
                tenant_id=tenant_id,
                user_id=user_id,
                server_id=server_id,
                upstream_session_id=upstream_sid,
                protocol_version=version,
                expires_at=datetime.now(timezone.utc) + timedelta(seconds=SESSION_TTL_SECONDS),
            )
            # 响应头带回网关会话 ID
            headers: dict[str, str] = {"Mcp-Session-Id": gateway_sid}
            if version:
                headers["MCP-Protocol-Version"] = version
            # 返回 200 与响应体
            return 200, data, headers
        # 通知类请求：有会话就转发，无会话直接 202
        if is_notification:
            # 有会话头则校验并转发
            if session_id:
                session = await _resolve_gateway_session(
                    db,
                    session_id=session_id,
                    tenant_id=tenant_id,
                    user_id=user_id,
                    server_id=server_id,
                )
                # 查服务器（通知不额外查订阅，避免初始化阶段噪音）
                server = await mcp_repo.get_visible_server(
                    db, tenant_id=tenant_id, server_id=server_id
                )
                # 服务器不存在则 404
                if server is None or server.status != "active":
                    raise AppError("MCP_SERVER_NOT_AVAILABLE", "MCP 服务不存在或已停用", 404)
                # 转发通知，透传网关身份头
                await _forward(
                    client=client,
                    server=server,
                    body=rpc,
                    accept=accept,
                    protocol_version=protocol_version,
                    upstream_session_id=session.upstream_session_id,
                    tenant_id=tenant_id,
                    user_id=user_id,
                )
            # 通知不返回 JSON-RPC 响应体
            return 202, None, {}
        # 其余请求都必须带合法会话
        session = await _resolve_gateway_session(
            db,
            session_id=session_id,
            tenant_id=tenant_id,
            user_id=user_id,
            server_id=server_id,
        )
        # 取服务器与授权
        server, grant = await _load_active_grant(db, tenant_id=tenant_id, server_id=server_id)
        # 工具列表：按白名单过滤后返回
        if method == METHOD_TOOLS_LIST:
            # 转发，透传网关身份头
            resp = await _forward(
                client=client,
                server=server,
                body=rpc,
                accept=accept,
                protocol_version=protocol_version,
                upstream_session_id=session.upstream_session_id,
                tenant_id=tenant_id,
                user_id=user_id,
            )
            data = _parse_upstream_body(resp)
            # 按白名单过滤工具
            allowed = _effective_allowed_tools(server, grant)
            if allowed is not None and isinstance(data, dict):
                result = data.get("result")
                if isinstance(result, dict) and isinstance(result.get("tools"), list):
                    result["tools"] = [
                        item
                        for item in result["tools"]
                        if isinstance(item, dict) and item.get("name") in allowed
                    ]
            # 返回响应
            return 200, data, {}
        # 工具调用：鉴权 + 白名单 + 月额度 + 限流 + 审计（工具是工具、模型是模型，不校验也不扣减模型 Token 额度）
        if method == METHOD_TOOLS_CALL:
            # 取参数
            params = rpc.get("params")
            # 参数必须是字典
            if not isinstance(params, dict):
                raise AppError("INVALID_REQUEST", "tools/call 缺少 params", 400)
            # 工具名
            tool_name = params.get("name")
            # 工具名必须是非空字符串
            if not isinstance(tool_name, str) or not tool_name.strip():
                raise AppError("INVALID_REQUEST", "tools/call 缺少工具名称", 400)
            # 去空格
            tool_name = tool_name.strip()
            # 开始计时
            started_at = time.perf_counter()
            # 记录失败并提交后抛出的辅助闭包
            async def deny(code: str, message: str, status_code: int) -> None:
                # 写失败调用记录并提交
                await _record_tool_call(
                    db,
                    tenant_id=tenant_id,
                    user_id=user_id,
                    server_id=server_id,
                    tool_name=tool_name,
                    status="error",
                    error_code=code,
                    latency_ms=int((time.perf_counter() - started_at) * 1000),
                    commit_on_error=True,
                )
                # 抛出业务错误
                raise AppError(code, message, status_code)

            # 白名单校验
            allowed = _effective_allowed_tools(server, grant)
            if allowed is not None and tool_name not in allowed:
                await deny("MCP_TOOL_NOT_ALLOWED", f"工具「{tool_name}」不在当前授权白名单内", 403)
            # 月调用额度校验
            if grant.monthly_call_quota > 0:
                # 统计当月成功调用
                used = await mcp_repo.count_monthly_success_calls(
                    db,
                    tenant_id=tenant_id,
                    server_id=server_id,
                    month_start=mcp_repo.month_start_utc(),
                )
                # 用完拦截
                if used >= grant.monthly_call_quota:
                    await deny("MCP_QUOTA_EXCEEDED", "该 MCP 本月调用额度已用完", 402)
            # 工具是工具、模型是模型：MCP 工具调用不受模型 Token 余额约束，免费 MCP 不因模型额度耗尽被连坐
            # 限流
            try:
                await _check_rate_limit(db, tenant_id=tenant_id, server_id=server_id)
            except AppError as exc:
                # 限流拒绝也留记录
                await deny(exc.code, exc.message, exc.status_code)
            # 阶段 45：按当前平台租户/用户/角色签发短期旧 SaaS 委托令牌（每次调用实时查库）
            try:
                # 签发委托令牌；未启用桥接时返回 None
                delegated_token = await saas_bridge_service.mint_delegated_token(
                    db, tenant_id=tenant_id, user_id=user_id
                )
            # 签发失败按权限/配置错误拒绝调用并记录失败
            except AppError as exc:
                # 记录失败调用后原样抛
                await deny(exc.code, exc.message, exc.status_code)
                raise
            # 转发工具调用
            try:
                # 转发 JSON-RPC 请求
                resp = await _forward(
                    client=client,
                    server=server,
                    body=rpc,
                    accept=accept,
                    protocol_version=protocol_version,
                    upstream_session_id=session.upstream_session_id,
                    # 阶段 43：透传调用者身份供上游知识库工具使用
                    tenant_id=tenant_id,
                    user_id=user_id,
                    # 阶段 45：透传旧 SaaS 短期委托令牌
                    delegated_token=delegated_token,
                )
                # 解析上游响应
                data = _parse_upstream_body(resp)
            # 上游失败记录后原样抛
            except AppError as exc:
                # 写失败记录并提交
                await deny(exc.code, exc.message, exc.status_code)
                # 原样抛出业务错误
                raise
            # 判断 JSON-RPC 层是否错误
            error_obj = data.get("error") if isinstance(data, dict) else None
            result = data.get("result") if isinstance(data, dict) else None
            # 工具级 isError 也按失败计，不扣额度
            tool_failed = isinstance(result, dict) and bool(result.get("isError"))
            # 成功条件：没有 JSON-RPC error 且没有工具级错误
            success = error_obj is None and not tool_failed
            # 写调用记录与审计；MCP 调用不再扣减模型 Token 额度
            await _record_tool_call(
                db,
                tenant_id=tenant_id,
                user_id=user_id,
                server_id=server_id,
                tool_name=tool_name,
                status="success" if success else "error",
                error_code=None if success else ("MCP_TOOL_RETURNED_ERROR" if error_obj is not None else "MCP_TOOL_ERROR"),
                latency_ms=int((time.perf_counter() - started_at) * 1000),
            )
            # 返回上游 JSON-RPC 响应
            return 200, data, {}
        # 其他方法（ping / resources/list 等）：校验会话与订阅后直接透传
        resp = await _forward(
            client=client,
            server=server,
            body=rpc,
            accept=accept,
            protocol_version=protocol_version,
            upstream_session_id=session.upstream_session_id,
        )
        data = _parse_upstream_body(resp)
        # 原样返回
        return 200, data, {}
    finally:
        # 释放上游客户端
        await client.aclose()