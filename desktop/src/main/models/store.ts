import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  ModelProfileInput,
  ModelProfileView,
  ModelTestResult,
  ProviderKind,
  ReasoningEffort,
  TokenPriceCurrency
} from '@shared/models'
// 网关目录虚拟 ID 解析：gateway:scope:modelId 形式的目录模型不需要本地落盘
import { normalizeTokenPrice, parseGatewayProfileId, resolveProviderPresetId } from '@shared/models'
// 上下文窗口自动识别与压缩策略：保存与读取时统一规范化，避免多处各算一套
import {
  MAX_MESSAGE_TOKEN_BUDGET,
  MIN_MESSAGE_TOKEN_BUDGET,
  normalizeContextCompressionMode,
  resolveContextWindow
} from '../../shared/model-context'
// 上下文压缩方式类型复用共享定义
import type { ContextCompressionMode } from '../../shared/model-context'
import { decryptSecret, encryptSecret } from '../security/key-store'

/** 落盘格式：API Key 只保存 safeStorage 加密后的密文。 */
interface StoredModelProfile {
  /** 配置 ID。 */
  id: string
  /** 用户起的显示名。 */
  name: string
  /** 接口协议。 */
  provider: ProviderKind
  /** 用户在下拉框选择的提供商预设 ID（旧配置缺省时按协议与地址推断）。 */
  providerPresetId?: string
  /** API 根地址。 */
  baseUrl: string
  /** 真实模型 ID。 */
  modelId: string
  /** 加密后的 API Key。 */
  apiKeyEncrypted: string
  /** 上下文长度（最终解析值，兼容旧配置）。 */
  contextWindow: number | null
  /** 用户手动校正的上下文窗口；为空表示自动识别。 */
  contextWindowOverride?: number | null
  /** 用户设置的历史消息预算（token）；为空表示自动推导。 */
  contextBudget?: number | null
  /** 上下文压缩方式；旧配置缺省按智能摘要处理。 */
  contextCompressionMode?: ContextCompressionMode
  /** 是否支持工具调用。 */
  supportsTools: boolean
  /** 是否支持推理强度。 */
  supportsReasoning: boolean
  /** 默认推理强度。 */
  defaultReasoningEffort: ReasoningEffort
  /** 厂商真实推理档位，接口没返回时为空。 */
  reasoningLevels: string[] | null
  /** 阶段 41：输入 token 单价（每百万 tokens，可选；仅用于悬停预估费用）。 */
  inputPricePerMillion?: number | null
  /** 阶段 41：输出 token 单价（每百万 tokens，可选；仅用于悬停预估费用）。 */
  outputPricePerMillion?: number | null
  /** 阶段 41：单价币种，默认人民币。 */
  priceCurrency?: TokenPriceCurrency
  /** 创建时间。 */
  createdAt: string
  /** 更新时间。 */
  updatedAt: string
}

/** 本地模型配置文件结构。 */
interface ModelStoreFile {
  /** 文件格式版本，方便以后迁移。 */
  version: 1
  /** 默认模型 ID，未配置时为 null。 */
  defaultModelId: string | null
  /** 全部模型配置。 */
  profiles: StoredModelProfile[]
}

/** 模型配置归属：按「租户 + 用户」隔离，不同账号互不可见。 */
export interface ModelOwner {
  /** 租户 ID。 */
  tenantId: string
  /** 用户 ID。 */
  userId: string
}

/** 校验路径片段只含安全字符，防止会话数据里的异常值造成路径穿越。 */
function safeSegment(value: string): string {
  // 只允许字母、数字、下划线和连字符（UUID 与常规 ID 都满足）
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    // 不合法直接拒绝，避免读写到别的目录
    throw new Error('账号信息异常，请重新登录')
  }
  // 返回校验通过的原值
  return value
}

/** 配置文件路径：userData/tenants/<tenant_id>/users/<user_id>/models.json，按账号隔离，不放进项目目录。 */
function getStorePath(owner: ModelOwner): string {
  // 校验租户 ID 作为目录名安全
  const tenant = safeSegment(owner.tenantId)
  // 校验用户 ID 作为目录名安全
  const user = safeSegment(owner.userId)
  // 在用户数据目录下按租户、用户两级分目录存放
  return join(app.getPath('userData'), 'tenants', tenant, 'users', user, 'models.json')
}

/** 生成空配置。 */
function emptyStore(): ModelStoreFile {
  // 初始没有模型，也不设默认
  return { version: 1, defaultModelId: null, profiles: [] }
}

/** 读取指定账号的配置文件；文件不存在或损坏时返回空配置。 */
function readStore(owner: ModelOwner): ModelStoreFile {
  // 先拿到该账号的模型配置文件路径
  const filePath = getStorePath(owner)
  // 文件不存在说明还没添加过模型
  if (!existsSync(filePath)) return emptyStore()
  // 读取并解析失败时不要崩，回退成空配置
  try {
    // 读取 JSON 文本
    const raw = readFileSync(filePath, 'utf8')
    // 解析成对象
    const parsed = JSON.parse(raw) as Partial<ModelStoreFile>
    // 只接受数组形式的 profiles
    const profiles = Array.isArray(parsed.profiles) ? (parsed.profiles as StoredModelProfile[]) : []
    // 默认模型必须存在，否则改成第一个或 null
    const defaultModelId = profiles.some((item) => item.id === parsed.defaultModelId)
      ? (parsed.defaultModelId as string)
      : profiles[0]?.id ?? null
    // 返回规范后的结构
    return { version: 1, defaultModelId, profiles }
  } catch {
    // 文件坏掉时回退空配置，避免启动失败
    return emptyStore()
  }
}

/** 原子写入指定账号的配置文件：先写临时文件再改名，避免写一半损坏。 */
function writeStore(owner: ModelOwner, store: ModelStoreFile): void {
  // 拿到该账号的目标路径
  const filePath = getStorePath(owner)
  // 确保父目录存在
  mkdirSync(dirname(filePath), { recursive: true })
  // 临时文件放在同目录，保证可原子改名
  const tempPath = `${filePath}.tmp`
  // 格式化写入临时文件
  writeFileSync(tempPath, JSON.stringify(store, null, 2), 'utf8')
  // 用临时文件替换正式文件
  renameSync(tempPath, filePath)
}

/** 把存储记录转成渲染层可看的视图，去掉密文。 */
function toView(record: StoredModelProfile, defaultModelId: string | null): ModelProfileView {
  // 先判断有没有保存过 Key
  const hasApiKey = Boolean(record.apiKeyEncrypted)
  // 默认不展示提示
  let apiKeyHint = ''
  // 有 Key 时尝试解密后做脱敏提示
  if (hasApiKey) {
    // 解密失败时只显示「已保存」
    try {
      // 解密出明文
      const plain = decryptSecret(record.apiKeyEncrypted)
      // 长度足够时保留前 4 后 4 位
      apiKeyHint = plain.length >= 10 ? `${plain.slice(0, 4)}••••${plain.slice(-4)}` : '已保存'
    } catch {
      // 系统密钥变化或解密失败时给出保守提示
      apiKeyHint = '已保存'
    }
  }
  // 组装对外字段
  return {
    id: record.id,
    name: record.name,
    provider: record.provider,
    // 提供商预设：旧配置没有保存过时按协议与地址兜底推断，保证选择器按真实提供商分组
    providerPresetId: resolveProviderPresetId(record),
    baseUrl: record.baseUrl,
    modelId: record.modelId,
    hasApiKey,
    apiKeyHint,
    // 读取时兜底解析上下文窗口：手动校正优先，老配置仍兼容原 contextWindow，其余按型号自动识别
    contextWindow: resolveContextWindow(
      record.modelId,
      record.baseUrl,
      record.contextWindowOverride ?? record.contextWindow
    ),
    // 手动校正值原样返回，供设置页编辑时回填
    contextWindowOverride: record.contextWindowOverride ?? null,
    // 历史预算为空表示自动推导
    contextBudget: record.contextBudget ?? null,
    // 压缩方式缺省为智能摘要，兼容旧配置
    contextCompressionMode: normalizeContextCompressionMode(record.contextCompressionMode),
    supportsTools: record.supportsTools,
    supportsReasoning: record.supportsReasoning,
    defaultReasoningEffort: record.defaultReasoningEffort,
    reasoningLevels: record.reasoningLevels ?? null,
    isDefault: record.id === defaultModelId,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    // 阶段 41：单价原样返回给设置页回填与聊天悬停估算，旧配置缺省为空
    inputPricePerMillion: normalizeTokenPrice(record.inputPricePerMillion),
    outputPricePerMillion: normalizeTokenPrice(record.outputPricePerMillion),
    priceCurrency: record.priceCurrency === 'USD' ? 'USD' : 'CNY'
  }
}

/** 校验并规范化后的模型配置。 */
interface NormalizedModelInput {
  /** 显示名称。 */
  name: string
  /** 接口协议。 */
  provider: ProviderKind
  /** 校验后落盘的提供商预设 ID。 */
  providerPresetId: string
  /** 规范化后的 API 根地址。 */
  baseUrl: string
  /** 真实模型 ID。 */
  modelId: string
  /** 上下文长度，空为 null。 */
  contextWindow: number | null
  /** 手动校正的上下文窗口，空为 null。 */
  contextWindowOverride: number | null
  /** 历史消息预算，空为 null 表示自动推导。 */
  contextBudget: number | null
  /** 上下文压缩方式。 */
  contextCompressionMode: ContextCompressionMode
  /** 是否支持工具调用。 */
  supportsTools: boolean
  /** 是否支持推理强度。 */
  supportsReasoning: boolean
  /** 默认推理强度。 */
  defaultReasoningEffort: ReasoningEffort
  /** 厂商真实推理档位。 */
  reasoningLevels: string[] | null
  /** 阶段 41：输入 token 单价（每百万 tokens）。 */
  inputPricePerMillion: number | null
  /** 阶段 41：输出 token 单价（每百万 tokens）。 */
  outputPricePerMillion: number | null
  /** 阶段 41：单价币种。 */
  priceCurrency: TokenPriceCurrency
}

/** 校验并规范化用户提交的模型配置。 */
function normalizeInput(input: ModelProfileInput): NormalizedModelInput {
  // 名称必填
  const name = String(input.name ?? '').trim()
  // 模型 ID 必填
  const modelId = String(input.modelId ?? '').trim()
  // 地址去掉末尾斜杠，避免拼接出双斜杠
  const baseUrl = String(input.baseUrl ?? '').trim().replace(/\/+$/, '')
  // 名称为空直接报错
  if (!name) throw new Error('请填写模型名称')
  // 模型 ID 为空直接报错
  if (!modelId) throw new Error('请填写模型 ID')
  // 地址为空直接报错
  if (!baseUrl) throw new Error('请填写 API Base URL')
  // 校验地址必须是 http 或 https
  try {
    // 尝试构造 URL
    const parsed = new URL(baseUrl)
    // 只允许 http / https
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol')
  } catch {
    // 地址不合法时抛出中文提示
    throw new Error('API Base URL 格式不正确，需要以 http:// 或 https:// 开头')
  }
  // 上下文长度只接受正数或空；旧字段继续作为远程列表/历史值兜底
  const contextWindowHint =
    typeof input.contextWindow === 'number' && Number.isFinite(input.contextWindow) && input.contextWindow > 0
      ? Math.round(input.contextWindow)
      : null
  // 手动校正窗口只接受正数或空，供中转站虚标时覆盖自动识别
  const contextWindowOverride =
    typeof input.contextWindowOverride === 'number' && Number.isFinite(input.contextWindowOverride) && input.contextWindowOverride > 0
      ? Math.round(input.contextWindowOverride)
      : null
  // 最终上下文窗口：手动校正优先，其次远程列表值，最后按模型型号自动识别
  const contextWindow = resolveContextWindow(modelId, baseUrl, contextWindowOverride ?? contextWindowHint)
  // 历史预算只接受正数或空，保存前收敛到允许区间
  const contextBudget =
    typeof input.contextBudget === 'number' && Number.isFinite(input.contextBudget) && input.contextBudget > 0
      ? Math.max(MIN_MESSAGE_TOKEN_BUDGET, Math.min(Math.round(input.contextBudget), MAX_MESSAGE_TOKEN_BUDGET))
      : null
  // 压缩方式只接受三个合法值，非法或缺失按智能摘要处理
  const contextCompressionMode = normalizeContextCompressionMode(input.contextCompressionMode)
  // 推理强度只接受四档，其他回退 medium
  const allowed: ReasoningEffort[] = ['low', 'medium', 'high', 'max']
  const effort = allowed.includes(input.defaultReasoningEffort) ? input.defaultReasoningEffort : 'medium'
  // 厂商真实推理档位：只接受字符串数组，其他置空
  const reasoningLevels = Array.isArray(input.reasoningLevels)
    ? input.reasoningLevels.map((item) => String(item))
    : null
  // 阶段 41：输入单价只接受非负数，非法或留空置空
  const inputPricePerMillion = normalizeTokenPrice(input.inputPricePerMillion)
  // 阶段 41：输出单价只接受非负数，非法或留空置空
  const outputPricePerMillion = normalizeTokenPrice(input.outputPricePerMillion)
  // 阶段 41：币种只接受 CNY / USD，其余按人民币处理
  const priceCurrency: TokenPriceCurrency = input.priceCurrency === 'USD' ? 'USD' : 'CNY'
  // 返回规范化后的配置
  return {
    name,
    provider: input.provider,
    // 提供商预设：保存用户下拉框的选择，未传或非法时按协议与地址兜底推断
    providerPresetId: resolveProviderPresetId({
      providerPresetId: input.providerPresetId,
      provider: input.provider,
      baseUrl
    }),
    baseUrl,
    modelId,
    contextWindow,
    contextWindowOverride,
    contextBudget,
    contextCompressionMode,
    supportsTools: Boolean(input.supportsTools),
    supportsReasoning: Boolean(input.supportsReasoning),
    defaultReasoningEffort: effort,
    reasoningLevels,
    inputPricePerMillion,
    outputPricePerMillion,
    priceCurrency
  }
}

/** 列出指定账号的全部模型配置。 */
export function listModelProfiles(owner: ModelOwner): ModelProfileView[] {
  // 读取该账号的本地文件
  const store = readStore(owner)
  // 转成渲染层视图
  return store.profiles.map((item) => toView(item, store.defaultModelId))
}

/** 新建或更新指定账号的模型配置。 */
export function saveModelProfile(owner: ModelOwner, input: ModelProfileInput): ModelProfileView {
  // 读取该账号现有配置
  const store = readStore(owner)
  // 校验必填字段
  const normalized = normalizeInput(input)
  // 编辑已有记录时按 id 查找
  const existing = input.id ? store.profiles.find((item) => item.id === input.id) : undefined
  // 传入 id 但找不到时直接报错，防止偷偷新建
  if (input.id && !existing) throw new Error('要编辑的模型不存在，请刷新后重试')
  // 处理 API Key：新填了就重新加密
  let apiKeyEncrypted = existing?.apiKeyEncrypted ?? ''
  // 读取用户这次输入的 Key
  const incomingKey = String(input.apiKey ?? '').trim()
  // 有输入才更新密文
  if (incomingKey) {
    // 先加密，不把明文落盘
    const encrypted = encryptSecret(incomingKey)
    // 加密失败说明系统安全存储不可用
    if (!encrypted) throw new Error('系统安全存储不可用，暂时不能保存 API Key；本地模型可留空')
    // 更新密文
    apiKeyEncrypted = encrypted
  }
  // 当前时间
  const now = new Date().toISOString()
  // 组装存储记录
  const record: StoredModelProfile = {
    id: existing?.id ?? randomUUID(),
    ...normalized,
    apiKeyEncrypted,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  }
  // 有旧记录就替换，没有就追加
  if (existing) {
    // 按位置替换，保持列表顺序稳定
    store.profiles = store.profiles.map((item) => (item.id === existing.id ? record : item))
  } else {
    // 新建追加到末尾
    store.profiles.push(record)
  }
  // 还没有默认模型时，把新模型设为默认
  if (!store.defaultModelId || !store.profiles.some((item) => item.id === store.defaultModelId)) {
    // 新模型自动成为默认
    store.defaultModelId = record.id
  }
  // 写回该账号的配置文件
  writeStore(owner, store)
  // 返回脱敏后的配置
  return toView(record, store.defaultModelId)
}

/** 删除指定账号的模型配置，返回最新列表。 */
export function deleteModelProfile(owner: ModelOwner, id: string): ModelProfileView[] {
  // 读取该账号的配置
  const store = readStore(owner)
  // 过滤掉要删除的记录
  store.profiles = store.profiles.filter((item) => item.id !== id)
  // 如果删的是默认模型，改选第一个
  if (store.defaultModelId === id) {
    // 列表为空时默认模型变成 null
    store.defaultModelId = store.profiles[0]?.id ?? null
  }
  // 写回该账号的配置文件
  writeStore(owner, store)
  // 返回最新列表
  return store.profiles.map((item) => toView(item, store.defaultModelId))
}

/** 设置指定账号的默认模型，返回最新列表。 */
export function setDefaultModel(owner: ModelOwner, id: string): ModelProfileView[] {
  // 读取该账号的配置
  const store = readStore(owner)
  // 目标必须存在
  if (!store.profiles.some((item) => item.id === id)) throw new Error('模型不存在')
  // 更新默认模型
  store.defaultModelId = id
  // 写回该账号的配置文件
  writeStore(owner, store)
  // 返回最新列表
  return store.profiles.map((item) => toView(item, store.defaultModelId))
}

/** 内部使用：拿到指定账号里包含明文 Key 的模型配置，供 Agent 运行时调用模型。 */
export function getModelProfileSecret(
  owner: ModelOwner,
  id: string
): {
  profile: StoredModelProfile
  apiKey: string
} | null {
  // 读取该账号的配置
  const store = readStore(owner)
  // 找到目标
  const profile = store.profiles.find((item) => item.id === id)
  // 找不到返回 null
  if (!profile) return null
  // 解密 API Key，失败时返回空字符串
  let apiKey = ''
  // 有密文才解密
  if (profile.apiKeyEncrypted) {
    // 解密失败不抛出，由调用方决定是否允许空 Key
    try {
      // 解出明文
      apiKey = decryptSecret(profile.apiKeyEncrypted)
    } catch {
      // 解密失败时保持空 Key
      apiKey = ''
    }
  }
  // 返回配置和明文 Key
  return { profile, apiKey }
}

/**
 * 统一解析运行时模型配置：支持本地配置 ID 与网关目录虚拟 ID（gateway:scope:modelId）。
 * 虚拟 ID 返回内存构造的云端网关配置，apiKey 用传入的当前登录令牌，不读本地存储。
 * 本地配置直接复用 getModelProfileSecret；找不到返回 null。
 */
export function resolveProfileSecret(
  owner: ModelOwner,
  id: string,
  gatewayAccessToken: string
): {
  profile: StoredModelProfile
  apiKey: string
} | null {
  // 解析虚拟目录 ID
  const gateway = parseGatewayProfileId(id)
  // 是网关目录模型时构造内存配置
  if (gateway) {
    // 当前时间
    const now = new Date().toISOString()
    // 网关地址由调用方在 cloud-gateway 分支统一覆盖，这里给占位空串
    const profile: StoredModelProfile = {
      // 虚拟 ID 原样保留，便于 Trace 与计费关联
      id,
      // 显示名用模型 ID
      name: gateway.modelId,
      // 云端网关协议
      provider: 'cloud-gateway',
      // 地址占位，运行时由调用方覆盖为统一网关地址
      baseUrl: '',
      // 真实模型 ID
      modelId: gateway.modelId,
      // 不落盘 Key
      apiKeyEncrypted: '',
      // 上下文窗口运行时按型号统一解析
      contextWindow: null,
      // 不参与手动校正
      contextWindowOverride: null,
      // 历史预算自动推导
      contextBudget: null,
      // 压缩方式默认智能摘要
      contextCompressionMode: 'smart',
      // 目录模型默认支持工具与推理
      supportsTools: true,
      supportsReasoning: true,
      // 默认中档
      defaultReasoningEffort: 'medium',
      // 厂商真实档位运行时解析
      reasoningLevels: null,
      // 时间戳
      createdAt: now,
      updatedAt: now
    }
    // 返回内存配置与登录令牌
    return { profile, apiKey: gatewayAccessToken }
  }
  // 其余走本地配置
  return getModelProfileSecret(owner, id)
}

