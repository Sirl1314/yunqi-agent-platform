"""邮件发送能力（阶段 28：找回密码验证码、账号开通通知走 QQ 邮箱 SMTP）与邮箱地址校验。"""

import asyncio
import re
import smtplib
import ssl
import threading
import time
from email.message import EmailMessage
from email.utils import formataddr, formatdate, make_msgid
from html import escape
from typing import Literal

import dns.exception
import dns.resolver

from app.core.config import settings
from app.core.errors import AppError

# 邮箱本地部分允许的字符（RFC 5322 dot-atom 常用字符集，禁止首尾点与连续点）
_LOCAL_PART_PATTERN = re.compile(r"^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$")
# 域名单个标签：字母数字开头结尾，中间可含连字符，总长 1-63
_DOMAIN_LABEL_PATTERN = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$")
# 顶级域名：至少 2 位纯字母，排除纯数字或 IP 形式
_TLD_PATTERN = re.compile(r"^[A-Za-z]{2,63}$")
# 域名可达性结果：ok 可收信 / invalid 明确不可收信 / unavailable DNS 暂时不可用
DomainMailStatus = Literal["ok", "invalid", "unavailable"]
# 域名 -> (缓存过期时间戳, 可达性结果) 的进程内缓存
_domain_status_cache: dict[str, tuple[float, DomainMailStatus]] = {}
# 保护进程内缓存的线程锁（DNS 查询在工作线程中执行）
_domain_cache_lock = threading.Lock()
# 域名校验暂时不可用时的短缓存秒数，便于网络恢复后尽快重试
_DOMAIN_UNAVAILABLE_CACHE_SECONDS = 5


def validate_email_format(raw: str) -> str:
    """校验邮箱格式并返回去空格小写后的地址；不合法抛 ValueError（供 Pydantic 与服务层复用）。"""
    # 去掉首尾空格后统一转小写，和系统内邮箱存储口径保持一致
    value = (raw or "").strip().lower()
    # 总长度不能超过 RFC 5321 上限
    if len(value) > settings.email_max_length:
        raise ValueError("邮箱地址过长，请检查后重试")
    # 必须恰好包含一个 @
    if value.count("@") != 1:
        raise ValueError("请输入正确的邮箱地址")
    # 拆分本地部分与域名部分
    local, domain = value.split("@", 1)
    # 本地部分不能为空且不能超过 64 位
    if not local or len(local) > settings.email_local_part_max_length:
        raise ValueError("请输入正确的邮箱地址")
    # 本地部分字符集必须合法（禁止首尾点、连续点与非法字符）
    if not _LOCAL_PART_PATTERN.match(local):
        raise ValueError("请输入正确的邮箱地址")
    # 域名总长度不能超过 253 位
    if not domain or len(domain) > 253:
        raise ValueError("请输入正确的邮箱地址")
    # 域名按点号拆成各级标签
    labels = domain.split(".")
    # 至少要有「主域名 + 顶级域名」两级
    if len(labels) < 2:
        raise ValueError("请输入正确的邮箱地址")
    # 逐个标签校验长度与字符规则
    for label in labels:
        # 任一标签不合法即判定邮箱格式错误
        if not _DOMAIN_LABEL_PATTERN.match(label):
            raise ValueError("请输入正确的邮箱地址")
    # 顶级域名必须为至少 2 位字母
    if not _TLD_PATTERN.match(labels[-1]):
        raise ValueError("请输入正确的邮箱地址")
    # 返回规范化后的邮箱地址
    return value


def _create_dns_resolver() -> dns.resolver.Resolver:
    """创建 DNS 解析器；测试环境统一替换为假解析器，保证测试不访问外网 DNS。"""
    # 使用 dnspython 默认解析器（读取系统 DNS 配置）
    return dns.resolver.Resolver()


