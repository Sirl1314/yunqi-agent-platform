/**
 * 阶段 62 / 68：企业知识库内置工具（knowledge_search / knowledge_fetch / knowledge_catalog / knowledge_outline）。
 * 桌面端聊天 Agent 直接通过当前登录会话调用云端知识检索与目录 API，不再依赖「企业知识库」MCP 是否安装启用；
 * 租户/用户隔离与知识库读权限由云端强校验，主进程只透传当前会话令牌。
 */
import type { ToolDefinition } from '../tool-registry'

/** 知识库工具集中参数：避免在工具定义里散落魔法数字。 */
export const KNOWLEDGE_TOOL_LIMITS = {
  /** 单次检索默认返回条数 */
  defaultTopK: 6,
  /** 单次检索最大返回条数 */
  maxTopK: 12,
  /** 查询语句最大长度 */
  maxQueryChars: 1000,
  /** 单条命中正文返回给模型的最大字符数 */
  maxChunkChars: 2400,
  /** 单条上下文片段返回给模型的最大字符数 */
  maxContextChars: 3600,
  /** knowledge_fetch 返回的相邻条款最大数量 */
  maxNeighborChunks: 2,
  /** 阶段 68：knowledge_catalog 单页默认返回条数 */
  defaultCatalogLimit: 20,
  /** 阶段 68：knowledge_catalog 单页最大返回条数 */
  maxCatalogLimit: 50,
  /** 阶段 68：knowledge_outline 单页默认返回条目数 */
  defaultOutlineSections: 60,
  /** 阶段 68：knowledge_outline 单页最大返回条目数 */
  maxOutlineSections: 120,
  /** 阶段 68：knowledge_search 单次最多限定的文档数量（与云端上限一致） */
  maxScopeDocumentIds: 100,
  /** 阶段 68：目录条目摘要返回给模型的最大字符数 */
  maxSummaryChars: 300,
  /** 阶段 68：大纲条目预览返回给模型的最大字符数 */
  maxOutlinePreviewChars: 120,
  /** 云端请求超时（毫秒），与云端统一超时配置一致 */
  requestTimeoutMs: 60_000
} as const

/** 云端检索命中块的最小结构（与 cloud/app/modules/knowledge/schemas.py 对齐）。 */
export interface KnowledgeChunkView {
  // 引用标记，如 [K1]
  marker: string
  // 引用元数据
  citation: {
    // 文档 ID
    document_id: string
    // 版本 ID
    version_id: string
    // 块 ID
    chunk_id: string
    // 文档标题
    title?: string
    // 文号
    doc_no?: string
    // 条款号
    article_no?: string
    // 发布机构
    issuer?: string
    // 适用地域
    jurisdiction?: string
    // 生效日期
    effective_from?: string | null
    // 失效日期
    effective_to?: string | null
    // 来源链接
    source_url?: string
    // 引文片段
    quote?: string
    // 相关度得分
    score?: number
  }
  // 子块正文
  content: string
  // 确定性上下文头
  context_prefix?: string
  // 父条款/章节正文
  parent_content?: string
  // 章节路径
  heading_path?: string
  // 块序号
  chunk_index?: number
  // 知识空间
  space?: string
  // 作用域 tenant/platform
  source_scope?: string
  // 已拼接的上下文片段
  context_text?: string
  // 召回来源
  retrieval_source?: string
}

/** 云端检索响应最小结构。 */
export interface KnowledgeSearchResponse {
  // 命中块
  chunks?: KnowledgeChunkView[]
  // 整体上下文文本
  context?: string
  // 追踪 ID
  trace_id?: string
  // 是否降级
  degraded?: boolean
  // 降级原因
  degraded_reasons?: string[]
  // 耗时
  timings_ms?: Record<string, number>
  // 过滤条件
  filters?: Record<string, unknown>
}

/** 云端按块取上下文的响应最小结构。 */
export interface KnowledgeChunkFetchResponse {
  // 目标块
  chunk?: KnowledgeChunkView
  // 相邻块
  neighbors?: KnowledgeChunkView[]
  // 文档元数据
  document?: {
    // 文档 ID
    id?: string
    // 标题
    title?: string
    // 文号
    doc_no?: string
    // 发布机构
    issuer?: string
    // 适用地域
    jurisdiction?: string
    // 文档类型
    doc_type?: string
    // 来源链接
    source_url?: string
  }
}

