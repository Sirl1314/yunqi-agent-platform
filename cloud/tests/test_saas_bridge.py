"""阶段 45：旧 SaaS 身份桥接、委托令牌与网关透传单元测试。"""

import json
from datetime import datetime, timedelta, timezone

import httpx
import jwt
import pytest
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.modules.auth import service as auth_service
from app.modules.auth.schemas import RegisterRequest
from app.modules.mcp_gateway import service as mcp_service
from app.modules.mcp_gateway.schemas import McpGrantCreate, McpServerCreate
from app.modules.auth import repository as auth_repo
from app.modules.saas_bridge import service as saas_service
from app.modules.saas_bridge.models import SaasSyncEvent
from app.modules.tenants.models import Tenant, TenantMembership
from app.modules.users.models import User


def _generate_rsa_pair() -> tuple[str, str]:
    """生成测试用 RSA 密钥对（PKCS8 私钥 PEM + SPKI 公钥 PEM）。"""
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private_pem = key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode()
    public_pem = key.public_key().public_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    ).decode()
    return private_pem, public_pem


def _client_factory(handler):
    """把 MockTransport 包装成网关上游客户端工厂。"""
    return lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler))


async def test_register_enqueues_saas_sync_event(db_session: AsyncSession) -> None:
    """注册租户管理员后应写入旧 SaaS 同步 outbox 事件。"""
    resp = await auth_service.register(
        db_session,
        RegisterRequest(tenant_name="桥接公司", account="13800000001", password="pass123456", name="老板"),
    )
    event = (
        await db_session.execute(
            select(SaasSyncEvent).where(SaasSyncEvent.tenant_id == resp.tenant_id)
        )
    ).scalar_one()
    assert event.status == "pending"
    assert event.payload_json["tenantId"] == resp.tenant_id
    assert event.payload_json["userId"] == resp.user_id
    assert event.payload_json["role"] == "admin"
    assert event.payload_json["enabled"] is True


async def test_mint_delegated_token_contains_tenant_user_and_role(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """开启桥接后应签发可验签、aud=legacy-saas 的 RS256 委托令牌，并应用租户映射。"""
    private_pem, public_pem = _generate_rsa_pair()
    monkeypatch.setattr(settings, "saas_bridge_enabled", True)
    monkeypatch.setattr(settings, "saas_bridge_private_key_pem", private_pem)
    monkeypatch.setattr(settings, "saas_bridge_key_id", "kid-test")
    monkeypatch.setattr(settings, "saas_bridge_issuer", "yunqi-cloud")
    monkeypatch.setattr(settings, "saas_bridge_audience", "yunqi-saas")
    resp = await auth_service.register(
        db_session,
        RegisterRequest(tenant_name="令牌公司", account="13800000002", password="pass123456", name="管理员"),
    )
    monkeypatch.setattr(
        settings, "saas_bridge_tenant_map_json", json.dumps({resp.tenant_id: "tenant-001"})
    )
    token = await saas_service.mint_delegated_token(
        db_session, tenant_id=resp.tenant_id, user_id=resp.user_id
    )
    assert token
    claims = jwt.decode(
        token,
        public_pem,
        algorithms=["RS256"],
        audience="yunqi-saas",
        issuer="yunqi-cloud",
    )
    assert claims["sub"] == resp.user_id
    assert claims["userId"] == resp.user_id
    assert claims["platformTenantId"] == resp.tenant_id
    assert claims["tenantId"] == "tenant-001"
    assert claims["role"] == "admin"


async def test_authenticate_for_saas_returns_identity_and_rejects_bad_password(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """旧 SaaS 统一登录应复用平台校验并返回同一份租户/角色映射结果。"""
    resp = await auth_service.register(
        db_session,
        RegisterRequest(tenant_name="统一登录公司", account="boss@example.com", password="pass123456", name="老板"),
    )
    monkeypatch.setattr(settings, "saas_bridge_tenant_map_json", json.dumps({resp.tenant_id: "tenant-001"}))
    identity = await auth_service.authenticate_for_saas(db_session, "boss@example.com", "pass123456")
    assert identity["tenantId"] == "tenant-001"
    assert identity["platformTenantId"] == resp.tenant_id
    assert identity["userId"] == resp.user_id
    assert identity["username"] == "boss@example.com"
    assert identity["role"] == "admin"
    assert identity["enabled"] is True
    with pytest.raises(Exception) as exc_info:
        await auth_service.authenticate_for_saas(db_session, "boss@example.com", "wrong-password")
    assert getattr(exc_info.value, "code", "") == "INVALID_CREDENTIALS"


async def test_authenticate_for_saas_rejects_mfa_and_suspended_tenant(
    db_session: AsyncSession,
) -> None:
    """开启二次验证或租户停用时，旧 SaaS Web 登录必须拒绝。"""
    resp = await auth_service.register(
        db_session,
        RegisterRequest(tenant_name="停用公司", account="mfa@example.com", password="pass123456", name="管理员"),
    )
    user = await db_session.get(User, resp.user_id)
    assert user is not None
    user.mfa_enabled = True
    await db_session.flush()
    with pytest.raises(Exception) as exc_info:
        await auth_service.authenticate_for_saas(db_session, "mfa@example.com", "pass123456")
    assert getattr(exc_info.value, "code", "") == "MFA_REQUIRED"
    user.mfa_enabled = False
    tenant = await db_session.get(Tenant, resp.tenant_id)
    assert tenant is not None
    tenant.status = "suspended"
    await db_session.flush()
    with pytest.raises(Exception) as exc_info:
        await auth_service.authenticate_for_saas(db_session, "mfa@example.com", "pass123456")
    assert getattr(exc_info.value, "code", "") == "TENANT_SUSPENDED"


async def test_authenticate_for_saas_with_code_reuses_code_rules(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """旧 SaaS 验证码登录应复用平台验证码校验并返回同一份身份映射。"""
    resp = await auth_service.register(
        db_session,
        RegisterRequest(tenant_name="验证码登录公司", account="code@example.com", password="pass123456", name="验证码用户"),
    )
    monkeypatch.setattr(settings, "saas_bridge_tenant_map_json", json.dumps({resp.tenant_id: "tenant-001"}))
    await auth_repo.create_login_code(
        db_session,
        user_id=resp.user_id,
        email="code@example.com",
        code_hash=auth_service._hash_one_time_code("123456"),
        expires_at=datetime.now(timezone.utc) + timedelta(minutes=5),
    )
    identity = await auth_service.authenticate_for_saas_with_code(db_session, "code@example.com", "123456")
    assert identity["tenantId"] == "tenant-001"
    assert identity["platformTenantId"] == resp.tenant_id
    assert identity["userId"] == resp.user_id
    assert identity["role"] == "admin"
    assert identity["enabled"] is True
    # 验证码一次性消费后不可重复使用
    with pytest.raises(Exception) as exc_info:
        await auth_service.authenticate_for_saas_with_code(db_session, "code@example.com", "123456")
    assert getattr(exc_info.value, "code", "") == "LOGIN_CODE_INVALID"


async def test_gateway_injects_delegated_token_for_tool_call(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """工具调用时网关应注入委托令牌，且 initialize/tools list 不携带。"""
    private_pem, public_pem = _generate_rsa_pair()
    monkeypatch.setattr(settings, "saas_bridge_enabled", True)
    monkeypatch.setattr(settings, "saas_bridge_private_key_pem", private_pem)
    monkeypatch.setattr(settings, "encryption_key", Fernet.generate_key().decode())
    resp = await auth_service.register(
        db_session,
        RegisterRequest(tenant_name="网关公司", account="13800000003", password="pass123456", name="管理员"),
    )
    server = await mcp_service.create_server(
        db_session,
        tenant_id=resp.tenant_id,
        payload=McpServerCreate(
            name="旧 SaaS 网关",
            description="测试",
            upstream_url="https://legacy.example.com/mcp",
            tools=["search_projects"],
        ),
    )
    await mcp_service.create_grant(
        db_session,
        tenant_id=resp.tenant_id,
        payload=McpGrantCreate(server_id=server.id),
    )
    await db_session.commit()
    captured: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        captured.append({"method": body.get("method"), "headers": dict(request.headers)})
        method = body.get("method")
        if method == "initialize":
            return httpx.Response(
                200,
                json={"jsonrpc": "2.0", "id": body.get("id"), "result": {"protocolVersion": "2025-03-26"}},
                headers={"Mcp-Session-Id": "up-1"},
            )
        return httpx.Response(
            200,
            json={"jsonrpc": "2.0", "id": body.get("id"), "result": {"content": []}},
        )

    claims = {"sub": resp.user_id, "tenant_id": resp.tenant_id, "role": "管理员"}
    status, _body, headers = await mcp_service.handle_rpc(
        db_session,
        claims,
        server.id,
        {"jsonrpc": "2.0", "id": 1, "method": "initialize"},
        client_factory=_client_factory(handler),
    )
    assert status == 200
    assert "x-yunqi-delegated-token" not in captured[0]["headers"]
    status, _body, _ = await mcp_service.handle_rpc(
        db_session,
        claims,
        server.id,
        {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {"name": "search_projects", "arguments": {}},
        },
        session_id=headers["Mcp-Session-Id"],
        client_factory=_client_factory(handler),
    )
    assert status == 200
    token_header = captured[-1]["headers"].get("x-yunqi-delegated-token")
    assert token_header
    token_claims = jwt.decode(
        token_header, public_pem, algorithms=["RS256"], audience="yunqi-saas", issuer="yunqi-cloud"
    )
    assert token_claims["sub"] == resp.user_id
    assert token_claims["tenantId"] == resp.tenant_id