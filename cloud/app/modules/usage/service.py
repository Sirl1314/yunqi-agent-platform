"""usage 业务规则：账号级试用额度发放、余额计算、额度校验与扣减。"""

from typing import Any
from uuid import uuid4

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.errors import AppError
# 读取租户级云端模型配置，用于解析管理员手动覆盖的试用额度
from app.modules.audit import service as audit_service
from app.modules.auth import repository as auth_repo
from app.modules.llm_gateway import repository as llm_repo
from app.modules.notifications import service as notif_service
from app.modules.tenants.models import Tenant
from app.modules.usage import repository as usage_repo
from app.modules.usage.models import TokenGrantBatch, UsageLedger
from app.modules.usage.schemas import (
    TokenGrantBatchView,
    TokenGrantRecipientTenant,
    TokenGrantRecipientUser,
    TokenGrantRecipientsView,
    TokenGrantResult,
    UsageBalance,
    UsageLedgerView,
)
from app.modules.users.models import User

# 流水类型常量，避免各处手写字符串拼错
TYPE_GRANT = "grant"
TYPE_CONSUME = "consume"
TYPE_REFUND = "refund"


def _trial_grant_key(tenant_id: str, user_id: str) -> str:
    """账号试用额度的幂等键：同一租户下每个账号只会发放一次。"""
    # 用租户 ID + 账号 ID 拼出固定键，实现账号级隔离且重复调用不会重复发放
    return f"trial-grant:{tenant_id}:{user_id}"


def _tenant_trial_grant_prefix(tenant_id: str) -> str:
    """返回某租户所有账号试用发放幂等键的公共前缀。"""
    # 末尾冒号保证不会误匹配旧版 tenant_id 单独的租户级发放行
    return f"trial-grant:{tenant_id}:"


async def effective_trial_token_quota(db: AsyncSession, tenant_id: str) -> int:
    """解析租户当前生效的单账号试用额度：优先取管理员手动配置，否则回落环境默认值。"""
    # 查租户级云端模型配置
    setting = await llm_repo.get_tenant_setting(db, tenant_id=tenant_id)
    # 管理员手动配置过就优先使用
    if setting is not None and setting.trial_token_quota is not None:
        return setting.trial_token_quota
    # 未配置时使用云端环境默认值
    return settings.llm_trial_token_quota


async def ensure_trial_grant(db: AsyncSession, tenant_id: str, user_id: str) -> None:
    """确保当前账号已领取自己的试用额度：首次访问时按配置发放一次，已发过直接跳过。"""
    # 生成该账号专属的幂等键
    grant_key = _trial_grant_key(tenant_id, user_id)
    # 先查幂等键是否已存在
    existing = await usage_repo.get_by_idempotency_key(
        db, tenant_id=tenant_id, idempotency_key=grant_key
    )
    # 已发放过就不再重复发放
    if existing is not None:
        return
    # 解析当前租户生效的单账号试用额度（管理员可手动覆盖）
    quota = await effective_trial_token_quota(db, tenant_id)
    # 按生效额度给当前账号写一条 grant 流水
    await usage_repo.create_entry(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        type=TYPE_GRANT,
        amount=quota,
        idempotency_key=grant_key,
        meter="chat.tokens",
        meta={"reason": "trial", "account_scoped": True},
    )


async def ensure_tenant_trial_grants(db: AsyncSession, tenant_id: str) -> None:
    """为租户内所有正常状态账号补齐账号级试用发放，供治理总览做租户汇总。"""
    # 查询该租户下全部正常状态账号 ID
    user_ids = await usage_repo.list_active_user_ids(db, tenant_id=tenant_id)
    # 逐个账号幂等发放，已发过的账号会自动跳过
    for user_id in user_ids:
        # 发放当前账号自己的试用额度
        await ensure_trial_grant(db, tenant_id, user_id)


async def sync_trial_grant_amount(db: AsyncSession, *, tenant_id: str, amount: int) -> int:
    """管理员修改单个账号试用额度后，同步该租户所有已发放账号的试用流水。"""
    # 查该租户所有账号级试用发放流水（前缀带冒号，不包含旧版租户级总发放）
    entries = await usage_repo.list_entries_by_key_prefix(
        db, tenant_id=tenant_id, prefix=_tenant_trial_grant_prefix(tenant_id)
    )
    # 逐条更新发放数量，已消耗流水保持不变
    for entry in entries:
        # 更新发放额后余额按新额度重新汇总
        await usage_repo.update_entry_amount(db, entry=entry, amount=amount)
    # 返回同步的账号流水条数，便于审计
    return len(entries)


