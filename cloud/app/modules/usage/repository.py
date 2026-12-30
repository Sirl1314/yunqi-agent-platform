"""usage 数据访问：额度流水读写，所有查询强制带 tenant_id，并按需带 user_id 防账号串账。"""

from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.usage.models import TokenGrantBatch, UsageLedger
# 查询租户内活跃账号列表，供治理总览为每个账号补齐独立试用发放
from app.modules.tenants.models import Tenant
from app.modules.users.models import User


async def get_by_idempotency_key(
    db: AsyncSession, *, tenant_id: str, idempotency_key: str
) -> UsageLedger | None:
    """按租户 + 幂等键查流水，用于防止重复发放或重复扣费。"""
    # 同时按 tenant_id 与幂等键过滤，保证只能命中本租户流水
    result = await db.execute(
        select(UsageLedger).where(
            UsageLedger.tenant_id == tenant_id,
            UsageLedger.idempotency_key == idempotency_key,
        )
    )
    # 查不到返回 None
    return result.scalar_one_or_none()


async def update_entry_amount(
    db: AsyncSession, *, entry: UsageLedger, amount: int
) -> UsageLedger:
    """修改指定额度流水的数量并 flush，用于管理员调整试用额度后同步已发放流水。"""
    # 直接改 ORM 字段
    entry.amount = amount
    # flush 写入数据库
    await db.flush()
    # 返回更新后的流水
    return entry


async def create_entry(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str | None,
    type: str,
    amount: int,
    idempotency_key: str,
    meter: str = "chat.tokens",
    ref_id: str | None = None,
    meta: dict[str, Any] | None = None,
) -> UsageLedger:
    """新增一条额度流水并 flush 拿到主键，提交由请求级事务统一处理。"""
    # 组装流水对象
    entry = UsageLedger(
        tenant_id=tenant_id,
        user_id=user_id,
        type=type,
        amount=amount,
        meter=meter,
        idempotency_key=idempotency_key,
        ref_id=ref_id,
        meta=meta,
    )
    # 加入会话
    db.add(entry)
    # flush 让后续查询能读到，同时拿到生成的主键
    await db.flush()
    # 返回流水对象
    return entry


async def sum_amount(
    db: AsyncSession, *, tenant_id: str, user_id: str, types: tuple[str, ...]
) -> int:
    """按租户 + 账号汇总指定类型的流水数量，没有记录时返回 0。"""
    # 对指定类型求和，空结果用 coalesce 转成 0
    result = await db.execute(
        select(func.coalesce(func.sum(UsageLedger.amount), 0)).where(
            # 先按租户隔离
            UsageLedger.tenant_id == tenant_id,
            # 再按账号隔离，避免同租户不同账号共享余额
            UsageLedger.user_id == user_id,
            # 只统计请求的流水类型
            UsageLedger.type.in_(types),
        )
    )
    # 取出标量结果并转成整数
    return int(result.scalar_one() or 0)


async def sum_tenant_account_amount(
    db: AsyncSession, *, tenant_id: str, types: tuple[str, ...]
) -> int:
    """按租户汇总所有账号级流水（忽略历史租户级 grant 行），供治理总览使用。"""
    # 只汇总 user_id 非空的流水，排除历史遗留的租户级总发放行
    result = await db.execute(
        select(func.coalesce(func.sum(UsageLedger.amount), 0)).where(
            # 按租户隔离
            UsageLedger.tenant_id == tenant_id,
            # 账号级流水必须带 user_id
            UsageLedger.user_id.is_not(None),
            # 只统计请求的流水类型
            UsageLedger.type.in_(types),
        )
    )
    # 取出标量结果并转成整数
    return int(result.scalar_one() or 0)


async def list_entries_by_key_prefix(
    db: AsyncSession, *, tenant_id: str, prefix: str
) -> list[UsageLedger]:
    """按租户查询幂等键以指定前缀开头的流水，供同步所有账号的试用发放使用。"""
    # 前缀匹配使用 startswith 并转义通配符，避免前缀中的特殊字符被当作 LIKE 通配符
    result = await db.execute(
        select(UsageLedger).where(
            # 先按租户隔离
            UsageLedger.tenant_id == tenant_id,
            # 匹配指定幂等键前缀
            UsageLedger.idempotency_key.startswith(prefix, autoescape=True),
        )
    )
    # 转成列表返回
    return list(result.scalars().all())


async def list_active_user_ids(db: AsyncSession, *, tenant_id: str) -> list[str]:
    """查询指定租户下所有正常状态账号的 ID，用于补齐账号级试用发放。"""
    # 只取同一租户且状态正常的用户主键
    result = await db.execute(
        select(User.id).where(
            # 按租户隔离
            User.tenant_id == tenant_id,
            # 只处理正常状态账号，停用账号不发放
            User.status == "active",
        )
    )
    # 转成字符串 ID 列表返回
    return [str(item) for item in result.scalars().all()]


async def list_entries(
    db: AsyncSession, *, tenant_id: str, user_id: str, limit: int = 50, offset: int = 0
) -> list[UsageLedger]:
    """按租户 + 账号列出额度流水，按创建时间倒序分页。"""
    # 带 tenant_id 与 user_id 过滤并按时间倒序分页
    result = await db.execute(
        select(UsageLedger)
        .where(
            # 租户隔离
            UsageLedger.tenant_id == tenant_id,
            # 账号隔离：只返回当前账号自己的流水
            UsageLedger.user_id == user_id,
        )
        .order_by(UsageLedger.created_at.desc())
        .limit(limit)
        .offset(offset)
    )
    # 转成列表返回
    return list(result.scalars().all())


async def list_active_users_with_tenant(db: AsyncSession) -> list[tuple[User, Tenant]]:
    """列出所有活跃租户下的活跃用户及其租户信息，供 Token 发放选择接收人。"""
    # join 租户表，过滤用户与租户都为 active
    result = await db.execute(
        select(User, Tenant)
        .join(Tenant, Tenant.id == User.tenant_id)
        .where(User.status == "active", Tenant.status == "active")
        .order_by(Tenant.name.asc(), User.name.asc(), User.created_at.asc())
    )
    # 返回用户与租户二元组
    return [(row[0], row[1]) for row in result.all()]


async def create_grant_batch(db: AsyncSession, *, batch: TokenGrantBatch) -> TokenGrantBatch:
    """新增 Token 发放批次并 flush 拿主键。"""
    # 加入会话
    db.add(batch)
    # flush 拿主键
    await db.flush()
    # 返回批次
    return batch


async def list_grant_batches(db: AsyncSession, *, limit: int = 50) -> list[TokenGrantBatch]:
    """按时间倒序查平台 Token 发放批次历史。"""
    # 查询最近批次
    result = await db.execute(
        select(TokenGrantBatch).order_by(TokenGrantBatch.created_at.desc()).limit(limit)
    )
    # 返回列表
    return list(result.scalars().all())