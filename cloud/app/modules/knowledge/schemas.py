"""阶段 43 / Stage A：企业知识库接口入出参模型。"""

from __future__ import annotations

from datetime import date, datetime
from typing import Any

from pydantic import BaseModel, Field


class DocumentCreateRequest(BaseModel):
    """创建知识文档元数据（草稿）。"""

    # 作用域 platform / tenant（默认租户私有；platform 需平台知识管理权限）
    scope: str = Field(default="tenant", max_length=16)
    # 知识空间
    space: str = Field(default="manual", max_length=32)
    # 文档类型
    doc_type: str = Field(default="", max_length=40)
    # 标题
    title: str = Field(min_length=1, max_length=300)
    # 阶段 68：文档摘要（目录粗筛用，可留空由入库自动抽取）
    summary: str = Field(default="", max_length=1000)
    # 文号
    doc_no: str = Field(default="", max_length=200)
    # 发布机构
    issuer: str = Field(default="", max_length=200)
    # 适用地域
    jurisdiction: str = Field(default="全国", max_length=100)
    # 生效日期
    effective_from: date | None = None
    # 失效日期
    effective_to: date | None = None
    # 种子/外部幂等键
    source_key: str = Field(default="", max_length=160)


class DocumentUpdateRequest(BaseModel):
    """更新知识文档元数据（只传需要改的字段）。"""

    # 以下字段任意可选
    space: str | None = Field(default=None, max_length=32)
    doc_type: str | None = Field(default=None, max_length=40)
    title: str | None = Field(default=None, min_length=1, max_length=300)
    # 阶段 68：文档摘要（可选更新）
    summary: str | None = Field(default=None, max_length=1000)
    doc_no: str | None = Field(default=None, max_length=200)
    issuer: str | None = Field(default=None, max_length=200)
    jurisdiction: str | None = Field(default=None, max_length=100)
    effective_from: date | None = None
    effective_to: date | None = None


class VersionCreateRequest(BaseModel):
    """新增文档版本：可直接提交 Markdown/文本正文，或 base64 编码的电子文档内容。"""

    # Markdown/纯文本正文（与 content_base64 二选一）
    content_md: str | None = Field(default=None)
    # base64 编码的上传文件内容（与 content_md 二选一）
    content_base64: str | None = Field(default=None)
    # 原始文件名（用于判断解析器）
    filename: str = Field(default="document.md", max_length=300)
    # 来源 URL
    source_url: str = Field(default="", max_length=1000)
    # 来源名称
    source_name: str = Field(default="", max_length=200)
    # 人工核对日期
    verified_at: date | None = None
    # 解析后 Markdown 落盘路径（可选）
    parsed_markdown_path: str = Field(default="", max_length=500)


class VersionView(BaseModel):
    """文档版本视图。"""

    # 版本 ID
    id: str
    # 文档 ID
    document_id: str
    # 版本号
    version_no: int
    # 来源 URL / 名称
    source_url: str = ""
    source_name: str = ""
    # 校验和
    checksum: str = ""
    # 原始文件名
    original_filename: str = ""
    # 人工核对日期
    verified_at: date | None = None
    # 发布状态
    publish_status: str
    # 创建人
    created_by: str | None = None
    # 创建/发布时间
    created_at: datetime
    published_at: datetime | None = None


class DocumentView(BaseModel):
    """知识文档视图。"""

    # 文档 ID
    id: str
    # 所属租户（平台公共文档为空）
    tenant_id: str | None = None
    # 作用域
    scope: str
    # 空间
    space: str
    # 文档类型
    doc_type: str = ""
    # 标题
    title: str
    # 阶段 68：文档摘要（目录粗筛用）
    summary: str = ""
    # 文号 / 机构 / 地域
    doc_no: str = ""
    issuer: str = ""
    jurisdiction: str = "全国"
    # 生效与失效日期
    effective_from: date | None = None
    effective_to: date | None = None
    # 状态
    status: str
    # 当前发布版本
    current_version_id: str | None = None
    # 负责人
    owner_user_id: str | None = None
    # 幂等键
    source_key: str = ""
    # 版本列表（详情接口返回）
    versions: list[VersionView] = Field(default_factory=list)
    # 创建/更新时间
    created_at: datetime
    updated_at: datetime


