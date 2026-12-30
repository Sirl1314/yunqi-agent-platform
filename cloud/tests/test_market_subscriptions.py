"""阶段 25 云端测试：官方市场订阅（免费 / 按时间 / 按次）与任务完成计次。"""

import io
import zipfile
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession


def _make_zip(entries: dict[str, str]) -> bytes:
    """把相对路径到文本内容打成 ZIP 字节。"""
    # 内存缓冲
    buffer = io.BytesIO()
    # 写入 ZIP
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in entries.items():
            archive.writestr(name, content)
    # 返回字节
    return buffer.getvalue()

from app.core.errors import AppError
from app.core.permissions import (
    DEVELOPER_ROLE_PERMISSION_CODES,
    PLATFORM_ADMIN_ROLE_PERMISSION_CODES,
    TENANT_ADMIN_ROLE_PERMISSION_CODES,
    Permissions,
)
from app.modules.auth import repository as auth_repo
from app.modules.auth import service as auth_service
from app.modules.auth.schemas import RegisterRequest
from app.modules.mcp_market import service as mcp_service
from app.modules.mcp_market.schemas import McpMarketItemCreate
from app.modules.skill_market import service as skill_service
from app.modules.subscriptions import repository as sub_repo
from app.modules.subscriptions import service as sub_service
from app.modules.subscriptions.models import MarketSubscriptionUsage
from app.modules.tenants.models import Tenant


async def _register_admin(db: AsyncSession, account: str, tenant_name: str):
    """注册一个租户管理员并返回结果。"""
    # 走真实注册流程
    return await auth_service.register(
        db, RegisterRequest(tenant_name=tenant_name, account=account, password="pass123456", name="管理员")
    )


async def _add_user(db: AsyncSession, tenant_id: str, account: str) -> str:
    """给已有租户追加普通用户账号，返回用户 ID。"""
    # 直接建用户即可（订阅服务只依赖 user_id）
    from app.core.security import hash_password
    from app.modules.users.models import User

    user = User(
        tenant_id=tenant_id,
        email=f"{account}@test.com",
        phone=account,
        password_hash=hash_password("pass123456"),
        name=f"用户{account[-4:]}",
        status="active",
    )
    db.add(user)
    await db.flush()
    return user.id


async def _seed_platform(db: AsyncSession) -> tuple[Tenant, str]:
    """建平台租户与平台管理员账号，返回 (租户, 管理员用户 ID)。"""
    # 平台租户
    platform = Tenant(name="云栖平台", slug="platform", is_platform=True, status="active")
    db.add(platform)
    await db.flush()
    # 权限点与角色
    perms = await auth_repo.ensure_permissions(db)
    role = auth_repo.Role(tenant_id=platform.id, name="管理员", is_system=True)
    db.add(role)
    await db.flush()
    for perm in perms:
        if perm.code in PLATFORM_ADMIN_ROLE_PERMISSION_CODES:
            db.add(auth_repo.RolePermission(role_id=role.id, permission_id=perm.id))
    # 平台管理员账号
    from app.core.security import hash_password
    from app.modules.users.models import User

    admin = User(
        tenant_id=platform.id,
        email="platform@test.com",
        phone="13900000001",
        password_hash=hash_password("pass123456"),
        name="平台管理员",
        status="active",
    )
    db.add(admin)
    await db.flush()
    db.add(auth_repo.UserRole(user_id=admin.id, role_id=role.id))
    await db.flush()
    return platform, admin.id


async def _make_mcp(
    db: AsyncSession,
    platform_id: str,
    uploader_id: str,
    *,
    name: str,
    subscription_type: str = "free",
    duration_days: int | None = None,
    total_calls: int | None = None,
    reference_price: float = 0.0,
):
    """在平台租户上传一个官方 MCP 条目。"""
    # 调用真实上传服务
    return await mcp_service.create_item(
        db,
        tenant_id=platform_id,
        user_id=uploader_id,
        payload=McpMarketItemCreate(
            name=name,
            transport="streamable-http",
            url="https://mcp.example.com/mcp",
            subscription_type=subscription_type,
            duration_days=duration_days,
            total_calls=total_calls,
            reference_price=reference_price,
        ),
    )


