"""阶段 45：平台 → 旧 SaaS 身份同步与短期委托令牌签发。"""

# 导入 json 解析租户映射配置
import json
# 导入 datetime 计算令牌时间
from datetime import datetime, timedelta, timezone
# 导入 typing 类型
from typing import Any
# 导入 uuid4 生成 jti
from uuid import uuid4

# 导入 httpx 发起同步请求
import httpx
# 导入 PyJWT 签发 RS256 令牌
import jwt
# 导入 SQLAlchemy 查询
from sqlalchemy import select
# 导入 AsyncSession
from sqlalchemy.ext.asyncio import AsyncSession

# 导入集中配置
from app.core.config import settings
# 导入业务异常
from app.core.errors import AppError
# 导入用户角色模型
from app.modules.auth.models import Role, UserRole
# 导入同步事件模型
from app.modules.saas_bridge.models import SaasSyncEvent
# 导入租户、成员关系与用户模型
from app.modules.tenants.models import Tenant, TenantMembership
# 导入用户模型
from app.modules.users.models import User

# 平台固定角色名与本模块复用
ROLE_ADMIN_NAME = "管理员"
# 云栖平台开发者角色名
ROLE_DEVELOPER_NAME = "开发者"
# 云栖平台普通用户角色名
ROLE_USER_NAME = "用户"
# 平台角色 → 旧 SaaS 角色映射（单一事实来源；管理员可写，其余只读）
PLATFORM_ROLE_TO_SAAS_ROLE: dict[str, str] = {
    ROLE_ADMIN_NAME: "admin",
    ROLE_DEVELOPER_NAME: "analyst",
    ROLE_USER_NAME: "analyst",
}
# 默认 SaaS 角色：未知角色一律降级只读
DEFAULT_SAAS_ROLE = "analyst"
# 事件类型常量
EVENT_IDENTITY_UPSERT = "identity.upsert"
# 最大重试次数
MAX_SYNC_ATTEMPTS = 10


def _tenant_map() -> dict[str, str]:
    """读取平台租户到旧 SaaS 租户的映射配置。"""
    # 空配置返回空映射
    raw = (settings.saas_bridge_tenant_map_json or "").strip()
    # 未配置直接返回
    if not raw:
        return {}
    # 解析 JSON
    try:
        # 解析为字典
        parsed = json.loads(raw)
    # 解析失败按空映射处理并让配置错误暴露在日志
    except ValueError as exc:
        # 抛配置错误，避免静默走错租户
        raise AppError("SAAS_BRIDGE_CONFIG_INVALID", "SAAS_BRIDGE_TENANT_MAP_JSON 不是合法 JSON", 500) from exc
    # 仅接受字典
    if not isinstance(parsed, dict):
        # 非字典配置错误
        raise AppError("SAAS_BRIDGE_CONFIG_INVALID", "SAAS_BRIDGE_TENANT_MAP_JSON 必须是对象", 500)
    # 只保留字符串映射
    return {str(key): str(value) for key, value in parsed.items() if key and value}


def resolve_saas_tenant_id(platform_tenant_id: str) -> str:
    """把平台租户映射为旧 SaaS tenant_id，未映射时直接使用平台租户 ID。"""
    # 读取映射
    mapping = _tenant_map()
    # 返回映射后的 SaaS 租户 ID
    return mapping.get(platform_tenant_id, platform_tenant_id)


def map_role_to_saas(role_name: str) -> str:
    """把平台租户内角色名转换为旧 SaaS 角色编码。"""
    # 查表并兜底只读角色
    return PLATFORM_ROLE_TO_SAAS_ROLE.get(role_name, DEFAULT_SAAS_ROLE)


async def build_identity_payload(
    db: AsyncSession, *, tenant_id: str, user_id: str
) -> dict[str, Any]:
    """组装某用户在某租户下的旧 SaaS 影子身份快照。"""
    # 查租户
    tenant = await db.get(Tenant, tenant_id)
    # 租户不存在直接拒绝
    if tenant is None:
        # 抛异常
        raise AppError("TENANT_NOT_FOUND", "租户不存在", 404)
    # 查用户
    user = await db.get(User, user_id)
    # 用户不存在直接拒绝
    if user is None:
        # 抛异常
        raise AppError("USER_NOT_FOUND", "用户不存在", 404)
    # 查租户成员关系
    membership = (
        await db.execute(
            # 按用户+租户查唯一成员关系
            select(TenantMembership).where(
                TenantMembership.user_id == user_id,
                TenantMembership.tenant_id == tenant_id,
            )
        )
    ).scalar_one_or_none()
    # 没有 active 成员关系时尝试从主租户与角色表兜底
    if membership is None or membership.status != "active":
        # 只有用户主租户匹配时才允许兜底
        if user.tenant_id != tenant_id:
            # 非主租户且无 active 成员关系不允许同步
            raise AppError("MEMBERSHIP_REQUIRED", "当前账号不是该租户的有效成员", 403)
        # 查主租户角色绑定
        role_row = (
            await db.execute(
                # 关联 roles 取角色名
                select(Role.name)
                .join(UserRole, UserRole.role_id == Role.id)
                .where(UserRole.user_id == user_id, Role.tenant_id == tenant_id)
                .limit(1)
            )
        ).scalar_one_or_none()
        # 角色名兜底普通用户
        role_name = role_row or ROLE_USER_NAME
    # 有 active 成员关系时直接用成员关系角色
    else:
        # 取成员关系里的固定角色名
        role_name = membership.role
    # 账号标识优先邮箱其次手机号最后用户 ID
    username = user.email or user.phone or user.id
    # 组装同步负载
    return {
        # 平台租户 ID（审计追溯）
        "platformTenantId": tenant_id,
        # 旧 SaaS 使用的 tenant_id
        "tenantId": resolve_saas_tenant_id(tenant_id),
        # 平台用户 ID（业务 created_by / 审计真实操作人）
        "userId": user.id,
        # 登录账号标识
        "username": username,
        # 显示名称
        "displayName": user.name or username,
        # 映射后的旧 SaaS 角色编码
        "role": map_role_to_saas(role_name),
        # 是否启用：要求用户 active 且租户 active/trial
        "enabled": bool(user.status == "active" and tenant.status in ("active", "trial")),
    }


async def _deliver_event(db: AsyncSession, event: SaasSyncEvent) -> bool:
    """把同步事件 POST 给旧 SaaS；成功返回 True，失败记录原因不抛异常。"""
    # 未开启桥接时不发网络请求，只保留 pending 事件
    if not settings.saas_bridge_enabled:
        # 返回未投递
        return False
    # 基础地址或令牌未配置时记录错误
    if not settings.saas_bridge_base_url.strip() or not settings.saas_bridge_provisioning_token:
        # 记录失败原因
        event.last_error = "SAAS_BRIDGE_BASE_URL 或 SAAS_BRIDGE_PROVISIONING_TOKEN 未配置"
        # 状态置 failed 待修复配置后重试
        event.status = "failed"
        # 返回失败
        return False
    # 拼接同步接口地址
    url = settings.saas_bridge_base_url.rstrip("/") + "/internal/saas/identities"
    # 组装请求头
    headers = {
        # 内部服务共享令牌
        "X-Saas-Provisioning-Token": settings.saas_bridge_provisioning_token,
        # 请求内容类型
        "Content-Type": "application/json",
        # 接收 JSON 响应
        "Accept": "application/json",
    }
    # 记录尝试次数
    event.attempts += 1
    # 发起请求
    try:
        # 使用独立客户端，设置短超时避免拖慢平台建号事务
        async with httpx.AsyncClient(timeout=float(settings.saas_bridge_http_timeout_seconds)) as client:
            # 投递身份快照
            resp = await client.post(url, headers=headers, json=event.payload_json)
    # 捕获网络与超时错误
    except Exception as exc:  # noqa: BLE001
        # 记录错误摘要
        event.last_error = f"同步请求失败：{type(exc).__name__}"
        # 标记失败以备重试
        event.status = "failed"
        # 返回失败
        return False
    # 非 2xx 视为失败
    if resp.status_code < 200 or resp.status_code >= 300:
        # 记录状态码
        event.last_error = f"SaaS 返回 HTTP {resp.status_code}"
        # 标记失败
        event.status = "failed"
        # 返回失败
        return False
    # 清空错误信息
    event.last_error = ""
    # 标记已同步
    event.status = "synced"
    # 返回成功
    return True


async def notify_identity_changed(
    db: AsyncSession, *, tenant_id: str, user_id: str
) -> SaasSyncEvent | None:
    """登记并尽力同步一次平台身份变更；任何异常都不阻断平台主流程。"""
    # 尝试组装身份快照
    try:
        # 生成同步负载
        payload = await build_identity_payload(db, tenant_id=tenant_id, user_id=user_id)
    # 身份数据不完整时跳过同步
    except AppError:
        # 返回 None 表示取消同步
        return None
    # 新建 outbox 事件
    event = SaasSyncEvent(
        # 租户隔离键
        tenant_id=tenant_id,
        # 用户 ID
        user_id=user_id,
        # 事件类型
        event_type=EVENT_IDENTITY_UPSERT,
        # 同步负载
        payload_json=payload,
        # 初始状态
        status="pending",
    )
    # 写入会话（与平台业务同一事务）
    db.add(event)
    # 立即 flush 以拿到事件主键
    await db.flush()
    # 开启桥接时同步尝试一次
    if settings.saas_bridge_enabled:
        # 投递事件
        await _deliver_event(db, event)
    # 返回事件
    return event


