"""阶段 45：官方 MCP 市场条目增加 auth_type 字段（none / cloud_gateway）。

Revision ID: 0024
Revises: 0023
Create Date: 2026-12-28
"""

# 导入类型声明
from collections.abc import Sequence

# 导入 SQLAlchemy
import sqlalchemy as sa
# 导入 Alembic 入口
from alembic import op

# 迁移版本
revision: str = "0024"
# 上一版本
down_revision: str | None = "0023"
# 分支标签
branch_labels: str | Sequence[str] | None = None
# 依赖
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """为 mcp_market_items 增加鉴权模式列。"""
    # 新增列，默认 none 兼容旧条目
    op.add_column(
        "mcp_market_items",
        sa.Column("auth_type", sa.String(length=30), nullable=False, server_default="none"),
    )


def downgrade() -> None:
    """回滚鉴权模式列。"""
    # 删除列
    op.drop_column("mcp_market_items", "auth_type")