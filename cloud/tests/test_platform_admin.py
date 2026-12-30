"""阶段 21G 云端测试：企业级组织权限体系平台层。

- 平台管理员开客户租户（返回一次性初始密码，客户管理员首登改密标记置位）；
- 客户管理员登录后权限只有租户层集合，拿不到任何 platform.*；
- 客户列表排除平台租户；停用客户租户后登录被拒；平台租户受保护不能停用；
- 平台内部建号：开发者只有上传权限，管理员全平台权限；
- 市场条目视图带上传者署名（uploader_name / uploader_account）。
"""

import io
import zipfile

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.core.permissions import (
    DEVELOPER_ROLE_PERMISSION_CODES,
    PLATFORM_ADMIN_ROLE_PERMISSION_CODES,
    PLATFORM_PERMISSION_CODES,
    ROLE_ADMIN,
    ROLE_DEVELOPER,
    ROLE_USER,
    TENANT_ADMIN_ROLE_PERMISSION_CODES,
    USER_ROLE_PERMISSION_CODES,
)
from app.modules.admin import service as admin_service
from app.modules.admin.schemas import CustomerTenantCreateRequest, PlatformAccountCreateRequest, TenantStatusUpdateRequest
from app.modules.auth import repository as auth_repo
from app.modules.auth import service as auth_service
from app.modules.auth.models import Role, RolePermission, UserRole
from app.modules.auth.schemas import LoginRequest
from app.modules.mcp_market import service as mcp_market_service
from app.modules.skill_market import service as skill_market_service
from app.modules.mcp_market.router import _build_views
from app.modules.mcp_market.schemas import McpMarketItemCreate
from app.modules.tenants import repository as tenants_repo
from app.modules.tenants.models import Tenant
from app.modules.users.models import User


async def _seed_platform(db: AsyncSession):
    """测试助手：建平台租户 + 管理员/开发者/用户三角色 + 平台管理员账号。"""
    # 建平台租户
    platform = Tenant(name="云栖平台", slug="platform", is_platform=True, status="active")
    db.add(platform)
    await db.flush()
    # 三个固定角色按权限集合绑定
    perms = await auth_repo.ensure_permissions(db)
    role_by_name: dict[str, Role] = {}
    for name, codes in (
        (ROLE_ADMIN, PLATFORM_ADMIN_ROLE_PERMISSION_CODES),
        (ROLE_DEVELOPER, DEVELOPER_ROLE_PERMISSION_CODES),
        (ROLE_USER, USER_ROLE_PERMISSION_CODES),
    ):
        role = Role(tenant_id=platform.id, name=name, is_system=True)
        db.add(role)
        await db.flush()
        for perm in perms:
            if perm.code in codes:
                db.add(RolePermission(role_id=role.id, permission_id=perm.id))
        role_by_name[name] = role
    # 建平台管理员账号并绑定
    from app.core.security import hash_password

    operator = User(
        tenant_id=platform.id,
        email="platform@yunqi.com",
        password_hash=hash_password("pass123456"),
        name="平台管理员",
        status="active",
    )
    db.add(operator)
    await db.flush()
    db.add(UserRole(user_id=operator.id, role_id=role_by_name[ROLE_ADMIN].id))
    await tenants_repo.create_membership(
        db, user_id=operator.id, tenant_id=platform.id, role=ROLE_ADMIN, status="active"
    )
    await db.flush()
    return platform, operator


async def _open_customer(db: AsyncSession, operator: User, platform: Tenant, account: str = "13822220001"):
    """测试助手：平台管理员开一个银行客户租户，返回响应。"""
    return await admin_service.create_customer_tenant(
        db,
        operator=operator,
        operator_tenant_id=platform.id,
        payload=CustomerTenantCreateRequest(
            tenant_name="测试银行",
            contact_name="李经理",
            contact_phone="13912345678",
            admin_account=account,
            admin_name="银行管理员",
            status="active",
        ),
    )


