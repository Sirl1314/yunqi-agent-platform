"""阶段 27 云端测试：Token 发放、信息中心/官方公告、官方智能体只读与订阅门控。"""

from datetime import datetime, timezone

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.core.security import hash_password
from app.modules.auth.schemas import RegisterRequest
from app.modules.auth import service as auth_service
from app.modules.mcp_market import service as mcp_service
from app.modules.mcp_market.schemas import McpMarketItemCreate
from app.modules.notifications import service as notif_service
from app.modules.notifications.schemas import AnnouncementCreateRequest
from app.modules.official_agents import service as agent_service
from app.modules.official_agents.schemas import OfficialAgentCreateRequest, OfficialAgentUpdateRequest
from app.modules.subscriptions import service as sub_service
from app.modules.tenants.models import Tenant
from app.modules.usage import service as usage_service
from app.modules.users.models import User


def _ts(value: datetime | None) -> float:
    """把可能来自 SQLite 的 naive datetime 统一成 UTC 时间戳，便于跨测试库比较先后。"""
    # 空值按 0 处理
    if value is None:
        return 0.0
    # naive 时间按 UTC 解释后转时间戳
    aware = value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value
    # 返回秒级时间戳
    return aware.timestamp()


async def _seed_platform(db: AsyncSession) -> tuple[Tenant, User]:
    """建平台租户与平台管理员账号。"""
    # 平台租户
    platform = Tenant(name="云栖平台", slug="platform", is_platform=True, status="active")
    db.add(platform)
    await db.flush()
    # 平台管理员账号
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
    return platform, admin


async def _seed_customer(db: AsyncSession, account: str) -> tuple[Tenant, User]:
    """走注册服务建一个客户租户与管理员账号。"""
    # 注册客户管理员
    result = await auth_service.register(
        db, RegisterRequest(tenant_name=f"客户{account}", account=account, password="pass123456", name=f"客户{account}")
    )
    # 查用户
    user = await db.get(User, result.user_id)
    # 查租户
    tenant = await db.get(Tenant, result.tenant_id)
    return tenant, user


async def _add_user(db: AsyncSession, tenant_id: str, phone: str) -> User:
    """给租户追加普通活跃用户。"""
    # 新建用户
    user = User(
        tenant_id=tenant_id,
        email=f"{phone}@test.com",
        phone=phone,
        password_hash=hash_password("pass123456"),
        name=f"用户{phone[-4:]}",
        status="active",
    )
    db.add(user)
    await db.flush()
    return user


async def test_admin_grant_tokens_all_adds_without_overwrite(db_session: AsyncSession) -> None:
    """全平台发放：每个活跃用户追加到账，不覆盖已消耗额度，并写通知与批次。"""
    platform, admin = await _seed_platform(db_session)
    tenant_a, user_a = await _seed_customer(db_session, "tenant-a@test.com")
    user_b = await _add_user(db_session, tenant_a.id, "13800000002")
    tenant_c, user_c = await _seed_customer(db_session, "tenant-c@test.com")
    # 用户 A 先领取试用额度并消耗 100
    await usage_service.ensure_trial_grant(db_session, tenant_a.id, user_a.id)
    before = await usage_service.get_balance(db_session, tenant_a.id, user_a.id)
    await usage_service.consume(db_session, tenant_id=tenant_a.id, user_id=user_a.id, amount=100, idempotency_key="pre-grant")
    # 全平台每人发放 500
    result = await usage_service.admin_grant_tokens(
        db_session,
        operator_id=admin.id,
        operator_tenant_id=platform.id,
        scope="all",
        tenant_id=None,
        user_id=None,
        amount=500,
        reason="测试发放",
    )
    # 4 个活跃用户（平台管理员 + 3 个客户用户）
    assert result.recipient_count == 4
    assert result.total_amount == 2000
    # 用户 A 余额 = 原余额 - 100 + 500
    after_a = await usage_service.get_balance(db_session, tenant_a.id, user_a.id)
    assert after_a.balance == before.balance - 100 + 500
    # 同租户用户 B 与另一个租户用户 C 也各自到账 500
    assert (await usage_service.get_balance(db_session, tenant_a.id, user_b.id)).balance == 500
    assert (await usage_service.get_balance(db_session, tenant_c.id, user_c.id)).balance == 500
    # 用户 A 收到一条到账通知
    center_a = await notif_service.get_center(db_session, tenant_id=tenant_a.id, user_id=user_a.id)
    assert any(item.kind == "token_grant" for item in center_a.notifications)
    # 发放批次可查到
    batches = await usage_service.list_grant_batches(db_session)
    assert batches and batches[0].id == result.batch_id
    assert batches[0].amount_per_user == 500