async def mint_delegated_token(db: AsyncSession, *, tenant_id: str, user_id: str) -> str | None:
    """为网关工具调用签发短期 audience=legacy-saas 的 RS256 委托令牌。"""
    # 桥接开关关闭时不签发，保持旧测试和旧行为
    if not settings.saas_bridge_enabled:
        # 返回 None
        return None
    # 私钥缺失时拒绝，避免用未签名身份调用旧 SaaS
    if not settings.saas_bridge_private_key_pem.strip() and not settings.saas_bridge_private_key_path.strip():
        # 抛配置错误
        raise AppError("SAAS_BRIDGE_KEY_MISSING", "SAAS_BRIDGE_PRIVATE_KEY_PEM 未配置，无法调用旧 SaaS", 503)
    # 读取最新身份快照（包含角色、租户状态）
    payload = await build_identity_payload(db, tenant_id=tenant_id, user_id=user_id)
    # 用户或租户被禁用时拒绝签发
    if not payload["enabled"]:
        # 抛权限错误
        raise AppError("ACCOUNT_DISABLED", "当前账号或所属租户已停用", 403)
    # 当前 UTC 时间
    now = datetime.now(timezone.utc)
    # 令牌有效期
    ttl = max(30, int(settings.saas_bridge_token_ttl_seconds))
    # 组装 JWT claims
    claims: dict[str, Any] = {
        # 发行方
        "iss": settings.saas_bridge_issuer,
        # 受众固定为旧 SaaS
        "aud": settings.saas_bridge_audience,
        # 主体为平台用户 ID
        "sub": payload["userId"],
        # 旧 SaaS 租户 ID（目标隔离键）
        "tenantId": payload["tenantId"],
        # 平台租户 ID（追溯）
        "platformTenantId": payload["platformTenantId"],
        # 平台用户 ID（业务归属）
        "userId": payload["userId"],
        # 登录账号
        "username": payload["username"],
        # 显示名
        "displayName": payload["displayName"],
        # SaaS 角色编码
        "role": payload["role"],
        # 令牌唯一 ID
        "jti": uuid4().hex,
        # 签发时间
        "iat": int(now.timestamp()),
        # 生效时间（留 5 秒时钟偏移余量）
        "nbf": int(now.timestamp()) - 5,
        # 过期时间（短期委托）
        "exp": int((now + timedelta(seconds=ttl)).timestamp()),
    }
    # 处理 PEM 中可能出现的字面量换行
    private_key = settings.saas_bridge_private_key_pem.replace("\\n", "\n")
    # 优先从挂载文件读取私钥（生产环境文件权限 600）
    if settings.saas_bridge_private_key_path.strip():
        # 延迟导入标准库路径类
        from pathlib import Path
        # 去除首尾空白后读取私钥
        private_key = Path(settings.saas_bridge_private_key_path).read_text(encoding="utf-8").strip()
    # 签发 RS256 令牌
    token = jwt.encode(
        # claims 载荷
        claims,
        # RSA 私钥
        private_key,
        # 非对称签名算法（旧 SaaS 只持公钥）
        algorithm="RS256",
        # 附带 kid 便于后续轮换
        headers={"kid": settings.saas_bridge_key_id},
    )
    # PyJWT 2.x 返回 str
    return str(token)


async def process_pending_events(db: AsyncSession, *, limit: int = 100) -> dict[str, int]:
    """重试所有未同步事件，返回统计结果（供 CLI 使用）。"""
    # 查询待处理/失败且未超重试上限的事件
    events = (
        await db.execute(
            # 按创建时间升序处理
            select(SaasSyncEvent)
            .where(SaasSyncEvent.status != "synced", SaasSyncEvent.attempts < MAX_SYNC_ATTEMPTS)
            .order_by(SaasSyncEvent.created_at)
            .limit(max(1, limit))
        )
    ).scalars().all()
    # 统计成功数
    synced = 0
    # 统计失败数
    failed = 0
    # 逐个处理事件
    for event in events:
        # 尝试从最新平台数据重建负载，避免陈旧角色
        try:
            # 有用户 ID 时刷新负载
            if event.tenant_id and event.user_id:
                # 重建快照
                event.payload_json = await build_identity_payload(
                    db, tenant_id=event.tenant_id, user_id=event.user_id
                )
        # 用户/租户已不存在时保留旧负载，允许把 disabled 同步给 SaaS
        except AppError:
            # 保留原负载继续投递
            pass
        # 投递事件
        ok = await _deliver_event(db, event)
        # 成功计数
        if ok:
            # 成功 +1
            synced += 1
        # 失败计数
        else:
            # 失败 +1
            failed += 1
    # 提交事务
    await db.commit()
    # 返回统计
    return {"synced": synced, "failed": failed, "total": len(events)}