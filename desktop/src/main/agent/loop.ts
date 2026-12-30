import { randomUUID } from 'node:crypto'
import { jsonSchema, streamText, tool } from 'ai'
import type { ToolSet } from 'ai'
import type { LanguageModel, ModelMessage } from 'ai'
import type { AgentMode, PlanStepItem, ReasoningEffort, TodoPhase } from '@shared/models'
import { buildProviderOptions, createLanguageModel } from '../models/factory'
import type { ModelClientConfig } from '../models/factory'
import type { AgentEvent, AgentRunTimings, RunContext, TokenUsage } from './runtime'
import type { ToolDefinition, ToolRegistry } from './tool-registry'
import type { PermissionDecision, PermissionGate, PermissionResponse } from './permission-gate'
import { TODO_MUTATION_TOOL_NAMES, TODO_TOOL_NAMES } from './todo/constants'
// 钩子管理器（阶段 7：before_model / before_tool / after_tool / on_error / on_finish 真接入主循环；阶段 16C 增加生命周期 Hooks）
import { emitHookSafe, runLifecycleHooksSafe } from './hooks'
import type { HookManager } from './hooks'
// 工具输出截断与运行中上下文压缩（阶段 7 / 阶段 15）
import { estimateModelMessagesTokens, estimateTextTokens, estimateToolSchemaTokens, runContextCompactionPipeline, shapeToolOutputForModel } from './context-budget'
// 修复：主循环智能压缩模式复用当前模型生成结构化上下文摘要
import { generateModelConversationSummary } from './context-summary'
// 工作区中间数据层：完整业务结果先无损写入 .agent-data，再塑形回填模型
import { persistToolData, type ToolDataFileMeta } from './tool-data-store'
// 阶段 21S：事实型查询检测、搜索工具识别与强制搜索纠偏文案
import { buildFactualSearchDirective, buildForcedSearchAnswerGuide, buildForcedSearchQuery, FACTUAL_SEARCH_RETRY_MESSAGE, findSearchToolNames, isFactualLookupQuery } from './search-policy'
// 阶段 21S 热修：识别本地小模型档位，用于系统代调搜索与精简回答阶段
import { resolvePromptModelTier } from './prompt-registry'
// 阶段 21V：工具目录、确定性路由、延迟工具概览与历史工具名重建
import {
  TOOL_SEARCH_TOOL_NAME, // 工具检索元工具名
  buildToolCatalog, // 构建工具分组和检索索引
  buildToolCatalogOverview, // 生成延迟工具目录概览
  type ToolCatalogEntry // 目录条目类型
} from './tool-catalog'
// 阶段 21V：路由策略、活动工具选择和 tool_search 检索
import {
  extractRecentToolNames, // 从历史消息提取近期工具调用
  formatToolSearchResults, // 格式化工具检索结果
  routeTools, // 每步选择活动工具
  searchToolCatalog, // 执行显式工具检索
  shouldEnableToolRouting // 判断当前模型是否启用动态路由
} from './tool-router'
// 集中维护的运行时上限（阶段 15 / 15C：分层退出、预算、无进展阈值与压缩比例）
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
// 模型错误分类与临时工具失败判断（阶段 15）
import { classifyModelError, isContextLengthError, isTransientToolFailure } from './model-error'
// 阶段 15C：多维无进展检测器与稳定指纹构造
import { buildStableFingerprint, ProgressMonitor } from './progress-monitor'
// 阶段 15C：可测试的步数分段与语义收敛纯决策
import { decideSemanticConvergence, isTotalStepLimitExceeded, resolveCompletedStepsBeforeSegment } from './loop-controls'
// 阶段 16A：统一工具执行契约，合并取消信号与超时并防止工具忽略信号时卡死主循环
import { executeToolWithContract } from './tool-execution'
// 阶段 20G：读取当前 Trace 上下文注入模型请求头（W3C traceparent 传播）
import { getTraceContext } from './trace-context'
// 兼容旧导出：外部若从 loop 引入 isRetryableModelError 仍可用
export { isRetryableModelError } from './model-error'
// 阶段 19C：把工具结果中的图片附件拆出，避免 base64 进入 JSON 结果与审计
import { splitToolResultAttachments, type ToolImageAttachment } from '../../shared/tool-attachments'
// 阶段 19D：从工具结果提取本次运行新生成的工作区产物，供消息流内直接展示卡片
import { extractArtifactRefs, mergeArtifactRefs } from '../../shared/artifact-refs'
// 估价报告自动导出：识别 generate_valuation_report 成功结果，由主进程落盘 Markdown 并生成 PDF 产物
import { isValuationReportTool } from '../../shared/valuation-report-export'
import { exportValuationReportArtifacts } from './valuation-report-export'
import type { MessageArtifactView } from '@shared/models'
import type { ContextCompressionMode } from '../../shared/model-context'
// 阶段 21P：检查点消息编解码（二进制图片保真落库、续跑还原与旧损坏数据降级）
import { decodeCheckpointMessages, encodeCheckpointMessages } from './checkpoint-codec'
// 阶段 29 + 37：用户输入策略防火墙与执行预算（禁工具/禁搜/忽略记忆/只读方案 + 预算解析/校验/提示）
import {
  buildBudgetSystemDirective,
  buildPolicySystemDirective,
  checkToolBudget,
  policyViolation,
  recordToolBudgetUsage,
  resetStepBudgetUsage,
  resolveExecutionBudget,
  type ExecutionBudget,
  type InputPolicy
} from './input-policy'
// 阶段 29：最终回答输出契约校验与失败修正提示词
import { buildContractCorrectionPrompt, hasEnforceableContract, validateOutputContract } from './output-contract'
// 阶段 29：工具失败细节隔离（提示词 + 句子级流式/整段过滤）
import { AnswerStreamFilter, buildToolFailureIsolationNote, FAILURE_SAFE_FALLBACK_ANSWER, finalizeUserVisibleAnswer, isTroubleshootingRequest } from './output-guard'
// 阶段 29：搜索工具识别（用于响应输入策略与调用预算）
import { isWebSearchToolName } from './search-policy'

/** 一次工具调用审计记录。 */
export interface ToolCallAudit {
  /** 模型生成的调用 ID。 */
  callId: string
  /** 命名空间后的工具名。 */
  toolName: string
  /** 所属 MCP 配置 ID，本地工具为空。 */
  serverId?: string
  /** 调用入参。 */
  args: unknown
  /** 执行结果。 */
  result: unknown
  /** 是否成功。 */
  ok: boolean
  /** 执行耗时毫秒。 */
  durationMs: number
}

/** 默认单模型最大重试次数（不含首次请求）。 */
const DEFAULT_MODEL_RETRIES = 2
/** 模型重试基础退避毫秒数，按指数增长并封顶。 */
const MODEL_RETRY_BASE_DELAY_MS = 600
/** 模型重试退避上限毫秒数。 */
const MODEL_RETRY_MAX_DELAY_MS = 5000

