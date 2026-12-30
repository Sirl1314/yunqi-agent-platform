"""信息中心路由：用户端消息列表/已读，以及平台管理员官方公告发布管理。"""

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_claims, get_db, require_permission
from app.core.errors import AppError
from app.core.permissions import Permissions
from app.modules.notifications import service as notif_service
from app.modules.notifications.schemas import (
    AnnouncementCreateRequest,
    AnnouncementView,
    NotificationCenterView,
    NotificationSummary,
)

router = APIRouter(prefix="/notifications", tags=["notifications"])


def _tenant_id(claims: dict) -> str:
    """取当前激活租户 ID，没有直接 403。"""
    # 读取租户
    tenant_id = claims.get("tenant_id")
    # 校验存在
    if not tenant_id:
        raise AppError("TENANT_REQUIRED", "当前账号未绑定租户", 403)
    # 返回字符串
    return str(tenant_id)


def _user_id(claims: dict) -> str:
    """取当前登录用户 ID。"""
    # 读取 sub
    user_id = claims.get("sub")
    # 校验存在
    if not user_id:
        raise AppError("USER_REQUIRED", "当前账号信息不完整", 403)
    # 返回字符串
    return str(user_id)


@router.get("/ping")
async def ping() -> dict:
    """模块健康检查。"""
    return {"module": "notifications", "status": "ok"}


@router.get("/summary", response_model=NotificationSummary)
async def get_summary(
    claims: dict = Depends(get_current_claims), db: AsyncSession = Depends(get_db)
) -> NotificationSummary:
    """当前用户未读总数与登录弹窗公告。"""
    # 调服务层
    return await notif_service.get_summary(db, tenant_id=_tenant_id(claims), user_id=_user_id(claims))


@router.get("/center", response_model=NotificationCenterView)
async def get_center(
    claims: dict = Depends(get_current_claims), db: AsyncSession = Depends(get_db)
) -> NotificationCenterView:
    """当前用户信息中心列表。"""
    # 调服务层
    return await notif_service.get_center(db, tenant_id=_tenant_id(claims), user_id=_user_id(claims))


@router.post("/announcements/{announcement_id}/read")
async def read_announcement(
    announcement_id: str,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """标记一条公告已读。"""
    # 调服务层
    await notif_service.mark_announcement_read(
        db,
        tenant_id=_tenant_id(claims),
        user_id=_user_id(claims),
        announcement_id=announcement_id,
    )
    # 返回成功
    return {"ok": True}


@router.post("/items/{notification_id}/read")
async def read_notification(
    notification_id: str,
    claims: dict = Depends(get_current_claims),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """标记一条个人通知已读。"""
    # 调服务层
    await notif_service.mark_notification_read(
        db,
        tenant_id=_tenant_id(claims),
        user_id=_user_id(claims),
        notification_id=notification_id,
    )
    # 返回成功
    return {"ok": True}


@router.post("/read-all")
async def read_all(
    claims: dict = Depends(get_current_claims), db: AsyncSession = Depends(get_db)
) -> dict:
    """全部标记已读。"""
    # 调服务层
    await notif_service.mark_all_read(db, tenant_id=_tenant_id(claims), user_id=_user_id(claims))
    # 返回成功
    return {"ok": True}


@router.get("/admin/announcements", response_model=list[AnnouncementView])
async def admin_list_announcements(
    claims: dict = Depends(require_permission(Permissions.PLATFORM_ANNOUNCEMENT_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> list[AnnouncementView]:
    """平台管理员查看全部官方公告。"""
    # 调服务层
    return await notif_service.admin_list_announcements(db)


@router.post("/admin/announcements", response_model=AnnouncementView, status_code=201)
async def admin_create_announcement(
    payload: AnnouncementCreateRequest,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_ANNOUNCEMENT_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> AnnouncementView:
    """平台管理员发布官方公告。"""
    # 调服务层创建
    return await notif_service.create_announcement(
        db,
        tenant_id=_tenant_id(claims),
        publisher_id=_user_id(claims),
        payload=payload,
    )


@router.delete("/admin/announcements/{announcement_id}")
async def admin_delete_announcement(
    announcement_id: str,
    claims: dict = Depends(require_permission(Permissions.PLATFORM_ANNOUNCEMENT_MANAGE)),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """平台管理员删除官方公告。"""
    # 调服务层删除
    await notif_service.delete_announcement(
        db,
        tenant_id=_tenant_id(claims),
        operator_id=_user_id(claims),
        announcement_id=announcement_id,
    )
    # 返回成功
    return {"ok": True}