async def get_balance(db: AsyncSession, tenant_id: str, user_id: str) -> UsageBalance:
    """汇总指定账号自己的额度余额，禁止读取同租户其他账号流水。"""
    # 当前账号发放 + 退回合计（强制 user_id 过滤）
    granted = await usage_repo.sum_amount(
        db, tenant_id=tenant_id, user_id=user_id, types=(TYPE_GRANT, TYPE_REFUND)
    )
    # 计算当前账号消耗合计（强制 user_id 过滤）
    consumed = await usage_repo.sum_amount(
        db, tenant_id=tenant_id, user_id=user_id, types=(TYPE_CONSUME,)
    )
    # 先算发放减消耗的原始差值
    raw_balance = granted - consumed
    # 余额不是预透支，消耗超过发放时按 0 计，不出现负数
    balance = max(0, raw_balance)
    # 组装账号余额视图
    return UsageBalance(
        tenant_id=tenant_id,
        user_id=user_id,
        balance=balance,
        granted=granted,
        consumed=consumed,
    )


async def get_tenant_balance(db: AsyncSession, tenant_id: str) -> UsageBalance:
    """汇总租户内所有账号级流水，供治理总览等租户级报表使用。"""
    # 汇总所有账号级发放 + 退回，忽略历史租户级 grant 行避免重复计算
    granted = await usage_repo.sum_tenant_account_amount(
        db, tenant_id=tenant_id, types=(TYPE_GRANT, TYPE_REFUND)
    )
    # 汇总所有账号级消耗
    consumed = await usage_repo.sum_tenant_account_amount(
        db, tenant_id=tenant_id, types=(TYPE_CONSUME,)
    )
    # 先算租户发放减消耗的原始差值
    raw_balance = granted - consumed
    # 余额不是预透支，消耗超过发放时按 0 计，不出现负数
    balance = max(0, raw_balance)
    # 组装租户汇总视图
    return UsageBalance(
        tenant_id=tenant_id,
        user_id=None,
        balance=balance,
        granted=granted,
        consumed=consumed,
    )


async def check_quota(db: AsyncSession, tenant_id: str, user_id: str) -> int:
    """校验当前账号额度是否够发起一次调用，余额 <= 0 抛 402 拦截。"""
    # 首次访问先保证当前账号自己的试用额度已发放
    await ensure_trial_grant(db, tenant_id, user_id)
    # 计算当前账号余额
    info = await get_balance(db, tenant_id, user_id)
    # 余额不足直接拦截，返回 402 让桌面端提示续费
    if info.balance <= 0:
        raise AppError("QUOTA_EXCEEDED", "模型调用额度已用完，请续费或联系管理员", 402)
    # 返回当前可用余额
    return info.balance


async def consume(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str | None,
    amount: int,
    idempotency_key: str,
    meter: str = "chat.tokens",
    ref_id: str | None = None,
    meta: dict[str, Any] | None = None,
) -> UsageLedger | None:
    """扣减额度：按幂等键防重复扣费，数量 <= 0 时不记账。"""
    # 幂等键已存在说明已经扣过，直接返回原流水
    existing = await usage_repo.get_by_idempotency_key(
        db, tenant_id=tenant_id, idempotency_key=idempotency_key
    )
    # 已扣过不重复扣
    if existing is not None:
        return existing
    # 没有消耗量就不写流水
    if amount <= 0:
        return None
    # 写入 consume 流水，amount 恒为正数
    return await usage_repo.create_entry(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        type=TYPE_CONSUME,
        amount=amount,
        idempotency_key=idempotency_key,
        meter=meter,
        ref_id=ref_id,
        meta=meta,
    )


async def grant(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    amount: int,
    idempotency_key: str,
    meter: str = "chat.tokens",
    meta: dict[str, Any] | None = None,
) -> UsageLedger | None:
    """给指定账号加额度（充值/补偿），按幂等键防重复发放。"""
    # 幂等键已存在直接返回原流水
    existing = await usage_repo.get_by_idempotency_key(
        db, tenant_id=tenant_id, idempotency_key=idempotency_key
    )
    # 已发放过不重复发
    if existing is not None:
        return existing
    # 数量必须为正
    if amount <= 0:
        return None
    # 写入带 user_id 的账号级 grant 流水
    return await usage_repo.create_entry(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        type=TYPE_GRANT,
        amount=amount,
        idempotency_key=idempotency_key,
        meter=meter,
        meta=meta,
    )


async def list_ledger(
    db: AsyncSession, *, tenant_id: str, user_id: str, limit: int = 50, offset: int = 0
) -> list[UsageLedgerView]:
    """列出当前账号自己的额度流水。"""
    # 查询流水强制按 tenant_id + user_id 过滤并按视图序列化
    entries = await usage_repo.list_entries(
        db, tenant_id=tenant_id, user_id=user_id, limit=limit, offset=offset
    )
    # 转成对外视图，只暴露必要字段
    return [UsageLedgerView.model_validate(item) for item in entries]