async def test_platform_admin_creates_customer_tenant(db_session: AsyncSession):
    """平台管理员开客户：返回一次性初始密码，客户管理员首登改密标记置位且可登录。"""
    platform, operator = await _seed_platform(db_session)
    # 开客户
    resp = await _open_customer(db_session, operator, platform)
    # 响应带租户信息与初始密码
    assert resp.tenant.name == "测试银行"
    assert resp.tenant.status == "active"
    assert resp.tenant.is_platform is False
    assert resp.tenant.contact_name == "李经理"
    assert resp.admin_account == "13822220001"
    assert len(resp.admin_password) >= 10
    # 客户管理员必须首登改密
    customer_admin = await auth_repo.get_user_by_account(db_session, "13822220001")
    assert customer_admin is not None
    assert customer_admin.must_change_password is True
    # 用返回的初始密码能登录
    login = await auth_service.login(
        db_session, LoginRequest(account="13822220001", password=resp.admin_password)
    )
    assert login.tenant_id == resp.tenant.id
    assert login.role == ROLE_ADMIN
    # 客户管理员权限集合 = 租户层集合，无任何 platform.*
    assert set(login.permissions) == set(TENANT_ADMIN_ROLE_PERMISSION_CODES)
    assert not (set(login.permissions) & set(PLATFORM_PERMISSION_CODES))


async def test_create_customer_rejects_duplicate_account(db_session: AsyncSession):
    """开客户时客户管理员账号已被注册 → 409。"""
    platform, operator = await _seed_platform(db_session)
    # 第一次开客户成功
    await _open_customer(db_session, operator, platform, account="13822220002")
    # 重复账号开第二个客户被拒
    with pytest.raises(AppError) as exc:
        await _open_customer(db_session, operator, platform, account="13822220002")
    assert exc.value.code == "ACCOUNT_EXISTS"


async def test_list_customers_excludes_platform_tenant(db_session: AsyncSession):
    """客户列表只有客户租户，不含平台方自用租户。"""
    platform, operator = await _seed_platform(db_session)
    # 开两个客户
    await _open_customer(db_session, operator, platform, account="13822220003")
    await admin_service.create_customer_tenant(
        db_session,
        operator=operator,
        operator_tenant_id=platform.id,
        payload=CustomerTenantCreateRequest(
            tenant_name="另一家银行", admin_account="13822220004", status="trial"
        ),
    )
    # 列表只有 2 个客户，不含平台租户
    customers = await admin_service.list_customers(db_session)
    assert len(customers) == 2
    assert all(tenant.id != platform.id for tenant in customers)
    names = {tenant.name for tenant in customers}
    assert names == {"测试银行", "另一家银行"}


async def test_suspend_customer_blocks_login_and_protects_platform(db_session: AsyncSession):
    """停用客户租户后其管理员不能登录；平台租户不能被停用。"""
    platform, operator = await _seed_platform(db_session)
    resp = await _open_customer(db_session, operator, platform, account="13822220005")
    # 停用客户租户
    updated = await admin_service.update_customer_status(
        db_session,
        operator=operator,
        operator_tenant_id=platform.id,
        tenant_id=resp.tenant.id,
        status="suspended",
    )
    assert updated.status == "suspended"
    # 停用后客户管理员登录被拒
    with pytest.raises(AppError) as exc:
        await auth_service.login(
            db_session, LoginRequest(account="13822220005", password=resp.admin_password)
        )
    assert exc.value.code == "TENANT_SUSPENDED"
    # 平台租户受保护
    with pytest.raises(AppError) as exc2:
        await admin_service.update_customer_status(
            db_session,
            operator=operator,
            operator_tenant_id=platform.id,
            tenant_id=platform.id,
            status="suspended",
        )
    assert exc2.value.code == "PLATFORM_TENANT_PROTECTED"


async def test_create_platform_accounts_with_split_permissions(db_session: AsyncSession):
    """平台内部建号：开发者只有上传权限，管理员有全平台权限。"""
    platform, operator = await _seed_platform(db_session)
    # 建开发者账号
    dev = await admin_service.create_platform_account(
        db_session,
        operator=operator,
        operator_tenant_id=platform.id,
        payload=PlatformAccountCreateRequest(account="dev@yunqi.com", name="开发小张", role=ROLE_DEVELOPER),
    )
    assert dev.account.role == ROLE_DEVELOPER
    # 开发者权限 = agent.run + platform.market.upload，无客户管理权限
    dev_user = await auth_repo.get_user_by_account(db_session, "dev@yunqi.com")
    dev_perms = await auth_repo.get_user_permissions(db_session, user_id=dev_user.id, tenant_id=platform.id)
    assert dev_perms == set(DEVELOPER_ROLE_PERMISSION_CODES)
    assert "platform.tenant.create" not in dev_perms
    # 建平台内部管理员
    admin = await admin_service.create_platform_account(
        db_session,
        operator=operator,
        operator_tenant_id=platform.id,
        payload=PlatformAccountCreateRequest(account="ops@yunqi.com", name="运营小王", role=ROLE_ADMIN),
    )
    assert admin.account.role == ROLE_ADMIN
    # 平台管理员权限 = 全平台权限集合
    ops_user = await auth_repo.get_user_by_account(db_session, "ops@yunqi.com")
    ops_perms = await auth_repo.get_user_permissions(db_session, user_id=ops_user.id, tenant_id=platform.id)
    assert ops_perms == set(PLATFORM_ADMIN_ROLE_PERMISSION_CODES)
    # 平台账号列表包含两个新账号（成员关系角色正确）
    accounts = await admin_service.list_platform_accounts(db_session)
    roles = {item.account: item.role for item in accounts}
    assert roles.get("dev@yunqi.com") == ROLE_DEVELOPER
    assert roles.get("ops@yunqi.com") == ROLE_ADMIN


