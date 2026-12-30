"""官方智能体业务规则：平台发布管理、普通用户只读列表、能力订阅门控。"""

from datetime import datetime, timezone

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.modules.audit import service as audit_service
from app.modules.auth import repository as auth_repo
from app.modules.mcp_market import repository as mcp_market_repo
from app.modules.official_agents import repository as agent_repo
from app.modules.official_agents.models import OfficialAgent
from app.modules.official_agents.schemas import (
    OfficialAgentAdminView,
    OfficialAgentCapability,
    OfficialAgentCreateRequest,
    OfficialAgentUpdateRequest,
    OfficialAgentView,
)
from app.modules.skill_market import repository as skill_market_repo
from app.modules.subscriptions import service as sub_service


def _now() -> datetime:
    """统一取 UTC 当前时间。"""
    return datetime.now(timezone.utc)


def _clean_ids(values: list[str]) -> list[str]:
    """清洗能力 ID 列表：去空去重并保持顺序。"""
    # 结果列表
    result: list[str] = []
    # 逐项清理
    for value in values:
        # 转字符串去空白
        item = str(value or "").strip()
        # 非空且未出现才加入
        if item and item not in result:
            result.append(item)
    # 返回去重结果
    return result


async def _active_sub_keys(db: AsyncSession, *, tenant_id: str, user_id: str) -> set[str]:
    """查当前用户所有生效中的订阅键（item_type:item_id），用于能力门控。"""
    # 取本人订阅列表（服务层会顺带刷新到期状态）
    subs = await sub_service.list_my_subscriptions(db, tenant_id=tenant_id, user_id=user_id)
    # 只保留 active 且未到期的订阅
    now = _now()
    active: set[str] = set()
    for sub in subs:
        # 非 active 跳过
        if sub.status != "active":
            continue
        # 按时间到期但尚未刷新时也视为不可用
        expires = sub.expires_at
        if expires is not None:
            # naive 转 UTC
            expires = expires.replace(tzinfo=timezone.utc) if expires.tzinfo is None else expires
            # 已过期跳过
            if expires <= now:
                continue
        # 记录生效订阅键
        active.add(f"{sub.item_type}:{sub.item_id}")
    # 返回集合
    return active


async def _resolve_capability(
    db: AsyncSession, *, platform_tenant_id: str, item_type: str, item_id: str, active_subs: set[str] | None
) -> OfficialAgentCapability | None:
    """解析单个 MCP / Skill 能力条目，返回名称、订阅方式与当前用户订阅状态。"""
    # 按类型查平台官方市场条目
    if item_type == "mcp":
        # MCP 条目
        item = await mcp_market_repo.get_item(db, tenant_id=platform_tenant_id, item_id=item_id)
    else:
        # Skill 条目
        item = await skill_market_repo.get_item(db, tenant_id=platform_tenant_id, item_id=item_id)
    # 条目已被删除，或处于待审核/已驳回等未上架状态，都视为不可用，与保存官方智能体时的校验口径保持一致
    if item is None or item.status != "approved":
        # 不可用返回空
        return None
    # 当前用户是否已订阅
    subscribed = active_subs is not None and f"{item_type}:{item.id}" in active_subs
    # 组装能力视图
    return OfficialAgentCapability(
        item_type=item_type,
        item_id=item.id,
        name=item.name,
        publisher=getattr(item, "publisher", "") or "",
        subscription_type=getattr(item, "subscription_type", "free") or "free",
        duration_days=getattr(item, "duration_days", None),
        total_calls=getattr(item, "total_calls", None),
        subscribed=subscribed,
    )


