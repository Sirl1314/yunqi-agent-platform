"""devices 设备管理测试。"""

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import hash_password
from app.modules.devices import service
from app.modules.tenants.models import Tenant
from app.modules.users.models import User


async def _seed_user(db: AsyncSession, email: str = "a@b.com") -> User:
    """建一个测试租户和用户。"""
    tenant = Tenant(name="t", slug=email.split("@")[0])
    db.add(tenant)
    await db.flush()
    user = User(
        tenant_id=tenant.id,
        email=email,
        password_hash=hash_password("pass123"),
        name="用户",
        status="active",
    )
    db.add(user)
    await db.flush()
    return user


async def test_register_creates_device(db_session: AsyncSession) -> None:
    user = await _seed_user(db_session)
    view = await service.register(
        db_session, tenant_id=user.tenant_id, user_id=user.id, device_id="dev-1", name="本机"
    )
    assert view.device_id == "dev-1"
    assert view.name == "本机"


async def test_register_existing_does_not_duplicate(db_session: AsyncSession) -> None:
    """重复注册同一设备只刷新，不重复建记录。"""
    user = await _seed_user(db_session)
    await service.register(
        db_session, tenant_id=user.tenant_id, user_id=user.id, device_id="dev-1", name="旧名"
    )
    view = await service.register(
        db_session, tenant_id=user.tenant_id, user_id=user.id, device_id="dev-1", name="新名"
    )
    assert view.name == "新名"
    devices = await service.list_devices(db_session, tenant_id=user.tenant_id, user_id=user.id)
    assert len(devices) == 1


async def test_list_devices_tenant_isolation(db_session: AsyncSession) -> None:
    """两个租户各注册一台设备，互不可见。"""
    user1 = await _seed_user(db_session, email="a@b.com")
    user2 = await _seed_user(db_session, email="c@d.com")
    await service.register(db_session, tenant_id=user1.tenant_id, user_id=user1.id, device_id="dev-a")
    await service.register(db_session, tenant_id=user2.tenant_id, user_id=user2.id, device_id="dev-b")

    d1 = await service.list_devices(db_session, tenant_id=user1.tenant_id, user_id=user1.id)
    d2 = await service.list_devices(db_session, tenant_id=user2.tenant_id, user_id=user2.id)
    assert [x.device_id for x in d1] == ["dev-a"]
    assert [x.device_id for x in d2] == ["dev-b"]


async def test_heartbeat_keeps_device(db_session: AsyncSession) -> None:
    """心跳不报错，设备仍在列表。"""
    user = await _seed_user(db_session)
    await service.register(db_session, tenant_id=user.tenant_id, user_id=user.id, device_id="dev-1")
    await service.heartbeat(db_session, tenant_id=user.tenant_id, user_id=user.id, device_id="dev-1")
    devices = await service.list_devices(db_session, tenant_id=user.tenant_id, user_id=user.id)
    assert len(devices) == 1
