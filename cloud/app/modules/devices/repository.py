"""devices 数据访问，所有查询必须带 tenant_id 与 user_id，做租户和用户隔离。"""

from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.devices.models import Device


async def get_device(
    db: AsyncSession, *, user_id: str, tenant_id: str, device_id: str
) -> Device | None:
    """按用户与设备标识查设备，过滤租户。"""
    result = await db.execute(
        select(Device).where(
            Device.user_id == user_id,
            Device.tenant_id == tenant_id,
            Device.device_id == device_id,
        )
    )
    return result.scalar_one_or_none()


async def list_devices(db: AsyncSession, *, user_id: str, tenant_id: str) -> list[Device]:
    """列出某租户下某用户的所有设备。"""
    result = await db.execute(
        select(Device)
        .where(Device.user_id == user_id, Device.tenant_id == tenant_id)
        .order_by(Device.last_seen_at.desc())
    )
    return list(result.scalars().all())


async def create_device(
    db: AsyncSession, *, tenant_id: str, user_id: str, device_id: str, name: str
) -> Device:
    """新建设备记录，记录首次上线时间。"""
    device = Device(
        tenant_id=tenant_id,
        user_id=user_id,
        device_id=device_id,
        name=name,
        last_seen_at=datetime.now(timezone.utc),
    )
    db.add(device)
    await db.flush()
    return device


async def touch_device(db: AsyncSession, device: Device, *, name: str | None) -> None:
    """更新设备最后上线时间，顺带刷新名称。"""
    device.last_seen_at = datetime.now(timezone.utc)
    if name:
        device.name = name
    await db.flush()
