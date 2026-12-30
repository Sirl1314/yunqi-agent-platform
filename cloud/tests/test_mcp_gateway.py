"""mcp_gateway 单元测试：服务器/授权管理、订阅校验、白名单、凭证注入、限流、计量与审计。"""

import json
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from cryptography.fernet import Fernet
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.errors import AppError
from app.modules.audit.models import AuditLog
from app.modules.mcp_gateway import repository as mcp_repo
from app.modules.mcp_gateway import service as mcp_service
from app.modules.mcp_gateway.models import (
    McpGatewaySession,
    McpRateBucket,
    McpToolCall,
)
from app.modules.mcp_gateway.schemas import (
    McpGrantCreate,
    McpGrantUpdate,
    McpServerCreate,
    McpServerUpdate,
)
from app.modules.usage import service as usage_service

# 测试用租户与用户
TENANT = "tenant-mcp"
OTHER_TENANT = "tenant-mcp-other"
USER = "user-mcp"
CLAIMS = {"sub": USER, "tenant_id": TENANT, "role": "用户", "device_id": "device-1"}
OTHER_CLAIMS = {"sub": "user-other", "tenant_id": OTHER_TENANT, "role": "用户"}


@pytest.fixture(autouse=True)
def _reset_state(monkeypatch: pytest.MonkeyPatch) -> None:
    """每个测试前重置加密密钥、内存会话与限流窗口。"""
    # 测试用临时 Fernet 密钥
    monkeypatch.setattr("app.core.crypto.settings.encryption_key", Fernet.generate_key().decode())
    # 清理网关内存状态
    mcp_service.reset_gateway_state()


def _client_factory(handler) -> mcp_service.ClientFactory:
    """把 MockTransport 处理器包成客户端工厂。"""
    # 每次创建都走 MockTransport
    return lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler))


async def _setup_server_and_grant(
    db_session: AsyncSession,
    *,
    tenant_id: str = TENANT,
    allowed_tools: list[str] | None = None,
    monthly_call_quota: int = 0,
    expires_at: datetime | None = None,
    tools: list[str] | None = None,
    credential: str = "upstream-secret",
) -> tuple[str, str]:
    """建一个租户私有 MCP 服务器和授权，返回 (server_id, grant_id)。"""
    # 建服务器
    server = await mcp_service.create_server(
        db_session,
        tenant_id=tenant_id,
        payload=McpServerCreate(
            name="住房 MCP",
            description="测试服务器",
            upstream_url="https://mcp.example.com/mcp",
            credential=credential,
            tools=tools if tools is not None else ["allowed_tool", "hidden_tool"],
        ),
    )
    # 建授权
    grant = await mcp_service.create_grant(
        db_session,
        tenant_id=tenant_id,
        payload=McpGrantCreate(
            server_id=server.id,
            allowed_tools=allowed_tools,
            monthly_call_quota=monthly_call_quota,
            expires_at=expires_at,
        ),
    )
    # 提交
    await db_session.commit()
    # 返回 ID
    return server.id, grant.id


