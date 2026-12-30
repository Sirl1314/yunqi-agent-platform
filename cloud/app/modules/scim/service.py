"""阶段 20E：SCIM v2 Users 服务（企业目录同步标准子集）。

- 用于飞书/Entra 等 IdP 把企业员工目录同步到云栖指定租户；
- 支持 GET（列表/单查/简式 filter）、POST（建号）、PUT（替换）、PATCH（active/displayName）、DELETE（停用）；
- 同步账号密码不可用（随机哈希），日常经 SSO 登录；externalId 保证幂等映射；
- 所有操作强制写入 settings.scim_tenant_id 指定租户，并写审计。
"""

import secrets
import uuid
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.core.permissions import ROLE_USER
from app.core.security import hash_password
from app.modules.audit import service as audit_service
from app.modules.auth import repository as auth_repo
from app.modules.auth.models import UserRole
from app.modules.users.models import User

# SCIM 用户资源与列表响应 schema 标识
SCIM_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User"
SCIM_LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse"


def _ensure_configured() -> str:
    """校验 SCIM 已配置（token 与目标租户），返回租户 ID。"""
    # 未配置令牌或租户
    if not settings_scim_token() or not settings_scim_tenant():
        # 端点视为不存在
        raise AppError("SCIM_DISABLED", "SCIM 同步未启用", 404)
    # 返回租户 ID
    return settings_scim_tenant()


def settings_scim_token() -> str:
    """读取 SCIM token 配置（延迟导入避免循环引用）。"""
    # 导入配置
    from app.core.config import settings

    # 返回令牌
    return settings.scim_token


def settings_scim_tenant() -> str:
    """读取 SCIM 目标租户配置。"""
    # 导入配置
    from app.core.config import settings

    # 返回租户 ID
    return settings.scim_tenant_id


def _user_to_scim(user: User) -> dict[str, Any]:
    """把云栖用户转成 SCIM 用户资源 JSON。"""
    # 构造资源
    return {
        "schemas": [SCIM_USER_SCHEMA],
        "id": user.id,
        "externalId": user.external_id or "",
        "userName": user.email or user.phone or "",
        "displayName": user.name or "",
        "active": user.status == "active",
        "meta": {
            "resourceType": "User",
            "created": user.created_at.isoformat() if user.created_at else "",
            "location": f"/scim/v2/Users/{user.id}",
        },
    }


def _list_response(users: list[User], total: int, start_index: int, count: int) -> dict[str, Any]:
    """构造 SCIM 列表响应。"""
    # 构造响应体
    return {
        "schemas": [SCIM_LIST_SCHEMA],
        "totalResults": total,
        "itemsPerPage": count,
        "startIndex": start_index,
        "Resources": [_user_to_scim(user) for user in users],
    }


async def _bind_user_role(db: AsyncSession, tenant_id: str, user: User) -> None:
    """给同步账号绑定该租户的用户角色（不存在则不绑定，避免空角色）。"""
    # 查找用户角色
    role = await auth_repo.get_role_by_name(db, tenant_id=tenant_id, name=ROLE_USER)
    # 有角色才绑定
    if role is not None:
        # 绑定
        db.add(UserRole(user_id=user.id, role_id=role.id))


async def list_users(db: AsyncSession, filter_expr: str | None, start_index: int, count: int) -> dict[str, Any]:
    """列出同步租户的用户，支持 externalId/userName 简式 eq 过滤。"""
    # 校验配置
    tenant_id = _ensure_configured()
    # 基础查询
    stmt = select(User).where(User.tenant_id == tenant_id)
    # 简式过滤：externalId eq "x" / userName eq "x"
    if filter_expr:
        # 去掉空白
        expr = filter_expr.strip()
        # 解析 externalId eq
        if expr.startswith("externalId eq "):
            # 取引号内值
            value = expr.split("eq ", 1)[1].strip().strip('"')
            # 过滤 externalId
            stmt = stmt.where(User.external_id == value)
        # 解析 userName eq
        elif expr.startswith("userName eq "):
            # 取引号内值
            value = expr.split("eq ", 1)[1].strip().strip('"')
            # 过滤邮箱
            stmt = stmt.where(User.email == value.lower())
        else:
            # 不支持的过滤器直接报错
            raise AppError("SCIM_FILTER_UNSUPPORTED", f"暂不支持的过滤器：{filter_expr}", 400)
    # 统计总数
    total = len((await db.execute(stmt)).scalars().all())
    # 分页取本页
    page_stmt = stmt.order_by(User.created_at).offset(max(0, start_index - 1)).limit(max(1, min(count, 100)))
    # 查询本页
    users = list((await db.execute(page_stmt)).scalars().all())
    # 返回列表响应
    return _list_response(users, total, start_index, count)


async def get_user(db: AsyncSession, user_id: str) -> dict[str, Any]:
    """单查 SCIM 用户，不存在返回 404。"""
    # 校验配置
    tenant_id = _ensure_configured()
    # 按 ID + 租户查
    user = await db.get(User, user_id)
    # 不存在或不属于同步租户
    if user is None or user.tenant_id != tenant_id:
        # 未找到
        raise AppError("SCIM_USER_NOT_FOUND", "用户不存在", 404)
    # 返回资源
    return _user_to_scim(user)


async def _validate_user_name(user_name: str) -> str:
    """校验并规范化 userName（必须为邮箱）。"""
    # 规范化
    email = (user_name or "").strip().lower()
    # 非邮箱拒绝
    if "@" not in email:
        # 明确报错
        raise AppError("SCIM_INVALID_USERNAME", "userName 必须为企业邮箱", 400)
    # 返回邮箱
    return email