/** 校验模型配置 ID 是否合法：本地存在或网关目录虚拟 ID 格式正确。 */
export function isValidProfileId(owner: ModelOwner, id: string): boolean {
  // 网关目录虚拟 ID 格式合法即通过
  if (parseGatewayProfileId(id)) return true
  // 本地配置按存在性校验
  return listModelProfiles(owner).some((item) => item.id === id)
}

/** 测试模型服务连通性：请求各家的模型列表接口；编辑旧配置时只允许用当前账号已存的 Key。 */
export async function testModelConnection(
  owner: ModelOwner,
  input: ModelProfileInput
): Promise<ModelTestResult> {
  // 先校验表单
  let normalized: NormalizedModelInput
  // 校验失败直接返回错误提示，不抛异常
  try {
    // 复用保存前的字段校验
    normalized = normalizeInput(input)
  } catch (error) {
    // 返回用户看得懂的错误
    return { ok: false, message: error instanceof Error ? error.message : '配置不完整' }
  }
  // 解析 API Key：优先用表单里新填的
  let apiKey = String(input.apiKey ?? '').trim()
  // 编辑旧配置且没填新 Key 时，用当前账号已保存的密文
  if (!apiKey && input.id) {
    // 读取当前账号已保存配置（找不到会返回 null，不会跨账号取 Key）
    const saved = getModelProfileSecret(owner, input.id)
    // 有保存的 Key 就用
    apiKey = saved?.apiKey ?? ''
  }
  // 根据协议决定测试地址和请求头
  let url = `${normalized.baseUrl}/models`
  // 请求头先放通用项
  const headers: Record<string, string> = {}
  // 有 Key 时按协议放认证头
  if (normalized.provider === 'anthropic') {
    // Anthropic 用 x-api-key 和版本头
    if (apiKey) headers['x-api-key'] = apiKey
    // 指定 Anthropic API 版本
    headers['anthropic-version'] = '2023-06-01'
  } else if (normalized.provider === 'google') {
    // Gemini 把 Key 放查询参数
    url += `?key=${encodeURIComponent(apiKey)}`
  } else if (apiKey) {
    // OpenAI 和兼容接口用 Bearer Token
    headers.Authorization = `Bearer ${apiKey}`
  }
  // 发起请求，最多等 12 秒
  try {
    // fetch 带超时信号
    const response = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(12000)
    })
    // 非 2xx 视为失败
    if (!response.ok) {
      // 读取一段错误正文，方便定位
      const text = (await response.text()).slice(0, 200)
      // 返回失败提示
      return { ok: false, message: `连接失败（HTTP ${response.status}）${text ? `：${text}` : ''}` }
    }
    // 解析响应 JSON，拿模型数量
    const data = (await response.json().catch(() => ({}))) as { data?: unknown[]; models?: unknown[] }
    // 兼容 OpenAI 的 data 和 Gemini 的 models
    const count = data.data?.length ?? data.models?.length
    // 返回成功提示
    return {
      ok: true,
      message: typeof count === 'number' ? `连接成功，服务返回 ${count} 个模型` : '连接成功'
    }
  } catch (error) {
    // 超时单独提示
    if (error instanceof Error && error.name === 'TimeoutError') {
      // 返回超时原因
      return { ok: false, message: '连接超时，请检查地址和网络' }
    }
    // 其他网络错误直接展示原因
    return {
      ok: false,
      message: `连接失败：${error instanceof Error ? error.message : '未知错误'}`
    }
  }
}