"""租户级云端模型配置测试：管理员手动设置试用额度并按租户隔离生效。"""

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.modules.auth import service as auth_service
from app.modules.auth.schemas import RegisterRequest
from app.modules.llm_gateway import service as llm_service
from app.modules.llm_gateway.schemas import LlmTenantSettingsUpdate
from app.modules.usage import service as usage_service


async def _register_admin(db: AsyncSession, account: str, tenant_name: str):
    """注册一个租户管理员并返回令牌响应。"""
    # 走真实注册流程，自动创建管理员角色和权限点
    return await auth_service.register(
        db,
        RegisterRequest(tenant_name=tenant_name, account=account, password="pass123456", name="管理员"),
    )


async def test_llm_settings_default_and_manual_update(db_session: AsyncSession) -> None:
    """管理员可以把试用额度改为自定义值，首次发放使用新值，已发放后修改立即同步余额。"""
    # 注册管理员
    admin = await _register_admin(db_session, "13900008881", "云端配置公司")
    # 初始未自定义，返回环境默认值
    initial = await llm_service.get_tenant_settings(db_session, tenant_id=admin.tenant_id)
    assert initial.trial_token_quota == settings.llm_trial_token_quota
    assert initial.is_custom is False
    # 管理员手动改为 250000
    updated = await llm_service.update_tenant_settings(
        db_session,
        tenant_id=admin.tenant_id,
        user_id=admin.user_id,
        payload=LlmTenantSettingsUpdate(trial_token_quota=250000),
    )
    assert updated.trial_token_quota == 250000
    assert updated.is_custom is True
    # 首次发放试用额度应使用自定义值（只查当前管理员账号自己的额度）
    await usage_service.ensure_trial_grant(db_session, admin.tenant_id, admin.user_id)
    balance = await usage_service.get_balance(db_session, admin.tenant_id, admin.user_id)
    assert balance.granted == 250000
    assert balance.balance == 250000
    # 模拟消耗 500 tokens 后再改到 300000，已消耗部分保留，余额同步增加
    await usage_service.consume(
        db_session,
        tenant_id=admin.tenant_id,
        user_id=admin.user_id,
        amount=500,
        idempotency_key="test-consume-500",
    )
    await llm_service.update_tenant_settings(
        db_session,
        tenant_id=admin.tenant_id,
        user_id=admin.user_id,
        payload=LlmTenantSettingsUpdate(trial_token_quota=300000),
    )
    balance2 = await usage_service.get_balance(db_session, admin.tenant_id, admin.user_id)
    assert balance2.granted == 300000
    assert balance2.consumed == 500
    assert balance2.balance == 299500


async def test_llm_settings_applies_per_account_and_syncs_existing_grants(
    db_session: AsyncSession,
) -> None:
    """同一租户多个账号各自拥有独立试用余额，管理员改额度时同步所有已发放账号。"""
    # 注册租户管理员
    admin = await _register_admin(db_session, "13900008884", "多账号公司")
    # 再建一个同租户普通账号（不需要走注册，直接写入用户表即可）
    from app.modules.users.models import User

    member = User(
        tenant_id=admin.tenant_id,
        phone="13900008885",
        password_hash="x",
        name="普通成员",
        status="active",
    )
    db_session.add(member)
    await db_session.flush()
    # 管理员手动设置单账号试用额度 200000
    await llm_service.update_tenant_settings(
        db_session,
        tenant_id=admin.tenant_id,
        user_id=admin.user_id,
        payload=LlmTenantSettingsUpdate(trial_token_quota=200000),
    )
    # 两个账号各自领取自己的试用额度
    await usage_service.ensure_trial_grant(db_session, admin.tenant_id, admin.user_id)
    await usage_service.ensure_trial_grant(db_session, admin.tenant_id, member.id)
    # 管理员消耗 1000，普通成员余额仍为完整的 200000
    await usage_service.consume(
        db_session,
        tenant_id=admin.tenant_id,
        user_id=admin.user_id,
        amount=1000,
        idempotency_key="settings-account-a",
    )
    admin_balance = await usage_service.get_balance(db_session, admin.tenant_id, admin.user_id)
    member_balance = await usage_service.get_balance(db_session, admin.tenant_id, member.id)
    assert admin_balance.balance == 199000
    assert member_balance.balance == 200000
    # 管理员改额度到 250000，两个已发放账号的 grant 都要同步，消耗保留
    await llm_service.update_tenant_settings(
        db_session,
        tenant_id=admin.tenant_id,
        user_id=admin.user_id,
        payload=LlmTenantSettingsUpdate(trial_token_quota=250000),
    )
    admin_balance2 = await usage_service.get_balance(db_session, admin.tenant_id, admin.user_id)
    member_balance2 = await usage_service.get_balance(db_session, admin.tenant_id, member.id)
    assert admin_balance2.granted == 250000
    assert admin_balance2.consumed == 1000
    assert admin_balance2.balance == 249000
    assert member_balance2.granted == 250000
    assert member_balance2.consumed == 0
    assert member_balance2.balance == 250000


async def test_llm_settings_isolated_between_tenants(db_session: AsyncSession) -> None:
    """租户 A 设置试用额度不会影响租户 B 的默认值与发放额度。"""
    # 注册两个租户管理员
    admin_a = await _register_admin(db_session, "13900008882", "配置 A 公司")
    admin_b = await _register_admin(db_session, "13900008883", "配置 B 公司")
    # A 设置自定义额度
    await llm_service.update_tenant_settings(
        db_session,
        tenant_id=admin_a.tenant_id,
        user_id=admin_a.user_id,
        payload=LlmTenantSettingsUpdate(trial_token_quota=888888),
    )
    # B 仍保持默认配置
    settings_b = await llm_service.get_tenant_settings(db_session, tenant_id=admin_b.tenant_id)
    assert settings_b.trial_token_quota == settings.llm_trial_token_quota
    assert settings_b.is_custom is False
    # B 首次发放使用默认值而不是 A 的自定义值
    await usage_service.ensure_trial_grant(db_session, admin_b.tenant_id, admin_b.user_id)
    balance_b = await usage_service.get_balance(db_session, admin_b.tenant_id, admin_b.user_id)
    assert balance_b.granted == settings.llm_trial_token_quota