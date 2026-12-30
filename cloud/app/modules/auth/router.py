from typing import Union

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_claims, get_db
from app.modules.auth import repository as auth_repo
from app.modules.auth import service
from app.modules.auth.schemas import (
    ChangePasswordRequest,
    ChangePasswordResponse,
    ForgotPasswordRequest,
    ForgotPasswordResponse,
    LoginCodeLoginRequest,
    LoginCodeRequest,
    LoginRequest,
    LoginResponse,
    LogoutRequest,
    LogoutResponse,
    MfaChallengeResponse,
    MfaDisableResponse,
    MfaSetupBeginResponse,
    MfaSetupConfirmRequest,
    MfaVerifyRequest,
    RefreshRequest,
    RegisterRequest,
    ResetPasswordRequest,
    SsoAuthorizeResponse,
    SsoCallbackRequest,
    TokenResponse,
)

router = APIRouter(prefix="/auth", tags=["auth"])


@router.get("/ping")
async def ping() -> dict:
    return {"module": "auth", "status": "ok"}


@router.post("/register", response_model=TokenResponse, status_code=201)
async def register(payload: RegisterRequest) -> TokenResponse:
    """阶段 21L：公开自助注册已关闭——账号只能由平台管理员或客户管理员创建。"""
    # 无论入参如何都直接拒绝（422 校验通过后进入这里），提示联系平台管理员开通
    raise HTTPException(status_code=403, detail="自助注册已关闭，请联系平台管理员开通账号")


@router.post("/login", response_model=Union[MfaChallengeResponse, LoginResponse])
async def login(payload: LoginRequest, db: AsyncSession = Depends(get_db)):
    """密码登录：未启用 MFA 直接返回令牌；已启用返回挑战，客户端继续走 /mfa/verify。"""
    return await service.login(db, payload)


@router.post("/code/request", response_model=ForgotPasswordResponse)
async def request_login_code(payload: LoginCodeRequest, db: AsyncSession = Depends(get_db)):
    """阶段 28：申请邮箱登录验证码——向注册邮箱发送 6 位验证码（统一提示防探测账号）。"""
    # 调服务生成登录验证码并发送邮件
    result = await service.request_login_code(db, payload.email)
    # 包装成响应模型
    return ForgotPasswordResponse(**result)


@router.post("/code/login", response_model=Union[MfaChallengeResponse, LoginResponse])
async def login_with_code(payload: LoginCodeLoginRequest, db: AsyncSession = Depends(get_db)):
    """阶段 28：验证码登录——邮箱 + 验证码换令牌；已启用 MFA 返回挑战，客户端继续走 /mfa/verify。"""
    return await service.login_with_code(db, payload)


