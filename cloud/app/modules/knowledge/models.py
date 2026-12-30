"""阶段 43 / Stage A：企业知识库 ORM 模型。

四张表：
- kb_documents：文档主表（平台公共 scope=platform 或租户私有 scope=tenant）；
- kb_document_versions：文档版本（来源 URL、校验和、Markdown 正文、发布状态）；
- kb_chunks：检索单元（父块/子块、上下文头、向量、jieba 词法串）；
- kb_ingest_jobs：入库任务（状态、统计、错误）。
"""

from __future__ import annotations

from datetime import date, datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import JSON, Date, DateTime, ForeignKey, Index, Integer, String, Text, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base
from app.modules.knowledge.vector_type import VectorType


def _uuid() -> str:
    # 统一 36 位 UUID 主键
    return str(uuid4())


class KbDocument(Base):
    """知识文档主表：平台公共文档 tenant_id 为空且 scope=platform，租户文档严格按 tenant_id 隔离。"""

    __tablename__ = "kb_documents"
    # 阶段 68：目录查询按作用域/租户 + 状态 + 更新时间排序的复合索引（海量目录分页避免全表排序）
    __table_args__ = (
        Index("ix_kb_documents_catalog_platform", "scope", "status", "updated_at"),
        Index("ix_kb_documents_catalog_tenant", "tenant_id", "status", "updated_at"),
    )

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户；平台公共文档为空
    tenant_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("tenants.id", ondelete="CASCADE"), index=True, nullable=True
    )
    # 作用域：platform 平台公共（所有租户只读）/ tenant 租户私有
    scope: Mapped[str] = mapped_column(String(16), default="tenant", index=True, nullable=False)
    # 空间：policy 法规标准 / standard 规范 / manual 内部业务 / training 培训 / case 案例
    space: Mapped[str] = mapped_column(String(32), default="manual", index=True, nullable=False)
    # 文档类型（如 law / regulation / sop / template / course / faq）
    doc_type: Mapped[str] = mapped_column(String(40), default="", index=True, nullable=False)
    # 标题
    title: Mapped[str] = mapped_column(String(300), nullable=False)
    # 阶段 68：文档摘要（目录粗筛用；创建/更新可手填，入库时为空自动从正文首段抽取）
    summary: Mapped[str] = mapped_column(String(1000), default="", nullable=False)
    # 文号（政策/规范必填）
    doc_no: Mapped[str] = mapped_column(String(200), default="", nullable=False)
    # 发布机构
    issuer: Mapped[str] = mapped_column(String(200), default="", nullable=False)
    # 适用地域（全国 / 深圳市 等）
    jurisdiction: Mapped[str] = mapped_column(String(100), default="全国", index=True, nullable=False)
    # 生效日期
    effective_from: Mapped[date | None] = mapped_column(Date, nullable=True)
    # 失效日期（空表示长期有效）
    effective_to: Mapped[date | None] = mapped_column(Date, nullable=True)
    # 状态：draft 草稿 / published 已发布 / archived 已归档 / expired 已过期
    status: Mapped[str] = mapped_column(String(20), default="draft", index=True, nullable=False)
    # 当前发布版本 ID（仅 published 时有值）
    current_version_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 负责人账号 ID
    owner_user_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 种子/外部幂等键（如 policy:DEED-2024-16），用于重复导入不重复建文档
    source_key: Mapped[str] = mapped_column(String(160), default="", index=True, nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 更新时间
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class KbDocumentVersion(Base):
    """文档版本：保存来源元数据与解析后的 Markdown 正文，换版本可重索引、可 diff。"""

    __tablename__ = "kb_document_versions"
    # 同一文档版本号唯一
    __table_args__ = (
        UniqueConstraint("document_id", "version_no", name="uq_kb_document_version_no"),
    )

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属文档
    document_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("kb_documents.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 冗余租户 ID（平台文档为空），便于直接按租户过滤
    tenant_id: Mapped[str | None] = mapped_column(String(36), index=True, nullable=True)
    # 版本号（从 1 递增）
    version_no: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    # 原文来源 URL（政策/规范强制）
    source_url: Mapped[str] = mapped_column(String(1000), default="", nullable=False)
    # 来源名称（如 国家税务总局法规库）
    source_name: Mapped[str] = mapped_column(String(200), default="", nullable=False)
    # 原文校验和（SHA-256）
    checksum: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    # 原始文件名
    original_filename: Mapped[str] = mapped_column(String(300), default="", nullable=False)
    # 解析后 Markdown 落盘路径（可选，默认空）
    parsed_markdown_path: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    # 解析后的 Markdown 正文（供重索引与 diff）
    content_md: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 人工核对日期
    verified_at: Mapped[date | None] = mapped_column(Date, nullable=True)
    # 发布状态：draft / published / archived
    publish_status: Mapped[str] = mapped_column(String(20), default="draft", index=True, nullable=False)
    # 创建人账号 ID
    created_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 发布时间
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class KbChunk(Base):
    """检索单元：父块保存条款/章节全文，子块保存 300–500 字可检索片段。"""

    __tablename__ = "kb_chunks"

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 冗余租户 ID（平台文档为空）
    tenant_id: Mapped[str | None] = mapped_column(String(36), index=True, nullable=True)
    # 所属文档
    document_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("kb_documents.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 所属版本
    version_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("kb_document_versions.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 父块 ID（父块自身为空）
    parent_chunk_id: Mapped[str | None] = mapped_column(String(36), index=True, nullable=True)
    # 块角色：parent 父块 / child 子块
    chunk_role: Mapped[str] = mapped_column(String(10), default="child", nullable=False)
    # 同一版本内块序号
    chunk_index: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 章节路径（如 第二章 > 估价原则）
    heading_path: Mapped[str] = mapped_column(String(500), default="", nullable=False)
    # 条款号（如 5.2.1 或 第十二条）
    article_no: Mapped[str] = mapped_column(String(80), default="", index=True, nullable=False)
    # 块正文（子块不含上下文头）
    content: Mapped[str] = mapped_column(Text, nullable=False)
    # 确定性上下文头（《文档名》（文号）·章节·条款·生效日期·地域）
    context_prefix: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 估算 token 数（中文按字近似）
    token_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # 扩展元数据（space/jurisdiction/effective 等快照）
    metadata_json: Mapped[dict[str, Any]] = mapped_column("metadata", JSON, default=dict, nullable=False)
    # 向量（512 维，无 Embedding 时为空）
    embedding: Mapped[list[float] | None] = mapped_column(VectorType(512), nullable=True)
    # 生成向量的模型名
    embedding_model: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    # jieba 分词后的词法串（空格分隔，供 BM25 与 GIN 词法索引）
    search_tokens: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class KbIngestJob(Base):
    """入库任务：记录解析/切分/向量化状态、统计与失败原因。"""

    __tablename__ = "kb_ingest_jobs"

    # 主键
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 所属租户（平台文档为空）
    tenant_id: Mapped[str | None] = mapped_column(String(36), index=True, nullable=True)
    # 目标版本
    version_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("kb_document_versions.id", ondelete="CASCADE"), index=True, nullable=False
    )
    # 状态：pending / running / succeeded / failed
    status: Mapped[str] = mapped_column(String(20), default="pending", index=True, nullable=False)
    # 统计信息（块数、父子块数、词法串、向量化是否降级、耗时等）
    stats: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, nullable=False)
    # 失败原因（成功为空）
    error: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # 创建时间
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # 开始时间
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 结束时间
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)