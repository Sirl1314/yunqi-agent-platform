"""企业治理配置模型：每个租户一行集中治理策略。"""

from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, String, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class TenantGovernancePolicy(Base):
    """租户级治理策略：留存天数、审计导出上限、脱敏开关与成本告警阈值。"""

    __tablename__ = "tenant_governance_policies"

    # 每个租户一行策略，主键即租户 ID
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), primary_key=True
    )
    # 审计日志留存天数（只影响留存统计与后续归档策略）
    retention_days: Mapped[int] = mapped_column(Integer, nullable=False, default=180, server_default="180")
    # 单次审计导出的最大记录数
    audit_export_max_rows: Mapped[int] = mapped_column(Integer, nullable=False, default=5000, server_default="5000")
    # 写入审计前是否启用敏感数据脱敏（默认开启）
    redaction_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True, server_default="1")
    # 成本告警阈值：额度消耗比例达到该百分数时告警（1-100）
    cost_alert_threshold_ratio: Mapped[int] = mapped_column(Integer, nullable=False, default=80, server_default="80")
    # 最近修改人
    updated_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 最近修改时间
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )