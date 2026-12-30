"""治理策略数据访问：按租户隔离读写。"""

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.governance.models import TenantGovernancePolicy


async def get_policy(db: AsyncSession, *, tenant_id: str) -> TenantGovernancePolicy | None:
    """读取租户治理策略，不存在返回 None。"""
    result = await db.execute(
        select(TenantGovernancePolicy).where(TenantGovernancePolicy.tenant_id == tenant_id)
    )
    return result.scalar_one_or_none()


async def create_policy(db: AsyncSession, *, policy: TenantGovernancePolicy) -> TenantGovernancePolicy:
    """新建租户治理策略并 flush 获取时间字段。"""
    db.add(policy)
    await db.flush()
    return policy