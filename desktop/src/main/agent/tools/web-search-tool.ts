/**
 * 联网搜索内置工具（阶段 11 + 阶段 12）：
 * - 统一暴露 web_search 工具，模型不需要感知具体搜索厂商；
 * - 按模型配置自动匹配主流厂商预设：DeepSeek、OpenRouter、Qwen、OpenAI、Anthropic、Gemini；
 * - 每个预设使用对应厂商的原生服务端联网能力，不要求用户逐个配置搜索参数；
 * - 搜索结果按外部不可信内容包装，降低网页提示词注入风险。
 */
import type { ToolDefinition, ToolExecutionContext } from '../tool-registry'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'
import { wrapUntrustedContent } from '../security/untrusted-content'
// 引入统一的北京时间日期格式化，用于把“今天/今日/最新”类 query 补成具体日期
import { formatBeijingDate } from '../../../shared/time'

/** 联网搜索工具需要的最小模型配置，避免工具层依赖完整模型工厂。 */
export interface WebSearchModelConfig {
  /** 接口协议，例如 openai-compatible、openai、anthropic、google。 */
  provider: string
  /** API 根地址，例如 https://coding101.site/v1。 */
  baseUrl: string
  /** 明文 API Key。 */
  apiKey: string
  /** 真实模型 ID。 */
  modelId: string
}

/** 一条搜索来源。 */
export interface WebSearchSource {
  /** 网页标题。 */
  title: string
  /** 网页链接。 */
  url: string
  /** 页面摘要片段。 */
  snippet: string
}

/** 支持的联网搜索预设 ID。 */
export type WebSearchPresetId = 'deepseek' | 'openrouter' | 'qwen' | 'relay' | 'openai' | 'anthropic' | 'google'

/** 联网搜索后端标识，写入工具结果方便审计与测试。 */
export type WebSearchBackend =
  | 'deepseek-web-search'
  | 'openrouter-web-search'
  | 'qwen-web-search'
  | 'relay-web-search'
  | 'openai-web-search'
  | 'anthropic-web-search'
  | 'google-gemini-search'

/** 对外公开的预设说明，供测试、文档与后续设置页复用。 */
export interface WebSearchPresetInfo {
  /** 预设 ID。 */
  id: WebSearchPresetId
  /** 用户可读名称。 */
  label: string
  /** 对应模型来源说明。 */
  providerLabel: string
  /** 预设说明。 */
  description: string
  /** 执行后返回的后端标识。 */
  backend: WebSearchBackend
}

/** 内部解析后的预设，额外携带适配器类型。 */
interface ResolvedWebSearchPreset {
  /** 公开预设信息。 */
  info: WebSearchPresetInfo
  /** 内部适配器类型。 */
  kind: WebSearchPresetId
}

/** 创建联网搜索工具的选项。 */
export interface CreateWebSearchToolOptions {
  /** 当前对话使用的模型配置。 */
  modelConfig: WebSearchModelConfig
  /** 可选自定义 fetch，测试时注入假响应。 */
  fetchImpl?: typeof fetch
  /** 单次搜索超时毫秒数，默认 60000。 */
  timeoutMs?: number
}

/** 适配器统一输出结构。 */
interface AdapterSearchResult {
  /** 搜索摘要正文。 */
  answer: string
  /** 去重后的来源列表。 */
  sources: WebSearchSource[]
  /** 厂商返回的用量信息。 */
  usage: unknown
  /** 实际响应模型 ID。 */
  model: string
  /** 是否为部分结果（例如服务端达到单次请求内部检索上限只返回来源）。 */
  partial?: boolean
  /** 不完整原因：per_request_search_limit 表示厂商单次请求内部检索次数用完，不代表账户余额或配额不足。 */
  limitReason?: 'per_request_search_limit'
  /** 厂商返回的本次请求内部检索次数（例如 DeepSeek web_search_requests）。 */
  searchRequests?: number
}

/** 来源收集器，统一负责规范化、去重与截断到 8 条。 */
interface SourceCollector {
  /** 追加一条候选来源。 */
  add: (raw: unknown) => void
  /** 读取当前来源列表。 */
  list: () => WebSearchSource[]
}

/** 主流模型联网搜索预设清单，顺序即自动匹配优先级。 */
export const WEB_SEARCH_PRESETS: readonly WebSearchPresetInfo[] = [
  // OpenRouter 优先，因为它能用统一服务端工具覆盖其下任意模型
  {
    id: 'openrouter',
    label: 'OpenRouter 统一联网搜索',
    providerLabel: 'OpenRouter',
    description: '任意 OpenRouter 模型自动使用 openrouter:web_search，服务端优先原生搜索，不支持时自动回退 Exa。',
    backend: 'openrouter-web-search'
  },
  // DeepSeek 官方接口使用 deepseek_web_search，中转站不直接使用该官方服务端工具
  {
    id: 'deepseek',
    label: 'DeepSeek 官方服务端联网搜索',
    providerLabel: 'DeepSeek 官方',
    description: '仅 DeepSeek 官方接口自动使用 deepseek_web_search 服务端工具；非官方中转站会改走中转站支持的 web_search 服务端工具。',
    backend: 'deepseek-web-search'
  },
  // 通义千问官方 DashScope 接口使用 enable_search
  {
    id: 'qwen',
    label: '通义千问官方联网搜索',
    providerLabel: '通义千问 / 阿里云百炼',
    description: '仅阿里云百炼 DashScope 官方接口自动开启 enable_search，并尽量返回搜索来源。',
    backend: 'qwen-web-search'
  },
  // 非官方 OpenAI 兼容中转站使用中转站实际支持的 OpenAI 风格 web_search 服务端工具
  {
    id: 'relay',
    label: '兼容中转站联网搜索',
    providerLabel: 'OpenAI 兼容中转站',
    description: '非官方兼容中转站自动声明 web_search 服务端工具，兼容中转站忽略 enable_search 时静默退化为普通回答。',
    backend: 'relay-web-search'
  },
  // OpenAI 原生接口使用 Responses API 的 web_search 工具
  {
    id: 'openai',
    label: 'OpenAI Responses 联网搜索',
    providerLabel: 'OpenAI',
    description: 'OpenAI 模型自动使用 Responses API 的 web_search 工具并解析引用注解。',
    backend: 'openai-web-search'
  },
  // Anthropic 原生接口使用 Messages API 的 web_search 工具
  {
    id: 'anthropic',
    label: 'Anthropic 联网搜索',
    providerLabel: 'Anthropic Claude',
    description: 'Claude 模型自动使用 Messages API 的 web_search 服务端工具并解析引用块。',
    backend: 'anthropic-web-search'
  },
  // Gemini 原生接口使用 Google Search grounding
  {
    id: 'google',
    label: 'Gemini Google 搜索增强',
    providerLabel: 'Google Gemini',
    description: 'Gemini 模型自动启用 google_search 工具并解析 groundingMetadata 来源。',
    backend: 'google-gemini-search'
  }
] as const

/** 把未知值收敛成普通对象，避免直接断言导致运行时异常。 */
function asRecord(value: unknown): Record<string, unknown> {
  // 仅接受非数组对象
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** 去掉接口地址末尾斜杠。 */
function trimBaseUrl(value: string): string {
  // 去掉一个或多个末尾斜杠
  return String(value || '').trim().replace(/\/+$/, '')
}

/** 判断查询里是否已经带有明确日期（年月日或月日）。 */
function hasExplicitDate(query: string): boolean {
  // 匹配 2026-12-24、2026/12/24、2026年12月24日
  const fullDate = /\d{4}\s*[-/年]\s*\d{1,2}\s*[-/月]\s*\d{1,2}/.test(query)
  // 匹配 12月24日
  const monthDay = /\d{1,2}\s*月\s*\d{1,2}\s*日/.test(query)
  // 任一命中都视为已有具体日期
  return fullDate || monthDay
}

/**
 * 规范化联网搜索 query：
 * - 包含“今天、今日、最新、当前、最近、today、latest”等相对时间词但没写日期时，自动在开头补北京时间日期；
 * - 已经写明具体日期或与时间无关的查询保持原样，避免破坏用户原意。
 */
export function normalizeSearchQuery(query: string, now: Date = new Date()): string {
  // 先清理首尾空白
  const trimmed = String(query || '').trim()
  // 空查询直接返回
  if (!trimmed) return trimmed
  // 已有完整或部分日期时不再改写
  if (hasExplicitDate(trimmed)) return trimmed
  // 识别相对时间词（中英文）
  const hasRelativeTime = /(今天|今日|最新|当前|最近|刚才|today|latest|current|recent)/i.test(trimmed)
  // 不含相对时间词时保持原查询
  if (!hasRelativeTime) return trimmed
  // 在查询开头补上北京时间当天日期，方便搜索后端精确检索
  return `${formatBeijingDate(now)} ${trimmed}`
}

/** 生成联网搜索用系统提示词；DeepSeek 官方额外提醒单次请求最多 3 次内部检索，避免查询过宽触发兜底句。 */
function buildSearchSystemPrompt(today: string, kind?: 'deepseek' | 'openrouter' | 'qwen' | 'relay'): string {
  // DeepSeek 服务端联网工具在单次 API 请求内最多执行 3 次内部检索
  const deepseekNote =
    kind === 'deepseek'
      ? '当前模型单次请求最多执行 3 次内部检索，请优先检索最核心、最具体的信息，不要试图在一次请求里覆盖过多子话题；如果确实检索不完，先给出已确认的关键信息并简短说明缺口。'
      : ''
  // 明确日期、聚焦检索与引用要求，减少模型编造或查询过宽
  return `你是联网搜索助手。当前日期：${today}。${deepseekNote}请使用联网搜索工具检索最新信息，用简体中文给出准确、简洁、带来源链接的回答。不要编造事实或链接。`
}

/** 规范化单条来源，过滤非法链接并限制长度。 */
function normalizeSource(raw: unknown): WebSearchSource | null {
  // 只处理对象类型
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  // 取字段对象
  const item = raw as Record<string, unknown>
  // 兼容各厂商不同的链接字段名
  const urlCandidate = typeof item.url === 'string' ? item.url : typeof item.uri === 'string' ? item.uri : typeof item.link === 'string' ? item.link : ''
  // 清理空白
  const url = urlCandidate.trim()
  // 空链接或非网页链接直接丢弃
  if (!/^https?:\/\//i.test(url)) return null
  // 兼容 title、name 与 site_name
  const titleCandidate =
    typeof item.title === 'string' && item.title.trim()
      ? item.title.trim()
      : typeof item.name === 'string' && item.name.trim()
        ? item.name.trim()
        : url
  // 摘要兼容 snippet、content、summary、cited_text
  const snippetCandidate =
    typeof item.snippet === 'string'
      ? item.snippet
      : typeof item.content === 'string'
        ? item.content
        : typeof item.summary === 'string'
          ? item.summary
          : typeof item.cited_text === 'string'
            ? item.cited_text
            : ''
  // 去掉多余空白并限制 300 字
  const snippet = snippetCandidate.replace(/\s+/g, ' ').trim().slice(0, 300)
  // 返回规范化来源
  return { title: titleCandidate.slice(0, 200), url: url.slice(0, 1000), snippet }
}

/** 创建一个来源收集器。 */
function createSourceCollector(): SourceCollector {
  // 保存去重后的来源
  const sources: WebSearchSource[] = []
  // 记录已见链接
  const seen = new Set<string>()
  // 返回收集器接口
  return {
    // 追加一条来源
    add(raw: unknown): void {
      // 规范化候选来源
      const source = normalizeSource(raw)
      // 无效来源跳过
      if (!source) return
      // 已出现过跳过
      if (seen.has(source.url)) return
      // 记录链接
      seen.add(source.url)
      // 最多保留 8 条
      if (sources.length < 8) sources.push(source)
    },
    // 返回当前来源副本
    list(): WebSearchSource[] {
      // 返回浅拷贝，避免调用方修改内部状态
      return [...sources]
    }
  }
}

/** 解析 URL 引用注解列表，兼容嵌套与扁平两种格式。 */
function addCitationList(rawList: unknown, collector: SourceCollector): void {
  // 非数组直接跳过
  if (!Array.isArray(rawList)) return
  // 逐条处理
  for (const raw of rawList) {
    // 只处理对象
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    // 取注解对象
    const item = raw as Record<string, unknown>
    // 嵌套格式 { type:'url_citation', url_citation:{ url, title } }
    const nested = item.url_citation
    // 嵌套详情存在时优先解析
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      // 追加嵌套来源
      collector.add(nested)
      // 继续下一条
      continue
    }
    // 扁平格式与 Qwen search_results 共用同一入口，非法链接由 normalizeSource 过滤
    collector.add(item)
  }
}

/** 解析 search_info.search_results 或 search_results 数组。 */
function addSearchInfoSources(rawInfo: unknown, collector: SourceCollector): void {
  // 取 search_info 对象
  const info = asRecord(rawInfo)
  // 读取 search_results 数组
  const results = Array.isArray(info.search_results) ? info.search_results : []
  // 逐条追加
  addCitationList(results, collector)
}

/** 从 OpenAI 兼容 Chat Completions 消息中提取来源。 */
function extractChatMessageSources(message: Record<string, unknown>, extraInfo: unknown, collector: SourceCollector): void {
  // 解析 message.annotations
  addCitationList(message.annotations, collector)
  // 解析 message.search_info
  addSearchInfoSources(message.search_info, collector)
  // 解析额外挂载在 choice 上的 search_info
  addSearchInfoSources(extraInfo, collector)
  // 兼容响应把来源放在 server_tool_calls 里的情况
  const serverToolCalls = Array.isArray(message.server_tool_calls) ? message.server_tool_calls : []
  // 逐层遍历步骤与调用
  for (const step of serverToolCalls) {
    // 取步骤里的 calls 列表
    const calls = Array.isArray(asRecord(step).calls) ? (asRecord(step).calls as unknown[]) : []
    // 逐个调用解析 sources
    for (const call of calls) {
      // 取 sources 数组
      const callSources = asRecord(call).sources
      // 数组时逐条追加
      if (Array.isArray(callSources)) addCitationList(callSources, collector)
    }
  }
}

/** HTTP 错误包装，便于统一生成可读中文提示。 */
class HttpSearchError extends Error {
  /** HTTP 状态码。 */
  readonly status: number
  /** 原始响应文本。 */
  readonly bodyText: string

  /** 构造错误对象。 */
  constructor(status: number, bodyText: string) {
    // 错误消息保留状态码
    super(`HTTP ${status}`)
    // 记录状态码
    this.status = status
    // 记录响应文本
    this.bodyText = bodyText
  }
}

/** 解析 JSON 响应文本，失败时抛可读错误。 */
function parseJsonBody<T extends Record<string, unknown>>(bodyText: string): T {
  // 尝试 JSON 解析
  try {
    // 解析并确保是对象
    const parsed = JSON.parse(bodyText) as unknown
    // 非对象响应按空对象处理
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('响应不是 JSON 对象')
    // 返回对象
    return parsed as T
  } catch {
    // 统一抛出可读错误
    throw new Error('联网搜索返回了无法解析的响应')
  }
}

/** 发起 JSON POST 请求并检查状态码。 */
async function postJson(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  signal: AbortSignal
): Promise<Record<string, unknown>> {
  // 合并 JSON 请求头
  const finalHeaders = { 'Content-Type': 'application/json', ...headers }
  // 调用 fetch
  const response = await fetchImpl(url, {
    // 使用 POST
    method: 'POST',
    // 请求头
    headers: finalHeaders,
    // 序列化请求体
    body: JSON.stringify(body),
    // 绑定超时信号
    signal
  })
  // 读取响应文本
  const bodyText = await response.text()
  // 非 2xx 抛 HTTP 错误
  if (!response.ok) throw new HttpSearchError(response.status, bodyText)
  // 解析 JSON 返回
  return parseJsonBody(bodyText)
}

/** 把模型或网络错误转成可读中文提示，避免把长响应整段暴露给模型。 */
function readableSearchError(status: number, bodyText: string, preset: WebSearchPresetInfo): string {
  // 默认带状态码的提示
  let message = `${preset.label} 返回 HTTP ${status}`
  // 尝试解析错误响应
  try {
    // 解析 JSON
    const parsed = JSON.parse(bodyText) as Record<string, unknown>
    // 取 error 对象或字符串
    const error = parsed.error
    // OpenAI、OpenRouter 风格错误
    if (error && typeof error === 'object' && typeof (error as Record<string, unknown>).message === 'string') {
      message = String((error as Record<string, unknown>).message)
    } else if (typeof error === 'string') {
      // Anthropic 错误可能是字符串
      message = error
    } else if (typeof parsed.message === 'string') {
      // 顶层 message
      message = parsed.message
    } else if (typeof parsed.detail === 'string') {
      // FastAPI 风格 detail
      message = parsed.detail
    }
  } catch {
    // 非 JSON 响应忽略解析失败
  }
  // 鉴权失败提示
  if (status === 401 || status === 403) return `${preset.label} 鉴权失败，请检查模型 API Key：${message.slice(0, 200)}`
  // 余额不足提示
  if (status === 402) return `${preset.label} 余额不足：${message.slice(0, 200)}`
  // 参数、模型不支持或接口未开放提示
  if (status === 400 || status === 404 || status === 422) {
    // 明确提示可能是模型或中转站不支持
    return `${preset.label} 不可用，可能当前模型或中转站不支持该联网方式：${message.slice(0, 200)}`
  }
  // 其他状态返回原始错误摘要
  return `${message.slice(0, 300)}（HTTP ${status}）`
}

/** OpenAI 兼容 Chat Completions 适配器，覆盖 DeepSeek、OpenRouter、Qwen 与非官方兼容中转站。 */
async function runChatCompletionsSearch(
  kind: 'deepseek' | 'openrouter' | 'qwen' | 'relay',
  config: WebSearchModelConfig,
  query: string,
  today: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal
): Promise<AdapterSearchResult> {
  // 按预设选择缺省官方接口地址，非官方中转站必须使用自身配置的 Base URL
  const defaultBaseUrl =
    kind === 'qwen'
      ? 'https://dashscope.aliyuncs.com/compatible-mode/v1'
      : kind === 'openrouter'
        ? 'https://openrouter.ai/api/v1'
        : kind === 'deepseek'
          ? 'https://api.deepseek.com/v1'
          : ''
  // 清理接口根地址
  const baseUrl = trimBaseUrl(config.baseUrl) || defaultBaseUrl
  // 拼接 Chat Completions 地址
  const endpoint = `${baseUrl}/chat/completions`
  // 公共请求体
  const body: Record<string, unknown> = {
    // 使用当前对话模型 ID
    model: config.modelId,
    // 系统提示限定联网搜索任务并给出日期
    messages: [
      { role: 'system', content: buildSearchSystemPrompt(today, kind) },
      { role: 'user', content: query }
    ],
    // 非流式便于一次解析结果与引用
    stream: false,
    // 控制摘要长度
    max_tokens: 1200
  }
  // 按预设声明服务端联网能力
  if (kind === 'deepseek') {
    // DeepSeek 官方或兼容中转站使用服务端工具
    body.tools = [{ type: 'deepseek_web_search' }]
  } else if (kind === 'openrouter') {
    // OpenRouter 统一服务端搜索工具
    body.tools = [{ type: 'openrouter:web_search' }]
  } else if (kind === 'qwen') {
    // 仅 Qwen 官方 DashScope 接口通过 enable_search 开启联网
    body.enable_search = true
    // 使用 turbo 策略并尽量返回来源与引用
    body.search_options = { search_strategy: 'turbo', enable_source: true, enable_citation: true }
    // 返回工具用量，便于后续统计
    body.include_tool_usage = true
  } else {
    // 阶段 22C：非官方中转站实测（coding101.site）忽略 enable_search 会静默退化为普通回答，但支持 OpenAI 风格的 web_search 服务端工具
    body.tools = [{ type: 'web_search' }]
  }
  // 发起请求
  const parsed = await postJson(fetchImpl, endpoint, { Authorization: `Bearer ${config.apiKey}` }, body, signal)
  // 取 choices 列表
  const choices = Array.isArray(parsed.choices) ? parsed.choices : []
  // 取第一个 choice
  const firstChoice = asRecord(choices[0])
  // 取 message 对象
  const message = asRecord(firstChoice.message)
  // 取回答正文（使用 let，后面命中 DeepSeek 单次请求上限兜底句时可清空，避免主模型照抄成“账户次数用完”）
  let answer = typeof message.content === 'string' ? message.content.trim() : ''
  // 空回答按失败处理
  if (!answer) throw new Error('联网搜索没有返回有效内容')
  // 创建来源收集器
  const collector = createSourceCollector()
  // 提取所有来源
  extractChatMessageSources(message, firstChoice.search_info, collector)
  // 兼容 Qwen 把 search_info 挂在响应顶层的格式
  addSearchInfoSources(parsed.search_info, collector)
  // 解析本次请求内部检索次数（DeepSeek 在 usage.server_tool_use_details.web_search_requests 返回，单次请求最多 3 次）
  const usageRecord = asRecord(parsed.usage)
  const serverToolUse = asRecord(usageRecord.server_tool_use_details)
  const rawSearchRequests = serverToolUse.web_search_requests ?? usageRecord.web_search_requests
  // 只有数字才是有效检索次数
  const searchRequests = typeof rawSearchRequests === 'number' && Number.isFinite(rawSearchRequests) ? rawSearchRequests : undefined
  // DeepSeek 在单次 API 请求内部检索达到 3 次时会返回固定的英文兜底句，这是请求级上限，不是账户余额或配额不足
  const perRequestLimitMessage = /couldn['’]t finish this answer within the web search limit for this request|web search limit for this request/i.test(answer)
  // 兼容中转站或本地化后的“检索次数已用完/达到上限”提示；统一归类为单次请求内部检索上限，不解读为账户余额不足
  const localizedLimitMessage = /(?:搜索|检索)(?:次数|配额|额度)(?:已)?(?:用尽|用完|耗尽|达到?上限)/i.test(answer)
  // 是否不完整与不完整原因
  const partial = perRequestLimitMessage || localizedLimitMessage
  const limitReason = partial ? ('per_request_search_limit' as const) : undefined
  // 英文兜底句整段都是拒答，清空正文避免主模型把它误读成账号没余额；已有来源仍会随结果返回
  if (perRequestLimitMessage) answer = ''
  // 返回适配器结果
  return {
    answer,
    sources: collector.list(),
    usage: parsed.usage ?? null,
    model: typeof parsed.model === 'string' ? parsed.model : config.modelId,
    partial,
    limitReason,
    searchRequests
  }
}

/** OpenAI Responses API 适配器，解析 output_text 与 url_citation 注解。 */
async function runOpenAIResponsesSearch(
  config: WebSearchModelConfig,
  query: string,
  today: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal
): Promise<AdapterSearchResult> {
  // 清理接口根地址并提供官方默认值
  const baseUrl = trimBaseUrl(config.baseUrl) || 'https://api.openai.com/v1'
  // 拼接 Responses 地址
  const endpoint = `${baseUrl}/responses`
  // 请求体
  const body = {
    // 当前模型 ID
    model: config.modelId,
    // 用户搜索问题
    input: query,
    // 系统指令
    instructions: buildSearchSystemPrompt(today),
    // 声明内置 web_search 工具
    tools: [{ type: 'web_search' }],
    // 控制输出长度
    max_output_tokens: 1200
  }
  // 发起请求
  const parsed = await postJson(fetchImpl, endpoint, { Authorization: `Bearer ${config.apiKey}` }, body, signal)
  // 创建来源收集器
  const collector = createSourceCollector()
  // 汇总回答文本片段
  const textParts: string[] = []
  // 遍历 output 数组
  const output = Array.isArray(parsed.output) ? parsed.output : []
  // 逐项解析
  for (const rawItem of output) {
    // 取输出项对象
    const item = asRecord(rawItem)
    // 消息类型包含文本与引用注解
    if (item.type === 'message') {
      // 读取 content 数组
      const content = Array.isArray(item.content) ? item.content : []
      // 遍历内容块
      for (const rawPart of content) {
        // 取内容块对象
        const part = asRecord(rawPart)
        // 只处理输出文本
        if (part.type !== 'output_text' && part.type !== 'text') continue
        // 记录文本
        if (typeof part.text === 'string' && part.text.trim()) textParts.push(part.text.trim())
        // 记录引用注解
        addCitationList(part.annotations, collector)
      }
    }
    // web_search_call 可能携带检索来源
    if (item.type === 'web_search_call') {
      // 读取 action 对象
      const action = asRecord(item.action)
      // action.sources 为来源数组时解析
      addCitationList(action.sources, collector)
      // 部分响应放在 item.sources
      addCitationList(item.sources, collector)
    }
  }
  // 兼容代理直接返回 output_text 字段
  const answer = (textParts.join('\n').trim() || (typeof parsed.output_text === 'string' ? parsed.output_text.trim() : ''))
  // 空回答按失败处理
  if (!answer) throw new Error('联网搜索没有返回有效内容')
  // 返回适配器结果
  return {
    answer,
    sources: collector.list(),
    usage: parsed.usage ?? null,
    model: typeof parsed.model === 'string' ? parsed.model : config.modelId
  }
}

/** Anthropic Messages API 适配器，解析 text 引用与 web_search_tool_result。 */
async function runAnthropicMessagesSearch(
  config: WebSearchModelConfig,
  query: string,
  today: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal
): Promise<AdapterSearchResult> {
  // 清理接口根地址并提供官方默认值
  const baseUrl = trimBaseUrl(config.baseUrl) || 'https://api.anthropic.com/v1'
  // 拼接 Messages 地址
  const endpoint = `${baseUrl}/messages`
  // 请求体
  const body = {
    // 当前模型 ID
    model: config.modelId,
    // 控制输出长度
    max_tokens: 1200,
    // 系统提示
    system: buildSearchSystemPrompt(today),
    // 用户搜索问题
    messages: [{ role: 'user', content: query }],
    // 声明 Anthropic 服务端联网搜索工具
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }]
  }
  // 发起请求，携带 Anthropic 必需请求头
  const parsed = await postJson(
    fetchImpl,
    endpoint,
    { 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01' },
    body,
    signal
  )
  // 创建来源收集器
  const collector = createSourceCollector()
  // 汇总回答文本
  const textParts: string[] = []
  // 遍历 content 内容块
  const content = Array.isArray(parsed.content) ? parsed.content : []
  // 逐块解析
  for (const rawBlock of content) {
    // 取内容块对象
    const block = asRecord(rawBlock)
    // 文本块
    if (block.type === 'text') {
      // 记录回答文本
      if (typeof block.text === 'string' && block.text.trim()) textParts.push(block.text.trim())
      // 解析文本块上的引用
      addCitationList(block.citations, collector)
    }
    // 服务端搜索工具结果块
    if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
      // 逐条解析结果
      addCitationList(block.content, collector)
    }
  }
  // 合并回答正文
  const answer = textParts.join('\n').trim()
  // 空回答按失败处理
  if (!answer) throw new Error('联网搜索没有返回有效内容')
  // 返回适配器结果
  return {
    answer,
    sources: collector.list(),
    usage: parsed.usage ?? null,
    model: typeof parsed.model === 'string' ? parsed.model : config.modelId
  }
}