def _fake_upstream(captured: dict):
    """构造模拟上游 MCP 的处理器，记录收到的请求头与请求体。"""

    def handler(request: httpx.Request) -> httpx.Response:
        # 解析请求体
        body = json.loads(request.content)
        # 记录请求
        captured.setdefault("requests", []).append(
            {
                "url": str(request.url),
                "authorization": request.headers.get("authorization"),
                "session": request.headers.get("mcp-session-id"),
                "body": body,
            }
        )
        # 取方法名
        method = body.get("method")
        # 初始化响应带上游会话 ID
        if method == "initialize":
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": body.get("id"),
                    "result": {"protocolVersion": "2025-03-26", "serverInfo": {"name": "fake"}},
                },
                headers={"Mcp-Session-Id": "upstream-session-1", "MCP-Protocol-Version": "2025-03-26"},
            )
        # 通知返回 202 空正文
        if "id" not in body:
            return httpx.Response(202)
        # 工具列表返回两个工具，其中一个会被网关白名单过滤
        if method == "tools/list":
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": body.get("id"),
                    "result": {
                        "tools": [
                            {"name": "allowed_tool", "description": "允许", "inputSchema": {}},
                            {"name": "hidden_tool", "description": "隐藏", "inputSchema": {}},
                        ]
                    },
                },
            )
        # 工具调用
        if method == "tools/call":
            name = body.get("params", {}).get("name")
            # 特殊触发 JSON-RPC 错误
            if name == "fail_tool":
                return httpx.Response(
                    200,
                    json={
                        "jsonrpc": "2.0",
                        "id": body.get("id"),
                        "error": {"code": -32000, "message": "工具内部错误"},
                    },
                )
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": body.get("id"),
                    "result": {
                        "content": [{"type": "text", "text": f"ok:{name}"}],
                        "isError": False,
                    },
                },
            )
        # 其他方法回显 ping
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": body.get("id"), "result": {}})

    return handler


async def test_admin_crud_and_tenant_isolation(db_session: AsyncSession) -> None:
    """服务器与授权 CRUD：凭证不回显、白名单校验、平台服务器只读、跨租户不可见。"""
    # 创建服务器
    server = await mcp_service.create_server(
        db_session,
        tenant_id=TENANT,
        payload=McpServerCreate(
            name="私有 MCP",
            upstream_url="https://mcp.example.com/mcp",
            credential="top-secret",
            tools=["a", "b"],
        ),
    )
    # 视图不返回明文凭证，只标记已配置
    assert server.has_credential is True
    assert server.scope == "tenant"
    assert server.tools == ["a", "b"]
    # 库里保存的是密文而不是明文
    row = await mcp_repo.get_visible_server(db_session, tenant_id=TENANT, server_id=server.id)
    assert row is not None
    assert row.credential_encrypted != "top-secret"
    assert row.credential_encrypted

    # 白名单包含未声明工具应被拒绝
    with pytest.raises(AppError) as exc:
        await mcp_service.create_grant(
            db_session,
            tenant_id=TENANT,
            payload=McpGrantCreate(server_id=server.id, allowed_tools=["not-declared"]),
        )
    assert exc.value.code == "MCP_TOOL_UNKNOWN"

    # 正确授权
    grant = await mcp_service.create_grant(
        db_session,
        tenant_id=TENANT,
        payload=McpGrantCreate(server_id=server.id, allowed_tools=["a"]),
    )
    assert grant.allowed_tools == ["a"]
    # 重复授权返回 409
    with pytest.raises(AppError) as exc2:
        await mcp_service.create_grant(
            db_session, tenant_id=TENANT, payload=McpGrantCreate(server_id=server.id)
        )
    assert exc2.value.code == "MCP_GRANT_EXISTS"

    # 更新授权：显式清空白名单
    updated = await mcp_service.update_grant(
        db_session,
        tenant_id=TENANT,
        grant_id=grant.id,
        payload=McpGrantUpdate(monthly_call_quota=5, expires_at=None),
    )
    assert updated.monthly_call_quota == 5
    # 更新服务器字段
    changed = await mcp_service.update_server(
        db_session,
        tenant_id=TENANT,
        server_id=server.id,
        payload=McpServerUpdate(description="新描述", clear_credential=True),
    )
    assert changed.description == "新描述"
    assert changed.has_credential is False

    # 其他租户看不到该服务器
    with pytest.raises(AppError) as exc3:
        await mcp_service.update_server(
            db_session,
            tenant_id=OTHER_TENANT,
            server_id=server.id,
            payload=McpServerUpdate(description="越权"),
        )
    assert exc3.value.code == "MCP_SERVER_NOT_FOUND"

    # 平台托管服务器对租户只读
    platform = await mcp_repo.create_server(
        db_session,
        tenant_id=None,
        name="平台 MCP",
        description="",
        transport="streamable-http",
        upstream_url="https://platform.example.com/mcp",
        auth_header="Authorization",
        credential_encrypted="",
        tools_json=None,
    )
    with pytest.raises(AppError) as exc4:
        await mcp_service.update_server(
            db_session,
            tenant_id=TENANT,
            server_id=platform.id,
            payload=McpServerUpdate(description="改平台"),
        )
    assert exc4.value.code == "MCP_SERVER_READONLY"


