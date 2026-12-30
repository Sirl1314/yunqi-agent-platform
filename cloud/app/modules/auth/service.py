"""auth 业务规则：登录、刷新、登出。"""

import hashlib
import secrets
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from sqlalchemy.ext.asyncio import AsyncSession

from app.core import email as email_sender
from app.core.config import settings
from app.core.errors import AppError
from app.core.permissions import ROLE_ADMIN, ROLE_USER, TENANT_ADMIN_ROLE_PERMISSION_CODES, USER_ROLE_PERMISSION_CODES
from app.core.security import create_access_token, hash_password, verify_password
from app.modules.audit import service as audit_service
from app.modules.auth import repository as auth_repo
from app.modules.auth import mfa_service
from app.modules.auth.models import Role, RolePermission, UserRole
from app.modules.auth.schemas import LoginRequest, RegisterRequest, TokenResponse
from app.modules.devices import service as devices_service
# 阶段 45：注册账号时同步旧 SaaS 影子身份
from app.modules.saas_bridge import service as saas_bridge_service
from app.modules.tenants import repository as tenants_repo
from app.modules.tenants import service as tenants_service
from app.modules.users.models import User


def _hash_refresh_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _check_user_usable(user: User) -> None:
    if user.status != "active":
        raise AppError("ACCOUNT_DISABLED", "账号已停用", 403)


async def _check_tenant_active(db: AsyncSession, tenant_id: str) -> None:
    """阶段 21G：租户停用后全员禁止登录/调用（租户级开关，与额度体系联动）。"""
    # 查租户状态
    tenant = await tenants_repo.get_tenant_by_id(db, tenant_id)
    # 租户不存在或已停用都拒绝
    if tenant is None or tenant.status == "suspended":
        # 统一提示，不暴露租户是否存在
        raise AppError("TENANT_SUSPENDED", "所在租户已停用，请联系管理员", 403)


def _mask_account(account: str) -> str:
    """脱敏登录账号：手机号留头尾、邮箱留首字母，避免把敏感标识落审计。"""
    if "@" in account:
        # 邮箱：a***@b.com
        local, _, domain = account.partition("@")
        head = local[:1] if local else "*"
        return f"{head}***@{domain}"
    if len(account) >= 7:
        # 手机号：138****0000
        return account[:3] + "****" + account[-4:]
    return "***"


async def _issue_tokens(
    db: AsyncSession,
    user: User,
    device_id: str | None,
    tenant_id: str | None = None,
    role: str | None = None,
    permissions: list[str] | None = None,
) -> TokenResponse:
    """签发令牌；tenant_id 指定激活租户（默认主租户），role/permissions 可预计算传入。"""
    # 激活租户：未指定时用主租户
    active_tenant_id = tenant_id or user.tenant_id
    # 取角色名与权限点，一并返回给桌面端做界面门控（切换租户时按成员关系预传）
    active_role = role if role is not None else await auth_repo.get_user_role_name(
        db, user_id=user.id, tenant_id=active_tenant_id
    )
    active_permissions = permissions if permissions is not None else sorted(
        await auth_repo.get_user_permissions(db, user_id=user.id, tenant_id=active_tenant_id)
    )
    # 访问令牌绑定激活租户
    access_token = create_access_token(
        subject=user.id, tenant_id=active_tenant_id, role=active_role, device_id=device_id
    )

    refresh_raw = secrets.token_urlsafe(48)
    expires_at = datetime.now(timezone.utc) + timedelta(days=settings.refresh_token_expire_days)
    await auth_repo.create_refresh_token(
        db,
        user_id=user.id,
        token_hash=_hash_refresh_token(refresh_raw),
        device_id=device_id,
        expires_at=expires_at,
        # 阶段 21B：刷新令牌绑定激活租户，续期时保持同一租户上下文
        tenant_id=active_tenant_id,
    )

    return TokenResponse(
        access_token=access_token,
        refresh_token=refresh_raw,
        expires_in=settings.access_token_expire_minutes * 60,
        tenant_id=active_tenant_id,
        tenant_name=await _get_tenant_name(db, active_tenant_id),
        user_id=user.id,
        name=user.name,
        role=active_role,
        permissions=active_permissions,
        # 阶段 21B：带上可访问租户列表（含待接受邀请）
        memberships=await tenants_service.build_membership_views(db, user_id=user.id),
    )


