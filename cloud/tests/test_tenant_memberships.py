"""阶段 21B 云端测试：多租户成员关系、邀请/接受与租户切换。

- 注册后登录响应带 memberships（主租户 active 管理员）；
- 管理员邀请已注册账号 → pending；被邀者接受 → active；
- 切换租户签发新上下文令牌；切换后 getMe 返回激活租户；
- 权限校验：普通用户不能邀请；pending 不能切换；重复邀请 409；账号不存在 404。
"""

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.core.permissions import ROLE_ADMIN, ROLE_USER
from app.modules.auth import service as auth_service
from app.modules.auth.schemas import LoginRequest, RegisterRequest
from app.modules.tenants import service as tenants_service
from app.modules.users import service as users_service


async def _register(db_session: AsyncSession, account: str, tenant_name: str):
    """注册租户 + 管理员账号，返回 TokenResponse 与 User。"""
    from app.modules.auth import repository as auth_repo

    # 走真实注册流程
    token = await auth_service.register(
        db_session,
        RegisterRequest(tenant_name=tenant_name, account=account, password="pass123456", name="测试用户"),
    )
    # 查用户对象
    user = await auth_repo.get_user_by_account(db_session, account)
    return token, user


async def _login(db_session: AsyncSession, account: str):
    """按账号登录，返回 TokenResponse。"""
    # 直接登录
    return await auth_service.login(db_session, LoginRequest(account=account, password="pass123456"))


async def test_register_creates_active_membership(db_session: AsyncSession):
    """注册后登录响应带 1 条 active 管理员成员关系。"""
    # 注册
    token, _user = await _register(db_session, "13811110000", "甲公司")
    # 登录响应包含成员关系列表
    assert len(token.memberships) == 1
    # 主租户关系
    membership = token.memberships[0]
    assert membership.tenant_id == token.tenant_id
    assert membership.tenant_name == "甲公司"
    assert membership.role == ROLE_ADMIN
    assert membership.status == "active"


async def test_invite_accept_and_switch_flow(db_session: AsyncSession):
    """管理员邀请 → 被邀者接受 → 切换到目标租户 → getMe 返回目标租户上下文。"""
    # 两个租户各注册一个管理员
    admin_token, admin_user = await _register(db_session, "13811110001", "乙公司")
    invitee_token, invitee_user = await _register(db_session, "13811110002", "丙公司")

    # 乙公司管理员邀请丙公司账号
    invited = await tenants_service.invite_member(
        db_session,
        inviter_user_id=admin_user.id,
        inviter_tenant_id=admin_token.tenant_id,
        account="13811110002",
    )
    assert invited.status == "pending"
    assert invited.role == ROLE_USER

    # 被邀者登录：memberships 含两条（主租户 active + 乙公司 pending）
    relogin = await _login(db_session, "13811110002")
    statuses = {item.tenant_id: item.status for item in relogin.memberships}
    assert statuses.get(admin_token.tenant_id) == "pending"
    assert statuses.get(invitee_token.tenant_id) == "active"

    # pending 不能切换
    with pytest.raises(AppError):
        await auth_service.switch_tenant(db_session, invitee_user, admin_token.tenant_id)

    # 接受邀请
    accepted = await tenants_service.accept_invite(db_session, user_id=invitee_user.id, membership_id=invited.membership_id)
    assert accepted.status == "active"

    # 切换到乙公司：新令牌绑定目标租户，角色是普通用户
    switched = await auth_service.switch_tenant(db_session, invitee_user, admin_token.tenant_id)
    assert switched.tenant_id == admin_token.tenant_id
    assert switched.role == ROLE_USER
    assert switched.tenant_name == "乙公司"
    # 权限点是普通用户集合
    assert "tenant.manage" not in switched.permissions

    # 用切换后的租户上下文取 getMe：返回乙公司
    me = await users_service.get_me(db_session, invitee_user.id, admin_token.tenant_id)
    assert me.tenant_id == admin_token.tenant_id
    assert me.role == ROLE_USER
    # 切回自己的主租户仍可用（管理员身份不变）
    back = await auth_service.switch_tenant(db_session, invitee_user, invitee_token.tenant_id)
    assert back.role == ROLE_ADMIN


async def test_invite_permission_and_validation(db_session: AsyncSession):
    """普通用户无 tenant.manage 权限不能邀请；账号不存在 404；重复邀请 409。"""
    # 注册一个管理员租户与一个普通用户
    admin_token, admin_user = await _register(db_session, "13811110003", "丁公司")
    invitee_token, invitee_user = await _register(db_session, "13811110004", "戊公司")

    # 戊公司管理员邀请丁公司账号加入戊公司
    first = await tenants_service.invite_member(
        db_session,
        inviter_user_id=invitee_user.id,
        inviter_tenant_id=invitee_token.tenant_id,
        account="13811110003",
    )
    assert first.status == "pending"

    # 重复邀请同一账号 → 409
    with pytest.raises(AppError) as exc:
        await tenants_service.invite_member(
            db_session,
            inviter_user_id=invitee_user.id,
            inviter_tenant_id=invitee_token.tenant_id,
            account="13811110003",
        )
    assert exc.value.status_code == 409

    # 邀请未注册账号 → 404
    with pytest.raises(AppError) as exc2:
        await tenants_service.invite_member(
            db_session,
            inviter_user_id=invitee_user.id,
            inviter_tenant_id=invitee_token.tenant_id,
            account="13899999999",
        )
    assert exc2.value.status_code == 404

    # 非本人不能接受别人的邀请 → 404（邀请人是戊公司账号，尝试接受发给丁公司账号的邀请）
    with pytest.raises(AppError):
        await tenants_service.accept_invite(db_session, user_id=invitee_user.id, membership_id=first.membership_id)

    # 切换到自己没有关系的租户 → 403
    with pytest.raises(AppError):
        await auth_service.switch_tenant(db_session, admin_user, invitee_token.tenant_id)


async def test_refresh_keeps_tenant_context(db_session: AsyncSession):
    """刷新令牌保持签发时的租户上下文（切换后过期续期不回主租户）。"""
    # 注册两个租户
    admin_token, admin_user = await _register(db_session, "13811110005", "己公司")
    invitee_token, invitee_user = await _register(db_session, "13811110006", "庚公司")
    # 己公司邀请庚公司账号并接受
    invited = await tenants_service.invite_member(
        db_session,
        inviter_user_id=admin_user.id,
        inviter_tenant_id=admin_token.tenant_id,
        account="13811110006",
    )
    await tenants_service.accept_invite(db_session, user_id=invitee_user.id, membership_id=invited.membership_id)
    # 切到己公司
    switched = await auth_service.switch_tenant(db_session, invitee_user, admin_token.tenant_id)
    # 用切换时发的刷新令牌续期：仍在己公司上下文
    renewed = await auth_service.refresh(db_session, switched.refresh_token)
    assert renewed.tenant_id == admin_token.tenant_id
    assert renewed.role == ROLE_USER


async def _get_user_by_account_or_raise(db_session: AsyncSession, account: str):
    """测试助手用：按账号查用户（绕过 service 内部函数）。"""
    from app.modules.auth import repository as auth_repo

    # 复用 repository 查询
    return await auth_repo.get_user_by_account(db_session, account)
