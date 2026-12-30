"""阶段 28：全站统一密码最小长度回归测试（注册 / 改密 / 找回 / 管理员初始密码共用同一配置）。"""

import pytest
from pydantic import ValidationError

from app.core.config import settings
from app.modules.admin.schemas import CustomerTenantCreateRequest, PlatformAccountCreateRequest
from app.modules.auth.schemas import ChangePasswordRequest, RegisterRequest, ResetPasswordRequest


def test_password_min_length_default_is_eight() -> None:
    """全站密码最小长度统一为 8 位，避免各入口规则不一致。"""
    # 读取共享配置里的密码最小长度
    assert settings.password_min_length == 8


def test_all_password_schemas_reject_too_short_and_accept_min_length() -> None:
    """所有设置密码的请求模型都拒绝 7 位密码，8 位密码可通过。"""
    # 7 位密码（比下限少 1 位）与刚好 8 位的密码
    too_short = "1234567"
    just_enough = "12345678"

    # 注册请求：7 位被拒、8 位通过
    with pytest.raises(ValidationError):
        # 构造注册请求（密码过短）
        RegisterRequest(tenant_name="甲公司", account="a@test.com", password=too_short)
    # 8 位可构造成功
    assert RegisterRequest(tenant_name="甲公司", account="a@test.com", password=just_enough).password == just_enough

    # 修改密码请求：7 位被拒、8 位通过
    with pytest.raises(ValidationError):
        # 构造改密请求（新密码过短）
        ChangePasswordRequest(old_password="oldpass123", new_password=too_short)
    # 8 位可构造成功
    assert ChangePasswordRequest(old_password="oldpass123", new_password=just_enough).new_password == just_enough

    # 找回密码请求：7 位被拒、8 位通过
    with pytest.raises(ValidationError):
        # 构造重置密码请求（新密码过短）
        ResetPasswordRequest(email="a@test.com", code="123456", new_password=too_short)
    # 8 位可构造成功
    assert ResetPasswordRequest(email="a@test.com", code="123456", new_password=just_enough).new_password == just_enough

    # 开客户请求（客户管理员初始密码）：7 位被拒、8 位通过
    with pytest.raises(ValidationError):
        # 构造开客户请求（初始密码过短）
        CustomerTenantCreateRequest(tenant_name="乙银行", admin_account="b@test.com", admin_password=too_short)
    # 8 位可构造成功
    assert (
        CustomerTenantCreateRequest(tenant_name="乙银行", admin_account="b@test.com", admin_password=just_enough)
        .admin_password
        == just_enough
    )

    # 建平台账号请求（初始密码）：7 位被拒、8 位通过
    with pytest.raises(ValidationError):
        # 构造建平台账号请求（初始密码过短）
        PlatformAccountCreateRequest(account="c@test.com", role="用户", password=too_short)
    # 8 位可构造成功
    assert PlatformAccountCreateRequest(account="c@test.com", role="用户", password=just_enough).password == just_enough