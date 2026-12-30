"""skill_market SQLAlchemy 模型：管理员上传的官方 Skill 压缩包。"""

from datetime import datetime
from uuid import uuid4

from sqlalchemy import DateTime, Float, ForeignKey, Integer, LargeBinary, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class SkillMarketItem(Base):
    """租户级官方 Skill 条目：ZIP 包二进制直接存库，安装时按权限下载。"""

    __tablename__ = "skill_market_items"

    # 条目主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # 发布者所属租户，所有查询都带 tenant_id 隔离
    tenant_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # Skill 名称（与 SKILL.md 保持一致）
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    # 描述
    description: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 版本号
    version: Mapped[str] = mapped_column(String(40), default="1.0.0", nullable=False)
    # 发布者显示名
    publisher: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    # 原始 ZIP 文件名
    file_name: Mapped[str] = mapped_column(String(255), default="skill.zip", nullable=False)
    # ZIP 包大小（字节）
    package_size: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # ZIP 包二进制内容
    package_data: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
    # 上传管理员用户 ID
    created_by: Mapped[str] = mapped_column(String(36), nullable=False)
    # 上传时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 阶段 20F：审核状态（pending 待审核 / approved 已上架 / rejected 已驳回）
    status: Mapped[str] = mapped_column(String(20), default="pending", index=True, nullable=False)
    # 阶段 20F：审核备注（驳回原因或通过说明，未审核为空）
    review_note: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 阶段 20F：审核人用户 ID（未审核为空）
    reviewed_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 阶段 20F：审核时间
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 阶段 25：订阅方式（free 免费 / time 按时间 / per_task 按次任务）
    subscription_type: Mapped[str] = mapped_column(String(20), default="free", nullable=False)
    # 阶段 25：按时间订阅有效天数（仅 time 有值）
    duration_days: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # 阶段 25：按次订阅每人总次数（仅 per_task 有值）
    total_calls: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # 阶段 25：参考价（人民币，首期仅展示不走在线支付）
    reference_price: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)