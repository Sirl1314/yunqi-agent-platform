"""usage 额度账本单元测试：试用额度、余额、超额拦截、幂等扣费与流水。"""

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.errors import AppError
from app.modules.usage import service


async def test_trial_grant_once_and_balance(db_session: AsyncSession) -> None:
    # 首次校验额度会发放当前账号自己的试用额度
    balance = await service.check_quota(db_session, "tenant-a", "u1")
    # 余额应等于配置的试用额度
    assert balance == settings.llm_trial_token_quota
    # 再校验一次，不能重复发放
    again = await service.check_quota(db_session, "tenant-a", "u1")
    # 余额保持不变
    assert again == settings.llm_trial_token_quota
    # 流水里只有当前账号的一条 trial grant
    ledger = await service.list_ledger(db_session, tenant_id="tenant-a", user_id="u1")
    # 仅一条
    assert len(ledger) == 1
    # 类型为 grant
    assert ledger[0].type == service.TYPE_GRANT


async def test_consume_idempotent_and_balance(db_session: AsyncSession) -> None:
    # 先拿当前账号的试用额度
    await service.ensure_trial_grant(db_session, "tenant-b", "u1")
    # 同一幂等键扣两次
    await service.consume(
        db_session, tenant_id="tenant-b", user_id="u1", amount=30, idempotency_key="k1"
    )
    await service.consume(
        db_session, tenant_id="tenant-b", user_id="u1", amount=30, idempotency_key="k1"
    )
    # 汇总当前账号余额只扣一次
    info = await service.get_balance(db_session, "tenant-b", "u1")
    # 余额等于试用额度减 30
    assert info.balance == settings.llm_trial_token_quota - 30
    # 消耗合计 30
    assert info.consumed == 30


async def test_accounts_isolated(db_session: AsyncSession) -> None:
    # 租户 A 扣费不影响租户 B
    await service.ensure_trial_grant(db_session, "tenant-a", "u1")
    await service.ensure_trial_grant(db_session, "tenant-b", "u1")
    # A 扣 50
    await service.consume(
        db_session, tenant_id="tenant-a", user_id="u1", amount=50, idempotency_key="ka"
    )
    # B 余额不受影响
    info_b = await service.get_balance(db_session, "tenant-b", "u1")
    # 仍是完整试用额度
    assert info_b.balance == settings.llm_trial_token_quota


async def test_accounts_in_same_tenant_are_isolated(db_session: AsyncSession) -> None:
    """同一租户内不同账号的余额必须完全隔离，不能共享一个租户额度池。"""
    # 同一租户 tenant-shared 下两个账号各自领取试用额度
    await service.ensure_trial_grant(db_session, "tenant-shared", "user-a")
    await service.ensure_trial_grant(db_session, "tenant-shared", "user-b")
    # user-a 消耗 30
    await service.consume(
        db_session, tenant_id="tenant-shared", user_id="user-a", amount=30, idempotency_key="shared-a"
    )
    # user-b 消耗 5
    await service.consume(
        db_session, tenant_id="tenant-shared", user_id="user-b", amount=5, idempotency_key="shared-b"
    )
    # user-a 只扣自己的 30
    info_a = await service.get_balance(db_session, "tenant-shared", "user-a")
    assert info_a.balance == settings.llm_trial_token_quota - 30
    assert info_a.consumed == 30
    # user-b 只扣自己的 5，不受 user-a 影响
    info_b = await service.get_balance(db_session, "tenant-shared", "user-b")
    assert info_b.balance == settings.llm_trial_token_quota - 5
    assert info_b.consumed == 5
    # 各自的流水只返回自己的发放与消耗
    ledger_a = await service.list_ledger(db_session, tenant_id="tenant-shared", user_id="user-a")
    ledger_b = await service.list_ledger(db_session, tenant_id="tenant-shared", user_id="user-b")
    assert len(ledger_a) == 2
    assert len(ledger_b) == 2


async def test_quota_exceeded_raises_402(db_session: AsyncSession) -> None:
    # 先拿当前账号试用额度
    await service.ensure_trial_grant(db_session, "tenant-c", "u1")
    # 把额度全部扣光
    await service.consume(
        db_session,
        tenant_id="tenant-c",
        user_id="u1",
        amount=settings.llm_trial_token_quota,
        idempotency_key="drain",
    )
    # 再次校验应抛 402
    with pytest.raises(AppError) as exc:
        await service.check_quota(db_session, "tenant-c", "u1")
    # 状态码与错误码都要对
    assert exc.value.status_code == 402
    assert exc.value.code == "QUOTA_EXCEEDED"


async def test_balance_never_negative(db_session: AsyncSession) -> None:
    """消耗超过发放时余额按 0 返回，不出现负数（余额不是预透支）。"""
    # 先领取当前账号的试用额度
    await service.ensure_trial_grant(db_session, "tenant-neg", "u1")
    # 消耗超过发放额度 250，模拟单次调用扣费超过剩余余额
    await service.consume(
        db_session,
        tenant_id="tenant-neg",
        user_id="u1",
        amount=settings.llm_trial_token_quota + 250,
        idempotency_key="over-consume-1",
    )
    # 账号余额最低为 0，消耗仍保留真实数值供审计对账
    info = await service.get_balance(db_session, "tenant-neg", "u1")
    assert info.balance == 0
    assert info.consumed == settings.llm_trial_token_quota + 250
    # 租户汇总余额同样最低为 0，不出现负数
    tenant_info = await service.get_tenant_balance(db_session, "tenant-neg")
    assert tenant_info.balance == 0
    # 模型额度校验仍按已用尽拦截
    with pytest.raises(AppError) as exc:
        await service.check_quota(db_session, "tenant-neg", "u1")
    assert exc.value.code == "QUOTA_EXCEEDED"


async def test_grant_adds_quota(db_session: AsyncSession) -> None:
    # 给指定账号发放 500 额度
    await service.grant(
        db_session, tenant_id="tenant-d", user_id="u1", amount=500, idempotency_key="recharge-1"
    )
    # 重复键不重复发放
    await service.grant(
        db_session, tenant_id="tenant-d", user_id="u1", amount=500, idempotency_key="recharge-1"
    )
    # 校验当前账号余额：试用额度 + 充值 500
    assert await service.check_quota(db_session, "tenant-d", "u1") == (
        settings.llm_trial_token_quota + 500
    )


async def test_report_usage_idempotent(db_session: AsyncSession) -> None:
    # 首次上报 30 token
    duplicate, balance = await service.report_usage(
        db_session,
        tenant_id="tenant-r",
        user_id="u-r",
        model="m1",
        prompt_tokens=20,
        completion_tokens=10,
        idempotency_key="report-1",
    )
    # 不是重复，余额扣 30
    assert duplicate is False
    assert balance == settings.llm_trial_token_quota - 30
    # 同幂等键再报一次，不重复扣
    duplicate2, balance2 = await service.report_usage(
        db_session,
        tenant_id="tenant-r",
        user_id="u-r",
        model="m1",
        prompt_tokens=20,
        completion_tokens=10,
        idempotency_key="report-1",
    )
    # 标记为重复，余额不变
    assert duplicate2 is True
    assert balance2 == settings.llm_trial_token_quota - 30
    # 另一个租户账号互不影响
    other = await service.get_balance(db_session, "tenant-r2", "u-other")
    assert other.balance == 0