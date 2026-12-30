"""阶段 45：新增旧 SaaS 身份同步 outbox 表 saas_sync_events。

Revision ID: 0023
Revises: 0022
Create Date: 2026-12-28
"""

# 导入类型声明
from collections.abc import Sequence

# 导入 SQLAlchemy 迁移工具
import sqlalchemy as sa
# 导入 Alembic 迁移入口
from alembic import op

# 当前迁移版本
revision: str = "0023"
# 上一迁移版本
down_revision: str | None = "0022"
# 分支标签
branch_labels: str | Sequence[str] | None = None
# 依赖迁移
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """创建旧 SaaS 身份同步事件表与索引。"""
    # 建表
    op.create_table(
        # 表名
        "saas_sync_events",
        # 事件主键
        sa.Column("id", sa.String(length=36), nullable=False),
        # 平台租户隔离键
        sa.Column("tenant_id", sa.String(length=36), nullable=False),
        # 平台用户 ID
        sa.Column("user_id", sa.String(length=36), nullable=True),
        # 事件类型
        sa.Column("event_type", sa.String(length=40), nullable=False, server_default="identity.upsert"),
        # 事件负载 JSON
        sa.Column("payload_json", sa.JSON(), nullable=False, server_default=sa.text("'{}'")),
        # 投递状态
        sa.Column("status", sa.String(length=20), nullable=False, server_default="pending"),
        # 尝试次数
        sa.Column("attempts", sa.Integer(), nullable=False, server_default="0"),
        # 最近错误
        sa.Column("last_error", sa.String(length=500), nullable=False, server_default=""),
        # 创建时间
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        # 更新时间
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        # 租户外键
        sa.ForeignKeyConstraint(["tenant_id"], ["tenants.id"], ondelete="CASCADE"),
        # 主键约束
        sa.PrimaryKeyConstraint("id"),
    )
    # 租户索引
    op.create_index("ix_saas_sync_events_tenant_id", "saas_sync_events", ["tenant_id"])
    # 用户索引
    op.create_index("ix_saas_sync_events_user_id", "saas_sync_events", ["user_id"])
    # 状态索引（重试查询使用）
    op.create_index("ix_saas_sync_events_status", "saas_sync_events", ["status"])


def downgrade() -> None:
    """回滚：删除同步事件表及索引。"""
    # 删除索引
    op.drop_index("ix_saas_sync_events_status", table_name="saas_sync_events")
    # 删除索引
    op.drop_index("ix_saas_sync_events_user_id", table_name="saas_sync_events")
    # 删除索引
    op.drop_index("ix_saas_sync_events_tenant_id", table_name="saas_sync_events")
    # 删表
    op.drop_table("saas_sync_events")