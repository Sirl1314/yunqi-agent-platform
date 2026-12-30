/**
 * 模型配置共享类型与预设。
 *
 * 为什么放 shared：主进程负责落盘、加密和调用模型；渲染层负责设置界面和输入框选择器。
 * 两边必须使用同一份接口类型与预设，避免字段名对不上。
 */
// 上下文压缩方式与模型上下文规则共用同一类型
import type { ContextCompressionMode } from './model-context'
// 阶段 16D：子 Agent 模式与权限模式与共享配置保持一致
import type { SubagentMode, SubagentPermissionMode } from './subagent-config'
// 阶段 33：多智能体路由设置与阈值共享类型
import type { MultiAgentSettings } from './multi-agent-config'
// 阶段 63：通用智能体配置共享类型
import type { GeneralAgentConfig } from './general-agent-config'

/** 模型接口协议类型。OpenAI 兼容覆盖 DeepSeek、通义、Kimi、智谱、OpenRouter、Ollama 等；cloud-gateway 为云栖云端网关。 */
export type ProviderKind = 'openai' | 'anthropic' | 'google' | 'openai-compatible' | 'cloud-gateway'

/** 云端网关目录模型的作用域：platform=云栖官方渠道，tenant=本租户私有渠道。 */
export type GatewayCatalogScope = 'platform' | 'tenant'

/** 网关目录模型虚拟配置 ID 前缀，避免与本地模型配置 ID 冲突。 */
export const GATEWAY_PROFILE_ID_PREFIX = 'gateway:'

/** 由作用域与模型 ID 拼出稳定的目录虚拟配置 ID，例如 gateway:platform:deepseek-chat。 */
export function gatewayProfileId(scope: GatewayCatalogScope, modelId: string): string {
  // 前缀 + 作用域 + 模型 ID 三段拼接
  return `${GATEWAY_PROFILE_ID_PREFIX}${scope}:${modelId}`
}

/** 解析网关目录虚拟配置 ID；不是虚拟 ID 或格式非法时返回 null。 */
export function parseGatewayProfileId(id: string): { scope: GatewayCatalogScope; modelId: string } | null {
  // 前缀不匹配直接返回 null
  if (!id.startsWith(GATEWAY_PROFILE_ID_PREFIX)) return null
  // 去掉前缀后的剩余部分
  const rest = id.slice(GATEWAY_PROFILE_ID_PREFIX.length)
  // 取第一个冒号作为作用域与模型 ID 的分隔
  const sep = rest.indexOf(':')
  // 没有分隔或作用域为空说明格式非法
  if (sep <= 0) return null
  // 拆出作用域
  const scope = rest.slice(0, sep)
  // 只接受 platform / tenant 两种作用域
  if (scope !== 'platform' && scope !== 'tenant') return null
  // 拆出模型 ID
  const modelId = rest.slice(sep + 1)
  // 模型 ID 为空视为非法
  if (!modelId) return null
  // 返回解析结果
  return { scope, modelId }
}

/** 推理强度四档，和 Codex 滑轨一致：低 / 中 / 高 / 最高。 */
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'max'

/** 推理强度选项定义。 */
export interface ReasoningEffortOption {
  /** 存库与调接口用的值。 */
  value: ReasoningEffort
  /** 界面显示的中文名。 */
  label: string
  /** 简单说明，设置页或滑轨提示使用。 */
  description: string
}

/** 四档推理强度，顺序固定，滑轨按下标定位。 */
export const REASONING_LEVELS: ReasoningEffortOption[] = [
  { value: 'low', label: '低', description: '快速响应，适合简单查询' },
  { value: 'medium', label: '中', description: '日常任务，速度和效果均衡' },
  { value: 'high', label: '高', description: '复杂分析，多步骤任务' },
  { value: 'max', label: '最高', description: '困难任务，耗时和额度消耗更高' }
]

/** 提供商预设，对应主流桌面 Agent 的「选厂商 → 自动填地址 → 填 Key 和模型名」流程。 */
export interface ProviderPreset {
  /** 预设唯一标识。 */
  id: string
  /** 下拉框显示名称。 */
  label: string
  /** 对应的接口协议。 */
  provider: ProviderKind
  /** 默认 API 地址，用户可改。 */
  baseUrl: string
  /** 模型 ID 输入框提示。 */
  modelPlaceholder: string
  /** 是否必须有 API Key，Ollama 本地模型可以不需要。 */
  requiresKey: boolean
  /** 简短备注。 */
  note: string
}

/** 主流程会用到的预设列表。 */
export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'custom',
    label: '自定义 OpenAI 兼容接口',
    provider: 'openai-compatible',
    baseUrl: '',
    modelPlaceholder: '例如：deepseek-chat',
    requiresKey: false,
    note: '任何兼容 /chat/completions 的服务、企业网关或代理'
  },
  {
    id: 'cloud-gateway',
    label: '云栖云端网关',
    provider: 'cloud-gateway',
    baseUrl: 'http://localhost:8000/api/v1/llm/v1',
    modelPlaceholder: '先点「获取模型列表」选择',
    requiresKey: false,
    note: '使用当前登录账号的云栖 Token，走云端渠道与平台额度计量，不需要填写 API Key'
  },
  {
    id: 'deepseek',
    label: 'DeepSeek 深度求索',
    provider: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    modelPlaceholder: '例如：deepseek-chat 或 deepseek-reasoner',
    requiresKey: true,
    note: 'OpenAI 兼容接口'
  },
  {
    id: 'openai',
    label: 'OpenAI',
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    modelPlaceholder: '例如：gpt-4.1',
    requiresKey: true,
    note: 'OpenAI 官方接口'
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    modelPlaceholder: '例如：claude-sonnet-4-5',
    requiresKey: true,
    note: 'Anthropic Messages 接口'
  },
  {
    id: 'google',
    label: 'Google Gemini',
    provider: 'google',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    modelPlaceholder: '例如：gemini-2.5-pro',
    requiresKey: true,
    note: 'Gemini 官方接口'
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    provider: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    modelPlaceholder: '例如：anthropic/claude-sonnet-4.5',
    requiresKey: true,
    note: '一个 Key 调用多家模型'
  },
  {
    id: 'qwen',
    label: '通义千问（阿里云百炼）',
    provider: 'openai-compatible',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    modelPlaceholder: '例如：qwen-plus',
    requiresKey: true,
    note: 'OpenAI 兼容模式'
  },
  {
    id: 'kimi',
    label: 'Kimi（月之暗面）',
    provider: 'openai-compatible',
    baseUrl: 'https://api.moonshot.cn/v1',
    modelPlaceholder: '例如：kimi-latest',
    requiresKey: true,
    note: 'OpenAI 兼容接口'
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    provider: 'openai-compatible',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    modelPlaceholder: '例如：glm-4-plus',
    requiresKey: true,
    note: 'OpenAI 兼容接口'
  },
  {
    id: 'ollama',
    label: 'Ollama 本地模型',
    provider: 'openai-compatible',
    baseUrl: 'http://localhost:11434/v1',
    modelPlaceholder: '例如：qwen2.5:14b',
    requiresKey: false,
    note: '本机运行，不需要 API Key'
  }
]

/** 保存/测试模型时提交给主进程的数据。id 为空表示新建。 */
export interface ModelProfileInput {
  /** 编辑已有配置时传 id；新建时不传。 */
  id?: string
  /** 用户在模型选择器里看到的名字。 */
  name: string
  /** 接口协议。 */
  provider: ProviderKind
  /** 用户在下拉框选择的提供商预设 ID（例如 deepseek、openai、ollama、custom）。 */
  providerPresetId?: string
  /** API 根地址。 */
  baseUrl: string
  /** 只有用户填写新 Key 时才传，编辑时留空表示保留原 Key。 */
  apiKey?: string
  /** 真实模型 ID。 */
  modelId: string
  /** 上下文长度；为空时由主进程按模型型号自动识别，无需用户手动填写。 */
  contextWindow?: number | null
  /** 手动校正的上下文窗口；仅在中转站虚标或接口不准确时设置，为空仍自动识别。 */
  contextWindowOverride?: number | null
  /** 历史消息预算（token）；为空表示按模型窗口自动推导。 */
  contextBudget?: number | null
  /** 上下文压缩方式：smart 智能摘要 / fast 快速裁剪 / off 关闭自动压缩。 */
  contextCompressionMode?: ContextCompressionMode
  /** 是否支持工具调用。 */
  supportsTools: boolean
  /** 是否支持推理强度。 */
  supportsReasoning: boolean
  /** 该模型默认推理强度。 */
  defaultReasoningEffort: ReasoningEffort
  /** 厂商真实推理档位（可选，从列表接口拉取时带入）。 */
  reasoningLevels?: string[] | null
  /** 输入 token 单价（每百万 tokens，可选；仅用于聊天悬停预估费用，不参与扣费）。 */
  inputPricePerMillion?: number | null
  /** 输出 token 单价（每百万 tokens，可选；仅用于聊天悬停预估费用，不参与扣费）。 */
  outputPricePerMillion?: number | null
  /** 单价币种，默认人民币。 */
  priceCurrency?: TokenPriceCurrency
}

/** 模型单价币种：仅用于展示预估费用。 */
export type TokenPriceCurrency = 'CNY' | 'USD'

/** 模型 token 单价（每百万 tokens）。 */
export interface ModelTokenPricing {
  /** 输入单价。 */
  inputPricePerMillion: number
  /** 输出单价。 */
  outputPricePerMillion: number
  /** 币种。 */
  priceCurrency: TokenPriceCurrency
}

/** 按 token 数与配置单价估算出的费用（只做展示参考，不是真实账单）。 */
export interface EstimatedTokenCost {
  /** 估算金额。 */
  amount: number
  /** 币种。 */
  currency: TokenPriceCurrency
  /** 输入单价。 */
  inputPricePerMillion: number
  /** 输出单价。 */
  outputPricePerMillion: number
}

/** 清洗单价输入：空值或非法值返回 null，合法非负数保留最多 6 位小数。 */
export function normalizeTokenPrice(value: unknown): number | null {
  // 空值视为未填写
  if (value === null || value === undefined || value === '') return null
  // 字符串去掉空白后转数字
  const num = typeof value === 'number' ? value : Number(String(value).trim())
  // 非有限数或负数视为非法
  if (!Number.isFinite(num) || num < 0) return null
  // 最多保留 6 位小数，避免浮点噪声
  return Math.round(num * 1_000_000) / 1_000_000
}

/** 从模型配置解析可用单价；输入与输出都未配置（或都为 0）时返回 null。 */
export function resolveModelTokenPricing(profile: {
  inputPricePerMillion?: number | null
  outputPricePerMillion?: number | null
  priceCurrency?: string | null
}): ModelTokenPricing | null {
  // 清洗输入单价
  const input = normalizeTokenPrice(profile.inputPricePerMillion)
  // 清洗输出单价
  const output = normalizeTokenPrice(profile.outputPricePerMillion)
  // 两项都没填或都填 0 视为未配置单价，不估算费用
  if ((input === null || input <= 0) && (output === null || output <= 0)) return null
  // 只接受 CNY / USD，其余兜底人民币
  const priceCurrency: TokenPriceCurrency = profile.priceCurrency === 'USD' ? 'USD' : 'CNY'
  // 未填的一项按 0 处理，允许只配置输入或输出单价
  return { inputPricePerMillion: input ?? 0, outputPricePerMillion: output ?? 0, priceCurrency }
}

/** 按输入 / 输出 token 数与单价估算本轮费用；没有可用 token 或单价时返回 null。 */
export function estimateTokenCost(
  promptTokens: number,
  completionTokens: number,
  pricing: ModelTokenPricing
): EstimatedTokenCost | null {
  // 非法 token 数按 0 处理
  const prompt = Number.isFinite(promptTokens) && promptTokens > 0 ? promptTokens : 0
  // 非法输出 token 数按 0 处理
  const completion = Number.isFinite(completionTokens) && completionTokens > 0 ? completionTokens : 0
  // 没有 token 时不估算
  if (prompt + completion <= 0) return null
  // 按每百万 tokens 单价折算总额
  const amount = (prompt / 1_000_000) * pricing.inputPricePerMillion + (completion / 1_000_000) * pricing.outputPricePerMillion
  // 金额异常时放弃估算
  if (!Number.isFinite(amount) || amount < 0) return null
  // 金额最多保留 8 位小数，避免长尾浮点
  return {
    amount: Math.round(amount * 100_000_000) / 100_000_000,
    currency: pricing.priceCurrency,
    inputPricePerMillion: pricing.inputPricePerMillion,
    outputPricePerMillion: pricing.outputPricePerMillion
  }
}

