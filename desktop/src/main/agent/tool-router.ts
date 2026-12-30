/**
 * 阶段 21V：确定性工具路由与延迟加载纯函数。
 * 不额外调用模型：首轮按用户问题、工具元数据和近期调用轨迹选择少量 schema；
 * 模型也可通过 tool_search 主动检索被延迟的工具。
 */
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits' // 路由阈值统一配置
import type { PromptModelTier } from './prompt-registry' // 复用模型档位类型，避免字符串散落
import {
  TOOL_SEARCH_TOOL_NAME, // 工具检索元工具名
  type ToolCatalogEntry, // 目录条目类型
  catalogCosineSimilarity, // 词法向量相似度
  normalizeCatalogText, // 文本规范化
  tokenizeCatalogText // 中文二元组分词
} from './tool-catalog'

/** 路由启用判定输入。 */
export interface ToolRoutingPolicyInput {
  /** 当前模型档位。 */
  tier: PromptModelTier
  /** 当前已通过授权和白名单过滤的工具数量。 */
  toolCount: number
  /** 全量工具 schema 的估算 token。 */
  toolSchemaTokens: number
  /** 当前模型实际可用上下文窗口；未知时传 0。 */
  contextWindowTokens?: number
  /** 显式开关，通常来自共享配置或测试覆盖。 */
  enabled?: boolean
}

/** 单次工具路由输入。 */
export interface RouteToolsInput {
  /** 已构建索引的工具目录。 */
  entries: ToolCatalogEntry[]
  /** 最新用户问题；系统代搜等合成步骤可传空串。 */
  query: string
  /** 是否启用动态路由；false 时直接返回全量工具。 */
  enabled: boolean
  /** 本轮必须保留的工具名，例如系统代调搜索工具。 */
  forcedToolNames?: string[]
  /** 已通过 tool_search 显式加载并在本运行内粘滞的工具名。 */
  pinnedToolNames?: string[]
  /** 最近已经调用过的工具名，用于多步任务轨迹粘滞。 */
  recentToolNames?: string[]
  /** 路由阶段标识，仅用于 Trace/日志解释，不参与匹配。 */
  reason?: string
}

/** 工具路由结果。 */
export interface ToolRouteResult {
  /** 本步注入完整 schema 的工具。 */
  activeTools: ToolCatalogEntry[]
  /** 被延迟的工具。 */
  deferredTools: ToolCatalogEntry[]
  /** 实际激活工具名集合，便于执行层校验。 */
  activeNames: Set<string>
  /** 命中的工具组。 */
  matchedGroups: string[]
  /** 每个工具的相关性分数，供 Trace 和离线校准。 */
  scores: Record<string, number>
  /** 路由原因，例如 compact-query、schema-ratio、disabled。 */
  reason: string
}

/** 工具检索结果条目。 */
export interface ToolSearchMatch {
  /** 命中的目录工具。 */
  entry: ToolCatalogEntry
  /** 检索分数。 */
  score: number
}

/** 判断当前模型和工具规模是否应启用动态路由。 */
export function shouldEnableToolRouting(input: ToolRoutingPolicyInput): { enabled: boolean; reason: string } {
  // 总开关关闭时所有模型恢复全量 schema
  if (input.enabled === false || !AGENT_RUNTIME_LIMITS.toolRoutingEnabled) {
    return { enabled: false, reason: 'disabled-by-config' }
  }
  // 工具数量很少时全量 schema 更简单，避免额外检索往返
  if (input.toolCount < AGENT_RUNTIME_LIMITS.toolRoutingMinToolCount) {
    return { enabled: false, reason: 'below-min-tool-count' }
  }
  // compact 本地小模型在工具数达标后默认启用
  if (input.tier === 'compact' && AGENT_RUNTIME_LIMITS.toolRoutingCompactEnabled) {
    return { enabled: true, reason: 'compact-model' }
  }
  // 绝对 token 阈值兜底：大窗口模型按比例可能永久达不到阈值，但每轮带上万 schema token 仍会持续放大成本与首字时延
  const absoluteMinSchemaTokens = AGENT_RUNTIME_LIMITS.toolRoutingFullMinSchemaTokens
  // 达到绝对 schema token 阈值即启用动态路由，不等原生窗口占比
  if (absoluteMinSchemaTokens > 0 && input.toolSchemaTokens >= absoluteMinSchemaTokens) {
    return { enabled: true, reason: `schema-absolute-${input.toolSchemaTokens}` }
  }
  // 云端/full 模型在绝对阈值未命中时，再按 schema 占上下文比例兜底，保护 prompt cache 命中率
  const windowTokens = Math.max(0, Math.floor(input.contextWindowTokens ?? 0))
  // 上下文窗口未知且 schema 量不大时不按比例启用，避免误判大模型
  if (windowTokens <= 0) return { enabled: false, reason: 'unknown-context-window' }
  // 计算 schema 占比
  const ratio = input.toolSchemaTokens / windowTokens
  // 超过集中阈值才启用
  if (ratio >= AGENT_RUNTIME_LIMITS.toolRoutingFullSchemaRatioThreshold) {
    return { enabled: true, reason: `schema-ratio-${ratio.toFixed(3)}` }
  }
  // 其余情况保持全量
  return { enabled: false, reason: 'schema-ratio-below-threshold' }
}

