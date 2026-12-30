"""阶段 68：知识库文档摘要与目录分页索引。

Revision ID: 0030
Revises: 0029
Create Date: 2026-12-29
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0030"
down_revision: str | None = "0029"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """为知识文档增加摘要字段与目录查询复合索引。"""
    # 文档摘要列：默认空串，兼容已有数据；后续入库或手工更新填充
    op.add_column(
        "kb_documents",
        sa.Column("summary", sa.String(length=1000), nullable=False, server_default=""),
    )
    # 平台公共库目录分页排序索引
    op.create_index(
        "ix_kb_documents_catalog_platform",
        "kb_documents",
        ["scope", "status", "updated_at"],
        unique=False,
    )
    # 租户资料库目录分页排序索引
    op.create_index(
        "ix_kb_documents_catalog_tenant",
        "kb_documents",
        ["tenant_id", "status", "updated_at"],
        unique=False,
    )


def downgrade() -> None:
    """回退知识文档摘要字段与目录索引。"""
    # 删除租户目录索引
    op.drop_index("ix_kb_documents_catalog_tenant", table_name="kb_documents")
    # 删除平台目录索引
    op.drop_index("ix_kb_documents_catalog_platform", table_name="kb_documents")
    # 删除摘要列
    op.drop_column("kb_documents", "summary")