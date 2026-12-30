"""阶段 21G：admin 路由——平台层客户管理、客户状态与平台内部账号。"""

from typing import Any

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_db, require_permission
from app.core.errors import AppError
from app.core.permissions import Permissions
from app.modules.admin import service as admin_service
from app.modules.admin.schemas import (
    CreateCustomerTenantResponse,
    CreatePlatformAccountResponse,
    CustomerTenantCreateRequest,
    PlatformAccountCreateRequest,
    PlatformAccountStatusUpdateRequest,
    PlatformAccountView,
    TenantDeleteRequest,
    TenantStatusUpdateRequest,
    TenantView,
)
from app.modules.auth import repository as auth_repo

router = APIRouter(prefix="/admin", tags=["admin"])


@router.get("/ping")
async def ping() -> dict:
    return {"module": "admin", "status": "ok"}


def _operator_tenant_id(claims: dict[str, Any]) -> str:
    """从 claims 取操作者激活租户（平台操作必须以平台租户为激活上下文）。"""
    # 平台操作审计落在激活租户
    tenant_id = claims.get("tenant_id")
    if not tenant_id:
        # 未绑定租户上下文拒绝
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户", 403)
    return str(tenant_id)


@router.get("/tenants", response_model=list[TenantView])
async def list_customers(
    include_deleted: bool = False,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_TENANT_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> list[TenantView]:
    """平台管理员：列出客户租户（默认隐藏已删除，include_deleted=true 时包含已删除）。"""
    return await admin_service.list_customers(db, include_deleted=include_deleted)


@router.post("/tenants", response_model=CreateCustomerTenantResponse, status_code=201)
async def create_customer(
    payload: CustomerTenantCreateRequest,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_TENANT_CREATE)),
    db: AsyncSession = Depends(get_db),
) -> CreateCustomerTenantResponse:
    """平台管理员：开客户租户 + 建客户管理员（返回一次性初始密码）。"""
    # 查操作者用户对象
    operator = await auth_repo.get_user_by_id(db, claims["sub"])
    if operator is None:
        raise AppError("USER_NOT_FOUND", "用户不存在", 404)
    return await admin_service.create_customer_tenant(
        db, operator=operator, operator_tenant_id=_operator_tenant_id(claims), payload=payload
    )


@router.patch("/tenants/{tenant_id}/status", response_model=TenantView)
async def update_customer_status(
    tenant_id: str,
    payload: TenantStatusUpdateRequest,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_TENANT_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> TenantView:
    """平台管理员：修改客户租户状态（suspended 停用后全员禁止登录调用）。"""
    operator = await auth_repo.get_user_by_id(db, claims["sub"])
    if operator is None:
        raise AppError("USER_NOT_FOUND", "用户不存在", 404)
    return await admin_service.update_customer_status(
        db,
        operator=operator,
        operator_tenant_id=_operator_tenant_id(claims),
        tenant_id=tenant_id,
        status=payload.status,
    )


@router.delete("/tenants/{tenant_id}", response_model=TenantView)
async def delete_customer(
    tenant_id: str,
    payload: TenantDeleteRequest,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_TENANT_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> TenantView:
    """平台管理员：软删除客户租户（需输入客户名称二次确认，平台租户禁止删除）。"""
    # 查操作者用户对象
    operator = await auth_repo.get_user_by_id(db, claims["sub"])
    if operator is None:
        raise AppError("USER_NOT_FOUND", "用户不存在", 404)
    return await admin_service.delete_customer_tenant(
        db,
        operator=operator,
        operator_tenant_id=_operator_tenant_id(claims),
        tenant_id=tenant_id,
        confirm_name=payload.confirm_name,
    )


@router.post("/tenants/{tenant_id}/restore", response_model=TenantView)
async def restore_customer(
    tenant_id: str,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_TENANT_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> TenantView:
    """平台管理员：恢复已软删除的客户租户。"""
    # 查操作者用户对象
    operator = await auth_repo.get_user_by_id(db, claims["sub"])
    if operator is None:
        raise AppError("USER_NOT_FOUND", "用户不存在", 404)
    return await admin_service.restore_customer_tenant(
        db, operator=operator, operator_tenant_id=_operator_tenant_id(claims), tenant_id=tenant_id
    )


@router.post("/accounts", response_model=CreatePlatformAccountResponse, status_code=201)
async def create_platform_account(
    payload: PlatformAccountCreateRequest,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_MEMBER_CREATE)),
    db: AsyncSession = Depends(get_db),
) -> CreatePlatformAccountResponse:
    """平台管理员：建平台内部账号（管理员 / 开发者 / 用户，返回一次性初始密码）。"""
    operator = await auth_repo.get_user_by_id(db, claims["sub"])
    if operator is None:
        raise AppError("USER_NOT_FOUND", "用户不存在", 404)
    return await admin_service.create_platform_account(
        db, operator=operator, operator_tenant_id=_operator_tenant_id(claims), payload=payload
    )


@router.get("/accounts", response_model=list[PlatformAccountView])
async def list_platform_accounts(
    include_deleted: bool = False,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_MEMBER_CREATE)),
    db: AsyncSession = Depends(get_db),
) -> list[PlatformAccountView]:
    """平台管理员：列出平台租户内部账号（默认隐藏已删除，include_deleted=true 时包含已删除）。"""
    return await admin_service.list_platform_accounts(db, include_deleted=include_deleted)


@router.patch("/accounts/{user_id}/status", response_model=PlatformAccountView)
async def update_platform_account_status(
    user_id: str,
    payload: PlatformAccountStatusUpdateRequest,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_MEMBER_CREATE)),
    db: AsyncSession = Depends(get_db),
) -> PlatformAccountView:
    """平台管理员：停用/恢复平台内部账号（不能停用当前账号与最后一个平台管理员）。"""
    # 查操作者用户对象
    operator = await auth_repo.get_user_by_id(db, claims["sub"])
    if operator is None:
        raise AppError("USER_NOT_FOUND", "用户不存在", 404)
    return await admin_service.update_platform_account_status(
        db,
        operator=operator,
        operator_tenant_id=_operator_tenant_id(claims),
        user_id=user_id,
        status=payload.status,
    )


@router.delete("/accounts/{user_id}", response_model=PlatformAccountView)
async def delete_platform_account(
    user_id: str,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_MEMBER_CREATE)),
    db: AsyncSession = Depends(get_db),
) -> PlatformAccountView:
    """平台管理员：软删除平台内部账号（不能删除当前账号与最后一个平台管理员）。"""
    # 查操作者用户对象
    operator = await auth_repo.get_user_by_id(db, claims["sub"])
    if operator is None:
        raise AppError("USER_NOT_FOUND", "用户不存在", 404)
    return await admin_service.delete_platform_account(
        db, operator=operator, operator_tenant_id=_operator_tenant_id(claims), user_id=user_id
    )


@router.post("/accounts/{user_id}/restore", response_model=PlatformAccountView)
async def restore_platform_account(
    user_id: str,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_MEMBER_CREATE)),
    db: AsyncSession = Depends(get_db),
) -> PlatformAccountView:
    """平台管理员：恢复已软删除的平台内部账号。"""
    # 查操作者用户对象
    operator = await auth_repo.get_user_by_id(db, claims["sub"])
    if operator is None:
        raise AppError("USER_NOT_FOUND", "用户不存在", 404)
    return await admin_service.restore_platform_account(
        db, operator=operator, operator_tenant_id=_operator_tenant_id(claims), user_id=user_id
    )