/** 计算查询与单个工具的相关性分数。 */
export function scoreToolAgainstQuery(entry: ToolCatalogEntry, query: string): number {
  // 规范化查询
  const normalizedQuery = normalizeCatalogText(query)
  // 空查询不产生意图分
  if (!normalizedQuery) return 0
  // 查询词袋向量
  const queryVector = buildQueryVector(normalizedQuery)
  // 词法余弦相似度放大到与短语命中相近的量纲
  let score = catalogCosineSimilarity(queryVector, entry.indexVector) * 8
  // 收集需要直接包含匹配的短语：别名、组关键词、组名、原始工具名和暴露工具名
  const phrases = [
    ...entry.catalog.aliases, // 中文别名
    ...entry.catalog.keywords, // 组关键词
    entry.catalog.groupLabel, // 中文组名
    entry.originalName ?? '', // MCP 原始名
    entry.name // 暴露名
  ]
  // 遍历短语做高权重精确包含匹配
  for (const rawPhrase of phrases) {
    // 规范化短语
    const phrase = normalizeCatalogText(rawPhrase)
    // 少于两个字符的短语误命中风险高，跳过
    if (phrase.length < 2) continue
    // 查询包含该短语时加分；长短语更具体，分数略高但设置上限
    if (normalizedQuery.includes(phrase)) score += 2 + Math.min(phrase.length, 12) * 0.2
  }
  // 返回总分
  return Number(score.toFixed(4))
}

/** 构建查询向量；单独函数便于以后替换为混合检索而不改调用方。 */
function buildQueryVector(query: string): Map<string, number> {
  // 创建词频表
  const vector = new Map<string, number>()
  // 查询已经由调用方规范化，这里直接切词
  for (const token of tokenizeCatalogText(query)) vector.set(token, (vector.get(token) ?? 0) + 1)
  // 返回向量
  return vector
}

/** 按查询检索最相关的若干工具；tool_search 自身不参与结果。 */
export function searchToolCatalog(
  entries: ToolCatalogEntry[],
  query: string,
  topK: number = AGENT_RUNTIME_LIMITS.toolSearchTopK
): ToolSearchMatch[] {
  // 空查询无法排序
  if (!normalizeCatalogText(query)) return []
  // 计算除检索器外所有工具的分数
  const matches = entries
    .filter((entry) => entry.name !== TOOL_SEARCH_TOOL_NAME)
    .map((entry) => ({ entry, score: scoreToolAgainstQuery(entry, query) }))
  // 显式检索时即使分数较低也返回候选，按分数降序和原始顺序稳定排序
  return matches
    .sort((left, right) => {
      // 分数不同则高分在前
      if (right.score !== left.score) return right.score - left.score
      // 分数相同保持工具目录原始顺序
      return entries.indexOf(left.entry) - entries.indexOf(right.entry)
    })
    .slice(0, Math.max(1, Math.floor(topK)))
}