/** Gemini generateContent 适配器，解析文本与 groundingMetadata 来源。 */
async function runGeminiSearch(
  config: WebSearchModelConfig,
  query: string,
  today: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal
): Promise<AdapterSearchResult> {
  // 清理接口根地址并提供官方默认值
  const baseUrl = trimBaseUrl(config.baseUrl) || 'https://generativelanguage.googleapis.com/v1beta'
  // 模型 ID 已带 models/ 前缀时直接使用，否则补前缀并编码
  const modelPath = config.modelId.startsWith('models/') ? config.modelId : `models/${encodeURIComponent(config.modelId)}`
  // 拼接 generateContent 地址
  const endpoint = `${baseUrl}/${modelPath}:generateContent`
  // 请求体
  const body = {
    // 用户搜索问题
    contents: [{ role: 'user', parts: [{ text: query }] }],
    // 系统指令
    systemInstruction: { parts: [{ text: buildSearchSystemPrompt(today) }] },
    // 声明 Google 搜索增强工具
    tools: [{ google_search: {} }],
    // 控制输出长度
    generationConfig: { maxOutputTokens: 1200 }
  }
  // 发起请求，使用 Google API Key 请求头
  const parsed = await postJson(fetchImpl, endpoint, { 'x-goog-api-key': config.apiKey }, body, signal)
  // 取候选列表
  const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : []
  // 取第一个候选
  const firstCandidate = asRecord(candidates[0])
  // 取内容对象
  const content = asRecord(firstCandidate.content)
  // 汇总回答文本
  const textParts: string[] = []
  // 遍历 parts
  const parts = Array.isArray(content.parts) ? content.parts : []
  // 逐段汇总
  for (const rawPart of parts) {
    // 取段对象
    const part = asRecord(rawPart)
    // 只收集文本段
    if (typeof part.text === 'string' && part.text.trim()) textParts.push(part.text.trim())
  }
  // 合并回答正文
  const answer = textParts.join('\n').trim()
  // 空回答按失败处理
  if (!answer) throw new Error('联网搜索没有返回有效内容')
  // 创建来源收集器
  const collector = createSourceCollector()
  // 取 groundingMetadata
  const metadata = asRecord(firstCandidate.groundingMetadata)
  // 取 groundingChunks
  const chunks = Array.isArray(metadata.groundingChunks) ? metadata.groundingChunks : []
  // 逐条解析 web 来源
  for (const rawChunk of chunks) {
    // 取 chunk 对象
    const chunk = asRecord(rawChunk)
    // web 对象包含 uri 与 title
    const web = asRecord(chunk.web)
    // 追加来源
    collector.add(web)
  }
  // 返回适配器结果
  return {
    answer,
    sources: collector.list(),
    usage: parsed.usageMetadata ?? null,
    model: typeof parsed.modelVersion === 'string' ? parsed.modelVersion : config.modelId
  }
}

