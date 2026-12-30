"""阶段 21B：多租户成员关系业务规则。"""

from datetime import datetime, timezone

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.core.permissions import ROLE_USER
from app.modules.audit import service as audit_service
from app.modules.auth import repository as auth_repo
from app.modules.auth.models import UserRole
# 阶段 45：接受邀请加入租户后同步旧 SaaS 影子身份
from app.modules.saas_bridge import service as saas_bridge_service
from app.modules.tenants import repository as tenants_repo
from app.modules.tenants.schemas import MembershipView


async def build_membership_views(db: AsyncSession, *, user_id: str) -> list[MembershipView]:
    """把用户的成员关系转成视图（带租户名称），登录/切换器共用单一数据来源。"""
    views: list[MembershipView] = []
    # 查用户全部成员关系
    for membership in await tenants_repo.list_memberships_by_user(db, user_id=user_id):
        # 查租户名称
        tenant = await tenants_repo.get_tenant_by_id(db, membership.tenant_id)
        views.append(
            MembershipView(
                tenant_id=membership.tenant_id,
                tenant_name=tenant.name if tenant else "",
                role=membership.role,
                status=membership.status,
                membership_id=membership.id,
            )
        )
    return views


async def _get_membership_or_404(db: AsyncSession, *, user_id: str, membership_id: str):
    """按记录 ID 查成员关系，非本人或不存在统一 404。"""
    # 按主键查记录
    membership = await tenants_repo.get_membership_by_id(db, membership_id)
    # 不存在或不属于当前用户
    if membership is None or membership.user_id != user_id:
        # 统一 404，避免泄露他人记录存在性
        raise AppError("MEMBERSHIP_NOT_FOUND", "成员关系不存在", 404)
    return membership


async def invite_member(db: AsyncSession, *, inviter_user_id: str, inviter_tenant_id: str, account: str):
    """管理员邀请已注册账号加入当前租户（生成 pending 关系）。"""
    # 被邀者必须已注册（不预创建账号，避免邮箱/手机号被陌生人抢占）
    invitee = await auth_repo.get_user_by_account(db, account)
    if invitee is None:
        # 账号不存在，明确提示
        raise AppError("ACCOUNT_NOT_FOUND", "该账号尚未注册，请对方先注册", 404)
    # 已在当前租户有成员关系（pending 或 active）则拒绝重复邀请
    existing = await tenants_repo.get_membership(db, user_id=invitee.id, tenant_id=inviter_tenant_id)
    if existing is not None:
        # 已邀请或已加入
        raise AppError("MEMBERSHIP_EXISTS", "该账号已在当前租户或已收到邀请", 409)
    # 建 pending 成员关系，默认普通用户角色
    membership = await tenants_repo.create_membership(
        db,
        user_id=invitee.id,
        tenant_id=inviter_tenant_id,
        role=ROLE_USER,
        status="pending",
        invited_by=inviter_user_id,
    )
    # 写审计（记被邀账号脱敏信息）
    await audit_service.record(
        db,
        action="tenant.invite",
        tenant_id=inviter_tenant_id,
        user_id=inviter_user_id,
        detail={"membership_id": membership.id, "invitee_id": invitee.id},
    )
    # 返回新关系视图（按被邀者视角构建单条）
    tenant = await tenants_repo.get_tenant_by_id(db, inviter_tenant_id)
    return MembershipView(
        tenant_id=inviter_tenant_id,
        tenant_name=tenant.name if tenant else "",
        role=membership.role,
        status=membership.status,
        membership_id=membership.id,
    )


async def accept_invite(db: AsyncSession, *, user_id: str, membership_id: str) -> MembershipView:
    """接受邀请：pending 关系转 active，并在目标租户建立角色绑定。"""
    # 查本人的关系记录
    membership = await _get_membership_or_404(db, user_id=user_id, membership_id=membership_id)
    # 只有 pending 才能接受
    if membership.status != "pending":
        # 已加入或非法状态
        raise AppError("MEMBERSHIP_NOT_PENDING", "该邀请已处理", 409)
    # 目标租户的固定角色记录（注册租户时已预建）
    target_role = await auth_repo.get_role_by_name(db, tenant_id=membership.tenant_id, name=membership.role)
    if target_role is None:
        # 目标租户角色缺失（数据异常）
        raise AppError("ROLE_NOT_FOUND", "目标租户角色不存在", 500)
    # 建立用户-角色绑定（幂等：重复接受前已被状态校验拦住）
    db.add(UserRole(user_id=membership.user_id, role_id=target_role.id))
    # 转 active 并记录加入时间
    membership.status = "active"
    membership.joined_at = datetime.now(timezone.utc)
    # 阶段 45：新加入租户的成员同步为旧 SaaS 影子身份（失败不阻断加入）
    await saas_bridge_service.notify_identity_changed(
        db, tenant_id=membership.tenant_id, user_id=membership.user_id
    )
    # 写审计
    await audit_service.record(
        db,
        action="tenant.join",
        tenant_id=membership.tenant_id,
        user_id=user_id,
        detail={"membership_id": membership.id},
    )
    # 返回最新视图
    tenant = await tenants_repo.get_tenant_by_id(db, membership.tenant_id)
    return MembershipView(
        tenant_id=membership.tenant_id,
        tenant_name=tenant.name if tenant else "",
        role=membership.role,
        status=membership.status,
        membership_id=membership.id,
    )


async def list_tenant_members(db: AsyncSession, *, tenant_id: str) -> list[MembershipView]:
    """管理员视角：列出租户全部成员关系（含 pending）。"""
    views: list[MembershipView] = []
    # 遍历租户全部关系
    for membership in await tenants_repo.list_memberships_by_tenant(db, tenant_id=tenant_id):
        # 补租户名称（管理员视角固定当前租户）
        tenant = await tenants_repo.get_tenant_by_id(db, membership.tenant_id)
        views.append(
            MembershipView(
                tenant_id=membership.tenant_id,
                tenant_name=tenant.name if tenant else "",
                role=membership.role,
                status=membership.status,
                membership_id=membership.id,
            )
        )
    return views