/** 把 tool_search 命中结果渲染成精简文本，供模型选择下一步工具。 */
export function formatToolSearchResults(matches: ToolSearchMatch[]): string {
  // 没有命中时给出可操作提示
  if (matches.length === 0) {
    return '未找到匹配工具。请更换更短的关键词、MCP 服务名或工具英文名后重新调用 tool_search。'
  }
  // 逐行输出工具名、分组和短描述
  const lines = matches.map((match, index) => {
    // 描述压缩为单行最多 160 字符，避免检索结果本身过大
    const description = normalizeCatalogText(match.entry.description).slice(0, 160)
    // 优先展示原始工具名，同时给出可调用的完整名称
    return `${index + 1}. ${match.entry.name}（${match.entry.catalog.groupLabel}，相关度 ${match.score.toFixed(1)}）：${description}`
  })
  // 追加下一步约束
  return ['已检索到以下工具。系统已加载它们的完整参数定义，下一步可直接调用；不要重复检索同一关键词。', ...lines].join('\n')
}

/** 从 AI SDK 风格历史消息中提取最近调用过的工具名，用于压缩或续跑后重建轨迹粘滞。 */
export function extractRecentToolNames(messages: unknown[], limit: number = 12): string[] {
  // 按时间顺序收集工具名
  const ordered: string[] = []
  // 遍历消息
  for (const message of messages ?? []) {
    // 非对象消息跳过
    if (!message || typeof message !== 'object') continue
    // 转成记录类型读取字段
    const record = message as Record<string, unknown>
    // 旧式字段：message.toolCalls 数组
    if (Array.isArray(record.toolCalls)) {
      // 遍历工具调用
      for (const call of record.toolCalls) {
        // 读取工具名
        const name = readToolCallName(call)
        // 非空则收集
        if (name) ordered.push(name)
      }
    }
    // AI SDK 内容块字段：message.content 数组中的 tool-call 块
    if (Array.isArray(record.content)) {
      // 遍历内容块
      for (const part of record.content) {
        // 读取块类型
        const type = String((part as Record<string, unknown>)?.type ?? '')
        // 只处理工具调用块
        if (type === 'tool-call' || type === 'toolCall') {
          // 读取工具名
          const name = readToolCallName(part)
          // 非空则收集
          if (name) ordered.push(name)
        }
      }
    }
  }
  // 去重并保留最近 N 个，最新工具排在后面但 Set 会保留首次顺序；这里反转后取最近再反转回来
  return [...new Set(ordered.slice(-Math.max(1, limit)))]
}

/** 从未知工具调用对象中兼容读取 toolName/name。 */
function readToolCallName(call: unknown): string {
  // 空值返回空串
  if (!call || typeof call !== 'object') return ''
  // 转记录
  const record = call as Record<string, unknown>
  // AI SDK 常用 toolName，部分协议使用 name
  return String(record.toolName ?? record.name ?? '').trim()
}

/**
 * 按当前 query、固定工具和近期轨迹选择活动工具。
 * 路由只影响 schema 可见性；调用方仍必须执行原有白名单、权限和审计。
 */