async def _resolve_capabilities(
    db: AsyncSession, *, agent: OfficialAgent, active_subs: set[str] | None
) -> tuple[list[OfficialAgentCapability], list[OfficialAgentCapability], list[str], list[str]]:
    """解析一个官方智能体引用的全部 MCP 与 Skill 能力，同时返回已失效（被删除）的引用 ID。"""
    # MCP 能力列表
    mcp_caps: list[OfficialAgentCapability] = []
    # 已失效的 MCP 引用 ID 列表
    missing_mcp_ids: list[str] = []
    for item_id in agent.mcp_item_ids or []:
        # 解析单条
        cap = await _resolve_capability(
            db,
            platform_tenant_id=agent.tenant_id,
            item_type="mcp",
            item_id=item_id,
            active_subs=active_subs,
        )
        # 存在的才展示，不存在的记录为失效引用
        if cap is not None:
            mcp_caps.append(cap)
        else:
            missing_mcp_ids.append(item_id)
    # Skill 能力列表
    skill_caps: list[OfficialAgentCapability] = []
    # 已失效的 Skill 引用 ID 列表
    missing_skill_ids: list[str] = []
    for item_id in agent.skill_item_ids or []:
        # 解析单条
        cap = await _resolve_capability(
            db,
            platform_tenant_id=agent.tenant_id,
            item_type="skill",
            item_id=item_id,
            active_subs=active_subs,
        )
        # 存在的才展示，不存在的记录为失效引用
        if cap is not None:
            skill_caps.append(cap)
        else:
            missing_skill_ids.append(item_id)
    # 返回两组能力与两组失效引用
    return mcp_caps, skill_caps, missing_mcp_ids, missing_skill_ids


async def _publisher_name(db: AsyncSession, user_id: str) -> str:
    """取发布人显示名。"""
    # 查用户
    user = await auth_repo.get_user_by_id(db, user_id)
    # 不存在回退 ID
    if user is None:
        return user_id
    # 优先姓名，其次邮箱/手机号
    return user.name or str(user.email or user.phone or user.id)


async def _build_public_views(
    db: AsyncSession, agents: list[OfficialAgent], *, viewer_tenant_id: str, viewer_user_id: str
) -> list[OfficialAgentView]:
    """批量组装普通用户只读视图，并对每个能力计算当前用户订阅状态。"""
    # 当前用户生效订阅集合只查一次
    active_subs = await _active_sub_keys(db, tenant_id=viewer_tenant_id, user_id=viewer_user_id)
    # 发布人名称缓存
    publisher_cache: dict[str, str] = {}
    # 结果列表
    views: list[OfficialAgentView] = []
    for agent in agents:
        # 解析能力
        mcp_caps, skill_caps, _, _ = await _resolve_capabilities(db, agent=agent, active_subs=active_subs)
        # 缺失能力名称
        missing = [cap.name for cap in [*mcp_caps, *skill_caps] if not cap.subscribed]
        # 发布人名称
        if agent.created_by not in publisher_cache:
            publisher_cache[agent.created_by] = await _publisher_name(db, agent.created_by)
        # 系统提示词摘要（保护提示词细节但让用户看懂角色定位）
        prompt_preview = (agent.system_prompt or "").strip().replace("\n", " ")[:180]
        # 组装视图
        views.append(
            OfficialAgentView(
                id=agent.id,
                name=agent.name,
                icon=agent.icon or "🤖",
                description=agent.description or "",
                prompt_preview=prompt_preview,
                model_id=agent.model_id or "",
                model_name=agent.model_name or ("跟随当前模型" if not agent.model_id else agent.model_id),
                temperature=float(agent.temperature),
                capability_notes=agent.capability_notes or "",
                mcp_capabilities=mcp_caps,
                skill_capabilities=skill_caps,
                ready=len(missing) == 0,
                missing_capabilities=missing,
                publisher_name=publisher_cache[agent.created_by],
                published_at=agent.published_at,
                updated_at=agent.updated_at,
            )
        )
    # 返回视图列表
    return views


