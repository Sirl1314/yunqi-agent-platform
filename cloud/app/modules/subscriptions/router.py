"""subscriptions 路由：个人订阅申请、平台审批、安装权益检查与任务完成计次。"""

from typing import Any

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_claims, get_db, require_permission
from app.core.errors import AppError
from app.core.permissions import Permissions
from app.modules.auth import repository as auth_repo
from app.modules.subscriptions import service as sub_service
from app.modules.subscriptions.models import MarketSubscription
from app.modules.subscriptions.schemas import (
    MarketSubscriptionView,
    SubscriptionAccessResult,
    SubscriptionReleaseRequest,
    SubscriptionRequestCreate,
    SubscriptionReserveRequest,
    SubscriptionReserveResult,
    SubscriptionReviewRequest,
    SubscriptionSettleRequest,
    SubscriptionSettleResult,
)
from app.modules.tenants import repository as tenants_repo

router = APIRouter(prefix="/subscriptions", tags=["subscriptions"])


def _identity(claims: dict[str, Any]) -> tuple[str, str]:
    """从 claims 取租户与用户，缺失直接拒绝。"""
    # 订阅按用户独立持有
    tenant_id = claims.get("tenant_id")
    user_id = claims.get("sub")
    # 缺任一身份不允许操作
    if not tenant_id or not user_id:
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户或用户", 403)
    # 返回二元组
    return str(tenant_id), str(user_id)


async def _build_views(db: AsyncSession, subs: list[MarketSubscription]) -> list[MarketSubscriptionView]:
    """批量组装订阅视图：补申请人姓名/账号、租户名与按次剩余次数。"""
    # 收集用户 ID 批量查用户
    users_by_id = {
        user.id: user
        for user in await auth_repo.list_users_by_ids(db, {sub.user_id for sub in subs})
    }
    # 租户名称缓存，避免重复查询
    tenant_names: dict[str, str] = {}
    # 逐条组装
    views: list[MarketSubscriptionView] = []
    for sub in subs:
        # 模型转视图
        view = MarketSubscriptionView.model_validate(sub)
        # 补申请人信息
        applicant = users_by_id.get(sub.user_id)
        if applicant is not None:
            view.applicant_name = applicant.name
            view.applicant_account = applicant.email or applicant.phone or ""
        # 补租户名（按需查询并缓存）
        if sub.tenant_id not in tenant_names:
            tenant = await tenants_repo.get_tenant_by_id(db, sub.tenant_id)
            tenant_names[sub.tenant_id] = tenant.name if tenant is not None else ""
        view.tenant_name = tenant_names[sub.tenant_id]
        # 计算按次剩余次数（与校验逻辑一致）
        view.remaining_calls = sub_service._remaining_calls(sub)
        views.append(view)
    return views


@router.get("/ping")
async def ping() -> dict:
    """模块健康检查。"""
    # 固定返回
    return {"module": "subscriptions", "status": "ok"}


