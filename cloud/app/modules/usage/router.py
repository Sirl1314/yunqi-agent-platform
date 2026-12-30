"""usage 路由：查询当前登录账号的额度余额与流水明细。"""

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_claims, get_db
from app.core.errors import AppError
from app.modules.usage import service as usage_service
from app.modules.usage.schemas import (
    UsageBalance,
    UsageLedgerView,
    UsageReportRequest,
    UsageReportResult,
)

router = APIRouter(prefix="/usage", tags=["usage"])


def _require_tenant(claims: dict) -> str:
    """从 token claims 取租户 ID，没有租户信息直接 403。"""
    # 读取租户 ID
    tenant_id = claims.get("tenant_id")
    # 没有租户信息说明 token 异常或账号未绑租户
    if not tenant_id:
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户", 403)
    # 返回租户 ID
    return tenant_id


def _require_user(claims: dict) -> str:
    """从 token claims 取账号 ID，缺少账号信息直接 403。"""
    # 读取账号 ID（JWT sub）
    user_id = claims.get("sub")
    # 没有账号信息说明 token 异常，不允许查账号级额度
    if not user_id:
        raise AppError("USER_REQUIRED", "当前账号信息不完整", 403)
    # 返回账号 ID 字符串
    return str(user_id)


@router.get("/ping")
async def ping() -> dict:
    """模块健康检查。"""
    return {"module": "usage", "status": "ok"}


@router.get("/balance", response_model=UsageBalance)
async def get_balance(
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> UsageBalance:
    """查询当前登录账号的额度余额，首次查询自动发放账号级试用额度。"""
    # 从 token 取租户 ID，作为账号归属校验条件
    tenant_id = _require_tenant(claims)
    # 从 token 取账号 ID，只允许查自己的余额
    user_id = _require_user(claims)
    # 确保当前账号的试用额度已发放后再汇总余额
    await usage_service.ensure_trial_grant(db, tenant_id, user_id)
    # 返回当前账号余额视图
    return await usage_service.get_balance(db, tenant_id, user_id)


@router.get("/ledger", response_model=list[UsageLedgerView])
async def list_ledger(
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> list[UsageLedgerView]:
    """分页查询当前登录账号自己的额度流水。"""
    # 从 token 取租户 ID，repository 层强制按租户过滤
    tenant_id = _require_tenant(claims)
    # 从 token 取账号 ID，repository 层再强制按账号过滤
    user_id = _require_user(claims)
    # 按租户 + 账号查询流水明细
    return await usage_service.list_ledger(
        db, tenant_id=tenant_id, user_id=user_id, limit=limit, offset=offset
    )


@router.post("/report", response_model=UsageReportResult)
async def report_usage(
    body: UsageReportRequest,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> UsageReportResult:
    """兼容旧客户端的用量上报入口：幂等扣减当前登录租户额度。

    平台试用 Token 账本只统计通过「云栖云端网关」的调用（网关内部直接扣减）。
    桌面端使用用户自有 API Key 直连模型时，费用由用户自己的模型服务商账户承担，
    不应调用本接口；带 `local-` 前缀的幂等键来自桌面端本地日志，这里直接拒绝，
    避免旧版本客户端继续污染平台试用额度。
    """
    # 从 token 取租户 ID，只允许扣自己租户的额度
    tenant_id = _require_tenant(claims)
    # 取当前登录用户 ID
    user_id = str(claims.get("sub") or "")
    # 没有用户 ID 直接 403
    if not user_id:
        raise AppError("USER_REQUIRED", "当前账号信息不完整", 403)
    # 旧版桌面端本地日志幂等键固定以 local- 开头，拒绝上报，防止 BYOK 调用扣减平台额度
    if body.idempotency_key.startswith("local-"):
        raise AppError(
            "CLIENT_REPORT_DISABLED",
            "桌面端自有 API Key 直连调用不计入平台云端网关试用额度，无需上报云端",
            400,
        )
    # 输入输出 token 至少有一个大于 0，否则拒绝
    if body.prompt_tokens + body.completion_tokens <= 0:
        raise AppError("INVALID_REQUEST", "token 数必须大于 0", 400)
    # 调服务层写调用记录并扣额度
    duplicate, balance = await usage_service.report_usage(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        model=body.model,
        prompt_tokens=body.prompt_tokens,
        completion_tokens=body.completion_tokens,
        idempotency_key=body.idempotency_key,
        conversation_id=body.conversation_id,
        latency_ms=body.latency_ms,
    )
    # 返回结果与最新余额
    return UsageReportResult(duplicate=duplicate, balance=balance)