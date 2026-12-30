"""阶段 28：登录后修改密码单元测试。"""

import pytest
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.modules.auth import service
from app.modules.auth.schemas import ChangePasswordRequest, LoginRequest, RegisterRequest


async def _register(db: AsyncSession, email: str = "change@test.com", password: str = "oldpass123"):
    """注册测试账号并返回登录令牌响应。"""
    # 走内部注册服务建租户与账号
    return await service.register(
        db,
        RegisterRequest(tenant_name="改密测试公司", account=email, password=password, name="测试员"),
    )


async def test_change_password_success_keeps_current_session(db_session: AsyncSession) -> None:
    """修改成功：保留当前设备刷新令牌、吊销其他设备，旧密码失效新密码可登录。"""
    # 注册并拿到当前设备令牌
    first = await _register(db_session)
    # 模拟另一台设备登录拿第二份令牌
    second = await service.login(db_session, LoginRequest(account="change@test.com", password="oldpass123"))
    # 取当前用户 ID
    user_id = first.user_id
    # 用当前设备令牌修改密码
    result = await service.change_password(
        db_session,
        user_id=user_id,
        old_password="oldpass123",
        new_password="newpass456",
        keep_refresh_token=first.refresh_token,
    )
    # 返回成功提示
    assert "密码已修改" in result["message"]
    # 当前设备令牌仍可刷新（返回新的令牌对）
    refreshed = await service.refresh(db_session, first.refresh_token)
    # 断言刷新成功拿到新访问令牌
    assert refreshed.access_token
    # 另一台设备的刷新令牌已吊销，刷新应失败
    with pytest.raises(AppError) as exc_info:
        # 尝试刷新第二台设备
        await service.refresh(db_session, second.refresh_token)
    # 断言令牌无效
    assert exc_info.value.code == "INVALID_REFRESH_TOKEN"
    # 旧密码不能再登录
    with pytest.raises(AppError) as old_exc:
        # 旧密码登录
        await service.login(db_session, LoginRequest(account="change@test.com", password="oldpass123"))
    # 断言账号或密码错误
    assert old_exc.value.code == "INVALID_CREDENTIALS"
    # 新密码可以正常登录
    logged_in = await service.login(db_session, LoginRequest(account="change@test.com", password="newpass456"))
    # 断言拿到令牌
    assert logged_in.access_token


async def test_change_password_wrong_old_password(db_session: AsyncSession) -> None:
    """当前密码错误时拒绝修改并返回可读错误。"""
    # 注册测试账号
    registered = await _register(db_session, email="wrongold@test.com")
    # 用错误旧密码调用
    with pytest.raises(AppError) as exc_info:
        # 旧密码故意填错
        await service.change_password(
            db_session,
            user_id=registered.user_id,
            old_password="bad-old-pass",
            new_password="newpass456",
            keep_refresh_token=registered.refresh_token,
        )
    # 断言错误码
    assert exc_info.value.code == "INVALID_OLD_PASSWORD"
    # 断言提示文案
    assert "当前密码错误" in exc_info.value.message


async def test_change_password_rejects_same_password(db_session: AsyncSession) -> None:
    """新旧密码相同时拒绝修改。"""
    # 注册测试账号
    registered = await _register(db_session, email="same@test.com")
    # 新旧密码传相同值
    with pytest.raises(AppError) as exc_info:
        # 调用改密
        await service.change_password(
            db_session,
            user_id=registered.user_id,
            old_password="oldpass123",
            new_password="oldpass123",
            keep_refresh_token=registered.refresh_token,
        )
    # 断言错误码
    assert exc_info.value.code == "PASSWORD_UNCHANGED"


async def test_change_password_request_validates_length() -> None:
    """新密码少于全站统一最小长度 8 位时请求参数校验失败。"""
    # 新密码 7 位（差 1 位到下限）应触发校验异常
    with pytest.raises(ValidationError):
        # 构造请求模型
        ChangePasswordRequest(old_password="oldpass123", new_password="1234567")
    # 刚好 8 位应通过校验
    assert ChangePasswordRequest(old_password="oldpass123", new_password="12345678").new_password == "12345678"


async def test_change_password_token_subject_user_missing(db_session: AsyncSession) -> None:
    """令牌主体不存在时按令牌无效返回 401。"""
    # 用不存在的用户 ID 调用
    with pytest.raises(AppError) as exc_info:
        # 调服务
        await service.change_password(
            db_session,
            user_id="00000000-0000-0000-0000-000000000000",
            old_password="oldpass123",
            new_password="newpass456",
        )
    # 断言 401 与错误码
    assert exc_info.value.code == "TOKEN_INVALID"
    assert exc_info.value.status_code == 401
