"""users.email 改为可空，支持纯手机号注册

Revision ID: 0004
Revises: 0003
Create Date: 2026-12-22
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0004"
down_revision: Union[str, None] = "0003"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # 邮箱改为可空：纯手机号注册的用户没有邮箱
    op.alter_column("users", "email", existing_type=sa.String(320), nullable=True)


def downgrade() -> None:
    # 回滚：邮箱恢复非空（需先确保没有 NULL，再由运营处理，这里直接回类型）
    op.alter_column("users", "email", existing_type=sa.String(320), nullable=False)