/** 返回给渲染层的模型配置，不包含明文 API Key。 */
export interface ModelProfileView {
  /** 配置 ID。 */
  id: string
  /** 显示名称。 */
  name: string
  /** 接口协议。 */
  provider: ProviderKind
  /** API 根地址。 */
  baseUrl: string
  /** 真实模型 ID。 */
  modelId: string
  /** 是否已经保存过 API Key。 */
  hasApiKey: boolean
  /** 脱敏后的 Key 提示，例如 sk-****abcd。 */
  apiKeyHint: string
  /** 上下文长度（识别或手动校正后的最终值）。 */
  contextWindow: number | null
  /** 用户手动校正的上下文窗口；为空表示自动识别。 */
  contextWindowOverride: number | null
  /** 用户设置的历史消息预算（token）；为空表示自动推导。 */
  contextBudget: number | null
  /** 上下文压缩方式。 */
  contextCompressionMode: ContextCompressionMode
  /** 是否支持工具调用。 */
  supportsTools: boolean
  /** 是否支持推理强度。 */
  supportsReasoning: boolean
  /** 默认推理强度。 */
  defaultReasoningEffort: ReasoningEffort
  /** 当前是否为默认模型。 */
  isDefault: boolean
  /** 创建时间 ISO 字符串。 */
  createdAt: string
  /** 更新时间 ISO 字符串。 */
  updatedAt: string
  /** 厂商真实推理档位，接口没返回时为空。 */
  reasoningLevels: string[] | null
  /** 云端网关目录来源：platform=云栖官方，tenant=本租户；本地模型配置为 null。 */
  catalogScope?: GatewayCatalogScope | null
  /** 保存的提供商预设 ID（旧配置由主进程按协议与地址推断兜底），模型选择器按它分组。 */
  providerPresetId?: string
  /** 输入 token 单价（每百万 tokens，可选；仅用于悬停预估费用）。 */
  inputPricePerMillion?: number | null
  /** 输出 token 单价（每百万 tokens，可选；仅用于悬停预估费用）。 */
  outputPricePerMillion?: number | null
  /** 单价币种，默认 CNY。 */
  priceCurrency?: TokenPriceCurrency
}

/** 测试连接返回结果。 */
export interface ModelTestResult {
  /** 是否连通。 */
  ok: boolean
  /** 给用户看的提示。 */
  message: string
}

/** 归一化 Base URL 用于预设地址比较：去空格、去末尾斜杠、统一小写。 */
function normalizePresetBaseUrl(value: string): string {
  // 统一清洗后再比较，避免大小写与末尾斜杠导致匹配失败
  return value.trim().replace(/\/+$/, '').toLowerCase()
}

/** 根据协议与 Base URL 推断匹配的提供商预设 ID；匹配不到返回 custom。 */
export function inferProviderPresetId(provider: ProviderKind, baseUrl: string): string {
  // 云端网关协议固定归属云端网关预设
  if (provider === 'cloud-gateway') return 'cloud-gateway'
  // 归一化待比较地址
  const normalizedUrl = normalizePresetBaseUrl(baseUrl)
  // 跳过没有默认地址的自定义预设，其余按协议 + 默认地址精确匹配
  const matched = PROVIDER_PRESETS.find(
    (preset) => preset.id !== 'custom' && preset.provider === provider && normalizePresetBaseUrl(preset.baseUrl) === normalizedUrl
  )
  // 命中返回预设 ID，否则归为自定义
  return matched?.id ?? 'custom'
}

/** 解析模型归属的提供商预设 ID：优先使用保存过的合法预设 ID，否则按协议与地址推断。 */
export function resolveProviderPresetId(input: {
  providerPresetId?: string | null
  provider: ProviderKind
  baseUrl: string
}): string {
  // 保存的预设 ID 必须存在且协议一致，防止旧值或伪造值串到别的分组
  const saved = input.providerPresetId
    ? PROVIDER_PRESETS.find((preset) => preset.id === input.providerPresetId && preset.provider === input.provider)
    : undefined
  // 合法保存值直接采用
  if (saved) return saved.id
  // 旧配置或未传预设时按协议与地址推断
  return inferProviderPresetId(input.provider, input.baseUrl)
}

/** 根据协议返回显示名。 */
export function providerKindLabel(provider: ProviderKind): string {
  // 逐一映射协议显示名称。
  if (provider === 'openai') return 'OpenAI'
  // Anthropic 协议单独标出。
  if (provider === 'anthropic') return 'Anthropic'
  // Google Gemini 协议单独标出。
  if (provider === 'google') return 'Gemini'
  // 云栖云端网关单独标出。
  if (provider === 'cloud-gateway') return '云栖云端网关'
  // 其余都按 OpenAI 兼容接口展示。
  return 'OpenAI 兼容'
}

/** 返回提供商预设的展示名称；未知预设按协议名兜底。 */
export function providerPresetLabel(presetId: string, provider?: ProviderKind): string {
  // 先按预设 ID 查展示名
  const preset = PROVIDER_PRESETS.find((item) => item.id === presetId)
  // 查到直接返回
  if (preset) return preset.label
  // 查不到时按协议名兜底，协议也缺失归为自定义
  return provider ? providerKindLabel(provider) : '自定义'
}

/** 厂商真实推理档位：levels 是厂商接口实际接受的参数值，default 是默认档位。 */
export interface ReasoningSpec {
  /** 厂商支持的档位值列表，例如 ['low','medium','high']。 */
  levels: string[]
  /** 厂商默认档位。 */
  default: string
}

/** 远程模型列表项：从厂商接口拉回来的单个模型。 */
export interface RemoteModelInfo {
  /** 可传给接口的模型 ID。 */
  id: string
  /** 给人看的显示名。 */
  name: string
  /** 上下文长度，接口没返回时为 null。 */
  contextWindow: number | null
  /** 厂商真实推理档位，接口没返回且映射表没命中时为 null。 */
  reasoning: ReasoningSpec | null
  /** 云端网关模型来源作用域：platform=云栖官方，tenant=本租户；非网关来源无此字段。 */
  scope?: GatewayCatalogScope
}

/** 拉取远程模型列表的入参。 */
export interface ListRemoteModelsInput {
  /** 接口协议。 */
  provider: ProviderKind
  /** API 根地址。 */
  baseUrl: string
  /** 明文 Key，本地模型可空。 */
  apiKey?: string
  /** 编辑旧配置时传它的 id，apiKey 为空则由主进程取已保存的 Key。 */
  savedId?: string
}

/** 拉取远程模型列表的结果。 */
export interface ListRemoteModelsResult {
  /** 是否成功。 */
  ok: boolean
  /** 给用户看的提示。 */
  message: string
  /** 拉回来的模型列表。 */
  models: RemoteModelInfo[]
}

/** 把厂商真实推理档位映射回 UI 四档抽象，供选模型时推荐默认强度。 */
export function reasoningLevelToEffort(level: string): ReasoningEffort {
  // 无推理或最低档都归为低
  if (level === 'none' || level === 'minimal' || level === 'low') return 'low'
  // 高档
  if (level === 'high') return 'high'
  // 最高档统一归为最高
  if (level === 'xhigh' || level === 'max' || level === 'ultra') return 'max'
  // 其余按中档处理
  return 'medium'
}

/** 单轮对话消息：文本 + 可选附件（历史图片消息需要附件信息继续作为视觉输入传给模型）。 */
export interface ChatTurn {
  /** 说话方，只支持用户和助手。 */
  role: 'user' | 'assistant'
  /** 消息正文。 */
  content: string
  /** 该轮用户消息的附件（发送时与历史加载时都带上；最后一条用户消息由主进程以落盘后的附件为准） */
  attachments?: ChatAttachmentView[]
}

/** 工具权限模式：始终询问 / 按需确认 / 全部允许（输入区权限胶囊可选，按账号持久化）。 */
export type PermissionMode = 'always_ask' | 'on_demand' | 'allow_all'

/** Agent 工作模式（阶段 7）：执行 / 规划 / 问答，输入区模式胶囊可选，按账号持久化。 */
export type AgentMode = 'craft' | 'plan' | 'ask'

/** 长期记忆来源类型（阶段 17B）：手动页面、模型工具、自动维护或导入。 */
export type MemorySourceKind = 'manual' | 'tool' | 'auto' | 'import'

/** 长期记忆状态（阶段 17B）：活跃、已被新记忆替代、归档。 */
export type MemoryStatus = 'active' | 'superseded' | 'archived'

/** 用户长期记忆条目视图（阶段 7：跨会话记忆；阶段 17B 增加作用域、来源、置信度、衰减与状态）。 */
export interface MemoryItemView {
  /** 记忆 ID */
  id: string
  /** 记忆正文 */
  content: string
  /** 标签列表（可空） */
  tags: string[]
  /** 项目 ID；空串表示账号级记忆，非空表示项目级记忆 */
  projectId: string
  /** 项目名称（读取时联表补充，项目可能已删除为空） */
  projectName?: string
  /** 来源会话 ID；手动创建为空 */
  sourceConversationId: string
  /** 来源会话标题（读取时联表补充） */
  sourceConversationTitle?: string
  /** 来源类型 */
  sourceKind: MemorySourceKind
  /** 置信度 0~1 */
  confidence: number
  /** 重要度 0~1 */
  importance: number
  /** 最近使用时间 ISO 字符串；从未使用为空串 */
  lastUsedAt: string
  /** 被召回/注入次数 */
  useCount: number
  /** 当前有效强度 0~1（按时间衰减与访问强化计算） */
  strength: number
  /** 记忆状态 */
  status: MemoryStatus
  /** 被哪条新记忆替代；仅 superseded 有值 */
  supersededBy: string
  /** 被替代时间 ISO 字符串 */
  supersededAt: string
  /** 创建时间 ISO 字符串 */
  createdAt: string
  /** 最近更新时间 ISO 字符串 */
  updatedAt: string
}

/** 记忆列表 / 保存 / 删除接口返回结构。 */
export interface MemoryListResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 记忆条目列表 */
  items?: MemoryItemView[]
}

/** 记忆写入审计条目视图（阶段 17B）。 */
export interface MemoryAuditView {
  /** 审计 ID */
  id: string
  /** 关联记忆 ID；清空全部时为空串 */
  memoryId: string
  /** 动作：create / update / supersede / forget / archive / clear_all */
  action: string
  /** 可读详情 */
  detail: string
  /** 发生时间 ISO 字符串 */
  createdAt: string
}

/** 记忆写入审计列表接口返回结构。 */
export interface MemoryAuditListResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 审计条目列表 */
  items?: MemoryAuditView[]
}

/** 记忆列表查询参数（阶段 17B）。 */
export interface MemoryListQuery {
  /** 只返回活跃记忆；false 时同时返回已替代/归档记忆 */
  activeOnly?: boolean
  /** 仅返回指定项目的记忆；传 'account' 只返回账号级，不传返回全部 */
  projectId?: string
}

/** 工具级细粒度权限规则视图（阶段 7：按工具名 + 参数前缀匹配）。 */
export interface PermissionRuleView {
  /** 规则 ID */
  id: string
  /** 工具名 */
  toolName: string
  /** 参数前缀；空串表示匹配该工具全部调用 */
  pattern: string
  /** 规则结论：允许 / 拒绝 */
  decision: 'allow' | 'deny'
  /** 创建时间 ISO 字符串 */
  createdAt: string
}

/** 权限规则列表 / 保存 / 删除接口返回结构。 */
export interface PermissionRuleListResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 规则列表 */
  rules?: PermissionRuleView[]
}

// ==================== 阶段 16C：可配置生命周期 Hooks ====================

/** 生命周期 Hook 事件：对齐主流 Agent Harness 的关键执行节点。 */
export type LifecycleHookEvent =
  | 'PreToolUse'
  | 'PostToolUse'
  | 'Stop'
  | 'PreCompact'
  | 'SubagentStart'
  | 'SubagentStop'

/** 生命周期 Hook 配置视图（用户配置与插件声明共用同一结构）。 */
export interface HookConfigView {
  /** 配置 ID；插件声明的 Hook 使用 skill:<skillName>:<index> 只读标识 */
  id: string
  /** 显示名称 */
  name: string
  /** 触发事件 */
  event: LifecycleHookEvent
  /** 匹配规则：支持 * 通配、逗号分隔多个值；空串匹配全部 */
  matcher: string
  /** 可执行命令（不经过 shell 拼接） */
  command: string
  /** 命令参数列表 */
  args: string[]
  /** 单次执行超时毫秒 */
  timeoutMs: number
  /** 是否启用 */
  enabled: boolean
  /** 来源：用户配置 / Skill 插件声明 */
  source: 'user' | 'skill'
  /** 插件来源时的 Skill 名称 */
  skillName?: string
  /** 插件来源时的信任等级 */
  trustLevel?: McpTrustLevel
  /** 插件 Hook 未生效的原因（例如社区来源未审核或 Skill 未启用） */
  blockedReason?: string
  /** 补充说明 */
  description?: string
  /** 创建时间 ISO 字符串 */
  createdAt: string
  /** 最近更新时间 ISO 字符串 */
  updatedAt: string
}

/** 新增或更新用户 Hook 的入参。 */
export interface HookConfigInput {
  /** 编辑时传 ID；新建不传 */
  id?: string
  /** 显示名称 */
  name: string
  /** 触发事件 */
  event: LifecycleHookEvent
  /** 匹配规则，可为空 */
  matcher?: string
  /** 可执行命令 */
  command: string
  /** 命令参数列表 */
  args?: string[]
  /** 超时毫秒，缺省使用集中默认值 */
  timeoutMs?: number
  /** 是否启用 */
  enabled?: boolean
  /** 补充说明 */
  description?: string
}

/** 生命周期 Hook 列表结果。 */
export interface HookListResult {
  /** 是否成功 */
  ok: boolean
  /** 失败或提示信息 */
  message?: string
  /** 用户配置与插件声明的全部 Hook */
  hooks: HookConfigView[]
}

/** 附件类型：图片 / 普通文件 / 文件夹（目录整体复制到工作区 uploads 下）。 */
export type ChatAttachmentKind = 'image' | 'file' | 'folder'

/** 用户选择的附件入参（渲染层选完文件后传给主进程，发送时复制进当前会话工作区）。 */
export interface ChatAttachmentInput {
  /** 原始文件名或文件夹名 */
  name: string
  /** 本地绝对路径（由系统文件选择框返回，只存在于主进程与本次请求） */
  path: string
  /** 附件类型 */
  kind: ChatAttachmentKind
  /** 文件字节数（文件夹可选） */
  size?: number
}

/** 已落库到当前会话工作区的附件信息（用于消息展示与模型上下文说明）。 */
export interface ChatAttachmentView {
  /** 原始文件名或文件夹名 */
  name: string
  /** 相对会话工作区的路径（如 uploads/report.pdf） */
  relativePath: string
  /** 附件类型 */
  kind: ChatAttachmentKind
  /** 文件字节数或文件夹总字节数 */
  size?: number
}

/** 把附件字节数格式化成易读文本（B/KB/MB），主进程与渲染层共用。 */
export function formatAttachmentSize(bytes: number | undefined): string {
  // 缺失或非法值返回空串
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return ''
  // 小于 1KB 显示字节
  if (bytes < 1024) return `${bytes} B`
  // 小于 1MB 显示 KB
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  // 其余显示 MB
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 系统文件选择框挑选附件的结果。 */
export interface AttachmentPickResult {
  /** 是否成功 */
  ok: boolean
  /** 用户是否取消选择 */
  cancelled?: boolean
  /** 失败提示 */
  message?: string
  /** 选中的附件列表（文件可多选，文件夹单个） */
  files?: ChatAttachmentInput[]
}

/** 通过本地路径（拖拽/粘贴）识别附件的结果。 */
export interface AttachmentDescribeResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 识别出的附件列表 */
  files?: ChatAttachmentInput[]
}

/** 读取本地图片或会话工作区图片预览的结果（dataURL）。 */
export interface AttachmentPreviewResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 图片 dataURL，可直接用于 img src */
  dataUrl?: string
}

/** 自定义智能体配置视图（阶段 13：模型、提示词、MCP 工具白名单与 Skill 绑定）。 */
export interface AgentConfigView {
  /** 智能体 ID */
  id: string
  /** 名称 */
  name: string
  /** 一句话描述 */
  description: string
  /** 系统提示词（叠加在默认 Agent 提示词之上） */
  systemPrompt: string
  /** 绑定的模型配置 ID（空串表示跟随输入区当前模型） */
  profileId: string
  /** 采样温度（0~1） */
  temperature: number
  /** MCP 工具白名单（serverId:originalName；空数组表示允许全部已启用 MCP 工具） */
  tools: string[]
  /** Skill 名称白名单（空数组表示允许全部已启用 Skill） */
  skills: string[]
  /** 来源类型：local=用户自建，official=官方智能体只读缓存 */
  source?: 'local' | 'official'
  /** 来源官方智能体云端 ID（official 时有值） */
  cloudAgentId?: string
  /** 阶段 33：业务域（估价 / 报告 / 客户 / 房源 / 合同 等） */
  domain?: string
  /** 阶段 33：是否允许意图路由召回 */
  routingEnabled?: boolean
  /** 阶段 33：接管策略 auto / delegate_only / manual */
  routingHandoffPolicy?: 'auto' | 'delegate_only' | 'manual'
  /** 阶段 33：同分排序优先级 */
  routingPriority?: number
  /** 阶段 33：用户可能提到的别名 */
  routingAliases?: string[]
  /** 阶段 33：典型用户说法示例 */
  routingExamples?: string[]
  /** 阶段 33：不适用反例边界 */
  routingNegativeExamples?: string[]
  /** 阶段 33：适用场景说明 */
  routingWhenToUse?: string
  /** 阶段 33：不适用场景说明 */
  routingWhenNotToUse?: string
  /** 阶段 37：智能体声明的单轮联网搜索次数上限（null 表示跟随工作模式默认） */
  searchMaxCalls?: number | null
  /** 创建时间 ISO 字符串 */
  createdAt: string
  /** 最近更新时间 ISO 字符串 */
  updatedAt: string
}

/** 保存自定义智能体的入参。 */
export interface AgentConfigInput {
  /** 编辑时传 ID，新建不传 */
  id?: string
  /** 名称 */
  name: string
  /** 一句话描述 */
  description?: string
  /** 系统提示词 */
  systemPrompt?: string
  /** 绑定的模型配置 ID */
  profileId?: string
  /** 采样温度 */
  temperature?: number
  /** MCP 工具白名单 */
  tools?: string[]
  /** Skill 名称白名单 */
  skills?: string[]
  /** 阶段 33：业务域 */
  domain?: string
  /** 阶段 33：是否允许意图路由召回 */
  routingEnabled?: boolean
  /** 阶段 33：接管策略 auto / delegate_only / manual */
  routingHandoffPolicy?: 'auto' | 'delegate_only' | 'manual'
  /** 阶段 33：同分排序优先级 */
  routingPriority?: number
  /** 阶段 33：别名列表 */
  routingAliases?: string[]
  /** 阶段 33：典型用户说法 */
  routingExamples?: string[]
  /** 阶段 33：不适用反例 */
  routingNegativeExamples?: string[]
  /** 阶段 33：适用场景 */
  routingWhenToUse?: string
  /** 阶段 33：不适用场景 */
  routingWhenNotToUse?: string
  /** 阶段 37：单轮联网搜索次数上限；null 表示清除自定义跟随模式默认，不传表示保存时保持原值 */
  searchMaxCalls?: number | null
}

/** 智能体列表结果。 */
export interface AgentConfigListResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 当前账号的自定义智能体列表（仅本机自建，供管理页展示编辑） */
  agents: AgentConfigView[]
  /** 阶段 27 修复：当前账号的官方智能体只读运行副本（供聊天页解析当前智能体与绑定模型） */
  officialAgents: AgentConfigView[]
}

/** 智能体新建 / 更新 / 删除结果。 */
export interface AgentConfigMutationResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 新建或更新后的智能体 */
  agent?: AgentConfigView
}

/** 阶段 33：路由候选快照（审计与设置页展示用）。 */
export interface RouteCandidateSummary {
  /** 专家本地 ID */
  agentId: string
  /** 专家名称 */
  agentName: string
  /** 召回/融合得分 */
  score: number
  /** 候选来源：local / official / subagent */
  source: string
  /** 业务域 */
  domain: string
}

/** 阶段 33：路由审计记录视图。 */
export interface AgentRouteDecisionView {
  /** 记录 ID */
  id: string
  /** 会话 ID */
  conversationId: string
  /** 触发消息 ID（可为空） */
  messageId: string
  /** 决策结果 */
  decision: string
  /** 命中/尝试命中的专家 ID */
  agentId: string
  /** 路由模式快照 */
  mode: string
  /** 置信度 */
  confidence: number
  /** 候选分差 */
  margin: number
  /** 可读中文原因 */
  reason: string
  /** 路由来源 */
  routerKind: string
  /** 候选快照 */
  candidates: RouteCandidateSummary[]
  /** 路由分类耗时（毫秒） */
  latencyMs: number
  /** 分类输入 token */
  promptTokens: number
  /** 分类输出 token */
  completionTokens: number
  /** 创建时间 ISO */
  createdAt: string
}

/** 阶段 33：专家委派记录视图。 */
export interface AgentDelegationView {
  /** 委派 ID */
  id: string
  /** 会话 ID */
  conversationId: string
  /** 父运行 ID（助手消息 ID） */
  parentRunId: string
  /** 助手消息 ID */
  messageId: string
  /** 专家 ID */
  agentId: string
  /** 专家名称 */
  agentName: string
  /** 子任务说明 */
  task: string
  /** 状态 */
  status: string
  /** 结构化报告 JSON 文本 */
  reportJson: string
  /** 错误原因 */
  error: string
  /** 委派深度 */
  depth: number
  /** 开始时间 */
  startedAt: string
  /** 结束时间 */
  finishedAt: string
  /** token 用量 JSON 文本 */
  tokenUsageJson: string
  /** 链路 traceId */
  traceId: string
}

/** 阶段 33：读取智能体路由设置结果。 */
export interface MultiAgentSettingsResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 归一化后的完整设置 */
  settings?: MultiAgentSettings
}

/** 阶段 33：更新智能体路由设置入参（只传需要修改的字段）。 */
export interface MultiAgentSettingsUpdateInput {
  /** 需要覆盖的字段集合 */
  patch: Partial<MultiAgentSettings>
}

/** 阶段 63：读取通用智能体配置结果。 */
export interface GeneralAgentConfigResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 当前账号归一化后的通用智能体配置 */
  config?: GeneralAgentConfig
  /** 当前登录账号是否具备租户管理员权限（决定管理工具包开关是否可用） */
  isTenantAdmin?: boolean
  /** 当前登录账号角色名 */
  role?: string
  /** 当前登录账号角色名兼容字段 */
  roleName?: string
}

/** 阶段 63：更新通用智能体配置入参（只传需要修改的字段）。 */
export interface GeneralAgentConfigUpdateInput {
  /** 需要覆盖的字段集合 */
  patch: Partial<GeneralAgentConfig>
}

/** 阶段 33：路由审计列表结果。 */
export interface RouteAuditListResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 最近路由记录（按时间倒序） */
  decisions: AgentRouteDecisionView[]
  /** 最近委派记录（按时间倒序） */
  delegations: AgentDelegationView[]
}

/** 阶段 33：退出当前会话专家绑定结果。 */
export interface AgentUnbindResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
}

/** 自定义子 Agent 定义视图（阶段 16D：提示词、模型、工具与权限）。 */
export interface SubagentConfigView {
  /** 子 Agent 定义 ID */
  id: string
  /** 名称（主 Agent 调用 subagent_run 时通过 agent 字段引用） */
  name: string
  /** 一句话描述 */
  description: string
  /** 子 Agent 专用系统提示词 */
  systemPrompt: string
  /** 绑定的模型配置 ID（空串表示跟随主 Agent 当前模型） */
  profileId: string
  /** 运行模式：只读调研 / 可写隔离工作区 */
  mode: SubagentMode
  /** 权限模式：inherit 继承父级 / on_demand 按需确认 / always_ask 每次确认 */
  permissionMode: SubagentPermissionMode
  /** 采样温度（0~1） */
  temperature: number
  /** 工具白名单（内置工具名或 MCP serverId:originalName；已按模式归一化） */
  tools: string[]
  /** 创建时间 ISO 字符串 */
  createdAt: string
  /** 最近更新时间 ISO 字符串 */
  updatedAt: string
}

/** 保存自定义子 Agent 定义的入参。 */
export interface SubagentConfigInput {
  /** 编辑时传 ID，新建不传 */
  id?: string
  /** 名称 */
  name: string
  /** 一句话描述 */
  description?: string
  /** 系统提示词 */
  systemPrompt?: string
  /** 绑定的模型配置 ID */
  profileId?: string
  /** 运行模式 */
  mode?: SubagentMode
  /** 权限模式 */
  permissionMode?: SubagentPermissionMode
  /** 采样温度 */
  temperature?: number
  /** 工具白名单 */
  tools?: string[]
}

/** 子 Agent 定义列表结果。 */
export interface SubagentConfigListResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 当前账号的子 Agent 定义列表 */
  subagents: SubagentConfigView[]
}

/** 子 Agent 定义新建 / 更新 / 删除结果。 */
export interface SubagentConfigMutationResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 新建或更新后的子 Agent 定义 */
  subagent?: SubagentConfigView
}

/** 发起一次流式对话的入参，渲染层发给主进程。 */
export interface ChatStreamPayload {
  /** 模型配置 id，主进程按它取 Key 和模型 ID。 */
  profileId: string
  /** 当前推理强度（四档）。 */
  effort: ReasoningEffort
  /** 历史消息 + 最新一条用户消息。 */
  messages: ChatTurn[]
  /** 当前会话 ID；不传表示新对话，由主进程创建会话并返回。 */
  conversationId?: string
  /** 新对话所属项目 ID；不传或空串表示普通会话（阶段 5F 修订：项目下新建会话） */
  projectId?: string
  /** 本轮使用的权限模式；不传默认按需确认 */
  permissionMode?: PermissionMode
  /** 本轮使用的 Agent 工作模式；不传默认执行模式（craft） */
  mode?: AgentMode
  /** 本轮最新用户消息附带的附件（主进程复制到当前会话工作区 uploads 目录并落库） */
  attachments?: ChatAttachmentInput[]
  /** 本轮使用的自定义智能体 ID；已有会话以会话绑定为准，新对话用它首次绑定 */
  agentId?: string
  /** 阶段 14C：从上次中断检查点继续执行，不重复落库用户消息 */
  resumeFromCheckpoint?: boolean
  /** 阶段 21K：指定要恢复的历史检查点版本 ID；不传或为 0 时沿用最新检查点 */
  resumeCheckpointId?: number
  /** 阶段 17C：用户批准当前规划阶段计划，主进程先把待办阶段切到 execute 并强制以执行模式运行 */
  approvePlan?: boolean
  /** 阶段 17C：用户要求对当前任务重新规划，主进程把待办阶段切回 plan 并强制以规划模式运行 */
  replan?: boolean
  /** 阶段 38：重新生成回答时被替换的旧助手消息 ID；传入后主进程清理旧消息且不重复落库用户消息 */
  regenerateMessageId?: string
}

