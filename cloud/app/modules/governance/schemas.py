"""企业治理 Pydantic 模型。"""

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


class GovernancePolicyUpdate(BaseModel):
    """更新租户治理策略请求。"""

    retention_days: int = Field(ge=1, le=3650)
    audit_export_max_rows: int = Field(ge=100, le=20000)
    redaction_enabled: bool = True
    cost_alert_threshold_ratio: int = Field(ge=1, le=100)


class GovernancePolicyView(BaseModel):
    """租户治理策略视图。"""

    model_config = ConfigDict(from_attributes=True)

    tenant_id: str
    retention_days: int
    audit_export_max_rows: int
    redaction_enabled: bool
    cost_alert_threshold_ratio: int
    updated_by: str | None = None
    updated_at: datetime | None = None


class GovernanceOverviewView(BaseModel):
    """治理总览：策略 + 成本告警 + 留存摘要。"""

    policy: GovernancePolicyView
    consumed_tokens: int
    granted_tokens: int
    usage_percent: int
    alert_level: str
    alert_threshold_ratio: int
    expired_audit_logs: int
    total_audit_logs: int
    oldest_audit_at: datetime | None = None


class RetentionSummaryView(BaseModel):
    """审计日志留存摘要。"""

    retention_days: int
    expired_logs: int
    total_logs: int
    oldest_log_at: datetime | None = None


class AuditExportMeta(BaseModel):
    """审计导出结果元信息（返回内容通过响应体流式下载）。"""

    format: str
    exported_rows: int
    truncated: bool
    redaction_enabled: bool