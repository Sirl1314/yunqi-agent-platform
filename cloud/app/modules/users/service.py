"""users 业务规则：查看与更新当前用户资料。"""

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.modules.auth import repository as auth_repo
from app.modules.tenants import repository as tenants_repo
from app.modules.users import repository as users_repo
from app.modules.users.models import User
from app.modules.users.schemas import UpdateProfileRequest, UserProfile


async def _to_profile(db: AsyncSession, user: User, tenant_id: str) -> UserProfile:
    """把 User 转成对外资料，账号优先手机号，其次邮箱；租户名与登录返回同一份来源。

    阶段 21B：tenant_id 为激活租户（claims），角色/权限/租户名都按激活租户取，
    保证多租户切换后资料页与侧栏展示的数据和令牌一致。
    """
    # 手机号优先作为展示账号
    account = user.phone or user.email or ""
    # 按激活租户主键查租户，拿租户名称给桌面端展示
    tenant = await tenants_repo.get_tenant_by_id(db, tenant_id)
    # 租户查不到时名称回退空串，不影响资料其余字段返回
    tenant_name = tenant.name if tenant is not None else ""
    # 激活租户内的角色与权限点，和登录令牌保持同一份数据库来源
    role = await auth_repo.get_user_role_name(db, user_id=user.id, tenant_id=tenant_id)
    permissions = sorted(
        await auth_repo.get_user_permissions(db, user_id=user.id, tenant_id=tenant_id)
    )
    # 组装对外资料
    return UserProfile(
        user_id=user.id,
        tenant_id=tenant_id,
        tenant_name=tenant_name,
        name=user.name,
        account=account,
        has_email=user.email is not None,
        role=role,
        permissions=permissions,
    )


async def get_me(db: AsyncSession, user_id: str, tenant_id: str) -> UserProfile:
    """取当前用户资料，用户不存在抛 404。"""
    # 按租户隔离查询（阶段 21B 起支持主租户 + active 成员关系）
    user = await users_repo.get_by_id(db, user_id, tenant_id)
    if user is None:
        # 用户不存在
        raise AppError("USER_NOT_FOUND", "用户不存在", 404)
    # 转成对外资料（含激活租户名称与角色）
    return await _to_profile(db, user, tenant_id)


async def update_me(
    db: AsyncSession, user_id: str, tenant_id: str, payload: UpdateProfileRequest
) -> UserProfile:
    """更新当前用户显示名，返回更新后的资料。"""
    # 按租户隔离查询
    user = await users_repo.get_by_id(db, user_id, tenant_id)
    if user is None:
        # 用户不存在
        raise AppError("USER_NOT_FOUND", "用户不存在", 404)
    # 去掉首尾空格后写入显示名
    user = await users_repo.update_name(db, user, payload.name.strip())
    # 转成对外资料（按激活租户取角色与租户名）
    return await _to_profile(db, user, tenant_id)