def _query_domain_mail_status(domain: str, resolver: dns.resolver.Resolver | None = None) -> DomainMailStatus:
    """通过 DNS 判断域名能否收信：优先 MX 记录，无 MX 时按 RFC 5321 回退 A / AAAA 记录。"""
    # 未注入解析器时通过工厂创建，便于测试统一替换
    query = resolver or _create_dns_resolver()
    # 限制单次 DNS 查询总超时，避免拖慢接口响应
    query.lifetime = settings.email_domain_check_timeout_seconds
    # 第一步：查 MX 记录（邮件交换记录，最权威的收信能力依据）
    try:
        # 发起 MX 查询
        mx_answers = query.resolve(domain, "MX")
        # 提取 MX 记录指向的邮件主机名（去掉末尾根域点）
        exchanges = [str(getattr(record, "exchange", "")).rstrip(".") for record in mx_answers]
        # 至少有一个有效邮件主机即可收信
        if any(exchanges):
            return "ok"
        # RFC 7505：MX 唯一指向根域「.」表示域名明确声明不接收邮件
        if exchanges:
            return "invalid"
    except dns.resolver.NXDOMAIN:
        # 域名不存在，明确不可收信
        return "invalid"
    except dns.resolver.NoAnswer:
        # 没有 MX 记录，继续按 RFC 5321 回退查主机地址记录
        pass
    except (dns.resolver.NoNameservers, dns.exception.Timeout, dns.resolver.LifetimeTimeout):
        # DNS 服务异常或超时，暂时无法下结论
        return "unavailable"
    # 第二步：回退查 A 记录（有主机地址记录的域名可收信）
    try:
        # 发起 A 查询
        a_answers = query.resolve(domain, "A")
        # 存在 A 记录即可收信
        if len(a_answers) > 0:
            return "ok"
    except dns.resolver.NXDOMAIN:
        # 域名不存在
        return "invalid"
    except dns.resolver.NoAnswer:
        # 没有 A 记录，继续查 AAAA
        pass
    except (dns.resolver.NoNameservers, dns.exception.Timeout, dns.resolver.LifetimeTimeout):
        # DNS 服务异常或超时
        return "unavailable"
    # 第三步：回退查 AAAA 记录（纯 IPv6 主机）
    try:
        # 发起 AAAA 查询
        aaaa_answers = query.resolve(domain, "AAAA")
        # 存在 AAAA 记录即可收信
        if len(aaaa_answers) > 0:
            return "ok"
    except (dns.resolver.NXDOMAIN, dns.resolver.NoAnswer):
        # 没有任何收信相关记录，判定域名不可收信
        return "invalid"
    except (dns.resolver.NoNameservers, dns.exception.Timeout, dns.resolver.LifetimeTimeout):
        # DNS 服务异常或超时
        return "unavailable"
    # 所有记录类型均为空，判定不可收信
    return "invalid"


def _domain_mail_status_cached(domain: str) -> DomainMailStatus:
    """带 TTL 进程内缓存的域名可达性查询，减少重复 DNS 请求。"""
    # 取单调时钟，避免系统时间调整影响缓存过期判断
    now = time.monotonic()
    # 加锁读取缓存
    with _domain_cache_lock:
        # 取出该域名的缓存项
        cached = _domain_status_cache.get(domain)
        # 缓存未过期直接复用结果
        if cached is not None and cached[0] > now:
            return cached[1]
    # 缓存未命中或已过期，执行真实 DNS 查询
    status = _query_domain_mail_status(domain)
    # 明确结果按配置 TTL 缓存，暂时不可用只短缓存几秒便于尽快重试
    ttl = settings.email_domain_cache_ttl_seconds if status != "unavailable" else _DOMAIN_UNAVAILABLE_CACHE_SECONDS
    # 加锁写回缓存
    with _domain_cache_lock:
        _domain_status_cache[domain] = (now + ttl, status)
    # 返回本次查询结果
    return status


async def ensure_email_domain_deliverable(email_address: str, *, field_label: str = "邮箱") -> str:
    """校验邮箱格式与域名可达性（MX / A / AAAA），通过时返回规范化邮箱，否则抛可读 AppError。"""
    # 先做格式校验，格式不合法直接转成业务错误
    try:
        # 格式校验并拿到规范化邮箱
        normalized = validate_email_format(email_address)
    except ValueError as error:
        # 抛出 400 业务错误，界面直接展示中文原因
        raise AppError("EMAIL_INVALID", str(error), 400) from error
    # 离线或测试环境关闭域名校验时，只保留格式校验
    if not settings.email_domain_check_enabled:
        return normalized
    # 取出 @ 后的域名部分
    domain = normalized.rsplit("@", 1)[1]
    # 同步 DNS 查询放到线程池执行，避免阻塞异步事件循环
    status = await asyncio.to_thread(_domain_mail_status_cached, domain)
    # 域名不存在或没有任何收信记录：拒绝继续建号或发信
    if status == "invalid":
        raise AppError(
            "EMAIL_DOMAIN_INVALID",
            f"{field_label}域名 {domain} 不存在或无法接收邮件，请检查后重试",
            400,
        )
    # DNS 服务暂时不可用：给出可重试提示，不误判为域名无效
    if status == "unavailable":
        raise AppError("EMAIL_DOMAIN_CHECK_FAILED", "暂时无法校验邮箱域名，请稍后重试", 503)
    # 校验通过，返回规范化邮箱
    return normalized


