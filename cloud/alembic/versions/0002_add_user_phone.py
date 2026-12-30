"""给 users 表增加 phone 字段，支持手机号登录

Revision ID: 0002
Revises: 0001
Create Date: 2026-12-22
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0002"
down_revision: Union[str, None] = "0001"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # 新增手机号列，可空，作为登录标识之一
    op.add_column("users", sa.Column("phone", sa.String(20), nullable=True))
    # 手机号唯一约束：允许多个 NULL，不冲突
    op.create_unique_constraint("uq_users_phone", "users", ["phone"])
    # 给手机号建索引，登录按手机号查快
    op.create_index("ix_users_phone", "users", ["phone"])


def downgrade() -> None:
    # 回滚：先删索引，再删唯一约束，最后删列
    op.drop_index("ix_users_phone", table_name="users")
    op.drop_constraint("uq_users_phone", "users", type_="unique")
    op.drop_column("users", "phone")
