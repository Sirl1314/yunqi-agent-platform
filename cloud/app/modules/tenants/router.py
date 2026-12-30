"""阶段 21B：多租户成员关系与切换路由。"""

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_claims, get_db, require_permission
from app.core.errors import AppError
from app.core.permissions import Permissions
from app.modules.auth import repository as auth_repo
from app.modules.auth import service as auth_service
from app.modules.tenants import service as tenants_service
from app.modules.tenants.schemas import AcceptInviteRequest, InviteMemberRequest, SwitchTenantRequest

router = APIRouter(prefix="/tenants", tags=["tenants"])


@router.get("/ping")
async def ping() -> dict:
    return {"module": "tenants", "status": "ok"}


@router.post("/invitations")
async def invite_member(
    payload: InviteMemberRequest,
    claims: dict = Depends(require_permission(Permissions.TENANT_MANAGE)),
    db: AsyncSession = Depends(get_db),
):
    """管理员邀请已注册账号加入当前租户。"""
    # 从 claims 取当前用户与激活租户
    return await tenants_service.invite_member(
        db,
        inviter_user_id=claims["sub"],
        inviter_tenant_id=claims.get("tenant_id", ""),
        account=payload.account.strip(),
    )


@router.get("/memberships")
async def list_tenant_members(
    claims: dict = Depends(require_permission(Permissions.TENANT_MANAGE)),
    db: AsyncSession = Depends(get_db),
):
    """管理员：列出当前租户全部成员（含待接受邀请）。"""
    # 按激活租户查成员
    return await tenants_service.list_tenant_members(db, tenant_id=claims.get("tenant_id", ""))


@router.post("/memberships/accept")
async def accept_invite(
    payload: AcceptInviteRequest,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
):
    """当前用户接受对自己的租户邀请。"""
    # 按记录 ID 接受，服务内校验归属
    return await tenants_service.accept_invite(db, user_id=claims["sub"], membership_id=payload.membership_id)


@router.post("/switch")
async def switch_tenant(
    payload: SwitchTenantRequest,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
):
    """切换激活租户：校验 active 成员关系后签发新租户上下文令牌。"""
    # 查用户对象
    user = await auth_repo.get_user_by_id(db, claims["sub"])
    if user is None:
        # 用户不存在
        raise AppError("USER_NOT_FOUND", "用户不存在", 404)
    # 切到目标租户（服务内校验成员关系）
    return await auth_service.switch_tenant(db, user, payload.tenant_id)
