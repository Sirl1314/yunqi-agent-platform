"""阶段 42：云端集中评测报表路由。"""

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_db, require_permission
from app.core.errors import AppError
from app.core.permissions import Permissions
from app.modules.eval_reports import service
from app.modules.eval_reports.schemas import EvalReportSyncRequest, EvalReportView

router = APIRouter(prefix="/eval-reports", tags=["eval_reports"])


def _require_tenant(claims: dict) -> str:
    """从 token 取租户 ID，缺失直接 403。"""
    tenant_id = claims.get("tenant_id")
    # 缺少租户说明令牌异常
    if not tenant_id:
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户", 403)
    return str(tenant_id)


def _require_user(claims: dict) -> str:
    """从 token 取账号 ID，缺失直接 403。"""
    user_id = claims.get("sub")
    # 缺少账号说明令牌异常
    if not user_id:
        raise AppError("USER_REQUIRED", "当前账号信息不完整", 403)
    return str(user_id)


@router.get("/ping")
async def ping() -> dict:
    """模块健康检查。"""
    return {"module": "eval_reports", "status": "ok"}


@router.post("/sync", response_model=EvalReportView)
async def sync_report(
    payload: EvalReportSyncRequest,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_AUDIT_VIEW)),
    db: AsyncSession = Depends(get_db),
) -> EvalReportView:
    """同步当前账号的一条评测/质量报表快照（仅平台最高管理员，与桌面评测面板权限一致）。"""
    return await service.sync_snapshot(
        db,
        tenant_id=_require_tenant(claims),
        user_id=_require_user(claims),
        payload=payload,
    )


@router.get("/mine", response_model=list[EvalReportView])
async def list_my_reports(
    limit: int = Query(default=50, ge=1, le=200),
    claims: dict = Depends(require_permission(Permissions.PLATFORM_AUDIT_VIEW)),
    db: AsyncSession = Depends(get_db),
) -> list[EvalReportView]:
    """跨设备拉取当前账号自己的报表快照（仅平台最高管理员，与桌面评测面板权限一致）。"""
    return await service.list_mine(
        db,
        tenant_id=_require_tenant(claims),
        user_id=_require_user(claims),
        limit=limit,
    )


@router.get("/tenant", response_model=list[EvalReportView])
async def list_tenant_reports(
    limit: int = Query(default=100, ge=1, le=300),
    claims: dict = Depends(require_permission(Permissions.AUDIT_VIEW)),
    db: AsyncSession = Depends(get_db),
) -> list[EvalReportView]:
    """租户管理员查看本租户所有账号报表快照。"""
    return await service.list_tenant(
        db,
        tenant_id=_require_tenant(claims),
        limit=limit,
    )


@router.get("/platform", response_model=list[EvalReportView])
async def list_platform_reports(
    tenant_id: str | None = Query(default=None),
    limit: int = Query(default=200, ge=1, le=500),
    claims: dict = Depends(require_permission(Permissions.PLATFORM_AUDIT_VIEW)),
    db: AsyncSession = Depends(get_db),
) -> list[EvalReportView]:
    """平台管理员跨租户查看报表快照（只读，带租户名称）。"""
    # claims 由权限依赖校验，平台权限下允许跨租户
    _ = claims
    return await service.list_platform(db, tenant_id=tenant_id, limit=limit)