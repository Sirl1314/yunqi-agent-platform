"""阶段 21G：admin 业务规则——平台层开客户租户、建平台内部账号、客户状态管理。"""

import secrets
from datetime import datetime, timezone
from uuid import uuid4

from sqlalchemy.ext.asyncio import AsyncSession

from app.core import email as email_sender
from app.core.errors import AppError
from app.core.permissions import (
    DEVELOPER_ROLE_PERMISSION_CODES,
    PLATFORM_ADMIN_ROLE_PERMISSION_CODES,
    ROLE_ADMIN,
    ROLE_DEVELOPER,
    ROLE_USER,
    TENANT_ADMIN_ROLE_PERMISSION_CODES,
    USER_ROLE_PERMISSION_CODES,
)
from app.core.security import hash_password
from app.modules.admin import repository as admin_repo
from app.modules.admin.schemas import (
    CreateCustomerTenantResponse,
    CreatePlatformAccountResponse,
    PlatformAccountView,
    TenantView,
)
from app.modules.audit import service as audit_service
# 阶段 45：平台建号/建租户后同步旧 SaaS 影子身份
from app.modules.saas_bridge import service as saas_bridge_service
from app.modules.auth import repository as auth_repo
from app.modules.auth.models import Role, RolePermission, UserRole
from app.modules.tenants import repository as tenants_repo
from app.modules.tenants.models import Tenant, TenantMembership
from app.modules.users.models import User


def _generate_temp_password() -> str:
    """生成一次性初始密码：固定前缀 + 随机串，避免易混字符。"""
    # 从 URL 安全随机串里去掉易混字符后取 10 位
    alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789"
    return "Yq" + "".join(secrets.choice(alphabet) for _ in range(10))


def _utcnow() -> datetime:
    """取当前 UTC 时间（带时区），用于软删除时间戳。"""
    # 统一走带时区 UTC 时间，避免与数据库时间比较时偏移
    return datetime.now(timezone.utc)


async def _notify_tenant_members(db: AsyncSession, *, tenant_id: str) -> None:
    """同步租户全部活跃成员到旧 SaaS 影子身份（失败不阻断平台主流程）。"""
    # 遍历租户全部成员关系
    for membership in await tenants_repo.list_memberships_by_tenant(db, tenant_id=tenant_id):
        # 仅同步已加入成员
        if membership.status == "active":
            # 刷新该成员在旧 SaaS 的启用状态
            await saas_bridge_service.notify_identity_changed(db, tenant_id=tenant_id, user_id=membership.user_id)


async def _require_platform_tenant(db: AsyncSession) -> Tenant:
    """取平台方自用租户，未初始化时抛 500 提示先运行种子脚本。"""
    # 按 is_platform 标记查平台租户
    platform_tenant = await admin_repo.get_platform_tenant(db)
    # 未初始化时拒绝
    if platform_tenant is None:
        raise AppError("PLATFORM_TENANT_MISSING", "平台租户未初始化，请先运行种子脚本", 500)
    return platform_tenant


async def _get_platform_account(
    db: AsyncSession, *, platform_tenant_id: str, user_id: str
) -> tuple[User, TenantMembership]:
    """取平台租户内部账号：返回 (用户, 成员关系)，不存在或不属于平台租户抛 404。"""
    # 在平台租户成员关系里找目标账号
    membership = None
    for item in await tenants_repo.list_memberships_by_tenant(db, tenant_id=platform_tenant_id):
        # 命中目标用户 ID 即记下成员关系
        if item.user_id == user_id:
            membership = item
            break
    # 查目标用户
    user = await auth_repo.get_user_by_id(db, user_id)
    # 成员关系或用户不存在，或用户主租户不是平台租户时视为不存在
    if membership is None or user is None or user.tenant_id != platform_tenant_id:
        raise AppError("ACCOUNT_NOT_FOUND", "平台账号不存在", 404)
    return user, membership


async def _count_other_active_admins(db: AsyncSession, *, platform_tenant_id: str, exclude_user_id: str) -> int:
    """统计除指定账号外仍可用（active 且未删除）的平台管理员数量，用于最后管理员保护。"""
    # 计数器
    count = 0
    # 遍历平台租户全部成员关系
    for item in await tenants_repo.list_memberships_by_tenant(db, tenant_id=platform_tenant_id):
        # 只统计管理员角色且排除目标账号
        if item.role != ROLE_ADMIN or item.user_id == exclude_user_id:
            continue
        # 查成员用户
        user = await auth_repo.get_user_by_id(db, item.user_id)
        # 仅统计 active 且未被软删除的管理员
        if user is not None and user.status == "active" and user.deleted_at is None:
            count += 1
    return count


def _platform_account_view(user: User, role: str) -> PlatformAccountView:
    """把平台账号用户模型转成列表视图（账号优先邮箱其次手机号）。"""
    return PlatformAccountView(
        user_id=user.id,
        account=user.email or user.phone or "",
        name=user.name,
        role=role,
        status=user.status,
        created_at=user.created_at,
        deleted_at=user.deleted_at,
    )


async def _ensure_tenant_roles(db: AsyncSession, *, tenant_id: str, role_codes_map: dict[str, frozenset[str]]) -> dict[str, Role]:
    """为租户按名称建固定系统角色并绑定权限点，返回 {角色名: 角色对象}。"""
    roles: dict[str, Role] = {}
    # 全量权限点作为绑定候选
    perms = await auth_repo.ensure_permissions(db)
    # 逐个角色建角色记录并绑定权限
    for name, codes in role_codes_map.items():
        role = Role(tenant_id=tenant_id, name=name, is_system=True)
        db.add(role)
        await db.flush()
        for perm in perms:
            # 只绑定该角色允许的权限点
            if perm.code in codes:
                db.add(RolePermission(role_id=role.id, permission_id=perm.id))
        roles[name] = role
    return roles


async def _ensure_account_unique(db: AsyncSession, account: str) -> None:
    """校验登录账号（手机号或邮箱）未被注册。"""
    if await auth_repo.get_user_by_account(db, account) is not None:
        raise AppError("ACCOUNT_EXISTS", "该手机号或邮箱已注册", 409)


async def create_customer_tenant(
    db: AsyncSession, *, operator: User, operator_tenant_id: str, payload
) -> CreateCustomerTenantResponse:
    """平台管理员开客户租户：建租户 + 两个角色 + 客户管理员账号（首登改密）。"""
    # 客户管理员账号必须未被注册（避免抢占手机号/邮箱）
    account = payload.admin_account.strip()
    # 是否为邮箱账号：邮箱账号后续要接收开通通知并执行域名可达性校验
    is_email = "@" in account
    # 阶段 28：邮箱账号在建租户前先校验格式与域名 MX/A 记录，域名不可收信直接拒绝，避免退信
    if is_email:
        # 校验可收信并取规范化（小写）邮箱
        account = await email_sender.ensure_email_domain_deliverable(account, field_label="客户管理员邮箱")
    await _ensure_account_unique(db, account)
    # 租户 slug 自动生成，平台创建的客户租户用 cust- 前缀区分来源
    tenant = Tenant(
        name=payload.tenant_name.strip(),
        slug=f"cust-{uuid4().hex[:8]}",
        status=payload.status,
        is_platform=False,
        contact_name=(payload.contact_name or "").strip() or None,
        contact_phone=(payload.contact_phone or "").strip() or None,
    )
    db.add(tenant)
    await db.flush()
    # 建两个固定角色：管理员（租户层权限）与用户（基础权限）
    await _ensure_tenant_roles(
        db,
        tenant_id=tenant.id,
        role_codes_map={
            ROLE_ADMIN: TENANT_ADMIN_ROLE_PERMISSION_CODES,
            ROLE_USER: USER_ROLE_PERMISSION_CODES,
        },
    )
    # 初始密码：不填自动生成，只返回这一次
    password = payload.admin_password or _generate_temp_password()
    user = User(
        tenant_id=tenant.id,
        email=account.lower() if is_email else None,
        phone=None if is_email else account,
        password_hash=hash_password(password),
        name=(payload.admin_name or "").strip() or ROLE_ADMIN,
        status="active",
        must_change_password=True,
    )
    db.add(user)
    await db.flush()
    # 绑定管理员角色
    admin_role = await auth_repo.get_role_by_name(db, tenant_id=tenant.id, name=ROLE_ADMIN)
    db.add(UserRole(user_id=user.id, role_id=admin_role.id))
    # 建主租户 active 成员关系（登录/切换器依赖）
    await tenants_repo.create_membership(
        db, user_id=user.id, tenant_id=tenant.id, role=ROLE_ADMIN, status="active", invited_by=operator.id
    )
    # 阶段 45：客户租户及其管理员同步到旧 SaaS（失败不阻断建号）
    await saas_bridge_service.notify_identity_changed(db, tenant_id=tenant.id, user_id=user.id)
    # 审计落在平台租户（操作方上下文），detail 带新租户信息
    await audit_service.record(
        db,
        action="platform.tenant.created",
        tenant_id=operator_tenant_id,
        user_id=operator.id,
        detail={"tenant_id": tenant.id, "name": tenant.name, "status": tenant.status},
    )
    # 阶段 28：账号为邮箱时自动发送登录邮箱 + 初始密码通知邮件（失败不阻断建号）
    email_sent, email_error = False, ""
    # 只有邮箱账号才能收开通通知
    if is_email and user.email:
        # 发送开通通知
        email_sent, email_error = await email_sender.send_account_created_email(
            to_email=user.email,
            name=user.name,
            account=user.email,
            password=password,
            role_label="客户管理员",
            tenant_name=tenant.name,
        )
    return CreateCustomerTenantResponse(
        tenant=TenantView.model_validate(tenant),
        admin_account=account,
        admin_name=user.name,
        admin_password=password,
        email_sent=email_sent,
        email_error=email_error,
    )


