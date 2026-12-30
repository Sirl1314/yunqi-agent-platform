"""阶段 25 补丁：补齐官方市场条目审核状态列

Revision ID: 0016
Revises: 0015
Create Date: 2026-12-26

说明：
- 阶段 20F 在 ORM 模型里给 mcp_market_items / skill_market_items 增加了审核列，
  但历史迁移漏掉了对应 DDL，导致真实 PostgreSQL 升级到 0015 后查询市场列表报缺列；
- 本迁移幂等补齐 status / review_note / reviewed_by / reviewed_at 及 status 索引，
  缺列时新增，已存在时跳过，兼容新建库与老旧真实库。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0016"
down_revision: str | None = "0015"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _existing_columns(table: str) -> set[str]:
    """读取当前库中指定表已有的列名集合，用于幂等判断。"""
    # 用 inspector 读取真实列信息
    inspector = sa.inspect(op.get_bind())
    # 返回列名集合
    return {column["name"] for column in inspector.get_columns(table)}


def _add_review_columns(table: str) -> None:
    """给市场条目表补齐审核列（缺哪列补哪列，不重复创建）。"""
    # 当前表已有列
    existing = _existing_columns(table)
    # 审核状态列：默认待审核，兼容历史数据
    if "status" not in existing:
        # 新增状态列并回填默认值
        op.add_column(table, sa.Column("status", sa.String(length=20), nullable=False, server_default="pending"))
    # 审核备注列：默认空字符串
    if "review_note" not in existing:
        # 新增备注列
        op.add_column(table, sa.Column("review_note", sa.Text(), nullable=False, server_default=""))
    # 审核人列：允许为空
    if "reviewed_by" not in existing:
        # 新增审核人列
        op.add_column(table, sa.Column("reviewed_by", sa.String(length=36), nullable=True))
    # 审核时间列：允许为空
    if "reviewed_at" not in existing:
        # 新增审核时间列
        op.add_column(table, sa.Column("reviewed_at", sa.DateTime(timezone=True), nullable=True))
    # 状态索引：查询已上架条目时使用
    inspector = sa.inspect(op.get_bind())
    # 已有索引名集合
    index_names = {index["name"] for index in inspector.get_indexes(table)}
    # 索引名与 ORM 默认命名保持一致
    index_name = f"ix_{table}_status"
    # 不存在时创建
    if index_name not in index_names:
        # 建索引加速按状态过滤
        op.create_index(index_name, table, ["status"])


def upgrade() -> None:
    """补齐两个官方市场表的审核列。"""
    # 官方 MCP 条目表
    _add_review_columns("mcp_market_items")
    # 官方 Skill 条目表
    _add_review_columns("skill_market_items")


def downgrade() -> None:
    """回滚时删除审核列与索引（仅在工作区确实存在时删除）。"""
    # 逐表回滚
    for table in ("skill_market_items", "mcp_market_items"):
        # 读取已有列
        existing = _existing_columns(table)
        # 读取已有索引
        inspector = sa.inspect(op.get_bind())
        # 已有索引名
        index_names = {index["name"] for index in inspector.get_indexes(table)}
        # 删除状态索引
        if f"ix_{table}_status" in index_names:
            # 删索引
            op.drop_index(f"ix_{table}_status", table_name=table)
        # 反向删除四个审核列
        for column in ("reviewed_at", "reviewed_by", "review_note", "status"):
            # 列存在才删
            if column in existing:
                # 删列
                op.drop_column(table, column)