/** 阶段 68：云端目录条目最小结构（与 cloud/app/modules/knowledge/schemas.py CatalogItemView 对齐）。 */
export interface KnowledgeCatalogItem {
  // 文档 ID
  id: string
  // 标题
  title: string
  // 摘要
  summary?: string
  // 文号
  doc_no?: string
  // 发布机构
  issuer?: string
  // 适用地域
  jurisdiction?: string
  // 作用域 platform/tenant
  scope?: string
  // 知识空间
  space?: string
  // 文档类型
  doc_type?: string
  // 文档状态
  status?: string
  // 生效与失效日期
  effective_from?: string | null
  effective_to?: string | null
  // 更新时间
  updated_at?: string
}

/** 阶段 68：目录分类计数项。 */
export interface KnowledgeCatalogFacetItem {
  // 原始值
  value: string
  // 中文标签
  label?: string
  // 文档数
  count: number
}

/** 云端目录响应最小结构。 */
export interface KnowledgeCatalogResponse {
  // 总数
  total?: number
  // 分页信息
  limit?: number
  offset?: number
  has_more?: boolean
  // 当前页条目
  items?: KnowledgeCatalogItem[]
  // 分类计数
  facets?: {
    spaces?: KnowledgeCatalogFacetItem[]
    doc_types?: KnowledgeCatalogFacetItem[]
    scopes?: KnowledgeCatalogFacetItem[]
  }
  // 实际过滤条件
  filters?: Record<string, unknown>
}

/** 阶段 68：文档大纲条目最小结构。 */
export interface KnowledgeOutlineSection {
  // 全局条目序号
  index: number
  // 首个子块 ID
  chunk_id: string
  // 条款号
  article_no?: string
  // 章节路径
  heading_path?: string
  // 开头预览
  preview?: string
  // 总字符数
  char_count?: number
  // 子块数
  chunk_count?: number
}

/** 云端大纲响应最小结构。 */
export interface KnowledgeOutlineResponse {
  // 文档元数据
  document?: KnowledgeCatalogItem
  // 版本信息
  version_id?: string
  version_no?: number
  // 分页信息
  total_sections?: number
  offset?: number
  limit?: number
  has_more?: boolean
  // 全文总字符数
  total_chars?: number
  // 当前页条目
  sections?: KnowledgeOutlineSection[]
}

/** 知识库工具依赖：由主进程注入云端会话调用与错误读取。 */
export interface KnowledgeToolsDeps {
  // 调用云端 /knowledge/search
  search: (payload: Record<string, unknown>) => Promise<KnowledgeSearchResponse>
  // 调用云端 /knowledge/chunks/{chunk_id}
  fetchChunk: (chunkId: string) => Promise<KnowledgeChunkFetchResponse>
  // 阶段 68：调用云端 /knowledge/catalog（GET 查询参数）
  listCatalog?: (query: Record<string, string | number | undefined>) => Promise<KnowledgeCatalogResponse>
  // 阶段 68：调用云端 /knowledge/documents/{document_id}/outline（GET 查询参数）
  getOutline?: (
    documentId: string,
    query?: Record<string, string | number | undefined>
  ) => Promise<KnowledgeOutlineResponse>
}

/** 从任意错误对象中提取可读错误信息（兼容云端 CloudApiError 的 code/status）。 */
function describeError(error: unknown): string {
  // 标准 Error 取 message
  if (error instanceof Error && error.message) return error.message
  // 非 Error 转字符串
  return String(error ?? '未知错误')
}

/** 截断长文本，保留前段并标注省略，避免单条命中撑爆上下文。 */
function clipText(value: unknown, maxChars: number): string {
  // 统一转字符串并去首尾空白
  const text = typeof value === 'string' ? value.trim() : ''
  // 未超限直接返回
  if (text.length <= maxChars) return text
  // 超限截断并标注
  return `${text.slice(0, maxChars)}…（已截断）`
}

