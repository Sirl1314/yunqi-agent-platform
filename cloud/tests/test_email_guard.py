"""阶段 28：邮件发送防真实发信与标准邮件头回归测试。"""

from email.message import EmailMessage

import pytest

from app.core import email as email_module
from app.core.config import settings
from app.core.errors import AppError


def test_build_message_sets_standard_headers() -> None:
    """构造的邮件必须带 Date 与 Message-ID，避免收件端显示 1970 年或被判异常邮件。"""
    # 用当前配置的发件人构造一封测试邮件
    message = email_module._build_message("user@example.com", "云栖 Agent 账号开通通知", "正文内容")
    # 返回标准邮件对象
    assert isinstance(message, EmailMessage)
    # 收件人与主题正确
    assert message["To"] == "user@example.com"
    assert message["Subject"] == "云栖 Agent 账号开通通知"
    # 必须带发送时间头，且不是空值
    assert message["Date"], "缺少 Date 头会导致客户端显示 1970-01-01"
    # 必须带全局唯一 Message-ID 头
    assert message["Message-ID"], "缺少 Message-ID 头"
    # 正文内容包含在邮件中
    assert "正文内容" in message.get_content()


def test_build_message_supports_html_alternative() -> None:
    """阶段 77：传入 HTML 正文时邮件为 multipart/alternative，客户端优先渲染 HTML、纯文本可降级。"""
    # 构造同时带纯文本与 HTML 的邮件
    message = email_module._build_message("user@example.com", "验证码", "纯文本正文", "<p>HTML 正文</p>")
    # 必须是多部分邮件
    assert message.is_multipart()
    # 纯文本部分保留
    assert message.get_body(preferencelist=("plain",)).get_content().strip() == "纯文本正文"
    # HTML 部分可读取
    assert message.get_body(preferencelist=("html",)).get_content().strip() == "<p>HTML 正文</p>"


def test_verification_email_template_escapes_name_and_keeps_code_unbroken() -> None:
    """阶段 77：验证码模板对用户名做 HTML 转义，并对验证码单元格强制不换行。"""
    # 构造带危险字符的用户名，验证 HTML 转义
    text_body, html_body = email_module.build_verification_code_email_content(
        name="<script>alert(1)</script>",
        code="398593",
        title="登录验证码",
        action_text="您正在登录云栖 Agent",
        expire_minutes=10,
        safety_note="请勿向他人透露验证码。",
    )
    # 纯文本保留原样且验证码单独成行，兼容既有验证码提取逻辑
    assert "验证码为：398593\n" in text_body
    # HTML 中脚本标签必须被转义，不能原样出现
    assert "<script>" not in html_body
    assert "&lt;script&gt;alert(1)&lt;/script&gt;" in html_body
    # 验证码单元格强制不换行，防止六位数字在手机窄屏被拆成两行
    assert "white-space:nowrap" in html_body
    assert ">398593<" in html_body


async def test_default_test_environment_blocks_real_email(monkeypatch: pytest.MonkeyPatch) -> None:
    """测试默认禁止真实发信：即使 .env 配了真实 SMTP，底层发送也会被统一拦截。"""
    # 假装 SMTP 已配置，确保 send_email 走进真实发送分支
    monkeypatch.setattr(settings, "smtp_user", "sender@qq.com")
    monkeypatch.setattr(settings, "smtp_password", "fake-auth-code")
    # 通过统一发信入口调用：底层同步发送会被 conftest 守卫拦下并转成 EMAIL_SEND_FAILED
    with pytest.raises(AppError) as exc_info:
        # 这里不应真的访问外部 SMTP 服务器
        await email_module.send_email("dev@yunqi.com", "测试主题", "测试正文")
    # 断言发信失败错误码与守卫提示
    assert exc_info.value.code == "EMAIL_SEND_FAILED"
    assert "禁止真实发送邮件" in exc_info.value.message