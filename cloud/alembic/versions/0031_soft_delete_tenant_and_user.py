"""阶段 80：租户与用户软删除时间字段。

Revision ID: 0031
Revises: 0030
Create Date: 2026-12-30
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0031"
down_revision: str | None = "0030"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """为租户表与用户表增加软删除时间列。"""
    # 租户软删除时间：为空表示未删除，非空表示已软删除（默认列表隐藏、可恢复）
    op.add_column("tenants", sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True))
    # 用户软删除时间：为空表示未删除，非空表示已软删除（平台账号删除即置位）
    op.add_column("users", sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    """回退租户表与用户表的软删除时间列。"""
    # 删除用户软删除时间列
    op.drop_column("users", "deleted_at")
    # 删除租户软删除时间列
    op.drop_column("tenants", "deleted_at")