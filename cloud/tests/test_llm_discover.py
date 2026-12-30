"""自动拉取上游模型列表测试：解析、复用已保存 Key、跨租户隔离与错误提示。"""

import pytest
import httpx
from cryptography.fernet import Fernet
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.crypto import encrypt_secret
from app.core.errors import AppError
from app.modules.llm_gateway import repository as llm_repo
from app.modules.llm_gateway import service as llm_service
from app.modules.llm_gateway.schemas import LlmModelDiscoverRequest


def _client_factory(handler) -> llm_service.ClientFactory:
    """把 MockTransport 处理器包装成客户端工厂。"""
    # 每次调用都创建走 MockTransport 的客户端
    return lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler))


async def test_discover_models_parses_list_and_sends_bearer(db_session: AsyncSession) -> None:
    """填写 Base URL 与 API Key 时请求 /models 并解析去重模型 ID。"""
    # 记录上游请求信息
    captured: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        # 记录地址和鉴权头
        captured["url"] = str(request.url)
        captured["auth"] = request.headers.get("authorization")
        # 返回带重复项的 OpenAI 兼容模型列表
        return httpx.Response(
            200,
            json={
                "object": "list",
                "data": [
                    {"id": "deepseek-chat"},
                    {"id": "deepseek-reasoner"},
                    {"id": "deepseek-chat"},
                    {"id": "  qwen-max  "},
                ],
            },
        )

    # 调服务层拉取模型
    result = await llm_service.discover_models(
        db_session,
        tenant_id="tenant-discover",
        payload=LlmModelDiscoverRequest(
            base_url="https://api.example.com/v1/",
            api_key="sk-test-key",
        ),
        client_factory=_client_factory(handler),
    )
    # 请求地址应规范为 /v1/models
    assert captured["url"] == "https://api.example.com/v1/models"
    # 请求头应带 Bearer Key
    assert captured["auth"] == "Bearer sk-test-key"
    # 返回去重并清理空白的模型 ID
    assert result.endpoint == "https://api.example.com/v1/models"
    assert result.models == ["deepseek-chat", "deepseek-reasoner", "qwen-max"]


async def test_discover_models_reuses_saved_channel_key(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """编辑已有租户渠道时未填新 Key 可复用云端加密保存的 Key，且不跨租户。"""
    # 测试环境临时生成 Fernet 密钥
    monkeypatch.setattr(
        "app.core.crypto.settings.encryption_key", Fernet.generate_key().decode()
    )
    # 记录鉴权头
    captured: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        # 记录鉴权头并返回模型
        captured["auth"] = request.headers.get("authorization")
        return httpx.Response(200, json={"data": [{"id": "saved-model"}]})

    # 创建本租户私有渠道并保存加密 Key
    channel = await llm_repo.create_channel(
        db_session,
        name="租户渠道",
        base_url="https://api.example.com/v1",
        models_json=["saved-model"],
        tenant_id="tenant-a",
        api_key_encrypted=encrypt_secret("sk-saved-key"),
    )
    # 提交渠道
    await db_session.commit()
    # 不传 api_key，只传 channel_id
    result = await llm_service.discover_models(
        db_session,
        tenant_id="tenant-a",
        payload=LlmModelDiscoverRequest(
            base_url="https://api.example.com/v1",
            channel_id=channel.id,
        ),
        client_factory=_client_factory(handler),
    )
    # 应解密出已保存 Key 并附带 Bearer
    assert captured["auth"] == "Bearer sk-saved-key"
    # 返回解析出的模型
    assert result.models == ["saved-model"]
    # 其他租户不能复用该渠道 ID
    with pytest.raises(AppError) as exc:
        await llm_service.discover_models(
            db_session,
            tenant_id="tenant-b",
            payload=LlmModelDiscoverRequest(
                base_url="https://api.example.com/v1",
                channel_id=channel.id,
            ),
            client_factory=_client_factory(handler),
        )
    # 对不可见渠道按不存在处理
    assert exc.value.code == "LLM_CHANNEL_NOT_FOUND"


async def test_discover_models_errors_are_readable(db_session: AsyncSession) -> None:
    """401、404、空列表与不可达都要转成可读错误码。"""
    # 401 无权限
    with pytest.raises(AppError) as unauthorized:
        await llm_service.discover_models(
            db_session,
            tenant_id="tenant-error",
            payload=LlmModelDiscoverRequest(base_url="https://api.example.com/v1"),
            client_factory=_client_factory(lambda request: httpx.Response(401, json={})),
        )
    # 错误码应明确区分
    assert unauthorized.value.code == "LLM_MODELS_UNAUTHORIZED"

    # 404 不支持 /models
    with pytest.raises(AppError) as not_found:
        await llm_service.discover_models(
            db_session,
            tenant_id="tenant-error",
            payload=LlmModelDiscoverRequest(base_url="https://api.example.com/v1"),
            client_factory=_client_factory(lambda request: httpx.Response(404, json={})),
        )
    # 提示应引导检查 Base URL
    assert not_found.value.code == "LLM_MODELS_ENDPOINT_NOT_FOUND"

    # 空列表
    with pytest.raises(AppError) as empty:
        await llm_service.discover_models(
            db_session,
            tenant_id="tenant-error",
            payload=LlmModelDiscoverRequest(base_url="https://api.example.com/v1"),
            client_factory=_client_factory(lambda request: httpx.Response(200, json={"data": []})),
        )
    # 错误码表示空模型列表
    assert empty.value.code == "LLM_MODELS_EMPTY"

    # 网络不可达
    def unreachable(request: httpx.Request) -> httpx.Response:
        # 模拟连接失败
        raise httpx.ConnectError("boom", request=request)

    with pytest.raises(AppError) as network:
        await llm_service.discover_models(
            db_session,
            tenant_id="tenant-error",
            payload=LlmModelDiscoverRequest(base_url="https://api.example.com/v1"),
            client_factory=_client_factory(unreachable),
        )
    # 错误码表示连不上上游
    assert network.value.code == "LLM_MODELS_UNREACHABLE"

    # 兼容 {models:[{name}]} 和直接数组结构
    assert llm_service.models_url("https://api.example.com/v1/chat/completions") == (
        "https://api.example.com/v1/models"
    )
    assert llm_service.extract_model_ids({"models": [{"name": "m-a"}, {"id": "m-b"}]}) == [
        "m-a",
        "m-b",
    ]
    assert llm_service.extract_model_ids(["m-c", {"model": "m-d"}, "m-c"]) == ["m-c", "m-d"]