def is_email_configured() -> bool:
    """判断发件邮箱是否已配置（QQ 邮箱地址 + SMTP 授权码都必填）。"""
    # 两个配置都非空才算可用
    return bool(settings.smtp_user.strip() and settings.smtp_password.strip())


def build_verification_code_email_content(
    *,
    name: str,
    code: str,
    title: str,
    action_text: str,
    expire_minutes: int,
    safety_note: str,
) -> tuple[str, str]:
    """阶段 77：构建验证码邮件的纯文本与品牌化 HTML 双版本正文，返回 (纯文本正文, HTML 正文)。"""
    # 展示称呼优先取账号姓名，空值回退「云栖用户」，避免出现空称呼
    display_name = (name or "").strip() or "云栖用户"
    # 纯文本正文保留「验证码为：xxxxxx」格式且验证码单独成行，兼容纯文本客户端与既有解析逻辑
    text_body = (
        f"您好，{display_name}：\n\n"
        f"{action_text}，请在 {expire_minutes} 分钟内输入下方验证码完成验证：\n\n"
        f"验证码为：{code}\n\n"
        f"验证码 {expire_minutes} 分钟内有效，仅可使用一次。\n"
        f"{safety_note}\n"
    )
    # 用户名做 HTML 转义，防止特殊字符破坏邮件结构或注入标签
    safe_name = escape(display_name, quote=True)
    # 标题做 HTML 转义，避免动态文案中的特殊字符影响页面
    safe_title = escape(title, quote=True)
    # 操作描述做 HTML 转义，保证 HTML 与纯文本语义一致
    safe_action = escape(action_text, quote=True)
    # 验证码只含数字，仍统一转义，养成对所有动态文本转义的习惯
    safe_code = escape(code, quote=True)
    # 安全提示做 HTML 转义
    safe_safety = escape(safety_note, quote=True)
    # 收件箱预览摘要：不打开邮件也能看到用途与验证码
    preheader = escape(f"{title} {code}，{expire_minutes} 分钟内有效", quote=True)
    # HTML 模板只使用表格布局与内联样式，兼容 QQ 邮箱和手机邮箱客户端；验证码单元格强制不换行
    html_body = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>{safe_title}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f2;color:#18181b;font-family:-apple-system,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all;">{preheader}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;background-color:#f4f4f2;">
    <tr>
      <td align="center" style="padding:28px 12px;">
        <table role="presentation" width="520" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:520px;background-color:#ffffff;border:1px solid #e7e5e4;border-radius:16px;">
          <tr>
            <td style="padding:30px 30px 26px 30px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td width="36" style="width:36px;height:36px;border-radius:10px;background-color:#3b1d78;color:#ffffff;font-size:16px;font-weight:700;line-height:36px;text-align:center;">云</td>
                  <td style="padding-left:11px;font-size:15px;font-weight:600;color:#18181b;letter-spacing:0.5px;">云栖 Agent</td>
                </tr>
              </table>
              <h1 style="margin:26px 0 14px 0;font-size:22px;line-height:1.35;font-weight:700;color:#18181b;">{safe_title}</h1>
              <p style="margin:0 0 6px 0;font-size:14px;line-height:1.7;color:#52525b;">您好，{safe_name}：</p>
              <p style="margin:0 0 20px 0;font-size:14px;line-height:1.7;color:#52525b;">{safe_action}，请在 <strong style="color:#18181b;">{expire_minutes} 分钟</strong> 内输入下方验证码完成验证：</p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;background-color:#f5f3ff;border:1px solid #ddd6fe;border-radius:12px;">
                <tr>
                  <td align="center" style="padding:22px 8px 22px 18px;font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:34px;line-height:40px;font-weight:700;letter-spacing:10px;white-space:nowrap;word-break:keep-all;color:#4c1d95;">{safe_code}</td>
                </tr>
              </table>
              <p style="margin:14px 0 0 0;font-size:13px;line-height:1.7;color:#71717a;">验证码 {expire_minutes} 分钟内有效，仅可使用一次。</p>
              <hr style="margin:22px 0 14px 0;border:none;border-top:1px solid #eeeeec;">
              <p style="margin:0;font-size:12px;line-height:1.75;color:#9ca3af;">{safe_safety}</p>
            </td>
          </tr>
        </table>
        <p style="margin:14px 0 0 0;font-size:11px;line-height:1.6;color:#a1a1aa;">此邮件由云栖 Agent 系统自动发送，请勿直接回复。</p>
      </td>
    </tr>
  </table>
