import type {
  ListRemoteModelsInput,
  ListRemoteModelsResult,
  ProviderKind,
  ReasoningSpec,
  RemoteModelInfo
} from '@shared/models'
// 上下文窗口自动识别：优先解析接口字段，接口不返回时按主流模型型号兜底
import { extractContextWindow, inferContextWindow } from '../../shared/model-context'

/**
 * 模型目录：从各家厂商接口拉取模型列表，并补齐推理档位。
 * 档位来源优先级：接口返回的 effort / thinking.values 优先，其次查内置映射表，拿不到则为 null。
 */

/** 内置映射规则：给列表接口不返回档位的厂商兜底。 */
interface CatalogRule {
  /** 命中任一前缀即视为匹配。 */
  prefixes: string[]
  /** 命中的真实档位。 */
  spec: ReasoningSpec
}

/** OpenAI 推理档位映射（不同模型差异大，按前缀区分）。 */
const OPENAI_RULES: CatalogRule[] = [
  // gpt-5.2-pro 只支持中高三档
  { prefixes: ['gpt-5.2-pro'], spec: { levels: ['medium', 'high', 'xhigh'], default: 'high' } },
  // gpt-5.2 / gpt-5.1 支持 none 到 xhigh
  { prefixes: ['gpt-5.2', 'gpt-5.1'], spec: { levels: ['none', 'low', 'medium', 'high', 'xhigh'], default: 'none' } },
  // gpt-5 及 o 系列推理模型只有低中高三档
  { prefixes: ['gpt-5', 'o3', 'o4', 'o5'], spec: { levels: ['low', 'medium', 'high'], default: 'medium' } }
]

/** 通义千问推理档位映射。 */
const QWEN_RULES: CatalogRule[] = [
  // 通义 reasoning_effort 是 minimal/low/medium/xhigh
  { prefixes: ['qwen'], spec: { levels: ['minimal', 'low', 'medium', 'xhigh'], default: 'xhigh' } }
]

/** Gemini 3 及更新推理档位映射。 */
const GEMINI_RULES: CatalogRule[] = [
  // Gemini 3+ 用 thinking_level，离散档位
  { prefixes: ['gemini-3'], spec: { levels: ['minimal', 'low', 'medium', 'high', 'xhigh'], default: 'medium' } }
]

/** 按前缀匹配规则，命中返回真实档位，否则返回 null。 */
function matchRule(rules: CatalogRule[], id: string): ReasoningSpec | null {
  // 逐条规则检查
  for (const rule of rules) {
    // 任一前缀命中即返回该档位
    if (rule.prefixes.some((prefix) => id.startsWith(prefix))) return rule.spec
  }
  // 都没命中返回空
  return null
}

/** 带超时抓取 JSON，非 2xx 抛错。 */
async function fetchJson(url: string, headers: Record<string, string>, timeoutMs = 12000): Promise<unknown> {
  // 发起请求并带超时
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
  // 非 2xx 直接报错
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  // 解析 JSON
  return response.json()
}

/** 从 baseUrl 反推出 origin，用于 Ollama 这种接口不在 /v1 下的服务。 */
function originOf(baseUrl: string): string {
  // 尝试解析标准 URL
  try {
    // 取 origin，例如 http://localhost:11434
    return new URL(baseUrl).origin
  } catch {
    // 解析失败时去掉末尾斜杠兜底
    return baseUrl.replace(/\/+$/, '')
  }
}

/** OpenAI 官方：GET /models，只返回 id，档位查映射表；上下文优先读接口字段，缺失时按型号兜底。 */
async function listOpenAiModels(input: ListRemoteModelsInput): Promise<RemoteModelInfo[]> {
  // 有 Key 才带认证头
  const headers: Record<string, string> = {}
  // OpenAI 用 Bearer Token
  if (input.apiKey) headers.Authorization = `Bearer ${input.apiKey}`
  // 请求模型列表，保留未知字段方便解析上下文字段
  const data = (await fetchJson(`${input.baseUrl}/models`, headers)) as {
    data?: Array<Record<string, unknown> & { id: string }>
  }
  // 转成统一结构
  return (data.data ?? []).map((item) => ({
    // 模型 ID
    id: item.id,
    // 没有单独显示名就用 ID
    name: item.id,
    // 优先解析接口上下文长度，缺失时按内置型号表兜底
    contextWindow: extractContextWindow(item) ?? inferContextWindow(item.id, input.baseUrl),
    // 档位查内置映射表
    reasoning: matchRule(OPENAI_RULES, item.id)
  }))
}

