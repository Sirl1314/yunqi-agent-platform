"""阶段 42：云端集中评测/质量报表快照模型（按租户 + 账号 + 报表类型隔离，跨设备可拉取）。"""

from datetime import datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import JSON, DateTime, ForeignKey, String, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class EvalReportSnapshot(Base):
    """评测/质量报表快照：同一账号同一类型同一业务键只保留最新一份（upsert）。"""

    __tablename__ = "eval_report_snapshots"
    # 唯一约束：租户 + 账号 + 报表类型 + 业务键，保证同设备/跨设备同步幂等
    __table_args__ = (
        UniqueConstraint(
            "tenant_id",
            "user_id",
            "report_type",
            "report_key",
            name="uq_eval_report_scope_key",
        ),
    )

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 所属租户（严格隔离）
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 所属账号
    user_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 报表类型：quality_summary / judge_run / real_eval
    report_type: Mapped[str] = mapped_column(String(40), index=True, nullable=False)
    # 业务键：同类型内唯一（如窗口 + 日期，或运行 ID）
    report_key: Mapped[str] = mapped_column(String(120), nullable=False)
    # 可读标题
    title: Mapped[str] = mapped_column(String(200), nullable=False, default="")
    # 报表载荷（只存汇总与脱敏结果，不存密钥）
    payload: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 更新时间
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )