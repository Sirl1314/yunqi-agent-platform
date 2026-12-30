"""阶段 80 云端测试：组织管理软删除（客户租户 + 平台内部账号）。

覆盖：
- 客户软删除需输入客户名称二次确认，名称不一致被拒；删除后默认列表隐藏、include_deleted 可见；
- 删除后客户管理员登录被拒，已删除客户不能再直接改状态；
- 平台租户禁止删除；恢复后回到正式状态且管理员可重新登录；
- 平台账号停用/恢复/删除/恢复全链路，登录态随状态变化；
- 自保护：不能停用/删除当前登录账号；最后管理员保护：不能停用/删除最后一个可用平台管理员。
"""

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.core.permissions import ROLE_ADMIN, ROLE_DEVELOPER
from app.modules.admin import service as admin_service
from app.modules.admin.schemas import (
    CustomerTenantCreateRequest,
    PlatformAccountCreateRequest,
    TenantDeleteRequest,
)
from app.modules.auth import repository as auth_repo
from app.modules.auth import service as auth_service
from app.modules.auth.schemas import LoginRequest
from app.modules.tenants.models import Tenant
from app.modules.users.models import User

# 复用平台管理员测试的种子助手，避免重复造平台租户与角色
from tests.test_platform_admin import _open_customer, _seed_platform


async def test_soft_delete_customer_requires_name_confirmation(db_session: AsyncSession):
    """软删除客户：输入名称不一致被拒；名称一致才写入删除时间并默认列表隐藏。"""
    platform, operator = await _seed_platform(db_session)
    # 开一个客户租户
    resp = await _open_customer(db_session, operator, platform, account="13833330001")
    tenant_id = resp.tenant.id
    # 名称不一致 → 拒绝且不产生删除时间
    with pytest.raises(AppError) as exc:
        await admin_service.delete_customer_tenant(
            db_session,
            operator=operator,
            operator_tenant_id=platform.id,
            tenant_id=tenant_id,
            confirm_name="错名称",
        )
    assert exc.value.code == "TENANT_CONFIRM_MISMATCH"
    # 默认列表仍能看到未删除客户
    visible = await admin_service.list_customers(db_session)
    assert [item.id for item in visible] == [tenant_id]
    # 输入正确客户名称 → 软删除成功
    deleted = await admin_service.delete_customer_tenant(
        db_session,
        operator=operator,
        operator_tenant_id=platform.id,
        tenant_id=tenant_id,
        confirm_name="测试银行",
    )
    # 软删除标记置位且状态同步为停用
    assert deleted.deleted_at is not None
    assert deleted.status == "suspended"
    # 默认列表隐藏已删除客户
    assert await admin_service.list_customers(db_session) == []
    # 显式查看已删除时返回该客户
    all_customers = await admin_service.list_customers(db_session, include_deleted=True)
    assert [item.id for item in all_customers] == [tenant_id]
    assert all_customers[0].deleted_at is not None


async def test_soft_deleted_customer_blocks_login_and_status_change(db_session: AsyncSession):
    """已删除客户：管理员登录被拒，不能直接改状态，平台租户禁止删除。"""
    platform, operator = await _seed_platform(db_session)
    resp = await _open_customer(db_session, operator, platform, account="13833330002")
    await admin_service.delete_customer_tenant(
        db_session,
        operator=operator,
        operator_tenant_id=platform.id,
        tenant_id=resp.tenant.id,
        confirm_name="测试银行",
    )
    # 删除后客户管理员登录被拒（复用停用拦截）
    with pytest.raises(AppError) as exc:
        await auth_service.login(db_session, LoginRequest(account="13833330002", password=resp.admin_password))
    assert exc.value.code == "TENANT_SUSPENDED"
    # 已删除客户不能再直接改状态，必须走恢复
    with pytest.raises(AppError) as exc2:
        await admin_service.update_customer_status(
            db_session,
            operator=operator,
            operator_tenant_id=platform.id,
            tenant_id=resp.tenant.id,
            status="active",
        )
    assert exc2.value.code == "TENANT_DELETED"
    # 平台租户禁止删除
    with pytest.raises(AppError) as exc3:
        await admin_service.delete_customer_tenant(
            db_session,
            operator=operator,
            operator_tenant_id=platform.id,
            tenant_id=platform.id,
            confirm_name=platform.name,
        )
    assert exc3.value.code == "PLATFORM_TENANT_PROTECTED"


async def test_restore_customer_returns_active_and_allows_login(db_session: AsyncSession):
    """恢复已删除客户：回到正式状态、列表重新可见、管理员可重新登录；未删除客户恢复被拒。"""
    platform, operator = await _seed_platform(db_session)
    resp = await _open_customer(db_session, operator, platform, account="13833330003")
    # 未删除时调用恢复被拒
    with pytest.raises(AppError) as exc:
        await admin_service.restore_customer_tenant(
            db_session, operator=operator, operator_tenant_id=platform.id, tenant_id=resp.tenant.id
        )
    assert exc.value.code == "TENANT_NOT_DELETED"
    # 先删除再恢复
    await admin_service.delete_customer_tenant(
        db_session,
        operator=operator,
        operator_tenant_id=platform.id,
        tenant_id=resp.tenant.id,
        confirm_name="测试银行",
    )
    restored = await admin_service.restore_customer_tenant(
        db_session, operator=operator, operator_tenant_id=platform.id, tenant_id=resp.tenant.id
    )
    # 恢复后删除时间清空且状态为正式
    assert restored.deleted_at is None
    assert restored.status == "active"
    # 默认列表重新可见
    assert [item.id for item in await admin_service.list_customers(db_session)] == [resp.tenant.id]
    # 客户管理员可重新登录
    login = await auth_service.login(db_session, LoginRequest(account="13833330003", password=resp.admin_password))
    assert login.tenant_id == resp.tenant.id


async def test_platform_account_status_and_soft_delete_lifecycle(db_session: AsyncSession):
    """平台账号：停用后登录被拒、恢复后可登录；软删除默认隐藏、恢复后可用。"""
    platform, operator = await _seed_platform(db_session)
    # 建一个平台开发者账号
    created = await admin_service.create_platform_account(
        db_session,
        operator=operator,
        operator_tenant_id=platform.id,
        payload=PlatformAccountCreateRequest(account="dev80@yunqi.com", name="开发小张", role=ROLE_DEVELOPER),
    )
    dev_id = created.account.user_id
    dev_password = created.password
    # 停用开发者账号
    suspended = await admin_service.update_platform_account_status(
        db_session,
        operator=operator,
        operator_tenant_id=platform.id,
        user_id=dev_id,
        status="suspended",
    )
    assert suspended.status == "suspended"
    # 停用后开发者登录被拒
    with pytest.raises(AppError) as exc:
        await auth_service.login(db_session, LoginRequest(account="dev80@yunqi.com", password=dev_password))
    assert exc.value.code == "ACCOUNT_DISABLED"
    # 恢复开发者账号
    active = await admin_service.update_platform_account_status(
        db_session,
        operator=operator,
        operator_tenant_id=platform.id,
        user_id=dev_id,
        status="active",
    )
    assert active.status == "active"
    # 恢复后可登录
    login = await auth_service.login(db_session, LoginRequest(account="dev80@yunqi.com", password=dev_password))
    assert login.user_id == dev_id
    # 软删除开发者账号
    deleted = await admin_service.delete_platform_account(
        db_session, operator=operator, operator_tenant_id=platform.id, user_id=dev_id
    )
    assert deleted.deleted_at is not None
    assert deleted.status == "suspended"
    # 默认列表隐藏已删除账号，显式查看时可见
    default_accounts = await admin_service.list_platform_accounts(db_session)
    assert all(item.user_id != dev_id for item in default_accounts)
    all_accounts = await admin_service.list_platform_accounts(db_session, include_deleted=True)
    assert any(item.user_id == dev_id and item.deleted_at is not None for item in all_accounts)
    # 已删除账号不能直接切停用/恢复状态，必须先走恢复
    with pytest.raises(AppError) as exc2:
        await admin_service.update_platform_account_status(
            db_session,
            operator=operator,
            operator_tenant_id=platform.id,
            user_id=dev_id,
            status="active",
        )
    assert exc2.value.code == "ACCOUNT_DELETED"
    # 删除后登录被拒
    with pytest.raises(AppError) as exc3:
        await auth_service.login(db_session, LoginRequest(account="dev80@yunqi.com", password=dev_password))
    assert exc3.value.code == "ACCOUNT_DISABLED"
    # 恢复已删除账号后可重新登录
    restored = await admin_service.restore_platform_account(
        db_session, operator=operator, operator_tenant_id=platform.id, user_id=dev_id
    )
    assert restored.deleted_at is None
    assert restored.status == "active"
    login2 = await auth_service.login(db_session, LoginRequest(account="dev80@yunqi.com", password=dev_password))
    assert login2.user_id == dev_id
    # 未删除账号调用恢复被拒
    with pytest.raises(AppError) as exc4:
        await admin_service.restore_platform_account(
            db_session, operator=operator, operator_tenant_id=platform.id, user_id=dev_id
        )
    assert exc4.value.code == "ACCOUNT_NOT_DELETED"


