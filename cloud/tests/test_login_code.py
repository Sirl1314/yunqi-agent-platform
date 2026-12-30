"""阶段 28：邮箱验证码登录单元测试（不真实发信，替换邮件发送器捕获验证码）。"""

import re
from datetime import datetime, timedelta, timezone

import pytest
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.errors import AppError
from app.modules.auth import service
from app.modules.auth.models import LoginCode
from app.modules.auth.schemas import (
    LoginCodeLoginRequest,
    LoginCodeRequest,
    RegisterRequest,
)


async def _seed_user(db: AsyncSession, email: str = "boss@test.com", password: str = "oldpass123"):
    """注册一个带管理员角色的测试账号，返回登录响应（含刷新令牌）。"""
    # 走内部注册服务建租户与账号
    return await service.register(
        db,
        RegisterRequest(tenant_name="验证码登录测试公司", account=email, password=password, name="老板"),
    )


def _patch_mail(monkeypatch: pytest.MonkeyPatch) -> list[dict]:
    """替换邮件配置判断与发送实现，返回已发送邮件列表。"""
    # 记录发送出去的信件
    sent: list[dict] = []

    # 假装 SMTP 已配置
    monkeypatch.setattr("app.core.email.is_email_configured", lambda: True)

    # 替换异步发送函数，只记录不发信
    async def fake_send(to_email: str, subject: str, body: str, html_body: str | None = None) -> None:
        # 记录收件人、主题、纯文本正文与 HTML 正文
        sent.append({"to": to_email, "subject": subject, "body": body, "html_body": html_body})

    # 打补丁到 email 模块（service 通过模块属性调用，能命中）
    monkeypatch.setattr("app.core.email.send_email", fake_send)
    # 返回记录列表
    return sent


def _extract_code(body: str) -> str:
    """从邮件正文中提取 6 位验证码。"""
    # 匹配「验证码为：123456」
    match = re.search(r"验证码为：(\d{6})", body)
    # 断言一定能找到
    assert match is not None
    # 返回验证码
    return match.group(1)


async def test_login_code_not_configured_returns_503(db_session: AsyncSession) -> None:
    """未配置 QQ 邮箱 SMTP 时明确返回 503，不假装发送成功。"""
    # 暂存原始配置
    original_user, original_password = settings.smtp_user, settings.smtp_password
    # 临时置空
    settings.smtp_user = ""
    # 临时置空
    settings.smtp_password = ""
    try:
        # 调用申请登录验证码应报 EMAIL_NOT_CONFIGURED
        with pytest.raises(AppError) as exc_info:
            # 调服务
            await service.request_login_code(db_session, "someone@test.com")
        # 状态码 503
        assert exc_info.value.status_code == 503
        # 错误码明确
        assert exc_info.value.code == "EMAIL_NOT_CONFIGURED"
    finally:
        # 还原配置
        settings.smtp_user = original_user
        # 还原配置
        settings.smtp_password = original_password


