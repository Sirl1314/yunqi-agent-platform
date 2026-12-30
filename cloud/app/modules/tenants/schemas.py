"""阶段 21B：多租户成员关系的 Pydantic 模型。"""

from pydantic import BaseModel, Field


class MembershipView(BaseModel):
    """成员关系视图：登录响应与切换器共用（单一数据来源）。"""

    # 租户 ID
    tenant_id: str
    # 租户显示名
    tenant_name: str
    # 该租户内角色：管理员 / 用户
    role: str
    # 关系状态：pending / active
    status: str
    # 关系记录 ID（接受邀请时用）
    membership_id: str


class InviteMemberRequest(BaseModel):
    """管理员邀请成员：按已注册的手机号或邮箱邀请。"""

    # 被邀者登录账号（手机号或邮箱）
    account: str = Field(min_length=3, max_length=320)


class AcceptInviteRequest(BaseModel):
    """接受邀请：凭成员关系记录 ID。"""

    # 成员关系 ID
    membership_id: str = Field(min_length=1, max_length=36)


class SwitchTenantRequest(BaseModel):
    """切换激活租户：目标租户必须是自己 active 成员。"""

    # 目标租户 ID
    tenant_id: str = Field(min_length=1, max_length=36)


class SwitchTenantResponse(BaseModel):
    """切换成功：返回新租户上下文下签发的令牌。"""

    # 新访问令牌
    access_token: str
    # 新刷新令牌（绑定激活租户，过期后仍在当前租户内续期）
    refresh_token: str
    token_type: str = "bearer"
    # 有效期秒数
    expires_in: int
    # 激活租户 ID
    tenant_id: str
    # 激活租户名称
    tenant_name: str
    # 激活租户内的角色与权限
    role: str
    permissions: list[str]
