"""阶段 47 / Stage C：LangGraph PostgresSaver / MemorySaver 工厂。"""

from __future__ import annotations

import asyncio
from typing import Any

from app.core.config import settings

_lock = asyncio.Lock()
_memory_saver: Any = None
_pg_saver: Any = None
_pg_pool: Any = None


def _postgres_conninfo() -> str:
    """把 SQLAlchemy asyncpg URL 转成 psycopg 连接串。"""
    # 读取数据库地址
    url = settings.database_url
    # 去掉 SQLAlchemy 驱动后缀
    return url.replace("postgresql+asyncpg://", "postgresql://")


async def get_checkpointer() -> Any:
    """获取全局 checkpointer：生产用 AsyncPostgresSaver，测试/降级用 InMemorySaver。"""
    global _memory_saver, _pg_saver, _pg_pool
    # 内存模式
    if settings.workflow_checkpointer.strip().lower() == "memory":
        # 单例内存 saver
        if _memory_saver is None:
            # 延迟导入，避免测试启动开销
            from langgraph.checkpoint.memory import InMemorySaver

            # 创建内存 saver
            _memory_saver = InMemorySaver()
        # 返回内存 saver
        return _memory_saver
    # 生产 Postgres 模式加锁初始化连接池与表结构
    async with _lock:
        # 已初始化则复用
        if _pg_saver is None:
            # 延迟导入 psycopg 与 PostgresSaver
            from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
            from psycopg_pool import AsyncConnectionPool

            # 创建异步连接池（先打开再 set up）
            pool = AsyncConnectionPool(
                conninfo=_postgres_conninfo(),
                max_size=settings.workflow_checkpoint_pool_size,
                open=False,
                kwargs={"autocommit": True, "prepare_threshold": 0},
            )
            # 打开连接池
            await pool.open()
            # 创建 saver
            saver = AsyncPostgresSaver(pool)
            # 初始化 checkpoint 表（幂等）
            await saver.setup()
            # 保存全局单例
            _pg_pool = pool
            _pg_saver = saver
        # 返回 saver
        return _pg_saver


async def reset_checkpointer() -> None:
    """测试/应用关闭时释放 Postgres 连接池。"""
    global _pg_saver, _pg_pool, _memory_saver
    # 关闭连接池
    if _pg_pool is not None:
        # 关闭
        await _pg_pool.close()
    # 清空引用
    _pg_pool = None
    _pg_saver = None
    _memory_saver = None