async def test_platform_account_self_protection(db_session: AsyncSession):
    """自保护：当前登录账号不能停用、不能删除。"""
    platform, operator = await _seed_platform(db_session)
    # 停用自己 → 拒绝
    with pytest.raises(AppError) as exc:
        await admin_service.update_platform_account_status(
            db_session,
            operator=operator,
            operator_tenant_id=platform.id,
            user_id=operator.id,
            status="suspended",
        )
    assert exc.value.code == "ACCOUNT_SELF_PROTECTED"
    # 删除自己 → 拒绝
    with pytest.raises(AppError) as exc2:
        await admin_service.delete_platform_account(
            db_session, operator=operator, operator_tenant_id=platform.id, user_id=operator.id
        )
    assert exc2.value.code == "ACCOUNT_SELF_PROTECTED"


async def test_last_platform_admin_protection(db_session: AsyncSession):
    """最后管理员保护：用非管理员操作者去停用/删除唯一可用管理员时被拒。"""
    platform, operator = await _seed_platform(db_session)
    # 建一个开发者账号作为操作者（非管理员，不命中自保护校验）
    dev = await admin_service.create_platform_account(
        db_session,
        operator=operator,
        operator_tenant_id=platform.id,
        payload=PlatformAccountCreateRequest(account="dev-last@yunqi.com", name="开发操作者", role=ROLE_DEVELOPER),
    )
    # 取出开发者用户模型作为操作者
    dev_user = await auth_repo.get_user_by_id(db_session, dev.account.user_id)
    assert isinstance(dev_user, User)
    # 唯一可用管理员是 operator，停用应被拒
    with pytest.raises(AppError) as exc:
        await admin_service.update_platform_account_status(
            db_session,
            operator=dev_user,
            operator_tenant_id=platform.id,
            user_id=operator.id,
            status="suspended",
        )
    assert exc.value.code == "LAST_ADMIN_PROTECTED"
    # 删除唯一可用管理员同样被拒
    with pytest.raises(AppError) as exc2:
        await admin_service.delete_platform_account(
            db_session, operator=dev_user, operator_tenant_id=platform.id, user_id=operator.id
        )
    assert exc2.value.code == "LAST_ADMIN_PROTECTED"
    # 再建一个管理员后，原管理员就不是最后一个，可以正常停用
    await admin_service.create_platform_account(
        db_session,
        operator=operator,
        operator_tenant_id=platform.id,
        payload=PlatformAccountCreateRequest(account="admin2@yunqi.com", name="第二管理员", role=ROLE_ADMIN),
    )
    changed = await admin_service.update_platform_account_status(
        db_session,
        operator=dev_user,
        operator_tenant_id=platform.id,
        user_id=operator.id,
        status="suspended",
    )
    assert changed.status == "suspended"


async def test_router_soft_delete_endpoints_registered():
    """路由层：新增的软删除与状态接口已注册到 /admin 前缀下。"""
    from app.modules.admin.router import router

    # 收集全部路由 (方法, 路径)
    routes = {(method, route.path) for route in router.routes for method in getattr(route, "methods", set())}
    # 客户删除/恢复
    assert ("DELETE", "/admin/tenants/{tenant_id}") in routes
    assert ("POST", "/admin/tenants/{tenant_id}/restore") in routes
    # 平台账号状态/删除/恢复
    assert ("PATCH", "/admin/accounts/{user_id}/status") in routes
    assert ("DELETE", "/admin/accounts/{user_id}") in routes
    assert ("POST", "/admin/accounts/{user_id}/restore") in routes
    # 请求模型可用：删除客户确认名称模型存在
    assert TenantDeleteRequest(confirm_name="测试银行").confirm_name == "测试银行"
    # 复用现有种子类型确保测试助手导入有效（占位避免 unused import 警告）
    assert CustomerTenantCreateRequest(tenant_name="x", admin_account="a@b.com").tenant_name == "x"
    # 复用 Tenant 类型确保模型导入有效
    assert Tenant.__tablename__ == "tenants"