async def list_customers(db: AsyncSession, *, include_deleted: bool = False) -> list[TenantView]:
    """平台管理员：列出客户租户（默认隐藏已软删除租户，include_deleted=True 时包含）。"""
    return [
        TenantView.model_validate(tenant)
        for tenant in await admin_repo.list_customer_tenants(db, include_deleted=include_deleted)
    ]


async def update_customer_status(
    db: AsyncSession, *, operator: User, operator_tenant_id: str, tenant_id: str, status: str
) -> TenantView:
    """平台管理员：修改客户租户状态（suspended 停用后全员禁止登录调用）。"""
    # 查目标租户
    tenant = await tenants_repo.get_tenant_by_id(db, tenant_id)
    if tenant is None:
        raise AppError("TENANT_NOT_FOUND", "租户不存在", 404)
    # 平台方自用租户不允许在这里停用，防止把自己锁在门外
    if tenant.is_platform:
        raise AppError("PLATFORM_TENANT_PROTECTED", "平台租户不能在此停用", 400)
    # 阶段 80：已软删除客户需先恢复再改状态，避免绕过删除态
    if tenant.deleted_at is not None:
        raise AppError("TENANT_DELETED", "该客户已删除，请先恢复后再操作", 400)
    # 更新状态
    tenant.status = status
    # 阶段 45：租户停用时同步禁用该租户全部影子账号（失败不阻断状态变更）
    if status == "suspended":
        # 同步禁用租户全部活跃成员
        await _notify_tenant_members(db, tenant_id=tenant.id)
    # 审计状态变更
    await audit_service.record(
        db,
        action="platform.tenant.status_changed",
        tenant_id=operator_tenant_id,
        user_id=operator.id,
        detail={"tenant_id": tenant.id, "name": tenant.name, "status": status},
    )
    return TenantView.model_validate(tenant)


