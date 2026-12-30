"""audit 路由：审计日志查询，需查看审计权限。"""

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_db, require_permission
from app.core.permissions import Permissions
from app.modules.audit import service
from app.modules.audit.schemas import AuditLogView

router = APIRouter(prefix="/audit", tags=["audit"])


@router.get("/ping")
async def ping() -> dict:
    return {"module": "audit", "status": "ok"}


@router.get("/verify")
async def verify_audit_chain(
    db: AsyncSession = Depends(get_db),
    claims: dict = Depends(require_permission(Permissions.AUDIT_VIEW)),
) -> dict:
    # 校验当前租户的审计哈希链完整性
    return await service.verify_chain(db, tenant_id=claims.get("tenant_id"))


@router.get("", response_model=list[AuditLogView])
async def list_logs(
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    db: AsyncSession = Depends(get_db),
    claims: dict = Depends(require_permission(Permissions.AUDIT_VIEW)),
) -> list[AuditLogView]:
    # 审计列表需查看审计权限，只返回当前租户的记录
    return await service.list_logs(
        db, tenant_id=claims.get("tenant_id"), limit=limit, offset=offset
    )
