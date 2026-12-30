"""企业治理路由：仅管理员（审计查看权限）可访问，全部按当前租户隔离。"""

from fastapi import APIRouter, Depends, Query
from fastapi.responses import Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_db, require_permission
from app.core.errors import AppError
from app.core.permissions import Permissions
from app.modules.governance import service
from app.modules.governance.schemas import (
    GovernanceOverviewView,
    GovernancePolicyUpdate,
    GovernancePolicyView,
    RetentionSummaryView,
)

router = APIRouter(prefix="/governance", tags=["governance"])


def _require_tenant(claims: dict) -> str:
    """从 token claims 取租户 ID，没有租户信息直接 403。"""
    tenant_id = claims.get("tenant_id")
    if not tenant_id:
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户", 403)
    return tenant_id


@router.get("/ping")
async def ping() -> dict:
    """模块健康检查。"""
    return {"module": "governance", "status": "ok"}


@router.get("/policy", response_model=GovernancePolicyView)
async def get_policy(
    db: AsyncSession = Depends(get_db),
    claims: dict = Depends(require_permission(Permissions.AUDIT_VIEW)),
) -> GovernancePolicyView:
    """查询当前租户治理策略。"""
    return await service.get_policy_view(db, tenant_id=_require_tenant(claims))


@router.put("/policy", response_model=GovernancePolicyView)
async def update_policy(
    body: GovernancePolicyUpdate,
    db: AsyncSession = Depends(get_db),
    claims: dict = Depends(require_permission(Permissions.AUDIT_VIEW)),
) -> GovernancePolicyView:
    """更新当前租户治理策略并写入审计。"""
    return await service.update_policy(
        db,
        tenant_id=_require_tenant(claims),
        user_id=str(claims.get("sub") or "") or None,
        payload=body,
    )


@router.get("/overview", response_model=GovernanceOverviewView)
async def get_overview(
    db: AsyncSession = Depends(get_db),
    claims: dict = Depends(require_permission(Permissions.AUDIT_VIEW)),
) -> GovernanceOverviewView:
    """治理总览：策略、成本告警与审计留存摘要。"""
    return await service.get_overview(db, tenant_id=_require_tenant(claims))


@router.get("/retention", response_model=RetentionSummaryView)
async def get_retention(
    db: AsyncSession = Depends(get_db),
    claims: dict = Depends(require_permission(Permissions.AUDIT_VIEW)),
) -> RetentionSummaryView:
    """审计留存摘要（过期数量，不破坏哈希链）。"""
    return await service.get_retention_summary(db, tenant_id=_require_tenant(claims))


@router.get("/audit/export")
async def export_audit(
    fmt: str = Query(default="csv", alias="format", pattern="^(csv|jsonl)$"),
    db: AsyncSession = Depends(get_db),
    claims: dict = Depends(require_permission(Permissions.AUDIT_VIEW)),
) -> Response:
    """导出当前租户审计日志（响应体为 CSV 或 JSONL，强制脱敏）。"""
    tenant_id = _require_tenant(claims)
    content, filename, _, _, media_type = await service.export_audit_logs(
        db, tenant_id=tenant_id, user_id=str(claims.get("sub") or "") or None, fmt=fmt
    )
    return Response(
        content=content.encode("utf-8"),
        media_type=media_type,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )