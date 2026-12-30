"""阶段 20E：OIDC SSO 服务（对接飞书等企业 IdP 的授权码流程）。

- 端点三件套（授权/令牌/用户信息）由企业管理员从飞书集成平台「协议端点」粘贴进配置，
  避免依赖动态 discovery，支持离线测试与内网部署；
- state 一次性内存缓存防 CSRF 与重放（单实例部署；多实例需换 Redis，见文档边界）；
- 登录映射：userinfo 邮箱匹配已有账号 → 直接登录；不存在时按域名白名单 + 自动建号开关处理。
"""

import secrets
import time
from typing import Any
from urllib.parse import urlencode

import httpx
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.errors import AppError
from app.modules.audit import service as audit_service
from app.modules.auth import repository as auth_repo
from app.modules.auth.service import _issue_tokens, _mask_account

# state -> 过期时间戳（秒）的内存缓存；仅用于单实例部署
_state_cache: dict[str, float] = {}


def _sso_enabled() -> None:
    """SSO 未启用时统一拒绝，避免配置缺失时的半开状态。"""
    # 开关关闭或客户端 ID 缺失
    if not settings.sso_oidc_enabled or not settings.sso_oidc_client_id:
        # 明确提示未启用
        raise AppError("SSO_DISABLED", "企业 SSO 登录未启用", 403)


def generate_sso_state() -> str:
    """生成一次性 state 并缓存有效期，返回给客户端放进跳转 URL。"""
    # 随机 state
    state = secrets.token_urlsafe(32)
    # 记录过期时间
    _state_cache[state] = time.time() + settings.sso_state_ttl_seconds
    # 清理过期条目，防止缓存无限膨胀
    now = time.time()
    # 遍历删除过期 key
    for key in [k for k, expires in _state_cache.items() if expires < now]:
        # 删除过期 state
        _state_cache.pop(key, None)
    # 返回 state
    return state


def consume_sso_state(state: str) -> bool:
    """消费 state：存在且未过期时一次性删除并返回 True。"""
    # 读取过期时间
    expires = _state_cache.get(state)
    # 不存在或已过期
    if expires is None or expires < time.time():
        # 消费失败
        return False
    # 一次性删除
    _state_cache.pop(state, None)
    # 消费成功
    return True


def build_authorize_url(state: str) -> str:
    """构造 IdP 授权跳转 URL（authorization code + openid scope）。"""
    # SSO 开关校验
    _sso_enabled()
    # 授权参数
    params = {
        "response_type": "code",
        "client_id": settings.sso_oidc_client_id,
        "redirect_uri": settings.sso_oidc_redirect_uri,
        "scope": "openid email profile",
        "state": state,
    }
    # 拼接完整 URL
    return f"{settings.sso_oidc_authorize_endpoint}?{urlencode(params)}"


async def _exchange_code(code: str) -> dict[str, Any]:
    """用授权码换令牌，返回 IdP 令牌响应 JSON。"""
    # 令牌请求参数
    payload = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": settings.sso_oidc_redirect_uri,
        "client_id": settings.sso_oidc_client_id,
        "client_secret": settings.sso_oidc_client_secret,
    }
    # 请求令牌端点（超时集中配置到 httpx）
    async with httpx.AsyncClient(timeout=10) as client:
        # POST 令牌端点
        response = await client.post(settings.sso_oidc_token_endpoint, data=payload)
        # 非 2xx 直接拒绝
        if response.status_code >= 400:
            # 抛可读错误
            raise AppError("SSO_TOKEN_FAILED", "企业身份认证失败，请重试", 401)
        # 解析 JSON
        return response.json()


async def _fetch_userinfo(access_token: str) -> dict[str, Any]:
    """用访问令牌拉取用户信息，返回 userinfo JSON。"""
    # 请求用户信息端点
    async with httpx.AsyncClient(timeout=10) as client:
        # GET 并携带 Bearer
        response = await client.get(
            settings.sso_oidc_userinfo_endpoint,
            headers={"Authorization": f"Bearer {access_token}"},
        )
        # 非 2xx 拒绝
        if response.status_code >= 400:
            # 抛可读错误
            raise AppError("SSO_USERINFO_FAILED", "获取企业身份信息失败，请重试", 401)
        # 解析 JSON
        return response.json()


def _check_email_domain(email: str) -> None:
    """校验邮箱域名在允许列表内；列表为空表示不限制。"""
    # 无域名限制直接放行
    if not settings.sso_oidc_allowed_email_domains:
        # 放行
        return
    # 提取域名并转小写
    domain = email.partition("@")[2].lower()
    # 不在允许列表拒绝
    if domain not in {item.lower() for item in settings.sso_oidc_allowed_email_domains}:
        # 明确提示域名受限
        raise AppError("SSO_DOMAIN_DENIED", "当前企业邮箱域名不在允许登录范围", 403)


async def handle_sso_callback(
    db: AsyncSession,
    code: str,
    state: str,
    device_id: str | None,
    device_name: str | None,
):
    """处理 SSO 回调：校验 state → 换令牌 → 取用户信息 → 映射/建号 → 签发访问令牌。"""
    # SSO 开关校验
    _sso_enabled()
    # state 防重放校验
    if not consume_sso_state(state):
        # state 非法
        raise AppError("SSO_STATE_INVALID", "登录状态已过期，请重新发起登录", 401)
    # 换令牌
    token_response = await _exchange_code(code)
    # 拿访问令牌
    access_token = str(token_response.get("access_token", "") or token_response.get("id_token", ""))
    # 无令牌拒绝
    if not access_token:
        # 抛可读错误
        raise AppError("SSO_TOKEN_FAILED", "企业身份认证失败，请重试", 401)
    # 拉用户信息
    userinfo = await _fetch_userinfo(access_token)
    # 邮箱是映射主键
    email = str(userinfo.get("email", "") or "").strip().lower()
    # 姓名兜底
    name = str(userinfo.get("name", "") or userinfo.get("nickname", "") or "").strip()
    # 无邮箱无法映射
    if not email or "@" not in email:
        # 抛可读错误
        raise AppError("SSO_EMAIL_MISSING", "企业身份信息缺少邮箱，无法登录", 401)
    # 域名白名单校验
    _check_email_domain(email)
    # 按邮箱找已有账号
    user = await auth_repo.get_user_by_email(db, email)
    # 账号不存在：按自动建号开关处理
    if user is None:
        # 不允许自动建号
        if not settings.sso_oidc_auto_provision:
            # 拒绝并提示先联系管理员
            raise AppError("SSO_ACCOUNT_UNKNOWN", "该企业身份尚未开通账号，请联系管理员", 403)
        # 自动建号（默认用户角色，无密码，SSO 登录）
        user = await _provision_sso_user(db, email, name or email.partition("@")[0])
    # 校验账号可用
    if user.status != "active":
        # 停用账号拒绝
        raise AppError("ACCOUNT_DISABLED", "账号已停用", 403)
    # 已启用 MFA 的账号 SSO 登录同样要求二次验证（企业安全一致性）
    if user.mfa_enabled:
        # SSO 身份已可信但 MFA 是租户强制策略，签发挑战令牌
        from app.modules.auth.mfa_service import create_mfa_challenge_token

        # 生成挑战
        mfa_token, expires_in = create_mfa_challenge_token(user.id)
        # 返回挑战响应（由路由层包装）
        return {"requires_mfa": True, "mfa_token": mfa_token, "expires_in": expires_in}
    # 签发访问令牌
    result = await _issue_tokens(db, user, device_id)
    # 登录审计
    await audit_service.record(
        db,
        action="auth.sso_login",
        tenant_id=user.tenant_id,
        user_id=user.id,
        detail={"account": _mask_account(email), "via": "oidc"},
    )
    # 设备注册
    if device_id:
        # 导入设备服务注册设备
        from app.modules.devices import service as devices_service

        # 注册设备
        await devices_service.register(
            db,
            tenant_id=user.tenant_id,
            user_id=user.id,
            device_id=device_id,
            name=device_name,
        )
    # 返回令牌响应
    return result


async def _provision_sso_user(db: AsyncSession, email: str, name: str):
    """SSO 自动建号：固定挂到 SCIM/SSO 配置的租户，默认用户角色，密码不可用（仅 SSO 登录）。"""
    # 导入建号所需模型
    from app.core.permissions import ROLE_USER
    from app.core.security import hash_password
    from app.modules.auth.models import Role, UserRole
    from app.modules.users.models import User

    # 目标租户
    tenant_id = settings.scim_tenant_id or ""
    # 未配置目标租户无法建号
    if not tenant_id:
        # 明确报错
        raise AppError("SSO_PROVISION_DISABLED", "未配置 SSO 建号目标租户，请联系管理员", 403)
    # 建号：随机不可用密码 + 邮箱 + 名字
    user = User(
        tenant_id=tenant_id,
        email=email,
        phone=None,
        password_hash=hash_password(secrets.token_urlsafe(24)),
        name=name,
        status="active",
    )
    # 加入会话
    db.add(user)
    # 刷出 ID
    await db.flush()
    # 找到该租户的用户角色
    user_role = await auth_repo.get_role_by_name(db, tenant_id=tenant_id, name=ROLE_USER)
    # 有用户角色才绑定，避免无角色空账号
    if user_role is not None:
        # 绑定用户角色
        db.add(UserRole(user_id=user.id, role_id=user_role.id))
    # 审计自动建号
    await audit_service.record(
        db,
        action="auth.sso_provision",
        tenant_id=tenant_id,
        user_id=user.id,
        detail={"account": _mask_account(email)},
    )
    # 返回新账号
    return user