async def _get_tenant_name(db: AsyncSession, tenant_id: str) -> str:
    """取租户名称，查不到时返回空串，避免因为租户缺失导致登录失败。"""
    # 按租户主键查租户
    tenant = await tenants_repo.get_tenant_by_id(db, tenant_id)
    # 查到就返回名称，查不到返回空串
    return tenant.name if tenant is not None else ""


async def authenticate_password(db: AsyncSession, account: str, password: str) -> User:
    """校验平台账号密码、账号启用状态与租户状态（登录与旧 SaaS 统一登录共用）。"""
    # 按账号（手机号或邮箱）查用户，不再只认邮箱
    user = await auth_repo.get_user_by_account(db, account)
    # 账号不存在或密码错误统一拒绝，避免泄露账号是否存在
    if user is None or not verify_password(password, user.password_hash):
        # 登录失败写审计，只记脱敏账号，不记密码
        await audit_service.record(
            db,
            action="auth.login_failed",
            detail={"account": _mask_account(account)},
        )
        raise AppError("INVALID_CREDENTIALS", "账号或密码错误", 401)
    # 账号必须处于启用状态
    _check_user_usable(user)
    # 阶段 21G：主租户停用则拒绝登录
    await _check_tenant_active(db, user.tenant_id)
    return user


async def login(db: AsyncSession, payload: LoginRequest):
    """密码登录：校验通过后，已启用 MFA 的用户先返回挑战，验证码通过再签发令牌。"""
    # 统一校验账号密码与租户状态
    user = await authenticate_password(db, payload.account, payload.password)
    # 阶段 20E：已启用 MFA 的账号先签发挑战令牌，等验证码完成登录
    if user.mfa_enabled:
        # 生成挑战令牌
        mfa_token, expires_in = mfa_service.create_mfa_challenge_token(user.id)
        # 返回挑战响应
        return {"requires_mfa": True, "mfa_token": mfa_token, "expires_in": expires_in}
    result = await _issue_tokens(db, user, payload.device_id)

    # 登录成功写审计
    await audit_service.record(
        db,
        action="auth.login",
        tenant_id=user.tenant_id,
        user_id=user.id,
        detail={"account": _mask_account(payload.account)},
    )
    # 带了设备标识就注册/刷新设备，用于设备管理
    if payload.device_id:
        await devices_service.register(
            db,
            tenant_id=user.tenant_id,
            user_id=user.id,
            device_id=payload.device_id,
            name=payload.device_name,
        )
    return result


async def authenticate_for_saas(db: AsyncSession, account: str, password: str) -> dict:
    """旧 SaaS Web 统一登录：校验云栖平台账号后返回旧 SaaS 影子身份快照。"""
    # 复用平台密码登录校验，保证停用账号/租户和密码规则与平台完全一致
    user = await authenticate_password(db, account, password)
    # 旧 SaaS 登录页暂不承载二次验证，明确提示去平台完成
    if user.mfa_enabled:
        raise AppError("MFA_REQUIRED", "该账号已开启二次验证，请先在云栖平台完成验证", 403)
    # 复用身份桥接快照，保证租户映射与角色映射只有一份规则
    identity = await saas_bridge_service.build_identity_payload(
        db, tenant_id=user.tenant_id, user_id=user.id
    )
    # 账号或租户停用时禁止进入旧 SaaS
    if not identity.get("enabled"):
        raise AppError("ACCOUNT_OR_TENANT_DISABLED", "账号或所在租户已停用", 403)
    # 记录平台侧统一登录审计，标明来源为旧 SaaS Web
    await audit_service.record(
        db,
        action="auth.login",
        tenant_id=user.tenant_id,
        user_id=user.id,
        detail={"account": _mask_account(account), "channel": "legacy_saas"},
    )
    return identity