/** 阶段 22：运行中用户引导入参（渲染层发给主进程，不打断正在进行的模型输出或工具执行）。 */
export interface ChatSteerPayload {
  /** 目标会话 ID（必须是当前正在运行的会话） */
  conversationId: string
  /** 引导正文（纯文本，按普通 user 消息注入模型上下文） */
  text: string
  /** 渲染层生成的引导 ID，用于 steer_injected 事件精确匹配待注入胶囊；缺失时主进程兜底生成 */
  steerId?: string
}

/** 阶段 22：运行中用户引导受理结果。 */
export interface ChatSteerResult {
  /** 是否成功进入等待注入队列；false 时渲染层回退为普通新消息发送 */
  ok: boolean
  /** 是否已入队等待注入 */
  accepted?: boolean
  /** 失败原因码（NO_ACTIVE_RUN / queue_full / limit_reached / too_long / empty_text 等） */
  code?: string
  /** 可读提示文案 */
  message?: string
  /** 入队成功后的引导 ID */
  steerId?: string
  /** 当前待注入数量 */
  pendingCount?: number
}

/** 阶段 14D：会话工作区任务产物条目（任务产物工作台与工作区文件共用）。 */
export interface ArtifactItemView {
  /** 相对工作区根目录的路径（统一用 / 分隔） */
  relativePath: string
  /** 文件名 */
  name: string
  /** 文件扩展名（小写，不含点；无扩展名为空串） */
  extension: string
  /** 字节大小 */
  size: number
  /** 最近修改时间 ISO 字符串 */
  modifiedAt: string
  /** 分类：image / text / document / archive / other */
  kind: 'image' | 'text' | 'document' | 'archive' | 'other'
  /** 来源：output 智能体生成或工作区产物；upload 用户上传 */
  source: 'output' | 'upload'
  /** 是否支持在应用内预览 */
  previewable: boolean
}

/** 阶段 14D：读取单个产物的结果。 */
export interface ArtifactReadResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 预览类型：文本 / Markdown / HTML / 图片 / PDF / Office 提取文本（阶段 23 新增 html/markdown） */
  previewKind?: 'text' | 'markdown' | 'html' | 'image' | 'pdf' | 'office' | 'none'
  /** 文本内容（previewKind=text/markdown/html 时作为源码内容） */
  content?: string
  /** 图片或 PDF dataURL */
  dataUrl?: string
  /** 阶段 23：HTML 产物通过自定义协议渲染的安全地址（previewKind=html） */
  previewUrl?: string
  /** 文本是否因过长被截断 */
  truncated?: boolean
  /** 文件大小 */
  size?: number
  /** 编码异常自动修复或转码时的可读提示（正常 UTF-8 文件不返回） */
  previewNotice?: string
}

/** 阶段 17E：产物版本记录（来源内置文件工具修改历史）。 */
export interface ArtifactVersionView {
  /** 变更记录 ID */
  id: string
  /** 相对工作区路径 */
  path: string
  /** 修改类型 */
  operation: string
  /** 修改前文件是否存在 */
  beforeExisted: boolean
  /** 新增行数 */
  addedLines: number
  /** 删除行数 */
  removedLines: number
  /** 变更 diff 文本 */
  diff: string
  /** 更新时间 ISO */
  createdAt: string
  /** 是否已回滚 */
  reverted: boolean
}

/** 阶段 17E：产物版本列表结果。 */
export interface ArtifactVersionsResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 版本记录（最新在前） */
  items: ArtifactVersionView[]
}

/** 阶段 17E：两个版本对比结果。 */
export interface ArtifactCompareResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 对比 diff 文本 */
  diff?: string
  /** 新增行数 */
  addedLines?: number
  /** 删除行数 */
  removedLines?: number
}

/** 阶段 17E：批量导出结果。 */
export interface ArtifactBatchExportResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 用户取消导出 */
  cancelled?: boolean
  /** 成功导出的文件数 */
  exportedCount?: number
  /** 目标目录 */
  targetDir?: string
  /** 失败文件列表 */
  failed?: Array<{ path: string; message: string }>
}

/** 会话摘要视图：会话列表、重命名、删除都用这一份结构。 */
export interface ConversationView {
  /** 会话 ID。 */
  id: string
  /** 会话标题，默认取首条用户消息前 CONVERSATION_TITLE_MAX_CHARS 字（见 shared/conversation-title.ts）。 */
  title: string
  /** 会话最近使用的真实模型 ID。 */
  model: string
  /** 会话最近使用的模型配置 ID。 */
  profileId: string
  /** 所属项目 ID；空串表示普通会话（不在任何项目下） */
  projectId: string
  /** 绑定的自定义智能体 ID；空串表示默认通用智能体 */
  agentId: string
  /** 阶段 33：智能体绑定来源（空串未绑定 / manual 手动 / auto 路由自动匹配） */
  agentBindingSource?: '' | 'manual' | 'auto'
  /** 阶段 33：自动绑定原因（可读中文） */
  agentBindingReason?: string
  /** 阶段 33：最近一次绑定/解绑时间 ISO */
  agentBoundAt?: string
  /** 分支来源会话 ID；空串表示普通会话（非分支） */
  sourceConversationId: string
  /** 分支截止消息 ID；空串表示整段分叉或非分支会话 */
  sourceMessageId: string
  /** 消息条数。 */
  messageCount: number
  /** 创建时间 ISO 字符串。 */
  createdAt: string
  /** 最近更新时间 ISO 字符串。 */
  updatedAt: string
  /** 阶段 77：置顶时间 ISO 字符串；空串表示未置顶，有值时在侧栏置顶分组展示。 */
  pinnedAt: string
}

/** 项目视图：左侧栏「项目」分组与创建项目弹窗共用同一份结构。 */
export interface ProjectView {
  /** 项目 ID */
  id: string
  /** 项目名称 */
  name: string
  /** 项目工作目录绝对路径（项目下会话的 Agent 文件/命令沙盒根目录） */
  workspacePath: string
  /** 项目下的会话数量 */
  conversationCount: number
  /** 创建时间 ISO 字符串 */
  createdAt: string
  /** 最近更新时间 ISO 字符串 */
  updatedAt: string
}

/** 项目列表结果 */
export interface ProjectListResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 当前账号的项目列表 */
  projects: ProjectView[]
}

/** 项目新建 / 更新 / 删除结果 */
export interface ProjectMutationResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 新建或更新后的项目 */
  project?: ProjectView
}

/** 项目工作目录选择结果 */
export interface ProjectPickFolderResult {
  /** 是否成功选中目录 */
  ok: boolean
  /** 用户是否取消选择 */
  cancelled?: boolean
  /** 选中的目录绝对路径 */
  path?: string
  /** 失败提示 */
  message?: string
}

/** 持久化的消息视图。 */
export interface ChatMessageView {
  /** 消息 ID。 */
  id: string
  /** 所属会话 ID。 */
  conversationId: string
  /** 说话方。 */
  role: 'user' | 'assistant'
  /** 消息正文。 */
  content: string
  /** 用户消息附带的附件列表（已复制到会话工作区 uploads 下，助手消息为空数组） */
  attachments?: ChatAttachmentView[]
  /** 创建时间 ISO 字符串。 */
  createdAt: string
}

/** 会话列表 / 搜索结果。 */
export interface ConversationListResult {
  /** 是否成功；未登录时 ok=false 且列表为空。 */
  ok: boolean
  /** 失败提示。 */
  message?: string
  /** 会话摘要列表。 */
  conversations: ConversationView[]
}

/** 会话消息读取结果。 */
export interface MessageListResult {
  /** 是否成功。 */
  ok: boolean
  /** 失败提示。 */
  message?: string
  /** 按时间正序排列的消息列表。 */
  messages: ChatMessageView[]
  /** 该会话持久化的 Agent 执行记录（按消息匹配还原执行链）。 */
  runs?: AgentRunRecordView[]
}

/** 会话新建 / 重命名 / 删除结果。 */
export interface ConversationMutationResult {
  /** 是否成功。 */
  ok: boolean
  /** 失败提示。 */
  message?: string
  /** 新建或更新后的会话摘要。 */
  conversation?: ConversationView
}

/** 会话分叉结果（阶段 17C：从某条消息派生独立分支会话）。 */
export interface ConversationForkResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 新建的分支会话摘要 */
  conversation?: ConversationView
  /** 复制的消息条数 */
  copiedMessages?: number
}

/** 应用重启后可恢复的未完成检查点摘要（阶段 17C）。 */
export interface AgentCheckpointSummary {
  /** 会话 ID */
  conversationId: string
  /** 会话标题（联表补齐，找不到时为空串） */
  title: string
  /** 所属项目 ID */
  projectId: string
  /** 已完成步数 */
  step: number
  /** 最近一次检查点更新时间 */
  updatedAt: string
}

/** 阶段 21K：检查点历史版本摘要（用于恢复点选择器）。 */
export interface AgentCheckpointVersion {
  /** 版本自增 ID，续跑时作为 resumeCheckpointId 传回 */
  id: number
  /** 该版本已完成轮次 */
  step: number
  /** 所属运行 ID */
  runId?: string
  /** 版本创建时间 */
  createdAt: string
}

/** 可恢复检查点列表结果。 */
export interface AgentCheckpointListResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 按更新时间倒序的检查点摘要 */
  checkpoints: AgentCheckpointSummary[]
}

/** 权限确认结果：允许一次 / 始终允许 / 拒绝。 */
export type PermissionResponseKind = 'allow_once' | 'always' | 'deny'

/** 一次内置文件工具的修改记录（阶段 14B：diff 审查与回滚）。 */
export interface FileChangeView {
  // 变更记录 ID
  id: string
  // 所属会话 ID
  conversationId: string
  // 相对工作区的文件路径
  path: string
  // 修改类型
  operation: 'create' | 'overwrite' | 'append' | 'edit' | 'delete' | 'revert'
  // 修改前文件是否存在
  beforeExisted: boolean
  // 新增行数
  addedLines: number
  // 删除行数
  removedLines: number
  // 简单 unified diff 文本
  diff: string
  // 创建时间 ISO 字符串
  createdAt: string
  // 是否已回滚
  reverted: boolean
}

/** 工作区目录条目（侧栏「目录」面板文件浏览用）。 */
export interface WorkspaceEntryView {
  /** 文件或目录名。 */
  name: string
  /** 相对工作区根目录的路径（用 / 分隔）。 */
  relativePath: string
  /** 是否为目录。 */
  isDir: boolean
  /** 文件字节数，目录为 0。 */
  size: number
}

/** 会话工作区状态与当前浏览目录清单。 */
export interface WorkspaceStateView {
  /** 是否成功。 */
  ok: boolean
  /** 失败或提示信息。 */
  message?: string
  /** 是否处于新对话未创建会话的待定状态。 */
  pending?: boolean
  /** 会话绑定的工作区根目录绝对路径。 */
  rootPath?: string
  /** 当前浏览目录绝对路径。 */
  browsePath?: string
  /** 当前浏览目录相对工作区根目录的子路径（根目录为空串）。 */
  subPath?: string
  /** 是否使用默认会话工作区（未自定义选择目录）。 */
  isDefault?: boolean
  /** 当前浏览目录下的条目（目录在前、文件在后）。 */
  entries?: WorkspaceEntryView[]
}

/** MCP 传输协议：stdio 本地子进程，streamable-http 新版远程标准，sse 旧版远程兼容。 */
export type McpTransportKind = 'stdio' | 'streamable-http' | 'sse'

/** MCP 来源信任等级：官方自营 / 平台审核第三方 / 社区来源。 */
export type McpTrustLevel = 'official' | 'verified' | 'community'

/** MCP 工具注解，对应协议里的 ToolAnnotations，用于权限门控判断风险。 */
export interface McpToolAnnotations {
  /** 是否只读：true 时无副作用，可自动放行。 */
  readOnlyHint?: boolean
  /** 是否有破坏性：true 时必须用户确认。 */
  destructiveHint?: boolean
  /** 是否幂等：重复调用结果一致。 */
  idempotentHint?: boolean
  /** 是否访问开放世界（外网/第三方系统）。 */
  openWorldHint?: boolean
}

/** 阶段 20F：MCP OAuth 授权码 + PKCE 连接器设置（渲染层入参；clientSecret 不回传渲染层）。 */
export interface McpOAuthInput {
  /** 是否启用 OAuth。 */
  enabled: boolean
  /** 授权端点。 */
  authorizeUrl: string
  /** 令牌端点。 */
  tokenUrl: string
  /** 客户端 ID。 */
  clientId: string
  /** 客户端密钥（仅写入时传，不回读）。 */
  clientSecret?: string
  /** scope，空格分隔。 */
  scopes: string
  /** 固定回调端口，0 表示随机。 */
  callbackPort?: number
}

/** 返回给渲染层的 MCP OAuth 设置视图（不含 clientSecret 明文）。 */
export interface McpOAuthView {
  /** 是否启用。 */
  enabled: boolean
  /** 授权端点。 */
  authorizeUrl: string
  /** 令牌端点。 */
  tokenUrl: string
  /** 客户端 ID。 */
  clientId: string
  /** 是否已配置 clientSecret。 */
  hasClientSecret: boolean
  /** scope。 */
  scopes: string
  /** 固定回调端口，0 表示随机。 */
  callbackPort: number
}

