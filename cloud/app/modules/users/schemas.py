"""users Pydantic 请求与响应模型。"""

from pydantic import BaseModel, Field


class UserProfile(BaseModel):
    """返回给桌面端的当前用户资料，账号优先手机号。"""

    # 用户 ID
    user_id: str
    # 租户 ID
    tenant_id: str
    # 租户名称，供桌面端展示当前租户，与登录返回保持同一份数据
    tenant_name: str
    # 显示名（昵称）
    name: str
    # 登录账号：手机号或邮箱，手机号优先
    account: str
    # 是否以邮箱注册（用于界面提示，手机号用户为 False）
    has_email: bool
    # 当前角色名：管理员 / 用户
    role: str = ""
    # 当前权限点列表，供桌面端恢复会话后同步界面门控
    permissions: list[str] = []


class UpdateProfileRequest(BaseModel):
    """更新个人资料请求，本阶段只允许改显示名。"""

    # 新显示名，去掉首尾空格后至少 1 个字符
    name: str = Field(min_length=1, max_length=100)