async def verify_mfa_login(db: AsyncSession, payload) -> TokenResponse:
    """阶段 20E：校验 MFA 挑战令牌 + TOTP 验证码，通过后签发正式访问令牌。"""
    # 解码挑战令牌拿用户 ID
    user_id = mfa_service.decode_mfa_challenge(payload.mfa_token)
    # 按 ID 查用户
    user = await auth_repo.get_user_by_id(db, user_id)
    # 用户不存在或未启用 MFA
    if user is None or not user.mfa_enabled:
        # 统一拒绝
        raise AppError("INVALID_MFA_TOKEN", "验证会话无效，请重新登录", 401)
    # 账号可用性校验
    _check_user_usable(user)
    # 阶段 21G：主租户停用则拒绝登录
    await _check_tenant_active(db, user.tenant_id)
    # 校验 TOTP 验证码
    try:
        # 读取密钥
        secret = mfa_service.load_mfa_secret(user)
        # 验证码错误
        if not mfa_service.verify_totp(secret, payload.code):
            # 失败审计
            await audit_service.record(
                db,
                action="auth.mfa_verify_failed",
                tenant_id=user.tenant_id,
                user_id=user.id,
                detail={"account": _mask_account(user.email or user.phone or "")},
            )
            # 拒绝
            raise AppError("MFA_CODE_INVALID", "验证码错误，请重试", 401)
    except AppError:
        # 继续向上抛
        raise
    # 签发正式令牌
    result = await _issue_tokens(db, user, payload.device_id)
    # 完成登录审计
    await audit_service.record(
        db,
        action="auth.login",
        tenant_id=user.tenant_id,
        user_id=user.id,
        detail={"account": _mask_account(user.email or user.phone or ""), "mfa": True},
    )
    # 设备注册
    if payload.device_id:
        await devices_service.register(
            db,
            tenant_id=user.tenant_id,
            user_id=user.id,
            device_id=payload.device_id,
            name=payload.device_name,
        )
    # 返回令牌
    return result


async def begin_mfa_setup(db: AsyncSession, user: User):
    """阶段 20E：开始绑定 MFA——生成新密钥密文入库并返回 otpauth URI。"""
    # 生成密钥并密文写入（未启用状态）
    secret = mfa_service.store_mfa_secret(user)
    # 返回二维码 URI 与手工密钥
    return {
        "otpauth_uri": mfa_service.build_otpauth_uri(secret, user.email or user.phone or user.name or user.id),
        "secret": secret,
    }


async def confirm_mfa_setup(db: AsyncSession, user: User, code: str):
    """阶段 20E：确认绑定——用当前密钥校验一次 TOTP，通过后正式启用。"""
    # 未开始绑定
    if not user.mfa_secret_encrypted:
        # 明确报错
        raise AppError("MFA_NOT_SETUP", "请先发起 MFA 绑定", 400)
    # 已启用直接拒绝重复绑定
    if user.mfa_enabled:
        # 明确报错
        raise AppError("MFA_ALREADY_ENABLED", "MFA 已启用", 400)
    # 读取密钥并校验
    secret = mfa_service.load_mfa_secret(user)
    # 验证码错误
    if not mfa_service.verify_totp(secret, code):
        # 拒绝绑定
        raise AppError("MFA_CODE_INVALID", "验证码错误，请重试", 400)
    # 正式启用
    user.mfa_enabled = True
    # 审计绑定
    await audit_service.record(
        db,
        action="auth.mfa_enabled",
        tenant_id=user.tenant_id,
        user_id=user.id,
        detail={"account": _mask_account(user.email or user.phone or "")},
    )
    # 返回成功
    return {"ok": True}


async def disable_mfa(db: AsyncSession, user: User, code: str):
    """阶段 20E：解绑 MFA——校验当前 TOTP 后关闭。"""
    # 未启用直接报错
    if not user.mfa_enabled:
        # 明确报错
        raise AppError("MFA_NOT_ENABLED", "MFA 未启用", 400)
    # 校验当前验证码
    secret = mfa_service.load_mfa_secret(user)
    # 验证码错误
    if not mfa_service.verify_totp(secret, code):
        # 拒绝解绑
        raise AppError("MFA_CODE_INVALID", "验证码错误，请重试", 400)
    # 关闭并清空密钥
    user.mfa_enabled = False
    # 清空密文
    user.mfa_secret_encrypted = None
    # 审计解绑
    await audit_service.record(
        db,
        action="auth.mfa_disabled",
        tenant_id=user.tenant_id,
        user_id=user.id,
        detail={"account": _mask_account(user.email or user.phone or "")},
    )
    # 返回成功
    return {"ok": True}


