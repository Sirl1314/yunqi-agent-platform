"""阶段 21G：企业级组织权限体系平台层列

Revision ID: 0014
Revises: 0013
Create Date: 2026-12-25

说明：
- tenants 加 is_platform（平台方自用租户标记）、contact_name / contact_phone（商务联系人）。
- users 加 must_change_password（管理员建号默认置位，21G-2 实现首登改密）。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0014"
down_revision: str | None = "0013"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """tenants 加平台标记与商务联系列，users 加首登改密标记。"""
    # 平台方自用租户标记（默认非平台租户）
    op.add_column("tenants", sa.Column("is_platform", sa.Boolean(), nullable=False, server_default=sa.false()))
    # 商务联系人姓名（可空，客户自助注册没有）
    op.add_column("tenants", sa.Column("contact_name", sa.String(length=100), nullable=True))
    # 商务联系人电话（可空）
    op.add_column("tenants", sa.Column("contact_phone", sa.String(length=20), nullable=True))
    # 管理员建号默认置位，首次登录强制改密
    op.add_column("users", sa.Column("must_change_password", sa.Boolean(), nullable=False, server_default=sa.false()))


def downgrade() -> None:
    """回滚阶段 21G 新增列。"""
    # 先删 users 列再删 tenants 列
    op.drop_column("users", "must_change_password")
    op.drop_column("tenants", "contact_phone")
    op.drop_column("tenants", "contact_name")
    op.drop_column("tenants", "is_platform")