/** 新增或编辑 MCP Server 的入参。 */
export interface McpServerInput {
  /** 编辑已有配置时传 id；新建不传。 */
  id?: string
  /** 显示名称，同一账号下唯一。 */
  name: string
  /** 传输协议。 */
  transport: McpTransportKind
  /** stdio 可执行命令。 */
  command?: string
  /** stdio 启动参数。 */
  args?: string[]
  /** stdio 环境变量（敏感值由主进程加密落盘，不回传渲染层）。 */
  env?: Record<string, string>
  /** stdio 工作目录。 */
  cwd?: string
  /** streamable-http / sse 的端点地址。 */
  url?: string
  /** 远程请求头（敏感值由主进程加密落盘，不回传渲染层）。 */
  headers?: Record<string, string>
  /** 是否启用；社区来源默认强制不启用。 */
  enabled?: boolean
  /** 信任等级。 */
  trustLevel?: McpTrustLevel
  /** 来源标识，例如 official / manual / 第三方市场名。 */
  source?: string
  /** 版本号。 */
  version?: string
  /** 阶段 25：来源官方市场条目 ID（安装时写入本地配置，用于订阅校验与计次）。 */
  marketItemId?: string
  /** 阶段 20F：OAuth 设置。 */
  oauth?: McpOAuthInput
}

/** 返回给渲染层的 MCP 配置视图（不含密钥明文）。 */
export interface McpServerView {
  /** 配置 ID。 */
  id: string
  /** 显示名称。 */
  name: string
  /** 传输协议。 */
  transport: McpTransportKind
  /** stdio 命令。 */
  command: string
  /** stdio 参数。 */
  args: string[]
  /** 已配置的环境变量键名（不返回值）。 */
  envKeys: string[]
  /** stdio 工作目录。 */
  cwd: string
  /** 远程端点地址。 */
  url: string
  /** 是否已配置请求头。 */
  hasHeaders: boolean
  /** 是否启用。 */
  enabled: boolean
  /** 信任等级。 */
  trustLevel: McpTrustLevel
  /** 来源标识。 */
  source: string
  /** 版本号。 */
  version: string
  /** 连接状态。 */
  status: 'connected' | 'disconnected' | 'error'
  /** 最近一次测试/连接错误信息。 */
  statusMessage?: string
  /** 创建时间 ISO 字符串。 */
  createdAt: string
  /** 阶段 20F：OAuth 设置视图（不含密钥明文）。 */
  oauth?: McpOAuthView
  /** 阶段 20F：当前 OAuth 凭证状态（未配置/有效/已过期/无凭证）。 */
  oauthTokenStatus?: 'none' | 'valid' | 'expired' | 'missing'
}

/** MCP 工具视图。 */
export interface McpToolView {
  /** 工具原始名称。 */
  name: string
  /** 描述。 */
  description: string
  /** 输入 JSON Schema。 */
  inputSchema: unknown
  /** 所属 MCP 配置 ID。 */
  serverId: string
  /** 风险注解。 */
  annotations?: McpToolAnnotations
}

/** MCP 测试连接结果。 */
export interface McpTestResult {
  /** 是否连接成功。 */
  ok: boolean
  /** 给用户看的提示。 */
  message: string
  /** 发现到的工具列表。 */
  tools?: McpToolView[]
  /** 服务端信息。 */
  serverInfo?: { name: string; version: string }
}

/** Skill 包列表视图（不含本机绝对目录）。 */
export interface SkillPackageView {
  /** 记录 ID。 */
  id: string
  /** Skill 唯一名称（与目录名、SKILL.md name 一致）。 */
  name: string
  /** 版本号。 */
  version: string
  /** 摘要描述。 */
  description: string
  /** 是否启用。 */
  enabled: boolean
  /** 信任等级。 */
  trustLevel: McpTrustLevel
  /** 来源标识。 */
  source: string
  /** 创建时间 ISO 字符串。 */
  createdAt: string
}

/** Skill 包导入结果。 */
export interface SkillImportResult {
  /** 是否导入成功。 */
  ok: boolean
  /** 给用户看的提示。 */
  message: string
  /** 导入成功后的 Skill 视图。 */
  skill?: SkillPackageView
  /** 校验发现的问题列表。 */
  issues?: string[]
}

/** Skill 包详情（含 SKILL.md 正文）。 */
export interface SkillDetailView {
  /** Skill 视图。 */
  skill: SkillPackageView
  /** SKILL.md 正文（已替换 ${SKILL_DIR}）。 */
  content: string
  /** manifest.json 内容。 */
  manifest: Record<string, unknown>
}

// ==================== 阶段 5G：市场源与在线导入 ====================

/** 市场条目类型：MCP 服务或 Skill 包。 */
export type MarketItemType = 'mcp' | 'skill'

/** 阶段 25：市场订阅方式：免费 / 按时间 / 按次（按完成任务计次）。 */
export type MarketSubscriptionType = 'free' | 'time' | 'per_task'

/** 阶段 25：市场订阅状态。 */
export type MarketSubscriptionStatus =
  | 'pending'
  | 'active'
  | 'rejected'
  | 'expired'
  | 'exhausted'
  | 'cancelled'

/** 阶段 25：云端返回的个人市场订阅视图（字段已转 camelCase）。 */
export interface MarketSubscriptionView {
  /** 订阅 ID */
  id: string
  /** 订阅人租户 ID */
  tenantId: string
  /** 订阅人用户 ID */
  userId: string
  /** 条目类型 */
  itemType: MarketItemType
  /** 市场条目 ID（云端原始 ID） */
  itemId: string
  /** 条目名称快照 */
  itemName: string
  /** 发布者快照 */
  itemPublisher: string
  /** 订阅方式 */
  subscriptionType: MarketSubscriptionType
  /** 按时间订阅天数 */
  durationDays?: number | null
  /** 按次订阅总次数 */
  totalCalls?: number | null
  /** 参考价 */
  referencePrice: number
  /** 订阅状态 */
  status: MarketSubscriptionStatus
  /** 已扣除次数 */
  usedCalls: number
  /** 预占次数 */
  reservedCalls: number
  /** 按次剩余可用次数 */
  remainingCalls?: number | null
  /** 到期时间 */
  expiresAt?: string | null
  /** 审批备注 */
  reviewNote: string
  /** 审批时间 */
  reviewedAt?: string | null
  /** 申请时间 */
  createdAt: string
  /** 申请人显示名 */
  applicantName: string
  /** 申请人登录账号 */
  applicantAccount: string
  /** 申请人租户名 */
  tenantName: string
}

/** 阶段 25：管理员上传官方条目时的订阅策略入参。 */
export interface OfficialMarketUploadPolicy {
  /** 订阅方式 */
  subscriptionType: MarketSubscriptionType
  /** 按时间订阅天数 */
  durationDays?: number | null
  /** 按次订阅每人总次数 */
  totalCalls?: number | null
  /** 参考价 */
  referencePrice?: number
}

/** 阶段 25：订阅申请/取消/审批等操作返回结果。 */
export interface MarketSubscriptionActionResult {
  /** 是否成功 */
  ok: boolean
  /** 可读提示 */
  message: string
  /** 订阅记录 */
  subscription?: MarketSubscriptionView
}

/** 阶段 25：订阅列表返回结果。 */
export interface MarketSubscriptionListResult {
  /** 是否成功 */
  ok: boolean
  /** 可读提示 */
  message: string
  /** 订阅记录列表 */
  subscriptions: MarketSubscriptionView[]
}

/** 阶段 45：远程 MCP 安装鉴权模式；cloud_gateway 表示安装时注入当前云端登录令牌占位符。 */
export type MarketMcpAuthMode = 'none' | 'cloud_gateway'

/** 市场条目安装规格（公开描述，不包含本机绝对路径与密钥明文）。 */
export interface MarketInstallSpec {
  /** 阶段 45：远程 MCP 鉴权模式 */
  authMode?: MarketMcpAuthMode
  /** 远程 MCP 传输协议。 */
  transport?: McpTransportKind
  /** stdio 启动命令。 */
  command?: string
  /** stdio 启动参数。 */
  args?: string[]
  /** stdio 需要的环境变量键名（仅用于权限预览，不含值）。 */
  envKeys?: string[]
  /** 远程 MCP 服务地址。 */
  url?: string
  /** 远程 MCP 需要的请求头键名（仅用于权限预览，不含值）。 */
  headerKeys?: string[]
  /** 云端官方市场 Skill 条目 ID，安装时由主进程下载 ZIP 包。 */
  cloudSkillId?: string
  /** 阶段 25：云端官方市场条目原始 ID（MCP / Skill 通用，用于订阅校验与计次）。 */
  cloudItemId?: string
}

/** 市场条目权限预览：安装前展示读取、执行、联网与工具范围。 */
export interface MarketPermissionPreview {
  /** 需要访问的联网域名或地址。 */
  network: string[]
  /** 需要执行的命令。 */
  commands: string[]
  /** 需要访问的本地文件范围。 */
  files: string[]
  /** 需要配置的环境变量键名。 */
  envKeys: string[]
  /** 需要配置的请求头键名。 */
  headerKeys: string[]
  /** 声明或已发现的工具名。 */
  tools: string[]
  /** 给用户看的权限摘要短句。 */
  summary: string[]
}

/** 统一市场条目结构：官方市场与第三方市场都归一化成这一结构。 */
export interface MarketItem {
  /** 条目唯一 ID（适配器内唯一）。 */
  id: string
  /** 来源适配器 ID，例如 official / remote。 */
  source: string
  /** 来源显示名。 */
  sourceName: string
  /** 条目类型：MCP 或 Skill。 */
  type: MarketItemType
  /** 显示名称。 */
  name: string
  /** 描述。 */
  description: string
  /** 发布者/作者。 */
  publisher: string
  /** 版本号。 */
  version: string
  /** MCP 传输协议（Skill 条目为空）。 */
  transport?: McpTransportKind
  /** 安装规格。 */
  installSpec: MarketInstallSpec
  /** 工具名列表（未连接探测前来自目录声明）。 */
  tools: string[]
  /** 权限预览。 */
  permissions: MarketPermissionPreview
  /** 信任等级：外部来源统一按社区处理。 */
  trustLevel: McpTrustLevel
  /** 来源链接（页面或仓库地址）。 */
  sourceUrl: string
  /** 可选校验和（目录声明）。 */
  checksum?: string
  /** 可选标签，用于搜索。 */
  tags?: string[]
  /** 阶段 25：云端官方市场条目原始 ID（非官方来源为空）。 */
  cloudItemId?: string
  /** 阶段 25：条目订阅方式（仅云端官方市场条目有值）。 */
  subscriptionType?: MarketSubscriptionType
  /** 阶段 25：按时间订阅有效天数。 */
  durationDays?: number | null
  /** 阶段 25：按次订阅每人总次数。 */
  totalCalls?: number | null
  /** 阶段 25：参考价。 */
  referencePrice?: number
  /** 当前账号是否已安装同名条目（IPC 列表时计算）。 */
  installed?: boolean
}

/** 市场源视图。 */
export interface MarketSourceView {
  /** 适配器 ID。 */
  id: string
  /** 显示名。 */
  name: string
  /** 来源类型：官方内置或远程自定义。 */
  kind: 'official' | 'remote'
  /** 说明。 */
  description: string
  /** 是否内置适配器。 */
  builtin: boolean
}

/** 市场搜索入参。 */
export interface MarketSearchInput {
  /** 来源适配器 ID，默认 official；remote 表示自定义远程 JSON 市场源。 */
  source?: string
  /** 远程市场源目录 URL（source=remote 时必填）。 */
  sourceUrl?: string
  /** 搜索关键词。 */
  query?: string
  /** 类型过滤；空串表示全部。 */
  type?: MarketItemType | ''
}

/** 市场搜索结果。 */
export interface MarketSearchResult {
  /** 是否成功。 */
  ok: boolean
  /** 失败或提示信息。 */
  message?: string
  /** 本次使用的市场源信息。 */
  source?: MarketSourceView
  /** 条目列表。 */
  items: MarketItem[]
}

/** 市场安装入参。 */
export interface MarketInstallInput {
  /** 来源适配器 ID。 */
  source: string
  /** 条目 ID。 */
  itemId: string
  /** 远程市场源目录 URL。 */
  sourceUrl?: string
  /** 是否已确认权限预览；社区来源必须为 true。 */
  confirmed?: boolean
}

/** 管理员上传官方市场条目的结果（MCP / Skill 共用）。 */
export interface OfficialMarketUploadResult {
  /** 是否全部成功。 */
  ok: boolean
  /** 给用户看的提示。 */
  message: string
  /** 成功上传的条目数量。 */
  uploadedCount?: number
}

/** 市场安装/导入提交结果。 */
export interface MarketInstallResult {
  /** 是否成功。 */
  ok: boolean
  /** 给用户看的提示。 */
  message: string
  /** 安装条目类型。 */
  type?: MarketItemType
  /** 安装条目名称。 */
  name?: string
  /** 落库后的配置 ID。 */
  installedId?: string
  /** 信任等级。 */
  trustLevel?: McpTrustLevel
  /** 安装后是否默认启用。 */
  enabled?: boolean
  /** 静态检查问题列表。 */
  issues?: string[]
}

/** 在线导入方式：链接 / Git / 本地文件夹 / 本地 ZIP / 粘贴 mcpServers JSON。 */
export type MarketImportKind = 'json' | 'url' | 'git' | 'folder' | 'zip'

/** 在线导入预览入参。 */
export interface MarketImportPreviewInput {
  /** 导入方式。 */
  kind: MarketImportKind
  /** 链接/Git 地址或 JSON 文本；folder/zip 由主进程弹出系统选择框。 */
  value?: string
  /** 期望解析出的条目类型：导入 MCP / Skill / 上传官方条目时用于过滤并拒绝错误类型内容。 */
  target?: MarketItemType
}

/** 管理员确认上传某个已预览并通过权限校验的候选条目（MCP / Skill 共用）。 */
export interface OfficialMarketUploadCandidateInput {
  /** 预览阶段一次性令牌 */
  token: string
  /** 期望上传的条目类型，必须与候选类型一致 */
  expectedType: MarketItemType
  /** 订阅策略（免费 / 按时间 / 按次） */
  policy?: OfficialMarketUploadPolicy
}

/** 管理员删除官方市场条目的入参（MCP / Skill 共用）。 */
export interface OfficialMarketDeleteInput {
  /** 条目类型：MCP 或 Skill */
  type: MarketItemType
  /** 云端官方条目 ID */
  itemId: string
}

/** 管理员删除官方市场条目的结果（MCP / Skill 共用）。 */
export interface OfficialMarketDeleteResult {
  /** 是否成功 */
  ok: boolean
  /** 给用户看的提示 */
  message: string
  /** 被删除的云端条目 ID */
  itemId?: string
  /** 被删除的条目名称 */
  name?: string
  /** 同时自动取消的订阅数量 */
  cancelledSubscriptions?: number
}

/** 在线导入候选（权限预览阶段，尚未落库）。 */
export interface MarketImportCandidate {
  /** 一次性提交令牌，确认安装时回传主进程。 */
  token: string
  /** 条目类型。 */
  type: MarketItemType
  /** 名称。 */
  name: string
  /** 描述。 */
  description: string
  /** 发布者/作者。 */
  publisher: string
  /** 版本号。 */
  version: string
  /** 来源标识。 */
  source: string
  /** 来源显示名。 */
  sourceName: string
  /** 来源链接。 */
  sourceUrl: string
  /** 信任等级：在线导入统一按社区处理。 */
  trustLevel: McpTrustLevel
  /** MCP 传输协议（Skill 为空）。 */
  transport?: McpTransportKind
  /** 目录或清单声明的工具名。 */
  tools: string[]
  /** 权限预览。 */
  permissions: MarketPermissionPreview
  /** 静态检查发现的问题（存在时不可安装）。 */
  issues: string[]
  /** 不影响安装但需要提示的风险项。 */
  warnings: string[]
  /** 是否可安装（issues 为空）。 */
  installable: boolean
  /** MCP 启动命令预览（不含环境变量值）。 */
  commandPreview?: string
  /** MCP 远程地址。 */
  urlPreview?: string
}

/** 在线导入预览结果。 */
export interface MarketImportPreviewResult {
  /** 是否成功解析出候选。 */
  ok: boolean
  /** 提示信息。 */
  message: string
  /** 导入方式。 */
  kind?: MarketImportKind
  /** 候选列表。 */
  candidates: MarketImportCandidate[]
}

/** 在线导入确认安装入参。 */
export interface MarketImportCommitInput {
  /** 预览阶段返回的一次性令牌。 */
  token: string
  /** 是否已确认权限预览；社区来源必须为 true。 */
  confirmed?: boolean
}

/** 市场安装审计记录。 */
export interface MarketAuditRecord {
  /** 记录 ID。 */
  id: string
  /** 条目类型。 */
  itemType: string
  /** 条目 ID。 */
  itemId: string
  /** 条目名称。 */
  name: string
  /** 版本号。 */
  version: string
  /** 来源。 */
  source: string
  /** 信任等级。 */
  trustLevel: McpTrustLevel
  /** 动作：install / import / enable / disable / remove 等。 */
  action: string
  /** 决策：confirmed / allowed_community / denied 等。 */
  decision: string
  /** 详情。 */
  detail: string
  /** 创建时间 ISO 字符串。 */
  createdAt: string
}

/** 任务计划步骤状态：待处理 / 进行中 / 已完成。 */
export type PlanStepStatus = 'pending' | 'in_progress' | 'completed'

/** 任务计划阶段：plan 规划中等待用户确认 / execute 执行中。 */
export type TodoPhase = 'plan' | 'execute'

/** 一条任务计划步骤（由会话级 Todo/Plan 工具持久化后映射而来）。 */
export interface PlanStepItem {
  /** 待办项 ID（历史 5D 事件可能没有）。 */
  id?: string
  /** 步骤描述（中文短句）。 */
  step: string
  /** 当前状态。 */
  status: PlanStepStatus
  /** 完成说明或理由（完成项时必填，历史事件可能没有）。 */
  note?: string
}

/** 定时任务触发方式（阶段 8）：单次 / 固定间隔 / 每天 / 每周。 */
export type ScheduledTaskScheduleKind = 'once' | 'interval' | 'daily' | 'weekly'

/** 定时任务运行状态（阶段 8）：空闲 / 运行中 / 成功 / 失败 / 已取消。 */
export type ScheduledTaskStatus = 'idle' | 'running' | 'success' | 'error' | 'cancelled'

/** 定时任务视图（阶段 8：按租户 + 用户隔离，持久化在本地 SQLite）。 */
export interface ScheduledTaskView {
  /** 任务 ID。 */
  id: string
  /** 任务名称。 */
  name: string
  /** 触发后发送给 Agent 的提示词。 */
  prompt: string
  /** 触发方式。 */
  scheduleKind: ScheduledTaskScheduleKind
  /** 触发表达式：once 为本地时间 ISO，interval 为分钟数，daily 为 HH:mm，weekly 为 周几(1-7)+HH:mm。 */
  scheduleExpr: string
  /** 下次运行时间 ISO 字符串，空串表示不再自动触发。 */
  nextRunAt: string
  /** 模型配置 ID。 */
  profileId: string
  /** Agent 工作模式。 */
  mode: AgentMode
  /** 权限模式。 */
  permissionMode: PermissionMode
  /** 可选项目 ID，空串表示普通会话。 */
  projectId: string
  /** 是否启用自动调度。 */
  enabled: boolean
  /** 最近一次运行状态。 */
  status: ScheduledTaskStatus
  /** 最近一次运行时间 ISO 字符串。 */
  lastRunAt: string
  /** 最近一次错误信息。 */
  lastError: string
  /** 最近一次运行创建的会话 ID。 */
  lastConversationId: string
  /** 最近一次运行结果摘要。 */
  lastResult: string
  /** 累计运行次数。 */
  runCount: number
  /** 创建时间。 */
  createdAt: string
  /** 更新时间。 */
  updatedAt: string
}

/** 定时任务单次运行记录视图（阶段 8）。 */
export interface ScheduledTaskRunView {
  /** 运行记录 ID。 */
  id: string
  /** 所属任务 ID。 */
  taskId: string
  /** 运行状态：success / error。 */
  status: 'success' | 'error'
  /** 本次运行创建的会话 ID。 */
  conversationId: string
  /** 开始时间。 */
  startedAt: string
  /** 结束时间。 */
  finishedAt: string
  /** 耗时毫秒。 */
  durationMs: number
  /** 结果摘要。 */
  result: string
  /** 错误信息。 */
  error: string
  /** 创建时间。 */
  createdAt: string
}

/** 保存定时任务输入。 */
export interface ScheduledTaskSaveInput {
  /** 编辑时传任务 ID，新建不传。 */
  id?: string
  /** 任务名称。 */
  name: string
  /** 提示词。 */
  prompt: string
  /** 触发方式。 */
  scheduleKind: ScheduledTaskScheduleKind
  /** 触发表达式。 */
  scheduleExpr: string
  /** 模型配置 ID。 */
  profileId: string
  /** Agent 工作模式。 */
  mode?: AgentMode
  /** 权限模式。 */
  permissionMode?: PermissionMode
  /** 可选项目 ID。 */
  projectId?: string
  /** 是否启用。 */
  enabled?: boolean
}

/** 定时任务列表返回结构。 */
export interface ScheduledTaskListResult {
  /** 是否成功。 */
  ok: boolean
  /** 错误或提示文案。 */
  message?: string
  /** 任务列表。 */
  tasks: ScheduledTaskView[]
  /** 保存成功时回传任务。 */
  task?: ScheduledTaskView
}

/** 定时任务运行历史返回结构。 */
export interface ScheduledTaskRunsResult {
  /** 是否成功。 */
  ok: boolean
  /** 错误或提示文案。 */
  message?: string
  /** 运行历史列表。 */
  runs: ScheduledTaskRunView[]
}

/** 主进程推给渲染层的流式事件。 */
/** Agent 单轮运行状态。 */
export type AgentRunStatusKind = 'running' | 'completed' | 'error' | 'aborted'

/** 持久化的 Agent 单轮执行记录（events 为去除 token 增量后的结构化事件流）。 */
/** 阶段 18B：Trace 整体运行状态（与 agent run 对齐，另含运行中）。 */
export type AgentTraceStatus = 'running' | 'completed' | 'error' | 'aborted'
/** 阶段 18B：Span 类型（对应 OpenTelemetry SpanKind 的业务化映射）。 */
export type AgentTraceSpanKind = 'agent' | 'model' | 'tool' | 'permission' | 'compaction' | 'reasoning'
/** 阶段 18B：Span 结束状态。 */
export type AgentTraceSpanStatus = 'unset' | 'ok' | 'error'
/** 阶段 18B：单个 Span 视图（时间使用 ISO 字符串，便于界面展示和 OTLP 导出）。 */
export interface AgentTraceSpanView {
  /** Span 唯一 ID。 */
  id: string
  /** 所属 Trace ID。 */
  traceId: string
  /** 父 Span ID，根 Span 为空串。 */
  parentSpanId: string
  /** Span 名称，例如 model.generate / tool.read_file。 */
  name: string
  /** Span 类型。 */
  kind: AgentTraceSpanKind
  /** 结束状态。 */
  status: AgentTraceSpanStatus
  /** 开始时间 ISO。 */
  startedAt: string
  /** 结束时间 ISO，未结束为空串。 */
  endedAt: string
  /** 耗时毫秒。 */
  durationMs: number
  /** 结构化属性（已裁剪）。 */
  attributes: Record<string, unknown>
  /** 错误摘要。 */
  error: string
}
/** 阶段 18B：Trace 详情（含全部 Span）。 */
export interface AgentTraceDetail {
  /** Trace 唯一 ID。 */
  traceId: string
  /** 所属会话 ID。 */
  conversationId: string
  /** 对应助手消息 ID。 */
  messageId: string
  /** 运行状态。 */
  status: AgentTraceStatus
  /** 开始时间 ISO。 */
  startedAt: string
  /** 结束时间 ISO。 */
  endedAt: string
  /** 总耗时毫秒。 */
  durationMs: number
  /** Span 总数。 */
  spanCount: number
  /** 失败 Span 数。 */
  errorSpanCount: number
  /** 根属性。 */
  attributes: Record<string, unknown>
  /** 全部 Span，按开始时间顺序（根 Span 在首位）。 */
  spans: AgentTraceSpanView[]
}
/** 阶段 18B：Trace 列表条目（不含 Span 明细）。 */
export interface AgentTraceSummary {
  /** Trace 唯一 ID。 */
  traceId: string
  /** 所属会话 ID。 */
  conversationId: string
  /** 对应助手消息 ID。 */
  messageId: string
  /** 运行状态。 */
  status: AgentTraceStatus
  /** 开始时间 ISO。 */
  startedAt: string
  /** 结束时间 ISO。 */
  endedAt: string
  /** 总耗时毫秒。 */
  durationMs: number
  /** Span 总数。 */
  spanCount: number
  /** 失败 Span 数。 */
  errorSpanCount: number
  /** 根属性（模型、智能体等）。 */
  attributes: Record<string, unknown>
}
/** 阶段 18B：Trace 列表查询结果。 */
export interface AgentTraceListResult {
  /** 是否成功。 */
  ok: boolean
  /** 可读错误。 */
  message?: string
  /** Trace 摘要列表（按时间倒序）。 */
  traces: AgentTraceSummary[]
}

export interface AgentRunRecordView {
  /** 记录 ID。 */
  id: string
  /** 对应的助手消息 ID。 */
  messageId: string
  /** 所属会话 ID。 */
  conversationId: string
  /** 运行状态。 */
  status: AgentRunStatusKind
  /** 开始时间 ISO 字符串。 */
  startedAt: string
  /** 总耗时毫秒。 */
  durationMs: number
  /** 结构化事件流，供界面还原思考与执行链。 */
  events: ChatAgentEvent[]
}

/** 会话内产物文件类别（用于消息流内直接预览/点开）。 */
export type MessageArtifactKind = 'image' | 'text' | 'pdf' | 'office' | 'other'

/** 会话内产物引用：Agent 工具生成的工作区文件，在消息流内直接展示卡片。 */
export interface MessageArtifactView {
  /** 相对工作区根目录的路径（统一用 / 分隔）。 */
  relativePath: string
  /** 文件名。 */
  name: string
  /** 产物类别，决定卡片展示方式。 */
  kind: MessageArtifactKind
  /** 字节大小（可缺省）。 */
  size?: number
  /** 生成该产物的工具名。 */
  source?: string
}

/** 阶段 32：对话摘要面板——本次会话引用过的长期记忆。 */
export interface ConversationOverviewMemory {
  /** 记忆 ID */
  id: string
  /** 记忆正文 */
  content: string
  /** 标签列表 */
  tags: string[]
  /** 引用方式：recall=提示词召回 / search=工具检索 / save=工具保存 */
  source: 'recall' | 'search' | 'save'
  /** 首次引用时间 ISO 字符串 */
  createdAt: string
}

/** 阶段 32：对话摘要面板——本会话后台命令会话（来自前台后台会话管理器）。 */
export interface ConversationOverviewBackgroundShell {
  /** 后台会话 ID */
  sessionId: string
  /** 截断后的命令文本 */
  command: string
  /** 相对工作区的工作目录 */
  relativeCwd: string
  /** 当前状态 */
  status: 'running' | 'exited' | 'killed' | 'timed_out' | 'failed'
  /** 执行后端：宿主机 shell、隔离容器或系统原生沙箱 */
  backend: 'host' | 'container' | 'native'
  /** 启动时间 ISO 字符串 */
  startedAt: string
  /** 退出码（运行中或未知为 null） */
  exitCode: number | null
}

/** 阶段 32：对话摘要面板——本会话后台子 Agent 任务。 */
export interface ConversationOverviewBackgroundSubagent {
  /** 子 Agent 运行 ID */
  runId: string
  /** 子 Agent 定义名（空为默认只读） */
  agent: string
  /** 任务摘要 */
  task: string
  /** 运行状态 */
  status: 'running' | 'completed' | 'failed' | 'interrupted'
  /** 已完成/失败时的结论摘要 */
  result: string
  /** 创建时间 ISO 字符串 */
  createdAt: string
}

/** 阶段 32：对话摘要面板——本会话当前任务计划（只读展示）。 */
export interface ConversationOverviewPlan {
  /** 计划阶段：plan 规划等待确认 / execute 执行中；无记录为 null */
  phase: TodoPhase | null
  /** 待办步骤清单 */
  items: Array<{
    /** 待办项 ID */
    id: string
    /** 步骤描述 */
    step: string
    /** 步骤状态 */
    status: PlanStepStatus
    /** 完成说明 */
    note: string
  }>
}

/** 阶段 32：对话摘要面板聚合结果（前端侧栏一次请求拿到全部分区数据）。 */
export interface ConversationOverviewResult {
  /** 是否成功 */
  ok: boolean
  /** 失败提示 */
  message?: string
  /** 会话 ID */
  conversationId?: string
  /** 相关记忆：本次会话提示词召回/工具检索/工具保存过的长期记忆 */
  memories: ConversationOverviewMemory[]
  /** 对话产物：本会话消息引用过且仍存在的产物文件（按最近生成倒序） */
  artifacts: MessageArtifactView[]
  /** 对话资源：本会话用户上传的附件（按最近上传倒序去重） */
  resources: ChatAttachmentView[]
  /** 后台任务：本会话后台子 Agent 运行记录 */
  backgroundSubagents: ConversationOverviewBackgroundSubagent[]
  /** 后台任务：当前会话工作区的后台命令会话 */
  backgroundShells: ConversationOverviewBackgroundShell[]
  /** 任务规划：本会话最近的任务计划，没有则为 null */
  plan: ConversationOverviewPlan | null
}

export type ChatAgentEvent = (
  | { type: 'start'; messageId: string; conversationId?: string; startedAt?: string }
  // 当前状态文案（不包含步数比例，避免把循环上限误当任务进度）
  | { type: 'progress'; label: string }
  // 模型原始思考内容（一轮分析产出一条，原样展示上游推理文本）
  | { type: 'reasoning'; text: string }
  // 任务计划更新（仅复杂任务显式创建/更新待办时产生，phase 表示当前 Plan/Execute 阶段）
  | { type: 'plan'; items: PlanStepItem[]; phase?: TodoPhase; explanation?: string }
  | { type: 'token'; text: string }
  | { type: 'tool_call'; callId: string; toolName: string; args: unknown }
  | { type: 'tool_result'; callId: string; toolName: string; result: unknown; ok: boolean; durationMs?: number }
  | {
      type: 'permission_request'
      callId: string
      toolName: string
      summary: string
      /** 确认类型：普通工具确认 / 工作区越界授权 / 子 Agent 改动合并审批。 */
      kind?: 'tool' | 'workspace' | 'subagent_merge'
      /** 越界授权时为被请求访问的工作区外绝对路径（多个用顿号连接）。 */
      targetPath?: string
      /** 是否提供「始终允许」选项（仅工作区越界授权或工具规则授权时为 true）。 */
      allowAlways?: boolean
      /** 阶段 16D：写子 Agent 改动合并审批时附带的 diff 预览。 */
      diff?: SubagentMergeDiffView
    }
  // 阶段 34：终态事件由主进程补齐 token 用量、模型名与完成时间，聊天页底部展示与用量记账共用同一份数据
  | {
      type: 'done'
      messageId: string
      durationMs?: number
      aborted?: boolean
      /** 本轮 token 用量（真实优先，缺失时主进程按与用量日志一致的口径估算补齐） */
      usage?: { promptTokens: number; completionTokens: number; totalTokens?: number; costUsd?: number }
      /** 本轮使用的模型名（模型 ID） */
      modelName?: string
      /** 本轮完成时间 ISO 字符串 */
      finishedAt?: string
      /** 阶段 35：计费来源与可确定的费用；有 cost 显示金额，否则聊天页显示输入 / 输出 = 合计 token */
      billing?: {
        source: 'cloud-gateway' | 'byok'
        /** 上游返回的真实费用（官方接口精确返回，用于主展示行）。 */
        cost?: { amount: number; currency: string }
        /** 阶段 41：按模型配置单价与 token 数估算的参考费用（仅自有 Key / 中转站，仅悬停显示，不参与扣费）。 */
        estimated?: EstimatedTokenCost
      }
    }
  | { type: 'error'; code: string; message: string; durationMs?: number; modelName?: string; finishedAt?: string }
  // 阶段 19D：本次运行新生成的产物文件引用，供消息流内直接展示与预览
  | { type: 'artifact'; items: MessageArtifactView[] }
  // 阶段 22：运行中用户引导已在安全边界注入模型上下文（assistantMessageId 为续写段新助手消息 ID）
  | {
      type: 'steer_injected'
      steerId: string
      text: string
      assistantMessageId?: string
      startedAt?: string
    }
  // 阶段 33：本回合路由决策（含显式/通用/接管/委派/降级与可读原因）
  | {
      type: 'route'
      decision: 'explicit' | 'general' | 'handoff' | 'delegate' | 'fallback' | 'correction'
      agentId?: string
      agentName?: string
      confidence?: number
      reason?: string
      mode?: string
      routerKind?: string
    }
  // 阶段 33：会话控制权已交接给专家（source=auto 自动匹配 / manual 手动切换）
  | {
      type: 'handoff'
      agentId: string
      agentName: string
      source: 'auto' | 'manual'
      reason?: string
    }
  // 阶段 33：Lead 发起一次专家委派（时间线显示“专家协作”卡片）
  | {
      type: 'delegation_start'
      delegationId: string
      agentId: string
      agentName: string
      task: string
      index?: number
    }
  // 阶段 33：专家委派结束（成功/失败/超时/取消）
  | {
      type: 'delegation_done'
      delegationId: string
      agentId: string
      agentName: string
      status: 'completed' | 'failed' | 'timeout' | 'cancelled' | 'interrupted'
      summary?: string
      error?: string
      durationMs?: number
      promptTokens?: number
      completionTokens?: number
    }
) & {
  /** 阶段 21N：事件所属会话 ID，主进程统一补齐，渲染层按会话路由到对应消息线程 */
  conversationId?: string
}

/** 写子 Agent 单个变更文件摘要（阶段 16D 合并审批展示用）。 */
export interface SubagentMergeFileView {
  /** 相对主工作区的路径（统一 / 分隔） */
  path: string
  /** 变更类型 */
  kind: 'added' | 'modified' | 'deleted'
  /** 新增行数 */
  additions: number
  /** 删除行数 */
  deletions: number
  /** 是否为二进制或过大未生成逐行 diff */
  binary?: boolean
}

/** 写子 Agent 改动合并审批的 diff 视图。 */
export interface SubagentMergeDiffView {
  /** 变更文件清单（受配置上限截断） */
  files: SubagentMergeFileView[]
  /** 统一 diff 文本预览（可能被最大字符数截断） */
  patch: string
  /** 是否因长度或文件数上限截断 */
  truncated: boolean
}

/** 登录请求参数，账号统一使用邮箱（后端保留兼容旧手机号账号）。 */
export interface LoginInput {
  /** 登录账号：邮箱。 */
  account: string
  /** 登录密码。 */
  password: string
  /** 当前设备名，可选，用于设备管理。 */
  deviceName?: string
}

/** 阶段 28：验证码登录请求参数（邮箱 + 6 位验证码）。 */
export interface LoginCodeInput {
  /** 注册邮箱。 */
  email: string
  /** 6 位邮箱验证码。 */
  code: string
  /** 当前设备名，可选，用于设备管理。 */
  deviceName?: string
}

/** 阶段 28：忘记密码/重置密码 IPC 统一返回。 */
export interface PasswordResetResult {
  /** 是否成功。 */
  ok: boolean
  /** 云端返回的提示文案或错误原因。 */
  message?: string
}

// 阶段 21L：自助注册已关闭，移除 RegisterInput（账号由平台管理员/客户管理员创建）

/** 阶段 21B：账号可访问的租户成员关系（切换器单一数据来源，与云端 MembershipView 同构）。 */
export interface TenantMembershipView {
  /** 租户 ID。 */
  tenantId: string
  /** 租户显示名。 */
  tenantName: string
  /** 该租户内角色：管理员 / 用户。 */
  role: string
  /** 关系状态：pending = 待接受邀请，active = 已加入。 */
  status: string
  /** 成员关系记录 ID（接受邀请时用）。 */
  membershipId: string
}

/** 登录成功后给渲染层的会话信息，不含令牌明文。 */
export interface SessionView {
  /** 租户 ID。 */
  tenantId: string
  /** 租户名称，供侧栏账号菜单、聊天页等统一展示。 */
  tenantName: string
  /** 用户 ID。 */
  userId: string
  /** 用户显示名。 */
  name: string
  /** 当前角色名：管理员 / 用户，仅用于界面门控。 */
  role?: string
  /** 当前权限点列表，仅用于界面门控，接口仍由后端强校验。 */
  permissions?: string[]
  /** 本地头像 dataUrl，没设置过为 null；侧栏与设置页共用同一份头像。 */
  avatarDataUrl: string | null
  /** 阶段 21B：账号可访问的租户列表（含待接受邀请），旧会话文件可缺省。 */
  memberships?: TenantMembershipView[]
}

/** 当前用户资料：昵称走云端，头像本阶段存本机。 */
export interface UserProfileView {
  /** 用户 ID。 */
  userId: string
  /** 租户 ID。 */
  tenantId: string
  /** 租户名称，与登录会话同源。 */
  tenantName: string
  /** 显示名（昵称）。 */
  name: string
  /** 登录账号：手机号或邮箱。 */
  account: string
  /** 是否以邮箱注册。 */
  hasEmail: boolean
  /** 当前角色名：管理员 / 用户 */
  role?: string
  /** 当前权限点列表，与登录会话同源 */
  permissions?: string[]
  /** 头像 dataUrl，没设置过为 null。 */
  avatarDataUrl: string | null
}

/** 更新个人资料的入参。 */
export interface UpdateProfileInput {
  /** 新显示名。 */
  name: string
  /** 新头像 dataUrl，null 表示不更换或清空。 */
  avatarDataUrl?: string | null
}

/** 模型服务商账户余额查询结果：只对支持 API Key 查余额的厂商返回 supported=true。 */
export interface ProviderBalanceView {
  /** 当前模型厂商是否支持通过 API Key 查询余额（中转站/本地模型等为 false）。 */
  supported: boolean
  /** 本次查询是否成功。 */
  ok: boolean
  /** 币种：CNY / USD 等。 */
  currency?: string
  /** 可用余额数值。 */
  amount?: number
  /** 失败或不可查询的原因。 */
  message?: string
}

/** 登录、恢复会话、登出的统一返回。 */
export interface AuthResult {
  /** 是否成功。 */
  ok: boolean
  /** 失败时的提示文案。 */
  message?: string
  /** 成功时的会话信息。 */
  session?: SessionView
}

/** 阶段 32 修复：主进程在会话失效（刷新令牌过期/账号停用）时推送给渲染层的事件负载。 */
export interface AuthSessionExpiredEvent {
  /** 给用户看的重新登录提示文案。 */
  message: string
}

/** 阶段 61：主进程后台校准会话（云端昵称/租户名/角色权限更新）后推送给渲染层的事件负载。 */
export interface AuthSessionUpdatedEvent {
  /** 最新的脱敏会话视图，与 auth:restore 返回的 session 同构。 */
  session: SessionView
}

/** 管理员云端模型渠道视图（对应云端 /llm/channels）。 */
export interface CloudLlmChannelView {
  /** 渠道 ID */
  id: string
  /** 所属租户；平台托管为 null */
  tenant_id: string | null
  /** 可见范围：platform / tenant */
  scope: 'platform' | 'tenant' | string
  /** 渠道名称 */
  name: string
  /** 供应商类型 */
  provider: string
  /** OpenAI 兼容根地址 */
  base_url: string
  /** 是否已保存 API Key */
  has_api_key: boolean
  /** 支持的模型 ID 列表 */
  models: string[]
  /** 权重，越大越优先 */
  weight: number
  /** 状态：active / disabled */
  status: 'active' | 'disabled' | string
  /** 创建时间 */
  created_at: string
  /** 更新时间 */
  updated_at: string
}

/** 管理员保存云端模型渠道的入参：id 有值表示编辑，无值表示新增。 */
export interface CloudLlmChannelSaveInput {
  /** 编辑时传渠道 ID */
  id?: string
  /** 渠道名称 */
  name: string
  /** 供应商类型 */
  provider: string
  /** OpenAI 兼容根地址 */
  base_url: string
  /** 上游 API Key；编辑时留空表示不修改 */
  api_key: string
  /** 是否清空已保存的 API Key */
  clear_api_key?: boolean
  /** 支持的模型 ID 列表 */
  models: string[]
  /** 权重 */
  weight: number
  /** 状态 */
  status: 'active' | 'disabled'
}

/** 管理员云端模型配置视图（试用额度）。 */
export interface CloudLlmSettingsView {
  /** 当前租户 ID */
  tenant_id: string
  /** 当前生效试用额度 */
  trial_token_quota: number
  /** 云端环境默认试用额度 */
  default_trial_token_quota: number
  /** 是否管理员手动覆盖 */
  is_custom: boolean
}

/** 管理员云端模型渠道列表返回。 */
export interface AdminLlmChannelsResult {
  /** 是否成功 */
  ok: boolean
  /** 提示信息 */
  message: string
  /** 渠道列表 */
  channels: CloudLlmChannelView[]
}

/** 管理员保存云端模型渠道返回。 */
export interface AdminLlmChannelResult {
  /** 是否成功 */
  ok: boolean
  /** 提示信息 */
  message: string
  /** 保存后的渠道 */
  channel?: CloudLlmChannelView
}

/** 管理员云端模型配置返回。 */
export interface AdminLlmSettingsResult {
  /** 是否成功 */
  ok: boolean
  /** 提示信息 */
  message: string
  /** 配置数据 */
  settings?: CloudLlmSettingsView
}

/** 管理员通用操作结果。 */
export interface AdminLlmActionResult {
  /** 是否成功 */
  ok: boolean
  /** 提示信息 */
  message: string
}

/** 管理员自动拉取上游模型列表的入参。 */
export interface CloudLlmDiscoverModelsInput {
  /** OpenAI 兼容根地址 */
  base_url: string
  /** 本次临时填写的 API Key；编辑时留空可复用渠道已保存的 Key */
  api_key?: string
  /** 编辑已有渠道时传渠道 ID */
  channel_id?: string
}

/** 管理员自动拉取上游模型列表的返回。 */
export interface AdminLlmDiscoverModelsResult {
  /** 是否成功 */
  ok: boolean
  /** 提示信息 */
  message: string
  /** 解析出的模型 ID 列表 */
  models: string[]
  /** 实际请求的 /models 地址 */
  endpoint?: string
}

/** 阶段 21G：客户租户视图（平台管理员「客户管理」列表项，与云端 TenantView 同构）。 */
export interface CustomerTenantView {
  /** 租户 ID。 */
  id: string
  /** 公司名。 */
  name: string
  /** 内部 slug。 */
  slug: string
  /** 状态：active / trial / suspended。 */
  status: string
  /** 套餐。 */
  plan: string
  /** 是否平台方租户（客户列表恒为 false）。 */
  isPlatform: boolean
  /** 商务联系人。 */
  contactName: string | null
  contactPhone: string | null
  /** 开通时间。 */
  createdAt: string
  /** 阶段 80：软删除时间（为空/null 表示未删除；已删除客户默认隐藏，可恢复）。 */
  deletedAt: string | null
}

/** 阶段 21G：平台管理员开客户的入参。 */
export interface CreateCustomerInput {
  /** 客户公司名。 */
  tenantName: string
  /** 商务联系人（可空）。 */
  contactName?: string
  contactPhone?: string
  /** 客户管理员登录账号（手机号或邮箱）。 */
  adminAccount: string
  /** 客户管理员显示名（可空）。 */
  adminName?: string
  /** 初始密码（可空，不填自动生成并一次性返回）。 */
  adminPassword?: string
  /** 租户初始状态：active / trial。 */
  status?: string
}

/** 阶段 21G：开客户成功返回（含一次性初始密码，只展示一次）。 */
export interface CreateCustomerResult {
  /** 新租户信息。 */
  tenant: CustomerTenantView
  /** 客户管理员账号。 */
  adminAccount: string
  /** 客户管理员显示名。 */
  adminName: string
  /** 初始密码（一次性返回，云端不存明文）。 */
  adminPassword: string
  /** 阶段 28：开通通知邮件是否已自动发送到管理员邮箱。 */
  emailSent?: boolean
  /** 阶段 28：邮件发送失败原因（空表示成功或未尝试）。 */
  emailError?: string
}

/** 阶段 21G：平台内部账号视图。 */
export interface PlatformAccountView {
  /** 用户 ID。 */
  userId: string
  /** 登录账号（手机号或邮箱）。 */
  account: string
  /** 显示名。 */
  name: string
  /** 平台租户内角色：管理员 / 开发者 / 用户。 */
  role: string
  /** 账号状态。 */
  status: string
  /** 创建时间。 */
  createdAt: string
  /** 阶段 80：软删除时间（为空/null 表示未删除；已删除账号默认隐藏，可恢复）。 */
  deletedAt: string | null
}

/** 阶段 21G：建平台内部账号入参。 */
export interface CreatePlatformAccountInput {
  /** 登录账号（手机号或邮箱）。 */
  account: string
  /** 显示名（可空）。 */
  name?: string
  /** 角色：管理员 / 开发者。 */
  role: string
  /** 初始密码（可空，不填自动生成并一次性返回）。 */
  password?: string
}

/** 阶段 21G：建平台账号成功返回（含一次性初始密码）。 */
export interface CreatePlatformAccountResult {
  /** 新账号信息。 */
  account: PlatformAccountView
  /** 初始密码（一次性返回）。 */
  password: string
  /** 阶段 28：开通通知邮件是否已自动发送到账号邮箱。 */
  emailSent?: boolean
  /** 阶段 28：邮件发送失败原因（空表示成功或未尝试）。 */
  emailError?: string
}

/** 阶段 21G：组织管理接口通用返回（与 adminLlm 系列结果风格一致）。 */
export interface OrgActionResult {
  /** 是否成功。 */
  ok: boolean
  /** 提示信息。 */
  message: string
}

/** 阶段 21G：客户列表返回。 */
export interface CustomerListResult {
  /** 是否成功。 */
  ok: boolean
  /** 提示信息。 */
  message: string
  /** 客户租户列表。 */
  customers: CustomerTenantView[]
}

/** 阶段 21G：平台账号列表返回。 */
export interface PlatformAccountListResult {
  /** 是否成功。 */
  ok: boolean
  /** 提示信息。 */
  message: string
  /** 平台内部账号列表。 */
  accounts: PlatformAccountView[]
}

/** 阶段 21G：开客户操作返回（成功时带一次性初始密码）。 */
export interface CreateCustomerActionResult extends OrgActionResult {
  /** 成功时的新租户与初始密码。 */
  result?: CreateCustomerResult
}

/** 阶段 21G：建平台账号操作返回（成功时带一次性初始密码）。 */
export interface CreatePlatformAccountActionResult extends OrgActionResult {
  /** 成功时的账号与初始密码。 */
  result?: CreatePlatformAccountResult
}

/** 阶段 21T：平台云端网关试用 Token 账本汇总（按登录账号独立，不是模型厂商现金余额）。 */
export interface PlatformUsageSummary {
  /** 是否成功拿到云端余额。 */
  ok: boolean
  /** 失败提示（云端不可达、未登录等）。 */
  message?: string
  /** 平台试用 Token 剩余余额（token 数，不是现金）。 */
  balance?: number
  /** 累计发放 + 退回的试用 Token。 */
  granted?: number
  /** 云端网关累计消耗的 Token。 */
  consumed?: number
  /** 本地遗留待归档条数（BYOK 直连记录不会上报云端）。 */
  pending?: number
}
/** 阶段 27：当前账号额度流水记录（含管理员发放批次信息）。 */
export interface PlatformUsageLedgerRecord {
  /** 流水 ID */
  id: string
  /** 类型：grant / consume / refund */
  type: string
  /** 数量 */
  amount: number
  /** 计量维度 */
  meter: string
  /** 关联业务 ID */
  refId?: string | null
  /** 附加元数据（管理员发放批次、原因等） */
  meta?: Record<string, unknown> | null
  /** 创建时间 */
  createdAt: string
}

/** 阶段 27：Token 发放可选租户。 */
export interface TokenGrantTenantView {
  id: string
  name: string
  userCount: number
}

/** 阶段 27：Token 发放可选用户。 */
export interface TokenGrantUserView {
  id: string
  name: string
  account: string
  tenantId: string
  tenantName: string
  status: string
}

/** 阶段 27：Token 发放对象选择数据。 */
export interface TokenGrantRecipientsView {
  ok: boolean
  message?: string
  tenants: TokenGrantTenantView[]
  users: TokenGrantUserView[]
}

/** 阶段 27：Token 发放请求。 */
export interface TokenGrantRequest {
  scope: 'all' | 'tenant' | 'user'
  tenantId?: string
  userId?: string
  amount: number
  reason: string
}

/** 阶段 27：Token 发放结果。 */
export interface TokenGrantResult {
  ok: boolean
  message: string
  batchId?: string
  scope?: string
  scopeLabel?: string
  amountPerUser?: number
  recipientCount?: number
  totalAmount?: number
}

/** 阶段 27：Token 发放批次历史。 */
export interface TokenGrantBatchView {
  id: string
  grantedByName: string
  scope: string
  scopeLabel: string
  amountPerUser: number
  recipientCount: number
  totalAmount: number
  reason: string
  createdAt: string
}

/** 阶段 27：Token 发放历史返回。 */
export interface TokenGrantHistoryResult {
  ok: boolean
  message?: string
  items: TokenGrantBatchView[]
}

/** 阶段 27：官方公告视图。 */
export interface AnnouncementView {
  id: string
  title: string
  content: string
  level: 'normal' | 'important' | 'warning' | string
  audienceType?: string
  audienceLabel?: string
  pinned: boolean
  showOnLogin: boolean
  publisherName?: string
  publishedAt?: string | null
  expiresAt?: string | null
  read: boolean
  readCount?: number
}

/** 阶段 27：个人通知视图。 */
export interface UserNotificationView {
  id: string
  kind: string
  title: string
  content: string
  read: boolean
  createdAt: string
}

/** 阶段 27：信息中心完整列表。 */
export interface NotificationCenterView {
  ok: boolean
  message?: string
  unreadCount: number
  announcements: AnnouncementView[]
  notifications: UserNotificationView[]
}

/** 阶段 27：登录未读公告汇总。 */
export interface NotificationSummaryView {
  ok: boolean
  message?: string
  unreadCount: number
  loginPopups: AnnouncementView[]
}

/** 阶段 27：官方公告发布/管理结果。 */
export interface AnnouncementAdminResult {
  ok: boolean
  message: string
  items?: AnnouncementView[]
  item?: AnnouncementView
}

/** 阶段 27：官方智能体能力视图。 */
export interface OfficialAgentCapability {
  itemType: 'mcp' | 'skill'
  itemId: string
  name: string
  publisher: string
  subscriptionType: string
  durationDays?: number | null
  totalCalls?: number | null
  subscribed: boolean
}

/** 阶段 27：普通用户只读官方智能体视图。 */
export interface OfficialAgentView {
  id: string
  name: string
  icon: string
  description: string
  promptPreview: string
  modelId: string
  modelName: string
  temperature: number
  capabilityNotes: string
  mcpCapabilities: OfficialAgentCapability[]
  skillCapabilities: OfficialAgentCapability[]
  ready: boolean
  missingCapabilities: string[]
  publisherName: string
  publishedAt?: string | null
  updatedAt?: string | null
}

/** 阶段 27：官方智能体列表返回。 */
export interface OfficialAgentListResult {
  ok: boolean
  message?: string
  items: OfficialAgentView[]
}

/** 阶段 27：官方智能体详情返回。 */
export interface OfficialAgentDetailResult {
  ok: boolean
  message?: string
  agent?: OfficialAgentView
}

/** 阶段 27：管理端官方智能体完整视图。 */
export interface OfficialAgentAdminView extends OfficialAgentView {
  systemPrompt: string
  mcpItemIds: string[]
  skillItemIds: string[]
  // 已失效的 MCP 引用 ID（源头官方条目已被删除，编辑时自动移除并提示）
  missingMcpItemIds?: string[]
  // 已失效的 Skill 引用 ID
  missingSkillItemIds?: string[]
  status: string
}

/** 阶段 27：官方智能体发布/编辑入参。 */
export interface OfficialAgentInput {
  id?: string
  name: string
  icon: string
  description: string
  systemPrompt: string
  modelId: string
  modelName: string
  temperature: number
  mcpItemIds: string[]
  skillItemIds: string[]
  capabilityNotes: string
  status: 'published' | 'offline'
}

/** 阶段 27：官方智能体管理结果。 */
export interface OfficialAgentAdminResult {
  ok: boolean
  message: string
  items?: OfficialAgentAdminView[]
  item?: OfficialAgentAdminView
}

/** 阶段 27：开始官方智能体会话结果（返回本机只读材质化配置 ID）。 */
export interface OfficialAgentStartResult {
  ok: boolean
  message: string
  localAgentId?: string
  agentName?: string
}