async def test_initialize_list_call_and_audit(db_session: AsyncSession) -> None:
    """完整链路：initialize → tools/list 白名单过滤 → tools/call 注入凭证、扣量、写审计。"""
    captured: dict = {}
    server_id, _ = await _setup_server_and_grant(db_session, allowed_tools=["allowed_tool"])

    # 初始化
    status, data, headers = await mcp_service.handle_rpc(
        db_session,
        CLAIMS,
        server_id,
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
        protocol_version="2025-03-26",
        client_factory=_client_factory(_fake_upstream(captured)),
    )
    assert status == 200
    assert data is not None and data["result"]["serverInfo"]["name"] == "fake"
    # 网关返回自己的会话 ID，不是上游会话 ID
    gateway_sid = headers["Mcp-Session-Id"]
    assert gateway_sid != "upstream-session-1"

    # 通知类请求返回 202 空正文
    status2, data2, _ = await mcp_service.handle_rpc(
        db_session,
        CLAIMS,
        server_id,
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        session_id=gateway_sid,
        client_factory=_client_factory(_fake_upstream(captured)),
    )
    assert status2 == 202
    assert data2 is None

    # 工具列表：只返回白名单里的工具
    status3, data3, _ = await mcp_service.handle_rpc(
        db_session,
        CLAIMS,
        server_id,
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
        session_id=gateway_sid,
        client_factory=_client_factory(_fake_upstream(captured)),
    )
    assert status3 == 200
    assert [item["name"] for item in data3["result"]["tools"]] == ["allowed_tool"]

    # 调用白名单内工具
    status4, data4, _ = await mcp_service.handle_rpc(
        db_session,
        CLAIMS,
        server_id,
        {
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {"name": "allowed_tool", "arguments": {"community": "云栖花园"}},
        },
        session_id=gateway_sid,
        client_factory=_client_factory(_fake_upstream(captured)),
    )
    assert status4 == 200
    assert data4["result"]["content"][0]["text"] == "ok:allowed_tool"

    # 上游收到注入后的凭证与上游会话 ID
    last = captured["requests"][-1]
    assert last["authorization"] == "Bearer upstream-secret"
    assert last["session"] == "upstream-session-1"
    assert last["url"] == "https://mcp.example.com/mcp"

    # 调用记录：成功，工具调用不扣模型额度（cost 恒为 0）
    calls = (await db_session.execute(select(McpToolCall))).scalars().all()
    assert len(calls) == 1
    assert calls[0].status == "success"
    assert calls[0].tool_name == "allowed_tool"
    assert calls[0].cost == 0
    # 模型 Token 账本没有任何消耗，MCP 工具与模型额度解耦
    balance = await usage_service.get_balance(db_session, TENANT, USER)
    assert balance.consumed == 0
    # 审计日志写入，且不包含请求参数正文
    audits = (await db_session.execute(select(AuditLog).where(AuditLog.action == "mcp.tool.call"))).scalars().all()
    assert len(audits) == 1
    assert audits[0].detail is not None
    assert audits[0].detail["tool_name"] == "allowed_tool"
    assert "arguments" not in audits[0].detail
    assert "云栖花园" not in json.dumps(audits[0].detail, ensure_ascii=False)

    # 调用白名单外工具：403，留失败记录且不扣额度
    with pytest.raises(AppError) as exc:
        await mcp_service.handle_rpc(
            db_session,
            CLAIMS,
            server_id,
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {"name": "hidden_tool", "arguments": {}},
            },
            session_id=gateway_sid,
            client_factory=_client_factory(_fake_upstream(captured)),
        )
    assert exc.value.code == "MCP_TOOL_NOT_ALLOWED"
    assert exc.value.status_code == 403
    # 失败记录已提交
    calls2 = (await db_session.execute(select(McpToolCall).order_by(McpToolCall.created_at))).scalars().all()
    assert len(calls2) == 2
    assert calls2[1].status == "error"
    assert calls2[1].error_code == "MCP_TOOL_NOT_ALLOWED"
    # 模型 Token 账本仍没有消耗，失败调用也不产生任何扣费
    balance2 = await usage_service.get_balance(db_session, TENANT, USER)
    assert balance2.consumed == 0