@router.get("/my", response_model=list[MarketSubscriptionView])
async def my_subscriptions(
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> list[MarketSubscriptionView]:
    """列出当前登录用户自己的全部订阅与历史申请。"""
    # 用户身份
    tenant_id, user_id = _identity(claims)
    # 查本人订阅
    subs = await sub_service.list_my_subscriptions(db, tenant_id=tenant_id, user_id=user_id)
    # 组装视图
    return await _build_views(db, subs)


@router.post("/request", response_model=MarketSubscriptionView, status_code=201)
async def request_subscription(
    payload: SubscriptionRequestCreate,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> MarketSubscriptionView:
    """申请订阅：免费直接生效；按时间/按次进入待审批。"""
    # 用户身份
    tenant_id, user_id = _identity(claims)
    # 走业务规则
    sub = await sub_service.request_subscription(
        db, tenant_id=tenant_id, user_id=user_id, item_type=payload.item_type, item_id=payload.item_id
    )
    # 组装单条视图
    return (await _build_views(db, [sub]))[0]


@router.post("/{subscription_id}/cancel", response_model=MarketSubscriptionView)
async def cancel_subscription(
    subscription_id: str,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> MarketSubscriptionView:
    """取消本人待审批的订阅申请。"""
    # 用户身份
    tenant_id, user_id = _identity(claims)
    # 取消
    sub = await sub_service.cancel_subscription(
        db, tenant_id=tenant_id, user_id=user_id, subscription_id=subscription_id
    )
    # 返回最新视图
    return (await _build_views(db, [sub]))[0]


@router.post("/check-access", response_model=SubscriptionAccessResult)
async def check_access(
    payload: SubscriptionRequestCreate,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> SubscriptionAccessResult:
    """安装官方条目前的个人订阅权益检查。"""
    # 用户身份
    tenant_id, user_id = _identity(claims)
    # 检查可用性
    allowed, sub, reason = await sub_service.check_access(
        db, tenant_id=tenant_id, user_id=user_id, item_type=payload.item_type, item_id=payload.item_id
    )
    # 命中订阅时补视图
    view = (await _build_views(db, [sub]))[0] if sub is not None else None
    # 返回可用性、原因码与订阅信息
    return SubscriptionAccessResult(allowed=allowed, reason=reason, subscription=view)


@router.post("/reserve", response_model=SubscriptionReserveResult)
async def reserve_usage(
    payload: SubscriptionReserveRequest,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> SubscriptionReserveResult:
    """任务首次使用条目前预占一次额度（同任务重复调用幂等）。"""
    # 用户身份
    tenant_id, user_id = _identity(claims)
    # 预占
    sub, created = await sub_service.reserve_task_usage(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        item_type=payload.item_type,
        item_id=payload.item_id,
        task_id=payload.task_id,
    )
    # 组装返回
    return SubscriptionReserveResult(
        allowed=True,
        subscription_id=sub.id,
        reserved_now=created,
        subscription=(await _build_views(db, [sub]))[0],
    )


@router.post("/release")
async def release_usage(
    payload: SubscriptionReleaseRequest,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """单条目调用失败时释放预占（同任务已成功使用则保留）。"""
    # 用户身份
    tenant_id, user_id = _identity(claims)
    # 释放
    released = await sub_service.release_item_usage(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        item_type=payload.item_type,
        item_id=payload.item_id,
        task_id=payload.task_id,
    )
    # 返回是否释放
    return {"released": released}


@router.post("/settle", response_model=SubscriptionSettleResult)
async def settle_usage(
    payload: SubscriptionSettleRequest,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> SubscriptionSettleResult:
    """任务结束统一结算：成功完成扣次，失败/取消释放。"""
    # 用户身份
    tenant_id, user_id = _identity(claims)
    # 结算
    committed, released = await sub_service.settle_task_usage(
        db, tenant_id=tenant_id, user_id=user_id, task_id=payload.task_id, success=payload.success
    )
    # 返回统计
    return SubscriptionSettleResult(committed=committed, released=released)


@router.get("/pending", response_model=list[MarketSubscriptionView])
async def pending_subscriptions(
    claims: dict = Depends(require_permission(Permissions.PLATFORM_MARKET_APPROVE)),
    db: AsyncSession = Depends(get_db),
) -> list[MarketSubscriptionView]:
    """平台管理员查看全部待审批订阅申请。"""
    # 平台审批权限已由依赖校验
    subs = await sub_service.list_pending_subscriptions(db)
    # 补申请人/租户信息
    return await _build_views(db, subs)


@router.post("/{subscription_id}/review", response_model=MarketSubscriptionView)
async def review_subscription(
    subscription_id: str,
    payload: SubscriptionReviewRequest,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_MARKET_APPROVE)),
    db: AsyncSession = Depends(get_db),
) -> MarketSubscriptionView:
    """平台管理员审批订阅申请：approve 生效 / reject 驳回。"""
    # 用户身份（审批人所在平台租户）
    _tenant_id, reviewer_id = _identity(claims)
    # 审批
    sub = await sub_service.review_subscription(
        db,
        reviewer_id=reviewer_id,
        reviewer_tenant_id=str(claims.get("tenant_id") or ""),
        subscription_id=subscription_id,
        action=payload.action,
        note=payload.note,
    )
    # 返回最新视图
    return (await _build_views(db, [sub]))[0]