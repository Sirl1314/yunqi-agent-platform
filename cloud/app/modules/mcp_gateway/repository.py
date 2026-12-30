"""mcp_gateway 数据访问：MCP 服务器、租户授权与调用记录。租户级查询强制带 tenant_id。"""

from datetime import datetime, timezone

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.mcp_gateway.models import (
    McpGatewaySession,
    McpGrant,
    McpRateBucket,
    McpServer,
    McpToolCall,
)


async def list_visible_servers(db: AsyncSession, *, tenant_id: str) -> list[McpServer]:
    """列出某租户可见的 MCP 服务器：平台托管 + 本租户私有，不包含其他租户。"""
    # 只命中平台托管或本租户私有，避免跨租户泄漏
    result = await db.execute(
        select(McpServer)
        .where(or_(McpServer.tenant_id.is_(None), McpServer.tenant_id == tenant_id))
        .order_by(McpServer.created_at, McpServer.name)
    )
    # 返回列表
    return list(result.scalars().all())


async def get_visible_server(
    db: AsyncSession, *, tenant_id: str, server_id: str
) -> McpServer | None:
    """按 ID 取某租户可见的 MCP 服务器（平台托管或本租户私有）。"""
    # 查询条件同时限制可见范围
    result = await db.execute(
        select(McpServer).where(
            McpServer.id == server_id,
            or_(McpServer.tenant_id.is_(None), McpServer.tenant_id == tenant_id),
        )
    )
    # 返回单个或空
    return result.scalar_one_or_none()


async def create_server(
    db: AsyncSession,
    *,
    tenant_id: str | None,
    name: str,
    description: str,
    transport: str,
    upstream_url: str,
    auth_header: str,
    credential_encrypted: str,
    tools_json: list[str] | None,
    status: str = "active",
) -> McpServer:
    """新增 MCP 服务器并 flush 拿主键。"""
    # 组装对象
    server = McpServer(
        tenant_id=tenant_id,
        name=name,
        description=description,
        transport=transport,
        upstream_url=upstream_url,
        auth_header=auth_header,
        credential_encrypted=credential_encrypted,
        tools_json=tools_json,
        status=status,
    )
    # 加入会话
    db.add(server)
    # flush 拿主键，提交由调用方决定
    await db.flush()
    # 返回对象
    return server


async def delete_server(db: AsyncSession, server: McpServer) -> None:
    """删除 MCP 服务器（仅允许租户私有，路由层先校验归属）。"""
    # 标记删除并 flush
    await db.delete(server)
    await db.flush()


async def list_grants(db: AsyncSession, *, tenant_id: str) -> list[McpGrant]:
    """列出某租户全部 MCP 授权。"""
    # 按租户过滤
    result = await db.execute(
        select(McpGrant).where(McpGrant.tenant_id == tenant_id).order_by(McpGrant.created_at)
    )
    # 返回列表
    return list(result.scalars().all())


async def get_grant(db: AsyncSession, *, tenant_id: str, server_id: str) -> McpGrant | None:
    """取某租户对某服务器的授权。"""
    # 租户 + 服务器唯一
    result = await db.execute(
        select(McpGrant).where(
            McpGrant.tenant_id == tenant_id, McpGrant.server_id == server_id
        )
    )
    # 返回单个或空
    return result.scalar_one_or_none()


async def get_grant_by_id(
    db: AsyncSession, *, tenant_id: str, grant_id: str
) -> McpGrant | None:
    """按授权 ID 取某租户的授权，强制带 tenant_id 防止越权。"""
    # 同时限制授权 ID 与租户
    result = await db.execute(
        select(McpGrant).where(McpGrant.id == grant_id, McpGrant.tenant_id == tenant_id)
    )
    # 返回单个或空
    return result.scalar_one_or_none()


async def create_grant(
    db: AsyncSession,
    *,
    tenant_id: str,
    server_id: str,
    allowed_tools_json: list[str] | None,
    monthly_call_quota: int,
    expires_at: datetime | None,
    status: str = "active",
) -> McpGrant:
    """新增租户 MCP 授权并 flush。"""
    # 组装对象
    grant = McpGrant(
        tenant_id=tenant_id,
        server_id=server_id,
        allowed_tools_json=allowed_tools_json,
        monthly_call_quota=monthly_call_quota,
        expires_at=expires_at,
        status=status,
    )
    # 加入会话
    db.add(grant)
    # flush 拿主键
    await db.flush()
    # 返回对象
    return grant


async def delete_grant(db: AsyncSession, grant: McpGrant) -> None:
    """删除租户 MCP 授权。"""
    # 标记删除并 flush
    await db.delete(grant)
    await db.flush()


async def count_monthly_success_calls(
    db: AsyncSession, *, tenant_id: str, server_id: str, month_start: datetime
) -> int:
    """统计某租户当月对某服务器的成功调用次数。"""
    # count 聚合成功调用
    result = await db.execute(
        select(func.count(McpToolCall.id)).where(
            McpToolCall.tenant_id == tenant_id,
            McpToolCall.server_id == server_id,
            McpToolCall.status == "success",
            McpToolCall.created_at >= month_start,
        )
    )
    # 返回整数
    return int(result.scalar_one() or 0)


async def create_tool_call(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    server_id: str,
    tool_name: str,
    status: str,
    error_code: str | None,
    latency_ms: int,
    cost: int,
) -> McpToolCall:
    """写一条 MCP 工具调用记录并 flush 拿主键。"""
    # 组装记录
    call = McpToolCall(
        tenant_id=tenant_id,
        user_id=user_id,
        server_id=server_id,
        tool_name=tool_name,
        status=status,
        error_code=error_code,
        latency_ms=latency_ms,
        cost=cost,
    )
    # 加入会话
    db.add(call)
    # flush 拿主键，便于流水关联
    await db.flush()
    # 返回对象
    return call


async def list_tool_calls(
    db: AsyncSession, *, tenant_id: str, limit: int = 50
) -> list[McpToolCall]:
    """列出某租户最近的 MCP 工具调用记录（租户隔离）。"""
    # 按时间倒序取最近 limit 条
    result = await db.execute(
        select(McpToolCall)
        .where(McpToolCall.tenant_id == tenant_id)
        .order_by(McpToolCall.created_at.desc())
        .limit(limit)
    )
    # 返回列表
    return list(result.scalars().all())


def month_start_utc(now: datetime | None = None) -> datetime:
    """返回当前 UTC 时间所在自然月的 1 号 00:00:00。"""
    # 取当前 UTC 时间
    current = now or datetime.now(timezone.utc)
    # 归一到当月 1 号零点
    return current.replace(day=1, hour=0, minute=0, second=0, microsecond=0)

async def create_gateway_session(
    db: AsyncSession,
    *,
    session_id: str,
    tenant_id: str,
    user_id: str | None,
    server_id: str,
    upstream_session_id: str | None,
    protocol_version: str | None,
    expires_at: datetime,
) -> McpGatewaySession:
    """阶段 9：创建 MCP 网关会话记录。"""
    # 构造会话对象
    row = McpGatewaySession(
        session_id=session_id,
        tenant_id=tenant_id,
        user_id=user_id,
        server_id=server_id,
        upstream_session_id=upstream_session_id,
        protocol_version=protocol_version,
        expires_at=expires_at,
    )
    # 加入会话并刷入事务
    db.add(row)
    # 立即 flush 方便同事务后续查询
    await db.flush()
    # 返回新建记录
    return row


async def get_gateway_session(
    db: AsyncSession,
    *,
    session_id: str,
    tenant_id: str,
    server_id: str,
) -> McpGatewaySession | None:
    """阶段 9：按会话 ID、租户与服务器查询未过期的网关会话。"""
    # 当前 UTC 时间
    now = datetime.now(timezone.utc)
    # 查询条件同时限制会话、租户、服务器与有效期
    result = await db.execute(
        select(McpGatewaySession).where(
            McpGatewaySession.session_id == session_id,
            McpGatewaySession.tenant_id == tenant_id,
            McpGatewaySession.server_id == server_id,
            McpGatewaySession.expires_at > now,
        )
    )
    # 返回单个或空
    return result.scalar_one_or_none()


async def delete_gateway_session(
    db: AsyncSession, *, session_id: str, tenant_id: str, server_id: str
) -> None:
    """阶段 9：删除指定网关会话，租户与服务器必须匹配。"""
    # 按三个条件定位
    result = await db.execute(
        select(McpGatewaySession).where(
            McpGatewaySession.session_id == session_id,
            McpGatewaySession.tenant_id == tenant_id,
            McpGatewaySession.server_id == server_id,
        )
    )
    # 取记录
    row = result.scalar_one_or_none()
    # 存在才删除
    if row is not None:
        # 删除记录
        await db.delete(row)
        # 刷入事务
        await db.flush()


async def increment_rate_bucket(
    db: AsyncSession,
    *,
    tenant_id: str,
    server_id: str,
    window_start: datetime,
) -> int:
    """阶段 9：原子累加固定窗口限流计数并返回累加后的值。"""
    # 取数据库方言名称
    dialect = db.get_bind().dialect.name
    # 初始值
    values = {
        "tenant_id": tenant_id,
        "server_id": server_id,
        "window_start": window_start,
        "count": 1,
    }
    # PostgreSQL 使用原子 upsert
    if dialect == "postgresql":
        # 延迟导入方言专用 insert
        from sqlalchemy.dialects.postgresql import insert as pg_insert

        # 冲突时在数据库侧直接加一
        stmt = (
            pg_insert(McpRateBucket)
            .values(**values)
            .on_conflict_do_update(
                index_elements=["tenant_id", "server_id", "window_start"],
                set_={"count": McpRateBucket.count + 1},
            )
            .returning(McpRateBucket.count)
        )
        # 执行并返回新计数
        result = await db.execute(stmt)
        # 返回计数
        return int(result.scalar_one())
    # SQLite 使用原子 upsert（测试与单机环境）
    if dialect == "sqlite":
        # 延迟导入 SQLite 方言专用 insert
        from sqlalchemy.dialects.sqlite import insert as sqlite_insert

        # 冲突时在数据库侧直接加一
        stmt = (
            sqlite_insert(McpRateBucket)
            .values(**values)
            .on_conflict_do_update(
                index_elements=["tenant_id", "server_id", "window_start"],
                set_={"count": McpRateBucket.count + 1},
            )
            .returning(McpRateBucket.count)
        )
        # 执行并返回新计数
        result = await db.execute(stmt)
        # 返回计数
        return int(result.scalar_one())
    # 其他方言退回普通读写，便于兼容未知数据库
    result = await db.execute(
        select(McpRateBucket).where(
            McpRateBucket.tenant_id == tenant_id,
            McpRateBucket.server_id == server_id,
            McpRateBucket.window_start == window_start,
        )
    )
    # 取已有行
    bucket = result.scalar_one_or_none()
    # 已有行加一
    if bucket is not None:
        # 累加计数
        bucket.count += 1
        # 刷入事务
        await db.flush()
        # 返回新计数
        return int(bucket.count)
    # 不存在则新建
    db.add(McpRateBucket(**values))
    # 刷入事务
    await db.flush()
    # 返回初始计数
    return 1