async def delete_customer_tenant(
    db: AsyncSession, *, operator: User, operator_tenant_id: str, tenant_id: str, confirm_name: str
) -> TenantView:
    """阶段 80：平台管理员软删除客户租户（需输入客户名称二次确认；平台租户禁止删除）。"""
    # 查目标租户
    tenant = await tenants_repo.get_tenant_by_id(db, tenant_id)
    if tenant is None:
        raise AppError("TENANT_NOT_FOUND", "租户不存在", 404)
    # 平台租户受保护，禁止删除
    if tenant.is_platform:
        raise AppError("PLATFORM_TENANT_PROTECTED", "平台租户不能删除", 400)
    # 已删除时幂等返回当前视图，避免重复点击报错
    if tenant.deleted_at is not None:
        return TenantView.model_validate(tenant)
    # 二次确认：输入名称必须与客户名称完全一致（去首尾空格后比较）
    if confirm_name.strip() != tenant.name:
        raise AppError("TENANT_CONFIRM_MISMATCH", "输入的客户名称与目标客户不一致，无法删除", 400)
    # 软删除：记录删除时间并同步置为停用，复用现有停用拦截让全员立即无法登录调用
    tenant.deleted_at = _utcnow()
    # 停用状态让鉴权层与网关直接拒绝该租户全部账号
    tenant.status = "suspended"
    # 同步禁用该租户全部影子账号（失败不阻断删除）
    await _notify_tenant_members(db, tenant_id=tenant.id)
    # 审计删除操作（落在操作方租户）
    await audit_service.record(
        db,
        action="platform.tenant.deleted",
        tenant_id=operator_tenant_id,
        user_id=operator.id,
        detail={"tenant_id": tenant.id, "name": tenant.name},
    )
    return TenantView.model_validate(tenant)


async def restore_customer_tenant(
    db: AsyncSession, *, operator: User, operator_tenant_id: str, tenant_id: str
) -> TenantView:
    """阶段 80：平台管理员恢复已软删除的客户租户（清空删除时间并恢复为正式状态）。"""
    # 查目标租户
    tenant = await tenants_repo.get_tenant_by_id(db, tenant_id)
    if tenant is None:
        raise AppError("TENANT_NOT_FOUND", "租户不存在", 404)
    # 平台租户不走这里
    if tenant.is_platform:
        raise AppError("PLATFORM_TENANT_PROTECTED", "平台租户不能在此恢复", 400)
    # 未删除的客户不允许走恢复接口
    if tenant.deleted_at is None:
        raise AppError("TENANT_NOT_DELETED", "该客户未被删除，无需恢复", 400)
    # 清空软删除时间并恢复为正式状态
    tenant.deleted_at = None
    tenant.status = "active"
    # 同步恢复该租户影子账号可用状态（失败不阻断恢复）
    await _notify_tenant_members(db, tenant_id=tenant.id)
    # 审计恢复操作（落在操作方租户）
    await audit_service.record(
        db,
        action="platform.tenant.restored",
        tenant_id=operator_tenant_id,
        user_id=operator.id,
        detail={"tenant_id": tenant.id, "name": tenant.name, "status": tenant.status},
    )
    return TenantView.model_validate(tenant)


async def create_platform_account(
    db: AsyncSession, *, operator: User, operator_tenant_id: str, payload
) -> CreatePlatformAccountResponse:
    """平台管理员建平台内部账号：管理员（全平台权限）、开发者（只上传官方内容）或用户（仅使用智能体）。"""
    # 账号唯一校验
    account = payload.account.strip()
    # 是否为邮箱账号：邮箱账号要接收开通通知并执行域名可达性校验
    is_email = "@" in account
    # 阶段 28：邮箱账号在建号前先校验格式与域名 MX/A 记录，域名不可收信直接拒绝，避免退信
    if is_email:
        # 校验可收信并取规范化（小写）邮箱
        account = await email_sender.ensure_email_domain_deliverable(account, field_label="登录邮箱")
    await _ensure_account_unique(db, account)
    # 平台租户必须已 seed
    platform_tenant = await admin_repo.get_platform_tenant(db)
    if platform_tenant is None:
        raise AppError("PLATFORM_TENANT_MISSING", "平台租户未初始化，请先运行种子脚本", 500)
    # 角色名决定权限集合：管理员全平台权限、开发者仅上传权限、用户仅使用智能体
    role_codes = (
        PLATFORM_ADMIN_ROLE_PERMISSION_CODES
        if payload.role == ROLE_ADMIN
        else DEVELOPER_ROLE_PERMISSION_CODES
        if payload.role == ROLE_DEVELOPER
        else USER_ROLE_PERMISSION_CODES
    )
    # 角色权限集合非空校验，防止未来新增角色漏配权限
    if not role_codes:
        raise AppError("ROLE_INVALID", "平台角色权限未配置", 500)
    # 平台租户内该角色必须已存在（seed 已建）
    role = await auth_repo.get_role_by_name(db, tenant_id=platform_tenant.id, name=payload.role)
    if role is None:
        raise AppError("ROLE_NOT_FOUND", "平台角色未初始化，请先运行种子脚本", 500)
    # 初始密码：不填自动生成，只返回这一次
    password = payload.password or _generate_temp_password()
    user = User(
        tenant_id=platform_tenant.id,
        email=account.lower() if is_email else None,
        phone=None if is_email else account,
        password_hash=hash_password(password),
        name=(payload.name or "").strip() or account,
        status="active",
        must_change_password=True,
    )
    db.add(user)
    await db.flush()
    # 绑定角色与主租户成员关系
    db.add(UserRole(user_id=user.id, role_id=role.id))
    await tenants_repo.create_membership(
        db, user_id=user.id, tenant_id=platform_tenant.id, role=payload.role, status="active", invited_by=operator.id
    )
    # 阶段 45：平台账号同步到旧 SaaS 影子身份（失败不阻断建号）
    await saas_bridge_service.notify_identity_changed(db, tenant_id=platform_tenant.id, user_id=user.id)
    # 审计平台建号
    await audit_service.record(
        db,
        action="platform.account.created",
        tenant_id=operator_tenant_id,
        user_id=operator.id,
        detail={"user_id": user.id, "account": account, "role": payload.role},
    )
    # 阶段 80：统一走视图构造助手（带 deleted_at 字段）
    view = _platform_account_view(user, payload.role)
    # 阶段 28：账号为邮箱时自动发送登录邮箱 + 初始密码通知邮件（失败不阻断建号）
    email_sent, email_error = False, ""
    # 只有邮箱账号才能收开通通知
    if is_email and user.email:
        # 发送开通通知（平台租户内角色：管理员 / 开发者 / 用户）
        email_sent, email_error = await email_sender.send_account_created_email(
            to_email=user.email,
            name=user.name,
            account=user.email,
            password=password,
            role_label=payload.role,
            tenant_name=platform_tenant.name,
        )
    return CreatePlatformAccountResponse(
        account=view, password=password, email_sent=email_sent, email_error=email_error
    )


async def list_platform_accounts(db: AsyncSession, *, include_deleted: bool = False) -> list[PlatformAccountView]:
    """平台管理员：列出平台租户内部账号（含角色名）；默认隐藏已软删除账号。"""
    platform_tenant = await admin_repo.get_platform_tenant(db)
    if platform_tenant is None:
        return []
    views: list[PlatformAccountView] = []
    # 查平台租户全部成员关系（含角色名）
    for membership in await tenants_repo.list_memberships_by_tenant(db, tenant_id=platform_tenant.id):
        user = await auth_repo.get_user_by_id(db, membership.user_id)
        if user is None:
            continue
        # 阶段 80：默认隐藏已软删除账号，显式要求查看已删除时返回
        if user.deleted_at is not None and not include_deleted:
            continue
        # 统一走视图构造助手
        views.append(_platform_account_view(user, membership.role))
    return views


async def update_platform_account_status(
    db: AsyncSession, *, operator: User, operator_tenant_id: str, user_id: str, status: str
) -> PlatformAccountView:
    """阶段 80：平台管理员停用/恢复平台内部账号（不能停用自己，不能停用最后一个平台管理员）。"""
    # 平台租户必须已初始化
    platform_tenant = await _require_platform_tenant(db)
    # 取目标平台账号与成员关系
    target, membership = await _get_platform_account(db, platform_tenant_id=platform_tenant.id, user_id=user_id)
    # 已删除账号需先恢复，不能直接切换停用状态
    if target.deleted_at is not None:
        raise AppError("ACCOUNT_DELETED", "该账号已删除，请先恢复后再操作", 400)
    # 停用前做两项保护校验
    if status == "suspended":
        # 不能停用当前登录账号，防止把自己锁在门外
        if target.id == operator.id:
            raise AppError("ACCOUNT_SELF_PROTECTED", "不能停用当前登录账号", 400)
        # 目标为平台管理员时，必须至少保留一个其他可用管理员
        if membership.role == ROLE_ADMIN and (
            await _count_other_active_admins(db, platform_tenant_id=platform_tenant.id, exclude_user_id=target.id) == 0
        ):
            raise AppError("LAST_ADMIN_PROTECTED", "至少保留一个可用的平台管理员", 400)
    # 写入目标状态
    target.status = status
    # 同步旧 SaaS 影子身份启用状态（失败不阻断）
    await saas_bridge_service.notify_identity_changed(db, tenant_id=platform_tenant.id, user_id=target.id)
    # 审计状态变更
    await audit_service.record(
        db,
        action="platform.account.status_changed",
        tenant_id=operator_tenant_id,
        user_id=operator.id,
        detail={
            "user_id": target.id,
            "account": target.email or target.phone or "",
            "role": membership.role,
            "status": status,
        },
    )
    return _platform_account_view(target, membership.role)