async def create_user(db: AsyncSession, payload: dict[str, Any]) -> dict[str, Any]:
    """SCIM 建号：externalId 幂等，绑定到同步租户与用户角色。"""
    # 校验配置
    tenant_id = _ensure_configured()
    # 规范化邮箱
    email = await _validate_user_name(str(payload.get("userName", "") or ""))
    # 外部标识
    external_id = str(payload.get("externalId", "") or "").strip() or None
    # 已存在同 externalId 拒绝（幂等由 IdP 侧保证不重复发）
    if external_id:
        # 查询
        existing = (await db.execute(select(User).where(User.external_id == external_id))).scalar_one_or_none()
        # 已存在
        if existing is not None:
            # 冲突
            raise AppError("SCIM_CONFLICT", "externalId 已存在", 409)
    # 邮箱已占用也拒绝
    if await auth_repo.get_user_by_email(db, email) is not None:
        # 冲突
        raise AppError("SCIM_CONFLICT", "该邮箱已存在", 409)
    # 建号：随机不可用密码（SSO 登录）
    user = User(
        tenant_id=tenant_id,
        email=email,
        phone=None,
        password_hash=hash_password(secrets.token_urlsafe(24)),
        name=str(payload.get("displayName", "") or "").strip() or email.partition("@")[0],
        status="active" if payload.get("active", True) else "inactive",
        external_id=external_id,
    )
    # 加入会话
    db.add(user)
    # 刷出 ID
    await db.flush()
    # 绑定用户角色
    await _bind_user_role(db, tenant_id, user)
    # 审计
    await audit_service.record(
        db,
        action="scim.user_created",
        tenant_id=tenant_id,
        user_id=user.id,
        detail={"external_id": external_id or "", "email": email},
    )
    # 返回资源
    return _user_to_scim(user)


async def replace_user(db: AsyncSession, user_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    """SCIM 全量替换：userName/displayName/active/externalId。"""
    # 校验配置
    tenant_id = _ensure_configured()
    # 查用户
    user = await db.get(User, user_id)
    # 不存在或越租户
    if user is None or user.tenant_id != tenant_id:
        # 未找到
        raise AppError("SCIM_USER_NOT_FOUND", "用户不存在", 404)
    # 规范化邮箱
    email = await _validate_user_name(str(payload.get("userName", "") or ""))
    # 邮箱占用检查（排除自身）
    holder = await auth_repo.get_user_by_email(db, email)
    # 被他人占用拒绝
    if holder is not None and holder.id != user.id:
        # 冲突
        raise AppError("SCIM_CONFLICT", "该邮箱已被其他账号使用", 409)
    # 更新字段
    user.email = email
    # 显示名
    user.name = str(payload.get("displayName", "") or "").strip() or user.name
    # 活跃状态
    user.status = "active" if payload.get("active", True) else "inactive"
    # 外部标识
    user.external_id = str(payload.get("externalId", "") or "").strip() or None
    # 审计
    await audit_service.record(
        db,
        action="scim.user_updated",
        tenant_id=tenant_id,
        user_id=user.id,
        detail={"email": email},
    )
    # 返回资源
    return _user_to_scim(user)


async def patch_user(db: AsyncSession, user_id: str, operations: list[dict[str, Any]]) -> dict[str, Any]:
    """SCIM PATCH（JSON Patch 子集）：只支持 replace active / displayName。"""
    # 校验配置
    tenant_id = _ensure_configured()
    # 查用户
    user = await db.get(User, user_id)
    # 不存在或越租户
    if user is None or user.tenant_id != tenant_id:
        # 未找到
        raise AppError("SCIM_USER_NOT_FOUND", "用户不存在", 404)
    # 逐操作应用
    for op in operations:
        # 只支持 replace
        if str(op.get("op", "")) != "replace":
            # 暂不支持
            raise AppError("SCIM_OP_UNSUPPORTED", f"暂不支持的操作：{op.get('op')}", 400)
        # 路径
        path = str(op.get("path", "") or "").strip()
        # 值
        value = op.get("value")
        # 切换 active
        if path == "active":
            # 布尔化
            user.status = "active" if bool(value) else "inactive"
        # 改显示名
        elif path == "displayName":
            # 更新显示名
            user.name = str(value or "").strip() or user.name
        else:
            # 暂不支持
            raise AppError("SCIM_PATH_UNSUPPORTED", f"暂不支持的路径：{path}", 400)
    # 审计
    await audit_service.record(
        db,
        action="scim.user_patched",
        tenant_id=tenant_id,
        user_id=user.id,
        detail={"status": user.status},
    )
    # 返回资源
    return _user_to_scim(user)


async def deactivate_user(db: AsyncSession, user_id: str) -> None:
    """SCIM DELETE：停用而非物理删除，保留审计与历史数据。"""
    # 校验配置
    tenant_id = _ensure_configured()
    # 查用户
    user = await db.get(User, user_id)
    # 不存在或越租户
    if user is None or user.tenant_id != tenant_id:
        # 未找到
        raise AppError("SCIM_USER_NOT_FOUND", "用户不存在", 404)
    # 停用
    user.status = "inactive"
    # 审计
    await audit_service.record(
        db,
        action="scim.user_deactivated",
        tenant_id=tenant_id,
        user_id=user.id,
        detail={"email": user.email or ""},
    )
