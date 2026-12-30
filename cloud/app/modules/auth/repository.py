"""auth 数据访问层。"""

from datetime import datetime, timezone

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.permissions import PERMISSION_DEFS, ROLE_USER
from app.modules.auth.models import (
    LoginCode,
    PasswordResetCode,
    Permission,
    RefreshToken,
    Role,
    RolePermission,
    UserRole,
)
from app.modules.users.models import User


async def get_user_by_email(db: AsyncSession, email: str) -> User | None:
    result = await db.execute(select(User).where(User.email == email.lower()))
    return result.scalar_one_or_none()


async def get_user_by_account(db: AsyncSession, account: str) -> User | None:
    # 登录标识可能是邮箱也可能是手机号，两者都查，命中的就是登录用户
    account_stripped = account.strip()
    result = await db.execute(
        select(User).where(
            or_(User.email == account_stripped.lower(), User.phone == account_stripped)
        )
    )
    return result.scalar_one_or_none()


async def get_user_by_id(db: AsyncSession, user_id: str) -> User | None:
    result = await db.execute(select(User).where(User.id == user_id))
    return result.scalar_one_or_none()


async def list_users_by_ids(db: AsyncSession, user_ids: set[str]) -> list[User]:
    """按 ID 集合批量查用户（市场条目批量补上传者署名用，避免 N+1）。"""
    # 空集合直接返回空列表
    if not user_ids:
        return []
    # IN 查询
    result = await db.execute(select(User).where(User.id.in_(user_ids)))
    return list(result.scalars().all())


async def get_role_by_name(db: AsyncSession, *, tenant_id: str, name: str) -> Role | None:
    """按租户与角色名查角色（阶段 20E：SSO/SCIM 自动建号绑定用户角色用）。"""
    # 查询该租户下指定名称的角色
    result = await db.execute(select(Role).where(Role.tenant_id == tenant_id, Role.name == name).limit(1))
    # 返回角色或 None
    return result.scalar_one_or_none()


async def get_user_role_name(db: AsyncSession, *, user_id: str, tenant_id: str) -> str:
    """取用户角色名；没有绑定任何角色时按普通「用户」处理，避免回退到旧英文 member。"""
    stmt = (
        select(Role.name)
        .join(UserRole, UserRole.role_id == Role.id)
        .where(UserRole.user_id == user_id, Role.tenant_id == tenant_id)
        .limit(1)
    )
    result = await db.execute(stmt)
    return result.scalar_one_or_none() or ROLE_USER


async def get_user_permissions(db: AsyncSession, *, user_id: str, tenant_id: str) -> set[str]:
    """查用户在某租户内所有角色授予的权限点 code 集合。

    必须 join Role 并过滤 tenant_id，保证跨租户角色不泄漏权限。
    """
    stmt = (
        select(Permission.code)
        .join(RolePermission, RolePermission.permission_id == Permission.id)
        .join(Role, Role.id == RolePermission.role_id)
        .join(UserRole, UserRole.role_id == Role.id)
        .where(UserRole.user_id == user_id, Role.tenant_id == tenant_id)
    )
    result = await db.execute(stmt)
    return {row[0] for row in result}


async def list_permissions(db: AsyncSession) -> list[Permission]:
    """列出全部平台级权限点，注册租户时给管理员角色绑定用。"""
    result = await db.execute(select(Permission).order_by(Permission.code))
    return list(result.scalars().all())


async def ensure_permissions(db: AsyncSession) -> list[Permission]:
    """按 PERMISSION_DEFS 幂等补齐权限点并全量返回：已有记录沿用，新增定义插入（版本升级后老库自动拿到新权限点）。"""
    # 先查已有权限点，按 code 建索引用于快速判断
    existing = await list_permissions(db)
    existing_by_code = {perm.code: perm for perm in existing}
    # 标记本轮是否有新增
    added = False
    # 遍历单一事实来源定义，缺失的权限点插入
    for code, description in PERMISSION_DEFS:
        # 已存在直接跳过
        if code in existing_by_code:
            continue
        # 新权限点入库
        db.add(Permission(code=code, description=description))
        added = True
    # 有新增时 flush 让记录带主键，供后续绑定使用
    if added:
        await db.flush()
    # 全量返回，调用方据此给新租户角色绑定权限
    return await list_permissions(db)


