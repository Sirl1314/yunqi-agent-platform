"""官方智能体数据访问。"""

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.official_agents.models import OfficialAgent


async def list_published(db: AsyncSession, *, tenant_id: str) -> list[OfficialAgent]:
    """列出平台租户下已发布的官方智能体。"""
    # 按更新时间倒序
    result = await db.execute(
        select(OfficialAgent)
        .where(
            OfficialAgent.tenant_id == tenant_id,
            OfficialAgent.status == "published",
        )
        .order_by(OfficialAgent.published_at.desc(), OfficialAgent.updated_at.desc())
    )
    # 返回列表
    return list(result.scalars().all())


async def list_all(db: AsyncSession, *, tenant_id: str) -> list[OfficialAgent]:
    """列出平台租户下全部官方智能体（含已下架），管理端使用。"""
    # 按更新时间倒序
    result = await db.execute(
        select(OfficialAgent)
        .where(OfficialAgent.tenant_id == tenant_id)
        .order_by(OfficialAgent.updated_at.desc())
    )
    # 返回列表
    return list(result.scalars().all())


async def get_published_by_id(db: AsyncSession, *, agent_id: str) -> OfficialAgent | None:
    """按 ID 查已发布的官方智能体（普通用户只读访问使用）。"""
    # 只允许查询已发布状态
    result = await db.execute(
        select(OfficialAgent).where(
            OfficialAgent.id == agent_id,
            OfficialAgent.status == "published",
        )
    )
    # 返回单条或 None
    return result.scalar_one_or_none()


async def get_item(
    db: AsyncSession, *, tenant_id: str, agent_id: str
) -> OfficialAgent | None:
    """按平台租户 + ID 查询官方智能体，管理端编辑/删除使用。"""
    # 平台租户隔离查询
    result = await db.execute(
        select(OfficialAgent).where(
            OfficialAgent.id == agent_id,
            OfficialAgent.tenant_id == tenant_id,
        )
    )
    # 返回单条或 None
    return result.scalar_one_or_none()


async def remove_market_reference(
    db: AsyncSession, *, item_type: str, item_id: str
) -> list[str]:
    """清理全部官方智能体中对已删除官方 MCP / Skill 条目的引用，返回受影响智能体 ID 列表。"""
    # 按能力类型选择要清理的引用字段
    field_name = "mcp_item_ids" if item_type == "mcp" else "skill_item_ids"
    # 官方智能体数量很少，全量查出后在内存中过滤，兼容 SQLite 测试库与 PostgreSQL 的 JSON 列
    result = await db.execute(select(OfficialAgent))
    # 记录受影响的智能体 ID，用于审计留痕
    affected: list[str] = []
    # 逐条检查引用列表
    for agent in result.scalars().all():
        # 读取当前引用 ID 列表，缺省按空列表处理
        current = list(getattr(agent, field_name) or [])
        # 未引用该条目的智能体直接跳过
        if item_id not in current:
            continue
        # 过滤掉已删除条目 ID 后写回
        setattr(agent, field_name, [entry for entry in current if entry != item_id])
        # 记录受影响智能体 ID
        affected.append(agent.id)
    # 受影响时统一 flush，保证同一事务内后续查询立即看到清理结果
    if affected:
        await db.flush()
    # 返回受影响智能体 ID 列表
    return affected


async def create_item(db: AsyncSession, *, item: OfficialAgent) -> OfficialAgent:
    """新增官方智能体并 flush 拿主键。"""
    # 加入会话
    db.add(item)
    # flush 拿主键
    await db.flush()
    # 返回
    return item


async def delete_item(db: AsyncSession, *, item: OfficialAgent) -> None:
    """删除官方智能体。"""
    # 删除
    await db.delete(item)
    # flush
    await db.flush()