async def register(db: AsyncSession, payload: RegisterRequest) -> TokenResponse:
    """注册租户：建租户 + 两个固定角色（管理员 / 用户）+ 首个账号绑定管理员，注册即登录。"""
    # 账号唯一校验：手机号或邮箱都不能重复
    if await auth_repo.get_user_by_account(db, payload.account) is not None:
        raise AppError("ACCOUNT_EXISTS", "该手机号或邮箱已注册", 409)

    # 自动生成唯一 slug，租户 slug 不暴露给用户
    slug = f"tenant-{uuid4().hex[:8]}"
    tenant = await tenants_repo.create_tenant(db, name=payload.tenant_name, slug=slug)

    # 新租户只建两个固定系统角色：管理员与用户；用户角色预留给后续普通成员
    admin_role = Role(tenant_id=tenant.id, name=ROLE_ADMIN, is_system=True)
    user_role = Role(tenant_id=tenant.id, name=ROLE_USER, is_system=True)
    db.add_all([admin_role, user_role])
    await db.flush()

    # 管理员绑定租户层管理权限（阶段 21G：platform.* 只属于平台租户，注册自建租户的管理员没有）
    # 用户只绑定基础使用权限（agent.run）
    for perm in await auth_repo.ensure_permissions(db):
        if perm.code in TENANT_ADMIN_ROLE_PERMISSION_CODES:
            db.add(RolePermission(role_id=admin_role.id, permission_id=perm.id))
        if perm.code in USER_ROLE_PERMISSION_CODES:
            db.add(RolePermission(role_id=user_role.id, permission_id=perm.id))

    # 注册人就是该租户的首个管理员：账号是邮箱存 email，是手机号存 phone
    is_email = "@" in payload.account
    user = User(
        tenant_id=tenant.id,
        email=payload.account.lower() if is_email else None,
        phone=None if is_email else payload.account,
        password_hash=hash_password(payload.password),
        name=payload.name or ROLE_ADMIN,
        status="active",
    )
    db.add(user)
    await db.flush()
    db.add(UserRole(user_id=user.id, role_id=admin_role.id))
    # 阶段 21B：注册人同时建主租户的 active 成员关系（管理员），登录/切换器依赖
    await tenants_repo.create_membership(
        db, user_id=user.id, tenant_id=tenant.id, role=ROLE_ADMIN, status="active"
    )
    # 阶段 45：新注册账号同步到旧 SaaS 影子身份（失败不阻断注册）
    await saas_bridge_service.notify_identity_changed(db, tenant_id=tenant.id, user_id=user.id)

    # 注册写审计
    await audit_service.record(
        db,
        action="tenant.register",
        tenant_id=tenant.id,
        user_id=user.id,
        detail={"tenant_slug": slug},
    )
    # 注册即登录，直接发令牌
    return await _issue_tokens(db, user, None)


def _ensure_aware(dt: datetime) -> datetime:
    """SQLite 读回的 datetime 是 naive，归一化为 UTC aware，保证与 PG 行为一致。"""
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt


async def refresh(db: AsyncSession, refresh_token: str) -> TokenResponse:
    record = await auth_repo.get_refresh_token_by_hash(db, _hash_refresh_token(refresh_token))
    if record is None or record.revoked_at is not None:
        raise AppError("INVALID_REFRESH_TOKEN", "刷新令牌无效", 401)
    if _ensure_aware(record.expires_at) < datetime.now(timezone.utc):
        raise AppError("REFRESH_EXPIRED", "刷新令牌已过期", 401)

    user = await auth_repo.get_user_by_id(db, record.user_id)
    if user is None:
        raise AppError("INVALID_REFRESH_TOKEN", "刷新令牌无效", 401)
    _check_user_usable(user)
    # 阶段 21G：刷新时保持的租户上下文停用则拒绝续期
    await _check_tenant_active(db, record.tenant_id or user.tenant_id)

    # 旋转刷新令牌：旧令牌作废，发新的（保持签发时的租户上下文，旧记录为空回退主租户）
    await auth_repo.revoke_refresh_token(db, record)
    return await _issue_tokens(db, user, record.device_id, tenant_id=record.tenant_id or user.tenant_id)