async def test_market_view_carries_uploader_identity(db_session: AsyncSession):
    """市场条目视图带上传者署名（开发者显示名 + 登录账号）。"""
    platform, operator = await _seed_platform(db_session)
    # 平台开发者账号
    created = await admin_service.create_platform_account(
        db_session,
        operator=operator,
        operator_tenant_id=platform.id,
        payload=PlatformAccountCreateRequest(account="dev@yunqi.com", name="开发小张", role=ROLE_DEVELOPER),
    )
    dev_user = await auth_repo.get_user_by_account(db_session, "dev@yunqi.com")
    # 开发者上传官方 MCP（直接调 service，模拟 21G-3 收归后的入口）
    item = await mcp_market_service.create_item(
        db_session,
        tenant_id=platform.id,
        user_id=dev_user.id,
        payload=McpMarketItemCreate(
            name="房产估价 MCP",
            description="估价接口",
            transport="streamable-http",
            url="https://mcp.example.com/valuation",
        ),
    )
    # router 视图组装：上传者署名来自用户表
    view = (await _build_views(db_session, [item]))[0]
    assert view.uploader_name == "开发小张"
    assert view.uploader_account == "dev@yunqi.com"


async def test_platform_official_market_visible_to_all_customers(db_session: AsyncSession):
    """阶段 21G-3：平台租户上传的官方 MCP/Skill 全租户可见可下载，客户租户社区内容仍保持隔离。"""
    platform, operator = await _seed_platform(db_session)
    customer = await _open_customer(db_session, operator, platform, account="13822220006")
    # 平台管理员上传官方 MCP
    official_mcp = await mcp_market_service.create_item(
        db_session,
        tenant_id=platform.id,
        user_id=operator.id,
        payload=McpMarketItemCreate(
            name="official-bank-mcp",
            transport="streamable-http",
            url="https://mcp.yunqi.example.com/mcp",
        ),
    )
    # 客户管理员列表能看到平台官方 MCP
    visible = await mcp_market_service.list_items(
        db_session, tenant_id=customer.tenant.id, viewer_id="customer-viewer", is_admin=True
    )
    assert [item.id for item in visible] == [official_mcp.id]
    # 平台管理员上传官方 Skill
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(
            "official-skill/SKILL.md",
            "---\nname: official-skill\ndescription: 官方评估模板\nauthor: 云栖平台\n---\n\n# 官方评估模板\n",
        )
    payload = buffer.getvalue()
    official_skill = await skill_market_service.create_item(
        db_session,
        tenant_id=platform.id,
        user_id=operator.id,
        name="official-skill",
        description="官方 Skill",
        version="1.0.0",
        publisher="云栖平台",
        file_name="official-skill.zip",
        data=payload,
    )
    # 客户管理员市场可见并能下载平台官方 Skill
    skills = await skill_market_service.list_items(
        db_session, tenant_id=customer.tenant.id, viewer_id="customer-viewer", is_admin=True
    )
    assert [item.id for item in skills] == [official_skill.id]
    downloaded_item, downloaded_bytes = await skill_market_service.get_package(
        db_session,
        tenant_id=customer.tenant.id,
        item_id=official_skill.id,
        viewer_id="customer-viewer",
        is_admin=True,
    )
    assert downloaded_item.id == official_skill.id
    assert downloaded_bytes == payload