class IngestJobView(BaseModel):
    """入库任务视图。"""

    # 任务 ID
    id: str
    # 目标版本
    version_id: str
    # 状态
    status: str
    # 统计信息
    stats: dict[str, Any] = Field(default_factory=dict)
    # 错误信息
    error: str = ""
    # 时间列
    created_at: datetime
    started_at: datetime | None = None
    finished_at: datetime | None = None


class VersionIngestView(BaseModel):
    """新增版本并同步入库后的返回。"""

    # 版本视图
    version: VersionView
    # 入库任务视图
    job: IngestJobView


class DocumentContentResponse(BaseModel):
    """阶段 57：文档版本正文预览（资料库详情页使用）。"""

    # 文档 ID
    document_id: str
    # 版本 ID
    version_id: str
    # 版本号
    version_no: int
    # 解析后的 Markdown 正文
    content_md: str
    # 发布状态
    publish_status: str
    # 原始文件名
    original_filename: str = ""
    # 来源 URL
    source_url: str = ""


class UrlImportRequest(BaseModel):
    """阶段 57：从公开网页链接导入知识文档。"""

    # 网页地址
    url: str = Field(min_length=8, max_length=1000)
    # 文档标题
    title: str = Field(min_length=1, max_length=300)
    # 作用域：platform / tenant
    scope: str = Field(default="tenant", max_length=16)
    # 知识空间
    space: str = Field(default="manual", max_length=32)
    # 文档类型
    doc_type: str = Field(default="", max_length=40)
    # 文号
    doc_no: str = Field(default="", max_length=200)
    # 发布机构
    issuer: str = Field(default="", max_length=200)
    # 适用地域
    jurisdiction: str = Field(default="全国", max_length=100)
    # 生效日期
    effective_from: date | None = None
    # 来源名称
    source_name: str = Field(default="", max_length=200)
    # 导入后是否自动发布
    publish: bool = True


class SearchRequest(BaseModel):
    """知识检索请求（测试台与 MCP 共用）。"""

    # 查询语句
    query: str = Field(min_length=1)
    # 可选过滤条件
    space: str | None = Field(default=None, max_length=32)
    doc_type: str | None = Field(default=None, max_length=40)
    jurisdiction: str | None = Field(default=None, max_length=100)
    # 生效日期过滤（默认按当天）
    effective_at: date | None = None
    # 阶段 68：按文档 ID 限定检索作用域（空/缺省表示全库；最多 knowledge_scope_max_documents 个）
    document_ids: list[str] | None = Field(default=None)
    # 返回条数
    top_k: int | None = Field(default=None, ge=1)


class Citation(BaseModel):
    """引用结构（docs/16 §6.3）。"""

    # 文档、版本、块 ID
    document_id: str
    version_id: str
    chunk_id: str
    # 文献元数据
    title: str = ""
    doc_no: str = ""
    article_no: str = ""
    issuer: str = ""
    jurisdiction: str = ""
    effective_from: date | None = None
    effective_to: date | None = None
    source_url: str = ""
    # 引文片段
    quote: str = ""
    # 融合/重排得分
    score: float = 0.0


class RetrievedChunkView(BaseModel):
    """检索命中的块视图（含引用、父块回填与带标记上下文）。"""

    # 引用标记 [K1]
    marker: str
    # 引用结构
    citation: Citation
    # 子块正文
    content: str
    # 确定性上下文头
    context_prefix: str = ""
    # 父条款/章节正文（按需回填，可能为空）
    parent_content: str = ""
    # 章节路径与块序号
    heading_path: str = ""
    chunk_index: int = 0
    # 空间与作用域
    space: str = ""
    source_scope: str = "tenant"
    # 拼接好的可注入上下文片段（含 [K1] 标记与不可信内容边界提示）
    context_text: str = ""
    # 召回来源（dense/bm25/rrf/rerank）
    retrieval_source: str = ""


class SearchResponse(BaseModel):
    """知识检索响应。"""

    # 命中块列表
    chunks: list[RetrievedChunkView] = Field(default_factory=list)
    # 可拼接进模型上下文的整体文本
    context: str = ""
    # 追踪 ID
    trace_id: str = ""
    # 是否发生降级（无向量/无重排/重排超时等）
    degraded: bool = False
    # 降级原因列表
    degraded_reasons: list[str] = Field(default_factory=list)
    # 各阶段耗时（毫秒）
    timings_ms: dict[str, float] = Field(default_factory=dict)
    # 实际过滤条件快照
    filters: dict[str, Any] = Field(default_factory=dict)


