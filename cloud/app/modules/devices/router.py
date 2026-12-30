"""devices 路由：注册、心跳、列表（列表需设备管理权限）。"""

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_claims, get_db, require_permission
from app.core.permissions import Permissions
from app.modules.devices import service
from app.modules.devices.schemas import DeviceHeartbeatRequest, DeviceRegisterRequest, DeviceView

router = APIRouter(prefix="/devices", tags=["devices"])


@router.get("/ping")
async def ping() -> dict:
    return {"module": "devices", "status": "ok"}


@router.post("/register", response_model=DeviceView)
async def register(
    payload: DeviceRegisterRequest,
    db: AsyncSession = Depends(get_db),
    claims: dict = Depends(get_current_claims),
) -> DeviceView:
    # 登录即可注册自己的设备，按 token 里的租户与用户落库
    return await service.register(
        db,
        tenant_id=claims["tenant_id"],
        user_id=claims["sub"],
        device_id=payload.device_id,
        name=payload.name,
    )


@router.post("/heartbeat", response_model=dict)
async def heartbeat(
    payload: DeviceHeartbeatRequest,
    db: AsyncSession = Depends(get_db),
    claims: dict = Depends(get_current_claims),
) -> dict:
    # 心跳只刷新自己设备的最后上线时间
    await service.heartbeat(
        db,
        tenant_id=claims["tenant_id"],
        user_id=claims["sub"],
        device_id=payload.device_id,
    )
    return {"ok": True}


@router.get("", response_model=list[DeviceView])
async def list_devices(
    db: AsyncSession = Depends(get_db),
    claims: dict = Depends(require_permission(Permissions.DEVICE_MANAGE)),
) -> list[DeviceView]:
    # 列表属于管理操作，需设备管理权限
    return await service.list_devices(
        db, tenant_id=claims["tenant_id"], user_id=claims["sub"]
    )
