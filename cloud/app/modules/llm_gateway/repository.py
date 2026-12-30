"""llm_gateway 数据访问：渠道与调用记录。租户级查询强制带 tenant_id。"""

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.llm_gateway.models import LlmCall, LlmChannel, TenantLlmSetting


async def list_active_channels(db: AsyncSession, *, tenant_id: str) -> list[LlmChannel]:
    """查询某租户可用的渠道：平台托管（tenant_id 为空）或本租户私有，且状态为 active。"""
    # tenant_id 只允许命中「平台托管」或「本租户私有」，不会查到别的租户私有渠道
    result = await db.execute(
        select(LlmChannel).where(
            LlmChannel.status == "active",
            or_(LlmChannel.tenant_id.is_(None), LlmChannel.tenant_id == tenant_id),
        )
    )
    # 返回渠道列表
    return list(result.scalars().all())


async def list_visible_channels(db: AsyncSession, *, tenant_id: str) -> list[LlmChannel]:
    """列出某租户可见的全部渠道（平台托管 + 本租户私有，含停用），用于渠道管理。"""
    # 只命中平台托管或本租户私有，避免跨租户泄漏
    result = await db.execute(
        select(LlmChannel)
        .where(or_(LlmChannel.tenant_id.is_(None), LlmChannel.tenant_id == tenant_id))
        .order_by(LlmChannel.created_at, LlmChannel.name)
    )
    # 返回列表
    return list(result.scalars().all())


async def get_visible_channel(
    db: AsyncSession, *, tenant_id: str, channel_id: str
) -> LlmChannel | None:
    """按 ID 取某租户可见的渠道（平台托管或本租户私有）。"""
    # 查询条件同时限制可见范围
    result = await db.execute(
        select(LlmChannel).where(
            LlmChannel.id == channel_id,
            or_(LlmChannel.tenant_id.is_(None), LlmChannel.tenant_id == tenant_id),
        )
    )
    # 返回单个或空
    return result.scalar_one_or_none()


async def delete_channel(db: AsyncSession, channel: LlmChannel) -> None:
    """删除渠道（路由层先校验归属只允许租户私有）。"""
    # 标记删除并 flush
    await db.delete(channel)
    await db.flush()


async def get_tenant_setting(db: AsyncSession, *, tenant_id: str) -> TenantLlmSetting | None:
    """按租户 ID 读取云端模型配置，不存在返回 None。"""
    # 主键精确查询，租户隔离由 tenant_id 条件保证
    result = await db.execute(
        select(TenantLlmSetting).where(TenantLlmSetting.tenant_id == tenant_id)
    )
    # 返回单条或空
    return result.scalar_one_or_none()


async def upsert_tenant_setting(
    db: AsyncSession, *, tenant_id: str, trial_token_quota: int
) -> TenantLlmSetting:
    """写入或更新租户级云端模型配置并 flush。"""
    # 先查已有配置
    setting = await get_tenant_setting(db, tenant_id=tenant_id)
    # 没有就新建一行
    if setting is None:
        # 组装配置对象
        setting = TenantLlmSetting(tenant_id=tenant_id, trial_token_quota=trial_token_quota)
        # 加入会话
        db.add(setting)
    else:
        # 已有配置直接覆盖试用额度
        setting.trial_token_quota = trial_token_quota
    # flush 让后续查询可见
    await db.flush()
    # 返回配置对象
    return setting


async def create_channel(
    db: AsyncSession,
    *,
    name: str,
    base_url: str,
    models_json: list[str],
    tenant_id: str | None = None,
    provider: str = "",
    api_key_encrypted: str = "",
    weight: int = 100,
    status: str = "active",
) -> LlmChannel:
    """新增模型渠道并 flush 拿到主键，供测试与后台配置使用。"""
    # 组装渠道对象
    channel = LlmChannel(
        tenant_id=tenant_id,
        name=name,
        provider=provider,
        base_url=base_url,
        api_key_encrypted=api_key_encrypted,
        models_json=models_json,
        weight=weight,
        status=status,
    )
    # 加入会话
    db.add(channel)
    # flush 拿主键，提交由调用方决定
    await db.flush()
    # 返回渠道对象
    return channel


async def create_call(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    model: str,
    status: str,
    channel_id: str | None = None,
    device_id: str | None = None,
    error_code: str | None = None,
    streamed: bool = False,
    prompt_tokens: int = 0,
    completion_tokens: int = 0,
    total_tokens: int = 0,
    cost: int = 0,
    latency_ms: int = 0,
) -> LlmCall:
    """新增一条模型调用记录并 flush 拿到主键。"""
    # 组装调用记录
    call = LlmCall(
        tenant_id=tenant_id,
        user_id=user_id,
        device_id=device_id,
        channel_id=channel_id,
        model=model,
        status=status,
        error_code=error_code,
        streamed=streamed,
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        total_tokens=total_tokens,
        cost=cost,
        latency_ms=latency_ms,
    )
    # 加入会话
    db.add(call)
    # flush 拿到主键，便于流水关联 call.id
    await db.flush()
    # 返回调用记录
    return call