async def list_public_agents(
    db: AsyncSession, *, viewer_tenant_id: str, viewer_user_id: str
) -> list[OfficialAgentView]:
    """普通用户查看已发布的官方智能体列表（只读）。"""
    # 查全平台已发布官方智能体
    all_published = await _list_all_published_across_platform(db)
    # 组装公开视图
    return await _build_public_views(
        db, all_published, viewer_tenant_id=viewer_tenant_id, viewer_user_id=viewer_user_id
    )


async def _list_all_published_across_platform(db: AsyncSession) -> list[OfficialAgent]:
    """查询全部平台租户已发布官方智能体（官方内容只在平台租户，服务层统一入口）。"""
    # 直接按 published 查询，避免调用方传错租户 ID
    from sqlalchemy import select

    from app.modules.official_agents.models import OfficialAgent as Model

    # 查询
    result = await db.execute(
        select(Model).where(Model.status == "published").order_by(Model.published_at.desc())
    )
    # 返回列表
    return list(result.scalars().all())


async def get_public_agent(
    db: AsyncSession, *, agent_id: str, viewer_tenant_id: str, viewer_user_id: str
) -> OfficialAgentView:
    """普通用户查看单个已发布官方智能体详情（只读）。"""
    # 只允许已发布
    agent = await agent_repo.get_published_by_id(db, agent_id=agent_id)
    # 不存在 404
    if agent is None:
        raise AppError("OFFICIAL_AGENT_NOT_FOUND", "官方智能体不存在或已下架", 404)
    # 组装公开视图
    views = await _build_public_views(
        db, [agent], viewer_tenant_id=viewer_tenant_id, viewer_user_id=viewer_user_id
    )
    # 返回第一条
    return views[0]


async def get_runtime_agent(
    db: AsyncSession, *, agent_id: str, viewer_tenant_id: str, viewer_user_id: str
) -> dict:
    """阶段 27：启动官方智能体时取完整运行配置；未订阅齐全时拒绝并返回缺失能力名称。"""
    # 只允许已发布
    agent = await agent_repo.get_published_by_id(db, agent_id=agent_id)
    # 不存在 404
    if agent is None:
        raise AppError("OFFICIAL_AGENT_NOT_FOUND", "官方智能体不存在或已下架", 404)
    # 计算当前用户订阅状态
    views = await _build_public_views(
        db, [agent], viewer_tenant_id=viewer_tenant_id, viewer_user_id=viewer_user_id
    )
    # 取公开视图
    view = views[0]
    # 方案 A：订阅未齐全时禁止读取完整提示词
    if not view.ready:
        missing = "、".join(view.missing_capabilities) or "所需官方能力"
        raise AppError("OFFICIAL_AGENT_NOT_READY", f"请先订阅以下官方能力后再使用：{missing}", 403)
    # 在公开视图基础上补充完整系统提示词
    data = view.model_dump()
    data["system_prompt"] = agent.system_prompt or ""
    return data


async def _validate_agent_refs(
    db: AsyncSession, *, tenant_id: str, mcp_item_ids: list[str], skill_item_ids: list[str]
) -> tuple[list[str], list[str]]:
    """校验官方智能体引用的 MCP / Skill 条目必须存在且属于平台官方已上架内容。"""
    # 清洗 ID
    mcp_ids = _clean_ids(mcp_item_ids)
    skill_ids = _clean_ids(skill_item_ids)
    # 校验 MCP
    for item_id in mcp_ids:
        item = await mcp_market_repo.get_item(db, tenant_id=tenant_id, item_id=item_id)
        # 条目已被删除时直接指出失效 ID，方便管理员定位并在编辑弹窗中移除
        if item is None:
            raise AppError(
                "OFFICIAL_AGENT_CAPABILITY_INVALID",
                f"引用的 MCP 条目不存在或已被删除（ID：{item_id}），请移除该失效引用后重试",
                400,
            )
        # 条目存在但未上架时给出名称，避免和「不存在」混为同一条提示
        if item.status != "approved":
            raise AppError(
                "OFFICIAL_AGENT_CAPABILITY_INVALID",
                f"引用的 MCP 条目尚未上架：{item.name}（ID：{item_id}）",
                400,
            )
    # 校验 Skill
    for item_id in skill_ids:
        item = await skill_market_repo.get_item(db, tenant_id=tenant_id, item_id=item_id)
        # 条目已被删除时直接指出失效 ID
        if item is None:
            raise AppError(
                "OFFICIAL_AGENT_CAPABILITY_INVALID",
                f"引用的 Skill 条目不存在或已被删除（ID：{item_id}），请移除该失效引用后重试",
                400,
            )
        # 条目存在但未上架时给出名称
        if item.status != "approved":
            raise AppError(
                "OFFICIAL_AGENT_CAPABILITY_INVALID",
                f"引用的 Skill 条目尚未上架：{item.name}（ID：{item_id}）",
                400,
            )
    # 返回清洗后的 ID
    return mcp_ids, skill_ids


