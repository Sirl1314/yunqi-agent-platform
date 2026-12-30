"""信息中心数据访问：公告可见性查询、已读回执与个人通知。"""

from datetime import datetime, timezone

from sqlalchemy import and_, delete, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.notifications.models import Announcement, AnnouncementRead, UserNotification


def _now() -> datetime:
    """统一取 UTC 当前时间。"""
    return datetime.now(timezone.utc)


def _aware(dt: datetime | None) -> datetime | None:
    """SQLite 读回的 naive datetime 归一化为 UTC aware。"""
    # 空值直接返回
    if dt is None:
        return None
    # 无时区补 UTC
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt


async def create_announcement(db: AsyncSession, *, announcement: Announcement) -> Announcement:
    """新增公告并 flush 拿主键。"""
    # 加入会话
    db.add(announcement)
    # flush 拿主键
    await db.flush()
    # 返回公告
    return announcement


async def list_all_announcements(db: AsyncSession) -> list[Announcement]:
    """平台管理员查看全部公告，按置顶 + 发布时间倒序。"""
    # 查询全部公告
    result = await db.execute(
        select(Announcement).order_by(Announcement.pinned.desc(), Announcement.published_at.desc())
    )
    # 返回列表
    return list(result.scalars().all())


async def get_announcement(db: AsyncSession, *, announcement_id: str) -> Announcement | None:
    """按 ID 查公告。"""
    # 主键查询
    result = await db.execute(select(Announcement).where(Announcement.id == announcement_id))
    # 返回单条或 None
    return result.scalar_one_or_none()


async def delete_announcement(db: AsyncSession, *, announcement: Announcement) -> None:
    """删除公告（已读回执由外键级联删除）。"""
    # 删除
    await db.delete(announcement)
    # flush
    await db.flush()


async def list_visible_announcements(
    db: AsyncSession, *, tenant_id: str, user_id: str
) -> list[Announcement]:
    """查指定用户当前可见的已发布未过期公告。"""
    # 当前时间用于过滤过期
    now = _now()
    # 可见规则：全员、本租户、指定本人；状态 published 且未过期
    result = await db.execute(
        select(Announcement)
        .where(
            Announcement.status == "published",
            or_(
                Announcement.audience_type == "all",
                and_(
                    Announcement.audience_type == "tenant",
                    Announcement.audience_tenant_id == tenant_id,
                ),
                and_(
                    Announcement.audience_type == "user",
                    Announcement.audience_user_id == user_id,
                ),
            ),
            or_(Announcement.expires_at.is_(None), Announcement.expires_at > now),
        )
        .order_by(Announcement.pinned.desc(), Announcement.published_at.desc())
    )
    # 返回列表
    return list(result.scalars().all())


async def list_read_announcement_ids(
    db: AsyncSession, *, user_id: str, announcement_ids: list[str]
) -> set[str]:
    """查指定用户已读的公告 ID 集合。"""
    # 空列表直接返回
    if not announcement_ids:
        return set()
    # 查询已读记录
    result = await db.execute(
        select(AnnouncementRead.announcement_id).where(
            AnnouncementRead.user_id == user_id,
            AnnouncementRead.announcement_id.in_(announcement_ids),
        )
    )
    # 返回集合
    return {str(item) for item in result.scalars().all()}


async def count_reads_by_announcement(db: AsyncSession) -> dict[str, int]:
    """统计全部公告的已读人数，管理端列表展示用。"""
    # 分组计数
    result = await db.execute(
        select(AnnouncementRead.announcement_id, func.count(AnnouncementRead.id)).group_by(
            AnnouncementRead.announcement_id
        )
    )
    # 转字典
    return {str(row[0]): int(row[1]) for row in result.all()}