async def test_upstream_jsonrpc_error_not_charged(db_session: AsyncSession) -> None:
    """上游返回 JSON-RPC error 时记失败、不扣额度，并把错误响应原样返回。"""
    captured: dict = {}
    server_id, _ = await _setup_server_and_grant(
        db_session, allowed_tools=["fail_tool"], tools=["fail_tool"]
    )
    _, _, headers = await mcp_service.handle_rpc(
        db_session,
        CLAIMS,
        server_id,
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
        client_factory=_client_factory(_fake_upstream(captured)),
    )
    # 调用会返回 JSON-RPC 错误的工具
    status, data, _ = await mcp_service.handle_rpc(
        db_session,
        CLAIMS,
        server_id,
        {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {"name": "fail_tool", "arguments": {}},
        },
        session_id=headers["Mcp-Session-Id"],
        client_factory=_client_factory(_fake_upstream(captured)),
    )
    assert status == 200
    assert data["error"]["code"] == -32000
    calls = (await db_session.execute(select(McpToolCall))).scalars().all()
    assert len(calls) == 1
    assert calls[0].status == "error"
    assert calls[0].cost == 0
    assert calls[0].error_code == "MCP_TOOL_RETURNED_ERROR"
    # 余额没有变化（只看当前账号）
    balance = await usage_service.get_balance(db_session, TENANT, USER)
    assert balance.consumed == 0


async def test_entitlement_checks(db_session: AsyncSession) -> None:
    """未订阅、授权停用、授权过期、跨租户会话都会被拦截。"""
    captured: dict = {}
    # 未订阅的服务器
    server = await mcp_service.create_server(
        db_session,
        tenant_id=TENANT,
        payload=McpServerCreate(name="未订阅 MCP", upstream_url="https://mcp.example.com/mcp"),
    )
    await db_session.commit()
    with pytest.raises(AppError) as exc:
        await mcp_service.handle_rpc(
            db_session,
            CLAIMS,
            server.id,
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            client_factory=_client_factory(_fake_upstream(captured)),
        )
    assert exc.value.code == "MCP_NOT_ENTITLED"
    assert exc.value.status_code == 403

    # 授权已过期
    expired_server_id, expired_grant_id = await _setup_server_and_grant(
        db_session, expires_at=datetime.now(timezone.utc) - timedelta(minutes=1)
    )
    with pytest.raises(AppError) as exc2:
        await mcp_service.handle_rpc(
            db_session,
            CLAIMS,
            expired_server_id,
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            client_factory=_client_factory(_fake_upstream(captured)),
        )
    assert exc2.value.code == "MCP_GRANT_EXPIRED"
    # 更新授权延长有效期后恢复可用
    await mcp_service.update_grant(
        db_session,
        tenant_id=TENANT,
        grant_id=expired_grant_id,
        payload=McpGrantUpdate(expires_at=datetime.now(timezone.utc) + timedelta(hours=1)),
    )
    # 另一租户初始化应被拒绝（服务器是租户私有的，其他租户不可见）
    with pytest.raises(AppError) as exc3:
        await mcp_service.handle_rpc(
            db_session,
            OTHER_CLAIMS,
            expired_server_id,
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            client_factory=_client_factory(_fake_upstream(captured)),
        )
    assert exc3.value.code == "MCP_SERVER_NOT_AVAILABLE"

    # 本租户正常初始化拿到会话
    _, _, headers = await mcp_service.handle_rpc(
        db_session,
        CLAIMS,
        expired_server_id,
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
        client_factory=_client_factory(_fake_upstream(captured)),
    )
    # 其他租户拿这个会话 ID 调 tools/list：按会话不存在处理
    with pytest.raises(AppError) as exc4:
        await mcp_service.handle_rpc(
            db_session,
            {"sub": "user-x", "tenant_id": OTHER_TENANT},
            expired_server_id,
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
            session_id=headers["Mcp-Session-Id"],
            client_factory=_client_factory(_fake_upstream(captured)),
        )
    assert exc4.value.code == "MCP_SESSION_NOT_FOUND"
    assert exc4.value.status_code == 404


