"""阶段 21G：admin Pydantic 请求与响应模型（平台层客户管理与平台内部建号）。"""

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.core.config import settings
from app.core.email import validate_email_format


class CustomerTenantCreateRequest(BaseModel):
    """平台管理员开客户租户：租户信息 + 首个客户管理员账号。"""

    # 客户公司名
    tenant_name: str = Field(min_length=1, max_length=200)
    # 商务联系人姓名（可空）
    contact_name: str | None = Field(default=None, max_length=100)
    # 商务联系人电话（可空）
    contact_phone: str | None = Field(default=None, max_length=20)
    # 客户管理员登录账号（手机号或邮箱）
    admin_account: str = Field(min_length=3, max_length=320)
    # 客户管理员显示名（默认取租户名）
    admin_name: str | None = Field(default=None, max_length=100)
    # 初始密码（可选，不填自动生成并一次性返回；长度下限取全站统一配置 password_min_length）
    admin_password: str | None = Field(default=None, min_length=settings.password_min_length, max_length=64)
    # 租户初始状态：active 正式 / trial 试用
    status: str = Field(default="active", pattern="^(active|trial)$")

    @field_validator("admin_account")
    @classmethod
    def validate_admin_account_email(cls, value: str) -> str:
        """客户管理员账号：带 @ 时按全站统一邮箱规则校验格式并统一小写。"""
        # 去掉首尾空格
        account = value.strip()
        # 历史手机号账号保持兼容，不做邮箱格式校验
        if "@" not in account:
            return account
        # 邮箱账号必须通过统一格式校验（长度、字符集、域名标签与顶级域名）
        return validate_email_format(account)


class TenantView(BaseModel):
    """客户租户视图：客户管理列表展示用。"""

    # 允许从 SQLAlchemy 模型直接校验
    model_config = ConfigDict(from_attributes=True)

    # 租户 ID
    id: str
    # 公司名
    name: str
    # 内部 slug
    slug: str
    # 状态：active / trial / suspended
    status: str
    # 套餐
    plan: str
    # 是否平台方租户
    is_platform: bool
    # 商务联系人
    contact_name: str | None
    contact_phone: str | None
    # 开通时间
    created_at: datetime
    # 阶段 80：软删除时间（为空表示未删除）
    deleted_at: datetime | None = None


class TenantDeleteRequest(BaseModel):
    """平台管理员删除（软删除）客户租户：需输入客户名称做二次确认。"""

    # 二次确认输入的客户名称，必须与租户名称完全一致
    confirm_name: str = Field(min_length=1, max_length=200)


class CreateCustomerTenantResponse(BaseModel):
    """开客户成功：返回租户视图 + 客户管理员账号与一次性初始密码。"""

    # 租户信息
    tenant: TenantView
    # 客户管理员账号
    admin_account: str
    # 客户管理员显示名
    admin_name: str
    # 初始密码（只返回这一次，不落库明文）
    admin_password: str
    # 阶段 28：开通通知邮件是否发送成功
    email_sent: bool = False
    # 阶段 28：邮件发送失败原因（空表示成功或未尝试）
    email_error: str = ""


class TenantStatusUpdateRequest(BaseModel):
    """修改客户租户状态（停用/恢复/转正式）。"""

    # 目标状态：active / suspended / trial
    status: str = Field(pattern="^(active|suspended|trial)$")


class PlatformAccountCreateRequest(BaseModel):
    """平台管理员建平台内部账号（管理员 / 开发者 / 用户）。"""

    # 登录账号（手机号或邮箱）
    account: str = Field(min_length=3, max_length=320)
    # 显示名（默认取账号）
    name: str | None = Field(default=None, max_length=100)
    # 角色：管理员 / 开发者 / 用户（平台租户内固定系统角色，用户=平台普通成员）
    role: str = Field(pattern="^(管理员|开发者|用户)$")
    # 初始密码（可选，不填自动生成并一次性返回；长度下限取全站统一配置 password_min_length）
    password: str | None = Field(default=None, min_length=settings.password_min_length, max_length=64)

    @field_validator("account")
    @classmethod
    def validate_account_email(cls, value: str) -> str:
        """平台账号：带 @ 时按全站统一邮箱规则校验格式并统一小写。"""
        # 去掉首尾空格
        account = value.strip()
        # 历史手机号账号保持兼容，不做邮箱格式校验
        if "@" not in account:
            return account
        # 邮箱账号必须通过统一格式校验（长度、字符集、域名标签与顶级域名）
        return validate_email_format(account)


class PlatformAccountView(BaseModel):
    """平台内部账号视图：列表展示用。"""

    # 用户 ID
    user_id: str
    # 登录账号（手机号或邮箱）
    account: str
    # 显示名
    name: str
    # 平台租户内角色：管理员 / 开发者 / 用户
    role: str
    # 账号状态
    status: str
    # 创建时间
    created_at: datetime
    # 阶段 80：软删除时间（为空表示未删除）
    deleted_at: datetime | None = None


class PlatformAccountStatusUpdateRequest(BaseModel):
    """修改平台内部账号状态（停用/恢复）。"""

    # 目标状态：active 恢复 / suspended 停用
    status: str = Field(pattern="^(active|suspended)$")


class CreatePlatformAccountResponse(BaseModel):
    """建平台账号成功：返回账号视图 + 一次性初始密码。"""

    # 账号信息
    account: PlatformAccountView
    # 初始密码（只返回这一次，不落库明文）
    password: str
    # 阶段 28：开通通知邮件是否发送成功
    email_sent: bool = False
    # 阶段 28：邮件发送失败原因（空表示成功或未尝试）
    email_error: str = ""
