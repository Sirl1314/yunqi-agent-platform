"""阶段 42：云端评测报表接口入出参模型。"""

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field


class EvalReportSyncRequest(BaseModel):
    """同步一条报表快照：同一业务键重复提交时覆盖更新。"""

    # 报表类型
    report_type: str = Field(min_length=1, max_length=40)
    # 业务键
    report_key: str = Field(min_length=1, max_length=120)
    # 可读标题
    title: str = Field(default="", max_length=200)
    # 报表载荷（JSON 对象）
    payload: dict[str, Any] = Field(default_factory=dict)


class EvalReportView(BaseModel):
    """评测报表快照视图。"""

    # 快照 ID
    id: str
    # 租户 ID
    tenant_id: str
    # 租户名称（平台跨租户视图返回）
    tenant_name: str = ""
    # 账号 ID
    user_id: str
    # 报表类型
    report_type: str
    # 业务键
    report_key: str
    # 标题
    title: str
    # 报表载荷
    payload: dict[str, Any]
    # 创建时间
    created_at: datetime
    # 更新时间
    updated_at: datetime