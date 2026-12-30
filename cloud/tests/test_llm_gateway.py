"""llm_gateway 单元测试：渠道选择、非流式/流式转发、额度拦截、失败记账。"""

import json
from collections.abc import AsyncIterator

import httpx
import pytest
from cryptography.fernet import Fernet
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from app.core.config import settings
from app.core.crypto import encrypt_secret
from app.core.errors import AppError
from app.db.base import Base
import app.db.models  # noqa: F401  # 注册所有表
from app.modules.llm_gateway import repository as llm_repo
from app.modules.llm_gateway import service as llm_service
from app.modules.llm_gateway.models import LlmCall
from app.modules.usage import service as usage_service

# 测试用租户与用户 ID（SQLite 不校验外键）
TENANT = "tenant-llm"
USER = "user-llm"
CLAIMS = {"sub": USER, "tenant_id": TENANT, "role": "用户"}


@pytest.fixture
async def session_factory() -> AsyncIterator[async_sessionmaker]:
    """独立的内存库会话工厂，便于流式记账用新会话读取结果。"""
    # 内存 SQLite 引擎，StaticPool 保证多会话共享同一个库
    engine = create_async_engine(
        "sqlite+aiosqlite://",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )
    # 建表
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    # 暴露会话工厂
    yield async_sessionmaker(engine, expire_on_commit=False)
    # 释放引擎
    await engine.dispose()


def _client_factory(handler) -> llm_service.ClientFactory:
    """把 MockTransport 处理器包成客户端工厂。"""
    # 每次调用创建走 MockTransport 的客户端
    return lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler))


async def test_select_channel_private_first_and_weights(session_factory) -> None:
    # 开一个会话准备数据
    async with session_factory() as db:
        # 平台渠道（高权重）
        await llm_repo.create_channel(
            db,
            name="platform",
            base_url="http://platform",
            models_json=["m1"],
            weight=100,
        )
        # 本租户私有渠道（低权重也应优先）
        await llm_repo.create_channel(
            db,
            name="private",
            base_url="http://private",
            models_json=["m1"],
            tenant_id=TENANT,
            weight=1,
        )
        # 其他租户的私有渠道（不可见）
        await llm_repo.create_channel(
            db,
            name="other-tenant",
            base_url="http://other",
            models_json=["m1"],
            tenant_id="other-tenant",
            weight=999,
        )
        # 提交
        await db.commit()
        # 选渠道应命中本租户私有渠道
        channel = await llm_service.select_channel(db, tenant_id=TENANT, model="m1")
        # 断言名称
        assert channel.name == "private"
        # 其他租户的模型不可用
        with pytest.raises(AppError) as exc:
            await llm_service.select_channel(db, tenant_id=TENANT, model="secret-only")
        # 404 错误码
        assert exc.value.code == "MODEL_NOT_AVAILABLE"
        # 其他租户独家模型对本租户不可见
        await llm_repo.create_channel(
            db,
            name="other-only",
            base_url="http://other",
            models_json=["secret-only"],
            tenant_id="other-tenant",
        )
        # 再次选择应仍不可用
        with pytest.raises(AppError) as exc2:
            await llm_service.select_channel(db, tenant_id=TENANT, model="secret-only")
        # 确认不会跨租户泄漏
        assert exc2.value.code == "MODEL_NOT_AVAILABLE"


async def test_chat_completions_non_stream_records_usage(
    session_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 测试环境生成临时 Fernet 密钥用于加解密渠道 Key
    monkeypatch.setattr(
        "app.core.crypto.settings.encryption_key", Fernet.generate_key().decode()
    )
    # 捕获上游收到的请求
    captured: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        # 记录请求地址与鉴权头
        captured["url"] = str(request.url)
        captured["auth"] = request.headers.get("authorization")
        captured["body"] = json.loads(request.content)
        # 返回带 usage 的标准响应
        return httpx.Response(
            200,
            json={
                "id": "cmpl-1",
                "choices": [{"message": {"role": "assistant", "content": "你好"}}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
            },
        )

    # 准备渠道
    async with session_factory() as db:
        # 平台渠道，带加密 Key
        await llm_repo.create_channel(
            db,
            name="platform",
            base_url="https://api.example.com/v1",
            models_json=["demo-model"],
            api_key_encrypted=encrypt_secret("sk-test"),
        )
        # 提交
        await db.commit()
        # 发起非流式调用
        resp = await llm_service.chat_completions(
            db,
            CLAIMS,
            {"model": "demo-model", "messages": [{"role": "user", "content": "hi"}]},
            client_factory=_client_factory(handler),
        )
        # 返回 JSONResponse 且状态 200
        assert resp.status_code == 200
        # 响应体原样透传
        assert json.loads(resp.body)["id"] == "cmpl-1"
        # 上游地址拼装正确
        assert captured["url"] == "https://api.example.com/v1/chat/completions"
        # 鉴权头带解密后的 Key
        assert captured["auth"] == "Bearer sk-test"
        # 查调用记录
        calls = (await db.execute(select(LlmCall))).scalars().all()
        # 恰好一条成功记录
        assert len(calls) == 1
        assert calls[0].status == "success"
        assert calls[0].total_tokens == 15
        assert calls[0].cost == 15
        # 余额已扣当前账号 15
        balance = await usage_service.get_balance(db, TENANT, USER)
        assert balance.balance == settings.llm_trial_token_quota - 15


async def test_chat_completions_quota_isolated_between_accounts(session_factory) -> None:
    """同一租户不同账号调用云端模型时，扣费与余额必须按账号隔离。"""
    # 第二个同租户账号的 claims
    claims_b = {"sub": "user-llm-2", "tenant_id": TENANT, "role": "用户"}

    def handler(request: httpx.Request) -> httpx.Response:
        # 每次调用都返回 15 token 用量
        return httpx.Response(
            200,
            json={
                "id": "cmpl-shared",
                "choices": [{"message": {"role": "assistant", "content": "ok"}}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
            },
        )

    # 准备平台渠道
    async with session_factory() as db:
        # 创建一个所有租户可用的平台渠道
        await llm_repo.create_channel(
            db, name="platform", base_url="https://api.example.com/v1", models_json=["demo-model"]
        )
        # 提交渠道
        await db.commit()
        # 账号 A 调用一次，扣 15
        await llm_service.chat_completions(
            db,
            CLAIMS,
            {"model": "demo-model", "messages": [{"role": "user", "content": "hi"}]},
            client_factory=_client_factory(handler),
        )
        # 账号 B 调用一次，扣 15
        await llm_service.chat_completions(
            db,
            claims_b,
            {"model": "demo-model", "messages": [{"role": "user", "content": "hi"}]},
            client_factory=_client_factory(handler),
        )
        # 账号 A 只扣自己的 15
        balance_a = await usage_service.get_balance(db, TENANT, USER)
        assert balance_a.balance == settings.llm_trial_token_quota - 15
        # 账号 B 也只扣自己的 15，不叠加账号 A 的消耗
        balance_b = await usage_service.get_balance(db, TENANT, "user-llm-2")
        assert balance_b.balance == settings.llm_trial_token_quota - 15
        # 账号 A 余额不能变成扣 30
        assert balance_a.consumed == 15
        assert balance_b.consumed == 15


async def test_chat_completions_quota_exceeded_402(session_factory) -> None:
    # 上游被调用的次数
    called = {"count": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        # 额度不足时不应该打到上游
        called["count"] += 1
        return httpx.Response(200, json={})

    # 准备渠道并耗尽额度
    async with session_factory() as db:
        # 渠道
        await llm_repo.create_channel(
            db, name="platform", base_url="https://api.example.com/v1", models_json=["demo-model"]
        )
        # 领取当前账号试用额度并全部扣光
        await usage_service.ensure_trial_grant(db, TENANT, USER)
        await usage_service.consume(
            db,
            tenant_id=TENANT,
            user_id=USER,
            amount=settings.llm_trial_token_quota,
            idempotency_key="drain",
        )
        # 提交
        await db.commit()
        # 调用应被 402 拦截
        with pytest.raises(AppError) as exc:
            await llm_service.chat_completions(
                db,
                CLAIMS,
                {"model": "demo-model", "messages": [{"role": "user", "content": "hi"}]},
                client_factory=_client_factory(handler),
            )
        # 402 + 额度错误码
        assert exc.value.status_code == 402
        assert exc.value.code == "QUOTA_EXCEEDED"
        # 上游一次都没被调用
        assert called["count"] == 0


async def test_chat_completions_upstream_error_recorded(session_factory) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        # 模拟上游返回 401
        return httpx.Response(401, json={"error": "invalid key"})

    # 准备渠道
    async with session_factory() as db:
        # 渠道
        await llm_repo.create_channel(
            db, name="platform", base_url="https://api.example.com/v1", models_json=["demo-model"]
        )
        # 提交
        await db.commit()
        # 调用应抛 502
        with pytest.raises(AppError) as exc:
            await llm_service.chat_completions(
                db,
                CLAIMS,
                {"model": "demo-model", "messages": [{"role": "user", "content": "hi"}]},
                client_factory=_client_factory(handler),
            )
        # 502 错误码
        assert exc.value.status_code == 502
        assert exc.value.code == "LLM_UPSTREAM_ERROR"
    # 换新会话确认失败记录已提交且余额未扣
    async with session_factory() as db2:
        # 查调用记录
        calls = (await db2.execute(select(LlmCall))).scalars().all()
        # 一条失败记录
        assert len(calls) == 1
        assert calls[0].status == "error"
        assert calls[0].error_code == "UPSTREAM_HTTP_401"
        # 余额仍是当前账号的试用额度全部
        balance = await usage_service.get_balance(db2, TENANT, USER)
        assert balance.balance == settings.llm_trial_token_quota


async def test_chat_completions_stream_relays_and_records(session_factory) -> None:
    # 上游 SSE 响应内容：两个增量 + 带 usage 的结尾 + DONE
    chunks = [
        b'data: {"choices":[{"delta":{"content":"\xe4\xbd\xa0"}}]}\n\n',
        b'data: {"choices":[{"delta":{"content":"\xe5\xa5\xbd"}}]}\n\n',
        b'data: {"choices":[],"usage":{"prompt_tokens":8,"completion_tokens":7}}\n\n',
        b"data: [DONE]\n\n",
    ]

    def handler(request: httpx.Request) -> httpx.Response:
        # 返回 SSE 流
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=b"".join(chunks),
        )

    # 准备渠道
    async with session_factory() as db:
        # 渠道
        await llm_repo.create_channel(
            db, name="platform", base_url="https://api.example.com/v1", models_json=["demo-model"]
        )
        # 提交
        await db.commit()
        # 发起流式调用，记账用独立会话工厂
        resp = await llm_service.chat_completions(
            db,
            CLAIMS,
            {"model": "demo-model", "messages": [{"role": "user", "content": "hi"}], "stream": True},
            client_factory=_client_factory(handler),
            session_factory=session_factory,
        )
        # 收齐全部流式字节
        received = b""
        # 遍历响应体
        async for part in resp.body_iterator:
            # 累计内容
            received += part if isinstance(part, bytes) else part.encode()
        # 客户端收到的内容与上游一致
        assert received == b"".join(chunks)
    # 流结束后换新会话检查记账结果
    async with session_factory() as db2:
        # 查调用记录
        calls = (await db2.execute(select(LlmCall))).scalars().all()
        # 一条流式成功记录
        assert len(calls) == 1
        # 标记为流式
        assert calls[0].streamed is True
        # 采用上游 usage
        assert calls[0].prompt_tokens == 8
        assert calls[0].completion_tokens == 7
        # 余额已扣当前账号 15
        balance = await usage_service.get_balance(db2, TENANT, USER)
        assert balance.balance == settings.llm_trial_token_quota - 15


async def test_chat_completions_validation(session_factory) -> None:
    # 开一个会话
    async with session_factory() as db:
        # 缺 model 抛 400
        with pytest.raises(AppError) as exc:
            await llm_service.chat_completions(
                db, CLAIMS, {"messages": [{"role": "user", "content": "hi"}]}
            )
        # 断言状态码
        assert exc.value.status_code == 400
        # 缺 messages 抛 400
        with pytest.raises(AppError) as exc2:
            await llm_service.chat_completions(db, CLAIMS, {"model": "demo-model"})
        # 断言状态码
        assert exc2.value.status_code == 400
        # 缺 tenant_id 的 token 直接 403
        with pytest.raises(AppError) as exc3:
            await llm_service.chat_completions(
                db, {"sub": USER}, {"model": "demo-model", "messages": [{"role": "user"}]}
            )
        # 断言状态码
        assert exc3.value.status_code == 403


def test_router_requires_auth() -> None:
    """网关与额度接口未登录必须 401，不能匿名调用。"""
    # 导入应用构造测试客户端（不触碰真实数据库，缺 token 在鉴权依赖处就拦截）
    from fastapi.testclient import TestClient

    from app.main import app

    # 构造同步测试客户端
    with TestClient(app) as client:
        # 未带 Bearer 调用网关应 401
        resp = client.post(
            "/api/v1/llm/v1/chat/completions",
            json={"model": "demo-model", "messages": [{"role": "user", "content": "hi"}]},
        )
        # 断言 401
        assert resp.status_code == 401
        # 未带 Bearer 查额度应 401
        resp2 = client.get("/api/v1/usage/balance")
        # 断言 401
        assert resp2.status_code == 401