/** 可取消的等待，用于重试退避期间响应用户取消。 */
async function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  // 已取消直接返回
  if (signal?.aborted) return
  // 等待指定毫秒，期间监听取消信号
  await new Promise<void>((resolve) => {
    // 定时器句柄
    const timer = setTimeout(() => {
      // 清理监听并结束等待
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    // 取消回调：立即清理定时器并结束等待
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    // 绑定取消信号
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 阶段 21V：每一步工具路由决策的可观测记录。 */
export interface ToolRouteTraceInfo {
  /** 当前运行段内的模型步数。 */
  step: number
  /** 动态路由策略是否启用。 */
  enabled: boolean
  /** 策略层原因，例如 compact-model、schema-ratio、below-min-tool-count。 */
  policyReason: string
  /** 本步实际路由原因，例如 compact-query、history-pin、hidden-compact-answer。 */
  routeReason: string
  /** 路由锚点 query 的字符数；不直接记录完整用户隐私文本。 */
  queryChars: number
  /** 授权目录中的候选工具总数（含 tool_search）。 */
  candidateCount: number
  /** 本步实际注入 schema 的工具数。 */
  activeCount: number
  /** 被延迟的工具数。 */
  deferredCount: number
  /** 本步实际工具 schema 估算 token。 */
  activeSchemaTokens: number
  /** 全量目录 schema 估算 token，用于计算节省量。 */
  fullSchemaTokens: number
  /** 命中的工具组。 */
  matchedGroups: string[]
  /** 系统强制保留的工具名。 */
  forcedToolNames: string[]
  /** 显式检索或幻觉恢复后 pin 的工具名。 */
  pinnedToolNames: string[]
  /** 因历史 tool-call/result 仍需保留的工具名。 */
  historyToolNames: string[]
  /** 近期调用轨迹粘滞的工具名。 */
  recentToolNames: string[]
  /** 相关性最高的少量工具分数，供 Trace 排查召回质量。 */
  topScores: Record<string, number>
}

/** 主循环配置。 */
export interface LoopOptions {
  /** 单段最大模型轮次（含首次请求）；续跑会开启新段，不再叠加旧步数。 */
  maxSteps: number
  /** 模型流式输出空闲超时毫秒：只有持续无新 chunk 才中止，长输出会重置计时。 */
  modelIdleTimeoutMs?: number
  /** 单段任务时长收尾保护；达到后进入收尾模式。 */
  softTotalTimeoutMs?: number
  /** 单段任务硬时长安全上限；到达后强制停止并保留检查点。 */
  hardTotalTimeoutMs?: number
  /** 是否还有未完成待办（语义收敛检查用）；不传按无待办处理。 */
  hasUnfinishedTodos?: () => boolean | Promise<boolean>
  /** 当前模型的历史消息预算（token）；大于 0 时启用运行中动态压缩。 */
  contextTokenBudget?: number
  /** 阶段 21V：模型原生上下文窗口（token），用于判断全量工具 schema 占比；未知时 full 模型不按比例启用。 */
  modelContextWindowTokens?: number
  /** 上下文压缩方式；off 时不进行运行中压缩。 */
  compressionMode?: ContextCompressionMode
  /** 模型连接配置。 */
  modelConfig: ModelClientConfig
  /** 备用模型配置列表：主模型重试耗尽后按顺序切换，保证单模型故障时任务不完全中断。 */
  fallbackModelConfigs?: ModelClientConfig[]
  /** 阶段 20G：本轮 Trace 上下文，注入模型请求的 traceparent 头做 W3C 跨进程传播。 */
  traceContext?: { traceId: string; spanId: string }
  /** 单模型最大自动重试次数（不含首次请求），默认 2，范围 0~4。 */
  modelRetries?: number
  /** 推理强度。 */
  effort: ReasoningEffort | null
  /** 工具注册表。 */
  registry: ToolRegistry
  /** 权限门控。 */
  permissionGate: PermissionGate
  /** 工具白名单；为空表示注册表内全部可用。 */
  allowedTools?: string[]
  /** 采样温度（自定义智能体配置）；不传时使用模型默认 */
  temperature?: number
  /** 系统提示词。 */
  systemPrompt?: string
  /** 每步模型调用前动态追加的上下文（例如当前会话未完成待办清单与阶段）。 */
  beforeStepContext?: () => string | Promise<string>
  /** 逐项权限确认通道；未提供时需确认的工具默认拒绝。返回允许一次 / 始终允许 / 拒绝。 */
  confirmPermission?: (request: {
    callId: string
    toolName: string
    summary: string
    kind?: PermissionDecision['kind']
    targetPath?: string
    allowAlways?: boolean
  }) => Promise<PermissionResponse>
  /** 每次工具调用结束后的审计回调（落库用）。 */
  onToolCall?: (record: ToolCallAudit) => void
  /** 阶段 21V：每步工具 schema 路由结果回调，供 Trace 记录候选数、激活数和节省 token。 */
  onToolRoute?: (record: ToolRouteTraceInfo) => void
  /** 生命周期钩子管理器（阶段 7）：模型调用、工具执行、错误与结束时可挂接旁路逻辑。 */
  hooks?: HookManager
  /** 阶段 16C：当前会话工作区根目录，传给生命周期 Hook 作为 cwd 与载荷字段。 */
  workspaceRoot?: string
  /** 阶段 16C：子 Agent 运行时关闭主循环 Stop Hook（改由 SubagentStop 事件负责）。 */
  disableStopHook?: boolean
  /** 阶段 14C：断点续跑时直接使用的 AI SDK 消息数组；提供后忽略 context.messages。 */
  resumeMessages?: unknown[]
  /** 阶段 14C：断点续跑累计已完成步数（跨段累计，用于总步数硬上限与展示）。 */
  resumeStep?: number
  /** 阶段 14C：每完成一轮工具调用后的检查点回调，由主进程落本地库。 */
  onCheckpoint?: (state: { step: number; messages: unknown[] }) => void
  /** 阶段 14C：任务正常完成时清除检查点。 */
  onCheckpointClear?: () => void
  /** 阶段 15/17D：运行中压缩了上下文后的回调，供主进程记录执行链事件。 */
  onContextCompacted?: (info: {
    droppedCount: number
    estimatedTokens: number
    reason: 'budget' | 'context_error'
    /** 阶段 17D：生效的压缩阶段（微压缩 / 摘要压缩） */
    stage?: 'micro' | 'summary'
    /** 阶段 18B：本次压缩耗时毫秒，用于 Trace Span 记录 */
    durationMs?: number
  }) => void
  /** 阶段 18B：单次模型请求尝试回调（成功或失败都会触发），供本地 Trace 记录模型 Span。 */
  onModelAttempt?: (record: {
    /** 模型轮次（从 0 开始）。 */
    step: number
    /** 本次候选模型内的第几次尝试（从 1 开始）。 */
    attempt: number
    /** 候选模型序号（0 为主模型，>0 为备用模型）。 */
    candidateIndex: number
    /** 模型 ID。 */
    modelId: string
    /** 开始时间毫秒。 */
    startedAt: number
    /** 耗时毫秒。 */
    durationMs: number
    /** 是否成功。 */
    ok: boolean
    /** 失败错误摘要。 */
    error?: string
  }) => void
  /**
   * 阶段 22：运行中用户引导（steering）来源。
   * 主循环在每个模型步开始、以及模型准备收尾时调用它取走当前待注入的引导消息（FIFO），
   * 不打断正在进行的模型输出与工具批次；不提供时按无引导处理。
   */
  takePendingSteering?: () => Array<{ id: string; text: string }>
  /** 阶段 29：由用户本轮输入解析出的策略（禁止工具/禁搜/忽略记忆/只读方案/输出契约）；未传按全部放行。 */
  inputPolicy?: InputPolicy
  /** 阶段 37：当前工作模式（ask / plan / craft），用于解析默认搜索预算；不传按执行模式 craft 处理。 */
  agentMode?: AgentMode
  /** 阶段 37：当前智能体配置声明的联网搜索次数上限；null/undefined 表示跟随工作模式默认。 */
  searchMaxCalls?: number | null
}

/**
 * 阶段 35：从上游返回的 usage / providerMetadata 中提取真实费用（美元）。
 * OpenRouter 等官方/中转网关会在 providerMetadata 或 usage 里返回 cost；普通厂商不返回，这里返回 undefined。
 */
function extractCostUsd(raw: unknown): number | undefined {
  // 非对象直接视为没有
  if (!raw || typeof raw !== 'object') return undefined
  // 宽松读取顶层字段
  const obj = raw as Record<string, unknown>
  // 候选取值列表
  const candidates: unknown[] = [obj.cost, obj.totalCost, obj.total_cost, obj.costUsd, obj.cost_usd]
  // usage 子对象里的费用字段（OpenAI 兼容网关常见位置）
  const nestedUsage = obj.usage && typeof obj.usage === 'object' ? (obj.usage as Record<string, unknown>) : null
  if (nestedUsage) candidates.push(nestedUsage.cost, nestedUsage.totalCost, nestedUsage.total_cost, nestedUsage.costUsd, nestedUsage.cost_usd)
  // OpenRouter providerMetadata 结构：{ openrouter: { usage: { cost } } }
  const openrouter = obj.openrouter && typeof obj.openrouter === 'object' ? (obj.openrouter as Record<string, unknown>) : null
  if (openrouter) {
    const orUsage = openrouter.usage && typeof openrouter.usage === 'object' ? (openrouter.usage as Record<string, unknown>) : null
    if (orUsage) candidates.push(orUsage.cost, orUsage.totalCost, orUsage.total_cost)
  }
  // 逐个尝试转成有效正数
  for (const value of candidates) {
    // 数字直接取值，字符串尝试解析
    const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
    // 合法的正数即返回
    if (Number.isFinite(num) && num > 0) return num
  }
  // 没有任何费用字段
  return undefined
}

/** 兼容不同版本 AI SDK 的 usage 字段名，统一成 TokenUsage。 */
function normalizeUsage(raw: unknown): TokenUsage | undefined {
  // 非对象按缺失处理
  if (!raw || typeof raw !== 'object') return undefined
  // 宽松读取字段（新版用 inputTokens/outputTokens，旧版用 promptTokens/completionTokens）
  const data = raw as Record<string, unknown>
  // 输入 token
  const promptTokens = Number(data.inputTokens ?? data.promptTokens ?? 0)
  // 输出 token
  const completionTokens = Number(data.outputTokens ?? data.completionTokens ?? 0)
  // 总 token，缺失时用输入加输出
  const totalTokens = Number(data.totalTokens ?? promptTokens + completionTokens)
  // 非法数字视为没拿到
  if (!Number.isFinite(promptTokens) || !Number.isFinite(completionTokens)) return undefined
  // 返回归一化结果
  return {
    promptTokens,
    completionTokens,
    totalTokens: Number.isFinite(totalTokens) ? totalTokens : promptTokens + completionTokens
  }
}

/** 把任意值转成可安全 JSON 序列化的值，供工具结果回填模型。 */
function toJsonValue(value: unknown): unknown {
  // 先序列化再解析，顺便剔除 undefined / 函数等不可序列化内容
  try {
    return JSON.parse(JSON.stringify(value ?? null))
  } catch {
    // 序列化失败回退字符串
    return String(value)
  }
}


/** 阶段 21S：从 AI SDK 消息数组提取最后一条用户原始问题文本（跳过工具图片注入说明）。 */
function extractLastUserQueryText(messages: ModelMessage[]): string {
  // 从后往前找最后一条真正的用户输入消息
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    // 当前消息
    const message = messages[index] as unknown as Record<string, unknown>
    // 只处理 user 角色
    if (String(message?.role ?? '') !== 'user') continue
    // 读取正文
    const content = message.content
    // 字符串正文直接判断
    if (typeof content === 'string') {
      // 跳过系统注入的工具图片说明
      if (content.startsWith('以下是本轮工具读取的本地图片')) continue
      // 返回用户问题文本
      return content
    }
    // 数组内容拼接 text 片段
    if (Array.isArray(content)) {
      // 收集文本片段
      const text = content
        .map((part) => (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'text' ? String((part as Record<string, unknown>).text ?? '') : ''))
        .join('\n')
        .trim()
      // 空文本或工具图片注入说明跳过
      if (!text || text.startsWith('以下是本轮工具读取的本地图片')) continue
      // 返回用户问题文本
      return text
    }
  }
  // 没找到返回空串
  return ''
}

/** 阶段 21S：判断本轮用户问题之后是否已经调用过搜索工具（续跑时避免重复强制搜索）。 */
function hasSearchCallAfterLastUser(messages: ModelMessage[], searchToolNames: string[]): boolean {
  // 没有搜索工具直接返回 false
  if (searchToolNames.length === 0) return false
  // 搜索工具名集合
  const searchSet = new Set(searchToolNames)
  // 找到最后一条用户输入下标
  let lastUserIndex = -1
  // 从后往前扫描
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    // 读取角色
    const message = messages[index] as unknown as Record<string, unknown>
    // 跳过工具结果
    if (String(message?.role ?? '') !== 'user') continue
    // 字符串正文时判断是否为用户问题
    if (typeof message.content === 'string') {
      // 跳过图片注入说明
      if (message.content.startsWith('以下是本轮工具读取的本地图片')) continue
      // 记录下标并结束
      lastUserIndex = index
      break
    }
    // 数组内容提取文本
    if (Array.isArray(message.content)) {
      // 拼接文本
      const text = message.content
        .map((part) => (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'text' ? String((part as Record<string, unknown>).text ?? '') : ''))
        .join('')
      // 跳过图片注入说明
      if (text.startsWith('以下是本轮工具读取的本地图片')) continue
      // 记录下标并结束
      lastUserIndex = index
      break
    }
  }
  // 没有用户消息不认为已搜索
  if (lastUserIndex < 0) return false
  // 只扫描最后用户问题之后的消息
  for (let index = lastUserIndex + 1; index < messages.length; index += 1) {
    // 读取消息内容数组
    const content = (messages[index] as unknown as Record<string, unknown>)?.content
    // 非数组跳过
    if (!Array.isArray(content)) continue
    // 遍历内容片段
    for (const part of content) {
      // 非对象跳过
      if (!part || typeof part !== 'object') continue
      // 读取片段
      const record = part as Record<string, unknown>
      // 工具调用或工具结果都提取工具名
      if (record.type !== 'tool-call' && record.type !== 'tool-result') continue
      // 工具名命中搜索工具集合即认为已尝试
      if (searchSet.has(String(record.toolName ?? ''))) return true
    }
  }
  // 没找到搜索调用
  return false
}

/** 把工具定义转成 AI SDK 的 ToolSet（不带 execute，由主循环手动执行以插入权限检查）。 */
function buildToolSet(definitions: ToolDefinition[]): ToolSet {
  // 结果集合
  const set: ToolSet = {}
  // 逐个转换
  for (const def of definitions) {
    // 用 jsonSchema 包装 MCP/本地的 JSON Schema
    set[def.name] = tool({
      description: def.description || def.name,
      // jsonSchema 的参数类型是 JSONSchema7，这里做一次类型收敛
      inputSchema: jsonSchema(def.inputSchema as Parameters<typeof jsonSchema>[0])
    })
  }
  // 返回工具集
  return set
}

/** 判断工具调用是否属于内部 Todo/Plan 工具（不进入普通工具动作列表，但仍写审计）。 */
function isTodoToolName(name: string): boolean {
  // 统一从常量集合判断，避免多处硬编码工具名
  return TODO_TOOL_NAMES.has(name)
}

/**
 * Agent 主循环：
 * 1. 构造消息 + 系统提示词 + 工具定义；
 * 2. 调模型，流式产出 token；
 * 3. 收到 tool_call 时查白名单、过权限、执行工具；
 * 4. 把 tool_result 写回消息，继续下一轮；
 * 5. 没有 tool_call、达到 maxSteps 或取消时结束。
 * 说明：maxSteps 只是防止死循环的安全上限，不向用户展示为任务步数；
 * 只有模型显式调用 Todo/Plan 工具时才产生任务计划清单；
 * 每步模型调用前会调用 options.beforeStepContext 注入最新未完成待办与阶段，支持中断恢复。
 */
async function* runToolLoopCore(
  context: RunContext,
  options: LoopOptions
): AsyncIterable<AgentEvent> {
  // 生成本条助手消息 ID
  const messageId = randomUUID()
  // 记录整轮开始时间，用于耗时统计
  const runStartedAt = Date.now()
  // 当前耗时毫秒
  const elapsed = (): number => Date.now() - runStartedAt
  // 先发出开始事件（带开始时间，渲染层计时用）
  yield {
    type: 'start',
    conversationId: context.conversationId,
    messageId,
    startedAt: new Date(runStartedAt).toISOString()
  }
  // 构造模型候选列表：主模型优先，备用模型只保留能成功创建实例的配置
  const modelCandidates: Array<{
    // 模型配置（用于提示与日志）
    config: ModelClientConfig
    // AI SDK 模型实例
    model: LanguageModel
    // 对应推理强度参数
    providerOptions: ReturnType<typeof buildProviderOptions>
  }> = []
  // 逐个尝试创建模型实例
  for (const config of [options.modelConfig, ...(options.fallbackModelConfigs ?? [])]) {
    // 跳过重复配置（同一配置 ID 不重复作为备用）
    if (modelCandidates.some((item) => item.config.id === config.id)) continue
    try {
      // 创建实例并带上对应推理参数；注入本轮 Trace 上下文（无显式传入时读异步上下文）用于 W3C 传播
      modelCandidates.push({
        config,
        model: createLanguageModel(config, options.traceContext ?? getTraceContext() ?? undefined),
        providerOptions: buildProviderOptions(config, options.effort)
      })
    } catch {
      // 单个备用配置构造失败不影响主模型
    }
  }
  // 主模型构造失败且没有可用候选时直接抛出原始错误
  if (modelCandidates.length === 0) {
    createLanguageModel(options.modelConfig)
    throw new Error('没有可用的模型配置')
  }
  // 当前生效的模型实例（首次成功后被更新）
  let model = modelCandidates[0].model
  // 当前生效模型的推理参数
  let providerOptions = modelCandidates[0].providerOptions
  // 按 Agent 白名单和 MCP 授权筛选工具；动态路由只能在这个集合内决定可见性
  const allowedTools = options.registry.listAllowed(options.allowedTools)
  // 是否有真实业务工具（tool_search 是路由元工具，不能把空授权集合变成“有工具”）
  const hasTools = allowedTools.length > 0
  // 阶段 21S：找出当前可用联网搜索工具（内置 web_search 或 MCP tavily 等）
  const searchToolNames = findSearchToolNames(allowedTools)
  // 阶段 21V：按主模型配置解析模型档位，compact 表示本地小模型
  const modelTier = resolvePromptModelTier({
    provider: options.modelConfig.provider,
    modelId: options.modelConfig.modelId,
    baseUrl: options.modelConfig.baseUrl
  })
  // 保留 compact 布尔变量，兼容 21S 系统代搜和精简回答分支
  const compactModel = modelTier === 'compact'
  // 阶段 21V：先估算业务工具 schema，用于判断是否达到动态路由阈值
  const businessToolSchemaTokens = estimateToolSchemaTokens(allowedTools)
  // 阶段 21V：判断本轮是否启用动态工具路由；工具数不足或云端 schema 占比低时保持全量
  const routingPolicy = shouldEnableToolRouting({
    tier: modelTier, // 当前模型档位
    toolCount: allowedTools.length, // 已授权工具数量
    toolSchemaTokens: businessToolSchemaTokens, // 全量 schema 估算 token
    contextWindowTokens: options.modelContextWindowTokens // 模型原生窗口，未知时 full 不按比例启用
  })
  // 阶段 21V：tool_search 元工具定义；仅在动态路由启用时加入目录，execute 闭包访问当前目录和 pin 集合
  let toolSearchDefinition: ToolDefinition | null = null
  // 阶段 21V：最终参与路由的工具目录（启用路由时包含 tool_search）
  let toolCatalog: ToolCatalogEntry[] = buildToolCatalog(allowedTools)
  // 阶段 21V：全量目录 schema token，Trace 用它与每步活动 schema 对比
  const fullCatalogSchemaTokens = estimateToolSchemaTokens(toolCatalog)
  // 阶段 21V：模型通过 tool_search 显式加载的工具，在本次运行内粘滞
  const pinnedToolNames = new Set<string>()
  // 动态路由启用且确实存在业务工具时，创建本地只读检索元工具
  if (routingPolicy.enabled && hasTools) {
    // 创建 tool_search 工具；它不调用 MCP、不产生外部副作用，只检索已授权目录
    toolSearchDefinition = {
      name: TOOL_SEARCH_TOOL_NAME, // 固定工具名
      description:
        '按中文能力、工具名、MCP 服务名或英文关键词检索当前被延迟的工具。需要浏览器、文件、房产、MCP 等未加载能力时先调用本工具。', // 给小模型明确使用时机
      source: 'local', // 主进程内置工具
      inputSchema: {
        type: 'object', // 参数为对象
        properties: {
          query: { type: 'string', description: '要查找的能力或工具关键词，例如“浏览器点击”“楼盘成交案例”' } // 检索词字段
        },
        required: ['query'] // 必须提供 query
      },
      annotations: { readOnlyHint: true }, // 标记只读，权限层按只读工具处理
      execute: async (args: unknown) => {
        // 读取并清洗检索词，限制长度避免把整段历史作为 query
        const query = String((args as { query?: unknown })?.query ?? '').slice(
          0,
          AGENT_RUNTIME_LIMITS.toolSearchQueryMaxChars
        )
        // 在当前已授权目录中检索 topK 工具
        const matches = searchToolCatalog(toolCatalog, query, AGENT_RUNTIME_LIMITS.toolSearchTopK)
        // 把命中的真实工具加入本运行 pin 集合，下一轮注入完整 schema
        for (const match of matches) {
          // 不 pin 检索器自身
          if (match.entry.name !== TOOL_SEARCH_TOOL_NAME) pinnedToolNames.add(match.entry.name)
        }
        // 返回统一工具结果结构，主循环负责审计、塑形和回填
        return { ok: true, data: { query, count: matches.length, content: formatToolSearchResults(matches) } }
      }
    }
    // 重新构建目录，使 tool_search 自身也有分组和索引
    toolCatalog = buildToolCatalog([...allowedTools, toolSearchDefinition])
  }
  // 转成 AI SDK 工具 schema 缓存；每步只挑选子集，避免重复 jsonSchema 包装
  const fullAiToolSet = buildToolSet(toolCatalog)
  // 阶段 21V：最终目录的 schema token（启用时包含很小的 tool_search 定义）
  const toolSchemaTokens = estimateToolSchemaTokens(toolCatalog)
  // 阶段 21V：最近一步路由实际注入的工具名，供执行层拦截“未加载却被幻觉调用”的工具
  let activeRouteNames = new Set(toolCatalog.map((entry) => entry.name))
  // 阶段 21S 热修：标记本轮是否已由系统代调联网搜索，供下一轮隐藏工具 schema 并追加精简回答提示
  let forcedSearchUsed = false
  // 阶段 21S 热修：标记本轮是否已向用户输出过可见文本，用于兜底拦截“两次都无内容却正常结束”的空回答
  let emittedAnyVisibleText = false
  // 把历史消息转成 AI SDK 的 ModelMessage 数组；断点续跑时直接复用检查点消息
  // 阶段 15：运行中会按预算重写该数组（压缩早期消息），因此使用 let
  const resumedMessages =
    Array.isArray(options.resumeMessages) && options.resumeMessages.length > 0
      ? // 阶段 21P：检查点读取后先还原二进制图片并清洗损坏片段，避免出现 Invalid prompt 导致续跑丢上下文
        (decodeCheckpointMessages(options.resumeMessages) as ModelMessage[])
      : []
  // 检查点清洗后仍有有效消息才复用，彻底损坏时回退到界面传入的历史消息，保证续跑不因空上下文失败
  let messages: ModelMessage[] =
    resumedMessages.length > 0
      ? resumedMessages
      : context.messages
          .filter((item) => item.role === 'user' || item.role === 'assistant')
          .map((item) => {
      // 用户消息带图片时组装成多模态内容数组（文本 + image part），供支持视觉的模型读取
      if (item.role === 'user' && item.images && item.images.length > 0) {
        // 组装用户内容片段：有正文先放文本，再逐张追加图片
        const content: Array<
          | { type: 'text'; text: string }
          | { type: 'image'; image: Uint8Array; mediaType: string }
        > = []
        // 纯图片消息没有正文时不塞空文本，避免污染上下文
        if (item.content) content.push({ type: 'text', text: item.content })
        // 逐张追加图片，AI SDK 会转成 OpenAI 兼容的 image_url data URL
        for (const image of item.images) {
          content.push({ type: 'image', image: image.data, mediaType: image.mediaType })
        }
        // 返回多模态用户消息
        return { role: 'user' as const, content }
      }
      // 普通文本消息保持字符串内容，兼容所有模型
      return { role: item.role as 'user' | 'assistant', content: item.content }
    })
  // 累计 token 用量
  const totalUsage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
  // 是否拿到过真实 usage
  let hasUsage = false
  // 累计文本长度，用于判断空响应
  let totalTextLength = 0
  // 阶段 21S：本轮最后一条用户问题文本（压缩前提取，避免压缩后目标丢失）；阶段 22：被运行中引导消息刷新
  let lastUserQueryText = extractLastUserQueryText(messages)
  // 阶段 29：本轮用户输入策略与输出契约（未传时按全部放行）
  const inputPolicy = options.inputPolicy
  // 是否禁止全部工具或联网搜索（禁止后绝不触发强制搜索）
  const searchForbidden = inputPolicy?.forbidTools === true || inputPolicy?.forbidSearch === true
  // 可确定性校验的输出契约（无约束时为 null，保持原有流式输出）
  const activeOutputContract =
    inputPolicy?.outputContract && hasEnforceableContract(inputPolicy.outputContract) ? inputPolicy.outputContract : null
  // 输出契约违约后已要求模型重写的次数
  let contractRetries = 0
  // 本轮是否发生过工具失败/策略拦截（用于是否启用失败细节过滤）
  let hadToolFailure = false
  // 用户是否在询问排障/错误细节（是则保留原始报错，不做隐藏）
  let userAskedTroubleshooting = isTroubleshootingRequest(lastUserQueryText)
  // 阶段 37：解析本轮执行预算（用户禁搜 > 智能体配置声明 > 工作模式默认，全部受全局安全上限约束）
  const executionBudget: ExecutionBudget = resolveExecutionBudget({
    // 未传工作模式时按执行模式给默认预算
    mode: options.agentMode ?? 'craft',
    // 透传用户本轮输入策略（禁工具/禁搜会把预算归零）
    policy: inputPolicy,
    // 透传智能体配置声明的搜索上限（null/undefined 表示跟随模式默认）
    agentSearchMaxCalls: options.searchMaxCalls ?? null
  })
  // 阶段 21S：是否为需要先联网核实的具体事实查询；阶段 22：随引导消息重新判定；阶段 29：用户禁工具/禁搜时不强制
  let factualSearchRequired = !searchForbidden && isFactualLookupQuery(lastUserQueryText)
  // 阶段 21S：本轮用户问题之后是否已调用过搜索工具（续跑时直接识别）
  let searchAttempted = hasSearchCallAfterLastUser(messages, searchToolNames)
  // 阶段 21S：因未调用搜索而强制纠偏的次数（最多一次，避免死循环）
  let factualSearchRetryCount = 0
  // 阶段 21V：从检查点或传入历史恢复近期工具轨迹，用于续跑后的工具组粘滞
  let recentToolNames = extractRecentToolNames(
    messages,
    AGENT_RUNTIME_LIMITS.toolRoutingStickySteps
  )
  // 单段最大轮次，至少 1
  const maxSteps = Math.max(1, options.maxSteps)
  // 阶段 15C：续跑前已完成的累计步数（旧检查点复用该字段，不叠加到本段步数上限）
  const stepsBeforeSegment = resolveCompletedStepsBeforeSegment(options.resumeStep)
  // 阶段 19C：本次运行已注入模型的工具图片数量与累计字节数（控制视觉上下文与内存预算）
  let injectedToolImageCount = 0
  // 阶段 19C：本次运行已注入图片累计字节数
  let injectedToolImageBytes = 0
  // 阶段 19D：本次运行累计的会话内产物引用（去重），供消息流内直接展示产物卡片
  const runArtifacts: MessageArtifactView[] = []
  // 阶段 15C：续跑时移除旧段遗留的单轮运行收尾提示，并注入继续执行提示，避免模型误以为仍要立刻收尾
  if (stepsBeforeSegment > 0 && Array.isArray(options.resumeMessages) && options.resumeMessages.length > 0) {
    // 阶段 27 修复：过滤旧收尾提醒（兼容旧前缀与新的单轮运行提醒前缀）
    messages = messages.filter(
      (message) =>
        !(
          message.role === 'system' &&
          typeof message.content === 'string' &&
          (message.content.startsWith('【单轮运行收尾提醒】') ||
            message.content.startsWith('【预算收尾提醒】'))
        )
    )
    // 追加新段继续执行提示
    messages.push({ role: 'system', content: AGENT_RUNTIME_LIMITS.resumeSystemPrompt })
  }
  // 阶段 15C：跨续跑累计步数硬上限，防止无限续跑
  const maxTotalTaskSteps = Math.max(maxSteps, Math.floor(AGENT_RUNTIME_LIMITS.maxTotalTaskSteps))
  // 阶段 15C：单轮运行时长保护线，达到后进入收尾模式
  const softTotalTimeoutMs = Math.max(
    1000,
    Math.floor(options.softTotalTimeoutMs ?? AGENT_RUNTIME_LIMITS.softTotalTimeoutMs)
  )
  // 阶段 15C：单轮运行硬时长安全上限，必须不小于收尾保护时长
  const hardTotalTimeoutMs = Math.max(
    softTotalTimeoutMs,
    Math.floor(options.hardTotalTimeoutMs ?? AGENT_RUNTIME_LIMITS.hardTotalTimeoutMs)
  )
  // 阶段 15C：模型流式空闲超时
  const modelIdleTimeoutMs = Math.max(
    1000,
    Math.floor(options.modelIdleTimeoutMs ?? AGENT_RUNTIME_LIMITS.modelIdleTimeoutMs)
  )
  // 阶段 15C：无进展检测器，滑动窗口统计重复调用、重复结果和连续失败
  const progressMonitor = new ProgressMonitor({
    windowSize: AGENT_RUNTIME_LIMITS.noProgressWindow,
    repeatedCallThreshold: AGENT_RUNTIME_LIMITS.noProgressRepeatedCallThreshold,
    // 阶段 36 修复：成功执行后同参重复调用的拦截阈值
    duplicateSuccessThreshold: AGENT_RUNTIME_LIMITS.noProgressDuplicateSuccessThreshold,
    repeatedResultThreshold: AGENT_RUNTIME_LIMITS.noProgressRepeatedResultThreshold,
    failureThreshold: AGENT_RUNTIME_LIMITS.noProgressFailureThreshold,
    maxReflections: AGENT_RUNTIME_LIMITS.noProgressMaxReflections,
    reflectionMessage: AGENT_RUNTIME_LIMITS.noProgressReflectionMessage,
    // 不同查询反复返回相同结果时的收敛提醒文案（只提醒不终止）
    variantResultMessage: AGENT_RUNTIME_LIMITS.noProgressVariantResultMessage
  })
  // 阶段 15C：是否已进入单轮时长收尾模式
  let wrapUpMode = false
  // 收尾模式下已经执行的轮次
  let wrapUpStepsUsed = 0
  // 阶段 15C：语义收敛已提醒模型继续处理待办的次数
  let convergenceNudges = 0
  // 阶段 16C：Stop Hook 拦截收尾后允许继续执行的次数
  let stopHookContinuations = 0
  // 阶段 15：历史消息预算；关闭自动压缩或未传预算时为 0，不启用运行中压缩
  const contextTokenBudget =
    options.compressionMode === 'off' ? 0 : Math.max(0, Math.floor(options.contextTokenBudget ?? 0))
  // 阶段 15：耗时构成累计（模型、工具）
  let modelTimingMs = 0
  // 工具执行耗时累计
  let toolTimingMs = 0
  // 上下文压缩触发次数
  let compactionCount = 0
  // 修复：运行内累积的模型压缩摘要（首次压缩为空，后续增量合并并避免把旧摘要消息当原始历史重复压缩）
  let runtimeCompactionSummary = ''
  // 运行中压缩摘要 system 消息固定前缀
  const RUNTIME_COMPACTION_PREFIX = '【运行中上下文压缩摘要】'
  // 组装耗时构成对象，随终止事件一起发出并落库
  const currentTimings = (): AgentRunTimings => ({
    modelMs: modelTimingMs,
    toolMs: toolTimingMs,
    compactionCount
  })
  // 阶段 22：取出待注入的用户引导消息并追加到模型上下文。
  // - 仅在安全边界调用：每个模型步开始前、以及模型本轮准备收尾前（不打断正在流式输出或工具执行）；
  // - 若在收尾前注入且本轮已有最终文本，先把该文本补进 assistant 历史，保证 [assistant 旧回答][user 引导] 的顺序；
  // - 注入后把最新用户目标锚点切到引导文本（对齐 SteerSearch 的 target reassignment），重置搜索与空响应状态。
  const consumePendingSteering = (assistantTextBeforeSteering?: string): Array<{ id: string; text: string }> => {
    // 从队列取走当前待注入引导；未接线或没有时按空数组处理
    const rawInputs = options.takePendingSteering?.() ?? []
    // 过滤出有效文本，空内容不注入也不发事件
    const validInputs: Array<{ id: string; text: string }> = []
    // 逐条归一化
    for (const item of rawInputs) {
      // 只接受字符串文本
      const text = typeof item?.text === 'string' ? item.text.trim() : ''
      // 空文本跳过
      if (!text) continue
      // 记录有效引导
      validInputs.push({ id: String(item.id ?? ''), text })
    }
    // 没有有效引导时不做任何修改
    if (validInputs.length === 0) return []
    // 收尾前注入时，先把本轮模型已说文本写入 assistant 历史，保持消息角色顺序合法
    if (assistantTextBeforeSteering && assistantTextBeforeSteering.trim()) {
      // 写入助手文本，便于模型下一轮理解自己此前说过什么
      messages.push({ role: 'assistant', content: assistantTextBeforeSteering })
    }
    // 逐条追加引导为普通 user 消息，模型按最新 user 消息调整方向
    for (const steer of validInputs) {
      // 追加引导正文
      messages.push({ role: 'user', content: steer.text })
      // 目标锚点切到最新引导（steer 消息按顺序覆盖，最后一条为最新目标）
      lastUserQueryText = steer.text
      // 按新目标重新判定是否需要联网核实（阶段 29：用户禁工具/禁搜时不强制）
      factualSearchRequired = !searchForbidden && isFactualLookupQuery(steer.text)
      // 阶段 29：排障判断随最新目标刷新
      userAskedTroubleshooting = isTroubleshootingRequest(steer.text)
      // 新目标需要重新走搜索检测，避免沿用上一目标的已搜索标记
      searchAttempted = false
      // 重置事实搜索纠偏次数，让新目标独享一次纠偏机会
      factualSearchRetryCount = 0
      // 取消系统代搜后的精简回答锁定，让新目标可以重新使用工具
      forcedSearchUsed = false
      // 重置空响应计数，使新目标可以正常产出回答或触发空响应保护
      totalTextLength = 0
      // 重置是否已输出可见文本标记
      emittedAnyVisibleText = false
      // 新目标对应全新的工具路由意图，清空上一目标的近期轨迹粘滞
      recentToolNames = []
    }
    // 返回本次被注入的引导，调用方负责依次 yield steer_injected 事件
    return validInputs
  }
  // 阶段 16C：运行中上下文压缩改为异步，压缩前先派发 PreCompact Hook 注入需要保留的上下文
  const compactRuntimeMessages = async (
    maxTokens: number,
    reason: 'budget' | 'context_error'
  ): Promise<{ compacted: boolean; droppedCount: number; estimatedTokens: number; stage: 'micro' | 'summary' | 'none' }> => {
    // 压缩前估算当前上下文 token，供 PreCompact Hook 判断规模
    const estimatedBefore = estimateModelMessagesTokens(messages)
    // 阶段 18B：记录压缩开始时间，供 Trace 统计压缩耗时
    const compactStartedAt = Date.now()
    // 派发 PreCompact Hook（阻断决策不会阻止压缩，避免上下文安全机制被旁路绕过）
    const preCompactOutcome = await runLifecycleHooksSafe(options.hooks, 'PreCompact', {
      conversationId: context.conversationId,
      workspaceRoot: options.workspaceRoot ?? '',
      compactReason: reason,
      estimatedTokens: estimatedBefore,
      messageCount: messages.length,
      step: stepsBeforeSegment + 1
    })
    // 把 Hook 注入的上下文拼到摘要末尾持久化，确保压缩后仍保留关键约束
    const hookContext = preCompactOutcome.contextNotes.join('\n')
    // 阶段 17D：分层压缩流水线（旧工具输出微压缩 → 仍超预算再摘要压缩）
    // 修复：若首条是上一轮运行中摘要 system 消息，先剥离出来单独保留，避免旧摘要被当原始历史重复压缩
    const previousSummaryMessage =
      messages.length > 0 &&
      (messages[0] as unknown as { role?: string }).role === 'system' &&
      typeof (messages[0] as unknown as { content?: unknown }).content === 'string' &&
      String((messages[0] as unknown as { content?: string }).content).startsWith(RUNTIME_COMPACTION_PREFIX)
        ? messages[0]
        : null
    // 从首条摘要消息同步旧摘要（仅在本段内尚未累积时）
    if (previousSummaryMessage && !runtimeCompactionSummary) {
      runtimeCompactionSummary = String((previousSummaryMessage as unknown as { content?: string }).content)
        .slice(RUNTIME_COMPACTION_PREFIX.length)
        .trim()
    }
    // 实际参与压缩的工作消息（不含旧摘要消息）
    const workingMessages = previousSummaryMessage ? messages.slice(1) : messages
    // 执行分层压缩流水线，并把运行内旧摘要传入做增量合并
    const result = runContextCompactionPipeline(workingMessages, {
      maxTokens,
      // 至少保留最近 2 条，保证当前工具调用与工具结果成对
      minKeepMessages: 2,
      // 运行中摘要最多 1800 字，避免摘要本身占用过多预算
      summaryMaxChars: 1800,
      // 旧工具输出只保留较短前缀，最近几条工具输出保持完整
      keepRecentToolOutputs: AGENT_RUNTIME_LIMITS.microCompactKeepRecentToolOutputs,
      oldToolOutputMaxChars: AGENT_RUNTIME_LIMITS.microCompactOldToolOutputMaxChars,
      // 运行内已累积的旧摘要，模型压缩时合并保留
      previousSummary: runtimeCompactionSummary
    })
    // 未产生任何压缩直接返回
    if (!result.compacted || (result.stage === 'summary' && !result.summary.trim())) {
      return { compacted: false, droppedCount: 0, estimatedTokens: result.estimatedTokens, stage: 'none' }
    }
    // 摘要阶段：把摘要作为 system 消息放在最前面，并随检查点一起持久化
    if (result.stage === 'summary') {
      // 本地提取式摘要作为兜底
      let finalSummary = result.summary
      // 修复：smart 模式（默认）用当前模型把本次掉出的早期消息整理为结构化摘要，fast 保持纯本地快速裁剪
      const useModelSummary = options.compressionMode !== 'fast' && options.compressionMode !== 'off'
      // 只有存在本次掉出的原始消息时才调用模型，避免空压缩白花 token
      if (useModelSummary && Array.isArray(result.droppedMessages) && result.droppedMessages.length > 0) {
        try {
          // 调用当前模型生成增量结构化摘要（内部带超时与取消）
          const generatedSummary = await generateModelConversationSummary(
            options.modelConfig,
            runtimeCompactionSummary,
            result.droppedMessages,
            context.signal,
            AGENT_RUNTIME_LIMITS.midLoopSummaryTimeoutMs
          )
          // 模型成功返回时替换本地摘要并更新运行内累积摘要
          if (generatedSummary) {
            finalSummary = generatedSummary
          }
        } catch {
          // 摘要模型调用异常时保持本地提取式摘要，不阻塞主任务
        }
      }
      // 更新运行内累积摘要（含 PreCompact Hook 注入约束），下次压缩在此基础上增量合并
      runtimeCompactionSummary = hookContext ? `${finalSummary}\n${hookContext}` : finalSummary
      // 摘要消息
      const summaryMessage = {
        role: 'system',
        content: `${RUNTIME_COMPACTION_PREFIX}\n${finalSummary}${hookContext ? `\n${hookContext}` : ''}`
      } as unknown as ModelMessage
      // 用「摘要 + 保留消息」替换原消息数组
      messages = [summaryMessage, ...(result.messages as ModelMessage[])]
    } else {
      // 微压缩阶段：仅替换被截断的旧工具输出，不新增摘要消息；已有运行内摘要消息需保留在最前
      messages = previousSummaryMessage
        ? [previousSummaryMessage, ...(result.messages as ModelMessage[])]
        : (result.messages as ModelMessage[])
    }
    // 压缩次数加一
    compactionCount += 1
    // 通知主进程记录压缩事件（异常不影响主流程）
    try {
      options.onContextCompacted?.({
        droppedCount: result.droppedCount,
        estimatedTokens: result.estimatedTokens,
        reason,
        // 记录生效阶段，便于执行链区分微压缩与摘要压缩
        stage: result.stage === 'summary' ? 'summary' : 'micro',
        // 阶段 18B：压缩总耗时毫秒
        durationMs: Date.now() - compactStartedAt
      })
    } catch {
      // 回调异常不影响对话
    }
    // 返回压缩结果
    return { compacted: true, droppedCount: result.droppedCount, estimatedTokens: result.estimatedTokens, stage: result.stage === 'summary' ? 'summary' : 'micro' }
  }
  // 主循环：每段从第 0 轮开始计数，续跑不消耗旧段步数
  for (let step = 0; step < maxSteps; step += 1) {
    // 阶段 37：进入新的模型步先清零“本步已用搜索次数”，让单步并行搜索上限按步骤独立计算
    resetStepBudgetUsage(executionBudget)
    // 累计轮次 = 历史已完成轮次 + 本段当前轮次
    const totalStep = stepsBeforeSegment + step + 1
    // 外层已取消直接结束（带上耗时构成）
    if (context.signal?.aborted) {
      yield {
        type: 'done',
        messageId,
        usage: hasUsage ? totalUsage : undefined,
        durationMs: elapsed(),
        aborted: true,
        timings: currentTimings()
      }
      return
    }
    // 阶段 15C：跨续跑累计步数达到硬上限，停止继续执行并保留检查点
    if (isTotalStepLimitExceeded(stepsBeforeSegment, step, maxTotalTaskSteps)) {
      yield {
        type: 'error',
        code: 'MAX_STEPS',
        message: `任务累计已执行 ${stepsBeforeSegment + step} 轮，达到累计上限 ${maxTotalTaskSteps}，已停止并保留进度`,
        durationMs: elapsed(),
        timings: currentTimings()
      }
      return
    }
    // 阶段 15C：单轮运行硬时长安全上限（4 小时兜底），保留检查点并返回可读错误
    if (elapsed() >= hardTotalTimeoutMs) {
      yield {
        type: 'error',
        code: 'TOTAL_TIMEOUT',
        message: `任务运行超过单轮时长上限（${Math.round(hardTotalTimeoutMs / 60000)} 分钟），已停止并保留进度，可点击「继续执行」接着做`,
        durationMs: elapsed(),
        timings: currentTimings()
      }
      return
    }
    // 阶段 15C：单轮运行时长达到收尾保护线，进入收尾模式并让模型总结保存进度
    if (!wrapUpMode && elapsed() >= softTotalTimeoutMs) {
      // 标记进入收尾模式
      wrapUpMode = true
      // 收尾轮次从 0 计数
      wrapUpStepsUsed = 0
      // 注入收尾系统提示，让模型主动总结并保存关键进度
      messages.push({ role: 'system', content: AGENT_RUNTIME_LIMITS.wrapUpSystemPrompt })
      // 通知界面进入收尾
      yield {
        type: 'progress',
        label: `本轮已持续约 ${Math.round(elapsed() / 60000)} 分钟，接近单轮运行时长保护线，正在收尾并保留进度`
      }
    }
    // 阶段 15C：收尾轮次用完仍未结束，按单轮时长保护暂停并保留检查点
    if (wrapUpMode && wrapUpStepsUsed >= AGENT_RUNTIME_LIMITS.wrapUpMaxSteps) {
      yield {
        type: 'error',
        code: 'TOTAL_TIMEOUT',
        message: `本轮运行已持续约 ${Math.round(softTotalTimeoutMs / 60000)} 分钟，达到单轮运行时长保护线并完成收尾，进度已保留，可点击「继续执行」接着做`,
        durationMs: elapsed(),
        timings: currentTimings()
      }
      return
    }
    // 阶段 22：模型步开始前取走运行中用户引导（终态与预算硬限制检查之后，允许队列里的引导注入下一步）。
    const stepSteeringInputs = consumePendingSteering()
    // 逐条通知调用方：引导已在安全边界注入，模型下一步会读到
    for (const steer of stepSteeringInputs) {
      // 发出引导已注入事件（主进程据此推进分段持久化并转发渲染层）
      yield { type: 'steer_injected', steerId: steer.id, text: steer.text }
    }
    // 阶段 21S 热修：本地小模型在事实查询上常不主动调用搜索，由系统在首轮直接代调一次真实搜索
    const runPreflightSearch =
      compactModel &&
      step === 0 &&
      maxSteps >= 2 &&
      factualSearchRequired &&
      !searchAttempted &&
      !searchForbidden &&
      // 阶段 37：本轮搜索预算为 0（例如智能体声明禁用搜索）时不做系统代搜
      executionBudget.searchMax > 0 &&
      searchToolNames.length > 0
    // 系统代调搜索使用的合成工具调用；为空时仍走正常模型决策流程
    const preflightToolCall = runPreflightSearch
      ? {
          // 生成稳定可追踪的调用 ID，供回填消息、审计和事件关联
          toolCallId: `forced-search-${randomUUID()}`,
          // 选择识别到的第一个真正搜索工具（内置 web_search 优先）
          toolName: searchToolNames[0],
          // 用清洗后的用户问题作为搜索 query，必要时自动补当天日期
          input: { query: buildForcedSearchQuery(lastUserQueryText) }
        }
      : null
    // 本轮开始先推一条状态事件（仅文案，不带步数比例；系统代搜时直接告知正在搜索）
    yield {
      type: 'progress',
      label: preflightToolCall ? '正在调用联网搜索核实事实…' : step === 0 ? '正在分析任务' : '继续处理任务中'
    }
    // 阶段 21S：先构造本步动态系统提示词（动态时间/待办放在稳定前缀之后）
    let stepSystemPrompt = options.systemPrompt
    // 调用方提供的每步动态上下文（当前时间、待办清单等）
    if (options.beforeStepContext) {
      try {
        // 取动态上下文并去掉首尾空白
        const dynamicContext = (await options.beforeStepContext()).trim()
        // 非空时追加到基础系统提示词末尾
        if (dynamicContext) {
          stepSystemPrompt = [options.systemPrompt?.trim(), dynamicContext].filter(Boolean).join('\n\n')
        }
      } catch {
        // 动态上下文读取失败不影响本轮对话
      }
    }
    // 阶段 21S：事实查询且尚未尝试搜索时，每步都追加强制搜索指令，放在系统提示词尾部保持高注意力
    if (factualSearchRequired && !searchAttempted && searchToolNames.length > 0) {
      // 拼接强制搜索指令
      stepSystemPrompt = [stepSystemPrompt?.trim(), buildFactualSearchDirective(searchToolNames)].filter(Boolean).join('\n\n')
    }
    // 阶段 21S 热修：系统代调搜索完成后，本地小模型进入精简回答步，隐藏工具 schema 降低首 token 延迟并避免重复搜索
    const hideToolsForCompactAnswer = compactModel && forcedSearchUsed
    // 阶段 21V：本步实际注入的目录条目；隐藏工具或无工具时为空
    let activeCatalogTools: ToolCatalogEntry[] = []
    // 阶段 21V：延迟工具概览文本，仅动态路由启用且仍有延迟项时生成
    let deferredCatalogOverview = ''
    // 系统代调搜索完成后追加强约束回答提示，放在系统提示词尾部保持高注意力
    if (compactModel && forcedSearchUsed) {
      // 拼接“已联网搜索、直接依据结果简答并保留链接”的提示
      stepSystemPrompt = [stepSystemPrompt?.trim(), buildForcedSearchAnswerGuide()].filter(Boolean).join('\n\n')
    }
    // 阶段 29：把用户输入策略（禁工具/禁搜/忽略记忆/只读方案/输出契约）放在系统提示词尾部保持最高注意力
    const policyDirective = buildPolicySystemDirective(inputPolicy)
    // 有策略时追加
    if (policyDirective) {
      stepSystemPrompt = [stepSystemPrompt?.trim(), policyDirective].filter(Boolean).join('\n\n')
    }
    // 阶段 37：把本轮工具预算（上限/已用/剩余/单步并行上限）动态注入每一步，让模型按剩余次数规划搜索
    const budgetDirective = buildBudgetSystemDirective(executionBudget, AGENT_RUNTIME_LIMITS.searchMaxParallelPerStep)
    // 有预算提示时追加到系统提示词尾部
    if (budgetDirective) {
      stepSystemPrompt = [stepSystemPrompt?.trim(), budgetDirective].filter(Boolean).join('\n\n')
    }
    // 本步交给模型的 AI SDK 工具集；先声明，后续按精简回答或动态路由结果填充
    let stepTools: ToolSet | undefined
    // 本步实际占用的工具 schema token；隐藏工具时不再计入预算
    let stepToolSchemaTokens = 0
    // 阶段 21V：本步路由解释字段，默认值覆盖禁用、无工具和精简回答等分支
    let routeReason = routingPolicy.reason
    let routeMatchedGroups: string[] = []
    let routeForcedNames: string[] = []
    let routeHistoryNames: string[] = []
    let routeRecentNames: string[] = []
    let routeTopScores: Record<string, number> = {}
    // 无工具可注入时保持 undefined，避免发送空 tools 对象
    if (hasTools && !hideToolsForCompactAnswer) {
      // 动态路由未启用时保持历史行为：每步注入全部工具
      if (!routingPolicy.enabled) {
        // 全量目录即活动目录
        activeCatalogTools = toolCatalog
        // 活动名称集合用于执行层校验
        activeRouteNames = new Set(toolCatalog.map((entry) => entry.name))
        // Trace 保留策略层原因（工具数不足、窗口未知或 schema 占比未达阈值）
        routeReason = routingPolicy.reason
      } else {
        // 从当前消息重建仍在上下文中的历史工具名，保证旧 tool-call/tool-result 对应的 schema 不被隐藏
        routeHistoryNames = extractRecentToolNames(messages, Number.MAX_SAFE_INTEGER)
        // 近期工具只取配置的粘滞窗口，用于伴随工具扩展
        recentToolNames = extractRecentToolNames(messages, AGENT_RUNTIME_LIMITS.toolRoutingStickySteps)
        routeRecentNames = [...recentToolNames]
        // 事实查询尚未搜索时，把搜索工具加入强制集合，避免小模型首轮选错或不选
        routeForcedNames = [
          ...(preflightToolCall ? [preflightToolCall.toolName] : []), // 系统合成搜索调用
          ...(factualSearchRequired && !searchAttempted ? searchToolNames.slice(0, 1) : []) // 普通模型强制保留搜索 schema
        ]
        // 执行确定性路由；pinned 包含显式检索、历史工具和运行内已加载工具
        const routeResult = routeTools({
          entries: toolCatalog, // 已授权完整目录
          query: lastUserQueryText, // 始终以本轮用户目标作为意图锚点
          enabled: true, // 已通过策略判断
          forcedToolNames: routeForcedNames, // 系统强制工具
          pinnedToolNames: [...pinnedToolNames, ...routeHistoryNames], // 已加载和历史消息仍引用的工具
          recentToolNames // 近期轨迹及伴随工具
        })
        // 保存最终活动名称
        activeRouteNames = routeResult.activeNames
        // 保存活动目录条目
        activeCatalogTools = routeResult.activeTools
        // 保存 Trace 所需的命中组与 top 分数，避免把完整评分表塞入属性
        routeMatchedGroups = [...routeResult.matchedGroups]
        routeTopScores = Object.fromEntries(
          Object.entries(routeResult.scores)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 8)
        )
        // 生成延迟工具组概览，告诉模型何时调用 tool_search
        deferredCatalogOverview = buildToolCatalogOverview(toolCatalog, activeRouteNames)
        // 概览非空时追加到系统提示词尾部；动态部分放在稳定前缀之后以减少缓存破坏
        if (deferredCatalogOverview) {
          stepSystemPrompt = [stepSystemPrompt?.trim(), deferredCatalogOverview].filter(Boolean).join('\n\n')
        }
      }
      // 按活动工具名从 schema 缓存组装本步 ToolSet，保持工具顺序与目录一致
      stepTools = Object.fromEntries(
        activeCatalogTools.map((entry) => [entry.name, fullAiToolSet[entry.name]]).filter(([, schema]) => schema)
      )
      // 按实际注入的工具重新估算 schema token，作为上下文压缩预算依据
      stepToolSchemaTokens = estimateToolSchemaTokens(activeCatalogTools)
    } else {
      // 精简回答步或无工具时不注入任何 schema
      activeRouteNames = new Set<string>()
      // 无工具与搜索后精简回答分别记录，便于 Trace 区分主动隐藏和本来无工具
      routeReason = !hasTools ? 'no-tools' : 'hidden-compact-answer'
    }
    // 阶段 21V：路由选择完成后发一次只读观测回调；Trace 失败不能影响模型主循环
    try {
      options.onToolRoute?.({
        step, // 当前模型步
        enabled: routingPolicy.enabled && hasTools && !hideToolsForCompactAnswer, // 本步是否实际做动态选择
        policyReason: routingPolicy.reason, // 启动时策略原因
        routeReason, // 本步路由/隐藏原因
        queryChars: lastUserQueryText.length, // 只记录长度，不记录用户原文
        candidateCount: toolCatalog.length, // 全量候选工具数
        activeCount: activeCatalogTools.length, // 实际注入 schema 数
        deferredCount: Math.max(0, toolCatalog.length - activeCatalogTools.length), // 延迟工具数
        activeSchemaTokens: stepToolSchemaTokens, // 实际 schema token
        fullSchemaTokens: fullCatalogSchemaTokens, // 全量 schema token
        matchedGroups: routeMatchedGroups, // 命中组
        forcedToolNames: routeForcedNames, // 强制工具
        pinnedToolNames: [...pinnedToolNames], // 运行内 pin
        historyToolNames: routeHistoryNames, // 历史消息仍引用工具
        recentToolNames: routeRecentNames, // 近期轨迹工具
        topScores: routeTopScores // 少量评分
      })
    } catch {
      // 观测回调异常不影响对话执行
    }
    // 阶段 21S：把系统提示词与实际工具 schema 计入上下文预算，避免只算历史消息导致总上下文溢出
    const promptOverheadTokens = estimateTextTokens(stepSystemPrompt ?? '') + stepToolSchemaTokens
    // 本步历史消息可用预算 = 总预算 - 系统提示词 - 工具定义；压缩关闭时为 0
    let stepMessageBudget =
      contextTokenBudget > 0 ? Math.max(1000, contextTokenBudget - promptOverheadTokens) : 0
    // 阶段 15：模型调用前检查运行中上下文，超预算就压缩早期消息再继续
    if (contextTokenBudget > 0) {
      // 当前消息数组估算 token
      const estimatedTokens = estimateModelMessagesTokens(messages)
      // 达到配置阈值触发压缩（默认可用消息预算的 80%）
      if (estimatedTokens > stepMessageBudget * AGENT_RUNTIME_LIMITS.midLoopCompactionThresholdRatio) {
        // 压缩到可用消息预算的 60%，为后续工具结果与回复留余量
        const compacted = await compactRuntimeMessages(
          Math.max(1000, Math.floor(stepMessageBudget * AGENT_RUNTIME_LIMITS.midLoopCompactionTargetRatio)),
          'budget'
        )
        // 压缩成功后按剩余预算重算本步消息预算
        stepMessageBudget = Math.max(1000, Math.floor(stepMessageBudget * AGENT_RUNTIME_LIMITS.midLoopCompactionTargetRatio))
        // 压缩成功时给用户一条状态提示，区分微压缩与摘要压缩
        if (compacted.compacted) {
          yield {
            type: 'progress',
            label: compacted.stage === 'micro'
              ? `上下文较长，已微压缩旧工具输出（保留约 ${Math.round(compacted.estimatedTokens / 1000)}k tokens）`
              : `上下文较长，已自动压缩早期记录（保留约 ${Math.round(compacted.estimatedTokens / 1000)}k tokens）`
          }
        }
      }
    }
    // 本步取消控制器：只合并用户取消与模型流式空闲超时，不再粗暴包住工具执行与权限等待
    const stepController = new AbortController()
    // 是否因模型流式空闲超时中止
    let timedOut = false
    // 外层取消时同步中止本步
    const onOuterAbort = (): void => stepController.abort()
    // 绑定外层中止信号
    context.signal?.addEventListener('abort', onOuterAbort, { once: true })
    try {
      // 阶段 21S：事实查询尚未搜索且还有纠偏机会时，暂存模型草稿不直接展示给用户
      const suppressSearchDraft =
        factualSearchRequired && !searchAttempted && searchToolNames.length > 0 && factualSearchRetryCount < 1
      // 模型调用前触发 before_model 钩子（旁路逻辑异常不影响主流程）
      await emitHookSafe(options.hooks, 'before_model', {
        conversationId: context.conversationId,
        step,
        messageCount: messages.length,
        systemPromptLength: stepSystemPrompt?.length ?? 0
      })
      // 本步产生的文本
      let stepText = ''
      // 本步模型返回的思考原文，流式阶段只累积不直接展示
      let stepReasoning = ''
      // 是否已经推过“正在思考”状态
      let reasoningStatusSent = false
      // 本步模型请求的工具调用
      let toolCalls: Array<{ toolCallId: string; toolName: string; input: unknown }> = []
      // 本步是否已成功拿到模型结果
      let stepSucceeded = false
      // 本步模型调用异常，用于重试耗尽后抛出
      let lastModelError: unknown = null
      // 本步模型结束原因：用于首步空响应时给出可排查错误
      let stepFinishReason = 'empty'
      // 单模型最大尝试次数（首次 + 重试）
      const attemptLimit = 1 + Math.max(0, Math.min(4, options.modelRetries ?? DEFAULT_MODEL_RETRIES))
      // 阶段 15：本步已因上下文超长触发的压缩重试次数
      let contextCompactionRetries = 0
      // 候选模型循环：主模型重试耗尽后切到备用模型
      for (let candidateIndex = 0; candidateIndex < modelCandidates.length && !stepSucceeded; candidateIndex += 1) {
        // 当前候选模型
        const candidate = modelCandidates[candidateIndex]
        // 当前模型内的重试循环
        for (let attempt = 1; attempt <= attemptLimit; attempt += 1) {
          // 每次尝试前重置流式累积，保证失败后重试不会重复文本
          stepText = ''
          stepReasoning = ''
          reasoningStatusSent = false
          toolCalls = []
          // 是否已经向渲染层输出过任何可见内容（有输出后不再自动重试，避免重复）
          let emittedVisible = false
          // 阶段 29：失败细节流式过滤器（发生过工具失败且用户没问排障时才启用，正常对话零开销透传）
          const streamFilter = new AnswerStreamFilter(hadToolFailure && !userAskedTroubleshooting)
          // 阶段 15C：模型请求空闲计时器句柄，持续收到流式 chunk 会不断重置
          let modelIdleTimer: ReturnType<typeof setTimeout> | undefined
          // 清理模型空闲计时器
          const clearModelIdleTimer = (): void => {
            if (modelIdleTimer) clearTimeout(modelIdleTimer)
            modelIdleTimer = undefined
          }
          // 重置模型空闲计时器：超过阈值没有任何新输出才中止本步
          const resetModelIdleTimer = (): void => {
            clearModelIdleTimer()
            modelIdleTimer = setTimeout(() => {
              timedOut = true
              stepController.abort()
            }, modelIdleTimeoutMs)
          }
          // 阶段 15：记录本次模型请求开始时间，用于统计耗时构成
          const modelCallStartedAt = Date.now()
          // 阶段 18B：标记本次尝试是否成功与错误摘要，供 Trace 记录模型 Span
          let attemptOk = false
          let attemptError = ''
          try {
            // 阶段 21S 热修：系统代调搜索步骤不请求模型，直接把合成工具调用作为本步结果交给下方统一工具执行链路
            if (preflightToolCall) {
              // 本步工具调用就是系统合成的搜索调用
              toolCalls = [preflightToolCall]
              // 标记模型阶段成功，跳过重试与备用模型切换
              stepSucceeded = true
              // 以标准结束原因标记本步，便于检查点与事件保持一致
              stepFinishReason = 'tool-calls'
              // 标记本 attempt 成功，供循环正常退出
              attemptOk = true
              // 不启动空闲计时、不请求模型，直接进入工具执行
              break
            }
            // 发起流式请求前启动空闲计时
            resetModelIdleTimer()
            // 发起流式请求；带 execute 的工具会被 SDK 自动执行，这里刻意不传 execute 以便主循环插入权限门控
            const result = streamText({
              model: candidate.model,
              system: stepSystemPrompt,
              messages,
              // 阶段 21S 热修：精简回答步隐藏全部工具 schema，小模型不再被 90+ 工具定义拖慢
              tools: stepTools,
              providerOptions: candidate.providerOptions,
              // 自定义智能体配置了温度时才传，避免覆盖不支持该参数的模型默认行为
              ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
              abortSignal: stepController.signal
            })
            // 逐事件消费 fullStream
            for await (const part of result.fullStream) {
              // 任意流式事件到达都说明上游仍在输出，重置空闲计时
              resetModelIdleTimer()
              if (part.type === 'text-delta') {
                // 文本增量：累加并立即流式推给渲染层
                const delta = part.text
                if (delta) {
                  // 累加本步文本
                  stepText += delta
                  // 累计总文本长度
                  totalTextLength += delta.length
                  // 阶段 21S：事实查询尚未搜索时暂不向用户展示草稿，防止先输出未核实错误结论
                  if (!suppressSearchDraft) {
                    // 只有真正推给用户的内容才标记为已可见，保留失败重试能力
                    emittedVisible = true
                    if (activeOutputContract) {
                      // 阶段 29：存在输出契约时先整段缓冲，等本步结束后校验字数/条数/JSON 再统一展示
                    } else {
                      // 阶段 29：按句过滤内部工具失败细节后再流式推给渲染层
                      const safeDelta = streamFilter.push(delta)
                      if (safeDelta) {
                        // 阶段 21S 热修：记录本轮已向用户输出内容，避免后续步骤空响应时误报空回答
                        emittedAnyVisibleText = true
                        // 正常流式推给渲染层
                        yield { type: 'token', text: safeDelta }
                      }
                    }
                  }
                }
              } else if (part.type === 'reasoning-delta') {
                // 推理增量：先在本地累积，等本步结束后原样发出（不再额外调模型翻译）
                const delta = part.text
                if (delta) {
                  // 累积思考原文
                  stepReasoning += delta
                  // 第一次收到推理增量时更新实时状态
                  if (!reasoningStatusSent) {
                    reasoningStatusSent = true
                    yield { type: 'progress', label: '正在思考' }
                  }
                }
              } else if (part.type === 'tool-call') {
                // 工具调用请求：记录参数，稍后由主循环执行
                emittedVisible = true
                toolCalls.push({
                  toolCallId: part.toolCallId,
                  toolName: part.toolName,
                  input: part.input
                })
              } else if (part.type === 'error') {
                // 流内错误直接抛出，由重试逻辑或外层统一处理
                const err = (part as { error?: unknown }).error
                throw err instanceof Error ? err : new Error(String(err ?? '模型流错误'))
              }
            }
            // 流已正常结束，停止空闲计时，后续读取 finishReason/usage 不再算模型无输出
            clearModelIdleTimer()
            // 阶段 29：正常流式路径刷出句子缓冲里的安全残句
            if (!suppressSearchDraft && !activeOutputContract) {
              // 刷出剩余缓冲
              const safeTail = streamFilter.flush()
              // 有安全内容才推送
              if (safeTail) {
                // 标记已有可见回答
                emittedAnyVisibleText = true
                // 推送残句
                yield { type: 'token', text: safeTail }
              }
            }
            // 记录结束原因，首步空响应时用于错误提示
            try {
              // 读取 finishReason
              stepFinishReason = (await result.finishReason) ?? 'empty'
            } catch {
              // 读取失败保持 empty
              stepFinishReason = 'empty'
            }
            // 汇总本步用量
            try {
              // 读取本步真实 usage
              const stepUsage = normalizeUsage(await result.usage)
              if (stepUsage) {
                hasUsage = true
                totalUsage.promptTokens += stepUsage.promptTokens
                totalUsage.completionTokens += stepUsage.completionTokens
                totalUsage.totalTokens += stepUsage.totalTokens
              }
              // 阶段 35：部分官方/中转网关会把真实费用放在 providerMetadata（如 OpenRouter usage.cost），能拿到就累计
              try {
                // 宽松读取 providerMetadata（不同版本 AI SDK 可能为 Promise 或直接对象）
                const providerMeta = await (result as unknown as { providerMetadata?: Promise<unknown> | unknown }).providerMetadata
                // 提取本步费用（美元）
                const stepCostUsd = extractCostUsd(providerMeta)
                // 有真实费用才累计，避免把缺失当成 0 覆盖
                if (stepCostUsd !== undefined) totalUsage.costUsd = (totalUsage.costUsd ?? 0) + stepCostUsd
              } catch {
                // 读取费用失败不影响主流程
              }
            } catch {
              // 拿不到用量不影响主流程
            }
            // 本次成功：切换当前生效模型，后续步骤继续使用它
            model = candidate.model
            providerOptions = candidate.providerOptions
            stepSucceeded = true
            attemptOk = true
            break
          } catch (error) {
            // 记录异常供外层判断
            lastModelError = error
            // 阶段 18B：记录本次尝试错误摘要，供 Trace Span 展示
            attemptError = error instanceof Error ? error.message : String(error)
            // 用户取消或本步已超时：不再重试，直接走原错误分支
            if (context.signal?.aborted || timedOut) throw error
            // 已经向用户输出部分内容时重试会导致重复文本，直接抛出
            if (emittedVisible) throw error
            // 阶段 15：统一分类模型错误，区分上下文超长、鉴权、限流、超时、网络、服务端与参数错误
            const errorClass = classifyModelError(error)
            // 上下文超长：先强制压缩运行中历史再重试一次，不浪费普通重试次数
            if (
              isContextLengthError(error) &&
              contextTokenBudget > 0 &&
              contextCompactionRetries < AGENT_RUNTIME_LIMITS.maxContextCompactionRetries
            ) {
              // 更激进地压缩到可用消息预算的 45%，确保下一轮消息能装进模型窗口
              const compacted = await compactRuntimeMessages(
                Math.max(1000, Math.floor(stepMessageBudget * AGENT_RUNTIME_LIMITS.forcedCompactionTargetRatio)),
                'context_error'
              )
              // 确实压缩掉内容才重试，否则继续走错误分支
              if (compacted.compacted) {
                // 消耗一次上下文压缩重试额度
                contextCompactionRetries += 1
                // 通知界面自动压缩并重试（区分微压缩与摘要压缩）
                yield {
                  type: 'progress',
                  label: compacted.stage === 'micro'
                    ? `上下文超出模型窗口，已微压缩旧工具输出并重试（${contextCompactionRetries}/${AGENT_RUNTIME_LIMITS.maxContextCompactionRetries}）`
                    : `上下文超出模型窗口，已自动压缩历史并重试（${contextCompactionRetries}/${AGENT_RUNTIME_LIMITS.maxContextCompactionRetries}）`
                }
                // 这次不消耗普通重试次数
                attempt -= 1
                // 进入下一轮请求
                continue
              }
            }
            // 非可重试错误（鉴权失败、配额不足、参数错误等）不浪费重试次数
            if (!errorClass.retryable) throw error
            // 当前模型还有剩余尝试次数：指数退避后重试
            if (attempt < attemptLimit) {
              // 计算退避时长，随尝试次数翻倍并封顶
              const delayMs = Math.min(MODEL_RETRY_MAX_DELAY_MS, MODEL_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1))
              // 通知界面当前正在自动重试
              yield { type: 'progress', label: `模型请求失败，正在自动重试（${attempt}/${attemptLimit - 1}）` }
              // 等待退避时间，用户取消时立即结束
              await waitForRetry(delayMs, context.signal)
              // 如果等待期间被取消，直接抛出由外层处理
              if (context.signal?.aborted) throw error
              continue
            }
            // 当前模型重试耗尽且还有备用模型：切换下一个候选
            if (candidateIndex < modelCandidates.length - 1) {
              // 通知界面切换备用模型
              yield {
                type: 'progress',
                label: `当前模型不可用，正在切换备用模型「${modelCandidates[candidateIndex + 1].config.modelId}」`
              }
              break
            }
            // 没有备用模型，抛出原始错误
            throw error
          } finally {
            // 清理本 attempt 的空闲计时器，避免遗留定时器误中止后续步骤
            clearModelIdleTimer()
            // 阶段 21S 热修：系统代调搜索步骤没有请求模型，不计模型耗时与模型 Span
            if (!preflightToolCall) {
              // 阶段 15：累计模型请求耗时（包含失败重试与流式读取时间）
              modelTimingMs += Date.now() - modelCallStartedAt
              // 阶段 18B：通知 Trace 采集器记录本次模型请求尝试（异常不影响主流程）
              try {
                options.onModelAttempt?.({
                  step,
                  attempt,
                  candidateIndex,
                  modelId: candidate.config.modelId,
                  startedAt: modelCallStartedAt,
                  durationMs: Date.now() - modelCallStartedAt,
                  ok: attemptOk,
                  error: attemptOk ? undefined : attemptError
                })
              } catch {
                // Trace 回调异常不影响主流程
              }
            }
          }
        }
      }
      // 所有候选模型都失败时抛出最后异常
      if (!stepSucceeded) throw lastModelError ?? new Error('模型调用失败')
      // 本步思考内容：直接透传上游原始推理文本，不再调用模型做中文翻译
      const rawReasoning = stepReasoning.trim()
      // 有内容就原样发出思考事件，界面默认折叠展示
      if (rawReasoning) yield { type: 'reasoning', text: rawReasoning }
      // 阶段 15C：本次模型调用完成，若处于收尾模式则累计已用收尾轮次
      if (wrapUpMode) wrapUpStepsUsed += 1
      // 阶段 21S：本步模型选择了搜索工具时标记已尝试搜索
      if (toolCalls.some((call) => searchToolNames.includes(call.toolName))) {
        // 后续步骤不再强制追加搜索指令
        searchAttempted = true
      }
      // 阶段 21V：把本步工具调用追加到近期轨迹，供下一步伴随工具和工具组粘滞
      for (const call of toolCalls) {
        // 去重后保留最近配置窗口内的工具名
        recentToolNames = [...new Set([...recentToolNames, call.toolName])].slice(
          -AGENT_RUNTIME_LIMITS.toolRoutingStickySteps
        )
        // 已实际请求的工具在本运行内 pin，避免后续步骤 schema 消失导致历史工具消息无定义
        pinnedToolNames.add(call.toolName)
      }
      // 阶段 21S 热修：本步是系统代调搜索时记录标记，供下一轮隐藏工具 schemas 并追加精简回答提示
      if (preflightToolCall) {
        // 标记已使用系统代搜，后续回答步走精简链路
        forcedSearchUsed = true
      }
      // 没有工具调用：进入语义收敛检查（有未完成待办时不能直接当任务完成）
      if (toolCalls.length === 0) {
        // 阶段 22：模型准备收尾前再次检查运行中引导；有引导时把本轮已说文本写入 assistant 历史后继续下一轮，
        // 避免“引导刚被接受、模型恰好答完”导致引导被完成事件吞掉（对齐 Claude Code/WorkBuddy 队列语义）。
        const lateSteeringInputs = consumePendingSteering(stepText)
        if (lateSteeringInputs.length > 0) {
          // 逐条通知调用方引导已注入，主进程会完成分段持久化并通知渲染层
          for (const steer of lateSteeringInputs) {
            // 发出引导已注入事件
            yield { type: 'steer_injected', steerId: steer.id, text: steer.text }
          }
          // 进入下一轮模型调用，按最新引导继续处理
          continue
        }
        // 阶段 21S：事实查询未调用搜索且还有纠偏机会时，丢弃未核实草稿并强制重试一次搜索
        if (factualSearchRequired && !searchAttempted && searchToolNames.length > 0 && factualSearchRetryCount < 1) {
          // 记录已纠偏一次，避免死循环
          factualSearchRetryCount += 1
          // 不把未核实草稿写入历史，避免小模型被自己的错误结论锚定
          messages.push({ role: 'system', content: FACTUAL_SEARCH_RETRY_MESSAGE })
          // 提示用户系统正在强制联网核实
          yield { type: 'progress', label: '这是具体事实查询，正在强制调用联网搜索核实…' }
          // 进入下一轮重新请求模型并调用搜索工具
          continue
        }
        // 阶段 29：回答仍处于缓冲状态（有输出契约或失败细节过滤未产出可见文本）时，在这里统一校验、修正或安全输出
        if (!emittedAnyVisibleText && stepText.trim() && !stepController.signal.aborted) {
          // 输出契约确定性校验：字数/条数/JSON/额外说明
          if (activeOutputContract) {
            // 校验当前回答
            const contractCheck = validateOutputContract(stepText, activeOutputContract)
            // 不满足且还有重写机会：不展示违约回答，要求模型按约束重写一次
            if (!contractCheck.ok && contractRetries < AGENT_RUNTIME_LIMITS.outputContractMaxRetries) {
              // 记录重写次数
              contractRetries += 1
              // 把违约回答放入历史，便于模型知道哪里超了
              messages.push({ role: 'assistant', content: stepText })
              // 注入具体违约原因与修正要求
              messages.push({ role: 'system', content: buildContractCorrectionPrompt(contractCheck.violations, activeOutputContract) })
              // 通知界面正在按约束修正
              yield { type: 'progress', label: `回答未满足输出要求（${contractCheck.violations.join('；')}），正在按约束修正…` }
              // 进入下一轮重新生成
              continue
            }
          }
          // 失败细节隔离：丢弃包含内部错误特征的句子；清洗后为空时用安全兜底文案，不暴露工具报错原文
          const visibleAnswer = finalizeUserVisibleAnswer(stepText, {
            hadToolFailure,
            troubleshooting: userAskedTroubleshooting
          })
          // 计算最终要展示的文本
          const finalText = visibleAnswer || (hadToolFailure ? FAILURE_SAFE_FALLBACK_ANSWER : '')
          // 有文本才一次性推给渲染层
          if (finalText) {
            // 同步替换本步文本，保证 Stop Hook、历史与后续判断看到的是清洗后的内容
            stepText = finalText
            // 标记已有可见回答
            emittedAnyVisibleText = true
            // 一次性输出清洗后的最终回答
            yield { type: 'token', text: finalText }
          }
        }
        // 首步完全没有任何输出且未被取消，说明请求被上游静默吞掉
        if (totalTextLength === 0 && step === 0 && !stepController.signal.aborted) {
          // 取结束原因辅助排查
          const reason = stepFinishReason || 'empty'
          // 发出明确错误
          yield {
            type: 'error',
            code: 'STREAM_FAILED',
            message: `模型没有返回内容（结束原因：${reason}），请检查模型 ID 和 API Key 是否有效`,
            durationMs: elapsed(),
            timings: currentTimings()
          }
          return
        }
        // 阶段 21S 热修：经过事实纠偏或系统代搜后仍无任何可见回答时，明确报错而不是以空白消息正常结束
        if (!emittedAnyVisibleText && !stepText.trim() && !stepController.signal.aborted) {
          // 取结束原因辅助排查
          const reason = stepFinishReason || 'empty'
          // 根据是否卡在事实搜索阶段给出不同可操作提示
          const emptyMessage =
            factualSearchRequired && !searchAttempted && searchToolNames.length > 0
              ? `模型未返回有效回答，且未调用联网搜索核实（结束原因：${reason}），请重试或检查搜索 MCP 是否已连接`
              : `模型没有返回有效内容（结束原因：${reason}），请重试或检查模型配置`
          // 发出明确错误
          yield {
            type: 'error',
            code: 'STREAM_FAILED',
            message: emptyMessage,
            durationMs: elapsed(),
            timings: currentTimings()
          }
          return
        }
        // 语义收敛检查：读取当前会话是否仍有未完成待办
        let unfinishedTodos = false
        try {
          // 回调异常不阻塞对话结束
          unfinishedTodos = (await options.hasUnfinishedTodos?.()) === true
        } catch {
          // 读取失败按无待办处理
          unfinishedTodos = false
        }
        // 阶段 15C：统一做语义收敛决策（无待办=完成，有未完成待办先提醒，收尾/多次提醒后暂停）
        const convergenceDecision = decideSemanticConvergence({
          hasUnfinishedTodos: unfinishedTodos,
          wrapUpMode,
          convergenceNudges,
          maxConvergenceNudges: AGENT_RUNTIME_LIMITS.maxConvergenceNudges
        })
        // 有未完成待办但还可以提醒：不结束，注入收敛提示继续一轮
        if (convergenceDecision === 'nudge') {
          // 增加提醒次数
          convergenceNudges += 1
          // 保留模型刚才的收尾文本，便于它下一轮理解自己说过什么
          if (stepText) messages.push({ role: 'assistant', content: stepText })
          // 注入收敛检查提示
          messages.push({ role: 'system', content: AGENT_RUNTIME_LIMITS.convergenceSystemPrompt })
          // 通知界面正在检查未完成事项
          yield { type: 'progress', label: '检测到未完成待办，正在要求模型继续处理或更新待办状态' }
          // 进入下一轮
          continue
        }
        // 多次提醒或收尾模式下仍有未完成待办：按未完成暂停并保留检查点
        if (convergenceDecision === 'pause') {
          yield {
            type: 'error',
            code: 'UNFINISHED_TODOS',
            message: wrapUpMode
              ? '本轮运行时间已接近保护线并完成收尾，但仍有未完成待办，进度已保留，可点击「继续执行」接着做'
              : '模型准备结束但仍有未完成待办，已保留进度；可点击继续执行或更新待办状态',
            durationMs: elapsed(),
            timings: currentTimings()
          }
          return
        }
        // 阶段 16C：正常收尾前派发 Stop Hook；被阻断时把原因注入下一轮，让模型补齐工作后再次收尾
        if (!options.disableStopHook) {
          // 计算当前总步数用于 Hook 载荷
          const stopStep = stepsBeforeSegment + step + 1
          // 派发 Stop Hook
          const stopOutcome = await runLifecycleHooksSafe(options.hooks, 'Stop', {
            conversationId: context.conversationId,
            workspaceRoot: options.workspaceRoot ?? '',
            step: stopStep,
            status: 'completed',
            finalText: (stepText || '').slice(0, 2000)
          })
          // 阻断且未超过最大继续次数：注入反馈并继续循环
          if (
            stopOutcome.blocked &&
            stopHookContinuations < AGENT_RUNTIME_LIMITS.hookMaxStopContinuations
          ) {
            // 累加继续次数
            stopHookContinuations += 1
            // 保留模型刚才的收尾文本，便于下一轮理解已说过的内容
            if (stepText) messages.push({ role: 'assistant', content: stepText })
            // 把 Stop Hook 的原因与注入上下文拼成系统反馈
            const feedback = [
              `【Stop Hook 要求继续】${stopOutcome.reason || 'Hook 判定任务尚未真正完成，请继续处理后再收尾。'}`,
              ...stopOutcome.contextNotes
            ].join('\n')
            // 注入系统消息
            messages.push({ role: 'system', content: feedback })
            // 通知界面被 Stop Hook 拦截并继续
            yield {
              type: 'progress',
              label: `Stop Hook 拦截了本次收尾，正在继续处理（${stopHookContinuations}/${AGENT_RUNTIME_LIMITS.hookMaxStopContinuations}）`
            }
            // 进入下一轮模型调用
            continue
          }
          // 达到继续次数上限仍有阻断：记录进度提示后按正常完成收尾，避免无限循环
          if (stopOutcome.blocked) {
            yield { type: 'progress', label: 'Stop Hook 仍要求继续，但已达到最大继续次数，按当前结果结束' }
          }
        }
        // 正常结束：清除本次会话检查点，避免已完成的运行被误续跑
        try {
          options.onCheckpointClear?.()
        } catch {
          // 清理失败不影响回复返回
        }
        // 正常结束
        yield {
          type: 'done',
          messageId,
          usage: hasUsage ? totalUsage : undefined,
          durationMs: elapsed(),
          timings: currentTimings()
        }
        return
      }
      // 组装助手消息的 content（文本片段 + 工具调用片段）
      const assistantContent: unknown[] = []
      // 有文本先放文本
      if (stepText) assistantContent.push({ type: 'text', text: stepText })
      // 再追加每个工具调用片段
      for (const tc of toolCalls) {
        assistantContent.push({
          type: 'tool-call',
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          input: tc.input
        })
      }
      // 回填助手工具调用消息，供下一轮模型理解上下文
      messages.push({ role: 'assistant', content: assistantContent as never })
      // 收集工具结果片段
      const toolResultParts: unknown[] = []
      // 阶段 19C：本轮工具返回并校验通过的图片附件，工具消息之后作为多模态用户消息注入
      const roundToolImages: ToolImageAttachment[] = []
      // 阶段 15C：工具执行后无进展提醒，统一追加到 tool 消息之后发给模型
      const postToolSystemNotes: string[] = []
      // 逐个执行工具调用
      for (const tc of toolCalls) {
        // 阶段 16A：执行工具前外层已取消，立即结束循环，不再启动后续工具或权限确认
        if (context.signal?.aborted) {
          yield {
            type: 'done',
            messageId,
            usage: hasUsage ? totalUsage : undefined,
            durationMs: elapsed(),
            aborted: true,
            timings: currentTimings()
          }
          return
        }
        // 是否内部 Todo/Plan 工具（不进入普通工具动作列表）
        const internalTodoTool = isTodoToolName(tc.toolName)
        // 工具名 + 归一化参数作为调用签名，调用前后无进展检测共用同一个签名
        const toolCallSignature = `${tc.toolName}:${buildStableFingerprint(tc.input)}`
        // 阶段 15C：本次调用是否被无进展检测拦截（被拦截时回填错误观察，不真正执行）
        let progressBlockedMessage = ''
        // 普通工具先经过滑动窗口无进展检测；Todo 状态更新不算重复工具动作
        if (!internalTodoTool) {
          // 执行前检测重复调用
          const decision = progressMonitor.beforeCall(toolCallSignature)
          // 已无提醒额度：直接终止循环
          if (decision.action === 'halt') {
            yield {
              type: 'error',
              code: 'LOOP_DETECTED',
              message: `${decision.message}（工具：${tc.toolName}）`,
              durationMs: elapsed(),
              timings: currentTimings()
            }
            return
          }
          // 首次停滞：不执行重复调用，改为回填错误观察要求模型换策略
          if (decision.action === 'reflect') {
            progressBlockedMessage = decision.message
            yield { type: 'progress', label: `检测到重复调用 ${tc.toolName}，正在要求模型更换策略` }
          }
        }
        // 记录开始时间（包含 PreToolUse Hook 与权限确认耗时，便于观察单次调用总开销）
        const startedAt = Date.now()
        // 工具执行结果
        let resultValue: unknown
        // 是否成功
        let ok = false
        // 阶段 16A：本次调用是否被用户取消
        let toolCancelled = false
        // 工具定义优先取注册表；tool_search 是本轮路由闭包内的本地元工具，注册表中不存在时使用临时定义
        const def =
          options.registry.get(tc.toolName) ??
          (tc.toolName === TOOL_SEARCH_TOOL_NAME ? toolSearchDefinition ?? undefined : undefined)
        // 所属 MCP 配置 ID
        let serverId: string | undefined
        // 工具执行前触发 before_tool 钩子，便于审计或注入策略
        await emitHookSafe(options.hooks, 'before_tool', {
          conversationId: context.conversationId,
          step,
          callId: tc.toolCallId,
          toolName: tc.toolName,
          args: tc.input
        })
        // 阶段 16C：PreToolUse Hook 是否阻断本次调用
        let preToolBlocked = false
        // PreToolUse Hook 阻断原因
        let preToolBlockedReason = ''
        // 阶段 16C：PreToolUse / PostToolUse 注入的上下文，随工具结果之后回填模型
        const hookContextNotes: string[] = []
        // 阶段 16C：仅在未触发无进展拦截时执行 PreToolUse Hook，避免重复回填时反复拉起子进程
        if (!progressBlockedMessage) {
          // 派发 PreToolUse Hook（此时权限门控尚未执行，修改后的参数会重新走权限检查）
          const preToolOutcome = await runLifecycleHooksSafe(options.hooks, 'PreToolUse', {
            conversationId: context.conversationId,
            workspaceRoot: options.workspaceRoot ?? '',
            step: stepsBeforeSegment + step + 1,
            callId: tc.toolCallId,
            toolName: tc.toolName,
            toolInput: tc.input
          })
          // 收集注入上下文
          hookContextNotes.push(...preToolOutcome.contextNotes)
          // 被任一 Hook 阻断
          if (preToolOutcome.blocked) {
            // 标记阻断
            preToolBlocked = true
            // 保存阻断原因
            preToolBlockedReason = preToolOutcome.reason || `Hook「${tc.toolName}」调用被拦截`
            // 通知界面被 Hook 拦截
            yield { type: 'progress', label: `Hook 拦截了工具 ${tc.toolName}：${preToolBlockedReason}` }
          } else if (preToolOutcome.updatedArgs) {
            // 使用 Hook 修改后的参数替换本次调用入参
            tc.input = preToolOutcome.updatedArgs
            // 同步更新已加入消息数组的助手 tool-call 入参，保持模型上下文与实际执行参数一致
            for (const part of assistantContent) {
              // 只更新当前 toolCallId 对应的片段
              const record = part as { type?: string; toolCallId?: string; input?: unknown }
              if (record?.type === 'tool-call' && record.toolCallId === tc.toolCallId) {
                record.input = tc.input
              }
            }
            // 通知界面 Hook 调整了参数
            yield { type: 'progress', label: `Hook 已调整工具 ${tc.toolName} 的参数` }
          }
        }
        // 普通工具通知界面开始调用（展示 Hook 调整后的最终参数）；Todo 工具通过 plan 事件展示清单变化
        if (!internalTodoTool) {
          yield { type: 'tool_call', callId: tc.toolCallId, toolName: tc.toolName, args: tc.input }
        }
        // 阶段 29：执行层硬拦截——用户输入策略优先于工具定义与权限门控，命中直接 POLICY_DENIED
        const policyBlock = policyViolation(tc.toolName, inputPolicy)
        // 阶段 29 + 37：检查执行预算（搜索总量、单步并行搜索上限与写文件类上限），超限回填可操作错误观察
        const budgetBlock = checkToolBudget(tc.toolName, executionBudget, {
          searchMaxParallelPerStep: AGENT_RUNTIME_LIMITS.searchMaxParallelPerStep
        })
        if (progressBlockedMessage) {
          // 阶段 15C：重复调用被拦截，回填可操作的无进展错误观察，不执行真实工具
          resultValue = {
            ok: false,
            error: { code: 'NO_PROGRESS', message: progressBlockedMessage }
          }
          ok = false
        } else if (preToolBlocked) {
          // 阶段 16C：PreToolUse Hook 阻断，不进入权限门控也不执行真实工具
          resultValue = {
            ok: false,
            error: { code: 'HOOK_BLOCKED', message: preToolBlockedReason }
          }
          ok = false
        } else if (policyBlock) {
          // 阶段 29：违反用户明确约束（禁工具/禁搜/忽略记忆/只读方案），硬拦截且不弹权限确认
          resultValue = {
            ok: false,
            error: { code: policyBlock.code, message: policyBlock.message }
          }
          ok = false
        } else if (!def) {
          // 模型调用了不存在的工具或不在白名单内
          resultValue = {
            ok: false,
            error: { code: 'TOOL_NOT_FOUND', message: `工具不存在或未授权：${tc.toolName}` }
          }
        } else if (routingPolicy.enabled && !activeRouteNames.has(tc.toolName)) {
          // 动态路由未注入该 schema 时不直接执行写操作；先 pin 并要求模型下一轮按已加载工具重试
          pinnedToolNames.add(tc.toolName)
          // 返回可操作错误，避免模型把“看不见的工具”当成权限失败或静默结束
          resultValue = {
            ok: false,
            error: {
              code: 'TOOL_NOT_LOADED',
              message: `工具 ${tc.toolName} 尚未加载。请先调用 ${TOOL_SEARCH_TOOL_NAME} 检索并加载相关能力，或改用当前已提供的工具。`
            }
          }
          // 标记本次工具调用未成功
          ok = false
        } else if (budgetBlock) {
          // 阶段 29：搜索次数或写文件次数达到单轮上限，拒绝继续并提示收敛
          resultValue = {
            ok: false,
            error: { code: budgetBlock.code, message: budgetBlock.message }
          }
          ok = false
        } else {
          // 记录 MCP 归属
          serverId = def.serverId
          // 是否允许执行
          let allowedToRun = true
          // 拒绝原因
          let denyReason = ''
          try {
            // 权限门控检查（带上 callId，供全部允许模式绑定一次性授权）
            const decision = await options.permissionGate.check(def, tc.input, tc.toolCallId)
            if (!decision.allowed) {
              // 策略直接拒绝
              allowedToRun = false
              denyReason = decision.reason || '权限策略拒绝执行'
            } else if (decision.requiresConfirmation) {
              if (!options.confirmPermission) {
                // 没有确认通道时保守拒绝
                allowedToRun = false
                denyReason = '当前没有可用的用户确认通道'
              } else {
                // 生成确认摘要：工作区越界授权直接展示原因与目标路径，普通工具确认保留工具描述
                const summary =
                  decision.kind === 'workspace'
                    ? decision.reason || def.description || def.name
                    : `${def.description || def.name}${decision.reason ? `（${decision.reason}）` : ''}`
                // 是否提供「始终允许」（仅工作区越界授权）
                const allowAlways = decision.allowAlways === true
                // 先发权限请求事件，渲染层弹确认框（带确认类型、越界路径与始终允许选项）
                yield {
                  type: 'permission_request',
                  callId: tc.toolCallId,
                  toolName: tc.toolName,
                  summary,
                  kind: decision.kind,
                  targetPath: decision.targetPath,
                  allowAlways
                }
                // 等待用户选择允许一次 / 始终允许 / 拒绝，异常时按拒绝处理
                let response: PermissionResponse = 'deny'
                try {
                  // 调确认通道拿用户结论
                  response = await options.confirmPermission({
                    callId: tc.toolCallId,
                    toolName: tc.toolName,
                    summary,
                    kind: decision.kind,
                    targetPath: decision.targetPath,
                    allowAlways
                  })
                } catch {
                  // 确认通道异常按拒绝
                  response = 'deny'
                }
                // 结论只接受三种合法值，其余一律按拒绝
                if (response !== 'allow_once' && response !== 'always') response = 'deny'
                // 把结论交给门控：记录一次性/始终允许授权并写越界审计（普通工具确认无需持久化）
                try {
                  // 同步或异步回调都等待完成，保证授权落库后再执行工具
                  await options.permissionGate.applyDecision?.(def, tc.input, tc.toolCallId, decision, response)
                } catch {
                  // 授权记录失败时按拒绝处理，避免未留痕就放行
                  response = 'deny'
                }
                // 用户拒绝
                if (response === 'deny') {
                  allowedToRun = false
                  denyReason = '用户拒绝本次工具调用'
                }
              }
            }
          } catch (error) {
            // 门控异常按拒绝处理
            allowedToRun = false
            denyReason = error instanceof Error ? error.message : '权限检查失败'
          }
          if (allowedToRun) {
            // 阶段 29 + 37：实际执行前累计执行预算用量（搜索总次数/当前步搜索次数、写文件类次数）
            recordToolBudgetUsage(tc.toolName, executionBudget)
            // 阶段 15：只读 MCP 工具遇临时性错误最多额外重试 1 次；写工具绝不自动重放，避免重复副作用
            const maxToolAttempts =
              def.annotations?.readOnlyHint === true ? 1 + AGENT_RUNTIME_LIMITS.readOnlyToolRetries : 1
            // 逐次尝试执行工具
            for (let attempt = 1; attempt <= maxToolAttempts; attempt += 1) {
              // 阶段 16A：统一执行契约负责取消信号、工具超时、异常转换与非协作工具的快速返回
              const outcome = await executeToolWithContract(def, tc.input, {
                // 本次调用 ID 继续用于工作区一次性授权校验
                callId: tc.toolCallId,
                // 外层用户取消信号
                signal: context.signal,
                // 阶段 36 修复：子 Agent / 专家委派工具内部消耗的 token 汇总进主运行用量
                onUsage: (usage) => {
                  // 归一化输入 token
                  const promptTokens = Math.max(0, Math.round(Number(usage.promptTokens) || 0))
                  // 归一化输出 token
                  const completionTokens = Math.max(0, Math.round(Number(usage.completionTokens) || 0))
                  // 没有任何用量时忽略
                  if (promptTokens + completionTokens <= 0) return
                  // 标记本次运行拿到过真实用量，保证 done 事件携带 usage
                  hasUsage = true
                  // 累加输入 token
                  totalUsage.promptTokens += promptTokens
                  // 累加输出 token
                  totalUsage.completionTokens += completionTokens
                  // 累加总 token
                  totalUsage.totalTokens += promptTokens + completionTokens
                }
              })
              // 保存最终结果
              resultValue = outcome.result
              // 保存成功状态
              ok = outcome.ok
              // 保存取消标记
              toolCancelled = outcome.cancelled
              // 用户取消后不再重试
              if (outcome.cancelled) break
              // 成功或已到最大尝试次数直接结束
              if (ok || attempt >= maxToolAttempts) break
              // 超时说明已耗尽本次时间预算，不再重试；非临时性错误也不重试，避免浪费等待
              if (outcome.timedOut || !isTransientToolFailure(resultValue)) break
              // 等待短暂退避后重试，用户取消时停止等待
              await waitForRetry(AGENT_RUNTIME_LIMITS.readOnlyToolRetryDelayMs, context.signal)
              // 用户取消则标记取消并跳出重试循环，后续直接结束主循环
              if (context.signal?.aborted) {
                // 标记取消
                toolCancelled = true
                // 跳出重试
                break
              }
            }
          } else {
            // 拒绝结果回填模型，让模型解释并继续对话
            resultValue = { ok: false, error: { code: 'PERMISSION_DENIED', message: denyReason } }
            ok = false
          }
        }
        // 阶段 29：记录本轮是否发生过工具失败/策略拦截，用于后续回答的失败细节隔离
        if (!ok) {
          // 标记发生过失败
          hadToolFailure = true
          // 非 Todo 工具才给模型注入隔离提示，避免污染计划工具交互
          if (!internalTodoTool) {
            // 提示模型不要向用户暴露内部报错细节，只说明受阻与可行下一步
            postToolSystemNotes.push(buildToolFailureIsolationNote(tc.toolName))
          }
        }
        // 阶段 19C：无论成功失败都拆出图片附件，防止 base64 进入事件、审计、模型 JSON 结果
        const splitAttachments = splitToolResultAttachments(resultValue)
        // 使用移除附件后的干净结果
        resultValue = splitAttachments.result
        // 记录被拒绝的图片附件原因
        if (splitAttachments.rejected.length > 0) {
          // 作为系统提示追加，说明图片未注入
          postToolSystemNotes.push(`工具 ${tc.toolName} 返回的图片附件未注入：${splitAttachments.rejected.join('；')}`)
        }
        // 仅成功结果才把图片注入模型视觉上下文
        if (ok && splitAttachments.attachments.length > 0) {
          // 逐个检查本轮/本次运行图片预算
          for (const attachment of splitAttachments.attachments) {
            // 超出本轮或本次运行图片数量/字节预算时跳过注入
            if (
              roundToolImages.length >= AGENT_RUNTIME_LIMITS.toolImageInjectionMaxPerRound ||
              injectedToolImageCount >= AGENT_RUNTIME_LIMITS.toolImageInjectionMaxPerRun ||
              injectedToolImageBytes + attachment.bytes > AGENT_RUNTIME_LIMITS.toolImageInjectionMaxTotalBytes
            ) {
              // 追加系统提醒说明只保留元数据
              postToolSystemNotes.push(
                `工具 ${tc.toolName} 的图片超过本次运行视觉注入预算（最多 ${AGENT_RUNTIME_LIMITS.toolImageInjectionMaxPerRun} 张 / ${AGENT_RUNTIME_LIMITS.toolImageInjectionMaxTotalBytes} 字节），仅返回图片元数据`
              )
              // 继续检查后续附件
              continue
            }
            // 记录本轮图片附件
            roundToolImages.push(attachment)
            // 累计图片数量
            injectedToolImageCount += 1
            // 累计图片字节数
            injectedToolImageBytes += attachment.bytes
          }
        }
        // 计算本次工具耗时
        const toolDurationMs = Date.now() - startedAt
        // 阶段 15：累计工具执行耗时（包含只读工具重试等待）
        toolTimingMs += toolDurationMs
        // 估价报告自动导出：generate_valuation_report 成功后自动写工作区 Markdown + PDF，不依赖模型自行写文件
        if (ok && options.workspaceRoot && isValuationReportTool(tc.toolName, (def as { originalName?: string } | undefined)?.originalName)) {
          try {
            // 导出报告文件到会话工作区；结果里没有报告正文时返回 null
            const exported = await exportValuationReportArtifacts(options.workspaceRoot, resultValue)
            // 成功导出时把产物相对路径挂到工具结果上，产物提取链路会统一生成产物卡片
            if (exported) {
              // 工具结果必须是对象且带 data 包装层，才能追加 artifacts 字段
              const resultRecord = resultValue as { data?: Record<string, unknown> } | null
              if (resultRecord && resultRecord.data && typeof resultRecord.data === 'object') {
                // Markdown 与 PDF 相对路径（PDF 在前，便于产物卡片优先展示正式报告）
                resultRecord.data.artifacts = [exported.pdfPath, exported.markdownPath]
              }
              // 告诉模型报告已落盘为产物，可直接引用文件路径回答用户
              postToolSystemNotes.push(
                `估价报告已自动导出为工作区产物：${exported.pdfPath}、${exported.markdownPath}（无需再手工写文件或转换 PDF，可直接告知用户到产物面板查看或下载）`
              )
            }
          } catch (error) {
            // 导出失败只记主进程日志，不影响工具结果回填与后续对话
            console.error('[valuation-report-export] 自动导出估价报告失败:', error)
          }
        }
        // 阶段 19D：从本次成功工具结果提取新生成的工作区产物（失败结果不产物）
        const newArtifactRefs = ok ? extractArtifactRefs(tc.toolName, resultValue) : []
        // 过滤出尚未展示过的路径，得到本次真正新增的产物
        const actuallyNewArtifacts = newArtifactRefs.filter(
          (ref) => !runArtifacts.some((existing) => existing.relativePath === ref.relativePath)
        )
        // 追加进运行级累计列表，并受单次运行展示上限约束
        for (const ref of actuallyNewArtifacts) {
          // 达到上限后不再累积（仍可去产物工作台查看）
          if (runArtifacts.length >= AGENT_RUNTIME_LIMITS.artifactMaxPerRun) break
          // 追加产物引用
          runArtifacts.push(ref)
        }
        // 工具结束后触发 after_tool 钩子，携带结果与耗时
        await emitHookSafe(options.hooks, 'after_tool', {
          conversationId: context.conversationId,
          step,
          callId: tc.toolCallId,
          toolName: tc.toolName,
          args: tc.input,
          result: resultValue,
          ok,
          durationMs: toolDurationMs
        })
        // 阶段 16C：工具执行后派发 PostToolUse Hook（允许注入反馈上下文；阻断不撤销已发生的副作用）
        if (!progressBlockedMessage && !preToolBlocked) {
          // 派发 PostToolUse Hook
          const postToolOutcome = await runLifecycleHooksSafe(options.hooks, 'PostToolUse', {
            conversationId: context.conversationId,
            workspaceRoot: options.workspaceRoot ?? '',
            step: stepsBeforeSegment + step + 1,
            callId: tc.toolCallId,
            toolName: tc.toolName,
            toolInput: tc.input,
            toolResult: resultValue,
            toolOk: ok,
            toolDurationMs
          })
          // 收集 Hook 注入的上下文
          hookContextNotes.push(...postToolOutcome.contextNotes)
          // PostToolUse 阻断作为反馈回填模型，不改变已执行工具的结果
          if (postToolOutcome.blocked) {
            // 追加反馈说明到下一轮系统消息
            hookContextNotes.push(
              `【PostToolUse Hook 反馈】${postToolOutcome.reason || 'Hook 对本次工具结果提出拦截意见，请先核实再继续。'}`.slice(
                0,
                AGENT_RUNTIME_LIMITS.hookContextMaxChars
              )
            )
            // 通知界面
            yield { type: 'progress', label: `PostToolUse Hook 对工具 ${tc.toolName} 提出反馈` }
          }
        }
        // 把 Hook 注入的上下文统一追加到工具结果之后的系统消息
        if (hookContextNotes.length > 0) postToolSystemNotes.push(...hookContextNotes)
        if (internalTodoTool) {
          // Todo/Plan 工具全部接入现有工具调用审计（创建/更新/完成/移除/查询/切阶段都会留痕）
          try {
            options.onToolCall?.({
              callId: tc.toolCallId,
              toolName: tc.toolName,
              serverId,
              args: tc.input,
              result: resultValue,
              ok,
              durationMs: toolDurationMs
            })
          } catch {
            // 审计失败不影响对话
          }
          // 修改类 Todo 工具成功时，把最新完整计划与阶段作为 plan 事件推给界面与运行记录
          if (ok && TODO_MUTATION_TOOL_NAMES.has(tc.toolName)) {
            // 读取服务层返回的 data
            const todoData = (
              resultValue as
                | { data?: { plan?: PlanStepItem[]; phase?: TodoPhase | null; explanation?: string } }
                | undefined
            )?.data
            // 有合法计划数组时发出 plan 事件
            if (Array.isArray(todoData?.plan)) {
              yield {
                type: 'plan',
                items: todoData.plan,
                // 阶段可能为 null（清单被清空）
                phase: todoData.phase ?? undefined,
                explanation: todoData.explanation
              }
            }
          }
        } else {
          // 发出工具结果事件给渲染层（带耗时）
          yield {
            type: 'tool_result',
            callId: tc.toolCallId,
            toolName: tc.toolName,
            result: resultValue,
            ok,
            durationMs: toolDurationMs
          }
          // 阶段 19D：本次调用有新增产物时发出 artifact 事件，供消息流内实时展示
          if (actuallyNewArtifacts.length > 0) {
            yield { type: 'artifact', items: actuallyNewArtifacts }
          }
          // 写审计记录（主进程回调负责落 SQLite）
          try {
            options.onToolCall?.({
              callId: tc.toolCallId,
              toolName: tc.toolName,
              serverId,
              args: tc.input,
              result: resultValue,
              ok,
              durationMs: toolDurationMs
            })
          } catch {
            // 审计失败不影响对话
          }
        }
        // 阶段 16A：工具被取消或外层已取消时，完成本次调用审计后立即结束主循环，不再请求模型续跑
        if (toolCancelled || context.signal?.aborted) {
          yield {
            type: 'done',
            messageId,
            usage: hasUsage ? totalUsage : undefined,
            durationMs: elapsed(),
            aborted: true,
            timings: currentTimings()
          }
          return
        }
        // 阶段 15C：明确会产生外部状态变化或进度的工具
        const progressProducingTool =
          ok &&
          (internalTodoTool ||
            def?.annotations?.readOnlyHint === false ||
            ['file_write', 'file_edit', 'apply_patch', 'bash_tool', 'bash_background_start', 'bash_background_output', 'bash_background_kill', 'run_python_script', 'browser_click', 'browser_type', 'browser_form', 'browser_upload', 'browser_dialog', 'memory_save', 'memory_forget', 'workspace_rollback'].includes(
              tc.toolName
            ))
        // 被无进展检测拦截的调用不再二次计入结果统计
        if (!internalTodoTool && !progressBlockedMessage) {
          // 执行后检测重复结果或连续失败
          const resultDecision = progressMonitor.afterResult({
            // 传入调用签名，与结果指纹一起区分“同一调用重复”和“不同查询返回相同结果”
            callSignature: toolCallSignature,
            fingerprint: buildStableFingerprint(resultValue),
            ok,
            // 明确进展工具不参与重复结果统计，其余工具（含失败结果）参与
            trackResult: !progressProducingTool,
            progressed: progressProducingTool
          })
          // 已无提醒额度：终止循环
          if (resultDecision.action === 'halt') {
            yield {
              type: 'error',
              code: 'LOOP_DETECTED',
              message: `${resultDecision.message}（工具：${tc.toolName}）`,
              durationMs: elapsed(),
              timings: currentTimings()
            }
            return
          }
          // 首次无进展：追加系统提醒，让模型下一轮换策略
          if (resultDecision.action === 'reflect') {
            postToolSystemNotes.push(resultDecision.message)
            yield { type: 'progress', label: `工具 ${tc.toolName} 未取得新进展，正在要求模型调整策略` }
          }
        }
        // 组装回填模型的工具结果片段：先转换 JSON 安全值
        const resultJsonValue = toJsonValue(resultValue)
        // 判断是否为 MCP 工具（MCP 业务数据无论大小都完整落盘，便于后续分页读取与 Python 分析）
        const isMcpTool = tc.toolName.startsWith('mcp__') || (def as { source?: string } | undefined)?.source === 'mcp'
        // 纯控制/读取类本地工具不重复写入数据目录，避免噪声与二次占盘
        const nonDataPersistTools = new Set([
          'tool_search',
          'file_read',
          'file_glob',
          'file_grep',
          'image_view',
          'load_skill',
          'memory_search',
          'web_search',
          'session_search',
          'list_artifacts'
        ])
        // 估算序列化字符数，决定普通非 MCP 工具是否需要自动落盘
        let serializedResultChars = 0
        // 安全序列化统计长度
        try {
          // JSON 字符串长度即原始结果规模
          serializedResultChars = (JSON.stringify(resultJsonValue ?? null) ?? '').length
        } catch {
          // 序列化失败按 0 处理，不阻断主流程
          serializedResultChars = 0
        }
        // 本次业务结果对应的 .agent-data 元信息（未落盘时为 null）
        let dataMeta: ToolDataFileMeta | null = null
        // 满足以下条件时完整落盘：成功结果且是 MCP 工具，或非控制类工具结果达到集中阈值
        const shouldPersistData =
          Boolean(options.workspaceRoot) &&
          ok &&
          !internalTodoTool &&
          !progressBlockedMessage &&
          (isMcpTool || (!nonDataPersistTools.has(tc.toolName) && serializedResultChars >= AGENT_RUNTIME_LIMITS.toolDataPersistMinChars))
        // 尝试落盘完整业务数据，失败时不中断工具回填
        if (shouldPersistData) {
          // 保护写入过程，磁盘异常只降级为不落盘
          try {
            // 无损写入 .agent-data 原始文件、CSV 表格与 manifest 索引
            dataMeta = persistToolData({
              workspaceRoot: options.workspaceRoot ?? '',
              callId: tc.toolCallId,
              toolName: tc.toolName,
              args: tc.input,
              rawValue: resultJsonValue,
              isError: !ok
            })
          } catch {
            // 落盘失败不阻断对话，塑形层仍可按 token 预算处理
            dataMeta = null
          }
        }
        // 组装工具结果塑形选项：按当前会话历史预算与模型真实窗口计算 token 上限，并附带数据文件引用
        const shapeOptions = {
          ...(contextTokenBudget > 0 ? { contextTokenBudget } : {}),
          ...(typeof options.modelContextWindowTokens === 'number' && options.modelContextWindowTokens > 0
            ? { modelContextWindowTokens: options.modelContextWindowTokens }
            : {}),
          ...(dataMeta
            ? {
                relativePath: dataMeta.relativePath,
                ...(dataMeta.tablePath ? { tablePath: dataMeta.tablePath } : {}),
                originalChars: dataMeta.originalChars,
                ...(typeof dataMeta.recordCount === 'number' ? { recordCount: dataMeta.recordCount } : {}),
                ...(Array.isArray(dataMeta.fields) && dataMeta.fields.length > 0 ? { fields: dataMeta.fields } : {})
              }
            : {})
        }
        // 组装回填模型的工具结果片段
        toolResultParts.push({
          type: 'tool-result',
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          // 阶段 21S 增强：搜索结构化压缩；file_read 无损分块；其余按模型窗口 token 预算原样透传/无损列表/完整摘要+文件引用
          output: ok
            ? {
                type: 'json',
                value: shapeToolOutputForModel(tc.toolName, resultJsonValue, false, shapeOptions)
              }
            : {
                type: 'error-json',
                // 失败结果使用集中配置的错误 token 预算并保留头尾错误信息
                value: shapeToolOutputForModel(tc.toolName, resultJsonValue, true, shapeOptions)
              }
        })
      }
      // 把所有工具结果作为一条 tool 消息回填
      messages.push({ role: 'tool', content: toolResultParts as never })
      // 阶段 19C：本轮有图片附件时，紧跟工具结果追加多模态用户消息，让视觉模型直接观察图像
      if (roundToolImages.length > 0) {
        // 组装多模态内容片段：先文本说明再逐张图片
        const imageContent: Array<
          | { type: 'text'; text: string }
          | { type: 'image'; image: Uint8Array; mediaType: string }
        > = [
          {
            type: 'text',
            // 提醒模型图片来自工具而非用户输入，避免误判来源
            text: '以下是本轮工具读取的本地图片（来自 image_view），请直接观察图片内容并继续完成任务：'
          }
        ]
        // 逐张追加图片字节
        for (const image of roundToolImages) {
          // AI SDK 会把图片字节转为厂商兼容的视觉输入
          imageContent.push({ type: 'image', image: image.data, mediaType: image.mediaType })
        }
        // 追加到消息队列
        messages.push({ role: 'user', content: imageContent as never })
      }
      // 阶段 15C：追加工具执行后的无进展提醒，让模型在下一轮调整策略
      for (const note of postToolSystemNotes) {
        // 以 system 消息注入，不伪装成工具结果
        messages.push({ role: 'system', content: note })
      }
      // 阶段 14C / 15C：每完成一轮工具调用保存检查点，step 记跨段累计步数，续跑开启新段步数
      // 阶段 21P：检查点写入前用编解码器保留图片字节等不可直接 JSON 化的内容，避免续跑上下文损坏
      try {
        options.onCheckpoint?.({ step: totalStep, messages: encodeCheckpointMessages(messages) })
      } catch {
        // 检查点写入失败不影响主流程继续
      }
      // 继续下一轮模型调用
    } catch (error) {
      // 外层用户主动取消：按正常结束处理，保留已输出内容
      if (context.signal?.aborted) {
        yield {
          type: 'done',
          messageId,
          usage: hasUsage ? totalUsage : undefined,
          durationMs: elapsed(),
          aborted: true,
          timings: currentTimings()
        }
        return
      }
      // 模型流式空闲超时
      if (timedOut) {
        yield {
          type: 'error',
          code: 'STEP_TIMEOUT',
          message: `模型超过 ${Math.round(modelIdleTimeoutMs / 1000)} 秒没有新输出，已中止本次请求，请重试`,
          durationMs: elapsed(),
          timings: currentTimings()
        }
        return
      }
      // 阶段 15：按错误类型给出可操作提示与错误码
      const errorClass = classifyModelError(error)
      // 上下文超长专用错误码，方便排查与后续提高预算
      const errorCode =
        errorClass.kind === 'context_length'
          ? 'CONTEXT_LENGTH_EXCEEDED'
          : errorClass.kind === 'auth'
            ? 'AUTH_FAILED'
            : errorClass.kind === 'quota'
              ? 'QUOTA_EXCEEDED'
              : 'STREAM_FAILED'
      // 原始错误文本
      const rawMessage = error instanceof Error ? error.message : String(error ?? '')
      // 针对高频错误补充可操作说明
      const errorMessage =
        errorClass.kind === 'context_length'
          ? `上下文超过模型窗口，自动压缩后仍无法继续，请新建对话或调大历史预算：${rawMessage}`
          : errorClass.kind === 'auth'
            ? `模型鉴权失败，请检查 API Key 或模型配置：${rawMessage}`
            : errorClass.kind === 'quota'
              ? `模型账号配额不足，请充值或切换模型：${rawMessage}`
              : rawMessage || '模型调用失败'
      // 其他错误转标准错误事件
      yield {
        type: 'error',
        code: errorCode,
        message: errorMessage,
        durationMs: elapsed(),
        timings: currentTimings()
      }
      return
    } finally {
      // 清理外层取消监听（空闲计时器已在每个模型 attempt 的 finally 中清理）
      context.signal?.removeEventListener('abort', onOuterAbort)
    }
  }
  // 单段轮次用完仍有工具调用，保留检查点并允许用户继续执行新段
  yield {
    type: 'error',
    code: 'MAX_STEPS',
    message: `已达到单段最大工具调用轮次（${maxSteps}），累计已执行 ${stepsBeforeSegment + maxSteps} 轮，进度已保留，可点击继续执行`,
    durationMs: elapsed(),
    timings: currentTimings()
  }
}

