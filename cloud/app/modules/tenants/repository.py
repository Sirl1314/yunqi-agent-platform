"""tenants 数据访问。"""

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.tenants.models import Tenant, TenantMembership


async def get_tenant_by_slug(db: AsyncSession, slug: str) -> Tenant | None:
    """按 slug 查租户。"""
    result = await db.execute(select(Tenant).where(Tenant.slug == slug))
    return result.scalar_one_or_none()


async def get_tenant_by_id(db: AsyncSession, tenant_id: str) -> Tenant | None:
    """按主键查租户，用于把租户名称带给界面展示。"""
    # 按主键精确查询，主键唯一最多一条
    result = await db.execute(select(Tenant).where(Tenant.id == tenant_id))
    # 查不到返回 None
    return result.scalar_one_or_none()


async def create_tenant(db: AsyncSession, *, name: str, slug: str) -> Tenant:
    """新建租户，默认 trial 套餐、active 状态。"""
    tenant = Tenant(name=name, slug=slug)
    db.add(tenant)
    await db.flush()
    return tenant


async def create_membership(
    db: AsyncSession,
    *,
    user_id: str,
    tenant_id: str,
    role: str,
    status: str = "active",
    invited_by: str | None = None,
) -> TenantMembership:
    """新建成员关系记录。"""
    membership = TenantMembership(user_id=user_id, tenant_id=tenant_id, role=role, status=status, invited_by=invited_by)
    db.add(membership)
    await db.flush()
    return membership


async def get_membership_by_id(db: AsyncSession, membership_id: str) -> TenantMembership | None:
    """按主键查成员关系记录。"""
    result = await db.execute(select(TenantMembership).where(TenantMembership.id == membership_id))
    return result.scalar_one_or_none()


async def get_membership(db: AsyncSession, *, user_id: str, tenant_id: str) -> TenantMembership | None:
    """查用户在指定租户的成员关系（唯一约束保证最多一条）。"""
    result = await db.execute(
        select(TenantMembership).where(
            TenantMembership.user_id == user_id, TenantMembership.tenant_id == tenant_id
        )
    )
    return result.scalar_one_or_none()


async def list_memberships_by_user(db: AsyncSession, *, user_id: str) -> list[TenantMembership]:
    """列出用户的全部成员关系（含 pending 与 active）。"""
    result = await db.execute(select(TenantMembership).where(TenantMembership.user_id == user_id))
    return list(result.scalars().all())


async def list_memberships_by_tenant(db: AsyncSession, *, tenant_id: str) -> list[TenantMembership]:
    """列出租户的全部成员关系（管理员看成员列表）。"""
    result = await db.execute(select(TenantMembership).where(TenantMembership.tenant_id == tenant_id))
    return list(result.scalars().all())
