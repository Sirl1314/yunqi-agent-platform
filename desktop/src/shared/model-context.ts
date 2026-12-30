/**
 * 模型上下文窗口自动识别：
 * - 优先解析服务商 /models 接口返回的上下文字段；
 * - 接口不返回时按主流模型型号匹配内置能力表；
 * - 主进程、渲染层与运行时共用同一份规则，避免多处写死导致不一致。
 */

/** 按常见字段名解析正的整数值，非法值返回 null。 */
function parsePositiveInt(value: unknown): number | null {
  // 数字直接校验有限正数
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value)
  // 兼容数字字符串
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    // 转成数字后校验
    const parsed = Number(value.trim())
    // 只接受合理正数
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  // 其他类型全部视为未提供
  return null
}

/** 直接从 /models 返回的单条模型记录中提取上下文窗口（tokens）。 */
export function extractContextWindow(raw: unknown): number | null {
  // 非对象无法解析
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  // 转成通用键值对象
  const record = raw as Record<string, unknown>
  // 顶层常见字段名，覆盖 OpenAI 兼容、OpenRouter、DeepSeek、vLLM 等格式
  const directKeys = [
    'context_window',
    'contextWindow',
    'context_length',
    'contextLength',
    'max_context_length',
    'maxContextLength',
    'max_model_len',
    'maxModelLen',
    'max_input_tokens',
    'maxInputTokens',
    'input_token_limit',
    'inputTokenLimit',
    'n_ctx'
  ]
  // 逐个字段尝试解析
  for (const key of directKeys) {
    // 读取并校验数值
    const value = parsePositiveInt(record[key])
    // 命中合理上下文长度（至少 1024）直接返回
    if (value !== null && value >= 1024) return value
  }
  // 兼容 OpenRouter 把上下文放在 top_provider 里的格式
  const nested = [record.top_provider, record.meta, record.metadata, record.architecture]
  // 逐个嵌套对象继续查找
  for (const item of nested) {
    // 复用同一套字段解析
    const value = extractContextWindow(item)
    // 命中直接返回
    if (value !== null) return value
  }
  // 没找到任何上下文字段
  return null
}

/** 去掉 OpenRouter 等服务的厂商标识前缀，例如 anthropic/claude-sonnet-4-5 → claude-sonnet-4-5。 */
function normalizeModelId(modelId: string): string {
  // 去空白并转小写
  const lower = String(modelId || '').trim().toLowerCase()
  // 有斜杠时只保留最后一段
  const slashIndex = lower.lastIndexOf('/')
  // 返回去除前缀后的模型名
  return slashIndex >= 0 ? lower.slice(slashIndex + 1) : lower
}

/** Ollama 本地 OpenAI 兼容接口默认监听端口（阶段 21S：本地模型上下文对齐用）。 */
export const OLLAMA_DEFAULT_PORT = 11434
/** Ollama 旧版本默认上下文窗口（tokens）；新版未配置 num_ctx 时默认 4096。 */
export const OLLAMA_DEFAULT_CONTEXT_WINDOW = 4096
/** Ollama 常见模型（Qwen2/2.5/3、Llama3.1 等）兜底上下文窗口上限（tokens）。 */
export const OLLAMA_MAX_SAFE_CONTEXT_WINDOW = 32768

/** 判断接口地址是否指向本机 Ollama 服务（默认端口 11434，localhost/127.0.0.1/::1）。 */
export function isOllamaEndpoint(baseUrl?: string): boolean {
  // 空地址不可能是 Ollama
  if (!baseUrl) return false
  // 只认本机地址 + Ollama 默认端口，避免误伤其他 OpenAI 兼容服务
  return new RegExp(
    `^https?:\\/\\/(localhost|127\\.0\\.0\\.1|\\[::1\\]|0\\.0\\.0\\.0):${OLLAMA_DEFAULT_PORT}(?:\\/|$)`,
    'i'
  ).test(baseUrl.trim())
}

/**
 * 按主流模型型号推断上下文窗口（tokens）。
 * 仅在服务商接口没有返回上下文长度时作为兜底，未知型号返回 null。
 */
export function inferContextWindow(modelId: string, baseUrl?: string): number | null {
  // 规范化模型名
  const id = normalizeModelId(modelId)
  // 空模型名无法推断
  if (!id) return null
  // 阶段 21S：本地 Ollama 的 Qwen2/Qwen2.5/Qwen3 等 7B 以下模型按 32K 窗口对齐
  if (id.startsWith('qwen2.5') || id.startsWith('qwen2') || id.startsWith('qwen3')) return OLLAMA_MAX_SAFE_CONTEXT_WINDOW
  // Llama 3.1/3.2/3.3 系列支持 128K 上下文
  if (id.startsWith('llama3.1') || id.startsWith('llama3.2') || id.startsWith('llama3.3')) return 131_072
  // Llama 3 基础系列按 8K 上下文识别
  if (id.startsWith('llama3')) return 8192
  // Mistral / Mixtral 常见本地模型按 32K 识别
  if (id.startsWith('mistral') || id.startsWith('mixtral')) return 32768
  // DeepSeek V4 系列（含 v4.1 flash 等中转模型）按 1M 上下文识别
  if (id.startsWith('deepseek-v4')) return 1_000_000
  // DeepSeek V3、chat、reasoner 与 R1 系列按 128K 上下文识别
  if (id.startsWith('deepseek-v3') || id.startsWith('deepseek-r1') || id === 'deepseek-chat' || id === 'deepseek-reasoner') {
    // 返回 DeepSeek 通用 128K 上下文
    return 128_000
  }
  // Claude 系列按 200K 上下文识别
  if (id.startsWith('claude-')) return 200_000
  // GPT-4.1 系列按约 1M 上下文识别
  if (id.startsWith('gpt-4.1')) return 1_047_576
  // GPT-4o 系列按 128K 上下文识别
  if (id.startsWith('gpt-4o')) return 128_000
  // o3 / o4 推理系列按 200K 上下文识别
  if (id.startsWith('o3') || id.startsWith('o4')) return 200_000
  // Gemini 2.0 / 2.5 / 3 系列按约 1M 上下文识别
  if (id.startsWith('gemini-2.') || id.startsWith('gemini-3')) return 1_048_576
  // Gemini 1.5 Pro 按约 2M 上下文识别
  if (id.startsWith('gemini-1.5-pro')) return 2_097_152
  // 兼容 DeepSeek 官方地址下的其他 deepseek 模型
  if (baseUrl && /deepseek/i.test(baseUrl) && id.startsWith('deepseek')) return 128_000
  // 未命中任何规则时不猜测
  return null
}

/** 按“接口返回值优先、内置能力表兜底”的顺序解析最终上下文窗口。 */
export function resolveContextWindow(
  modelId: string,
  baseUrl?: string,
  explicit?: number | null
): number | null {
  // 明确保存过的正数优先使用
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) return Math.round(explicit)
  // 否则按模型型号自动推断
  return inferContextWindow(modelId, baseUrl)
}

/** 历史消息输入预算默认值（token）；模型未声明上下文长度时使用。 */
export const DEFAULT_MESSAGE_TOKEN_BUDGET = 24000
/** 用户自定义历史消息预算的下限（token），防止预算过小导致当前问题都被裁剪。 */
export const MIN_MESSAGE_TOKEN_BUDGET = 4000
/** 历史消息预算上限（token）：放宽到 2M，允许 1M 窗口模型按真实窗口动态放大工作预算，不再把所有大窗口压死在 400K。 */
export const MAX_MESSAGE_TOKEN_BUDGET = 2000000
/** 上下文压缩触发阈值：达到历史预算的 80% 就提前压缩，给系统提示词、工具输出与回复留余量。 */
export const CONTEXT_COMPACTION_TRIGGER_RATIO = 0.8

/** 上下文压缩方式：smart 智能摘要 / fast 快速裁剪 / off 关闭自动压缩。 */
export type ContextCompressionMode = 'smart' | 'fast' | 'off'
/** 默认压缩方式：对齐主流 Agent，用模型生成结构化摘要，失败时回退本地摘要。 */
export const DEFAULT_CONTEXT_COMPRESSION_MODE: ContextCompressionMode = 'smart'

/** 历史预算预设标识。 */
export type ContextBudgetPresetId = 'auto' | 'eco' | 'balanced' | 'long' | 'custom'

/** 历史消息预算预设：固定预设是用户主动选择的 token 数，auto 表示按模型窗口自动推导。 */
export const CONTEXT_BUDGET_PRESETS: Array<{
  /** 预设标识 */
  id: ContextBudgetPresetId
  /** 界面展示名称 */
  label: string
  /** 固定 token 数；auto 与 custom 为 null */
  tokens: number | null
}> = [
  // 默认推荐：跟随模型窗口自动推导合理预算
  { id: 'auto', label: '自动（推荐）', tokens: null },
  // 省流模式：适合日常问答与短任务
  { id: 'eco', label: '精简 · 32K', tokens: 32000 },
  // 均衡模式：适合大多数办公与开发对话
  { id: 'balanced', label: '均衡 · 64K', tokens: 64000 },
  // 长对话模式：适合跨多轮长文与资料分析
  { id: 'long', label: '长对话 · 128K', tokens: 128000 },
  // 高级模式：手动输入 token 数
  { id: 'custom', label: '自定义', tokens: null }
]

/** 规范化压缩方式；缺省或非法值回退智能摘要。 */
export function normalizeContextCompressionMode(value: unknown): ContextCompressionMode {
  // 只接受三个合法值
  if (value === 'smart' || value === 'fast' || value === 'off') return value
  // 旧配置或非法值使用默认智能摘要
  return DEFAULT_CONTEXT_COMPRESSION_MODE
}

/** 计算某个上下文窗口下允许的安全历史预算上限（token）。 */
export function resolveMaxMessageTokenBudget(contextWindow?: number | null): number {
  // 未识别窗口时保守封顶 200K，避免未知小窗口模型被塞入过量历史
  if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow < 16000) return 200000
  // 预留至少 8000 token，且不少于窗口的 20%，留给系统提示词、工具定义与模型输出
  const reserve = Math.max(8000, Math.floor(contextWindow * 0.2))
  // 保证至少能放当前问题，同时受全局上限约束
  return Math.max(MIN_MESSAGE_TOKEN_BUDGET, Math.min(contextWindow - reserve, MAX_MESSAGE_TOKEN_BUDGET))
}

/**
 * 按模型上下文窗口推导默认历史消息预算（对齐豆包、Codex、Claude Code 的主流工作窗口）：
 * - 未识别或窗口小于 16K 时使用默认 24000；
 * - 32K 左右小窗口用窗口减 8000；
 * - 64K 窗口取约 90% 可用空间；
 * - 128K 窗口默认 96K，200K 窗口默认 160K，256K 窗口默认 200K；
 * - 400K 及 1M 等超大窗口按窗口的 80% 动态放大（400K→320K，1M→800K），
 *   既保留 20% 给系统提示、工具定义、工具结果与模型输出，也不再把大窗口压死在小预算；
 * - 最终统一受安全上限约束，未知窗口仍保守封顶 200K。
 */
export function deriveMessageTokenBudget(contextWindow?: number | null): number {
  // 非法或过小窗口按默认预算
  if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow < 16000) {
    return DEFAULT_MESSAGE_TOKEN_BUDGET
  }
  // 按窗口档位给出推荐历史预算
  let preferred = DEFAULT_MESSAGE_TOKEN_BUDGET
  // 32K 左右小窗口保留 8000 给系统与输出
  if (contextWindow <= 40000) preferred = contextWindow - 8000
  // 64K 左右窗口取可用空间的 90%
  else if (contextWindow <= 64000) preferred = Math.floor((contextWindow - 8000) * 0.9)
  // 128K 窗口默认 96K，留 25% 给系统提示、工具定义与模型输出
  else if (contextWindow <= 160000) preferred = 96000
  // 200K 窗口默认 160K（Claude、o3/o4 等）
  else if (contextWindow <= 224000) preferred = 160000
  // 256K 窗口默认 200K（豆包 Seed 系列等）
  else if (contextWindow <= 320000) preferred = 200000
  // 超过 320K 的超大窗口按 80% 动态放大（400K→320K，1M→800K），不再固定压死在 320K
  else preferred = Math.floor(contextWindow * 0.8)
  // 收敛到安全区间
  return Math.max(MIN_MESSAGE_TOKEN_BUDGET, Math.min(preferred, resolveMaxMessageTokenBudget(contextWindow)))
}

/**
 * 解析最终生效的历史消息预算：
 * - 用户显式设置了预算时优先使用，但会按模型窗口安全上限自动下调；
 * - 未设置时使用自动推导值。
 */
export function resolveMessageTokenBudget(
  contextWindow?: number | null,
  explicitBudget?: number | null
): number {
  // 计算模型窗口允许的安全上限
  const maxSafe = resolveMaxMessageTokenBudget(contextWindow)
  // 只有合法正数才视为用户显式预算
  if (typeof explicitBudget === 'number' && Number.isFinite(explicitBudget) && explicitBudget > 0) {
    // 四舍五入并夹在安全区间内
    return Math.max(MIN_MESSAGE_TOKEN_BUDGET, Math.min(Math.round(explicitBudget), maxSafe))
  }
  // 未设置时按窗口自动推导
  return deriveMessageTokenBudget(contextWindow)
}

/** 把 token 预算格式化成易读文本，例如 320000 → 320K、24000 → 24K。 */
export function formatMessageTokenBudget(tokens?: number | null): string {
  // 空值或非法值返回默认预算展示
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return formatContextWindow(DEFAULT_MESSAGE_TOKEN_BUDGET)
  // 复用上下文窗口格式化规则输出 K / M 文本
  return formatContextWindow(tokens)
}

/** 把上下文窗口格式化成易读文本，例如 1000000 → 1M、128000 → 128K。 */
export function formatContextWindow(value?: number | null): string {
  // 空值返回未识别
  if (!value || !Number.isFinite(value) || value <= 0) return '未识别'
  // 百万级按 M 展示，最多保留一位小数
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`
  // 千级按 K 展示
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`
  // 小数值直接展示 token 数
  return String(Math.round(value))
}