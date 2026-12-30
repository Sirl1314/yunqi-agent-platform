"""skill_market 数据访问：租户社区内容按 tenant_id 隔离，平台租户上架的官方内容全租户共享。"""

from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.skill_market.models import SkillMarketItem
from app.modules.tenants.models import Tenant


def _platform_tenant_ids():
    """子查询：全部平台租户 ID，用于识别可向所有租户分发的官方条目。"""
    # 平台租户由 is_platform 标记（种子数据里的云栖平台）
    return select(Tenant.id).where(Tenant.is_platform.is_(True))


async def list_items(db: AsyncSession, *, tenant_id: str) -> list[SkillMarketItem]:
    """列出当前租户可管理的条目：本租户全部（含待审） + 平台租户已上架的官方条目。"""
    # 本租户条目全部可见；其他租户仅平台租户的已上架官方条目跨租户共享
    result = await db.execute(
        select(SkillMarketItem)
        .where(
            or_(
                SkillMarketItem.tenant_id == tenant_id,
                and_(
                    SkillMarketItem.tenant_id.in_(_platform_tenant_ids()),
                    SkillMarketItem.status == "approved",
                ),
            )
        )
        .order_by(SkillMarketItem.created_at.desc())
    )
    return list(result.scalars().all())


async def list_visible_items(
    db: AsyncSession, *, tenant_id: str, viewer_id: str
) -> list[SkillMarketItem]:
    """列出对当前账号可见的条目：本租户已上架/本人发布 + 平台租户已上架的官方条目。"""
    # 可见规则：本租户 approved 或本人发布；平台租户 approved 对全租户可见
    result = await db.execute(
        select(SkillMarketItem)
        .where(
            or_(
                and_(
                    SkillMarketItem.tenant_id == tenant_id,
                    or_(SkillMarketItem.status == "approved", SkillMarketItem.created_by == viewer_id),
                ),
                and_(
                    SkillMarketItem.tenant_id.in_(_platform_tenant_ids()),
                    SkillMarketItem.status == "approved",
                ),
            )
        )
        .order_by(SkillMarketItem.created_at.desc())
    )
    return list(result.scalars().all())


async def get_item(
    db: AsyncSession, *, tenant_id: str, item_id: str, include_platform_approved: bool = False
) -> SkillMarketItem | None:
    """按条目 ID 查询：默认仅本租户；安装下载时允许读取平台租户已上架的官方 Skill。"""
    # 默认按租户隔离，社区内容不能跨租户访问
    condition = SkillMarketItem.tenant_id == tenant_id
    # 安装下载场景：平台租户已上架官方内容允许所有租户读取
    if include_platform_approved:
        condition = or_(
            condition,
            and_(
                SkillMarketItem.tenant_id.in_(_platform_tenant_ids()),
                SkillMarketItem.status == "approved",
            ),
        )
    # 按条目 ID + 可见范围查询
    result = await db.execute(
        select(SkillMarketItem).where(condition, SkillMarketItem.id == item_id)
    )
    return result.scalar_one_or_none()


async def create_item(db: AsyncSession, *, item: SkillMarketItem) -> SkillMarketItem:
    """新增官方 Skill 条目并 flush 拿到主键。"""
    # 加入会话
    db.add(item)
    # flush 拿主键
    await db.flush()
    return item


async def list_existing_ids(db: AsyncSession, *, item_ids: list[str]) -> set[str]:
    """批量查询仍存在的官方 Skill 条目 ID（用于过滤源头已删除条目的订阅记录）。"""
    # 空集合直接返回，避免生成无意义 SQL
    if not item_ids:
        return set()
    # 只查主键列，减少数据量
    result = await db.execute(select(SkillMarketItem.id).where(SkillMarketItem.id.in_(item_ids)))
    # 返回存在的 ID 集合
    return set(result.scalars().all())


async def delete_item(db: AsyncSession, *, item: SkillMarketItem) -> None:
    """删除官方 Skill 条目并立即 flush，保证列表立刻不再返回该条目。"""
    # 从会话删除
    await db.delete(item)
    # 立即提交到当前事务，后续审计与查询能看到删除结果
    await db.flush()