class ChunkFetchResponse(BaseModel):
    """按块 ID 取父条款/相邻条款/来源元数据。"""

    # 目标块
    chunk: RetrievedChunkView
    # 相邻块（同一版本 chunk_index 前后各一）
    neighbors: list[RetrievedChunkView] = Field(default_factory=list)
    # 文档元数据
    document: DocumentView


class CatalogItemView(BaseModel):
    """阶段 68：知识库目录条目（轻量元数据，不含版本列表与正文，供目录浏览与 Agent 粗筛）。"""

    # 文档 ID（后续传给 outline 或 search.document_ids）
    id: str
    # 标题
    title: str
    # 摘要
    summary: str = ""
    # 文号 / 发布机构 / 适用地域
    doc_no: str = ""
    issuer: str = ""
    jurisdiction: str = ""
    # 作用域 / 知识空间 / 文档类型
    scope: str
    space: str
    doc_type: str = ""
    # 状态
    status: str
    # 生效与失效日期
    effective_from: date | None = None
    effective_to: date | None = None
    # 更新时间
    updated_at: datetime


class CatalogFacetItem(BaseModel):
    """阶段 68：目录分类计数项（带中文标签）。"""

    # 原始值
    value: str
    # 中文标签
    label: str = ""
    # 文档数
    count: int


class CatalogFacets(BaseModel):
    """阶段 68：目录分类计数（空间 / 文档类型 / 作用域）。"""

    # 知识空间分布
    spaces: list[CatalogFacetItem] = Field(default_factory=list)
    # 文档类型分布
    doc_types: list[CatalogFacetItem] = Field(default_factory=list)
    # 作用域分布
    scopes: list[CatalogFacetItem] = Field(default_factory=list)


class CatalogResponse(BaseModel):
    """阶段 68：知识库目录分页响应。"""

    # 当前过滤条件下文档总数
    total: int
    # 本次返回条数上限
    limit: int
    # 本次偏移
    offset: int
    # 是否还有下一页
    has_more: bool
    # 当前页文档
    items: list[CatalogItemView] = Field(default_factory=list)
    # 分类计数
    facets: CatalogFacets = Field(default_factory=CatalogFacets)
    # 实际过滤条件快照（便于引用与排查）
    filters: dict[str, Any] = Field(default_factory=dict)


class OutlineSectionView(BaseModel):
    """阶段 68：文档大纲条目（按条款/章节聚合，对应一组连续子块）。"""

    # 条目序号（从 0 开始，按文档内顺序）
    index: int
    # 首个子块 ID（可直接给 knowledge_fetch 精读）
    chunk_id: str
    # 条款号（如 第十条 / 一、）
    article_no: str = ""
    # 章节路径
    heading_path: str = ""
    # 该条款/章节开头预览
    preview: str = ""
    # 该条目总字符数
    char_count: int = 0
    # 该条目包含的子块数（>1 表示长条款被切为多块）
    chunk_count: int = 1


class DocumentOutlineResponse(BaseModel):
    """阶段 68：知识库文档大纲响应。"""

    # 文档轻量元数据
    document: CatalogItemView
    # 当前发布版本 ID 与版本号
    version_id: str
    version_no: int
    # 大纲条目总数
    total_sections: int
    # 本次偏移与上限
    offset: int
    limit: int
    # 是否还有后续条目
    has_more: bool
    # 全文总字符数（按子块正文累计）
    total_chars: int
    # 本次返回的大纲条目
    sections: list[OutlineSectionView] = Field(default_factory=list)


class CitationValidateRequest(BaseModel):
    """引用校验请求：确定性校验 chunk 是否存在、版本/条款/引文是否一致。"""

    # 块 ID
    chunk_id: str = Field(min_length=1, max_length=36)
    # 期望版本 ID（可选）
    version_id: str | None = None
    # 期望条款号（可选）
    article_no: str | None = None
    # 期望引文片段（可选）
    quote: str | None = None


class CitationValidateResponse(BaseModel):
    """引用校验结果。"""

    # 是否通过
    valid: bool
    # 失败原因（通过为空）
    reason: str = ""
    # 对应引用结构（通过时返回）
    citation: Citation | None = None