async def switch_tenant(db: AsyncSession, user: User, target_tenant_id: str) -> TokenResponse:
    """阶段 21B：切换激活租户——目标租户必须是本人 active 成员，签发新租户上下文令牌。"""
    # 查成员关系
    membership = await tenants_repo.get_membership(db, user_id=user.id, tenant_id=target_tenant_id)
    # 不存在或不是 active 成员都拒绝（pending 未接受不能切换）
    if membership is None or membership.status != "active":
        # 统一拒绝
        raise AppError("TENANT_FORBIDDEN", "你不是该租户的成员", 403)
    # 阶段 21G：目标租户已停用则拒绝切换
    await _check_tenant_active(db, target_tenant_id)
    # 在当前租户上下文写切换审计
    await audit_service.record(
        db,
        action="tenant.switch",
        tenant_id=target_tenant_id,
        user_id=user.id,
        detail={"membership_id": membership.id, "role": membership.role},
    )
    # 用成员关系里的角色签发新租户上下文令牌（角色权限从目标租户查，这里只传角色名）
    return await _issue_tokens(db, user, None, tenant_id=target_tenant_id, role=membership.role)


async def logout(db: AsyncSession, refresh_token: str) -> None:
    record = await auth_repo.get_refresh_token_by_hash(db, _hash_refresh_token(refresh_token))
    if record is not None and record.revoked_at is None:
        await auth_repo.revoke_refresh_token(db, record)
        # 登出写审计，需要反查用户拿租户
        user = await auth_repo.get_user_by_id(db, record.user_id)
        if user is not None:
            await audit_service.record(
                db,
                action="auth.logout",
                tenant_id=user.tenant_id,
                user_id=user.id,
            )


# ---- 阶段 28：邮箱找回密码 ----


def _generate_one_time_code() -> str:
    """生成 6 位数字一次性验证码（使用密码学安全随机数），找回密码与验证码登录共用。"""
    # 取 0-999999 均匀随机整数并左补零到 6 位
    return f"{secrets.randbelow(1_000_000):06d}"


def _hash_one_time_code(code: str) -> str:
    """对验证码做加盐 SHA256 哈希，数据库不保存明文验证码；两类场景共用同一哈希口径。"""
    # 用服务端密钥做盐，避免拖库后被彩虹表还原
    raw = f"{code}:{settings.jwt_secret}".encode("utf-8")
    # 返回十六进制哈希
    return hashlib.sha256(raw).hexdigest()


async def request_password_reset(db: AsyncSession, email: str) -> dict:
    """申请找回密码验证码：只对已注册且有邮箱的激活账号真实发信，对外统一文案防枚举。"""
    # 邮箱统一小写去空格
    normalized = email.strip().lower()
    # 发件服务未配置时明确报错，避免对管理员假装发送成功
    if not email_sender.is_email_configured():
        # 返回 503 提示补充环境变量
        raise AppError("EMAIL_NOT_CONFIGURED", "邮件服务尚未配置，请联系管理员", 503)
    # 阶段 28：发验证码前校验邮箱格式与域名 MX/A 记录，域名不可收信直接提示，避免退信回管理员邮箱
    normalized = await email_sender.ensure_email_domain_deliverable(normalized, field_label="邮箱")
    # 统一对外提示，不暴露邮箱是否注册
    generic_message = "如果该邮箱已注册，验证码已发送，请查收邮箱（没收到请查看垃圾箱）"
    # 按邮箱查用户
    user = await auth_repo.get_user_by_email(db, normalized)
    # 邮箱未注册或账号停用时直接返回统一提示，不发送邮件
    if user is None or user.status != "active":
        # 返回统一文案
        return {"message": generic_message}
    # 当前时间
    now = datetime.now(timezone.utc)
    # 查最近一条验证码记录用于冷却判断
    latest = await auth_repo.get_latest_password_reset_code(db, user.id)
    # 冷却期内重复申请不重复发信，避免被刷邮件
    if latest is not None and (now - _ensure_aware(latest.created_at)).total_seconds() < settings.password_reset_resend_cooldown_seconds:
        # 仍返回统一提示
        return {"message": generic_message}
    # 生成 6 位验证码
    code = _generate_one_time_code()
    # 计算过期时间
    expires_at = now + timedelta(minutes=settings.password_reset_code_expire_minutes)
    # 落库哈希与过期时间
    await auth_repo.create_password_reset_code(
        db,
        user_id=user.id,
        email=normalized,
        code_hash=_hash_one_time_code(code),
        expires_at=expires_at,
    )
    # 写审计（脱敏邮箱，不记验证码）
    await audit_service.record(
        db,
        action="auth.password_reset_requested",
        tenant_id=user.tenant_id,
        user_id=user.id,
        detail={"email": _mask_account(normalized)},
    )
    # 邮件有效期（分钟）
    expire_minutes = settings.password_reset_code_expire_minutes
    # 阶段 77：构建纯文本 + 品牌化 HTML 双版本正文，六位验证码独立展示不换行
    body, html_body = email_sender.build_verification_code_email_content(
        name=user.name or "",
        code=code,
        title="重置密码验证码",
        action_text="您正在重置云栖 Agent 登录密码",
        expire_minutes=expire_minutes,
        safety_note="如果这不是您本人的操作，请忽略本邮件，您的密码不会被修改。",
    )
    # 主题带上验证码，邮件列表里无需打开即可看到；通过 QQ 邮箱 SMTP 发送验证码邮件
    await email_sender.send_email(
        normalized,
        f"【云栖 Agent】重置密码验证码：{code}",
        body,
        html_body=html_body,
    )
    # 返回统一成功提示
    return {"message": generic_message}


