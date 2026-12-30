"""audit Pydantic 模型。"""

from datetime import datetime
from typing import Any

from pydantic import BaseModel, ConfigDict


class AuditLogView(BaseModel):
    """审计日志视图。"""

    model_config = ConfigDict(from_attributes=True)

    id: str
    tenant_id: str | None
    user_id: str | None
    action: str
    detail: dict[str, Any] | None
    prev_hash: str = ""
    entry_hash: str = ""
    created_at: datetime