export function routeTools(input: RouteToolsInput): ToolRouteResult {
  // 未启用时保持原行为：全部工具注入
  if (!input.enabled) {
    // 全量名称集合
    const allNames = new Set(input.entries.map((entry) => entry.name))
    // 返回禁用原因
    return {
      activeTools: input.entries, // 全部活动
      deferredTools: [], // 无延迟
      activeNames: allNames, // 全量名称
      matchedGroups: [], // 未做意图匹配
      scores: {}, // 未计算分数
      reason: input.reason ?? 'disabled' // 透传原因
    }
  }
  // 规范化用户问题
  const query = normalizeCatalogText(input.query)
  // 建立名称到条目的映射，便于按固定名称选取
  const byName = new Map(input.entries.map((entry) => [entry.name, entry]))
  // 活动名称使用 Set 去重
  const activeNames = new Set<string>()
  // 命中组集合
  const matchedGroups = new Set<string>()
  // 记录全部分数供 Trace 使用
  const scores: Record<string, number> = {}
  // 记录每个组当前通过意图选择的工具数，执行组上限
  const queryGroupCounts = new Map<string, number>()

  /** 按名称加入存在于当前授权目录的工具。 */
  const addByName = (name: string | undefined): void => {
    // 名称为空或目录不存在时跳过，防止幻觉名进入活动集
    if (!name || !byName.has(name)) return
    // 加入集合
    activeNames.add(name)
  }

  // 1. alwaysLoad 工具始终保留
  for (const entry of input.entries) {
    if (entry.catalog.alwaysLoad) activeNames.add(entry.name)
  }
  // 2. 系统合成调用、检查点恢复等强制工具保留
  for (const name of input.forcedToolNames ?? []) addByName(name)
  // 3. tool_search 已加载的工具在本运行内粘滞
  for (const name of input.pinnedToolNames ?? []) addByName(name)
  // 4. 最近调用过的工具及其强依赖伴随工具保留
  for (const name of input.recentToolNames ?? []) {
    // 最近工具本身
    addByName(name)
    // 找到目录条目以读取伴随关系
    const recentEntry = byName.get(name)
    // 加入声明的伴随工具
    for (const companion of recentEntry?.catalog.companions ?? []) addByName(companion)
  }

  // 只有查询长度足够时才做意图打分，避免“好的”等短回复误激活工具组
  if (query.length >= 2) {
    // 收集达到阈值的候选工具
    const queryMatches: Array<{ entry: ToolCatalogEntry; score: number; index: number }> = []
    // 逐个评分并保留原始顺序下标
    input.entries.forEach((entry, index) => {
      // 计算相关性分数
      const score = scoreToolAgainstQuery(entry, query)
      // 写入分数表供 Trace 使用
      scores[entry.name] = score
      // 达到阈值才进入候选集合
      if (score >= AGENT_RUNTIME_LIMITS.toolRoutingMinScore) {
        // 记录命中组
        matchedGroups.add(entry.catalog.groupId)
        // 保存候选和原始下标
        queryMatches.push({ entry, score, index })
      }
    })
    // 按分数降序、同分时保持原始目录顺序，避免按注册顺序截断漏掉高相关工具
    queryMatches.sort((left, right) => right.score - left.score || left.index - right.index)
    // 按组上限加入候选工具
    for (const match of queryMatches) {
      // 读取工具组 ID
      const groupId = match.entry.catalog.groupId
      // 当前组已通过 query 选中的数量
      const groupCount = queryGroupCounts.get(groupId) ?? 0
      // 大组按组上限截断，避免一个 MCP server 的几十个工具同时注入
      if (groupCount >= AGENT_RUNTIME_LIMITS.toolRoutingGroupMaxTools) continue
      // 加入活动集
      activeNames.add(match.entry.name)
      // 更新组计数
      queryGroupCounts.set(groupId, groupCount + 1)
    }
  }

  // 全局活动工具上限：固定/轨迹工具优先，意图工具按分数补充，避免极端多组同时命中
  if (activeNames.size > AGENT_RUNTIME_LIMITS.toolRoutingInitialMaxTools) {
    // 固定和轨迹工具不参与裁剪；这里只对纯 query 新增项按分数排序裁剪
    const protectedNames = new Set<string>([
      ...input.entries.filter((entry) => entry.catalog.alwaysLoad).map((entry) => entry.name), // alwaysLoad
      ...(input.forcedToolNames ?? []), // 强制工具
      ...(input.pinnedToolNames ?? []), // 显式加载
      ...(input.recentToolNames ?? []) // 近期轨迹
    ])
    // 当前超出的数量
    const excess = activeNames.size - AGENT_RUNTIME_LIMITS.toolRoutingInitialMaxTools
    // 找出可裁剪的 query 工具并按分数升序
    const removable = [...activeNames]
      .filter((name) => !protectedNames.has(name))
      .sort((left, right) => (scores[left] ?? 0) - (scores[right] ?? 0))
      .slice(0, excess)
    // 从活动集移除低分工具
    for (const name of removable) activeNames.delete(name)
  }

  // 按原始目录顺序输出，保证工具顺序稳定、测试可断言且 prompt cache 更友好
  const activeTools = input.entries.filter((entry) => activeNames.has(entry.name))
  // 其余为延迟工具
  const deferredTools = input.entries.filter((entry) => !activeNames.has(entry.name))
  // 返回路由结果
  return {
    activeTools, // 活动工具
    deferredTools, // 延迟工具
    activeNames: new Set(activeTools.map((entry) => entry.name)), // 以最终输出重建集合
    matchedGroups: [...matchedGroups], // 命中组
    scores, // 分数明细
    reason: input.reason ?? 'deterministic-route' // 原因
  }
}