async def delete_platform_account(
    db: AsyncSession, *, operator: User, operator_tenant_id: str, user_id: str
) -> PlatformAccountView:
    """阶段 80：平台管理员软删除平台内部账号（不能删除自己，不能删除最后一个平台管理员）。"""
    # 平台租户必须已初始化
    platform_tenant = await _require_platform_tenant(db)
    # 取目标平台账号与成员关系
    target, membership = await _get_platform_account(db, platform_tenant_id=platform_tenant.id, user_id=user_id)
    # 已删除时幂等返回当前视图，避免重复点击报错
    if target.deleted_at is not None:
        return _platform_account_view(target, membership.role)
    # 不能删除当前登录账号，防止把自己锁在门外
    if target.id == operator.id:
        raise AppError("ACCOUNT_SELF_PROTECTED", "不能删除当前登录账号", 400)
    # 目标为平台管理员时，必须至少保留一个其他可用管理员
    if membership.role == ROLE_ADMIN and (
        await _count_other_active_admins(db, platform_tenant_id=platform_tenant.id, exclude_user_id=target.id) == 0
    ):
        raise AppError("LAST_ADMIN_PROTECTED", "至少保留一个可用的平台管理员", 400)
    # 软删除：记录删除时间并同步置为停用，复用停用拦截让该账号立即无法登录
    target.deleted_at = _utcnow()
    target.status = "suspended"
    # 同步旧 SaaS 影子身份禁用状态（失败不阻断）
    await saas_bridge_service.notify_identity_changed(db, tenant_id=platform_tenant.id, user_id=target.id)
    # 审计删除操作
    await audit_service.record(
        db,
        action="platform.account.deleted",
        tenant_id=operator_tenant_id,
        user_id=operator.id,
        detail={
            "user_id": target.id,
            "account": target.email or target.phone or "",
            "role": membership.role,
        },
    )
    return _platform_account_view(target, membership.role)


async def restore_platform_account(
    db: AsyncSession, *, operator: User, operator_tenant_id: str, user_id: str
) -> PlatformAccountView:
    """阶段 80：平台管理员恢复已软删除的平台内部账号（清空删除时间并恢复为 active）。"""
    # 平台租户必须已初始化
    platform_tenant = await _require_platform_tenant(db)
    # 取目标平台账号与成员关系
    target, membership = await _get_platform_account(db, platform_tenant_id=platform_tenant.id, user_id=user_id)
    # 未删除的账号不允许走恢复接口
    if target.deleted_at is None:
        raise AppError("ACCOUNT_NOT_DELETED", "该账号未被删除，无需恢复", 400)
    # 清空软删除时间并恢复为正常状态
    target.deleted_at = None
    target.status = "active"
    # 同步旧 SaaS 影子身份启用状态（失败不阻断）
    await saas_bridge_service.notify_identity_changed(db, tenant_id=platform_tenant.id, user_id=target.id)
    # 审计恢复操作
    await audit_service.record(
        db,
        action="platform.account.restored",
        tenant_id=operator_tenant_id,
        user_id=operator.id,
        detail={
            "user_id": target.id,
            "account": target.email or target.phone or "",
            "role": membership.role,
        },
    )
    return _platform_account_view(target, membership.role)
