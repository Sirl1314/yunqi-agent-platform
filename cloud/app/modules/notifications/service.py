"""信息中心业务规则：公告可见性、已读回执、登录弹窗与个人通知。"""

from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.modules.audit import service as audit_service
from app.modules.notifications import repository as notif_repo
from app.modules.notifications.models import Announcement
from app.modules.notifications.schemas import (
    AnnouncementCreateRequest,
    AnnouncementView,
    NotificationCenterView,
    NotificationSummary,
    UserNotificationView,
)
from app.modules.tenants.models import Tenant
from app.modules.users.models import User

# 允许的级别
LEVELS = {"normal", "important", "warning"}
# 允许的可见范围
AUDIENCES = {"all", "tenant", "user"}


def _now() -> datetime:
    """统一取 UTC 当前时间。"""
    return datetime.now(timezone.utc)


async def create_user_notification(
    db: AsyncSession, *, tenant_id: str, user_id: str, kind: str, title: str, content: str
) -> None:
    """给指定用户写一条个人通知（供 Token 发放、订阅审批等模块调用）。"""
    # 直接调用仓储写入
    await notif_repo.create_user_notification(
        db, tenant_id=tenant_id, user_id=user_id, kind=kind, title=title, content=content
    )


async def _audience_labels(db: AsyncSession, announcements: list[Announcement]) -> dict[str, str]:
    """批量解析公告范围名称，避免管理端列表 N+1 查询。"""
    # 管理员发布的公告都在平台租户，全局查租户与用户名称即可
    tenant_ids = {item.audience_tenant_id for item in announcements if item.audience_type == "tenant" and item.audience_tenant_id}
    # 用户 ID 集合
    user_ids = {item.audience_user_id for item in announcements if item.audience_type == "user" and item.audience_user_id}
    # 租户名称表
    tenant_names: dict[str, str] = {}
    if tenant_ids:
        # 查租户名称
        rows = (await db.execute(select(Tenant.id, Tenant.name).where(Tenant.id.in_(tenant_ids)))).all()
        tenant_names = {str(row[0]): str(row[1]) for row in rows}
    # 用户名表
    user_names: dict[str, str] = {}
    if user_ids:
        # 查用户名称与账号
        rows = (
            await db.execute(select(User.id, User.name, User.email, User.phone).where(User.id.in_(user_ids)))
        ).all()
        user_names = {str(row[0]): (str(row[1]) or str(row[2]) or str(row[3]) or str(row[0])) for row in rows}
    # 组装每个公告的范围描述
    labels: dict[str, str] = {}
    for item in announcements:
        # 全员
        if item.audience_type == "all":
            labels[item.id] = "全平台所有用户"
        # 指定租户
        elif item.audience_type == "tenant":
            labels[item.id] = f"租户：{tenant_names.get(item.audience_tenant_id or '', item.audience_tenant_id or '')}"
        # 指定用户
        else:
            labels[item.id] = f"用户：{user_names.get(item.audience_user_id or '', item.audience_user_id or '')}"
    # 返回映射
    return labels


async def _publisher_names(db: AsyncSession, announcements: list[Announcement]) -> dict[str, str]:
    """批量解析公告发布人显示名。"""
    # 发布人 ID 集合
    ids = {item.published_by for item in announcements if item.published_by}
    if not ids:
        return {}
    # 查用户表
    rows = (await db.execute(select(User.id, User.name).where(User.id.in_(ids)))).all()
    # 返回映射
    return {str(row[0]): str(row[1] or "") for row in rows}


async def _build_announcement_views(
    db: AsyncSession,
    announcements: list[Announcement],
    *,
    read_ids: set[str] | None = None,
    read_counts: dict[str, int] | None = None,
    include_admin_meta: bool = False,
) -> list[AnnouncementView]:
    """把公告 ORM 转为视图，补齐发布人、范围名称与已读信息。"""
    # 发布人映射
    publishers = await _publisher_names(db, announcements)
    # 管理端需要范围中文描述
    labels = await _audience_labels(db, announcements) if include_admin_meta else {}
    # 逐个转换
    views: list[AnnouncementView] = []
    for item in announcements:
        # 基础字段
        views.append(
            AnnouncementView(
                id=item.id,
                title=item.title,
                content=item.content,
                level=item.level,
                audience_type=item.audience_type,
                audience_tenant_id=item.audience_tenant_id,
                audience_user_id=item.audience_user_id,
                audience_label=labels.get(item.id, ""),
                pinned=bool(item.pinned),
                show_on_login=bool(item.show_on_login),
                status=item.status,
                publisher_name=publishers.get(item.published_by, ""),
                published_at=item.published_at,
                expires_at=item.expires_at,
                read=item.id in (read_ids or set()),
                read_count=(read_counts or {}).get(item.id, 0),
            )
        )
    # 返回视图
    return views


