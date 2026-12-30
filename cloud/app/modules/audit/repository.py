"""audit 数据访问，列表查询按租户隔离，写入时维护租户级哈希链。"""

import hashlib
import json
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.audit.models import AuditLog


def canonical_timestamp(value: datetime) -> str:
    """把时间统一成 UTC 的固定格式字符串，保证 SQLite 与 PostgreSQL 哈希一致。"""
    # 数据库取出的时间可能没有时区，按 UTC 处理
    aware = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
    # 统一转 UTC 并输出微秒级固定格式
    return aware.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def compute_entry_hash(
    *,
    prev_hash: str,
    action: str,
    tenant_id: str | None,
    user_id: str | None,
    detail: dict[str, Any] | None,
    created_at: datetime,
) -> str:
    """按固定字段顺序计算审计日志哈希，任何字段被改动都会导致校验失败。"""
    # 元数据按键排序，避免字典顺序造成哈希不一致
    detail_text = json.dumps(detail or {}, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=str)
    # 按固定协议拼接字段
    payload = "|".join(
        [
            prev_hash,
            action,
            tenant_id or "",
            user_id or "",
            detail_text,
            canonical_timestamp(created_at),
        ]
    )
    # 返回 SHA-256 十六进制摘要
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


async def _latest_hash(db: AsyncSession, tenant_id: str | None) -> str:
    """查询同一租户范围上一条已计算哈希的审计日志。"""
    # 只取有哈希的记录，兼容历史迁移前的空哈希日志
    stmt = (
        select(AuditLog.entry_hash)
        .where(AuditLog.entry_hash != "")
        .order_by(AuditLog.created_at.desc(), AuditLog.id.desc())
        .limit(1)
    )
    # 平台级与租户级分别成链
    if tenant_id is None:
        stmt = stmt.where(AuditLog.tenant_id.is_(None))
    else:
        stmt = stmt.where(AuditLog.tenant_id == tenant_id)
    # 执行查询
    result = await db.execute(stmt)
    # 取第一条哈希，没有则从空串开始
    return result.scalar_one_or_none() or ""


async def create_log(
    db: AsyncSession,
    *,
    action: str,
    tenant_id: str | None,
    user_id: str | None,
    detail: dict[str, Any] | None,
) -> AuditLog:
    """写入一条审计日志并追加到租户级哈希链。"""
    # PostgreSQL 下用事务级咨询锁串行化同一租户的审计写入，避免多实例并发分叉
    bind = db.get_bind()
    # 判断方言名称
    if bind is not None and bind.dialect.name == "postgresql":
        # 以租户 ID 生成锁键，平台级用 platform 字符串
        lock_key = f"audit:{tenant_id or 'platform'}"
        # 获取事务级咨询锁，事务结束自动释放
        await db.execute(text("SELECT pg_advisory_xact_lock(hashtext(:key))"), {"key": lock_key})
    # 取上一条哈希
    prev_hash = await _latest_hash(db, tenant_id)
    # 显式生成 UTC 时间，保证哈希与写入时间一致
    created_at = datetime.now(timezone.utc)
    # 计算本条哈希
    entry_hash = compute_entry_hash(
        prev_hash=prev_hash,
        action=action,
        tenant_id=tenant_id,
        user_id=user_id,
        detail=detail,
        created_at=created_at,
    )
    # 构造日志对象
    log = AuditLog(
        action=action,
        tenant_id=tenant_id,
        user_id=user_id,
        detail=detail,
        prev_hash=prev_hash,
        entry_hash=entry_hash,
        created_at=created_at,
    )
    # 加入会话并刷入事务
    db.add(log)
    await db.flush()
    # 返回新建日志
    return log


async def list_logs(
    db: AsyncSession, *, tenant_id: str | None, limit: int = 100, offset: int = 0
) -> list[AuditLog]:
    """分页列出审计日志，传入租户则只查该租户。"""
    stmt = select(AuditLog).order_by(AuditLog.created_at.desc())
    if tenant_id is not None:
        stmt = stmt.where(AuditLog.tenant_id == tenant_id)
    stmt = stmt.limit(limit).offset(offset)
    result = await db.execute(stmt)
    return list(result.scalars().all())


async def list_all_for_verify(db: AsyncSession, tenant_id: str | None) -> list[AuditLog]:
    """按时间正序取出某租户范围的全部审计日志，供哈希链校验使用。"""
    # 正序查询保证按写入顺序重算哈希
    stmt = select(AuditLog).order_by(AuditLog.created_at.asc(), AuditLog.id.asc())
    # 平台级与租户级分别校验
    if tenant_id is None:
        stmt = stmt.where(AuditLog.tenant_id.is_(None))
    else:
        stmt = stmt.where(AuditLog.tenant_id == tenant_id)
    # 执行查询
    result = await db.execute(stmt)
    # 返回全部日志
    return list(result.scalars().all())