async def test_login_code_sends_only_for_registered_email(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """已注册邮箱发送登录验证码；未注册邮箱返回同样文案但不发信（防枚举）。"""
    # 准备账号
    await _seed_user(db_session)
    # 替换发信实现
    sent = _patch_mail(monkeypatch)
    # 已注册邮箱申请
    ok = await service.request_login_code(db_session, "BOSS@Test.com ")
    # 返回统一文案
    assert "如果该邮箱已注册" in ok["message"]
    # 真实发了一封
    assert len(sent) == 1
    # 收件人归一化为小写
    assert sent[0]["to"] == "boss@test.com"
    # 未注册邮箱申请
    unknown = await service.request_login_code(db_session, "nobody@test.com")
    # 文案完全一致，不暴露是否存在
    assert unknown["message"] == ok["message"]
    # 未注册不发信
    assert len(sent) == 1


async def test_login_code_email_uses_branded_html_and_keeps_code_unbroken(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """阶段 77：登录验证码邮件带品牌化 HTML 正文，主题展示验证码，六位验证码独立不换行。"""
    # 准备账号
    await _seed_user(db_session)
    # 替换发信实现
    sent = _patch_mail(monkeypatch)
    # 申请登录验证码
    await service.request_login_code(db_session, "boss@test.com")
    # 从纯文本正文提取验证码
    code = _extract_code(sent[0]["body"])
    # 主题带品牌与验证码，收件箱列表直接可见
    assert sent[0]["subject"] == f"【云栖 Agent】登录验证码：{code}"
    # 必须携带 HTML 正文
    html_body = sent[0]["html_body"]
    assert html_body is not None
    # 验证码位于强制不换行的独立单元格中，并拉开字间距避免被拆行
    assert "white-space:nowrap" in html_body
    assert "letter-spacing:10px" in html_body
    assert f">{code}<" in html_body
    # 纯文本降级正文也把验证码单独成行，避免客户端折行拆开数字
    assert f"验证码为：{code}\n" in sent[0]["body"]


async def test_login_code_cooldown_does_not_resend(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """60 秒冷却期内重复申请不重复发信。"""
    # 准备账号
    await _seed_user(db_session)
    # 替换发信实现
    sent = _patch_mail(monkeypatch)
    # 连续申请两次
    await service.request_login_code(db_session, "boss@test.com")
    # 再次申请
    await service.request_login_code(db_session, "boss@test.com")
    # 只发了一封
    assert len(sent) == 1


async def test_login_with_code_issues_tokens(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """正确验证码登录成功：签发访问与刷新令牌，验证码只能用一次。"""
    # 准备账号
    await _seed_user(db_session)
    # 替换发信实现
    sent = _patch_mail(monkeypatch)
    # 申请登录验证码
    await service.request_login_code(db_session, "boss@test.com")
    # 提取验证码
    code = _extract_code(sent[0]["body"])
    # 凭验证码登录
    result = await service.login_with_code(
        db_session,
        LoginCodeLoginRequest(email="boss@test.com", code=code),
    )
    # 返回访问令牌与刷新令牌
    assert result.access_token
    assert result.refresh_token
    # 同一验证码再次使用必须失败
    with pytest.raises(AppError) as reused:
        # 二次登录
        await service.login_with_code(
            db_session,
            LoginCodeLoginRequest(email="boss@test.com", code=code),
        )
    # 明确是验证码无效
    assert reused.value.code == "LOGIN_CODE_INVALID"


async def test_login_code_unknown_email_rejected(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """未注册邮箱凭验证码登录按无效处理，不暴露账号是否存在。"""
    # 替换发信实现
    _patch_mail(monkeypatch)
    # 直接拿一个验证码登未注册邮箱
    with pytest.raises(AppError) as exc_info:
        # 提交错邮箱
        await service.login_with_code(
            db_session,
            LoginCodeLoginRequest(email="nobody@test.com", code="123456"),
        )
    # 错误码统一
    assert exc_info.value.code == "LOGIN_CODE_INVALID"


async def test_login_code_wrong_code_attempts_locked(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """错误验证码累计次数，超过上限后要求重新获取。"""
    # 准备账号
    await _seed_user(db_session)
    # 替换发信实现
    sent = _patch_mail(monkeypatch)
    # 申请登录验证码
    await service.request_login_code(db_session, "boss@test.com")
    # 提取正确验证码，再构造一个必定不同的错码
    correct = _extract_code(sent[0]["body"])
    # 构造错码
    wrong = "000000" if correct != "000000" else "111111"
    # 连续错 max_attempts 次
    for _ in range(settings.login_code_max_attempts):
        # 每次都应报验证码错误
        with pytest.raises(AppError) as exc_info:
            # 提交错码
            await service.login_with_code(
                db_session,
                LoginCodeLoginRequest(email="boss@test.com", code=wrong),
            )
        # 错误码统一
        assert exc_info.value.code == "LOGIN_CODE_INVALID"
    # 次数用尽后即使提交正确验证码也必须重新获取
    with pytest.raises(AppError) as locked:
        # 提交正确码
        await service.login_with_code(
            db_session,
            LoginCodeLoginRequest(email="boss@test.com", code=correct),
        )
    # 返回锁定提示
    assert locked.value.code == "LOGIN_CODE_LOCKED"


async def test_login_code_expired_rejected(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """过期验证码不可用于登录。"""
    # 准备账号
    await _seed_user(db_session)
    # 替换发信实现
    sent = _patch_mail(monkeypatch)
    # 申请登录验证码
    await service.request_login_code(db_session, "boss@test.com")
    # 提取验证码
    code = _extract_code(sent[0]["body"])
    # 把验证码过期时间改成过去
    record = (await db_session.execute(select(LoginCode))).scalars().first()
    # 断言记录存在并改过期时间
    assert record is not None
    # 设为 1 分钟前过期
    record.expires_at = datetime.now(timezone.utc) - timedelta(minutes=1)
    # 刷库
    await db_session.flush()
    # 用过期验证码登录应失败
    with pytest.raises(AppError) as exc_info:
        # 提交过期验证码
        await service.login_with_code(
            db_session,
            LoginCodeLoginRequest(email="boss@test.com", code=code),
        )
    # 错误码统一
    assert exc_info.value.code == "LOGIN_CODE_INVALID"


async def test_login_code_disabled_account_rejected(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """账号停用后即使验证码正确也不能登录。"""
    # 准备账号
    await _seed_user(db_session)
    # 替换发信实现
    sent = _patch_mail(monkeypatch)
    # 申请登录验证码
    await service.request_login_code(db_session, "boss@test.com")
    # 提取验证码
    code = _extract_code(sent[0]["body"])
    # 查出该账号并置为停用
    from app.modules.auth import repository as auth_repo

    user = await auth_repo.get_user_by_email(db_session, "boss@test.com")
    # 断言账号存在
    assert user is not None
    # 置为停用
    user.status = "suspended"
    # 刷库
    await db_session.flush()
    # 停用账号凭正确验证码登录被拒绝
    with pytest.raises(AppError) as exc_info:
        # 提交正确验证码
        await service.login_with_code(
            db_session,
            LoginCodeLoginRequest(email="boss@test.com", code=code),
        )
    # 账号停用错误码
    assert exc_info.value.code == "ACCOUNT_DISABLED"


async def test_login_code_mfa_challenge_still_returned(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """已启用 MFA 的账号走验证码登录仍先返回挑战，不能绕过第二步。"""
    # 准备账号
    await _seed_user(db_session)
    # 替换发信实现
    sent = _patch_mail(monkeypatch)
    # 申请登录验证码
    await service.request_login_code(db_session, "boss@test.com")
    # 提取验证码
    code = _extract_code(sent[0]["body"])
    # 查出账号并开启 MFA 标记（挑战令牌生成不依赖密钥内容）
    from app.modules.auth import repository as auth_repo

    user = await auth_repo.get_user_by_email(db_session, "boss@test.com")
    # 断言账号存在
    assert user is not None
    # 置为已启用 MFA
    user.mfa_enabled = True
    # 刷库
    await db_session.flush()
    # 凭验证码登录
    result = await service.login_with_code(
        db_session,
        LoginCodeLoginRequest(email="boss@test.com", code=code),
    )
    # 返回 MFA 挑战而非正式令牌
    assert result["requires_mfa"] is True
    # 带挑战令牌
    assert result["mfa_token"]


def test_login_code_schemas_validate_email_and_code() -> None:
    """邮箱格式与验证码校验：非法邮箱拒绝，合法邮箱归一化小写，验证码去空格。"""
    # 非法邮箱被拒绝
    with pytest.raises(ValidationError):
        # 手机号不作为登录邮箱
        LoginCodeRequest(email="13800000000")
    # 合法邮箱归一化为小写
    assert LoginCodeRequest(email="  Boss@QQ.COM ").email == "boss@qq.com"
    # 登录请求验证码去空格
    request = LoginCodeLoginRequest(email="boss@qq.com", code=" 123456 ")
    # 验证码已去空格
    assert request.code == "123456"
