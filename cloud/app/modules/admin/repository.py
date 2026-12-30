"""admin 数据访问：平台层客户租户与平台内部账号查询。"""

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.tenants.models import Tenant


async def list_customer_tenants(db: AsyncSession, *, include_deleted: bool = False) -> list[Tenant]:
    """列出客户租户（不含平台方自用租户），新开在前；默认隐藏已软删除租户。"""
    # 平台租户不出现在客户管理列表；默认排除已软删除租户
    stmt = select(Tenant).where(Tenant.is_platform.is_(False))
    # 阶段 80：未显式要求查看已删除时，只返回未删除租户
    if not include_deleted:
        # 过滤软删除时间非空的记录
        stmt = stmt.where(Tenant.deleted_at.is_(None))
    # 按开通时间倒序，新开在前
    result = await db.execute(stmt.order_by(Tenant.created_at.desc()))
    return list(result.scalars().all())


async def get_platform_tenant(db: AsyncSession) -> Tenant | None:
    """取平台方自用租户（is_platform 标记，正常只应有一条）。"""
    # 按标记过滤取第一条
    result = await db.execute(select(Tenant).where(Tenant.is_platform.is_(True)).limit(1))
    return result.scalar_one_or_none()
