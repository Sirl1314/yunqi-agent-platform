"""阶段 61：知识点关联知识库文档字段。

Revision ID: 0029
Revises: 0028
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0029"
down_revision: str | None = "0028"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """为培训知识点增加关联知识库文档 ID 列表字段。"""
    # JSON 数组字段：保存知识点引用的知识库文档 ID（企业库或平台公共库）
    op.add_column(
        "training_knowledge_points",
        sa.Column("source_document_ids", sa.JSON(), nullable=False, server_default="[]"),
    )


def downgrade() -> None:
    """回退知识点关联知识库文档字段。"""
    # 删除关联文档字段
    op.drop_column("training_knowledge_points", "source_document_ids")