"""llm_gateway 渠道管理测试：租户隔离 CRUD、Key 加密、平台渠道只读、/v1/models 列表。"""

import pytest
from cryptography.fernet import Fernet
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.modules.llm_gateway import repository as llm_repo
from app.modules.llm_gateway import service as llm_service
from app.modules.llm_gateway.schemas import LlmChannelCreate, LlmChannelUpdate

# 测试租户
TENANT = "tenant-ch"
OTHER_TENANT = "tenant-ch-other"


@pytest.fixture(autouse=True)
def _encryption_key(monkeypatch: pytest.MonkeyPatch) -> None:
    """每个测试使用临时 Fernet 密钥。"""
    # 注入测试密钥
    monkeypatch.setattr("app.core.crypto.settings.encryption_key", Fernet.generate_key().decode())


async def test_channel_crud_and_isolation(db_session: AsyncSession) -> None:
    """租户可创建/修改/删除自己的渠道；平台与其他租户渠道不可改。"""
    # 创建租户私有渠道
    created = await llm_service.create_channel(
        db_session,
        tenant_id=TENANT,
        payload=LlmChannelCreate(
            name="我的中转",
            provider="openai-compatible",
            base_url="https://relay.example.com/v1",
            api_key="sk-secret",
            models=["demo-model", "demo-model", " demo-model "],
            weight=10,
        ),
    )
    # 模型列表自动去重去空格
    assert created.models == ["demo-model"]
    # 只返回是否配置 Key，不泄露明文
    assert created.has_api_key is True
    assert "sk-secret" not in created.model_dump_json()
    # 库里存的是密文
    row = await llm_repo.get_visible_channel(db_session, tenant_id=TENANT, channel_id=created.id)
    assert row is not None
    assert row.api_key_encrypted != "sk-secret"

    # 更新渠道：留空 api_key 保留原值
    changed = await llm_service.update_channel(
        db_session,
        tenant_id=TENANT,
        channel_id=created.id,
        payload=LlmChannelUpdate(name="改名中转", weight=500),
    )
    assert changed.name == "改名中转"
    assert changed.weight == 500
    assert changed.has_api_key is True

    # 清空 Key
    cleared = await llm_service.update_channel(
        db_session,
        tenant_id=TENANT,
        channel_id=created.id,
        payload=LlmChannelUpdate(clear_api_key=True),
    )
    assert cleared.has_api_key is False

    # 其他租户查不到也改不了
    with pytest.raises(AppError) as exc:
        await llm_service.update_channel(
            db_session,
            tenant_id=OTHER_TENANT,
            channel_id=created.id,
            payload=LlmChannelUpdate(name="越权"),
        )
    assert exc.value.code == "LLM_CHANNEL_NOT_FOUND"

    # 平台托管渠道：本租户可见但只读
    platform = await llm_repo.create_channel(
        db_session,
        name="平台渠道",
        base_url="https://platform.example.com/v1",
        models_json=["platform-model"],
        tenant_id=None,
    )
    with pytest.raises(AppError) as exc2:
        await llm_service.update_channel(
            db_session,
            tenant_id=TENANT,
            channel_id=platform.id,
            payload=LlmChannelUpdate(name="改平台"),
        )
    assert exc2.value.code == "LLM_CHANNEL_READONLY"
    with pytest.raises(AppError) as exc3:
        await llm_service.delete_channel(db_session, tenant_id=TENANT, channel_id=platform.id)
    assert exc3.value.code == "LLM_CHANNEL_READONLY"

    # 删除自己的渠道
    await llm_service.delete_channel(db_session, tenant_id=TENANT, channel_id=created.id)
    # 删除后不可见
    assert await llm_repo.get_visible_channel(db_session, tenant_id=TENANT, channel_id=created.id) is None