/** 解析接口地址的主机名与端口，非法或空地址返回 null。 */
function parseEndpoint(baseUrl: string): { hostname: string; port: string } | null {
  // 去掉首尾空白并转小写，避免大小写与空格影响判断
  const trimmed = String(baseUrl || '').trim().toLowerCase()
  // 空地址无法判断
  if (!trimmed) return null
  // 没有写协议时补 http://，兼容 localhost:11434/v1 这类输入
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`
  // 尝试用标准 URL 解析
  try {
    // 解析地址对象
    const parsed = new URL(candidate)
    // 去掉 IPv6 地址两侧的方括号
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '')
    // 返回主机名与端口
    return { hostname, port: parsed.port }
  } catch {
    // 地址不合法时不做预设假设
    return null
  }
}

/** 判断是否为本机模型地址（Ollama 等本地服务不支持服务端联网搜索）。 */
function isLocalEndpoint(baseUrl: string): boolean {
  // 解析地址
  const endpoint = parseEndpoint(baseUrl)
  // 解析失败按非本地处理
  if (!endpoint) return false
  // 取小写主机名
  const host = endpoint.hostname
  // 回环地址、未指定地址、mDNS 本地域名都属于本机
  if (host === 'localhost' || host === '0.0.0.0' || host === '::1' || host === '127.0.0.1' || host.endsWith('.local')) {
    return true
  }
  // 127.x.x.x 回环网段都属于本机
  if (/^127\./.test(host)) return true
  // Ollama 默认端口 11434 即使绑定在自定义主机名也按本机处理
  if (endpoint.port === '11434') return true
  // 其余地址视为可联网的远程服务
  return false
}

/** 判断是否为 DeepSeek 官方 API 地址。 */
function isOfficialDeepSeekEndpoint(baseUrl: string): boolean {
  // 解析地址
  const endpoint = parseEndpoint(baseUrl)
  // 解析失败直接返回 false
  if (!endpoint) return false
  // 仅 api.deepseek.com 及其子域名视为官方
  return endpoint.hostname === 'api.deepseek.com' || endpoint.hostname.endsWith('.deepseek.com')
}

/** 判断是否为阿里云百炼 DashScope 官方地址。 */
function isOfficialQwenEndpoint(baseUrl: string): boolean {
  // 解析地址
  const endpoint = parseEndpoint(baseUrl)
  // 解析失败直接返回 false
  if (!endpoint) return false
  // DashScope 域名与 aliyuncs.com 子域名视为官方
  return endpoint.hostname.includes('dashscope') || endpoint.hostname.endsWith('.aliyuncs.com')
}

/** 判断是否为 OpenRouter 官方地址。 */
function isOpenRouterEndpoint(baseUrl: string): boolean {
  // 解析地址
  const endpoint = parseEndpoint(baseUrl)
  // 解析失败直接返回 false
  if (!endpoint) return false
  // openrouter.ai 及其子域名视为官方
  return endpoint.hostname === 'openrouter.ai' || endpoint.hostname.endsWith('.openrouter.ai')
}

/** 按模型配置匹配联网搜索预设，匹配不到返回 undefined。 */
export function resolveWebSearchPreset(config: WebSearchModelConfig): WebSearchPresetInfo | undefined {
  // 统一转小写，避免大小写差异漏判
  const modelId = String(config.modelId || '').toLowerCase()
  // 协议名统一转小写
  const provider = String(config.provider || '').toLowerCase()
  // 按预设 ID 查公开信息
  const infoOf = (id: WebSearchPresetId): WebSearchPresetInfo | undefined => WEB_SEARCH_PRESETS.find((item) => item.id === id)
  // 本地模型地址不注册内置 web_search，避免 Ollama 静默忽略 enable_search 返回旧知识却被当成搜索成功
  if (provider === 'openai-compatible' && isLocalEndpoint(config.baseUrl)) return undefined
  // OpenRouter 官方地址优先匹配，可覆盖其下任意模型
  if (provider === 'openai-compatible' && isOpenRouterEndpoint(config.baseUrl)) return infoOf('openrouter')
  // OpenAI 原生协议走 Responses API
  if (provider === 'openai') return infoOf('openai')
  // Anthropic 原生协议走 Messages API
  if (provider === 'anthropic') return infoOf('anthropic')
  // Google 原生协议走 Gemini generateContent
  if (provider === 'google') return infoOf('google')
  // 兼容协议继续按官方地址与模型名识别具体厂商
  if (provider === 'openai-compatible') {
    // 阿里云百炼官方地址走 Qwen 官方 enable_search
    if (isOfficialQwenEndpoint(config.baseUrl)) return infoOf('qwen')
    // DeepSeek 官方地址才走 deepseek_web_search 服务端工具
    if (isOfficialDeepSeekEndpoint(config.baseUrl)) return infoOf('deepseek')
    // 非官方兼容中转站识别到 DeepSeek / Qwen 模型时，改走中转站支持的 enable_search 方案
    if (modelId.includes('deepseek') || modelId.includes('qwen')) return infoOf('relay')
  }
  // 未命中任何预设
  return undefined
}

/** 内部解析函数，返回预设与适配器类型。 */
function resolvePresetInternal(config: WebSearchModelConfig): ResolvedWebSearchPreset | undefined {
  // 复用公开解析逻辑
  const info = resolveWebSearchPreset(config)
  // 未命中返回 undefined
  if (!info) return undefined
  // 返回内部结构
  return { info, kind: info.id }
}

/** 判断当前模型配置是否可以使用 DeepSeek 服务端联网搜索。 */
export function supportsDeepSeekWebSearch(config: WebSearchModelConfig): boolean {
  // 仅当最终命中的预设是 DeepSeek 时返回 true
  return resolveWebSearchPreset(config)?.id === 'deepseek'
}

/** 判断搜索响应是否带有可验证的真实联网证据：来源列表、引用角标或检索次数。 */
function hasVerifiableSearchEvidence(result: AdapterSearchResult): boolean {
  // 有解析出来的来源链接说明上游确实返回了搜索结果
  if (result.sources.length > 0) return true
  // 有明确的检索次数说明服务端工具确实执行过
  if (typeof result.searchRequests === 'number' && result.searchRequests > 0) return true
  // 兼容中转站不返回 search_info、只在正文里保留 [1] / 【1】 引用角标的情况
  return /\[\d{1,3}\]|【\d{1,3}】/.test(result.answer)
}

/** 创建联网搜索工具列表；当前模型未命中任何预设时返回空数组。 */
export function createWebSearchTools(options: CreateWebSearchToolOptions): ToolDefinition[] {
  // 解析当前模型命中的预设
  const preset = resolvePresetInternal(options.modelConfig)
  // 不支持时不注册工具，避免模型误调用
  if (!preset) return []
  // 使用注入的 fetch 或全局 fetch
  const fetchImpl = options.fetchImpl ?? fetch
  // 搜索超时默认取集中配置（阶段 16A：不再在工具内部写死 60 秒）
  const timeoutMs = options.timeoutMs ?? AGENT_RUNTIME_LIMITS.webSearchTimeoutMs
  // 同一轮运行内最多允许调用两次，防止模型在首次成功后无意义重复搜索
  let searchCallCount = 0
  // 只有 DeepSeek 官方预设才提示 3 次内部检索上限，中转站与 Qwen 不套用该限制
  const deepSeekLimitNote =
    preset.kind === 'deepseek'
      ? 'DeepSeek 官方单次 API 请求最多执行 3 次内部检索，过宽的 query 会触发单次请求上限。'
      : ''
  // 组装并返回 web_search 工具
  return [
    {
      // 工具名固定为 web_search，所有后端共用统一入口
      name: 'web_search',
      // 工具描述告诉模型何时联网、如何写精准 query 以及当前命中预设
      description: `联网搜索互联网获取实时信息。适合查询最新新闻、政策法规、价格行情、产品版本、人物或公司近况等可能超出训练数据的问题。query 必须尽量具体且聚焦单一主题：问“今天/今日/最新/最近”时要写出北京时间具体日期（例如“2026年12月24日 国内新闻”），不要一次把多个不相关主题塞进同一个 query；${deepSeekLimitNote}同一轮默认只调用 1 次 web_search，严禁在同一轮并行发起多次；只有第 1 次结果标记 partial=true 或明显缺少关键信息时才补搜 1 次，补搜必须换更窄的单一主题关键词。如果 limitReason="per_request_search_limit"，只表示单次请求内部检索次数用完，不代表账户余额或搜索配额不足，不要对用户说“搜索次数已用完/配额耗尽”；补搜 1 次后仍不完整就基于已有结果回答并说明未覆盖部分。返回带来源链接的搜索摘要，回答时应保留来源链接。当前联网预设：${preset.info.label}（${preset.info.providerLabel}）。`,
      // 属于内置本地工具
      source: 'local',
      // 输入参数 Schema
      inputSchema: {
        // 对象类型
        type: 'object',
        // 参数定义
        properties: {
          // 搜索问题或关键词
          query: {
            type: 'string',
            description: '要联网搜索的问题或关键词，尽量具体，最多 1000 字'
          }
        },
        // query 必填
        required: ['query'],
        // 不允许额外字段
        additionalProperties: false
      },
      // 只读、非破坏性工具，按需模式下自动放行
      annotations: { readOnlyHint: true, destructiveHint: false },
      // 阶段 16A：外层执行契约超时与 HTTP 请求超时保持一致
      timeoutMs,
      // 执行联网搜索
      execute: async (args: unknown, context?: ToolExecutionContext) => {
        // 取参数对象
        const data = asRecord(args)
        // 读取并清洗模型原始查询文本
        const requestedQuery = typeof data.query === 'string' ? data.query.trim() : ''
        // 空查询拒绝
        if (!requestedQuery) return { ok: false, error: '缺少 query 参数' }
        // 同一轮运行最多执行两次搜索，超过后直接返回明确提示避免无效耗时
        if (searchCallCount >= 2) {
          // 返回可读错误，引导模型直接使用已有搜索结果
          return { ok: false, error: '同一轮对话最多调用 web_search 2 次，请直接使用已有搜索结果回答，不要继续重复搜索' }
        }
        // 记录本次搜索调用
        searchCallCount += 1
        // 规范化 query：今天/今日/最新类查询自动补北京时间具体日期
        const query = normalizeSearchQuery(requestedQuery)
        // 过长查询拒绝
        if (query.length > 1000) return { ok: false, error: 'query 过长，最多 1000 字' }
        // 创建本次请求的超时控制器
        const controller = new AbortController()
        // 阶段 16A：记录是否由用户取消，用于区分取消与搜索超时
        let cancelled = false
        // 启动超时定时器
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        // 外层工具取消时同步中止本次 HTTP 请求
        const onOuterAbort = (): void => {
          // 标记为用户取消
          cancelled = true
          // 中止底层 fetch / 模型请求
          controller.abort()
        }
        // 父级已取消时直接返回，不再启动请求
        if (context?.signal?.aborted) {
          // 清理超时定时器
          clearTimeout(timer)
          // 返回可读取消原因
          return { ok: false, error: '联网搜索已取消' }
        }
        // 绑定外层取消信号
        context?.signal?.addEventListener('abort', onOuterAbort, { once: true })
        // 记录当前北京时间日期，提醒搜索子模型按最新时间检索
        const today = formatBeijingDate(new Date())
        try {
          // 按预设分发到对应厂商适配器
          let result: AdapterSearchResult
          // 根据预设选择适配器
          switch (preset.kind) {
            // DeepSeek 官方、OpenRouter、Qwen 官方与非官方中转站共用 Chat Completions 骨架
            case 'deepseek':
            case 'openrouter':
            case 'qwen':
            case 'relay':
              // 执行 Chat Completions 搜索
              result = await runChatCompletionsSearch(preset.kind, options.modelConfig, query, today, fetchImpl, controller.signal)
              // 结束当前分支
              break
            // OpenAI 原生协议
            case 'openai':
              // 执行 Responses 搜索
              result = await runOpenAIResponsesSearch(options.modelConfig, query, today, fetchImpl, controller.signal)
              // 结束当前分支
              break
            // Anthropic 原生协议
            case 'anthropic':
              // 执行 Messages 搜索
              result = await runAnthropicMessagesSearch(options.modelConfig, query, today, fetchImpl, controller.signal)
              // 结束当前分支
              break
            // Google Gemini 原生协议
            case 'google':
              // 执行 Gemini 搜索
              result = await runGeminiSearch(options.modelConfig, query, today, fetchImpl, controller.signal)
              // 结束当前分支
              break
            // 理论上不会走到默认分支
            default:
              // 抛出明确错误
              throw new Error('未识别的联网搜索预设')
          }
          // HTTP 200 只代表对话接口成功，不代表真的执行了联网搜索；没有来源、引用角标或检索次数时拒绝返回假成功
          if (!hasVerifiableSearchEvidence(result)) {
            // 抛出可读错误，外层 catch 会转成 ok:false，避免主模型把旧知识当搜索摘要
            throw new Error('上游接口返回了普通回答，未发现真实联网搜索证据（无来源列表、无引用角标、无检索次数）；已拒绝把模型旧知识当作搜索成功')
          }
          // 把来源拼成文本块
          const sourceText = result.sources
            .map((source, index) => `${index + 1}. ${source.title}\n   链接：${source.url}${source.snippet ? `\n   摘要：${source.snippet}` : ''}`)
            .join('\n')
          // 区分“单次请求内部检索上限”和真正的账户配额不足，避免主模型把请求级上限复述成账号没余额/次数
          const partialNote =
            result.partial && result.limitReason === 'per_request_search_limit'
              ? `【注意：本次上游 API 请求达到单次请求的内部检索次数上限（${result.searchRequests ?? '约 3'} 次内部检索），返回内容不完整；这不代表账户余额不足，也不代表账户搜索次数/配额已用完。若尚未补搜过，可改用更窄的单一主题 query 再调用 1 次 web_search；否则请基于现有结果作答并说明未覆盖部分。】\n`
              : result.partial
                ? '【注意：搜索服务返回内容不完整。请基于现有结果作答并说明缺失信息。】\n'
                : ''
          // 把回答与来源一起按外部不可信内容包装
          const wrapped = wrapUntrustedContent(
            'external_content',
            preset.info.backend,
            `搜索问题：${query}\n联网搜索摘要：\n${partialNote}${result.answer || '（本次上游未返回摘要正文，仅返回以下来源）'}${sourceText ? `\n\n来源列表：\n${sourceText}` : ''}`,
            { maxChars: 12_000 }
          )
          // 返回结构化结果，正文只暴露包装后的不可信内容
          return {
            ok: true,
            backend: preset.info.backend,
            preset: preset.info.id,
            presetLabel: preset.info.label,
            query,
            requestedQuery,
            partial: result.partial === true,
            limitReason: result.limitReason,
            searchRequests: result.searchRequests,
            sources: result.sources,
            content: wrapped,
            usage: result.usage,
            model: result.model
          }
        } catch (error) {
          // 阶段 16A：用户取消优先于超时判断
          if (cancelled || context?.signal?.aborted) return { ok: false, error: '联网搜索已取消' }
          // 超时单独提示
          if (error instanceof Error && error.name === 'AbortError') {
            return { ok: false, error: `联网搜索超时（${Math.round(timeoutMs / 1000)} 秒）` }
          }
          // HTTP 错误转可读中文提示
          if (error instanceof HttpSearchError) {
            return { ok: false, error: readableSearchError(error.status, error.bodyText, preset.info) }
          }
          // 其余业务错误或网络错误返回摘要
          return { ok: false, error: error instanceof Error ? error.message : '联网搜索请求失败：网络异常' }
        } finally {
          // 清理超时定时器
          clearTimeout(timer)
          // 阶段 16A：解绑外层取消监听，避免监听器残留
          context?.signal?.removeEventListener('abort', onOuterAbort)
        }
      }
    }
  ]
}