async def test_admin_grant_tokens_single_user_and_validation(db_session: AsyncSession) -> None:
    """指定单个用户发放只影响该用户；非法数量或范围报错。"""
    platform, admin = await _seed_platform(db_session)
    tenant, user_a = await _seed_customer(db_session, "tenant-single@test.com")
    user_b = await _add_user(db_session, tenant.id, "13800000003")
    # 只给用户 A 发放 300
    result = await usage_service.admin_grant_tokens(
        db_session,
        operator_id=admin.id,
        operator_tenant_id=platform.id,
        scope="user",
        tenant_id=None,
        user_id=user_a.id,
        amount=300,
        reason="单人补偿",
    )
    assert result.recipient_count == 1
    assert (await usage_service.get_balance(db_session, tenant.id, user_a.id)).balance == 300
    assert (await usage_service.get_balance(db_session, tenant.id, user_b.id)).balance == 0
    # 0 数量拒绝
    with pytest.raises(AppError):
        await usage_service.admin_grant_tokens(
            db_session,
            operator_id=admin.id,
            operator_tenant_id=platform.id,
            scope="user",
            tenant_id=None,
            user_id=user_a.id,
            amount=0,
            reason="",
        )
    # 指定租户但不传租户 ID 拒绝
    with pytest.raises(AppError):
        await usage_service.admin_grant_tokens(
            db_session,
            operator_id=admin.id,
            operator_tenant_id=platform.id,
            scope="tenant",
            tenant_id=None,
            user_id=None,
            amount=10,
            reason="",
        )


async def test_announcement_login_popup_and_read_once(db_session: AsyncSession) -> None:
    """官方公告：未读登录弹窗出现一次，标记已读后不再弹；指定用户公告不影响他人。"""
    platform, admin = await _seed_platform(db_session)
    tenant, user_a = await _seed_customer(db_session, "tenant-notice@test.com")
    user_b = await _add_user(db_session, tenant.id, "13800000004")
    # 发布全平台登录弹窗公告
    created = await notif_service.create_announcement(
        db_session,
        tenant_id=platform.id,
        publisher_id=admin.id,
        payload=AnnouncementCreateRequest(
            title="系统升级通知",
            content="今晚 23:00 进行升级维护",
            level="important",
            audience_type="all",
            pinned=True,
            show_on_login=True,
        ),
    )
    # 用户 A 汇总能看到弹窗
    summary_a = await notif_service.get_summary(db_session, tenant_id=tenant.id, user_id=user_a.id)
    assert summary_a.unread_count == 1
    assert len(summary_a.login_popups) == 1
    assert summary_a.login_popups[0].id == created.id
    # 标记已读
    await notif_service.mark_announcement_read(db_session, tenant_id=tenant.id, user_id=user_a.id, announcement_id=created.id)
    # 已读用户不再弹窗，中心显示已读
    summary_again = await notif_service.get_summary(db_session, tenant_id=tenant.id, user_id=user_a.id)
    assert summary_again.unread_count == 0
    assert summary_again.login_popups == []
    center_a = await notif_service.get_center(db_session, tenant_id=tenant.id, user_id=user_a.id)
    assert center_a.announcements[0].read is True
    # 用户 B 未读仍能看到弹窗
    summary_b = await notif_service.get_summary(db_session, tenant_id=tenant.id, user_id=user_b.id)
    assert summary_b.unread_count == 1
    # 指定用户 A 的公告，用户 B 看不到
    await notif_service.create_announcement(
        db_session,
        tenant_id=platform.id,
        publisher_id=admin.id,
        payload=AnnouncementCreateRequest(
            title="个人提醒",
            content="仅用户 A 可见",
            audience_type="user",
            audience_user_id=user_a.id,
            show_on_login=True,
        ),
    )
    center_b = await notif_service.get_center(db_session, tenant_id=tenant.id, user_id=user_b.id)
    assert all(item.title != "个人提醒" for item in center_b.announcements)
    # 平台管理员标记全部已读后未读清零
    await notif_service.mark_all_read(db_session, tenant_id=tenant.id, user_id=user_b.id)
    assert (await notif_service.get_summary(db_session, tenant_id=tenant.id, user_id=user_b.id)).unread_count == 0
    # 删除公告后用户中心不再出现
    await notif_service.delete_announcement(
        db_session, tenant_id=platform.id, operator_id=admin.id, announcement_id=created.id
    )
    center_after_delete = await notif_service.get_center(db_session, tenant_id=tenant.id, user_id=user_b.id)
    assert all(item.id != created.id for item in center_after_delete.announcements)


async def test_official_agent_readonly_and_subscription_gate(db_session: AsyncSession) -> None:
    """官方智能体：普通用户只看摘要，未订阅不能拿运行配置，订阅后可用；管理员看完整配置。"""
    platform, admin = await _seed_platform(db_session)
    tenant, user = await _seed_customer(db_session, "tenant-agent@test.com")
    # 上传一个免费官方 MCP
    mcp = await mcp_service.create_item(
        db_session,
        tenant_id=platform.id,
        user_id=admin.id,
        payload=McpMarketItemCreate(
            name="官方房产数据 MCP",
            transport="streamable-http",
            url="https://mcp.example.com/mcp",
            subscription_type="free",
        ),
    )
    # 发布引用该 MCP 的官方智能体
    created = await agent_service.create_agent(
        db_session,
        tenant_id=platform.id,
        operator_id=admin.id,
        payload=OfficialAgentCreateRequest(
            name="官方估价助手",
            description="只读官方智能体",
            system_prompt="完整机密系统提示词",
            mcp_item_ids=[mcp.id],
            capability_notes="擅长房产估价",
        ),
    )
    # 用户未订阅：公开列表 ready=False，提示缺失能力，且不暴露完整提示词字段
    public_list = await agent_service.list_public_agents(
        db_session, viewer_tenant_id=tenant.id, viewer_user_id=user.id
    )
    assert len(public_list) == 1
    item = public_list[0]
    assert item.ready is False
    assert item.missing_capabilities == ["官方房产数据 MCP"]
    assert item.prompt_preview == "完整机密系统提示词"[:180]
    assert not hasattr(item, "system_prompt")
    # 未订阅读取运行时配置被拒绝
    with pytest.raises(AppError) as exc:
        await agent_service.get_runtime_agent(
            db_session, agent_id=created.id, viewer_tenant_id=tenant.id, viewer_user_id=user.id
        )
    assert exc.value.status_code == 403
    # 在用户真实租户下申请免费订阅，自动生效
    await sub_service.request_subscription(
        db_session, tenant_id=tenant.id, user_id=user.id, item_type="mcp", item_id=mcp.id
    )
    # 再查公开列表：ready=True 且能力显示已订阅
    refreshed = await agent_service.get_public_agent(
        db_session, agent_id=created.id, viewer_tenant_id=tenant.id, viewer_user_id=user.id
    )
    assert refreshed.ready is True
    assert refreshed.missing_capabilities == []
    assert refreshed.mcp_capabilities[0].subscribed is True
    # 运行时接口返回完整系统提示词
    runtime = await agent_service.get_runtime_agent(
        db_session, agent_id=created.id, viewer_tenant_id=tenant.id, viewer_user_id=user.id
    )
    assert runtime["system_prompt"] == "完整机密系统提示词"
    # 管理端视图包含完整提示词与原始引用 ID
    admin_list = await agent_service.admin_list_agents(db_session, tenant_id=platform.id)
    assert admin_list[0].system_prompt == "完整机密系统提示词"
    assert admin_list[0].mcp_item_ids == [mcp.id]


async def test_official_agent_republish_updates_public_and_runtime(db_session: AsyncSession) -> None:
    """官方智能体迭代：编辑后重新发布必须刷新公开摘要、最近发布时间与运行时完整提示词。"""
    platform, admin = await _seed_platform(db_session)
    tenant, user = await _seed_customer(db_session, "tenant-agent-iterate@test.com")
    # 上传免费官方 MCP 并订阅，保证运行时接口可用
    mcp = await mcp_service.create_item(
        db_session,
        tenant_id=platform.id,
        user_id=admin.id,
        payload=McpMarketItemCreate(
            name="官方迭代测试 MCP",
            transport="streamable-http",
            url="https://mcp.example.com/mcp",
            subscription_type="free",
        ),
    )
    # 首次发布官方智能体（第一版提示词）
    created = await agent_service.create_agent(
        db_session,
        tenant_id=platform.id,
        operator_id=admin.id,
        payload=OfficialAgentCreateRequest(
            name="迭代官方助手",
            description="第一版简介",
            system_prompt="第一版提示词：先给结论",
            mcp_item_ids=[mcp.id],
        ),
    )
    # 用户订阅后能读到第一版运行配置
    await sub_service.request_subscription(
        db_session, tenant_id=tenant.id, user_id=user.id, item_type="mcp", item_id=mcp.id
    )
    runtime_v1 = await agent_service.get_runtime_agent(
        db_session, agent_id=created.id, viewer_tenant_id=tenant.id, viewer_user_id=user.id
    )
    assert runtime_v1["system_prompt"] == "第一版提示词：先给结论"
    # 管理员编辑后继续发布（第二版提示词）
    updated = await agent_service.update_agent(
        db_session,
        tenant_id=platform.id,
        operator_id=admin.id,
        agent_id=created.id,
        payload=OfficialAgentUpdateRequest(
            name="迭代官方助手",
            description="第二版简介",
            system_prompt="第二版提示词：先核对楼盘再回答",
            mcp_item_ids=[mcp.id],
        ),
    )
    # 最近发布时间刷新为本次重新发布时刻，更新时间同步刷新
    assert updated.status == "published"
    assert updated.published_at is not None and _ts(updated.published_at) >= _ts(created.published_at)
    assert updated.updated_at is not None and _ts(updated.updated_at) >= _ts(created.updated_at)
    # 普通用户公开列表立即看到第二版内容
    public_list = await agent_service.list_public_agents(
        db_session, viewer_tenant_id=tenant.id, viewer_user_id=user.id
    )
    item = next(agent for agent in public_list if agent.id == created.id)
    assert item.description == "第二版简介"
    assert item.prompt_preview == "第二版提示词：先核对楼盘再回答"[:180]
    assert item.published_at is not None and _ts(item.published_at) >= _ts(created.published_at)
    # 运行时接口返回第二版完整提示词
    runtime_v2 = await agent_service.get_runtime_agent(
        db_session, agent_id=created.id, viewer_tenant_id=tenant.id, viewer_user_id=user.id
    )
    assert runtime_v2["system_prompt"] == "第二版提示词：先核对楼盘再回答"
    # 下架后公开列表不可见，且保留上次发布时间
    await agent_service.update_agent(
        db_session,
        tenant_id=platform.id,
        operator_id=admin.id,
        agent_id=created.id,
        payload=OfficialAgentUpdateRequest(
            name="迭代官方助手",
            description="第二版简介",
            system_prompt="第二版提示词：先核对楼盘再回答",
            mcp_item_ids=[mcp.id],
            status="offline",
        ),
    )
    after_offline = await agent_service.list_public_agents(
        db_session, viewer_tenant_id=tenant.id, viewer_user_id=user.id
    )
    assert all(agent.id != created.id for agent in after_offline)
    # 再次重新上架后重新可见并刷新最近发布时间
    republished = await agent_service.update_agent(
        db_session,
        tenant_id=platform.id,
        operator_id=admin.id,
        agent_id=created.id,
        payload=OfficialAgentUpdateRequest(
            name="迭代官方助手",
            description="第二版简介",
            system_prompt="第三版提示词：补充税费口径",
            mcp_item_ids=[mcp.id],
        ),
    )
    assert republished.published_at is not None and _ts(republished.published_at) >= _ts(updated.published_at)
    runtime_v3 = await agent_service.get_runtime_agent(
        db_session, agent_id=created.id, viewer_tenant_id=tenant.id, viewer_user_id=user.id
    )
    assert runtime_v3["system_prompt"] == "第三版提示词：补充税费口径"


async def test_subscription_review_writes_applicant_notification(db_session: AsyncSession) -> None:
    """订阅审批通过/驳回后给申请人写个人通知。"""
    platform, admin = await _seed_platform(db_session)
    tenant, user = await _seed_customer(db_session, "tenant-review@test.com")
    # 上传按时间官方 MCP
    mcp = await mcp_service.create_item(
        db_session,
        tenant_id=platform.id,
        user_id=admin.id,
        payload=McpMarketItemCreate(
            name="按时间官方工具",
            transport="streamable-http",
            url="https://mcp.example.com/mcp",
            subscription_type="time",
            duration_days=7,
        ),
    )
    # 用户提交订阅申请，进入待审批
    sub = await sub_service.request_subscription(
        db_session, tenant_id=tenant.id, user_id=user.id, item_type="mcp", item_id=mcp.id
    )
    # 平台管理员审批通过
    await sub_service.review_subscription(
        db_session,
        reviewer_id=admin.id,
        reviewer_tenant_id=platform.id,
        subscription_id=sub.id,
        action="approve",
        note="测试通过",
    )
    # 申请人信息中心出现审批通过通知
    center = await notif_service.get_center(db_session, tenant_id=tenant.id, user_id=user.id)
    assert any("通过" in item.title for item in center.notifications)


async def test_delete_official_mcp_cleans_official_agent_reference(db_session: AsyncSession) -> None:
    """删除官方 MCP 后自动清理官方智能体引用，避免残留失效 ID 导致编辑保存失败。"""
    platform, admin = await _seed_platform(db_session)
    # 上传两个官方 MCP
    keep = await mcp_service.create_item(
        db_session,
        tenant_id=platform.id,
        user_id=admin.id,
        payload=McpMarketItemCreate(
            name="保留的官方 MCP",
            transport="streamable-http",
            url="https://mcp.example.com/keep",
            subscription_type="free",
        ),
    )
    removed = await mcp_service.create_item(
        db_session,
        tenant_id=platform.id,
        user_id=admin.id,
        payload=McpMarketItemCreate(
            name="将删除的官方 MCP",
            transport="streamable-http",
            url="https://mcp.example.com/removed",
            subscription_type="free",
        ),
    )
    # 发布同时引用两个 MCP 的官方智能体
    agent = await agent_service.create_agent(
        db_session,
        tenant_id=platform.id,
        operator_id=admin.id,
        payload=OfficialAgentCreateRequest(
            name="引用清理测试助手",
            system_prompt="测试提示词",
            mcp_item_ids=[keep.id, removed.id],
        ),
    )
    # 删除其中一个官方 MCP
    await mcp_service.delete_item(
        db_session, tenant_id=platform.id, user_id=admin.id, item_id=removed.id
    )
    # 管理端视图里引用已自动清理，且没有失效引用
    admin_list = await agent_service.admin_list_agents(db_session, tenant_id=platform.id)
    target = next(item for item in admin_list if item.id == agent.id)
    assert target.mcp_item_ids == [keep.id]
    assert target.missing_mcp_item_ids == []
    # 删除后仍可直接保存编辑（不再报“引用的 MCP 条目不存在或未上架”）
    updated = await agent_service.update_agent(
        db_session,
        tenant_id=platform.id,
        operator_id=admin.id,
        agent_id=agent.id,
        payload=OfficialAgentUpdateRequest(
            name="引用清理测试助手",
            system_prompt="更新后的提示词",
            mcp_item_ids=[keep.id],
        ),
    )
    assert updated.mcp_item_ids == [keep.id]


async def test_official_agent_admin_view_reports_missing_reference(db_session: AsyncSession) -> None:
    """存量脏数据场景：官方智能体带已失效引用时，管理端明确返回失效 ID 且保存报错指明该 ID。"""
    platform, admin = await _seed_platform(db_session)
    # 上传一个官方 MCP 并创建智能体
    mcp = await mcp_service.create_item(
        db_session,
        tenant_id=platform.id,
        user_id=admin.id,
        payload=McpMarketItemCreate(
            name="存量官方 MCP",
            transport="streamable-http",
            url="https://mcp.example.com/legacy",
            subscription_type="free",
        ),
    )
    agent = await agent_service.create_agent(
        db_session,
        tenant_id=platform.id,
        operator_id=admin.id,
        payload=OfficialAgentCreateRequest(
            name="存量脏数据助手",
            system_prompt="测试提示词",
            mcp_item_ids=[mcp.id],
        ),
    )
    # 绕过删除清理逻辑，直接模拟历史遗留的失效 ID
    from app.modules.official_agents.models import OfficialAgent

    row = await db_session.get(OfficialAgent, agent.id)
    row.mcp_item_ids = [mcp.id, "stale-mcp-id"]
    await db_session.flush()
    # 管理端视图标出失效引用 ID
    admin_list = await agent_service.admin_list_agents(db_session, tenant_id=platform.id)
    target = next(item for item in admin_list if item.id == agent.id)
    assert target.missing_mcp_item_ids == ["stale-mcp-id"]
    # 未移除失效引用直接保存：报错信息必须指明该失效 ID
    with pytest.raises(AppError) as exc:
        await agent_service.update_agent(
            db_session,
            tenant_id=platform.id,
            operator_id=admin.id,
            agent_id=agent.id,
            payload=OfficialAgentUpdateRequest(
                name="存量脏数据助手",
                system_prompt="测试提示词",
                mcp_item_ids=[mcp.id, "stale-mcp-id"],
            ),
        )
    assert "stale-mcp-id" in exc.value.message


async def test_reject_official_mcp_revokes_access_and_references(db_session: AsyncSession) -> None:
    """已上架官方 MCP 被驳回后：订阅清空、官方智能体引用自动清理，未上架条目不再被能力解析当成可用。"""
    platform, admin = await _seed_platform(db_session)
    # 客户租户与管理员
    customer, customer_user = await _seed_customer(db_session, "reject-clean@test.com")
    # 上传免费官方 MCP
    mcp = await mcp_service.create_item(
        db_session,
        tenant_id=platform.id,
        user_id=admin.id,
        payload=McpMarketItemCreate(
            name="待下架官方 MCP",
            transport="streamable-http",
            url="https://mcp.example.com/reject",
            subscription_type="free",
        ),
    )
    # 客户订阅（免费自动生效）
    sub = await sub_service.request_subscription(
        db_session, tenant_id=customer.id, user_id=customer_user.id, item_type="mcp", item_id=mcp.id
    )
    assert sub.status == "active"
    # 创建引用该 MCP 的官方智能体
    agent = await agent_service.create_agent(
        db_session,
        tenant_id=platform.id,
        operator_id=admin.id,
        payload=OfficialAgentCreateRequest(
            name="驳回清理测试助手",
            system_prompt="测试提示词",
            mcp_item_ids=[mcp.id],
        ),
    )
    # 平台管理员驳回已上架条目
    rejected = await mcp_service.review_item(
        db_session,
        tenant_id=platform.id,
        reviewer_id=admin.id,
        item_id=mcp.id,
        action="reject",
        note="安全复核未通过",
    )
    assert rejected.status == "rejected"
    # 订阅已被清空，不再放行访问
    allowed, active_sub, _reason = await sub_service.check_access(
        db_session, tenant_id=customer.id, user_id=customer_user.id, item_type="mcp", item_id=mcp.id
    )
    assert allowed is False and active_sub is None
    # 官方智能体引用已自动清理
    admin_list = await agent_service.admin_list_agents(db_session, tenant_id=platform.id)
    target = next(item for item in admin_list if item.id == agent.id)
    assert target.mcp_item_ids == []
    assert target.missing_mcp_item_ids == []
    # 即使存在历史脏引用，已驳回条目也按失效引用处理，不进入公开能力列表
    from app.modules.official_agents.models import OfficialAgent

    row = await db_session.get(OfficialAgent, agent.id)
    row.mcp_item_ids = [mcp.id]
    await db_session.flush()
    admin_list_after = await agent_service.admin_list_agents(db_session, tenant_id=platform.id)
    target_after = next(item for item in admin_list_after if item.id == agent.id)
    assert target_after.mcp_capabilities == []
    assert target_after.missing_mcp_item_ids == [mcp.id]