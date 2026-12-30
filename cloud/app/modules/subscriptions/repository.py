"""subscriptions 数据访问层：订阅记录与任务预占流水查询。"""

from datetime import datetime

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.subscriptions.models import MarketSubscription, MarketSubscriptionUsage


async def create_subscription(db: AsyncSession, *, subscription: MarketSubscription) -> MarketSubscription:
    """新增订阅记录并 flush 拿到主键。"""
    # 加入会话
    db.add(subscription)
    # flush 获取主键供审计与返回
    await db.flush()
    return subscription


async def get_subscription(
    db: AsyncSession, *, subscription_id: str, tenant_id: str | None = None, user_id: str | None = None
) -> MarketSubscription | None:
    """按 ID 查订阅；传入租户/用户时强制归属过滤（平台审批不传租户）。"""
    # 主键条件
    conditions = [MarketSubscription.id == subscription_id]
    # 用户自查必须带租户与用户隔离
    if tenant_id is not None:
        conditions.append(MarketSubscription.tenant_id == tenant_id)
    if user_id is not None:
        conditions.append(MarketSubscription.user_id == user_id)
    result = await db.execute(select(MarketSubscription).where(*conditions))
    return result.scalar_one_or_none()


async def list_my_subscriptions(
    db: AsyncSession, *, tenant_id: str, user_id: str
) -> list[MarketSubscription]:
    """列出当前用户自己的全部订阅（含待审批/历史记录）。"""
    # 按用户隔离，最新在前
    result = await db.execute(
        select(MarketSubscription)
        .where(MarketSubscription.tenant_id == tenant_id, MarketSubscription.user_id == user_id)
        .order_by(MarketSubscription.created_at.desc())
    )
    return list(result.scalars().all())


async def list_user_item_subscriptions(
    db: AsyncSession, *, tenant_id: str, user_id: str, item_type: str, item_id: str
) -> list[MarketSubscription]:
    """查某用户对某条目的全部订阅（按创建时间倒序，最新在前）。"""
    # 用户 + 条目过滤
    result = await db.execute(
        select(MarketSubscription)
        .where(
            MarketSubscription.tenant_id == tenant_id,
            MarketSubscription.user_id == user_id,
            MarketSubscription.item_type == item_type,
            MarketSubscription.item_id == item_id,
        )
        .order_by(MarketSubscription.created_at.desc())
    )
    return list(result.scalars().all())


async def get_active_subscription(
    db: AsyncSession, *, tenant_id: str, user_id: str, item_type: str, item_id: str
) -> MarketSubscription | None:
    """查某用户对某条目当前生效中的订阅（带行锁，防并发预占超用）。"""
    # 只取 active，最新一条；with_for_update 在 PostgreSQL 生效，SQLite 自动忽略
    result = await db.execute(
        select(MarketSubscription)
        .where(
            MarketSubscription.tenant_id == tenant_id,
            MarketSubscription.user_id == user_id,
            MarketSubscription.item_type == item_type,
            MarketSubscription.item_id == item_id,
            MarketSubscription.status == "active",
        )
        .order_by(MarketSubscription.created_at.desc())
        .limit(1)
        .with_for_update()
    )
    return result.scalar_one_or_none()


async def list_pending_subscriptions(db: AsyncSession) -> list[MarketSubscription]:
    """平台管理员查全部待审批订阅申请（跨租户），按申请时间正序。"""
    # 只查 pending
    result = await db.execute(
        select(MarketSubscription)
        .where(MarketSubscription.status == "pending")
        .order_by(MarketSubscription.created_at.asc())
    )
    return list(result.scalars().all())


async def get_usage_for_task_item(
    db: AsyncSession, *, subscription_id: str, task_id: str
) -> MarketSubscriptionUsage | None:
    """查某订阅某任务是否已有计次流水（防重复预占）。"""
    # 唯一约束保证最多一条
    result = await db.execute(
        select(MarketSubscriptionUsage).where(
            MarketSubscriptionUsage.subscription_id == subscription_id,
            MarketSubscriptionUsage.task_id == task_id,
        )
    )
    return result.scalar_one_or_none()