async def report_usage(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    model: str,
    prompt_tokens: int,
    completion_tokens: int,
    idempotency_key: str,
    conversation_id: str | None = None,
    latency_ms: int = 0,
) -> tuple[bool, int]:
    """桌面端用量上报：写一条 llm_calls 并按幂等键扣当前账号额度，返回 (是否重复, 最新余额)。"""
    # 延迟导入避免模块循环依赖（llm_gateway.service 已导入本模块）
    from app.modules.llm_gateway import repository as llm_repo

    # 首次上报同样先保证当前账号试用额度已发放
    await ensure_trial_grant(db, tenant_id, user_id)
    # 桌面端幂等键前加前缀，和网关调用扣费键区分
    ledger_key = f"client_report:{idempotency_key}"
    # 幂等键在租户内唯一，已上报过就直接返回当前账号余额
    existing = await usage_repo.get_by_idempotency_key(
        db, tenant_id=tenant_id, idempotency_key=ledger_key
    )
    # 重复上报不重复扣费
    if existing is not None:
        # 只查当前账号余额
        info = await get_balance(db, tenant_id, user_id)
        return True, info.balance
    # 总 token 数
    total_tokens = prompt_tokens + completion_tokens
    # 先写调用记录，供审计对账
    call = await llm_repo.create_call(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        model=model,
        status="success",
        streamed=False,
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        total_tokens=total_tokens,
        cost=total_tokens,
        latency_ms=latency_ms,
    )
    # 写扣费流水，幂等键带上桌面端上报 ID
    await consume(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        amount=total_tokens,
        idempotency_key=ledger_key,
        ref_id=call.id,
        meta={"model": model, "conversation_id": conversation_id, "source": "desktop_report"},
    )
    # 提交调用记录与扣费流水
    await db.commit()
    # 汇总当前账号最新余额
    info = await get_balance(db, tenant_id, user_id)
    # 返回未重复且最新余额
    return False, info.balance


def _account_of(user: User) -> str:
    """取用户登录账号展示文本（邮箱或手机号）。"""
    # 优先邮箱，其次手机号，最后回退用户 ID
    return str(user.email or user.phone or user.id)


async def list_grant_recipients(db: AsyncSession) -> TokenGrantRecipientsView:
    """列出平台总管理员可发放 Token 的活跃租户与活跃用户。"""
    # 查全部活跃租户 + 活跃用户
    rows = await usage_repo.list_active_users_with_tenant(db)
    # 按租户汇总人数
    tenant_counts: dict[str, int] = {}
    # 租户名称表
    tenant_names: dict[str, str] = {}
    # 组装用户列表
    users: list[TokenGrantRecipientUser] = []
    for user, tenant in rows:
        # 累加租户人数
        tenant_counts[tenant.id] = tenant_counts.get(tenant.id, 0) + 1
        # 记录租户名称
        tenant_names[tenant.id] = tenant.name
        # 组装用户项
        users.append(
            TokenGrantRecipientUser(
                id=user.id,
                name=user.name or _account_of(user),
                account=_account_of(user),
                tenant_id=tenant.id,
                tenant_name=tenant.name,
                status=user.status,
            )
        )
    # 组装租户列表
    tenants = [
        TokenGrantRecipientTenant(id=tid, name=tenant_names[tid], user_count=count)
        for tid, count in sorted(tenant_counts.items(), key=lambda pair: tenant_names[pair[0]])
    ]
    # 返回选择数据
    return TokenGrantRecipientsView(tenants=tenants, users=users)


async def admin_grant_tokens(
    db: AsyncSession,
    *,
    operator_id: str,
    operator_tenant_id: str,
    scope: str,
    tenant_id: str | None,
    user_id: str | None,
    amount: int,
    reason: str,
) -> TokenGrantResult:
    """平台总管理员给全平台 / 指定租户 / 指定用户追加发放 Token。"""
    # 发放数量白名单校验
    if amount <= 0 or amount > 1_000_000_000:
        raise AppError("TOKEN_GRANT_INVALID", "发放数量必须在 1 到 10 亿之间", 400)
    # 查询当前活跃用户与租户
    rows = await usage_repo.list_active_users_with_tenant(db)
    # 清理备注
    clean_reason = (reason or "").strip()[:200]
    # 选中接收人与范围描述
    recipients: list[tuple[User, Tenant]] = []
    scope_label = ""
    # 支持的范围
    if scope == "all":
        # 全员：所有活跃租户下的活跃用户
        recipients = rows
        # 范围描述
        scope_label = "全平台所有活跃用户"
    elif scope == "tenant":
        # 指定租户必须带租户 ID
        if not tenant_id:
            raise AppError("TOKEN_GRANT_INVALID", "请选择要发放的租户", 400)
        # 校验租户存在且正常
        tenant = await db.get(Tenant, tenant_id)
        # 不存在
        if tenant is None:
            raise AppError("TOKEN_GRANT_INVALID", "目标租户不存在", 404)
        # 停用租户不允许发放
        if tenant.status != "active":
            raise AppError("TOKEN_GRANT_INVALID", "目标租户已停用，不能发放 Token", 400)
        # 过滤该租户下活跃用户
        recipients = [(user, item_tenant) for user, item_tenant in rows if item_tenant.id == tenant_id]
        # 范围描述
        scope_label = f"租户：{tenant.name}"
    elif scope == "user":
        # 指定用户必须带用户 ID
        if not user_id:
            raise AppError("TOKEN_GRANT_INVALID", "请选择要发放的用户", 400)
        # 在活跃用户中查找
        recipients = [(user, item_tenant) for user, item_tenant in rows if user.id == user_id]
        # 找不到或已停用
        if not recipients:
            raise AppError("TOKEN_GRANT_INVALID", "目标用户不存在或已停用", 404)
        # 取用户与租户
        target_user, target_tenant = recipients[0]
        # 范围描述
        scope_label = f"用户：{target_user.name or _account_of(target_user)}（{target_tenant.name}）"
    else:
        # 非法范围
        raise AppError("TOKEN_GRANT_INVALID", "发放范围只能是 all / tenant / user", 400)
    # 没有可发放用户直接拒绝
    if not recipients:
        raise AppError("TOKEN_GRANT_INVALID", "当前范围内没有可发放的活跃用户", 400)
    # 生成批次 ID
    batch_id = str(uuid4())
    # 目标租户与目标用户落到批次快照
    batch = TokenGrantBatch(
        id=batch_id,
        granted_by=operator_id,
        scope=scope,
        scope_tenant_id=tenant_id if scope in {"tenant", "user"} else None,
        scope_user_id=user_id if scope == "user" else None,
        scope_label=scope_label,
        amount_per_user=amount,
        recipient_count=len(recipients),
        total_amount=amount * len(recipients),
        reason=clean_reason,
    )
    # 先写入批次
    await usage_repo.create_grant_batch(db, batch=batch)
    # 逐人写追加发放流水与到账通知
    for target_user, target_tenant in recipients:
        # 幂等键绑定批次与用户，防止重试重复发放
        idempotency_key = f"admin-grant:{batch_id}:{target_user.id}"
        # 写账号级 grant 流水，不修改已有流水与已消耗量
        await grant(
            db,
            tenant_id=target_tenant.id,
            user_id=target_user.id,
            amount=amount,
            idempotency_key=idempotency_key,
            meta={
                "reason": clean_reason or "平台发放",
                "batch_id": batch_id,
                "granted_by": operator_id,
                "scope": scope,
                "source": "platform_admin_grant",
            },
        )
        # 给接收人写到账通知
        await notif_service.create_user_notification(
            db,
            tenant_id=target_tenant.id,
            user_id=target_user.id,
            kind="token_grant",
            title="Token 额度到账",
            content=f"平台管理员向你发放了 {amount} Token" + (f"（{clean_reason}）" if clean_reason else "") + "，可在「云端模型」查看余额与流水。",
        )
    # 写平台审计
    await audit_service.record(
        db,
        action="platform.tokens.granted",
        tenant_id=operator_tenant_id,
        user_id=operator_id,
        detail={
            "batch_id": batch_id,
            "scope": scope,
            "scope_label": scope_label,
            "amount_per_user": amount,
            "recipient_count": len(recipients),
            "total_amount": amount * len(recipients),
            "reason": clean_reason,
        },
    )
    # 给操作人返回结果
    return TokenGrantResult(
        batch_id=batch_id,
        scope=scope,
        scope_label=scope_label,
        amount_per_user=amount,
        recipient_count=len(recipients),
        total_amount=amount * len(recipients),
        message=f"已向 {len(recipients)} 位用户每人发放 {amount} Token，共 {amount * len(recipients)} Token",
    )


async def list_grant_batches(db: AsyncSession, *, limit: int = 50) -> list[TokenGrantBatchView]:
    """列出 Token 发放批次历史，并补齐发放人显示名。"""
    # 查最近批次
    batches = await usage_repo.list_grant_batches(db, limit=limit)
    # 批量查发放人
    users = await auth_repo.list_users_by_ids(db, {item.granted_by for item in batches})
    # 用户名映射
    names = {user.id: (user.name or _account_of(user)) for user in users}
    # 转视图
    return [
        TokenGrantBatchView(
            id=item.id,
            granted_by=item.granted_by,
            granted_by_name=names.get(item.granted_by, item.granted_by),
            scope=item.scope,
            scope_label=item.scope_label,
            amount_per_user=item.amount_per_user,
            recipient_count=item.recipient_count,
            total_amount=item.total_amount,
            reason=item.reason,
            created_at=item.created_at,
        )
        for item in batches
    ]