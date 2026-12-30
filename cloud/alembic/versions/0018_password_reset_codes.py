"""阶段 28：找回密码邮箱验证码表

Revision ID: 0018
Revises: 0017
Create Date: 2026-12-26
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0018"
down_revision: str | None = "0017"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """创建找回密码验证码表与查询索引。"""
    # 找回密码验证码记录表
    op.create_table(
        "password_reset_codes",
        # 主键
        sa.Column("id", sa.String(length=36), primary_key=True),
        # 所属用户
        sa.Column("user_id", sa.String(length=36), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        # 接收验证码的邮箱（小写归一化）
        sa.Column("email", sa.String(length=320), nullable=False),
        # 验证码哈希（不存明文）
        sa.Column("code_hash", sa.String(length=128), nullable=False),
        # 过期时间
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        # 已校验失败次数
        sa.Column("attempts", sa.Integer(), nullable=False, server_default="0"),
        # 已使用时间（空表示未使用）
        sa.Column("used_at", sa.DateTime(timezone=True), nullable=True),
        # 创建时间
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    # 按用户查询最新验证码
    op.create_index("ix_password_reset_codes_user_id", "password_reset_codes", ["user_id"])
    # 按邮箱查询
    op.create_index("ix_password_reset_codes_email", "password_reset_codes", ["email"])


def downgrade() -> None:
    """回滚：删除验证码表。"""
    # 删除索引
    op.drop_index("ix_password_reset_codes_email", table_name="password_reset_codes")
    # 删除用户索引
    op.drop_index("ix_password_reset_codes_user_id", table_name="password_reset_codes")
    # 删除表
    op.drop_table("password_reset_codes")