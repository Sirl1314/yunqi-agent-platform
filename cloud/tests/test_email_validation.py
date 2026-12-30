"""阶段 28：邮箱格式与域名可达性校验回归测试（防无 MX 域名发信造成退信）。"""

from types import SimpleNamespace

import dns.exception
import dns.resolver
import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import email as email_module
from app.core.errors import AppError
from app.core.permissions import (
    DEVELOPER_ROLE_PERMISSION_CODES,
    PLATFORM_ADMIN_ROLE_PERMISSION_CODES,
    ROLE_ADMIN,
    ROLE_DEVELOPER,
    ROLE_USER,
    USER_ROLE_PERMISSION_CODES,
)
from app.core.security import hash_password
from app.modules.admin import service as admin_service
from app.modules.admin.schemas import CustomerTenantCreateRequest, PlatformAccountCreateRequest
from app.modules.auth import repository as auth_repo
from app.modules.auth import service as auth_service
from app.modules.auth.models import Role, RolePermission, UserRole
from app.modules.tenants import repository as tenants_repo
from app.modules.tenants.models import Tenant
from app.modules.users.models import User


async def _seed_platform(db: AsyncSession):
    """测试助手：建平台租户 + 管理员/开发者/用户三角色 + 平台管理员账号（与平台管理测试同构）。"""
    # 建平台租户
    platform = Tenant(name="云栖平台", slug="platform", is_platform=True, status="active")
    # 写入并刷新拿到主键
    db.add(platform)
    await db.flush()
    # 全量权限点
    perms = await auth_repo.ensure_permissions(db)
    # 角色名 -> 角色对象
    role_by_name: dict[str, Role] = {}
    # 建三个固定角色并绑定权限集合
    for name, codes in (
        (ROLE_ADMIN, PLATFORM_ADMIN_ROLE_PERMISSION_CODES),
        (ROLE_DEVELOPER, DEVELOPER_ROLE_PERMISSION_CODES),
        (ROLE_USER, USER_ROLE_PERMISSION_CODES),
    ):
        # 新建系统角色
        role = Role(tenant_id=platform.id, name=name, is_system=True)
        db.add(role)
        await db.flush()
        # 只绑定该角色允许的权限点
        for perm in perms:
            if perm.code in codes:
                db.add(RolePermission(role_id=role.id, permission_id=perm.id))
        role_by_name[name] = role
    # 建平台管理员操作人账号
    operator = User(
        tenant_id=platform.id,
        email="platform@yunqi.com",
        password_hash=hash_password("pass123456"),
        name="平台管理员",
        status="active",
    )
    db.add(operator)
    await db.flush()
    # 绑定管理员角色与平台租户成员关系
    db.add(UserRole(user_id=operator.id, role_id=role_by_name[ROLE_ADMIN].id))
    await tenants_repo.create_membership(
        db, user_id=operator.id, tenant_id=platform.id, role=ROLE_ADMIN, status="active"
    )
    await db.flush()
    # 返回平台租户与操作人
    return platform, operator


class _FakeAnswer:
    """模拟 dnspython 应答序列：可迭代、可取长度。"""

    def __init__(self, items: list[object]) -> None:
        # 保存应答记录列表
        self._items = items

    def __iter__(self):
        # 支持 for record in answers 迭代
        return iter(self._items)

    def __len__(self) -> int:
        # 支持 len(answers) 判断是否有记录
        return len(self._items)


class _FakeResolver:
    """模拟 dnspython 解析器：按记录类型返回预设应答或抛出预设异常。"""

    def __init__(self, responses: dict[str, object]) -> None:
        # 记录各记录类型的预设结果（列表或异常实例）
        self.responses = responses
        # 解析超时属性，测试里只记录不使用
        self.lifetime = 0

    def resolve(self, domain: str, rdtype: str):
        # 取出该记录类型的预设结果
        outcome = self.responses.get(rdtype, dns.resolver.NoAnswer)
        # 预设为异常时直接抛出（NXDOMAIN / NoAnswer / Timeout 等）
        if isinstance(outcome, Exception):
            raise outcome
        # 预设为列表时包装成应答对象返回
        return _FakeAnswer(outcome)


def test_validate_email_format_accepts_and_normalizes() -> None:
    """合法邮箱通过校验并统一小写去空格。"""
    # 常见邮箱地址
    assert email_module.validate_email_format("user@example.com") == "user@example.com"
    # 大小写与首尾空格统一归一化
    assert email_module.validate_email_format("  Boss@QQ.COM ") == "boss@qq.com"
    # 带加号与子域名的常见合法写法
    assert email_module.validate_email_format("user.name+tag@mail.example.co.uk") == "user.name+tag@mail.example.co.uk"