@router.post("/change-password", response_model=ChangePasswordResponse)
async def change_password(
    payload: ChangePasswordRequest,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> ChangePasswordResponse:
    """阶段 28：登录后修改密码（需登录态），保留当前设备登录并吊销其他设备。"""
    # 调服务校验旧密码并更新密码
    result = await service.change_password(
        db,
        user_id=claims["sub"],
        old_password=payload.old_password,
        new_password=payload.new_password,
        keep_refresh_token=payload.refresh_token,
    )
    # 包装成响应模型
    return ChangePasswordResponse(**result)


@router.post("/password/forgot", response_model=ForgotPasswordResponse)
async def forgot_password(
    payload: ForgotPasswordRequest, db: AsyncSession = Depends(get_db)
) -> ForgotPasswordResponse:
    """阶段 28：忘记密码——向注册邮箱发送 6 位验证码（对外统一提示防止探测账号）。"""
    # 调服务生成验证码并发送邮件
    result = await service.request_password_reset(db, payload.email)
    # 包装成响应模型
    return ForgotPasswordResponse(**result)


@router.post("/password/reset", response_model=ForgotPasswordResponse)
async def reset_password(
    payload: ResetPasswordRequest, db: AsyncSession = Depends(get_db)
) -> ForgotPasswordResponse:
    """阶段 28：凭邮箱验证码设置新密码，成功后吊销全部旧会话。"""
    # 校验验证码并重置密码
    result = await service.reset_password_with_code(
        db, payload.email, payload.code, payload.new_password
    )
    # 包装成响应模型
    return ForgotPasswordResponse(**result)


@router.post("/mfa/verify", response_model=TokenResponse)
async def verify_mfa(payload: MfaVerifyRequest, db: AsyncSession = Depends(get_db)) -> TokenResponse:
    """MFA 第二步：挑战令牌 + TOTP 验证码换取正式访问令牌。"""
    return await service.verify_mfa_login(db, payload)


@router.post("/mfa/setup/begin", response_model=MfaSetupBeginResponse)
async def begin_mfa_setup(
    claims: dict = Depends(get_current_claims), db: AsyncSession = Depends(get_db)
):
    """开始绑定 MFA：需登录态，返回二维码 URI 与手工密钥。"""
    # 按令牌主体查用户
    user = await auth_repo.get_user_by_id(db, claims["sub"])
    # 用户不存在拒绝
    if user is None:
        # 抛 401
        from fastapi import HTTPException

        raise HTTPException(status_code=401, detail="Token 无效")
    # 调用绑定流程
    return await service.begin_mfa_setup(db, user)


@router.post("/mfa/setup/confirm")
async def confirm_mfa_setup(
    payload: MfaSetupConfirmRequest,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
):
    """确认绑定 MFA：校验一次 TOTP 后启用。"""
    # 按令牌主体查用户
    user = await auth_repo.get_user_by_id(db, claims["sub"])
    # 用户不存在拒绝
    if user is None:
        # 抛 401
        from fastapi import HTTPException

        raise HTTPException(status_code=401, detail="Token 无效")
    # 调用确认流程
    return await service.confirm_mfa_setup(db, user, payload.code)


@router.post("/mfa/disable", response_model=MfaDisableResponse)
async def disable_mfa(
    payload: MfaSetupConfirmRequest,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
):
    """解绑 MFA：校验当前 TOTP 后关闭。"""
    # 按令牌主体查用户
    user = await auth_repo.get_user_by_id(db, claims["sub"])
    # 用户不存在拒绝
    if user is None:
        # 抛 401
        from fastapi import HTTPException

        raise HTTPException(status_code=401, detail="Token 无效")
    # 调用解绑流程
    return await service.disable_mfa(db, user, payload.code)


@router.get("/sso/authorize", response_model=SsoAuthorizeResponse)
async def sso_authorize() -> SsoAuthorizeResponse:
    """SSO 第一步：生成 state 并返回 IdP 授权跳转 URL。"""
    # 调用 SSO 服务
    from app.modules.auth import sso_service

    # 生成 state 并拼 URL
    state = sso_service.generate_sso_state()
    # 返回跳转地址
    return SsoAuthorizeResponse(authorize_url=sso_service.build_authorize_url(state))


@router.post("/sso/callback", response_model=Union[MfaChallengeResponse, LoginResponse])
async def sso_callback(payload: SsoCallbackRequest, db: AsyncSession = Depends(get_db)):
    """SSO 第二步：IdP 回调授权码，换取身份并登录（MFA 账号返回挑战）。"""
    # 调用 SSO 回调处理
    from app.modules.auth import sso_service

    # 返回登录结果
    return await sso_service.handle_sso_callback(
        db,
        code=payload.code,
        state=payload.state,
        device_id=payload.device_id,
        device_name=payload.device_name,
    )


@router.post("/refresh", response_model=TokenResponse)
async def refresh(payload: RefreshRequest, db: AsyncSession = Depends(get_db)) -> TokenResponse:
    return await service.refresh(db, payload.refresh_token)


@router.post("/logout", response_model=LogoutResponse)
async def logout(payload: LogoutRequest, db: AsyncSession = Depends(get_db)) -> LogoutResponse:
    await service.logout(db, payload.refresh_token)
    return LogoutResponse()
