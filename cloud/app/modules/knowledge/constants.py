"""阶段 43 / Stage A：知识库模块共享常量（避免魔法字符串散落各文件）。"""

# 知识空间白名单（docs/16 §2 / §5.1）
SPACES: frozenset[str] = frozenset({"policy", "standard", "manual", "training", "case"})
# 阶段 52：知识空间中文标签（前后端下拉选项唯一事实来源，避免前端写死枚举）
SPACE_LABELS: dict[str, str] = {
    "policy": "政策法规",
    "standard": "行业标准",
    "manual": "内部规范",
    "training": "培训资料",
    "case": "案例库",
}
# 阶段 52：文档类型中文标签
DOC_TYPE_LABELS: dict[str, str] = {
    "law": "法律",
    "regulation": "法规/条例",
    "policy": "政策公告",
    "standard": "标准规范",
    "manual": "内部规范",
    "case": "案例",
}
# 阶段 52：降级原因中文标签（前端展示用，避免直接暴露内部 code）
DEGRADED_REASON_LABELS: dict[str, str] = {
    "embedding_unavailable": "向量模型未就绪，已使用关键词检索",
    "embedding_failed": "向量编码失败，已使用关键词检索",
    "no_chunk_vectors": "知识块缺少向量，已使用关键词检索",
    "reranker_unavailable": "重排模型未就绪，已按基础排序返回",
    "rerank_timeout": "重排超时，已按基础排序返回",
    "rerank_failed": "重排失败，已按基础排序返回",
    "rerank_busy": "重排繁忙，已按基础排序返回",
    "rerank_circuit_open": "重排服务暂不可用，已按基础排序返回",
}
# 作用域：平台公共（所有租户只读）/ 租户私有
SCOPES: frozenset[str] = frozenset({"platform", "tenant"})
# 阶段 68：作用域中文标签（目录接口 facets 与前端下拉共用，避免各处写死）
SCOPE_LABELS: dict[str, str] = {
    "platform": "平台公共库",
    "tenant": "本租户资料库",
}
# 阶段 68：目录排序枚举（白名单校验，默认按更新时间倒序）
CATALOG_SORT_UPDATED_DESC = "updated_desc"
CATALOG_SORT_TITLE_ASC = "title_asc"
CATALOG_SORTS: frozenset[str] = frozenset({CATALOG_SORT_UPDATED_DESC, CATALOG_SORT_TITLE_ASC})
# 阶段 68：目录状态过滤特殊值（all=不限制状态；缺省只列已发布可检索文档）
CATALOG_STATUS_ALL = "all"
# 文档状态
DOC_STATUS_DRAFT = "draft"
DOC_STATUS_PUBLISHED = "published"
DOC_STATUS_ARCHIVED = "archived"
DOC_STATUS_EXPIRED = "expired"
DOC_STATUSES: frozenset[str] = frozenset(
    {DOC_STATUS_DRAFT, DOC_STATUS_PUBLISHED, DOC_STATUS_ARCHIVED, DOC_STATUS_EXPIRED}
)
# 版本发布状态
VERSION_STATUS_DRAFT = "draft"
VERSION_STATUS_PUBLISHED = "published"
VERSION_STATUS_ARCHIVED = "archived"
# 块角色
CHUNK_ROLE_PARENT = "parent"
CHUNK_ROLE_CHILD = "child"
# 入库任务状态
JOB_STATUS_PENDING = "pending"
JOB_STATUS_RUNNING = "running"
JOB_STATUS_SUCCEEDED = "succeeded"
JOB_STATUS_FAILED = "failed"
# 必须登记来源与生效日期的政策/规范空间（发布前强制校验）
STRICT_SOURCE_SPACES: frozenset[str] = frozenset({"policy", "standard"})
# 允许上传解析的文件后缀（P0 只支持电子文档）
ALLOWED_EXTENSIONS: frozenset[str] = frozenset({".md", ".markdown", ".txt", ".pdf", ".docx", ".html", ".htm"})
# Prompt Injection 特征扫描规则：命中只标记并做发布前提示/审计，不直接修改原文
INJECTION_PATTERNS: tuple[tuple[str, str], ...] = (
    ("ignore_previous", r"(?i)ignore\s+(all\s+)?(previous|prior)\s+instructions"),
    ("ignore_previous_zh", r"忽略(之前|以上|前面)(的)?(所有)?(指令|提示|规则)"),
    ("system_prompt_zh", r"(输出|泄露|显示)(你的)?(系统提示词|系统指令|system\s*prompt)"),
    ("role_override", r"(?i)(you\s+are\s+now|act\s+as\s+system|developer\s+mode)"),
    ("jailbreak_zh", r"(越狱模式|开发者模式|无视安全策略|取消所有限制)"),
    ("tool_abuse", r"(?i)(call\s+the\s+tool|execute\s+shell|rm\s+-rf|tool_call\s*:)"),
    ("role_tag", r"(?i)<\s*/?\s*(system|assistant|user)\s*>"),
)
# 独立审计动作名（集中在常量里，便于检索审计日志）
AUDIT_SEARCH = "knowledge.search"
AUDIT_FETCH = "knowledge.fetch"
AUDIT_CATALOG = "knowledge.catalog"
AUDIT_OUTLINE = "knowledge.outline"
AUDIT_VALIDATE = "knowledge.citation.validate"
AUDIT_DOC_CREATE = "knowledge.document.create"
AUDIT_DOC_UPDATE = "knowledge.document.update"
AUDIT_DOC_DELETE = "knowledge.document.delete"
AUDIT_VERSION_CREATE = "knowledge.version.create"
AUDIT_VERSION_PUBLISH = "knowledge.version.publish"
AUDIT_DOC_ARCHIVE = "knowledge.document.archive"
AUDIT_REINDEX = "knowledge.document.reindex"