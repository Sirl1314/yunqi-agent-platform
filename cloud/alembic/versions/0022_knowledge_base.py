"""阶段 43 / Stage A：新增企业知识库四张表（kb_documents / kb_document_versions / kb_chunks / kb_ingest_jobs）

Revision ID: 0022
Revises: 0021
Create Date: 2026-12-28

说明：
- 启用 PostgreSQL pgvector 扩展，kb_chunks.embedding 使用 vector(512)；
- HNSW 余弦索引与 GIN 词法索引只在本迁移中创建（SQLite 测试库走 Base.metadata.create_all 不建这些 PG 专属索引）；
- 所有租户级表带 tenant_id，平台公共文档 tenant_id 为空且 scope='platform'。
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from pgvector.sqlalchemy import Vector

revision: str = "0022"
down_revision: str | None = "0021"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """创建 pgvector 扩展与知识库四张表、索引。"""
    # 启用 pgvector 扩展（幂等）
    op.execute("CREATE EXTENSION IF NOT EXISTS vector")

    # 文档主表
    op.create_table(
        "kb_documents",
        # 主键
        sa.Column("id", sa.String(length=36), nullable=False),
        # 所属租户（平台公共文档为空）
        sa.Column("tenant_id", sa.String(length=36), nullable=True),
        # 作用域 platform / tenant
        sa.Column("scope", sa.String(length=16), nullable=False, server_default="tenant"),
        # 知识空间 policy / standard / manual / training / case
        sa.Column("space", sa.String(length=32), nullable=False, server_default="manual"),
        # 文档类型
        sa.Column("doc_type", sa.String(length=40), nullable=False, server_default=""),
        # 标题
        sa.Column("title", sa.String(length=300), nullable=False),
        # 文号
        sa.Column("doc_no", sa.String(length=200), nullable=False, server_default=""),
        # 发布机构
        sa.Column("issuer", sa.String(length=200), nullable=False, server_default=""),
        # 适用地域
        sa.Column("jurisdiction", sa.String(length=100), nullable=False, server_default="全国"),
        # 生效日期
        sa.Column("effective_from", sa.Date(), nullable=True),
        # 失效日期
        sa.Column("effective_to", sa.Date(), nullable=True),
        # 状态
        sa.Column("status", sa.String(length=20), nullable=False, server_default="draft"),
        # 当前发布版本 ID
        sa.Column("current_version_id", sa.String(length=36), nullable=True),
        # 负责人账号 ID
        sa.Column("owner_user_id", sa.String(length=36), nullable=True),
        # 种子/外部幂等键
        sa.Column("source_key", sa.String(length=160), nullable=False, server_default=""),
        # 创建/更新时间
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        # 外键与主键约束
        sa.ForeignKeyConstraint(["tenant_id"], ["tenants.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    # 文档常用过滤列索引
    op.create_index("ix_kb_documents_tenant_id", "kb_documents", ["tenant_id"])
    op.create_index("ix_kb_documents_scope", "kb_documents", ["scope"])
    op.create_index("ix_kb_documents_space", "kb_documents", ["space"])
    op.create_index("ix_kb_documents_doc_type", "kb_documents", ["doc_type"])
    op.create_index("ix_kb_documents_jurisdiction", "kb_documents", ["jurisdiction"])
    op.create_index("ix_kb_documents_status", "kb_documents", ["status"])
    op.create_index("ix_kb_documents_source_key", "kb_documents", ["source_key"])

    # 文档版本表
    op.create_table(
        "kb_document_versions",
        # 主键
        sa.Column("id", sa.String(length=36), nullable=False),
        # 所属文档
        sa.Column("document_id", sa.String(length=36), nullable=False),
        # 冗余租户 ID
        sa.Column("tenant_id", sa.String(length=36), nullable=True),
        # 版本号
        sa.Column("version_no", sa.Integer(), nullable=False, server_default="1"),
        # 来源 URL / 名称
        sa.Column("source_url", sa.String(length=1000), nullable=False, server_default=""),
        sa.Column("source_name", sa.String(length=200), nullable=False, server_default=""),
        # 原文校验和
        sa.Column("checksum", sa.String(length=64), nullable=False, server_default=""),
        # 原始文件名
        sa.Column("original_filename", sa.String(length=300), nullable=False, server_default=""),
        # 解析后 Markdown 落盘路径与正文
        sa.Column("parsed_markdown_path", sa.String(length=500), nullable=False, server_default=""),
        sa.Column("content_md", sa.Text(), nullable=False, server_default=""),
        # 人工核对日期
        sa.Column("verified_at", sa.Date(), nullable=True),
        # 发布状态
        sa.Column("publish_status", sa.String(length=20), nullable=False, server_default="draft"),
        # 创建人
        sa.Column("created_by", sa.String(length=36), nullable=True),
        # 创建/发布时间
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("published_at", sa.DateTime(timezone=True), nullable=True),
        # 外键与唯一约束
        sa.ForeignKeyConstraint(["document_id"], ["kb_documents.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("document_id", "version_no", name="uq_kb_document_version_no"),
    )
    # 版本表索引
    op.create_index("ix_kb_document_versions_document_id", "kb_document_versions", ["document_id"])
    op.create_index("ix_kb_document_versions_tenant_id", "kb_document_versions", ["tenant_id"])
    op.create_index("ix_kb_document_versions_publish_status", "kb_document_versions", ["publish_status"])

    # 检索块表
    op.create_table(
        "kb_chunks",
        # 主键
        sa.Column("id", sa.String(length=36), nullable=False),
        # 冗余租户 ID
        sa.Column("tenant_id", sa.String(length=36), nullable=True),
        # 所属文档与版本
        sa.Column("document_id", sa.String(length=36), nullable=False),
        sa.Column("version_id", sa.String(length=36), nullable=False),
        # 父块 ID 与块角色
        sa.Column("parent_chunk_id", sa.String(length=36), nullable=True),
        sa.Column("chunk_role", sa.String(length=10), nullable=False, server_default="child"),
        # 块序号
        sa.Column("chunk_index", sa.Integer(), nullable=False, server_default="0"),
        # 章节路径与条款号
        sa.Column("heading_path", sa.String(length=500), nullable=False, server_default=""),
        sa.Column("article_no", sa.String(length=80), nullable=False, server_default=""),
        # 正文与上下文头
        sa.Column("content", sa.Text(), nullable=False),
        sa.Column("context_prefix", sa.Text(), nullable=False, server_default=""),
        # token 估算
        sa.Column("token_count", sa.Integer(), nullable=False, server_default="0"),
        # 扩展元数据 JSONB
        sa.Column("metadata", sa.JSON(), nullable=False, server_default=sa.text("'{}'::jsonb")),
        # 512 维向量（pgvector）
        sa.Column("embedding", Vector(512), nullable=True),
        # 向量模型名
        sa.Column("embedding_model", sa.String(length=120), nullable=False, server_default=""),
        # jieba 词法串
        sa.Column("search_tokens", sa.Text(), nullable=False, server_default=""),
        # 创建时间
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        # 外键与主键
        sa.ForeignKeyConstraint(["document_id"], ["kb_documents.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["version_id"], ["kb_document_versions.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    # 块表常用过滤列索引
    op.create_index("ix_kb_chunks_tenant_id", "kb_chunks", ["tenant_id"])
    op.create_index("ix_kb_chunks_document_id", "kb_chunks", ["document_id"])
    op.create_index("ix_kb_chunks_version_id", "kb_chunks", ["version_id"])
    op.create_index("ix_kb_chunks_parent_chunk_id", "kb_chunks", ["parent_chunk_id"])
    op.create_index("ix_kb_chunks_article_no", "kb_chunks", ["article_no"])
    # HNSW 余弦索引：只索引有向量的块
    op.create_index(
        "ix_kb_chunks_embedding_hnsw",
        "kb_chunks",
        ["embedding"],
        postgresql_using="hnsw",
        postgresql_ops={"embedding": "vector_cosine_ops"},
        postgresql_where=sa.text("embedding IS NOT NULL"),
    )
    # GIN 词法索引：jieba 词法串的简单分词倒排
    op.execute(
        "CREATE INDEX ix_kb_chunks_search_tokens_gin ON kb_chunks "
        "USING gin (to_tsvector('simple', search_tokens))"
    )

    # 入库任务表
    op.create_table(
        "kb_ingest_jobs",
        # 主键
        sa.Column("id", sa.String(length=36), nullable=False),
        # 所属租户
        sa.Column("tenant_id", sa.String(length=36), nullable=True),
        # 目标版本
        sa.Column("version_id", sa.String(length=36), nullable=False),
        # 任务状态
        sa.Column("status", sa.String(length=20), nullable=False, server_default="pending"),
        # 统计 JSON 与错误信息
        sa.Column("stats", sa.JSON(), nullable=False, server_default=sa.text("'{}'::jsonb")),
        sa.Column("error", sa.Text(), nullable=False, server_default=""),
        # 时间列
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        # 外键与主键
        sa.ForeignKeyConstraint(["version_id"], ["kb_document_versions.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    # 任务表索引
    op.create_index("ix_kb_ingest_jobs_tenant_id", "kb_ingest_jobs", ["tenant_id"])
    op.create_index("ix_kb_ingest_jobs_version_id", "kb_ingest_jobs", ["version_id"])
    op.create_index("ix_kb_ingest_jobs_status", "kb_ingest_jobs", ["status"])


def downgrade() -> None:
    """回滚：按依赖倒序删除索引与表（保留已安装的 vector 扩展）。"""
    # 删除任务表索引与表
    op.drop_index("ix_kb_ingest_jobs_status", table_name="kb_ingest_jobs")
    op.drop_index("ix_kb_ingest_jobs_version_id", table_name="kb_ingest_jobs")
    op.drop_index("ix_kb_ingest_jobs_tenant_id", table_name="kb_ingest_jobs")
    op.drop_table("kb_ingest_jobs")
    # 删除块表 GIN/HNSW 与普通索引、表
    op.execute("DROP INDEX IF EXISTS ix_kb_chunks_search_tokens_gin")
    op.drop_index("ix_kb_chunks_embedding_hnsw", table_name="kb_chunks")
    op.drop_index("ix_kb_chunks_article_no", table_name="kb_chunks")
    op.drop_index("ix_kb_chunks_parent_chunk_id", table_name="kb_chunks")
    op.drop_index("ix_kb_chunks_version_id", table_name="kb_chunks")
    op.drop_index("ix_kb_chunks_document_id", table_name="kb_chunks")
    op.drop_index("ix_kb_chunks_tenant_id", table_name="kb_chunks")
    op.drop_table("kb_chunks")
    # 删除版本表索引与表
    op.drop_index("ix_kb_document_versions_publish_status", table_name="kb_document_versions")
    op.drop_index("ix_kb_document_versions_tenant_id", table_name="kb_document_versions")
    op.drop_index("ix_kb_document_versions_document_id", table_name="kb_document_versions")
    op.drop_table("kb_document_versions")
    # 删除文档表索引与表
    op.drop_index("ix_kb_documents_source_key", table_name="kb_documents")
    op.drop_index("ix_kb_documents_status", table_name="kb_documents")
    op.drop_index("ix_kb_documents_jurisdiction", table_name="kb_documents")
    op.drop_index("ix_kb_documents_doc_type", table_name="kb_documents")
    op.drop_index("ix_kb_documents_space", table_name="kb_documents")
    op.drop_index("ix_kb_documents_scope", table_name="kb_documents")
    op.drop_index("ix_kb_documents_tenant_id", table_name="kb_documents")
    op.drop_table("kb_documents")