async def get_task_item_usage(
    db: AsyncSession, *, tenant_id: str, user_id: str, task_id: str, item_type: str, item_id: str
) -> MarketSubscriptionUsage | None:
    """按用户 + 任务 + 条目查最近一条计次流水（释放单条目预占用）。"""
    # 多条历史时取最新一条
    result = await db.execute(
        select(MarketSubscriptionUsage)
        .where(
            MarketSubscriptionUsage.tenant_id == tenant_id,
            MarketSubscriptionUsage.user_id == user_id,
            MarketSubscriptionUsage.task_id == task_id,
            MarketSubscriptionUsage.item_type == item_type,
            MarketSubscriptionUsage.item_id == item_id,
        )
        .order_by(MarketSubscriptionUsage.created_at.desc())
        .limit(1)
    )
    return result.scalar_one_or_none()


async def get_subscription_for_update(db: AsyncSession, *, subscription_id: str) -> MarketSubscription | None:
    """按主键加行锁查订阅（预占/结算/释放修改计数时用）。"""
    # 行锁在 PostgreSQL 生效，SQLite 自动忽略
    result = await db.execute(
        select(MarketSubscription)
        .where(MarketSubscription.id == subscription_id)
        .with_for_update()
    )
    return result.scalar_one_or_none()


async def create_usage(db: AsyncSession, *, usage: MarketSubscriptionUsage) -> MarketSubscriptionUsage:
    """新增任务预占流水。"""
    # 落库
    db.add(usage)
    # flush 拿主键
    await db.flush()
    return usage


async def list_reserved_usages_for_task(
    db: AsyncSession, *, tenant_id: str, user_id: str, task_id: str
) -> list[MarketSubscriptionUsage]:
    """查某用户某任务下所有仍处于预占状态的流水。"""
    # 按用户 + 任务隔离
    result = await db.execute(
        select(MarketSubscriptionUsage).where(
            MarketSubscriptionUsage.tenant_id == tenant_id,
            MarketSubscriptionUsage.user_id == user_id,
            MarketSubscriptionUsage.task_id == task_id,
            MarketSubscriptionUsage.status == "reserved",
        )
    )
    return list(result.scalars().all())


async def list_stale_reserved_usages(db: AsyncSession, *, cutoff: datetime) -> list[MarketSubscriptionUsage]:
    """查超过保留时长的预占流水（桌面端异常退出兜底释放）。"""
    # updated_at 早于截止时间仍 reserved
    result = await db.execute(
        select(MarketSubscriptionUsage).where(
            MarketSubscriptionUsage.status == "reserved",
            MarketSubscriptionUsage.updated_at < cutoff,
        )
    )
    return list(result.scalars().all())


async def list_usages_for_subscription_task(
    db: AsyncSession, *, subscription_id: str, task_id: str
) -> list[MarketSubscriptionUsage]:
    """查某订阅某任务的流水（释放时判断是否已成功使用过）。"""
    # 所有状态记录
    result = await db.execute(
        select(MarketSubscriptionUsage).where(
            MarketSubscriptionUsage.subscription_id == subscription_id,
            MarketSubscriptionUsage.task_id == task_id,
        )
    )
    return list(result.scalars().all())


async def delete_usages_for_item(db: AsyncSession, *, item_type: str, item_id: str) -> int:
    """删除某市场条目的全部计次流水（跨租户，用于官方条目删除时彻底清理）。"""
    # 按条目类型 + 条目 ID 删除流水
    result = await db.execute(
        delete(MarketSubscriptionUsage).where(
            MarketSubscriptionUsage.item_type == item_type,
            MarketSubscriptionUsage.item_id == item_id,
        )
    )
    # 返回删除行数
    return int(result.rowcount or 0)


async def delete_subscriptions_for_item(db: AsyncSession, *, item_type: str, item_id: str) -> int:
    """删除某市场条目的全部订阅记录（跨租户、含所有状态，用于官方条目删除时彻底清理）。"""
    # 按条目类型 + 条目 ID 删除订阅
    result = await db.execute(
        delete(MarketSubscription).where(
            MarketSubscription.item_type == item_type,
            MarketSubscription.item_id == item_id,
        )
    )
    # 返回删除行数
    return int(result.rowcount or 0)


async def list_open_subscriptions_for_item(
    db: AsyncSession, *, item_type: str, item_id: str
) -> list[MarketSubscription]:
    """查某市场条目下所有仍生效或待审批的订阅（跨租户，用于官方条目删除时自动取消）。"""
    # 只处理 active 与 pending，已结束的历史记录保持原样
    result = await db.execute(
        select(MarketSubscription).where(
            MarketSubscription.item_type == item_type,
            MarketSubscription.item_id == item_id,
            MarketSubscription.status.in_(("active", "pending")),
        )
    )
    return list(result.scalars().all())