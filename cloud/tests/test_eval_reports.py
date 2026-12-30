"""阶段 42：云端集中评测报表服务测试（租户/账号隔离、upsert、跨租户平台视图）。"""

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.modules.eval_reports import service
from app.modules.eval_reports.schemas import EvalReportSyncRequest
from app.modules.tenants.models import Tenant


async def _seed_tenant(db: AsyncSession, slug: str) -> Tenant:
    """建一个测试租户。"""
    tenant = Tenant(name=slug, slug=slug)
    db.add(tenant)
    await db.flush()
    return tenant


async def test_sync_upsert_and_list_mine_isolation(db_session: AsyncSession) -> None:
    """同一账号同业务键重复同步应覆盖；其他账号与租户看不到。"""
    t1 = await _seed_tenant(db_session, "eval-t1")
    t2 = await _seed_tenant(db_session, "eval-t2")
    # 首次同步
    first = await service.sync_snapshot(
        db_session,
        tenant_id=t1.id,
        user_id="u1",
        payload=EvalReportSyncRequest(
            report_type="quality_summary",
            report_key="30d-2026-12-27",
            title="30 天质量诊断",
            payload={"evaluatedRuns": 10, "averageScore": 90},
        ),
    )
    assert first.title == "30 天质量诊断"
    assert first.payload["averageScore"] == 90
    # 重复同步覆盖
    second = await service.sync_snapshot(
        db_session,
        tenant_id=t1.id,
        user_id="u1",
        payload=EvalReportSyncRequest(
            report_type="quality_summary",
            report_key="30d-2026-12-27",
            title="30 天质量诊断（更新）",
            payload={"evaluatedRuns": 12, "averageScore": 88},
        ),
    )
    assert second.id == first.id
    assert second.payload["evaluatedRuns"] == 12
    # 仅 1 条记录
    mine = await service.list_mine(db_session, tenant_id=t1.id, user_id="u1")
    assert len(mine) == 1
    assert mine[0].title == "30 天质量诊断（更新）"
    # 同租户其他账号看不到
    assert await service.list_mine(db_session, tenant_id=t1.id, user_id="u2") == []
    # 其他租户看不到
    assert await service.list_mine(db_session, tenant_id=t2.id, user_id="u1") == []


async def test_sync_rejects_invalid_type_and_oversize(db_session: AsyncSession) -> None:
    """非法报表类型与超大载荷应被拒绝。"""
    t1 = await _seed_tenant(db_session, "eval-invalid")
    with pytest.raises(AppError):
        await service.sync_snapshot(
            db_session,
            tenant_id=t1.id,
            user_id="u1",
            payload=EvalReportSyncRequest(report_type="unknown", report_key="k", payload={}),
        )
    with pytest.raises(AppError):
        await service.sync_snapshot(
            db_session,
            tenant_id=t1.id,
            user_id="u1",
            payload=EvalReportSyncRequest(
                report_type="judge_run",
                report_key="big",
                payload={"blob": "x" * (300 * 1024)},
            ),
        )


async def test_list_platform_cross_tenant_and_filter(db_session: AsyncSession) -> None:
    """平台视图返回多个租户的记录并带租户名，可按租户过滤。"""
    t1 = await _seed_tenant(db_session, "eval-p1")
    t2 = await _seed_tenant(db_session, "eval-p2")
    await service.sync_snapshot(
        db_session,
        tenant_id=t1.id,
        user_id="u1",
        payload=EvalReportSyncRequest(report_type="judge_run", report_key="r1", title="评审1", payload={}),
    )
    await service.sync_snapshot(
        db_session,
        tenant_id=t2.id,
        user_id="u2",
        payload=EvalReportSyncRequest(report_type="real_eval", report_key="r2", title="评测2", payload={}),
    )
    all_rows = await service.list_platform(db_session)
    assert len(all_rows) == 2
    names = {row.tenant_name for row in all_rows}
    assert "eval-p1" in names and "eval-p2" in names
    # 按租户过滤
    filtered = await service.list_platform(db_session, tenant_id=t2.id)
    assert len(filtered) == 1
    assert filtered[0].report_key == "r2"