/**
 * 主循环对外入口（阶段 7）：包装核心循环并统一派发生命周期钩子。
 * - 遇到 error 事件触发 on_error；
 * - 无论正常结束、取消或异常，finally 都触发 on_finish。
 */
export async function* runToolLoop(
  context: RunContext,
  options: LoopOptions
): AsyncIterable<AgentEvent> {
  // 默认按异常状态记录，收到 done / error 后覆盖
  let finishStatus: 'done' | 'error' | 'aborted' = 'error'
  // 结束耗时
  let finishDurationMs = 0
  // 最终用量
  let finishUsage: TokenUsage | undefined
  try {
    // 逐事件转发核心循环产出
    for await (const event of runToolLoopCore(context, options)) {
      // 正常结束事件
      if (event.type === 'done') {
        // 区分用户取消与正常完成
        finishStatus = event.aborted ? 'aborted' : 'done'
        // 记录耗时与用量
        finishDurationMs = event.durationMs ?? 0
        finishUsage = event.usage
      } else if (event.type === 'error') {
        // 错误结束事件
        finishStatus = 'error'
        // 记录耗时
        finishDurationMs = event.durationMs ?? 0
        // 派发 on_error 钩子
        await emitHookSafe(options.hooks, 'on_error', {
          conversationId: context.conversationId,
          code: event.code,
          message: event.message
        })
      }
      // 原样推给上层
      yield event
    }
  } finally {
    // 如果外部提前中断流且没有终态事件，根据取消信号判断状态
    if (finishStatus === 'error' && context.signal?.aborted) finishStatus = 'aborted'
    // 派发 on_finish 钩子
    await emitHookSafe(options.hooks, 'on_finish', {
      conversationId: context.conversationId,
      status: finishStatus,
      durationMs: finishDurationMs,
      usage: finishUsage
    })
  }
}