async def _build_admin_view(db: AsyncSession, agent: OfficialAgent) -> OfficialAgentAdminView:
    """组装管理端完整配置视图（不计算订阅状态，能力带名称与策略，并标出已失效引用）。"""
    # 解析能力时传 active_subs=None，管理端不关心订阅状态
    mcp_caps, skill_caps, missing_mcp_ids, missing_skill_ids = await _resolve_capabilities(
        db, agent=agent, active_subs=None
    )
    # 名称
    publisher = await _publisher_name(db, agent.created_by)
    # 返回管理端视图
    return OfficialAgentAdminView(
        id=agent.id,
        name=agent.name,
        icon=agent.icon or "🤖",
        description=agent.description or "",
        system_prompt=agent.system_prompt or "",
        model_id=agent.model_id or "",
        model_name=agent.model_name or "",
        temperature=float(agent.temperature),
        mcp_item_ids=list(agent.mcp_item_ids or []),
        skill_item_ids=list(agent.skill_item_ids or []),
        capability_notes=agent.capability_notes or "",
        status=agent.status,
        mcp_capabilities=mcp_caps,
        skill_capabilities=skill_caps,
        missing_mcp_item_ids=missing_mcp_ids,
        missing_skill_item_ids=missing_skill_ids,
        publisher_name=publisher,
        published_at=agent.published_at,
        updated_at=agent.updated_at,
    )


async def admin_list_agents(db: AsyncSession, *, tenant_id: str) -> list[OfficialAgentAdminView]:
    """平台管理员/开发者查看全部官方智能体配置。"""
    # 查全部（含下架）
    agents = await agent_repo.list_all(db, tenant_id=tenant_id)
    # 逐个组装视图
    return [await _build_admin_view(db, item) for item in agents]


async def create_agent(
    db: AsyncSession,
    *,
    tenant_id: str,
    operator_id: str,
    payload: OfficialAgentCreateRequest,
) -> OfficialAgentAdminView:
    """平台管理员/开发者发布官方智能体。"""
    # 校验名称与提示词
    name = payload.name.strip()
    system_prompt = payload.system_prompt.strip()
    if not name or not system_prompt:
        raise AppError("OFFICIAL_AGENT_INVALID", "官方智能体名称和系统提示词不能为空", 400)
    # 校验引用的能力
    mcp_ids, skill_ids = await _validate_agent_refs(
        db,
        tenant_id=tenant_id,
        mcp_item_ids=payload.mcp_item_ids,
        skill_item_ids=payload.skill_item_ids,
    )
    # 当前时间
    now = _now()
    # 新建对象
    item = OfficialAgent(
        tenant_id=tenant_id,
        name=name,
        icon=(payload.icon or "🤖").strip()[:16] or "🤖",
        description=payload.description.strip()[:200],
        system_prompt=system_prompt[:12000],
        model_id=payload.model_id.strip()[:120],
        model_name=payload.model_name.strip()[:120],
        temperature=round(min(1, max(0, float(payload.temperature))), 2),
        mcp_item_ids=mcp_ids,
        skill_item_ids=skill_ids,
        capability_notes=payload.capability_notes.strip()[:3000],
        status=payload.status,
        created_by=operator_id,
        updated_by=operator_id,
        published_at=now if payload.status == "published" else None,
    )
    # 入库
    await agent_repo.create_item(db, item=item)
    # 写审计
    await audit_service.record(
        db,
        action="official_agent.created",
        tenant_id=tenant_id,
        user_id=operator_id,
        detail={"agent_id": item.id, "name": item.name, "status": item.status},
    )
    # 返回管理端视图
    return await _build_admin_view(db, item)