async def test_account_creation_sends_notice_email(db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch):
    """阶段 28：管理员开客户/建平台账号时自动发送登录邮箱与初始密码通知邮件。"""
    platform, operator = await _seed_platform(db_session)
    sent: list[dict] = []
    # 假装 SMTP 已配置并捕获发信内容
    monkeypatch.setattr("app.core.email.is_email_configured", lambda: True)

    async def fake_send(to_email: str, subject: str, body: str) -> None:
        # 记录发信参数
        sent.append({"to": to_email, "subject": subject, "body": body})

    monkeypatch.setattr("app.core.email.send_email", fake_send)
    # 开客户租户（邮箱管理员 + 指定初始密码）
    resp = await admin_service.create_customer_tenant(
        db_session,
        operator=operator,
        operator_tenant_id=platform.id,
        payload=CustomerTenantCreateRequest(
            tenant_name="通知银行",
            admin_account="bank-admin@test.com",
            admin_password="InitPass123",
            status="active",
        ),
    )
    # 邮件发送成功标记
    assert resp.email_sent is True and resp.email_error == ""
    # 通知邮件发到管理员邮箱且包含登录邮箱与初始密码
    assert sent[0]["to"] == "bank-admin@test.com"
    assert "登录邮箱：bank-admin@test.com" in sent[0]["body"]
    assert "初始密码：InitPass123" in sent[0]["body"]
    assert "通知银行" in sent[0]["body"]
    # 建平台账号同样发通知邮件
    resp2 = await admin_service.create_platform_account(
        db_session,
        operator=operator,
        operator_tenant_id=platform.id,
        payload=PlatformAccountCreateRequest(
            account="ops@test.com", name="运营小王", role=ROLE_ADMIN, password="InitPass456"
        ),
    )
    # 发送成功
    assert resp2.email_sent is True
    # 邮件包含账号、密码与角色
    assert sent[1]["to"] == "ops@test.com"
    assert "初始密码：InitPass456" in sent[1]["body"]
    assert "账号角色：管理员" in sent[1]["body"]


async def test_account_creation_email_failure_does_not_block(db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch):
    """阶段 28：通知邮件发送失败只回执提示，不阻断账号创建。"""
    platform, operator = await _seed_platform(db_session)
    # 模拟发信抛错
    monkeypatch.setattr("app.core.email.is_email_configured", lambda: True)

    async def fail_send(to_email: str, subject: str, body: str) -> None:
        # 模拟 SMTP 异常
        raise RuntimeError("smtp down")

    monkeypatch.setattr("app.core.email.send_email", fail_send)
    # 建号仍应成功，回执标记发送失败原因
    resp = await admin_service.create_platform_account(
        db_session,
        operator=operator,
        operator_tenant_id=platform.id,
        payload=PlatformAccountCreateRequest(
            account="fail-mail@test.com", name="失败测试", role=ROLE_DEVELOPER, password="InitPass789"
        ),
    )
    # 账号已创建
    assert resp.account.account == "fail-mail@test.com"
    # 邮件失败标记与原因
    assert resp.email_sent is False
    assert "smtp down" in resp.email_error


async def test_create_platform_account_user_role(db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch):
    """阶段 28 补充：平台内部账号支持普通用户角色，仅有使用智能体权限，无任何平台管理权限。"""
    # 准备平台租户、管理员与角色
    platform, operator = await _seed_platform(db_session)
    # 桩掉发信，避免真实 SMTP
    monkeypatch.setattr("app.core.email.is_email_configured", lambda: True)

    async def fake_send(to_email: str, subject: str, body: str) -> None:
        # 丢弃发送内容
        return None

    monkeypatch.setattr("app.core.email.send_email", fake_send)
    # 创建角色为「用户」的平台内部账号
    resp = await admin_service.create_platform_account(
        db_session,
        operator=operator,
        operator_tenant_id=platform.id,
        payload=PlatformAccountCreateRequest(account="member@yunqi.com", name="平台成员", role=ROLE_USER),
    )
    # 回执角色为普通用户
    assert resp.account.role == ROLE_USER
    # 查账号并校验权限集合只有使用智能体
    member = await auth_repo.get_user_by_account(db_session, "member@yunqi.com")
    perms = await auth_repo.get_user_permissions(db_session, user_id=member.id, tenant_id=platform.id)
    assert perms == set(USER_ROLE_PERMISSION_CODES)
    # 确认没有任何平台层管理权限
    assert "platform.tenant.create" not in perms
    assert "platform.member.create" not in perms
