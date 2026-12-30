"""auth 请求与响应模型。"""

from pydantic import BaseModel, Field, field_validator

from app.core.config import settings
from app.core.email import validate_email_format
from app.modules.tenants.schemas import MembershipView


class LoginRequest(BaseModel):
    # 登录标识：手机号或邮箱，登录时二选一，不再限定企业邮箱
    account: str = Field(min_length=3, max_length=320)
    password: str = Field(min_length=1, max_length=200)
    device_id: str | None = None
    device_name: str | None = None


class RegisterRequest(BaseModel):
    """注册请求：建租户 + 创建管理员账号（同时预建用户角色）。"""

    # 企业/租户名称
    tenant_name: str = Field(min_length=1, max_length=200)
    # 管理员登录账号：手机号或邮箱
    account: str = Field(min_length=3, max_length=320)
    # 管理员登录密码（长度规则取全站统一配置 password_min_length）
    password: str = Field(min_length=settings.password_min_length, max_length=200)
    # 管理员显示名，可选
    name: str | None = Field(default=None, max_length=100)


class RefreshRequest(BaseModel):
    refresh_token: str


class LogoutRequest(BaseModel):
    refresh_token: str


class TokenResponse(BaseModel):
    access_token: str
    refresh_token: str
    token_type: str = "bearer"
    expires_in: int
    tenant_id: str
    # 租户名称，供桌面端侧栏/聊天页展示，避免前端写死「演示租户」
    tenant_name: str
    user_id: str
    name: str
    # 当前角色名：管理员 / 用户，供桌面端决定是否展示管理员入口
    role: str = ""
    # 当前权限点列表，桌面端只做展示门控，接口仍由后端强校验
    permissions: list[str] = []
    # 阶段 21B：账号可访问的租户列表（含待接受邀请），桌面端切换器单一数据来源
    memberships: list[MembershipView] = []


class LogoutResponse(BaseModel):
    ok: bool = True


# ---- 阶段 28：邮箱找回密码 ----

class ForgotPasswordRequest(BaseModel):
    """申请找回密码验证码：只接受邮箱。"""

    # 注册邮箱（任意邮箱均可）
    email: str = Field(min_length=3, max_length=320)

    @field_validator("email")
    @classmethod
    def validate_email(cls, value: str) -> str:
        """用全站统一邮箱规则校验格式，并统一转小写，避免大小写导致查不到账号。"""
        # 复用统一邮箱格式校验（含长度、本地部分、域名标签与顶级域名规则）
        return validate_email_format(value)


class ForgotPasswordResponse(BaseModel):
    """申请验证码响应：不区分邮箱是否注册，统一提示防枚举。"""

    # 统一提示文案
    message: str


class ChangePasswordRequest(BaseModel):
    """阶段 28：登录后修改密码。"""

    # 当前密码
    old_password: str = Field(min_length=1, max_length=200)
    # 新密码（长度下限取全站统一配置 password_min_length）
    new_password: str = Field(min_length=settings.password_min_length, max_length=200)
    # 当前设备刷新令牌：修改成功后保留当前设备登录，吊销其他设备
    refresh_token: str | None = None


class ChangePasswordResponse(BaseModel):
    """修改密码响应。"""

    # 提示文案
    message: str


class ResetPasswordRequest(BaseModel):
    """凭邮箱验证码重置密码。"""

    # 注册邮箱
    email: str = Field(min_length=3, max_length=320)
    # 6 位邮箱验证码
    code: str = Field(min_length=4, max_length=8)
    # 新密码（长度下限取全站统一配置 password_min_length）
    new_password: str = Field(min_length=settings.password_min_length, max_length=200)

    @field_validator("email")
    @classmethod
    def normalize_email(cls, value: str) -> str:
        """用全站统一邮箱规则校验格式并统一小写，与申请验证码时保持一致。"""
        # 复用统一邮箱格式校验并返回规范化邮箱
        return validate_email_format(value)

    @field_validator("code")
    @classmethod
    def normalize_code(cls, value: str) -> str:
        """验证码去空格，避免用户复制时带空格。"""
        # 去掉首尾空格
        return value.strip()


# ---- 阶段 28：邮箱验证码登录 ----


class LoginCodeRequest(BaseModel):
    """申请登录验证码：只接受邮箱。"""

    # 注册邮箱
    email: str = Field(min_length=3, max_length=320)

    @field_validator("email")
    @classmethod
    def normalize_email(cls, value: str) -> str:
        """用全站统一邮箱规则校验格式并统一小写，避免大小写导致查不到账号。"""
        # 复用统一邮箱格式校验并返回规范化邮箱
        return validate_email_format(value)


class LoginCodeLoginRequest(BaseModel):
    """凭邮箱验证码登录：邮箱 + 6 位验证码。"""

    # 注册邮箱
    email: str = Field(min_length=3, max_length=320)
    # 6 位邮箱验证码
    code: str = Field(min_length=4, max_length=8)
    # 设备标识与普通密码登录一致，登录成功后注册设备
    device_id: str | None = None
    device_name: str | None = None

    @field_validator("email")
    @classmethod
    def normalize_email(cls, value: str) -> str:
        """用全站统一邮箱规则校验格式并统一小写，与申请验证码时保持一致。"""
        # 复用统一邮箱格式校验并返回规范化邮箱
        return validate_email_format(value)

    @field_validator("code")
    @classmethod
    def normalize_code(cls, value: str) -> str:
        """验证码去空格，避免用户复制时带空格。"""
        # 去掉首尾空格
        return value.strip()


# ---- 阶段 20E：MFA 两步登录 ----

class LoginResponse(TokenResponse):
    """未启用 MFA 的登录结果：在令牌字段基础上声明无需二次验证。"""

    # 固定 false，与 MfaChallengeResponse 一起构成登录响应的判别联合
    requires_mfa: bool = False


class MfaChallengeResponse(BaseModel):
    """密码校验通过但已启用 MFA：返回一次性挑战令牌，客户端凭令牌 + TOTP 完成登录。"""

    # 固定标记，客户端据此切换到验证码输入
    requires_mfa: bool = True
    # 短期挑战令牌（只用于 /auth/mfa/verify，不是访问令牌）
    mfa_token: str
    # 挑战有效期（秒），客户端用于提示
    expires_in: int


class MfaVerifyRequest(BaseModel):
    # 登录第一步返回的挑战令牌
    mfa_token: str
    # 用户输入的一次性验证码（6 位）
    code: str = Field(min_length=6, max_length=8)
    # 设备信息与普通登录一致，验证通过后注册设备
    device_id: str | None = None
    device_name: str | None = None


class MfaSetupConfirmRequest(BaseModel):
    # 绑定或解绑时的当前 TOTP 验证码
    code: str = Field(min_length=6, max_length=8)


class MfaSetupBeginResponse(BaseModel):
    # otpauth:// 协议 URI，前端转成二维码给用户扫描
    otpauth_uri: str
    # 手工输入的备用密钥
    secret: str


class MfaDisableResponse(BaseModel):
    ok: bool = True


# ---- 阶段 20E：OIDC SSO ----

class SsoAuthorizeResponse(BaseModel):
    # 跳转到 IdP 的完整授权 URL
    authorize_url: str


class SsoCallbackRequest(BaseModel):
    # IdP 回调携带的授权码
    code: str
    # 我方生成的 state，防 CSRF
    state: str
    # 设备信息（登录成功后注册设备）
    device_id: str | None = None
    device_name: str | None = None
