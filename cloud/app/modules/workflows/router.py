"""阶段 47 / Stage C：报告质检归因工作流路由（登录用户接口 + MCP 服务身份接口）。"""

from __future__ import annotations

from fastapi import APIRouter, Depends, Header
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_claims, get_db, require_permission
from app.core.errors import AppError
from app.core.permissions import Permissions
from app.modules.training.router import _authenticate_mcp_service
from app.modules.workflows import service
from app.modules.workflows.schemas import (
    ReportReviewResumeRequest,
    ReportReviewRunList,
    ReportReviewRunView,
    ReportReviewStartRequest,
)

router = APIRouter(prefix="/workflows", tags=["workflows"])


def _tenant_id(claims: dict) -> str:
    """取当前激活租户 ID，缺失直接拒绝。"""
    # 读取 tenant_id
    tenant_id = claims.get("tenant_id")
    # 缺失抛错
    if not tenant_id:
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户", 403)
    # 返回字符串
    return str(tenant_id)


def _user_id(claims: dict) -> str:
    """取当前登录用户 ID，缺失直接拒绝。"""
    # 读取 sub
    user_id = claims.get("sub")
    # 缺失抛错
    if not user_id:
        raise AppError("USER_REQUIRED", "当前账号信息不完整", 403)
    # 返回字符串
    return str(user_id)


@router.get("/ping")
async def ping() -> dict:
    """模块健康检查。"""
    # 返回状态
    return {"module": "workflows", "status": "ok"}


@router.post("/report-review/start", response_model=ReportReviewRunView)
async def start_report_review(
    payload: ReportReviewStartRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> ReportReviewRunView:
    """启动报告质检归因工作流；review_id 相同幂等返回已有流程。"""
    # 调服务
    return await service.start_report_review(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), payload=payload
    )


@router.post("/report-review/{run_id}/resume", response_model=ReportReviewRunView)
async def resume_report_review(
    run_id: str,
    payload: ReportReviewResumeRequest,
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> ReportReviewRunView:
    """人工复核恢复：approve 生成培训任务，reject 驳回归档。"""
    # 调服务
    return await service.resume_report_review(
        db,
        tenant_id=_tenant_id(claims),
        user_id=_user_id(claims),
        run_id=run_id,
        payload=payload,
    )


@router.get("/report-review", response_model=ReportReviewRunList)
async def list_report_reviews(
    limit: int | None = None,
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> ReportReviewRunList:
    """列出当前用户的报告质检流程。"""
    # 调服务
    return await service.list_report_reviews(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), limit=limit
    )


@router.get("/report-review/{run_id}", response_model=ReportReviewRunView)
async def get_report_review(
    run_id: str,
    claims: dict = Depends(require_permission(Permissions.TRAINING_LEARN)),
    db: AsyncSession = Depends(get_db),
) -> ReportReviewRunView:
    """查询单条报告质检流程详情。"""
    # 调服务
    return await service.get_report_review(
        db, tenant_id=_tenant_id(claims), user_id=_user_id(claims), run_id=run_id
    )


@router.post("/mcp/report-review/start", response_model=ReportReviewRunView)
async def mcp_start_report_review(
    payload: dict,
    x_yunqi_service_token: str | None = Header(default=None),
    x_yunqi_tenant_id: str | None = Header(default=None),
    x_yunqi_user_id: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
) -> ReportReviewRunView:
    """MCP report_review_start：网关透传身份校验后启动质检。"""
    # 校验 MCP 身份与权限
    tenant_id, user_id = await _authenticate_mcp_service(
        db, service_token=x_yunqi_service_token, tenant_id=x_yunqi_tenant_id, user_id=x_yunqi_user_id
    )
    # 校验请求体
    request = ReportReviewStartRequest.model_validate(payload)
    # 调服务
    return await service.start_report_review(db, tenant_id=tenant_id, user_id=user_id, payload=request)


@router.post("/mcp/report-review/{run_id}/resume", response_model=ReportReviewRunView)
async def mcp_resume_report_review(
    run_id: str,
    payload: dict,
    x_yunqi_service_token: str | None = Header(default=None),
    x_yunqi_tenant_id: str | None = Header(default=None),
    x_yunqi_user_id: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
) -> ReportReviewRunView:
    """MCP report_review_resume：网关透传身份校验后恢复人工复核。"""
    # 校验 MCP 身份与权限
    tenant_id, user_id = await _authenticate_mcp_service(
        db, service_token=x_yunqi_service_token, tenant_id=x_yunqi_tenant_id, user_id=x_yunqi_user_id
    )
    # 校验请求体
    request = ReportReviewResumeRequest.model_validate(payload)
    # 调服务
    return await service.resume_report_review(
        db, tenant_id=tenant_id, user_id=user_id, run_id=run_id, payload=request
    )


@router.get("/mcp/report-review/{run_id}", response_model=ReportReviewRunView)
async def mcp_get_report_review(
    run_id: str,
    x_yunqi_service_token: str | None = Header(default=None),
    x_yunqi_tenant_id: str | None = Header(default=None),
    x_yunqi_user_id: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
) -> ReportReviewRunView:
    """MCP report_review_get：查询当前用户的质检流程状态。"""
    # 校验 MCP 身份与权限
    tenant_id, user_id = await _authenticate_mcp_service(
        db, service_token=x_yunqi_service_token, tenant_id=x_yunqi_tenant_id, user_id=x_yunqi_user_id
    )
    # 调服务
    return await service.get_report_review(db, tenant_id=tenant_id, user_id=user_id, run_id=run_id)