/** Anthropic：GET /models，返回 id 和 display_name，thinking 非离散档位。 */
async function listAnthropicModels(input: ListRemoteModelsInput): Promise<RemoteModelInfo[]> {
  // 固定版本头
  const headers: Record<string, string> = { 'anthropic-version': '2023-06-01' }
  // Anthropic 用 x-api-key
  if (input.apiKey) headers['x-api-key'] = input.apiKey
  // 请求模型列表，保留未知字段方便解析上下文字段
  const data = (await fetchJson(`${input.baseUrl}/models`, headers)) as {
    data?: Array<Record<string, unknown> & { id: string; display_name?: string }>
  }
  // 转成统一结构
  return (data.data ?? []).map((item) => ({
    // 模型 ID
    id: item.id,
    // 显示名缺省时用 ID
    name: item.display_name ?? item.id,
    // 接口没返回时按 Claude 型号自动识别
    contextWindow: extractContextWindow(item) ?? inferContextWindow(item.id, input.baseUrl),
    // thinking 是 adaptive / budget_tokens，不是离散档位
    reasoning: null
  }))
}

/** Google Gemini：GET /models，返回 name 和 displayName，档位查映射表；可解析 inputTokenLimit。 */
async function listGoogleModels(input: ListRemoteModelsInput): Promise<RemoteModelInfo[]> {
  // 判断地址是否已有查询参数，决定用 & 还是 ?
  const sep = input.baseUrl.includes('?') ? '&' : '?'
  // Gemini 把 Key 放查询参数
  const url = `${input.baseUrl}/models${input.apiKey ? `${sep}key=${encodeURIComponent(input.apiKey)}` : ''}`
  // 请求模型列表，保留未知字段方便解析上下文长度
  const data = (await fetchJson(url, {})) as {
    models?: Array<Record<string, unknown> & { name: string; displayName?: string }>
  }
  // 转成统一结构
  return (data.models ?? []).map((item) => {
    // Gemini 的 name 形如 models/gemini-2.5-pro，去掉前缀
    const id = item.name.replace(/^models\//, '')
    // 返回统一结构
    return {
      // 去掉 models/ 前缀后的 ID
      id,
      // 显示名缺省时用 ID
      name: item.displayName ?? id,
      // 优先读取 inputTokenLimit，其次按 Gemini 型号兜底
      contextWindow: extractContextWindow(item) ?? inferContextWindow(id, input.baseUrl),
      // 档位查映射表（Gemini 3+ 才有离散档位）
      reasoning: matchRule(GEMINI_RULES, id)
    }
  })
}

/** DeepSeek：GET /models 直接返回 context_window 和 effort 档位。 */
async function listDeepSeekModels(input: ListRemoteModelsInput): Promise<RemoteModelInfo[]> {
  // 有 Key 才带认证头
  const headers: Record<string, string> = {}
  // DeepSeek 走 OpenAI 兼容，用 Bearer
  if (input.apiKey) headers.Authorization = `Bearer ${input.apiKey}`
  // 请求模型列表
  const data = (await fetchJson(`${input.baseUrl}/models`, headers)) as {
    data?: Array<{
      id: string
      name?: string
      context_window?: number
      effort?: { supported_levels?: string[]; default_level?: string }
    }>
  }
  // 转成统一结构
  return (data.data ?? []).map((item) => ({
    // 模型 ID
    id: item.id,
    // 显示名缺省时用 ID
    name: item.name ?? item.id,
    // 上下文长度：优先接口返回，缺失时按 DeepSeek 型号表兜底
    contextWindow: extractContextWindow(item) ?? inferContextWindow(item.id, input.baseUrl),
    // 直接从接口拿档位
    reasoning: item.effort?.supported_levels?.length
      ? {
          // 厂商支持的档位
          levels: item.effort.supported_levels,
          // 默认档位，缺省取第一个
          default: item.effort.default_level ?? item.effort.supported_levels[0]
        }
      : null
  }))
}

/** OpenRouter：GET /models 返回 context_length 等元数据。 */
async function listOpenRouterModels(input: ListRemoteModelsInput): Promise<RemoteModelInfo[]> {
  // 有 Key 才带认证头
  const headers: Record<string, string> = {}
  // OpenRouter 用 Bearer
  if (input.apiKey) headers.Authorization = `Bearer ${input.apiKey}`
  // 请求模型列表，保留未知字段方便解析上下文字段
  const data = (await fetchJson(`${input.baseUrl}/models`, headers)) as {
    data?: Array<Record<string, unknown> & { id: string; name?: string }>
  }
  // 转成统一结构
  return (data.data ?? []).map((item) => ({
    // 模型 ID，形如 anthropic/claude-sonnet-4.5
    id: item.id,
    // 显示名缺省时用 ID
    name: item.name ?? item.id,
    // 上下文长度：优先 context_length，其次按底层型号兜底
    contextWindow: extractContextWindow(item) ?? inferContextWindow(item.id, input.baseUrl),
    // 档位透传各家，不标准化，暂置空
    reasoning: null
  }))
}

/** 通用 OpenAI 兼容接口：通义 / Kimi / 智谱 / 自定义网关，返回 data[].id。 */
async function listOpenAiCompatibleModels(input: ListRemoteModelsInput): Promise<RemoteModelInfo[]> {
  // 有 Key 才带认证头
  const headers: Record<string, string> = {}
  // 兼容接口用 Bearer
  if (input.apiKey) headers.Authorization = `Bearer ${input.apiKey}`
  // 请求模型列表，保留未知字段方便解析上下文长度
  const data = (await fetchJson(`${input.baseUrl}/models`, headers)) as {
    data?: Array<Record<string, unknown> & { id: string }>
  }
  // 通义才有离散档位，其他厂商没有
  const rules = isQwenBase(input.baseUrl) ? QWEN_RULES : []
  // 转成统一结构
  return (data.data ?? []).map((item) => ({
    // 模型 ID
    id: item.id,
    // 没有显示名就用 ID
    name: item.id,
    // 优先读取接口上下文元数据，中转站不返回时按主流型号自动识别
    contextWindow: extractContextWindow(item) ?? inferContextWindow(item.id, input.baseUrl),
    // 通义查映射表，其余置空
    reasoning: matchRule(rules, item.id)
  }))
}

/** Ollama：用 /api/tags 拉本地模型。 */
async function listOllamaModels(input: ListRemoteModelsInput): Promise<RemoteModelInfo[]> {
  // tags 接口在服务根路径下，不在 /v1 下
  const origin = originOf(input.baseUrl)
  // 请求本地模型列表
  const data = (await fetchJson(`${origin}/api/tags`, {})) as { models?: Array<{ name: string }> }
  // 转成统一结构
  return (data.models ?? []).map((item) => ({
    // 模型名，例如 qwen2.5:14b
    id: item.name,
    // 显示名同模型名
    name: item.name,
    // Ollama 列表不返回上下文长度
    contextWindow: null,
    // 本地模型的 thinking 档位要逐个 /api/show，这里先置空
    reasoning: null
  }))
}

/** 判断 baseUrl 是否指向 DeepSeek。 */
function isDeepSeekBase(baseUrl: string): boolean {
  // 命中 deepseek 关键字
  return baseUrl.includes('deepseek')
}

/** 判断 baseUrl 是否指向通义百炼。 */
function isQwenBase(baseUrl: string): boolean {
  // 命中 dashscope 或 maas 关键字
  return baseUrl.includes('dashscope') || baseUrl.includes('maas')
}

/** 判断 baseUrl 是否指向 OpenRouter。 */
function isOpenRouterBase(baseUrl: string): boolean {
  // 命中 openrouter 关键字
  return baseUrl.includes('openrouter')
}

/** 判断 baseUrl 是否指向 Ollama 本地服务。 */
function isOllamaBase(baseUrl: string): boolean {
  // 命中默认端口或本机地址
  return baseUrl.includes('11434') || /localhost|127\.0\.0\.1/.test(baseUrl)
}

/** 按协议和地址分发到具体厂商的拉取函数。 */
async function dispatchList(input: ListRemoteModelsInput): Promise<RemoteModelInfo[]> {
  // 按接口协议分发
  switch (input.provider) {
    // OpenAI 官方
    case 'openai':
      return listOpenAiModels(input)
    // Anthropic 官方
    case 'anthropic':
      return listAnthropicModels(input)
    // Google Gemini 官方
    case 'google':
      return listGoogleModels(input)
    // OpenAI 兼容协议下面还要按地址细分厂商
    case 'openai-compatible': {
      // Ollama 本地
      if (isOllamaBase(input.baseUrl)) return listOllamaModels(input)
      // DeepSeek
      if (isDeepSeekBase(input.baseUrl)) return listDeepSeekModels(input)
      // OpenRouter
      if (isOpenRouterBase(input.baseUrl)) return listOpenRouterModels(input)
      // 通义 / Kimi / 智谱 / 自定义网关
      return listOpenAiCompatibleModels(input)
    }
    // 兜底按兼容接口处理
    default:
      return listOpenAiCompatibleModels(input)
  }
}

/** 对外唯一入口：拉取远程模型列表并统一返回结果。 */
export async function listRemoteModels(input: ListRemoteModelsInput): Promise<ListRemoteModelsResult> {
  // 统一捕获异常，避免 IPC 抛错到渲染层
  try {
    // 按厂商分发拉取
    const models = await dispatchList(input)
    // 服务返回空列表时给提示
    if (models.length === 0) {
      // 返回空列表结果
      return { ok: true, message: '服务返回 0 个模型，请检查 API Key 或地址', models: [] }
    }
    // 返回成功结果
    return { ok: true, message: `共获取 ${models.length} 个模型`, models }
  } catch (error) {
    // 返回失败原因
    return {
      ok: false,
      message: error instanceof Error ? error.message : '获取模型列表失败',
      models: []
    }
  }
}
