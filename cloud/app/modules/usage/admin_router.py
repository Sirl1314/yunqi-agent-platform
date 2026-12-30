"""平台总管理员 Token 发放路由：可选对象、发放与发放历史。"""

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_db, require_permission
from app.core.errors import AppError
from app.core.permissions import Permissions
from app.modules.usage import service as usage_service
from app.modules.usage.schemas import (
    TokenGrantBatchView,
    TokenGrantRecipientsView,
    TokenGrantRequest,
    TokenGrantResult,
)

router = APIRouter(prefix="/admin/tokens", tags=["admin-tokens"])


def _tenant_id(claims: dict) -> str:
    """取操作人激活租户 ID。"""
    # 读取 tenant_id
    tenant_id = claims.get("tenant_id")
    # 校验存在
    if not tenant_id:
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户", 403)
    # 返回字符串
    return str(tenant_id)


@router.get("/recipients", response_model=TokenGrantRecipientsView)
async def list_recipients(
    claims: dict = Depends(require_permission(Permissions.PLATFORM_TOKEN_GRANT)),
    db: AsyncSession = Depends(get_db),
) -> TokenGrantRecipientsView:
    """平台总管理员：列出可发放 Token 的租户与用户。"""
    # 调服务层
    return await usage_service.list_grant_recipients(db)


@router.post("/grant", response_model=TokenGrantResult)
async def grant_tokens(
    payload: TokenGrantRequest,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_TOKEN_GRANT)),
    db: AsyncSession = Depends(get_db),
) -> TokenGrantResult:
    """平台总管理员：给全平台 / 指定租户 / 指定用户追加发放 Token。"""
    # 调服务层执行发放
    return await usage_service.admin_grant_tokens(
        db,
        operator_id=str(claims["sub"]),
        operator_tenant_id=_tenant_id(claims),
        scope=payload.scope,
        tenant_id=payload.tenant_id,
        user_id=payload.user_id,
        amount=payload.amount,
        reason=payload.reason,
    )


@router.get("/grants", response_model=list[TokenGrantBatchView])
async def list_grants(
    claims: dict = Depends(require_permission(Permissions.PLATFORM_TOKEN_GRANT)),
    db: AsyncSession = Depends(get_db),
    limit: int = Query(default=50, ge=1, le=200),
) -> list[TokenGrantBatchView]:
    """平台总管理员：查看 Token 发放历史批次。"""
    # 调服务层
    return await usage_service.list_grant_batches(db, limit=limit)