async def mark_announcement_read(
    db: AsyncSession, *, announcement_id: str, tenant_id: str, user_id: str
) -> None:
    """写入公告已读回执（幂等，同一用户同一公告只有一条）。"""
    # 已存在就跳过
    existing = await db.execute(
        select(AnnouncementRead.id).where(
            AnnouncementRead.announcement_id == announcement_id,
            AnnouncementRead.user_id == user_id,
        )
    )
    # 已有记录直接返回
    if existing.scalar_one_or_none() is not None:
        return
    # 插入回执
    db.add(
        AnnouncementRead(
            announcement_id=announcement_id, tenant_id=tenant_id, user_id=user_id, read_at=_now()
        )
    )
    # flush
    await db.flush()


async def mark_all_announcements_read(
    db: AsyncSession, *, announcements: list[Announcement], tenant_id: str, user_id: str
) -> None:
    """把当前用户可见公告中未读的全部标记为已读。"""
    # 公告 ID 列表
    ids = [item.id for item in announcements]
    # 没有公告直接返回
    if not ids:
        return
    # 已读集合
    read_ids = await list_read_announcement_ids(db, user_id=user_id, announcement_ids=ids)
    # 批量插入未读回执
    now = _now()
    for announcement_id in ids:
        # 已读跳过
        if announcement_id in read_ids:
            continue
        # 增加回执
        db.add(
            AnnouncementRead(
                announcement_id=announcement_id, tenant_id=tenant_id, user_id=user_id, read_at=now
            )
        )
    # flush
    await db.flush()


async def create_user_notification(
    db: AsyncSession, *, tenant_id: str, user_id: str, kind: str, title: str, content: str
) -> UserNotification:
    """新增个人通知并 flush。"""
    # 组装通知
    item = UserNotification(
        tenant_id=tenant_id, user_id=user_id, kind=kind, title=title, content=content
    )
    # 加入会话
    db.add(item)
    # flush 拿主键
    await db.flush()
    # 返回通知
    return item


async def list_user_notifications(
    db: AsyncSession, *, tenant_id: str, user_id: str, limit: int = 100
) -> list[UserNotification]:
    """查当前用户的个人通知，最新在前。"""
    # 按租户 + 用户过滤，限制条数
    result = await db.execute(
        select(UserNotification)
        .where(
            UserNotification.tenant_id == tenant_id,
            UserNotification.user_id == user_id,
        )
        .order_by(UserNotification.created_at.desc())
        .limit(limit)
    )
    # 返回列表
    return list(result.scalars().all())


async def get_user_notification(
    db: AsyncSession, *, tenant_id: str, user_id: str, notification_id: str
) -> UserNotification | None:
    """按 ID 查当前用户自己的通知。"""
    # 带归属过滤
    result = await db.execute(
        select(UserNotification).where(
            UserNotification.id == notification_id,
            UserNotification.tenant_id == tenant_id,
            UserNotification.user_id == user_id,
        )
    )
    # 返回单条或 None
    return result.scalar_one_or_none()


async def count_unread_notifications(db: AsyncSession, *, tenant_id: str, user_id: str) -> int:
    """统计当前用户未读个人通知数量。"""
    # count 未读
    result = await db.execute(
        select(func.count(UserNotification.id)).where(
            UserNotification.tenant_id == tenant_id,
            UserNotification.user_id == user_id,
            UserNotification.read_at.is_(None),
        )
    )
    # 返回数量
    return int(result.scalar_one() or 0)


async def mark_user_notification_read(db: AsyncSession, *, item: UserNotification) -> None:
    """标记单条个人通知已读。"""
    # 已读不再处理
    if item.read_at is not None:
        return
    # 写入已读时间
    item.read_at = _now()
    # flush
    await db.flush()


async def mark_all_user_notifications_read(db: AsyncSession, *, tenant_id: str, user_id: str) -> None:
    """把当前用户全部未读个人通知标记为已读。"""
    # 查出未读通知
    result = await db.execute(
        select(UserNotification).where(
            UserNotification.tenant_id == tenant_id,
            UserNotification.user_id == user_id,
            UserNotification.read_at.is_(None),
        )
    )
    # 逐条补时间
    now = _now()
    for item in result.scalars().all():
        # 写已读时间
        item.read_at = now
    # flush
    await db.flush()