</body>
</html>"""
    # 返回纯文本与 HTML 双版本正文
    return text_body, html_body


def _build_message(to_email: str, subject: str, body: str, html_body: str | None = None) -> EmailMessage:
    """组装邮件（可选 HTML 版本），统一补齐 Date 与 Message-ID 标准头。"""
    # 组装邮件对象
    message = EmailMessage()
    # 发件人展示名与地址
    message["From"] = formataddr((settings.smtp_from_name, settings.smtp_user))
    # 收件人
    message["To"] = to_email
    # 主题
    message["Subject"] = subject
    # 发送时间：不写 Date 时部分邮件客户端会把邮件时间显示成 1970-01-01
    message["Date"] = formatdate(localtime=True)
    # 全局唯一邮件标识：缺少 Message-ID 容易被邮件服务商判为异常邮件
    message["Message-ID"] = make_msgid()
    # 纯文本正文
    message.set_content(body)
    # 传入 HTML 时追加 HTML 替代正文，客户端优先渲染 HTML，纯文本保留为降级备用
    if html_body:
        # add_alternative 会把邮件自动变为 multipart/alternative
        message.add_alternative(html_body, subtype="html")
    # 返回组装好的邮件对象
    return message


def _send_email_sync(
    to_email: str,
    subject: str,
    body: str,
    html_body: str | None = None,
) -> None:
    """同步通过 SMTP SSL 发送邮件（在工作线程中调用，避免阻塞事件循环）。"""
    # 组装带标准头与可选 HTML 正文的邮件
    message = _build_message(to_email, subject, body, html_body)
    # 建立 SSL 上下文并连接 SMTP 服务器
    context = ssl.create_default_context()
    # QQ 邮箱 SMTP 默认 465 端口使用 SSL
    with smtplib.SMTP_SSL(settings.smtp_host, settings.smtp_port, context=context, timeout=15) as server:
        # 用邮箱地址 + 授权码登录
        server.login(settings.smtp_user, settings.smtp_password)
        # 发送邮件
        server.send_message(message)


async def send_email(to_email: str, subject: str, body: str, html_body: str | None = None) -> None:
    """异步发送邮件（可选 HTML 版本）；未配置或发送失败时抛出可读 AppError。"""
    # 未配置发件邮箱时明确提示，不假装发送成功
    if not is_email_configured():
        # 返回 503 让部署方知道需要补充环境变量
        raise AppError("EMAIL_NOT_CONFIGURED", "邮件服务尚未配置，请联系管理员", 503)
    # 发送前校验收件邮箱格式与域名可达性，避免 SMTP 异步退信回到管理员邮箱
    await ensure_email_domain_deliverable(to_email)
    try:
        # 放到线程池执行同步 SMTP 调用，避免阻塞异步事件循环
        await asyncio.to_thread(_send_email_sync, to_email, subject, body, html_body)
    except Exception as error:  # noqa: BLE001 - 底层网络/认证异常统一转可读错误
        # 发送失败统一转 502，细节只保留简短原因
        raise AppError("EMAIL_SEND_FAILED", f"验证码邮件发送失败，请稍后再试：{error}", 502) from error


async def send_account_created_email(
    *,
    to_email: str,
    name: str,
    account: str,
    password: str,
    role_label: str,
    tenant_name: str = "",
) -> tuple[bool, str]:
    """阶段 28：管理员开通账号后自动发送登录邮箱与初始密码通知邮件。

    返回 (是否发送成功, 失败原因)；发送失败不抛异常，由调用方在回执里提示管理员手动转告。
    """
    # 未配置 SMTP 时返回失败原因，不阻断账号创建
    if not is_email_configured():
        # 明确失败原因
        return False, "邮件服务尚未配置"
    # 组装开通通知正文
    body = (
        f"您好，{name or account}：\n\n"
        "您的云栖 Agent 账号已由管理员开通，登录信息如下：\n\n"
        f"登录邮箱：{account}\n"
        f"初始密码：{password}\n"
        + (f"所属租户：{tenant_name}\n" if tenant_name else "")
        + f"账号角色：{role_label}\n\n"
        "首次登录后请尽快修改初始密码；如这不是您申请的账号，请忽略本邮件并联系管理员。\n"
    )
    try:
        # 复用统一 SMTP 发送
        await send_email(to_email, "云栖 Agent 账号开通通知", body)
        # 返回成功
        return True, ""
    except AppError as error:
        # 已知可读错误直接返回
        return False, error.message
    except Exception as error:  # noqa: BLE001 - 兜底不阻断账号创建
        # 其他异常转简短原因
        return False, str(error)