async def reset_password_with_code(db: AsyncSession, email: str, code: str, new_password: str) -> dict:
    """凭邮箱验证码重置密码，成功后吊销该用户全部刷新令牌强制重新登录。"""
    # 邮箱统一小写去空格
    normalized = email.strip().lower()
    # 验证码错误统一提示，不暴露具体原因
    invalid_error = AppError("RESET_CODE_INVALID", "验证码错误或已过期，请重新获取", 400)
    # 按邮箱查用户
    user = await auth_repo.get_user_by_email(db, normalized)
    # 用户不存在直接按验证码无效处理
    if user is None:
        # 抛出统一错误
        raise invalid_error
    # 取最新一条验证码记录
    record = await auth_repo.get_latest_password_reset_code(db, user.id)
    # 当前时间
    now = datetime.now(timezone.utc)
    # 无记录 / 已使用 / 已过期都按无效处理
    if record is None or record.used_at is not None or _ensure_aware(record.expires_at) < now:
        # 抛出统一错误
        raise invalid_error
    # 错误次数超过上限后必须重新获取验证码
    if record.attempts >= settings.password_reset_max_attempts:
        # 返回需要重新获取的提示
        raise AppError("RESET_CODE_LOCKED", "验证码错误次数过多，请重新获取验证码", 429)
    # 常量时间比较验证码哈希，防止时序攻击
    if not secrets.compare_digest(record.code_hash, _hash_one_time_code(code)):
        # 失败次数加一
        record.attempts += 1
        # 写失败审计
        await audit_service.record(
            db,
            action="auth.password_reset_failed",
            tenant_id=user.tenant_id,
            user_id=user.id,
            detail={"email": _mask_account(normalized), "attempts": record.attempts},
        )
        # 这里抛错会被请求级依赖回滚，先显式提交失败次数与审计，保证错误次数真正累计
        await db.commit()
        # 抛出统一错误
        raise invalid_error
    # 标记验证码已使用（一次性）
    record.used_at = now
    # 更新为新密码哈希
    user.password_hash = hash_password(new_password)
    # 重置后不再强制修改密码
    user.must_change_password = False
    # 吊销该用户全部刷新令牌，其他设备需重新登录
    await auth_repo.revoke_all_refresh_tokens(db, user.id)
    # 写重置成功审计
    await audit_service.record(
        db,
        action="auth.password_reset",
        tenant_id=user.tenant_id,
        user_id=user.id,
        detail={"email": _mask_account(normalized)},
    )
    # 返回成功提示
    return {"message": "密码已重置，请使用新密码登录"}


# ---- 阶段 28：邮箱验证码登录 ----