async def update_agent(
    db: AsyncSession,
    *,
    tenant_id: str,
    operator_id: str,
    agent_id: str,
    payload: OfficialAgentUpdateRequest,
) -> OfficialAgentAdminView:
    """平台管理员/开发者更新官方智能体配置。"""
    # 查现有条目
    item = await agent_repo.get_item(db, tenant_id=tenant_id, agent_id=agent_id)
    # 不存在 404
    if item is None:
        raise AppError("OFFICIAL_AGENT_NOT_FOUND", "官方智能体不存在或无权编辑", 404)
    # 校验名称与提示词
    name = payload.name.strip()
    system_prompt = payload.system_prompt.strip()
    if not name or not system_prompt:
        raise AppError("OFFICIAL_AGENT_INVALID", "官方智能体名称和系统提示词不能为空", 400)
    # 校验引用能力
    mcp_ids, skill_ids = await _validate_agent_refs(
        db,
        tenant_id=tenant_id,
        mcp_item_ids=payload.mcp_item_ids,
        skill_item_ids=payload.skill_item_ids,
    )
    # 更新字段
    item.name = name
    item.icon = (payload.icon or "🤖").strip()[:16] or "🤖"
    item.description = payload.description.strip()[:200]
    item.system_prompt = system_prompt[:12000]
    item.model_id = payload.model_id.strip()[:120]
    item.model_name = payload.model_name.strip()[:120]
    item.temperature = round(min(1, max(0, float(payload.temperature))), 2)
    item.mcp_item_ids = mcp_ids
    item.skill_item_ids = skill_ids
    item.capability_notes = payload.capability_notes.strip()[:3000]
    item.status = payload.status
    item.updated_by = operator_id
    # 统一取本次更新时间：已发布状态每次保存都视为「重新发布」，刷新最近发布时间
    now = _now()
    # 已发布（首次发布或编辑后继续发布）记录最近一次发布时间；下架时保留上次发布时间
    if payload.status == "published":
        item.published_at = now
    # 刷新更新时间
    item.updated_at = now
    # flush
    await db.flush()
    # 写审计
    await audit_service.record(
        db,
        action="official_agent.updated",
        tenant_id=tenant_id,
        user_id=operator_id,
        detail={"agent_id": item.id, "name": item.name, "status": item.status},
    )
    # 返回管理端视图
    return await _build_admin_view(db, item)


async def delete_agent(
    db: AsyncSession, *, tenant_id: str, operator_id: str, agent_id: str
) -> None:
    """平台管理员/开发者删除官方智能体。"""
    # 查现有条目
    item = await agent_repo.get_item(db, tenant_id=tenant_id, agent_id=agent_id)
    # 不存在 404
    if item is None:
        raise AppError("OFFICIAL_AGENT_NOT_FOUND", "官方智能体不存在或已被删除", 404)
    # 记录名称用于审计
    name = item.name
    # 删除
    await agent_repo.delete_item(db, item=item)
    # 写审计
    await audit_service.record(
        db,
        action="official_agent.deleted",
        tenant_id=tenant_id,
        user_id=operator_id,
        detail={"agent_id": agent_id, "name": name},
    )