@pytest.mark.parametrize(
    "raw",
    [
        "",
        "plainaddress",
        "a@b",
        "a@@qq.com",
        "a b@qq.com",
        ".a@qq.com",
        "a..b@qq.com",
        "a.@qq.com",
        "a@-qq.com",
        "a@qq-.com",
        "a@qq..com",
        "a@qq.c",
        "a@qq.c1",
        "a@127.0.0.1",
        "a" * 65 + "@qq.com",
        "a@" + "b" * 64 + ".com",
        "a@" + "b." * 130 + "com",
    ],
)
def test_validate_email_format_rejects_invalid(raw: str) -> None:
    """非法邮箱格式（长度/字符/域名标签/顶级域名/IP 形式）统一拒绝。"""
    # 每个非法样例都必须抛出 ValueError
    with pytest.raises(ValueError):
        # 执行格式校验
        email_module.validate_email_format(raw)


def test_query_domain_status_prefers_mx_record() -> None:
    """域名存在 MX 记录时判定可收信。"""
    # 构造带 MX 记录的假解析器
    resolver = _FakeResolver({"MX": [SimpleNamespace(exchange="mx.qq.com.")]})
    # MX 有效直接判定 ok
    assert email_module._query_domain_mail_status("qq.com", resolver=resolver) == "ok"


def test_query_domain_status_null_mx_is_invalid() -> None:
    """RFC 7505 空 MX（指向根域 .）表示域名明确拒收邮件，判定不可收信。"""
    # 构造唯一 MX 指向根域的假解析器
    resolver = _FakeResolver({"MX": [SimpleNamespace(exchange=".")]})
    # 判定不可收信
    assert email_module._query_domain_mail_status("no-mail.example", resolver=resolver) == "invalid"


def test_query_domain_status_falls_back_to_a_record() -> None:
    """没有 MX 记录时按 RFC 5321 回退 A 记录，有 A 记录仍可收信。"""
    # MX 无应答、A 记录存在
    resolver = _FakeResolver({"MX": dns.resolver.NoAnswer(), "A": ["1.2.3.4"]})
    # 判定可收信
    assert email_module._query_domain_mail_status("legacy.example", resolver=resolver) == "ok"


def test_query_domain_status_falls_back_to_aaaa_record() -> None:
    """没有 MX 与 A 记录时继续回退 AAAA 记录。"""
    # MX、A 均无应答，AAAA 存在
    resolver = _FakeResolver({"MX": dns.resolver.NoAnswer(), "A": dns.resolver.NoAnswer(), "AAAA": ["::1"]})
    # 判定可收信
    assert email_module._query_domain_mail_status("ipv6.example", resolver=resolver) == "ok"


def test_query_domain_status_nxdomain_is_invalid() -> None:
    """域名不存在（NXDOMAIN）判定不可收信。"""
    # 复现 dev@yunqi.com 的域名不存在场景
    resolver = _FakeResolver({"MX": dns.resolver.NXDOMAIN()})
    # 判定不可收信
    assert email_module._query_domain_mail_status("yunqi.com", resolver=resolver) == "invalid"


def test_query_domain_status_no_records_is_invalid() -> None:
    """MX / A / AAAA 全部无记录时判定不可收信。"""
    # 三种记录类型均无应答
    resolver = _FakeResolver(
        {"MX": dns.resolver.NoAnswer(), "A": dns.resolver.NoAnswer(), "AAAA": dns.resolver.NoAnswer()}
    )
    # 判定不可收信
    assert email_module._query_domain_mail_status("empty.example", resolver=resolver) == "invalid"


def test_query_domain_status_timeout_is_unavailable() -> None:
    """DNS 超时返回暂时不可用，避免把网络抖动误判成域名无效。"""
    # 模拟查询超时
    resolver = _FakeResolver({"MX": dns.exception.Timeout()})
    # 判定暂时不可用
    assert email_module._query_domain_mail_status("slow.example", resolver=resolver) == "unavailable"


async def test_domain_status_cached_within_ttl(monkeypatch: pytest.MonkeyPatch) -> None:
    """同一域名在缓存有效期内只查一次 DNS。"""
    # 统计真实查询次数
    calls: list[str] = []

    def fake_query(domain: str) -> str:
        # 记录查询的域名
        calls.append(domain)
        # 返回可收信
        return "ok"

    # 替换真实 DNS 查询
    monkeypatch.setattr(email_module, "_query_domain_mail_status", fake_query)
    # 清空缓存避免串味
    email_module._domain_status_cache.clear()
    # 连续查询两次同一域名
    assert email_module._domain_mail_status_cached("qq.com") == "ok"
    assert email_module._domain_mail_status_cached("qq.com") == "ok"
    # 只真正查询一次
    assert calls == ["qq.com"]