/** 把云端命中块转成适合模型阅读的精简结构。 */
function toPassage(chunk: KnowledgeChunkView): Record<string, unknown> {
  // 引用元数据（缺省按空对象处理）
  const citation = chunk.citation ?? ({} as KnowledgeChunkView['citation'])
  // 返回保留引用与正文的精简对象
  return {
    marker: chunk.marker ?? '',
    chunk_id: citation.chunk_id ?? '',
    document_id: citation.document_id ?? '',
    version_id: citation.version_id ?? '',
    title: citation.title ?? '',
    doc_no: citation.doc_no ?? '',
    article_no: citation.article_no ?? '',
    issuer: citation.issuer ?? '',
    jurisdiction: citation.jurisdiction ?? '',
    effective_from: citation.effective_from ?? null,
    effective_to: citation.effective_to ?? null,
    source_url: citation.source_url ?? '',
    score: typeof citation.score === 'number' ? Math.round(citation.score * 1000) / 1000 : 0,
    heading_path: chunk.heading_path ?? '',
    retrieval_source: chunk.retrieval_source ?? '',
    content: clipText(chunk.content, KNOWLEDGE_TOOL_LIMITS.maxChunkChars),
    parent_content: clipText(chunk.parent_content, KNOWLEDGE_TOOL_LIMITS.maxChunkChars)
  }
}

/** 统一处理云端错误，把常见权限/登录错误转成可执行提示（action 用于区分检索/目录/大纲）。 */
function toErrorResult(error: unknown, action = '检索'): Record<string, unknown> {
  // 读取错误文本
  const message = describeError(error)
  // 根据错误文本给出针对性提示
  const hint = /403|权限|permission/i.test(message)
    ? '当前账号没有知识库访问权限或登录状态已失效，请重新登录后再试。'
    : /401|登录|token/i.test(message)
      ? '登录状态已失效，请重新登录后再访问企业知识库。'
      : /timeout|超时|abort/i.test(message)
        ? `云端知识库${action}超时，请稍后重试或缩小查询范围。`
        : '请稍后重试；若持续失败，请确认云端知识库服务可用。'
  // 返回模型可读错误
  return { ok: false, error: `企业知识库${action}失败：${message}`, hint }
}

/** 阶段 68：把目录条目转成适合模型阅读的精简结构。 */
function toCatalogItem(item: KnowledgeCatalogItem): Record<string, unknown> {
  // 返回保留粗筛所需字段的目录条目
  return {
    document_id: item.id ?? '',
    title: item.title ?? '',
    summary: clipText(item.summary ?? '', KNOWLEDGE_TOOL_LIMITS.maxSummaryChars),
    doc_no: item.doc_no ?? '',
    issuer: item.issuer ?? '',
    jurisdiction: item.jurisdiction ?? '',
    scope: item.scope ?? '',
    space: item.space ?? '',
    doc_type: item.doc_type ?? '',
    status: item.status ?? '',
    effective_from: item.effective_from ?? null,
    effective_to: item.effective_to ?? null,
    updated_at: item.updated_at ?? ''
  }
}

/** 阶段 68：归一化目录分类计数列表（保留中文标签与数量）。 */
function toFacetList(items: KnowledgeCatalogFacetItem[] | undefined): Record<string, unknown>[] {
  // 非数组按空列表处理
  if (!Array.isArray(items)) return []
  // 逐项保留 value/label/count
  return items.map((item) => ({
    value: item.value ?? '',
    label: item.label ?? item.value ?? '',
    count: typeof item.count === 'number' ? item.count : 0
  }))
}

/** 创建企业知识库内置工具集合。 */
export function createKnowledgeTools(deps: KnowledgeToolsDeps): ToolDefinition[] {
  // 知识检索工具
  const searchTool: ToolDefinition = {
    name: 'knowledge_search',
    description:
      '检索企业知识库（平台公共库 + 本租户资料库），返回带条款号、文档标题、引用标记与正文的命中片段。凡涉及法规条例、政策规范、公司制度、业务文档或用户提到知识库/RAG/资料库时，必须先调用知识库工具再回答，不要仅凭工作区文件判断查不到；不知道有哪些文档时先调用 knowledge_catalog 看目录，已定位文档时可在本工具用 document_ids 限定检索范围。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索语句或关键词，用中文写清要查的法规/制度/条款主题' },
        space: { type: 'string', description: '可选知识空间过滤（如 manual/regulation），不确定不填' },
        doc_type: { type: 'string', description: '可选文档类型过滤（如 law/regulation/policy），不确定不填' },
        jurisdiction: { type: 'string', description: '可选适用地域过滤（如 全国/深圳），不确定不填' },
        document_ids: {
          type: 'array',
          items: { type: 'string' },
          description: `可选：限定在这些文档 ID 内检索（从 knowledge_catalog 或 knowledge_outline 获取，最多 ${KNOWLEDGE_TOOL_LIMITS.maxScopeDocumentIds} 个），用于目录定位后的定向检索`
        },
        top_k: { type: 'integer', description: `返回条数 1~${KNOWLEDGE_TOOL_LIMITS.maxTopK}，默认 ${KNOWLEDGE_TOOL_LIMITS.defaultTopK}` }
      },
      required: ['query'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    timeoutMs: KNOWLEDGE_TOOL_LIMITS.requestTimeoutMs,
    // 核心只读工具常驻工具列表，避免被动态工具目录隐藏
    alwaysLoad: true,
    execute: async (args: unknown) => {
      // 读取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 查询语句
      const query = clipText(data.query, KNOWLEDGE_TOOL_LIMITS.maxQueryChars)
      // 空查询直接返回可读错误
      if (!query) return { ok: false, error: '缺少 query 参数，请提供要检索的知识库关键词或问题' }
      // 组装云端请求体
      const payload: Record<string, unknown> = { query }
      // 可选过滤字段按非空字符串传入
      for (const key of ['space', 'doc_type', 'jurisdiction'] as const) {
        // 读取字段
        const value = typeof data[key] === 'string' ? (data[key] as string).trim() : ''
        // 非空才传
        if (value) payload[key] = value
      }
      // 归一化 top_k
      const topK = Number(data.top_k)
      // 合法才传，否则交给云端默认
      if (Number.isFinite(topK)) {
        // 夹在合法区间
        payload.top_k = Math.min(KNOWLEDGE_TOOL_LIMITS.maxTopK, Math.max(1, Math.round(topK)))
      }
      // 阶段 68：归一化 document_ids 作用域（去空、去重、限制数量）
      if (Array.isArray(data.document_ids)) {
        // 已见集合
        const seen = new Set<string>()
        // 归一化后的文档 ID
        const ids: string[] = []
        // 逐项清洗
        for (const raw of data.document_ids) {
          // 只接受字符串并去空白
          const id = typeof raw === 'string' ? raw.trim() : ''
          // 跳过空值与重复
          if (!id || seen.has(id)) continue
          // 记录已见
          seen.add(id)
          // 保留顺序
          ids.push(id)
          // 到上限即停止
          if (ids.length >= KNOWLEDGE_TOOL_LIMITS.maxScopeDocumentIds) break
        }
        // 非空才透传给云端
        if (ids.length > 0) payload.document_ids = ids
      }
      try {
        // 调用云端知识检索 API
        const resp = await deps.search(payload)
        // 命中块列表
        const chunks = Array.isArray(resp.chunks) ? resp.chunks : []
        // 无命中时明确提示（区别于调用失败）
        if (chunks.length === 0) {
          return {
            ok: true,
            total: 0,
            query,
            degraded: Boolean(resp.degraded),
            degraded_reasons: resp.degraded_reasons ?? [],
            message: '企业知识库中没有检索到相关片段。可以换同义词或更具体的条款关键词再查一次；仍无结果时再说明知识库未覆盖该主题。'
          }
        }
        // 返回带引用的命中片段
        return {
          ok: true,
          total: chunks.length,
          query,
          trace_id: resp.trace_id ?? '',
          degraded: Boolean(resp.degraded),
          degraded_reasons: resp.degraded_reasons ?? [],
          filters: resp.filters ?? {},
          context: clipText(resp.context, KNOWLEDGE_TOOL_LIMITS.maxContextChars),
          passages: chunks.map(toPassage),
          note: '引用知识库结论时必须保留 [K] 标记、文档标题与条款号，并优先使用 passage 正文，不要编造条款。'
        }
      } catch (error) {
        // 统一转可读错误
        return toErrorResult(error)
      }
    }
  }
  // 按块取原文/父条款工具
  const fetchTool: ToolDefinition = {
    name: 'knowledge_fetch',
    description:
      '按 knowledge_search 返回的 chunk_id 获取知识库条款原文、父条款/章节正文、相邻条款与文档元数据；需要核对完整条文或上下文时调用。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        chunk_id: { type: 'string', description: 'knowledge_search 返回的 chunk_id' }
      },
      required: ['chunk_id'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    timeoutMs: KNOWLEDGE_TOOL_LIMITS.requestTimeoutMs,
    // 紧随检索使用，常驻避免被动态目录隐藏
    alwaysLoad: true,
    execute: async (args: unknown) => {
      // 读取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 块 ID
      const chunkId = typeof data.chunk_id === 'string' ? data.chunk_id.trim() : ''
      // 空 ID 直接报错
      if (!chunkId) return { ok: false, error: '缺少 chunk_id 参数，请先调用 knowledge_search 获取' }
      try {
        // 调云端按块取上下文
        const resp = await deps.fetchChunk(chunkId)
        // 目标块不存在时报错
        if (!resp.chunk) return { ok: false, error: `未找到知识库块「${chunkId}」，可能已被删除或无权访问` }
        // 相邻块转精简结构
        const neighbors = (resp.neighbors ?? [])
          .slice(0, KNOWLEDGE_TOOL_LIMITS.maxNeighborChunks)
          .map((item) => toPassage(item))
        // 返回目标块、相邻块与文档元数据
        return {
          ok: true,
          chunk: toPassage(resp.chunk),
          neighbors,
          document: resp.document ?? {}
        }
      } catch (error) {
        // 统一转可读错误
        return toErrorResult(error)
      }
    }
  }
  // 阶段 68：知识库目录工具（分页列出可见、已发布、可检索文档及分类计数）
  const catalogTool: ToolDefinition = {
    name: 'knowledge_catalog',
    description:
      '列出企业知识库（平台公共库 + 本租户资料库）中已发布、可检索的文档目录：返回总数、每篇文档的 document_id、标题、摘要、文号、发布机构、适用地域、知识空间、文档类型、生效日期，以及按空间/类型/来源的分类计数。用户问“知识库有哪些文档”“有没有某份制度/法规/资料”、需要按目录找文档或缩小检索范围时，必须先调用本工具查看目录，不要靠反复换关键词猜；拿到 document_id 后再调用 knowledge_outline 看章节，或在 knowledge_search 中用 document_ids 限定检索。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '可选：按标题/摘要/文号/发布机构模糊过滤的关键词' },
        space: {
          type: 'string',
          description: '可选知识空间过滤（policy 政策法规 / standard 行业标准 / manual 内部规范 / training 培训资料 / case 案例库），不确定不填'
        },
        doc_type: { type: 'string', description: '可选文档类型过滤（如 law/regulation/policy/standard/manual/case），不确定不填' },
        jurisdiction: { type: 'string', description: '可选适用地域过滤（如 全国/深圳市），不确定不填' },
        scope: {
          type: 'string',
          enum: ['platform', 'tenant'],
          description: '可选来源过滤：platform=平台公共库，tenant=本租户资料库，不确定不填'
        },
        sort: {
          type: 'string',
          enum: ['updated_desc', 'title_asc'],
          description: '可选排序：updated_desc=按更新时间倒序（默认），title_asc=按标题升序'
        },
        limit: {
          type: 'integer',
          description: `每页条数 1~${KNOWLEDGE_TOOL_LIMITS.maxCatalogLimit}，默认 ${KNOWLEDGE_TOOL_LIMITS.defaultCatalogLimit}`
        },
        offset: { type: 'integer', description: '分页偏移，默认 0；响应 has_more=true 时用 offset+limit 继续翻页' }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    timeoutMs: KNOWLEDGE_TOOL_LIMITS.requestTimeoutMs,
    // 目录是“有哪些文档”的权威入口，常驻避免被动态工具目录隐藏
    alwaysLoad: true,
    execute: async (args: unknown) => {
      // 读取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 未注入目录依赖时给出明确错误
      if (typeof deps.listCatalog !== 'function') {
        return { ok: false, error: '知识库目录接口未接入，无法列出文档目录' }
      }
      // 组装云端 GET 查询参数
      const query: Record<string, string | number | undefined> = {}
      // 关键词去空白并截断
      if (typeof data.keyword === 'string' && data.keyword.trim()) {
        query.keyword = clipText(data.keyword, KNOWLEDGE_TOOL_LIMITS.maxQueryChars)
      }
      // 透传非空过滤字段
      for (const key of ['space', 'doc_type', 'jurisdiction', 'scope', 'sort'] as const) {
        // 读取字符串并去空白
        const value = typeof data[key] === 'string' ? (data[key] as string).trim() : ''
        // 非空才传
        if (value) query[key] = value
      }
      // 归一化分页大小
      const requestedLimit = Number(data.limit)
      // 合法则夹在配置区间，否则用默认值
      query.limit = Number.isFinite(requestedLimit)
        ? Math.min(KNOWLEDGE_TOOL_LIMITS.maxCatalogLimit, Math.max(1, Math.round(requestedLimit)))
        : KNOWLEDGE_TOOL_LIMITS.defaultCatalogLimit
      // 归一化偏移
      const requestedOffset = Number(data.offset)
      // 非负整数
      const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.round(requestedOffset)) : 0
      // 偏移为 0 时可不传
      if (offset > 0) query.offset = offset
      try {
        // 调云端目录接口
        const resp = await deps.listCatalog(query)
        // 当前页条目转精简结构
        const items = Array.isArray(resp.items) ? resp.items.map((item) => toCatalogItem(item)) : []
        // 总数
        const total = typeof resp.total === 'number' ? resp.total : offset + items.length
        // 分类计数
        const facets = {
          spaces: toFacetList(resp.facets?.spaces),
          doc_types: toFacetList(resp.facets?.doc_types),
          scopes: toFacetList(resp.facets?.scopes)
        }
        // 无文档时给出可执行提示（区别于调用失败）
        if (total === 0) {
          return {
            ok: true,
            total: 0,
            limit: query.limit,
            offset,
            has_more: false,
            items: [],
            facets,
            message: '当前过滤条件下知识库没有已发布文档。可去掉 keyword/space/doc_type/jurisdiction/scope 等过滤条件再查一次目录；仍为空再说明知识库未收录相关文档。'
          }
        }
        // 返回目录结果与下一步指引
        return {
          ok: true,
          total,
          limit: typeof resp.limit === 'number' ? resp.limit : query.limit,
          offset: typeof resp.offset === 'number' ? resp.offset : offset,
          has_more: Boolean(resp.has_more),
          items,
          facets,
          note: '目录项只是轻量元数据；需要章节定位时调用 knowledge_outline(document_id)，需要条款原文时调用 knowledge_search(query, document_ids=[document_id])，引用结论保留 [K] 标记与条款号。'
        }
      } catch (error) {
        // 统一转可读错误
        return toErrorResult(error, '目录查询')
      }
    }
  }
  // 阶段 68：文档大纲工具（按 document_id 查看章节目录，支持翻页）
  const outlineTool: ToolDefinition = {
    name: 'knowledge_outline',
    description:
      '按 knowledge_catalog 返回的 document_id 获取已发布知识库文档的章节目录（大纲）：返回文档元数据、版本、条目总数、总字符数与章节/条款清单（每条含 chunk_id、条款号、章节路径、开头预览、字数、子块数）。用于在不读全文的前提下定位章节，再调用 knowledge_search(document_ids=[document_id], query=章节主题) 或 knowledge_fetch(chunk_id=...) 精读；超长文档用 offset 翻页。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        document_id: { type: 'string', description: 'knowledge_catalog 返回的 document_id' },
        offset: { type: 'integer', description: '可选：大纲条目偏移，默认 0；has_more=true 时用 offset+limit 继续翻页' },
        limit: {
          type: 'integer',
          description: `可选：返回条目数 1~${KNOWLEDGE_TOOL_LIMITS.maxOutlineSections}，默认 ${KNOWLEDGE_TOOL_LIMITS.defaultOutlineSections}`
        }
      },
      required: ['document_id'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    timeoutMs: KNOWLEDGE_TOOL_LIMITS.requestTimeoutMs,
    // 与目录/检索配套使用，常驻避免被动态目录隐藏
    alwaysLoad: true,
    execute: async (args: unknown) => {
      // 读取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 文档 ID
      const documentId = typeof data.document_id === 'string' ? data.document_id.trim() : ''
      // 空 ID 直接报错
      if (!documentId) {
        return { ok: false, error: '缺少 document_id 参数，请先调用 knowledge_catalog 获取文档 ID' }
      }
      // 未注入大纲依赖时给出明确错误
      if (typeof deps.getOutline !== 'function') {
        return { ok: false, error: '知识库大纲接口未接入，无法读取文档章节目录' }
      }
      // 组装查询参数
      const query: Record<string, string | number | undefined> = {}
      // 归一化分页大小
      const requestedLimit = Number(data.limit)
      // 合法则夹在配置区间，否则用默认值
      query.limit = Number.isFinite(requestedLimit)
        ? Math.min(KNOWLEDGE_TOOL_LIMITS.maxOutlineSections, Math.max(1, Math.round(requestedLimit)))
        : KNOWLEDGE_TOOL_LIMITS.defaultOutlineSections
      // 归一化偏移
      const requestedOffset = Number(data.offset)
      // 非负整数
      const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.round(requestedOffset)) : 0
      // 偏移为 0 时可不传
      if (offset > 0) query.offset = offset
      try {
        // 调云端大纲接口（document_id 做路径编码防注入）
        const resp = await deps.getOutline(documentId, query)
        // 大纲条目转精简结构（保留 chunk_id 供 knowledge_fetch 精读）
        const sections = (Array.isArray(resp.sections) ? resp.sections : []).map((section) => ({
          index: typeof section.index === 'number' ? section.index : 0,
          chunk_id: section.chunk_id ?? '',
          article_no: section.article_no ?? '',
          heading_path: section.heading_path ?? '',
          preview: clipText(section.preview ?? '', KNOWLEDGE_TOOL_LIMITS.maxOutlinePreviewChars),
          char_count: typeof section.char_count === 'number' ? section.char_count : 0,
          chunk_count: typeof section.chunk_count === 'number' ? section.chunk_count : 1
        }))
        // 总条目数
        const totalSections = typeof resp.total_sections === 'number' ? resp.total_sections : sections.length
        // 文档元数据（复用目录条目精简结构）
        const document = resp.document ? toCatalogItem(resp.document) : { document_id: documentId }
        // 无大纲条目时给出提示（如文档为空或尚未切分）
        if (totalSections === 0) {
          return {
            ok: true,
            document,
            version_id: resp.version_id ?? '',
            version_no: typeof resp.version_no === 'number' ? resp.version_no : 0,
            total_sections: 0,
            offset,
            limit: query.limit,
            has_more: false,
            total_chars: typeof resp.total_chars === 'number' ? resp.total_chars : 0,
            sections: [],
            message: '该文档当前发布版本没有可用的章节条目。可直接用 knowledge_search(query, document_ids=[document_id]) 检索，或检查文档是否已正确入库。'
          }
        }
        // 返回大纲与下一步指引
        return {
          ok: true,
          document,
          version_id: resp.version_id ?? '',
          version_no: typeof resp.version_no === 'number' ? resp.version_no : 0,
          total_sections: totalSections,
          offset: typeof resp.offset === 'number' ? resp.offset : offset,
          limit: typeof resp.limit === 'number' ? resp.limit : query.limit,
          has_more: Boolean(resp.has_more),
          total_chars: typeof resp.total_chars === 'number' ? resp.total_chars : 0,
          sections,
          note: '用 knowledge_search(query, document_ids=[document_id]) 在本文档内定向检索条款原文；精读某一条款用 knowledge_fetch(chunk_id)；引用结论保留 [K] 标记与条款号。'
        }
      } catch (error) {
        // 统一转可读错误
        return toErrorResult(error, '大纲查询')
      }
    }
  }
  // 返回四个工具（前两个顺序保持阶段 62 契约不变）
  return [searchTool, fetchTool, catalogTool, outlineTool]
}