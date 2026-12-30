"""阶段 20E 补交：users 表补 MFA 与外部目录列

Revision ID: 0013
Revises: 0012
Create Date: 2026-12-25

说明：阶段 20E 只改了模型未写迁移，测试库自动建表所以测试全绿，
本地 PG 从未升级。21B 重启云端后真实请求报列不存在，这里补交迁移。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0013"
down_revision: str | None = "0012"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """users 表加 mfa_secret_encrypted / mfa_enabled / external_id 三列。"""
    # MFA TOTP 密钥密文（Fernet 加密，未绑定为空）
    op.add_column("users", sa.Column("mfa_secret_encrypted", sa.String(length=512), nullable=True))
    # MFA 是否启用（默认关）
    op.add_column("users", sa.Column("mfa_enabled", sa.Boolean(), nullable=False, server_default=sa.false()))
    # SCIM 外部目录标识（唯一，允许多个 NULL）
    op.add_column("users", sa.Column("external_id", sa.String(length=128), nullable=True))
    # 建外部目录标识的唯一索引（与模型 index=True/unique=True 一致）
    op.create_index(op.f("ix_users_external_id"), "users", ["external_id"], unique=True)


def downgrade() -> None:
    """回滚三列与唯一索引。"""
    # 先删索引再删列
    op.drop_index(op.f("ix_users_external_id"), table_name="users")
    op.drop_column("users", "external_id")
    op.drop_column("users", "mfa_enabled")
    op.drop_column("users", "mfa_secret_encrypted")
