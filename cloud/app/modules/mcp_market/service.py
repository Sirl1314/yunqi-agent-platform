"""mcp_market 业务规则：官方 MCP 上传、社区发布与管理员审核闭环。"""

from datetime import datetime, timezone

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.modules.audit import service as audit_service
from app.modules.mcp_market import repository as mcp_market_repo
from app.modules.mcp_market.models import McpMarketItem
from app.modules.mcp_market.schemas import McpMarketDeleteResult, McpMarketItemCreate
from app.modules.official_agents import repository as official_agent_repo
from app.modules.subscriptions import service as subscription_service
from app.modules.subscriptions.policy import normalize_policy


async def list_items(
    db: AsyncSession, *, tenant_id: str, viewer_id: str, is_admin: bool
) -> list[McpMarketItem]:
    """列出当前租户的市场条目：管理员看全部，普通账号看已上架 + 本人发布。"""
    # 管理员全量
    if is_admin:
        # 走全量列表
        return await mcp_market_repo.list_items(db, tenant_id=tenant_id)
    # 普通账号按可见规则过滤
    return await mcp_market_repo.list_visible_items(db, tenant_id=tenant_id, viewer_id=viewer_id)


def _validate_payload(payload: McpMarketItemCreate) -> tuple[str, str, str]:
    """校验上传/发布请求体，返回 (name, transport, command/url 校验后的值)。"""
    # 名称去空白，空名称拒绝
    name = payload.name.strip()
    if not name:
        raise AppError("MCP_MARKET_NAME_REQUIRED", "MCP 名称不能为空", 400)
    # 传输协议与目标地址校验
    transport = payload.transport
    command = payload.command.strip()
    url = payload.url.strip()
    if transport == "stdio":
        # stdio 必须有启动命令
        if not command:
            raise AppError("MCP_MARKET_COMMAND_REQUIRED", "stdio 类型 MCP 必须填写启动命令", 400)
    else:
        # 远程类型必须是 http/https 地址
        if not (url.startswith("http://") or url.startswith("https://")):
            raise AppError("MCP_MARKET_URL_INVALID", "远程 MCP 地址必须以 http:// 或 https:// 开头", 400)
    return name, command, url


async def create_item(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    payload: McpMarketItemCreate,
    status: str = "approved",
) -> McpMarketItem:
    """管理员上传官方 MCP 条目，默认直接上架；后端再次校验传输协议与必填字段。"""
    # 校验请求体
    name, command, url = _validate_payload(payload)
    # 校验并归一化订阅策略（免费 / 按时间 / 按次）
    policy = normalize_policy(
        subscription_type=payload.subscription_type,
        duration_days=payload.duration_days,
        total_calls=payload.total_calls,
        reference_price=payload.reference_price,
    )
    # 组装数据库记录，只存配置和键名，不接收也不保存密钥值
    item = McpMarketItem(
        tenant_id=tenant_id,
        name=name,
        description=payload.description.strip(),
        version=payload.version.strip() or "1.0.0",
        publisher=payload.publisher.strip(),
        transport=payload.transport,
        command=command,
        args_json=list(payload.args),
        url=url,
        env_keys_json=list(payload.env_keys),
        header_keys_json=list(payload.header_keys),
        # 阶段 45：记录桌面端安装时的鉴权模式
        auth_type=payload.auth_type,
        tools_json=list(payload.tools),
        permissions_json=dict(payload.permissions),
        created_by=user_id,
        # 官方上传直接上架；社区发布走 pending 等审核
        status=status,
        # 落库订阅策略快照
        subscription_type=policy.subscription_type,
        duration_days=policy.duration_days,
        total_calls=policy.total_calls,
        reference_price=policy.reference_price,
    )
    # 入库
    saved = await mcp_market_repo.create_item(db, item=item)
    # 写审计，不记录 args 等可能含敏感值的字段
    await audit_service.record(
        db,
        action="market.mcp.uploaded",
        tenant_id=tenant_id,
        user_id=user_id,
        detail={
            "item_id": saved.id,
            "name": saved.name,
            "version": saved.version,
            "status": saved.status,
            "subscription_type": saved.subscription_type,
        },
    )
    return saved


