"""devices Pydantic 请求与响应模型。"""

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


class DeviceRegisterRequest(BaseModel):
    """注册设备请求，device_id 由桌面端生成的稳定标识。"""

    device_id: str = Field(min_length=1, max_length=200)
    name: str | None = Field(default=None, max_length=200)


class DeviceHeartbeatRequest(BaseModel):
    """心跳请求，只上报设备标识。"""

    device_id: str = Field(min_length=1, max_length=200)


class DeviceView(BaseModel):
    """设备视图，返回给前端。"""

    model_config = ConfigDict(from_attributes=True)

    id: str
    device_id: str
    name: str
    last_seen_at: datetime
    created_at: datetime