async def test_permissions_include_subscription_approval() -> None:
    """订阅审批权限只给平台管理员，开发者与客户租户管理员都拿不到。"""
    # 平台管理员有审批权限
    assert Permissions.PLATFORM_MARKET_APPROVE in PLATFORM_ADMIN_ROLE_PERMISSION_CODES
    # 开发者只有上传权限
    assert Permissions.PLATFORM_MARKET_APPROVE not in DEVELOPER_ROLE_PERMISSION_CODES
    # 客户租户管理员没有平台权限
    assert Permissions.PLATFORM_MARKET_APPROVE not in TENANT_ADMIN_ROLE_PERMISSION_CODES


async def test_policy_validation_and_upload_defaults(db_session: AsyncSession) -> None:
    """订阅策略校验：按时间必须填天数、按次必须填总次数，非法值拒绝。"""
    # 平台与客户租户
    platform, platform_admin = await _seed_platform(db_session)
    customer = await _register_admin(db_session, "13800001001", "策略公司")
    # 默认免费订阅
    item = await _make_mcp(db_session, platform.id, platform_admin, name="free-mcp")
    assert item.subscription_type == "free"
    assert item.duration_days is None and item.total_calls is None and item.reference_price == 0.0
    # 按时间缺天数
    with pytest.raises(AppError) as days_err:
        await _make_mcp(db_session, platform.id, platform_admin, name="bad-time", subscription_type="time")
    assert days_err.value.code == "MARKET_DURATION_DAYS_INVALID"
    # 按次缺次数
    with pytest.raises(AppError) as calls_err:
        await _make_mcp(db_session, platform.id, platform_admin, name="bad-count", subscription_type="per_task")
    assert calls_err.value.code == "MARKET_TOTAL_CALLS_INVALID"
    # 非法类型由策略归一化层拒绝
    from app.modules.subscriptions.policy import normalize_policy

    with pytest.raises(AppError) as type_err:
        normalize_policy(subscription_type="monthly")
    assert type_err.value.code == "MARKET_SUBSCRIPTION_POLICY_INVALID"
    # 社区发布固定免费，即使传入按次也不会生效
    draft = await mcp_service.publish_item(
        db_session,
        tenant_id=customer.tenant_id,
        user_id=customer.user_id,
        payload=McpMarketItemCreate(
            name="community", transport="stdio", command="npx x", subscription_type="per_task", total_calls=99
        ),
    )
    assert draft.status == "pending"
    assert draft.subscription_type == "free" and draft.total_calls is None


async def test_free_subscription_is_per_user_and_task_counted(db_session: AsyncSession) -> None:
    """免费订阅：申请即生效、每人独立；同任务重复调用只扣 1 次，任务成功才提交。"""
    # 平台与客户租户
    platform, platform_admin = await _seed_platform(db_session)
    customer = await _register_admin(db_session, "13800001002", "免费公司")
    user_a = customer.user_id
    user_b = await _add_user(db_session, customer.tenant_id, "13800001003")
    # 官方免费 MCP
    item = await _make_mcp(db_session, platform.id, platform_admin, name="free-mcp")
    # 用户 A 订阅：直接生效，且幂等
    sub = await sub_service.request_subscription(
        db_session, tenant_id=customer.tenant_id, user_id=user_a, item_type="mcp", item_id=item.id
    )
    assert sub.status == "active"
    again = await sub_service.request_subscription(
        db_session, tenant_id=customer.tenant_id, user_id=user_a, item_type="mcp", item_id=item.id
    )
    assert again.id == sub.id
    # 用户 B 需要自己单独订阅（每人独立），未订阅不可用
    with pytest.raises(AppError) as no_sub:
        await sub_service.reserve_task_usage(
            db_session, tenant_id=customer.tenant_id, user_id=user_b, item_type="mcp", item_id=item.id, task_id="t-b"
        )
    assert no_sub.value.code == "SUBSCRIPTION_REQUIRED"
    # 用户 A 同任务首次预占
    reserved_sub, created = await sub_service.reserve_task_usage(
        db_session, tenant_id=customer.tenant_id, user_id=user_a, item_type="mcp", item_id=item.id, task_id="task-1"
    )
    assert created is True and reserved_sub.reserved_calls == 1
    # 同任务重复使用不重复预占
    _, created_again = await sub_service.reserve_task_usage(
        db_session, tenant_id=customer.tenant_id, user_id=user_a, item_type="mcp", item_id=item.id, task_id="task-1"
    )
    assert created_again is False and reserved_sub.reserved_calls == 1
    # 任务成功结算提交 1 次
    committed, released = await sub_service.settle_task_usage(
        db_session, tenant_id=customer.tenant_id, user_id=user_a, task_id="task-1", success=True
    )
    assert (committed, released) == (1, 0)
    assert reserved_sub.reserved_calls == 0 and reserved_sub.used_calls == 1
    # 再次结算幂等
    committed2, released2 = await sub_service.settle_task_usage(
        db_session, tenant_id=customer.tenant_id, user_id=user_a, task_id="task-1", success=True
    )
    assert (committed2, released2) == (0, 0)


async def test_time_subscription_requires_approval_and_expires(db_session: AsyncSession) -> None:
    """按时间订阅：申请待审批，批准后按天生效，到期后不可用且可重新申请；失败任务释放预占。"""
    # 平台与客户租户
    platform, platform_admin = await _seed_platform(db_session)
    customer = await _register_admin(db_session, "13800001004", "时间公司")
    # 官方按时间 MCP（30 天，参考价 199）
    item = await _make_mcp(
        db_session,
        platform.id,
        platform_admin,
        name="time-mcp",
        subscription_type="time",
        duration_days=30,
        reference_price=199.0,
    )
    # 提交申请：pending
    request = await sub_service.request_subscription(
        db_session, tenant_id=customer.tenant_id, user_id=customer.user_id, item_type="mcp", item_id=item.id
    )
    assert request.status == "pending" and request.duration_days == 30 and request.reference_price == 199.0
    allowed, _sub, reason = await sub_service.check_access(
        db_session, tenant_id=customer.tenant_id, user_id=customer.user_id, item_type="mcp", item_id=item.id
    )
    assert (allowed, reason) == (False, "SUBSCRIPTION_PENDING")
    # 重复申请阻止
    with pytest.raises(AppError) as dup:
        await sub_service.request_subscription(
            db_session, tenant_id=customer.tenant_id, user_id=customer.user_id, item_type="mcp", item_id=item.id
        )
    assert dup.value.code == "SUBSCRIPTION_PENDING_EXISTS"
    # 待审批时预占被拒
    with pytest.raises(AppError) as pending_err:
        await sub_service.reserve_task_usage(
            db_session, tenant_id=customer.tenant_id, user_id=customer.user_id, item_type="mcp", item_id=item.id, task_id="t1"
        )
    assert pending_err.value.code == "SUBSCRIPTION_PENDING"
    # 平台管理员驳回必须填原因
    with pytest.raises(AppError) as note_err:
        await sub_service.review_subscription(
            db_session, reviewer_id=platform_admin, reviewer_tenant_id=platform.id, subscription_id=request.id, action="reject", note=""
        )
    assert note_err.value.code == "SUBSCRIPTION_REJECT_NOTE_REQUIRED"
    # 审批通过
    approved = await sub_service.review_subscription(
        db_session, reviewer_id=platform_admin, reviewer_tenant_id=platform.id, subscription_id=request.id, action="approve", note="同意"
    )
    assert approved.status == "active" and approved.expires_at is not None
    # 成功预占后任务失败 → 释放不扣次
    reserved, _ = await sub_service.reserve_task_usage(
        db_session, tenant_id=customer.tenant_id, user_id=customer.user_id, item_type="mcp", item_id=item.id, task_id="t-fail"
    )
    assert reserved.reserved_calls == 1
    committed, released = await sub_service.settle_task_usage(
        db_session, tenant_id=customer.tenant_id, user_id=customer.user_id, task_id="t-fail", success=False
    )
    assert (committed, released) == (0, 1)
    assert reserved.reserved_calls == 0 and reserved.used_calls == 0 and reserved.status == "active"
    # 模拟到期
    approved.expires_at = datetime.now(timezone.utc) - timedelta(days=1)
    await db_session.flush()
    allowed_after, _sub2, reason_after = await sub_service.check_access(
        db_session, tenant_id=customer.tenant_id, user_id=customer.user_id, item_type="mcp", item_id=item.id
    )
    assert allowed_after is False and reason_after == "SUBSCRIPTION_EXPIRED"
    # 到期后可重新申请
    reapply = await sub_service.request_subscription(
        db_session, tenant_id=customer.tenant_id, user_id=customer.user_id, item_type="mcp", item_id=item.id
    )
    assert reapply.status == "pending" and reapply.id != request.id


async def test_per_task_subscription_counts_once_per_completed_task(db_session: AsyncSession) -> None:
    """按次订阅：每人独立 2 次；单条目失败释放；任务成功扣 1 次；用完可重新申请。"""
    # 平台与客户租户
    platform, platform_admin = await _seed_platform(db_session)
    customer = await _register_admin(db_session, "13800001005", "按次公司")
    user_a = customer.user_id
    user_b = await _add_user(db_session, customer.tenant_id, "13800001006")
    # 上传官方按次 Skill（每人 2 次）
    data = _make_zip({"s/SKILL.md": "---\nname: count-skill\n---\n"})
    item = await skill_service.create_item(
        db_session,
        tenant_id=platform.id,
        user_id=platform_admin,
        name="count-skill",
        description="按次 Skill",
        version="1.0.0",
        publisher="官方",
        file_name="count.zip",
        data=data,
        subscription_type="per_task",
        total_calls=2,
        reference_price=50.0,
    )
    # 用户 A 申请并审批通过
    req_a = await sub_service.request_subscription(
        db_session, tenant_id=customer.tenant_id, user_id=user_a, item_type="skill", item_id=item.id
    )
    sub_a = await sub_service.review_subscription(
        db_session,
        reviewer_id=platform_admin,
        reviewer_tenant_id=platform.id,
        subscription_id=req_a.id,
        action="approve",
        note="",
    )
    assert sub_a.status == "active" and sub_a.total_calls == 2
    # 任务 1：调用失败释放预占，不扣次
    await sub_service.reserve_task_usage(
        db_session, tenant_id=customer.tenant_id, user_id=user_a, item_type="skill", item_id=item.id, task_id="task-1"
    )
    assert sub_a.reserved_calls == 1
    assert await sub_service.release_item_usage(
        db_session, tenant_id=customer.tenant_id, user_id=user_a, item_type="skill", item_id=item.id, task_id="task-1"
    ) is True
    assert sub_a.reserved_calls == 0 and sub_a.used_calls == 0
    # 任务 1 重试成功 → 扣 1 次
    await sub_service.reserve_task_usage(
        db_session, tenant_id=customer.tenant_id, user_id=user_a, item_type="skill", item_id=item.id, task_id="task-1"
    )
    committed, released = await sub_service.settle_task_usage(
        db_session, tenant_id=customer.tenant_id, user_id=user_a, task_id="task-1", success=True
    )
    assert (committed, released) == (1, 0)
    assert sub_a.used_calls == 1 and sub_a.reserved_calls == 0 and sub_a.status == "active"
    # 任务 2 成功 → 用完置 exhausted
    await sub_service.reserve_task_usage(
        db_session, tenant_id=customer.tenant_id, user_id=user_a, item_type="skill", item_id=item.id, task_id="task-2"
    )
    await sub_service.settle_task_usage(
        db_session, tenant_id=customer.tenant_id, user_id=user_a, task_id="task-2", success=True
    )
    assert sub_a.used_calls == 2 and sub_a.status == "exhausted"
    # 任务 3 预占被拒
    with pytest.raises(AppError) as exhausted_err:
        await sub_service.reserve_task_usage(
            db_session, tenant_id=customer.tenant_id, user_id=user_a, item_type="skill", item_id=item.id, task_id="task-3"
        )
    assert exhausted_err.value.code == "SUBSCRIPTION_QUOTA_EXHAUSTED"
    # 用完可重新申请
    req_new = await sub_service.request_subscription(
        db_session, tenant_id=customer.tenant_id, user_id=user_a, item_type="skill", item_id=item.id
    )
    assert req_new.status == "pending" and req_new.id != sub_a.id
    # 用户 B 独立订阅，有自己的 2 次
    req_b = await sub_service.request_subscription(
        db_session, tenant_id=customer.tenant_id, user_id=user_b, item_type="skill", item_id=item.id
    )
    sub_b = await sub_service.review_subscription(
        db_session,
        reviewer_id=platform_admin,
        reviewer_tenant_id=platform.id,
        subscription_id=req_b.id,
        action="approve",
        note="",
    )
    assert sub_b.id != sub_a.id and sub_service._remaining_calls(sub_b) == 2
    # 用户 B 的订阅不影响用户 A 的已用完状态
    assert sub_a.status == "exhausted" and sub_a.used_calls == 2

async def test_delete_official_items_and_cancel_subscriptions(db_session: AsyncSession) -> None:
    """删除官方 MCP / Skill 条目后列表立即消失，相关订阅与计次流水被彻底清空。"""
    # 平台与客户租户
    platform, platform_admin = await _seed_platform(db_session)
    customer = await _register_admin(db_session, "13800001007", "删除公司")
    # 上传官方 MCP 与 Skill 各一条
    mcp_item = await _make_mcp(db_session, platform.id, platform_admin, name="delete-mcp")
    skill_item = await skill_service.create_item(
        db_session,
        tenant_id=platform.id,
        user_id=platform_admin,
        name="delete-skill",
        description="待删除 Skill",
        version="1.0.0",
        publisher="官方",
        file_name="delete.zip",
        data=_make_zip({"delete-skill/SKILL.md": "---\nname: delete-skill\n---\n"}),
    )
    # 客户用户订阅两条官方条目（免费直接生效）
    mcp_sub = await sub_service.request_subscription(
        db_session, tenant_id=customer.tenant_id, user_id=customer.user_id, item_type="mcp", item_id=mcp_item.id
    )
    skill_sub = await sub_service.request_subscription(
        db_session, tenant_id=customer.tenant_id, user_id=customer.user_id, item_type="skill", item_id=skill_item.id
    )
    assert mcp_sub.status == "active" and skill_sub.status == "active"
    # 对 MCP 先预占一次任务流水，验证删除时计次流水一并清空
    await sub_service.reserve_task_usage(
        db_session,
        tenant_id=customer.tenant_id,
        user_id=customer.user_id,
        item_type="mcp",
        item_id=mcp_item.id,
        task_id="delete-task-1",
    )
    # 删除官方 MCP：返回清空的订阅数量 1
    result = await mcp_service.delete_item(
        db_session, tenant_id=platform.id, user_id=platform_admin, item_id=mcp_item.id
    )
    assert result.ok is True and result.name == "delete-mcp" and result.cancelled_subscriptions == 1
    # 列表不再返回被删 MCP
    remaining_mcp = await mcp_service.list_items(
        db_session, tenant_id=platform.id, viewer_id=platform_admin, is_admin=True
    )
    assert all(item.id != mcp_item.id for item in remaining_mcp)
    # 重复删除返回 404
    with pytest.raises(AppError) as missing:
        await mcp_service.delete_item(
            db_session, tenant_id=platform.id, user_id=platform_admin, item_id=mcp_item.id
        )
    assert missing.value.code == "MARKET_ITEM_NOT_FOUND"
    # 已删除条目的订阅彻底从数据库删除，用户「我的订阅」不再返回
    my_subs = await sub_service.list_my_subscriptions(
        db_session, tenant_id=customer.tenant_id, user_id=customer.user_id
    )
    assert all(sub.id != mcp_sub.id for sub in my_subs)
    assert await sub_repo.get_subscription(db_session, subscription_id=mcp_sub.id) is None
    # 该条目的计次流水同样被彻底清空
    usage_rows = await db_session.execute(
        select(MarketSubscriptionUsage).where(
            MarketSubscriptionUsage.item_type == "mcp",
            MarketSubscriptionUsage.item_id == mcp_item.id,
        )
    )
    assert usage_rows.scalars().all() == []
    # Skill 订阅不受影响
    still_active_skill = next(sub for sub in my_subs if sub.id == skill_sub.id)
    assert still_active_skill.status == "active"
    # 删除官方 Skill 同样生效并彻底清空其订阅
    skill_result = await skill_service.delete_item(
        db_session, tenant_id=platform.id, user_id=platform_admin, item_id=skill_item.id
    )
    assert skill_result.ok is True and skill_result.cancelled_subscriptions == 1
    # 删除 Skill 后用户「我的订阅」列表彻底清空，数据库订阅记录也不存在
    my_subs_after = await sub_service.list_my_subscriptions(
        db_session, tenant_id=customer.tenant_id, user_id=customer.user_id
    )
    assert my_subs_after == []
    assert await sub_repo.get_subscription(db_session, subscription_id=skill_sub.id) is None
    remaining_skill = await skill_service.list_items(
        db_session, tenant_id=platform.id, viewer_id=platform_admin, is_admin=True
    )
    assert all(item.id != skill_item.id for item in remaining_skill)