async def test_monthly_quota_and_rate_limit(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """月调用额度用完后返回 402；每分钟限流触发返回 429。"""
    captured: dict = {}
    # 月额度设为 1
    server_id, _ = await _setup_server_and_grant(
        db_session, allowed_tools=["allowed_tool"], monthly_call_quota=1
    )
    _, _, headers = await mcp_service.handle_rpc(
        db_session,
        CLAIMS,
        server_id,
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
        client_factory=_client_factory(_fake_upstream(captured)),
    )
    sid = headers["Mcp-Session-Id"]
    # 第一次成功
    await mcp_service.handle_rpc(
        db_session,
        CLAIMS,
        server_id,
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "allowed_tool"}},
        session_id=sid,
        client_factory=_client_factory(_fake_upstream(captured)),
    )
    # 第二次超月额度
    with pytest.raises(AppError) as exc:
        await mcp_service.handle_rpc(
            db_session,
            CLAIMS,
            server_id,
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "allowed_tool"}},
            session_id=sid,
            client_factory=_client_factory(_fake_upstream(captured)),
        )
    assert exc.value.code == "MCP_QUOTA_EXCEEDED"
    assert exc.value.status_code == 402

    # 另一个服务器测试限流：每分钟只允许 1 次
    monkeypatch.setattr(settings, "mcp_rate_limit_per_minute", 1)
    server2, _ = await _setup_server_and_grant(db_session, allowed_tools=["allowed_tool"])
    _, _, headers2 = await mcp_service.handle_rpc(
        db_session,
        CLAIMS,
        server2,
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
        client_factory=_client_factory(_fake_upstream(captured)),
    )
    sid2 = headers2["Mcp-Session-Id"]
    # 第一次成功
    await mcp_service.handle_rpc(
        db_session,
        CLAIMS,
        server2,
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "allowed_tool"}},
        session_id=sid2,
        client_factory=_client_factory(_fake_upstream(captured)),
    )
    # 第二次触发限流
    with pytest.raises(AppError) as exc2:
        await mcp_service.handle_rpc(
            db_session,
            CLAIMS,
            server2,
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "allowed_tool"}},
            session_id=sid2,
            client_factory=_client_factory(_fake_upstream(captured)),
        )
    assert exc2.value.code == "MCP_RATE_LIMITED"
    assert exc2.value.status_code == 429


