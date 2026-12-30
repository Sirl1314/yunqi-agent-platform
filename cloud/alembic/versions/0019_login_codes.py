"""阶段 28：邮箱验证码登录表

Revision ID: 0019
Revises: 0018
Create Date: 2026-12-26
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0019"
down_revision: str | None = "0018"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """创建邮箱登录验证码表与查询索引（与找回密码表隔离，互不占用冷却与记录）。"""
    # 登录验证码记录表
    op.create_table(
        "login_codes",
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
    # 按用户查询最新登录验证码
    op.create_index("ix_login_codes_user_id", "login_codes", ["user_id"])
    # 按邮箱查询
    op.create_index("ix_login_codes_email", "login_codes", ["email"])


def downgrade() -> None:
    """回滚：删除登录验证码表。"""
    # 删除邮箱索引
    op.drop_index("ix_login_codes_email", table_name="login_codes")
    # 删除用户索引
    op.drop_index("ix_login_codes_user_id", table_name="login_codes")
    # 删除表
    op.drop_table("login_codes")