async def request_login_code(db: AsyncSession, email: str) -> dict:
    """申请登录验证码：只对已注册且激活的邮箱真实发信，对外统一文案防账号枚举。"""
    # 发件服务未配置时明确报错，避免对管理员假装发送成功
    if not email_sender.is_email_configured():
        # 返回 503 提示补充环境变量
        raise AppError("EMAIL_NOT_CONFIGURED", "邮件服务尚未配置，请联系管理员", 503)
    # 发信前校验邮箱格式与域名 MX/A 记录，域名不可收信直接提示，避免退信回管理员邮箱
    normalized = await email_sender.ensure_email_domain_deliverable(email, field_label="邮箱")
    # 统一对外提示，不暴露邮箱是否注册
    generic_message = "如果该邮箱已注册，验证码已发送，请查收邮箱（没收到请查看垃圾箱）"
    # 按邮箱查用户
    user = await auth_repo.get_user_by_email(db, normalized)
    # 邮箱未注册或账号停用时直接返回统一提示，不发送邮件
    if user is None or user.status != "active":
        # 返回统一文案
        return {"message": generic_message}
    # 当前时间
    now = datetime.now(timezone.utc)
    # 查最近一条登录验证码记录用于冷却判断
    latest = await auth_repo.get_latest_login_code(db, user.id)
    # 冷却期内重复申请不重复发信，避免被刷邮件
    if latest is not None and (now - _ensure_aware(latest.created_at)).total_seconds() < settings.login_code_resend_cooldown_seconds:
        # 仍返回统一提示
        return {"message": generic_message}
    # 生成 6 位登录验证码
    code = _generate_one_time_code()
    # 计算过期时间
    expires_at = now + timedelta(minutes=settings.login_code_expire_minutes)
    # 落库哈希与过期时间
    await auth_repo.create_login_code(
        db,
        user_id=user.id,
        email=normalized,
        code_hash=_hash_one_time_code(code),
        expires_at=expires_at,
    )
    # 写审计（脱敏邮箱，不记验证码）
    await audit_service.record(
        db,
        action="auth.login_code_requested",
        tenant_id=user.tenant_id,
        user_id=user.id,
        detail={"email": _mask_account(normalized)},
    )
    # 邮件有效期（分钟）
    expire_minutes = settings.login_code_expire_minutes
    # 阶段 77：构建纯文本 + 品牌化 HTML 双版本正文，六位验证码独立展示不换行
    body, html_body = email_sender.build_verification_code_email_content(
        name=user.name or "",
        code=code,
        title="登录验证码",
        action_text="您正在登录云栖 Agent",
        expire_minutes=expire_minutes,
        safety_note="如果这不是您本人的操作，请勿向他人透露验证码，账号也不会因此被改动。",
    )
    # 主题带上验证码，邮件列表里无需打开即可看到；通过 QQ 邮箱 SMTP 发送登录验证码邮件
    await email_sender.send_email(
        normalized,
        f"【云栖 Agent】登录验证码：{code}",
        body,
        html_body=html_body,
    )
    # 返回统一成功提示
    return {"message": generic_message}


async def _consume_login_code(db: AsyncSession, email: str, code: str):
    """校验并消费邮箱登录验证码，返回通过验证的用户（平台与旧 SaaS 共用）。"""
    # 验证码错误统一提示，不暴露具体原因
    invalid_error = AppError("LOGIN_CODE_INVALID", "验证码错误或已过期，请重新获取", 401)
    # 按邮箱查用户
    user = await auth_repo.get_user_by_email(db, email)
    # 用户不存在直接按验证码无效处理
    if user is None:
        # 抛出统一错误
        raise invalid_error
    # 取最近一条登录验证码记录
    record = await auth_repo.get_latest_login_code(db, user.id)
    # 当前时间
    now = datetime.now(timezone.utc)
    # 无记录 / 已使用 / 已过期都按无效处理
    if record is None or record.used_at is not None or _ensure_aware(record.expires_at) < now:
        # 抛出统一错误
        raise invalid_error
    # 错误次数超过上限后必须重新获取验证码
    if record.attempts >= settings.login_code_max_attempts:
        # 返回需要重新获取的提示
        raise AppError("LOGIN_CODE_LOCKED", "验证码错误次数过多，请重新获取验证码", 429)
    # 常量时间比较验证码哈希，防止时序攻击
    if not secrets.compare_digest(record.code_hash, _hash_one_time_code(code)):
        # 失败次数加一
        record.attempts += 1
        # 写失败审计
        await audit_service.record(
            db,
            action="auth.login_code_failed",
            tenant_id=user.tenant_id,
            user_id=user.id,
            detail={"email": _mask_account(email), "attempts": record.attempts},
        )
        # 这里抛错会被请求级依赖回滚，先显式提交失败次数与审计，保证错误次数真正累计
        await db.commit()
        # 抛出统一错误
        raise invalid_error
    # 标记验证码已使用（一次性）
    record.used_at = now
    # 账号可用性校验（停用 / 冻结）
    _check_user_usable(user)
    # 阶段 21G：主租户停用则拒绝登录
    await _check_tenant_active(db, user.tenant_id)
    return user


