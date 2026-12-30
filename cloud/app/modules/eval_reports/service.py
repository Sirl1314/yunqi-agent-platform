"""阶段 42：云端评测报表服务（严格租户/账号隔离 + 跨租户平台只读视图）。"""

import json

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.modules.eval_reports.models import EvalReportSnapshot
from app.modules.eval_reports.schemas import EvalReportSyncRequest, EvalReportView
from app.modules.tenants.models import Tenant

# 允许的报表类型白名单，避免客户端写入任意类型污染平台视图
ALLOWED_REPORT_TYPES: frozenset[str] = frozenset(
    {"quality_summary", "judge_run", "real_eval"}
)

# 单条载荷 JSON 最大长度（约 256KB），防止超大数据撑爆数据库
MAX_PAYLOAD_JSON_LENGTH = 256 * 1024


def _to_view(row: EvalReportSnapshot, tenant_name: str = "") -> EvalReportView:
    """把 ORM 行转成响应视图。"""
    # 返回结构化视图，载荷原样返回
    return EvalReportView(
        id=row.id,
        tenant_id=row.tenant_id,
        tenant_name=tenant_name,
        user_id=row.user_id,
        report_type=row.report_type,
        report_key=row.report_key,
        title=row.title or "",
        payload=row.payload or {},
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def _validate_sync_payload(payload: EvalReportSyncRequest) -> None:
    """校验报表类型与载荷大小，非法输入抛出可读错误。"""
    # 报表类型必须在白名单内
    if payload.report_type not in ALLOWED_REPORT_TYPES:
        raise AppError(
            "EVAL_REPORT_TYPE_INVALID",
            f"不支持的报表类型：{payload.report_type}（可选：{' / '.join(sorted(ALLOWED_REPORT_TYPES))}）",
            400,
        )
    # 序列化后检查大小，避免存超大载荷
    try:
        serialized = json.dumps(payload.payload, ensure_ascii=False)
    except (TypeError, ValueError) as exc:
        raise AppError("EVAL_REPORT_PAYLOAD_INVALID", "报表载荷必须是合法 JSON 对象", 400) from exc
    # 超限拒绝
    if len(serialized.encode("utf-8")) > MAX_PAYLOAD_JSON_LENGTH:
        raise AppError("EVAL_REPORT_PAYLOAD_TOO_LARGE", "报表载荷超过 256KB 上限", 400)


async def sync_snapshot(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    payload: EvalReportSyncRequest,
) -> EvalReportView:
    """同步一条报表快照：同一租户+账号+类型+业务键存在则覆盖更新。"""
    # 校验输入
    _validate_sync_payload(payload)
    # 查已存在记录（必须限定租户与账号）
    result = await db.execute(
        select(EvalReportSnapshot).where(
            EvalReportSnapshot.tenant_id == tenant_id,
            EvalReportSnapshot.user_id == user_id,
            EvalReportSnapshot.report_type == payload.report_type,
            EvalReportSnapshot.report_key == payload.report_key,
        )
    )
    row = result.scalar_one_or_none()
    # 不存在则新建
    if row is None:
        row = EvalReportSnapshot(
            tenant_id=tenant_id,
            user_id=user_id,
            report_type=payload.report_type,
            report_key=payload.report_key,
            title=payload.title,
            payload=payload.payload,
        )
        # 写入会话
        db.add(row)
    else:
        # 已存在则覆盖标题与载荷
        row.title = payload.title
        row.payload = payload.payload
    # 落库
    await db.commit()
    # 刷新拿到数据库生成时间
    await db.refresh(row)
    # 返回视图
    return _to_view(row)


async def list_mine(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    limit: int = 50,
) -> list[EvalReportView]:
    """查询当前账号自己的报表快照（跨设备拉取入口）。"""
    # 严格限定租户与账号
    result = await db.execute(
        select(EvalReportSnapshot)
        .where(
            EvalReportSnapshot.tenant_id == tenant_id,
            EvalReportSnapshot.user_id == user_id,
        )
        .order_by(EvalReportSnapshot.updated_at.desc())
        .limit(limit)
    )
    # 转视图
    return [_to_view(row) for row in result.scalars().all()]


async def list_tenant(
    db: AsyncSession,
    *,
    tenant_id: str,
    limit: int = 100,
) -> list[EvalReportView]:
    """租户管理员查看本租户所有账号的报表快照。"""
    # 查询本租户记录
    result = await db.execute(
        select(EvalReportSnapshot)
        .where(EvalReportSnapshot.tenant_id == tenant_id)
        .order_by(EvalReportSnapshot.updated_at.desc())
        .limit(limit)
    )
    # 转视图
    return [_to_view(row) for row in result.scalars().all()]


async def list_platform(
    db: AsyncSession,
    *,
    tenant_id: str | None = None,
    limit: int = 200,
) -> list[EvalReportView]:
    """平台管理员跨租户查看报表快照（带租户名称，可按租户过滤）。"""
    # 关联租户表拿租户名称
    stmt = (
        select(EvalReportSnapshot, Tenant.name)
        .join(Tenant, Tenant.id == EvalReportSnapshot.tenant_id)
        .order_by(EvalReportSnapshot.updated_at.desc())
        .limit(limit)
    )
    # 可选按租户过滤
    if tenant_id:
        stmt = stmt.where(EvalReportSnapshot.tenant_id == tenant_id)
    # 执行查询
    result = await db.execute(stmt)
    # 组装视图
    return [_to_view(row, str(tenant_name or "")) for row, tenant_name in result.all()]