async def publish_item(
    db: AsyncSession, *, tenant_id: str, user_id: str, payload: McpMarketItemCreate
) -> McpMarketItem:
    """普通用户发布 MCP 到社区市场：状态 pending，待管理员审核后上架。"""
    # 校验请求体
    name, command, url = _validate_payload(payload)
    # 组装记录：pending 待审核
    item = McpMarketItem(
        tenant_id=tenant_id,
        name=name,
        description=payload.description.strip(),
        version=payload.version.strip() or "1.0.0",
        publisher=payload.publisher.strip(),
        transport=payload.transport,
        command=command,
        args_json=list(payload.args),
        url=url,
        env_keys_json=list(payload.env_keys),
        header_keys_json=list(payload.header_keys),
        # 阶段 45：社区发布固定无云端网关鉴权
        auth_type="none",
        tools_json=list(payload.tools),
        permissions_json=dict(payload.permissions),
        created_by=user_id,
        # 社区发布必须审核
        status="pending",
        # 社区发布固定为免费订阅，避免个人发布设置收费策略
        subscription_type="free",
        duration_days=None,
        total_calls=None,
        reference_price=0.0,
    )
    # 入库
    saved = await mcp_market_repo.create_item(db, item=item)
    # 审计发布行为
    await audit_service.record(
        db,
        action="market.mcp.published",
        tenant_id=tenant_id,
        user_id=user_id,
        detail={"item_id": saved.id, "name": saved.name, "version": saved.version},
    )
    return saved


async def review_item(
    db: AsyncSession,
    *,
    tenant_id: str,
    reviewer_id: str,
    item_id: str,
    action: str,
    note: str,
) -> McpMarketItem:
    """管理员审核市场条目：approve 上架 / reject 驳回（必须带原因）。"""
    # 驳回必须说明原因，避免无理由拒绝
    if action == "reject" and not note.strip():
        # 明确报错
        raise AppError("MARKET_REJECT_NOTE_REQUIRED", "驳回必须填写原因", 400)
    # 按租户 + ID 查条目
    item = await mcp_market_repo.get_item(db, tenant_id=tenant_id, item_id=item_id)
    # 不存在
    if item is None:
        # 未找到
        raise AppError("MARKET_ITEM_NOT_FOUND", "条目不存在", 404)
    # 更新状态
    item.status = "approved" if action == "approve" else "rejected"
    # 更新备注
    item.review_note = note.strip()
    # 审核人
    item.reviewed_by = reviewer_id
    # 审核时间
    item.reviewed_at = datetime.now(timezone.utc)
    # 驳回等同下架：清理该条目的订阅与官方智能体引用，避免下架后仍能凭旧订阅访问或被官方智能体引用
    cancelled = 0
    # 受影响的官方智能体 ID 列表
    affected_agents: list[str] = []
    # 仅驳回动作需要连锁清理
    if action == "reject":
        # 清空该条目的订阅与计次流水
        cancelled = await subscription_service.purge_subscriptions_for_deleted_item(
            db, item_type="mcp", item_id=item.id
        )
        # 从官方智能体引用中移除该条目
        affected_agents = await official_agent_repo.remove_market_reference(
            db, item_type="mcp", item_id=item.id
        )
    # 审计审核动作
    await audit_service.record(
        db,
        action="market.mcp.reviewed",
        tenant_id=tenant_id,
        user_id=reviewer_id,
        # 附带连锁清理结果，便于追溯
        detail={
            "item_id": item.id,
            "name": item.name,
            "action": action,
            "note": item.review_note,
            "cancelled_subscriptions": cancelled,
            "cleaned_official_agents": affected_agents,
        },
    )
    return item


async def delete_item(
    db: AsyncSession, *, tenant_id: str, user_id: str, item_id: str
) -> McpMarketDeleteResult:
    """删除平台官方 MCP 条目，并自动取消该条目所有未结束订阅。"""
    # 按租户 + 条目 ID 查询，越权或不存在都返回空
    item = await mcp_market_repo.get_item(db, tenant_id=tenant_id, item_id=item_id)
    # 不存在或不属于当前平台租户
    if item is None:
        # 明确 404
        raise AppError("MARKET_ITEM_NOT_FOUND", "官方 MCP 条目不存在或已被删除", 404)
    # 先记录名称，删除后对象属性仍可用于审计
    item_name = item.name
    # 彻底清空该条目下全部订阅记录与计次流水，避免残留孤儿订阅
    cancelled = await subscription_service.purge_subscriptions_for_deleted_item(
        db, item_type="mcp", item_id=item.id
    )
    # 先清理引用该 MCP 的官方智能体，避免删除后官方智能体残留失效 ID 导致无法保存
    affected_agents = await official_agent_repo.remove_market_reference(
        db, item_type="mcp", item_id=item.id
    )
    # 删除条目本身
    await mcp_market_repo.delete_item(db, item=item)
    # 写审计，记录删除人、受影响的订阅数量与官方智能体引用清理结果
    await audit_service.record(
        db,
        action="market.mcp.deleted",
        tenant_id=tenant_id,
        user_id=user_id,
        detail={
            "item_id": item_id,
            "name": item_name,
            "cancelled_subscriptions": cancelled,
            "cleaned_official_agents": affected_agents,
        },
    )
    # 返回删除结果
    return McpMarketDeleteResult(item_id=item_id, name=item_name, cancelled_subscriptions=cancelled)