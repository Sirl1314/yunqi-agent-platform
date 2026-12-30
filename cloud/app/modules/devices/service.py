"""devices 业务规则：注册、心跳、列表。"""

from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.devices import repository as devices_repo
from app.modules.devices.schemas import DeviceView


async def register(
    db: AsyncSession,
    *,
    tenant_id: str,
    user_id: str,
    device_id: str,
    name: str | None = None,
) -> DeviceView:
    """注册设备：已存在则刷新，不存在则新建。"""
    existing = await devices_repo.get_device(
        db, user_id=user_id, tenant_id=tenant_id, device_id=device_id
    )
    if existing is not None:
        # 老设备重新上线，刷新心跳与名称
        await devices_repo.touch_device(db, existing, name=name)
        return DeviceView.model_validate(existing)

    # 新设备，落库
    device = await devices_repo.create_device(
        db,
        tenant_id=tenant_id,
        user_id=user_id,
        device_id=device_id,
        name=name or "",
    )
    return DeviceView.model_validate(device)


async def heartbeat(
    db: AsyncSession, *, tenant_id: str, user_id: str, device_id: str
) -> None:
    """设备心跳：存在则刷新最后上线时间，不存在静默忽略。"""
    device = await devices_repo.get_device(
        db, user_id=user_id, tenant_id=tenant_id, device_id=device_id
    )
    if device is not None:
        await devices_repo.touch_device(db, device, name=None)


async def list_devices(db: AsyncSession, *, tenant_id: str, user_id: str) -> list[DeviceView]:
    """列出某租户下某用户的所有设备。"""
    devices = await devices_repo.list_devices(db, user_id=user_id, tenant_id=tenant_id)
    return [DeviceView.model_validate(d) for d in devices]