async def create_refresh_token(
    db: AsyncSession,
    *,
    user_id: str,
    token_hash: str,
    device_id: str | None,
    expires_at: datetime,
    tenant_id: str | None = None,
) -> RefreshToken:
    record = RefreshToken(
        user_id=user_id,
        token_hash=token_hash,
        device_id=device_id,
        expires_at=expires_at,
        # 阶段 21B：记录签发时的激活租户（空 = 主租户），刷新时保持上下文
        tenant_id=tenant_id,
    )
    db.add(record)
    await db.flush()
    return record


async def get_refresh_token_by_hash(db: AsyncSession, token_hash: str) -> RefreshToken | None:
    result = await db.execute(select(RefreshToken).where(RefreshToken.token_hash == token_hash))
    return result.scalar_one_or_none()


async def revoke_refresh_token(db: AsyncSession, record: RefreshToken) -> None:
    record.revoked_at = datetime.now(timezone.utc)
    await db.flush()


async def revoke_all_refresh_tokens(db: AsyncSession, user_id: str) -> None:
    """阶段 28：重置密码后吊销该用户全部未吊销的刷新令牌，强制所有设备重新登录。"""
    # 查出该用户所有未吊销令牌
    result = await db.execute(
        select(RefreshToken).where(RefreshToken.user_id == user_id, RefreshToken.revoked_at.is_(None))
    )
    # 逐个打上吊销时间
    now = datetime.now(timezone.utc)
    for record in result.scalars().all():
        record.revoked_at = now
    # 刷到会话
    await db.flush()


async def revoke_other_refresh_tokens(db: AsyncSession, user_id: str, keep_token_hash: str | None) -> None:
    """阶段 28：修改密码后吊销该用户除当前设备外的全部刷新令牌。"""
    # 查出该用户所有未吊销令牌
    result = await db.execute(
        select(RefreshToken).where(RefreshToken.user_id == user_id, RefreshToken.revoked_at.is_(None))
    )
    # 统一吊销时间
    now = datetime.now(timezone.utc)
    # 逐个处理
    for record in result.scalars().all():
        # 当前设备令牌保留
        if keep_token_hash and record.token_hash == keep_token_hash:
            continue
        # 其他设备令牌吊销
        record.revoked_at = now
    # 刷到会话
    await db.flush()


async def create_password_reset_code(
    db: AsyncSession,
    *,
    user_id: str,
    email: str,
    code_hash: str,
    expires_at: datetime,
) -> PasswordResetCode:
    """阶段 28：写入一条找回密码验证码记录。"""
    # 新建记录
    record = PasswordResetCode(user_id=user_id, email=email, code_hash=code_hash, expires_at=expires_at)
    # 加入会话并刷主键
    db.add(record)
    await db.flush()
    # 返回新记录
    return record


async def get_latest_password_reset_code(db: AsyncSession, user_id: str) -> PasswordResetCode | None:
    """阶段 28：取用户最近一条找回密码验证码记录（用于冷却判断和校验）。"""
    # 按创建时间倒序取最新一条
    result = await db.execute(
        select(PasswordResetCode)
        .where(PasswordResetCode.user_id == user_id)
        .order_by(PasswordResetCode.created_at.desc())
        .limit(1)
    )
    # 返回记录或 None
    return result.scalar_one_or_none()


async def create_login_code(
    db: AsyncSession,
    *,
    user_id: str,
    email: str,
    code_hash: str,
    expires_at: datetime,
) -> LoginCode:
    """阶段 28：写入一条邮箱登录验证码记录。"""
    # 新建记录
    record = LoginCode(user_id=user_id, email=email, code_hash=code_hash, expires_at=expires_at)
    # 加入会话并刷主键
    db.add(record)
    await db.flush()
    # 返回新记录
    return record


async def get_latest_login_code(db: AsyncSession, user_id: str) -> LoginCode | None:
    """阶段 28：取用户最近一条登录验证码记录（用于冷却判断和校验）。"""
    # 按创建时间倒序取最新一条
    result = await db.execute(
        select(LoginCode)
        .where(LoginCode.user_id == user_id)
        .order_by(LoginCode.created_at.desc())
        .limit(1)
    )
    # 返回记录或 None
    return result.scalar_one_or_none()