async def test_model_quota_exhausted_does_not_block_tool_call(db_session: AsyncSession) -> None:
    """模型 Token 额度用尽时，免费 MCP 工具调用仍可成功且不消耗模型额度（工具与模型解耦）。"""
    captured: dict = {}
    # 建服务器与授权
    server_id, _ = await _setup_server_and_grant(db_session, allowed_tools=["allowed_tool"])
    # 先发放当前账号试用额度，再全部消耗完，模拟模型额度余额为 0
    await usage_service.ensure_trial_grant(db_session, TENANT, USER)
    await usage_service.consume(
        db_session,
        tenant_id=TENANT,
        user_id=USER,
        amount=settings.llm_trial_token_quota,
        idempotency_key="test-drain-model-quota",
        meter="chat.tokens",
    )
    await db_session.commit()
    # 确认模型额度已经用尽：余额为 0 且模型网关校验抛 402
    model_balance = await usage_service.get_balance(db_session, TENANT, USER)
    assert model_balance.balance == 0
    with pytest.raises(AppError) as quota_exc:
        await usage_service.check_quota(db_session, TENANT, USER)
    assert quota_exc.value.code == "QUOTA_EXCEEDED"
    # 初始化不需要模型额度，正常成功
    _, _, headers = await mcp_service.handle_rpc(
        db_session,
        CLAIMS,
        server_id,
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
        client_factory=_client_factory(_fake_upstream(captured)),
    )
    sid = headers["Mcp-Session-Id"]
    # 记录调用前上游请求数
    before = len(captured["requests"])
    # 模型额度为 0 时 MCP 工具调用仍应成功转发到上游
    status, data, _ = await mcp_service.handle_rpc(
        db_session,
        CLAIMS,
        server_id,
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "allowed_tool"}},
        session_id=sid,
        client_factory=_client_factory(_fake_upstream(captured)),
    )
    # 返回成功且上游确实收到了一次新请求
    assert status == 200
    assert data["result"]["content"][0]["text"] == "ok:allowed_tool"
    assert len(captured["requests"]) == before + 1
    # 调用记录成功但 cost 为 0，模型额度仍然保持 0 且消耗没有增加
    calls = (await db_session.execute(select(McpToolCall))).scalars().all()
    assert calls[-1].status == "success"
    assert calls[-1].cost == 0
    after = await usage_service.get_balance(db_session, TENANT, USER)
    assert after.balance == 0
    assert after.consumed == settings.llm_trial_token_quota

async def test_gateway_session_and_rate_bucket_persisted(db_session: AsyncSession) -> None:
    """阶段 9：网关会话与限流计数写入数据库表，支持多实例共享。"""
    captured: dict = {}
    # 准备服务器与授权
    server_id, _ = await _setup_server_and_grant(db_session, allowed_tools=["allowed_tool"])
    # 初始化会话
    status, _, headers = await mcp_service.handle_rpc(
        db_session,
        CLAIMS,
        server_id,
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
        client_factory=_client_factory(_fake_upstream(captured)),
    )
    assert status == 200
    sid = headers["Mcp-Session-Id"]
    # 会话必须落到数据库表，而不是进程内字典
    sessions = (await db_session.execute(select(McpGatewaySession))).scalars().all()
    assert len(sessions) == 1
    assert sessions[0].session_id == sid
    assert sessions[0].tenant_id == TENANT
    assert sessions[0].server_id == server_id
    assert sessions[0].upstream_session_id == "upstream-session-1"
    assert not hasattr(mcp_service, "_sessions")
    # 发起一次成功工具调用，数据库限流桶计数应为 1
    await mcp_service.handle_rpc(
        db_session,
        CLAIMS,
        server_id,
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "allowed_tool"}},
        session_id=sid,
        client_factory=_client_factory(_fake_upstream(captured)),
    )
    buckets = (await db_session.execute(select(McpRateBucket))).scalars().all()
    assert len(buckets) == 1
    assert buckets[0].tenant_id == TENANT
    assert buckets[0].server_id == server_id
    assert buckets[0].count == 1
    # 把会话改为已过期，后续请求必须返回会话不存在
    sessions[0].expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)
    await db_session.flush()
    with pytest.raises(AppError) as exc:
        await mcp_service.handle_rpc(
            db_session,
            CLAIMS,
            server_id,
            {"jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": {}},
            session_id=sid,
            client_factory=_client_factory(_fake_upstream(captured)),
        )
    assert exc.value.code == "MCP_SESSION_NOT_FOUND"
