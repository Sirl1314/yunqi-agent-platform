"""users 数据访问，所有查询必须带 tenant_id 防止跨租户越权。"""

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.tenants.models import TenantMembership
from app.modules.users.models import User


async def get_by_id(db: AsyncSession, user_id: str, tenant_id: str) -> User | None:
    """按用户 ID 查询并校验租户可访问性。

    阶段 21B 起：用户主租户（users.tenant_id）或目标租户的 active 成员都可以查到，
    支持多租户切换后 getMe / updateMe 在目标租户上下文正常工作。
    """
    # 先按主键查用户
    user = (await db.execute(select(User).where(User.id == user_id))).scalar_one_or_none()
    # 不存在直接返回 None
    if user is None:
        return None
    # 主租户直接放行
    if user.tenant_id == tenant_id:
        return user
    # 非主租户：必须有 active 成员关系
    membership = (
        await db.execute(
            select(TenantMembership).where(
                TenantMembership.user_id == user_id,
                TenantMembership.tenant_id == tenant_id,
                TenantMembership.status == "active",
            )
        )
    ).scalar_one_or_none()
    # 有 active 关系才返回用户，否则 None
    return user if membership is not None else None


async def update_name(db: AsyncSession, user: User, name: str) -> User:
    """更新用户显示名，先 flush 让后续查询拿到新值。"""
    # 覆盖显示名
    user.name = name
    # flush 到会话，不提交（事务由请求级 get_db 统一提交）
    await db.flush()
    # 返回更新后的用户对象
    return user