async def test_ensure_deliverable_errors(monkeypatch: pytest.MonkeyPatch) -> None:
    """域名不可收信抛 400 中文错误，DNS 暂不可用抛 503 可重试错误。"""
    # 域名判定为不可收信
    monkeypatch.setattr(email_module, "_query_domain_mail_status", lambda domain: "invalid")
    # 清空缓存确保命中本次桩
    email_module._domain_status_cache.clear()
    with pytest.raises(AppError) as exc_info:
        # 执行校验
        await email_module.ensure_email_domain_deliverable("dev@yunqi.com", field_label="登录邮箱")
    # 错误码与中文提示包含具体域名
    assert exc_info.value.code == "EMAIL_DOMAIN_INVALID"
    assert "yunqi.com" in exc_info.value.message
    assert exc_info.value.status_code == 400
    # 域名判定为 DNS 暂不可用
    monkeypatch.setattr(email_module, "_query_domain_mail_status", lambda domain: "unavailable")
    # 清空缓存确保命中本次桩
    email_module._domain_status_cache.clear()
    with pytest.raises(AppError) as exc_info2:
        # 执行校验
        await email_module.ensure_email_domain_deliverable("boss@qq.com")
    # 返回 503 可重试
    assert exc_info2.value.code == "EMAIL_DOMAIN_CHECK_FAILED"
    assert exc_info2.value.status_code == 503


async def test_send_email_rejects_invalid_domain_before_smtp(monkeypatch: pytest.MonkeyPatch) -> None:
    """统一发信入口在连 SMTP 前就拒绝无 MX 域名，避免异步退信。"""
    # 假装 SMTP 已配置
    monkeypatch.setattr(email_module, "is_email_configured", lambda: True)
    # 域名判定为不可收信
    monkeypatch.setattr(email_module, "_query_domain_mail_status", lambda domain: "invalid")
    # 清空缓存确保命中本次桩
    email_module._domain_status_cache.clear()
    with pytest.raises(AppError) as exc_info:
        # 调用统一发信入口
        await email_module.send_email("dev@yunqi.com", "测试主题", "测试正文")
    # 直接返回域名无效，不进入 SMTP 发送
    assert exc_info.value.code == "EMAIL_DOMAIN_INVALID"


async def test_create_platform_account_rejects_undeliverable_domain(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """建平台账号：邮箱域名不可收信时直接拒绝，不落库也不发信。"""
    # 准备平台租户与操作人
    platform, operator = await _seed_platform(db_session)
    # 域名判定为不可收信
    monkeypatch.setattr(email_module, "_query_domain_mail_status", lambda domain: "invalid")
    # 清空缓存确保命中本次桩
    email_module._domain_status_cache.clear()
    # 记录是否触发发信
    sent: list[str] = []

    async def fake_send(to_email: str, subject: str, body: str) -> None:
        # 记录收件人（不应被调用）
        sent.append(to_email)

    # 替换发信入口观察是否被调用
    monkeypatch.setattr(email_module, "send_email", fake_send)
    with pytest.raises(AppError) as exc_info:
        # 尝试用不存在域名建号
        await admin_service.create_platform_account(
            db_session,
            operator=operator,
            operator_tenant_id=platform.id,
            payload=PlatformAccountCreateRequest(account="dev@yunqi.com", name="开发小张", role="用户", password="InitPass123"),
        )
    # 返回中文可读错误
    assert exc_info.value.code == "EMAIL_DOMAIN_INVALID"
    assert "无法接收邮件" in exc_info.value.message
    # 账号没有被创建
    assert await auth_repo.get_user_by_account(db_session, "dev@yunqi.com") is None
    # 也没有触发任何发信
    assert sent == []


async def test_open_customer_rejects_undeliverable_admin_email(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """开客户：客户管理员邮箱域名不可收信时直接拒绝，不建租户。"""
    # 准备平台租户与操作人
    platform, operator = await _seed_platform(db_session)
    # 域名判定为不可收信
    monkeypatch.setattr(email_module, "_query_domain_mail_status", lambda domain: "invalid")
    # 清空缓存确保命中本次桩
    email_module._domain_status_cache.clear()
    with pytest.raises(AppError) as exc_info:
        # 尝试用不存在域名开客户
        await admin_service.create_customer_tenant(
            db_session,
            operator=operator,
            operator_tenant_id=platform.id,
            payload=CustomerTenantCreateRequest(
                tenant_name="退信银行", admin_account="admin@yunqi.com", admin_password="InitPass123"
            ),
        )
    # 返回中文可读错误
    assert exc_info.value.code == "EMAIL_DOMAIN_INVALID"
    # 租户与账号均未创建
    assert await auth_repo.get_user_by_account(db_session, "admin@yunqi.com") is None
    assert await admin_service.list_customers(db_session) == []


async def test_password_reset_rejects_undeliverable_domain(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    """找回密码：邮箱域名不可收信时直接提示，避免验证码邮件退信。"""
    # 假装 SMTP 已配置
    monkeypatch.setattr(email_module, "is_email_configured", lambda: True)
    # 域名判定为不可收信
    monkeypatch.setattr(email_module, "_query_domain_mail_status", lambda domain: "invalid")
    # 清空缓存确保命中本次桩
    email_module._domain_status_cache.clear()
    with pytest.raises(AppError) as exc_info:
        # 申请找回密码验证码
        await auth_service.request_password_reset(db_session, "boss@yunqi.com")
    # 返回中文可读错误
    assert exc_info.value.code == "EMAIL_DOMAIN_INVALID"