async def get_center(db: AsyncSession, *, tenant_id: str, user_id: str) -> NotificationCenterView:
    """获取当前用户信息中心完整内容与未读总数。"""
    # 可见公告
    announcements = await notif_repo.list_visible_announcements(db, tenant_id=tenant_id, user_id=user_id)
    # 已读公告 ID
    read_ids = await notif_repo.list_read_announcement_ids(
        db, user_id=user_id, announcement_ids=[item.id for item in announcements]
    )
    # 个人通知
    notifications = await notif_repo.list_user_notifications(db, tenant_id=tenant_id, user_id=user_id)
    # 公告未读数
    unread_announcements = sum(1 for item in announcements if item.id not in read_ids)
    # 个人通知未读数
    unread_notifications = sum(1 for item in notifications if item.read_at is None)
    # 转视图
    announcement_views = await _build_announcement_views(db, announcements, read_ids=read_ids)
    # 返回完整信息中心
    return NotificationCenterView(
        unread_count=unread_announcements + unread_notifications,
        announcements=announcement_views,
        notifications=[
            UserNotificationView(
                id=item.id,
                kind=item.kind,
                title=item.title,
                content=item.content,
                read=item.read_at is not None,
                created_at=item.created_at,
            )
            for item in notifications
        ],
    )


async def get_summary(db: AsyncSession, *, tenant_id: str, user_id: str) -> NotificationSummary:
    """获取未读总数与登录弹窗公告。"""
    # 可见公告
    announcements = await notif_repo.list_visible_announcements(db, tenant_id=tenant_id, user_id=user_id)
    # 已读集合
    read_ids = await notif_repo.list_read_announcement_ids(
        db, user_id=user_id, announcement_ids=[item.id for item in announcements]
    )
    # 未读公告
    unread_announcements = [item for item in announcements if item.id not in read_ids]
    # 需要登录弹窗的公告
    popup_items = [item for item in unread_announcements if item.show_on_login]
    # 未读个人通知数
    unread_notifications = await notif_repo.count_unread_notifications(
        db, tenant_id=tenant_id, user_id=user_id
    )
    # 转视图
    popup_views = await _build_announcement_views(db, popup_items, read_ids=read_ids)
    # 返回汇总
    return NotificationSummary(
        unread_count=len(unread_announcements) + unread_notifications,
        login_popups=popup_views,
    )


async def mark_announcement_read(
    db: AsyncSession, *, tenant_id: str, user_id: str, announcement_id: str
) -> None:
    """把当前用户可见的一条公告标记为已读。"""
    # 可见公告列表
    visible = await notif_repo.list_visible_announcements(db, tenant_id=tenant_id, user_id=user_id)
    # 不在可见范围直接 404，防止越权探测
    if all(item.id != announcement_id for item in visible):
        raise AppError("ANNOUNCEMENT_NOT_FOUND", "公告不存在或无权查看", 404)
    # 写已读回执
    await notif_repo.mark_announcement_read(
        db, announcement_id=announcement_id, tenant_id=tenant_id, user_id=user_id
    )


async def mark_notification_read(
    db: AsyncSession, *, tenant_id: str, user_id: str, notification_id: str
) -> None:
    """把当前用户自己的个人通知标记为已读。"""
    # 带归属查询
    item = await notif_repo.get_user_notification(
        db, tenant_id=tenant_id, user_id=user_id, notification_id=notification_id
    )
    # 不存在或不属于本人
    if item is None:
        raise AppError("NOTIFICATION_NOT_FOUND", "通知不存在或无权查看", 404)
    # 写已读
    await notif_repo.mark_user_notification_read(db, item=item)


async def mark_all_read(db: AsyncSession, *, tenant_id: str, user_id: str) -> None:
    """把当前用户全部公告与个人通知标记为已读。"""
    # 可见公告
    visible = await notif_repo.list_visible_announcements(db, tenant_id=tenant_id, user_id=user_id)
    # 公告全部已读
    await notif_repo.mark_all_announcements_read(
        db, announcements=visible, tenant_id=tenant_id, user_id=user_id
    )
    # 个人通知全部已读
    await notif_repo.mark_all_user_notifications_read(db, tenant_id=tenant_id, user_id=user_id)


async def admin_list_announcements(db: AsyncSession) -> list[AnnouncementView]:
    """平台管理员查看全部公告（含范围描述、阅读人数）。"""
    # 查全部公告
    items = await notif_repo.list_all_announcements(db)
    # 阅读人数统计
    counts = await notif_repo.count_reads_by_announcement(db)
    # 返回管理端视图
    return await _build_announcement_views(db, items, read_counts=counts, include_admin_meta=True)


async def create_announcement(
    db: AsyncSession, *, tenant_id: str, publisher_id: str, payload: AnnouncementCreateRequest
) -> AnnouncementView:
    """平台管理员发布官方公告。"""
    # 标题与正文清理空白
    title = payload.title.strip()
    content = payload.content.strip()
    # 必填校验
    if not title or not content:
        raise AppError("ANNOUNCEMENT_INVALID", "公告标题和内容不能为空", 400)
    # 级别校验
    if payload.level not in LEVELS:
        raise AppError("ANNOUNCEMENT_INVALID", "公告级别不合法", 400)
    # 范围校验
    if payload.audience_type not in AUDIENCES:
        raise AppError("ANNOUNCEMENT_INVALID", "公告可见范围不合法", 400)
    # 指定租户必须带租户 ID 且存在
    if payload.audience_type == "tenant":
        if not payload.audience_tenant_id:
            raise AppError("ANNOUNCEMENT_INVALID", "请选择公告可见租户", 400)
        # 查租户
        tenant = await db.get(Tenant, payload.audience_tenant_id)
        if tenant is None:
            raise AppError("ANNOUNCEMENT_INVALID", "目标租户不存在", 400)
    # 指定用户必须带用户 ID 且存在
    if payload.audience_type == "user":
        if not payload.audience_user_id:
            raise AppError("ANNOUNCEMENT_INVALID", "请选择公告接收用户", 400)
        # 查用户
        user = await db.get(User, payload.audience_user_id)
        if user is None:
            raise AppError("ANNOUNCEMENT_INVALID", "目标用户不存在", 400)
    # 过期时间不能早于当前时间
    expires_at = payload.expires_at
    if expires_at is not None:
        # naive 转 UTC
        expires_at = expires_at.replace(tzinfo=timezone.utc) if expires_at.tzinfo is None else expires_at
        # 已经过期的不允许发布
        if expires_at <= _now():
            raise AppError("ANNOUNCEMENT_INVALID", "过期时间必须晚于当前时间", 400)
    # 新建公告
    item = Announcement(
        title=title,
        content=content,
        level=payload.level,
        audience_type=payload.audience_type,
        audience_tenant_id=payload.audience_tenant_id if payload.audience_type == "tenant" else None,
        audience_user_id=payload.audience_user_id if payload.audience_type == "user" else None,
        pinned=bool(payload.pinned),
        show_on_login=bool(payload.show_on_login),
        status="published",
        published_by=publisher_id,
        published_at=_now(),
        expires_at=expires_at,
    )
    # 入库
    await notif_repo.create_announcement(db, announcement=item)
    # 写审计
    await audit_service.record(
        db,
        action="announcement.published",
        tenant_id=tenant_id,
        user_id=publisher_id,
        detail={
            "announcement_id": item.id,
            "title": title,
            "audience_type": item.audience_type,
            "show_on_login": item.show_on_login,
        },
    )
    # 返回管理端视图
    return (await _build_announcement_views(db, [item], include_admin_meta=True))[0]


async def delete_announcement(
    db: AsyncSession, *, tenant_id: str, operator_id: str, announcement_id: str
) -> None:
    """平台管理员删除官方公告。"""
    # 查公告
    item = await notif_repo.get_announcement(db, announcement_id=announcement_id)
    # 不存在 404
    if item is None:
        raise AppError("ANNOUNCEMENT_NOT_FOUND", "公告不存在或已被删除", 404)
    # 记录标题用于审计
    title = item.title
    # 删除
    await notif_repo.delete_announcement(db, announcement=item)
    # 写审计
    await audit_service.record(
        db,
        action="announcement.deleted",
        tenant_id=tenant_id,
        user_id=operator_id,
        detail={"announcement_id": announcement_id, "title": title},
    )