async def login_with_code(db: AsyncSession, payload) -> TokenResponse:
    """凭邮箱验证码登录：校验通过后签发令牌；已启用 MFA 的账号先返回挑战。"""
    # 统一校验并消费验证码
    user = await _consume_login_code(db, payload.email, payload.code)
    # 阶段 20E：已启用 MFA 的账号先签发挑战令牌，等 TOTP 完成登录
    if user.mfa_enabled:
        # 生成挑战令牌
        mfa_token, expires_in = mfa_service.create_mfa_challenge_token(user.id)
        # 返回挑战响应
        return {"requires_mfa": True, "mfa_token": mfa_token, "expires_in": expires_in}
    # 签发令牌
    result = await _issue_tokens(db, user, payload.device_id)
    # 登录成功写审计
    await audit_service.record(
        db,
        action="auth.login",
        tenant_id=user.tenant_id,
        user_id=user.id,
        detail={"account": _mask_account(user.email or ""), "login_method": "email_code"},
    )
    # 带了设备标识就注册/刷新设备，用于设备管理
    if payload.device_id:
        await devices_service.register(
            db,
            tenant_id=user.tenant_id,
            user_id=user.id,
            device_id=payload.device_id,
            name=payload.device_name,
        )
    return result


async def authenticate_for_saas_with_code(db: AsyncSession, email: str, code: str) -> dict:
    """旧 SaaS Web 邮箱验证码统一登录：校验验证码后返回旧 SaaS 影子身份快照。"""
    # 复用平台验证码校验与一次性消费逻辑
    user = await _consume_login_code(db, email, code)
    # 旧 SaaS 登录页暂不承载二次验证，明确提示去平台完成
    if user.mfa_enabled:
        raise AppError("MFA_REQUIRED", "该账号已开启二次验证，请先在云栖平台完成验证", 403)
    # 复用身份桥接快照，保证租户映射与角色映射只有一份规则
    identity = await saas_bridge_service.build_identity_payload(
        db, tenant_id=user.tenant_id, user_id=user.id
    )
    # 账号或租户停用时禁止进入旧 SaaS
    if not identity.get("enabled"):
        raise AppError("ACCOUNT_OR_TENANT_DISABLED", "账号或所在租户已停用", 403)
    # 记录平台侧统一登录审计，标明来源为旧 SaaS Web 与验证码方式
    await audit_service.record(
        db,
        action="auth.login",
        tenant_id=user.tenant_id,
        user_id=user.id,
        detail={"account": _mask_account(email), "channel": "legacy_saas", "login_method": "email_code"},
    )
    return identity


async def change_password(
    db: AsyncSession, *, user_id: str, old_password: str, new_password: str, keep_refresh_token: str | None = None
) -> dict:
    """阶段 28：登录后修改密码——校验当前密码，更新哈希并吊销其他设备刷新令牌。"""
    # 按令牌主体查用户
    user = await auth_repo.get_user_by_id(db, user_id)
    # 用户不存在按令牌无效处理
    if user is None:
        # 抛出 401
        raise AppError("TOKEN_INVALID", "Token 无效", 401)
    # 校验当前密码
    if not verify_password(old_password, user.password_hash):
        # 写失败审计（不记密码）
        await audit_service.record(
            db,
            action="auth.password_change_failed",
            tenant_id=user.tenant_id,
            user_id=user.id,
        )
        # 返回可读错误
        raise AppError("INVALID_OLD_PASSWORD", "当前密码错误", 400)
    # 新旧密码相同直接拒绝，避免无效修改
    if old_password == new_password:
        # 返回可读错误
        raise AppError("PASSWORD_UNCHANGED", "新密码不能与当前密码相同", 400)
    # 更新为新密码哈希
    user.password_hash = hash_password(new_password)
    # 修改成功后不再强制改密
    user.must_change_password = False
    # 计算当前设备刷新令牌哈希用于保留
    keep_hash = _hash_refresh_token(keep_refresh_token) if keep_refresh_token else None
    # 吊销除当前设备外的其他刷新令牌（其他设备需重新登录）
    await auth_repo.revoke_other_refresh_tokens(db, user.id, keep_hash)
    # 写修改成功审计
    await audit_service.record(
        db,
        action="auth.password_changed",
        tenant_id=user.tenant_id,
        user_id=user.id,
    )
    # 返回成功提示
    return {"message": "密码已修改，其他设备已退出登录"}
