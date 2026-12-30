"""信息中心 Pydantic 模型：公告、个人通知与未读统计。"""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class AnnouncementCreateRequest(BaseModel):
    """平台管理员发布官方公告的请求体。"""

    # 标题
    title: str = Field(min_length=1, max_length=120)
    # 正文
    content: str = Field(min_length=1, max_length=5000)
    # 级别
    level: Literal["normal", "important", "warning"] = "normal"
    # 可见范围
    audience_type: Literal["all", "tenant", "user"] = "all"
    # 指定租户 ID（范围是 tenant 时必填）
    audience_tenant_id: str | None = Field(default=None, max_length=36)
    # 指定用户 ID（范围是 user 时必填）
    audience_user_id: str | None = Field(default=None, max_length=36)
    # 是否置顶
    pinned: bool = False
    # 是否登录后弹窗提醒
    show_on_login: bool = False
    # 过期时间（可选）
    expires_at: datetime | None = None


class AnnouncementView(BaseModel):
    """公告视图：普通用户与管理端共用，管理端额外带目标描述和阅读数。"""

    model_config = ConfigDict(from_attributes=True)

    # 公告 ID
    id: str
    # 标题
    title: str
    # 正文
    content: str
    # 级别
    level: str
    # 可见范围
    audience_type: str = "all"
    # 目标租户 ID
    audience_tenant_id: str | None = None
    # 目标用户 ID
    audience_user_id: str | None = None
    # 目标名称描述（管理端展示用）
    audience_label: str = ""
    # 是否置顶
    pinned: bool = False
    # 是否登录弹窗
    show_on_login: bool = False
    # 状态
    status: str = "published"
    # 发布人显示名
    publisher_name: str = ""
    # 发布时间
    published_at: datetime | None = None
    # 过期时间
    expires_at: datetime | None = None
    # 当前用户是否已读（普通用户列表用）
    read: bool = False
    # 已读人数（管理端展示用）
    read_count: int = 0


class UserNotificationView(BaseModel):
    """个人通知视图。"""

    model_config = ConfigDict(from_attributes=True)

    # 通知 ID
    id: str
    # 类型
    kind: str
    # 标题
    title: str
    # 正文
    content: str
    # 是否已读
    read: bool = False
    # 创建时间
    created_at: datetime


class NotificationSummary(BaseModel):
    """信息中心汇总：未读总数与需要登录弹窗的公告。"""

    # 未读总数
    unread_count: int
    # 需要登录弹窗的未读公告（按置顶 + 时间排序）
    login_popups: list[AnnouncementView]


class NotificationCenterView(BaseModel):
    """信息中心完整列表。"""

    # 未读总数
    unread_count: int
    # 当前用户可见公告
    announcements: list[AnnouncementView]
    # 个人通知
    notifications: list[UserNotificationView]