async def test_platform_admin_creates_official_channel(db_session: AsyncSession) -> None:
    """阶段 21H：平台租户管理员建渠道时落为官方托管渠道（tenant_id 为空、scope=platform）。"""
    # 平台租户管理员创建渠道（router 层传 is_platform=True）
    created = await llm_service.create_channel(
        db_session,
        tenant_id="platform-tenant",
        payload=LlmChannelCreate(
            name="云栖官方模型",
            provider="deepseek",
            base_url="https://coding101.site/v1",
            api_key="sk-official",
            models=["deepseek-v4.1-flash-1214"],
        ),
        is_platform=True,
    )
    # 视图 scope 为 platform
    assert created.scope == "platform"
    # 视图不暴露租户绑定
    assert created.tenant_id is None
    # 库里渠道 tenant_id 为空（官方托管）
    row = await llm_repo.get_visible_channel(db_session, tenant_id="platform-tenant", channel_id=created.id)
    assert row is not None
    assert row.tenant_id is None

    # 平台租户管理员可编辑官方渠道
    changed = await llm_service.update_channel(
        db_session,
        tenant_id="platform-tenant",
        channel_id=created.id,
        payload=LlmChannelUpdate(name="云栖官方模型（改）"),
        is_platform=True,
    )
    assert changed.name == "云栖官方模型（改）"

    # 普通租户不能编辑官方渠道
    with pytest.raises(AppError) as exc:
        await llm_service.update_channel(
            db_session,
            tenant_id=TENANT,
            channel_id=created.id,
            payload=LlmChannelUpdate(name="越权修改"),
        )
    assert exc.value.code == "LLM_CHANNEL_READONLY"

    # 平台租户管理员可删除官方渠道
    await llm_service.delete_channel(db_session, tenant_id="platform-tenant", channel_id=created.id, is_platform=True)
    assert await llm_repo.get_visible_channel(db_session, tenant_id="platform-tenant", channel_id=created.id) is None


async def test_list_models_only_visible_active_and_unique(db_session: AsyncSession) -> None:
    """/v1/models 只返回本租户可见、启用的渠道模型，并去重。"""
    # 平台渠道
    await llm_repo.create_channel(
        db_session,
        name="platform",
        base_url="https://platform.example.com/v1",
        models_json=["shared-model", "platform-only"],
        provider="openai-compatible",
    )
    # 本租户私有渠道，重复 shared-model
    await llm_repo.create_channel(
        db_session,
        name="private",
        base_url="https://private.example.com/v1",
        models_json=["shared-model", "private-only"],
        tenant_id=TENANT,
        provider="deepseek",
    )
    # 本租户停用渠道，不应出现
    await llm_repo.create_channel(
        db_session,
        name="disabled",
        base_url="https://disabled.example.com/v1",
        models_json=["disabled-model"],
        tenant_id=TENANT,
        status="disabled",
    )
    # 其他租户渠道，不应出现
    await llm_repo.create_channel(
        db_session,
        name="other",
        base_url="https://other.example.com/v1",
        models_json=["other-only"],
        tenant_id=OTHER_TENANT,
    )
    await db_session.commit()

    # 调用模型列表
    result = await llm_service.list_models(db_session, {"sub": "u1", "tenant_id": TENANT})
    # OpenAI 兼容结构
    assert result["object"] == "list"
    # 提取模型 ID
    ids = [item["id"] for item in result["data"]]
    # 去重且只包含可见启用模型；同名模型以租户渠道为准（与调用选渠道优先级一致）
    assert ids == ["shared-model", "platform-only", "private-only"]
    # 每项具备 OpenAI 模型字段
    assert all(item["object"] == "model" for item in result["data"])
    # 阶段 21H：scope 给桌面端按「云栖官方 / 本租户」分组，租户渠道覆盖平台渠道
    scope_map = {item["id"]: item["scope"] for item in result["data"]}
    # 租户渠道覆盖同名平台模型，scope 应为 tenant
    assert scope_map["shared-model"] == "tenant"
    # 平台渠道独有的模型 scope 为 platform
    assert scope_map["platform-only"] == "platform"
    # 租户私有模型 scope 为 tenant
    assert scope_map["private-only"] == "tenant"

    # 缺少租户的 token 被拒绝
    with pytest.raises(AppError) as exc:
        await llm_service.list_models(db_session, {"sub": "u1"})
    assert exc.value.code == "TENANT_REQUIRED"