/**
 * 阶段 18B + 20G：本地 Agent Trace / Span 采集器。
 * 设计参考 OpenTelemetry Trace 语义（trace_id / span_id / parent_span_id / kind / status / attributes）
 * 与 Codex / Claude Code 的本地可观测实践：一次运行一条 trace，根 span 为 agent.run，
 * 子 span 覆盖模型调用、工具调用、权限等待与上下文压缩，便于定位长尾耗时与失败环节。
 * 阶段 20G 升级：trace_id/span_id 采用 W3C Trace Context 格式（32/16 位十六进制），
 * 支持继承父 Trace 上下文（子 Agent / 定时任务挂回主链路），并提供 traceparent 构建/解析。
 * 本文件只负责内存采集与归一化，不直接依赖数据库，方便单元测试。
 */
import { randomBytes } from 'node:crypto'
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
import type {
  AgentTraceDetail,
  AgentTraceSpanKind,
  AgentTraceSpanStatus,
  AgentTraceSpanView,
  AgentTraceStatus
} from '../../shared/models'

/** 生成 W3C 兼容 trace ID：16 字节随机数的 32 位小写十六进制。 */
export function randomTraceId(): string {
  // 返回十六进制字符串
  return randomBytes(16).toString('hex')
}

/** 生成 W3C 兼容 span ID：8 字节随机数的 16 位小写十六进制。 */
export function randomSpanId(): string {
  // 返回十六进制字符串
  return randomBytes(8).toString('hex')
}

/** 构建 W3C traceparent 头（version 00，sampled=01）。 */
export function buildTraceparent(traceId: string, spanId: string, sampled = true): string {
  // 固定格式：版本-跟踪ID-父SpanID-采样标记
  return `00-${traceId}-${spanId}-${sampled ? '01' : '00'}`
}

/** 解析 W3C traceparent 头，非法时返回 null（trace-id/parent-id 全零视为非法）。 */
export function parseTraceparent(value: string | null | undefined): { traceId: string; spanId: string; sampled: boolean } | null {
  // 空值直接失败
  if (!value) return null
  // 按规范正则拆四段：version-trace_id-parent_id-flags
  const match = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i.exec(value.trim())
  // 格式不符失败
  if (!match) return null
  // 全零 trace-id / parent-id 非法
  if (/^0+$/.test(match[2]) || /^0+$/.test(match[3])) return null
  // 返回解析结果，sampled 取 flags 末位 1
  return { traceId: match[2].toLowerCase(), spanId: match[3].toLowerCase(), sampled: (parseInt(match[4], 16) & 1) === 1 }
}

/** 创建 Trace 采集器所需的运行元信息。 */
export interface TraceMeta {
  /** 租户 ID（多租户隔离）。 */
  tenantId: string
  /** 用户 ID（账号隔离）。 */
  userId: string
  /** 会话 ID。 */
  conversationId: string
  /** 助手消息 ID，运行开始前可为空串。 */
  messageId: string
  /** 智能体 ID。 */
  agentId: string
  /** 当前模型 ID。 */
  modelId: string
  /** 运行开始时间（毫秒时间戳）。 */
  startedAt: number
}

/** 采集器可选继承上下文（阶段 20G：子 Agent / 后台任务 / 定时任务挂回父链路）。 */
export interface TraceInheritOptions {
  /** 继承的 trace ID（不传时新生成）。 */
  traceId?: string
  /** 根 span 的父 span ID（跨进程挂到父服务的 span 下；不传表示独立根）。 */
  rootParentSpanId?: string
}

/** 开启一个子 span 的入参。 */
export interface StartSpanInput {
  /** span 名称（如 model.generate、tool.read_file）。 */
  name: string
  /** span 类型。 */
  kind: AgentTraceSpanKind
  /** 父 span ID；不传时挂到根 span。 */
  parentSpanId?: string
  /** 开始时间毫秒，默认当前时间。 */
  startedAt?: number
  /** 结构化属性（会自动裁剪敏感超长字符串）。 */
  attributes?: Record<string, unknown>
}

/** 结束 span 的入参。 */
export interface EndSpanInput {
  /** 结束状态。 */
  status?: AgentTraceSpanStatus
  /** 结束时间毫秒，默认当前时间。 */
  endedAt?: number
  /** 追加/覆盖属性。 */
  attributes?: Record<string, unknown>
  /** 错误摘要。 */
  error?: string
}

/** 内部缓存的 span（对外转换为 snake_case 视图）。 */
interface TraceSpanDraft {
  // span 唯一 ID
  id: string
  // 父 span ID
  parentSpanId: string
  // span 名称
  name: string
  // span 类型
  kind: AgentTraceSpanKind
  // 状态
  status: AgentTraceSpanStatus
  // 开始时间毫秒
  startedAt: number
  // 结束时间毫秒（未结束为 0）
  endedAt: number
  // 属性对象
  attributes: Record<string, unknown>
  // 错误摘要
  error: string
}

/** 把任意属性值变成可安全序列化的 JSON，并裁剪超长字符串。 */
function sanitizeAttributeValue(value: unknown): unknown {
  // 最大字符串长度来自共享配置
  const maxChars = AGENT_RUNTIME_LIMITS.traceMaxAttributeChars
  // 字符串直接截断
  if (typeof value === 'string') {
    return value.length > maxChars ? `${value.slice(0, maxChars)}...[truncated]` : value
  }
  // 数字/布尔/空值原样返回
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  // 对象尝试 JSON 序列化后截断，失败退回字符串
  try {
    const text = JSON.stringify(value)
    if (text === undefined) return null
    return text.length > maxChars ? `${text.slice(0, maxChars)}...[truncated]` : text
  } catch {
    return String(value).slice(0, maxChars)
  }
}

/** 归一化属性表，限制单 span 属性数量避免膨胀。 */
function sanitizeAttributes(attributes?: Record<string, unknown>): Record<string, unknown> {
  // 无属性返回空对象
  if (!attributes) return {}
  // 结果对象
  const result: Record<string, unknown> = {}
  // 最多保留 32 个属性，按插入顺序
  for (const [key, value] of Object.entries(attributes).slice(0, 32)) {
    // 值为 undefined 跳过
    if (value === undefined) continue
    // 写入安全值
    result[key] = sanitizeAttributeValue(value)
  }
  // 返回属性
  return result
}

/** 把内部 span 草稿转为共享视图与数据库字段。 */
function toSpanView(span: TraceSpanDraft): AgentTraceSpanView {
  // 已结束用 endedAt，未结束用 0
  const endedAtMs = span.endedAt > 0 ? span.endedAt : 0
  // 耗时毫秒
  const durationMs = endedAtMs > 0 ? Math.max(0, endedAtMs - span.startedAt) : 0
  // 返回视图
  return {
    id: span.id,
    traceId: '',
    parentSpanId: span.parentSpanId,
    name: span.name,
    kind: span.kind,
    status: span.status,
    startedAt: new Date(span.startedAt).toISOString(),
    endedAt: endedAtMs > 0 ? new Date(endedAtMs).toISOString() : '',
    durationMs,
    attributes: span.attributes,
    error: span.error
  }
}

/** 把毫秒时间转成 ISO 字符串，非法时间回退当前时间。 */
function toIso(ms: number): string {
  // 合法时间直接转
  if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString()
  // 否则用当前时间
  return new Date().toISOString()
}

/** 一次 Agent 运行的 Trace 采集器（支持嵌套 span 与最终落库快照）。 */
export class TraceRecorder {
  /** trace 唯一 ID（满足 OTel trace_id 语义，使用 UUID）。 */
  readonly traceId: string
  /** 根 span ID。 */
  readonly rootSpanId: string
  /** 最终状态。 */
  private status: AgentTraceStatus = 'running'
  /** 结束时间毫秒。 */
  private endedAtMs = 0
  /** 当前助手消息 ID（阶段 20G：start 事件到达后可补写，创建采集器时可为空串）。 */
  private messageId: string
  /** 根属性。 */
  private attributes: Record<string, unknown>
  /** span 列表，根 span 在第一位。 */
  private readonly spans: TraceSpanDraft[] = []
  /** 是否已因超过 span 上限而丢弃过 span。 */
  private droppedSpans = 0

  /** 构造采集器并自动创建根 span（agent.run）。 */
  constructor(
    private readonly meta: TraceMeta,
    inherit?: TraceInheritOptions
  ) {
    // 继承或新生成 trace ID
    this.traceId = inherit?.traceId || randomTraceId()
    // 继承或新生成根 span ID
    this.rootSpanId = randomSpanId()
    // 初始消息 ID（可为空串，start 事件后补写）
    this.messageId = meta.messageId
    // 根属性记录模型、智能体与状态
    this.attributes = sanitizeAttributes({
      modelId: meta.modelId,
      agentId: meta.agentId
    })
    // 根 span（父 ID 可为跨进程继承值）
    this.spans.push({
      id: this.rootSpanId,
      parentSpanId: inherit?.rootParentSpanId ?? '',
      name: 'agent.run',
      kind: 'agent',
      status: 'unset',
      startedAt: meta.startedAt,
      endedAt: 0,
      attributes: { modelId: meta.modelId, agentId: meta.agentId },
      error: ''
    })
  }

  /** 开始一个子 span，超过上限时返回空串并丢弃，避免单轮异常任务无限膨胀。 */
  startSpan(input: StartSpanInput): string {
    // 检查 span 上限
    if (this.spans.length >= AGENT_RUNTIME_LIMITS.traceMaxSpans) {
      // 记录丢弃数量
      this.droppedSpans += 1
      // 返回空 ID 表示未创建
      return ''
    }
    // 生成 span ID
    // 生成 W3C 格式 span ID
    const id = randomSpanId()
    // 校验父 span：不传或不存在时挂到根 span
    const parentExists =
      input.parentSpanId && this.spans.some((span) => span.id === input.parentSpanId)
    // 写入 span
    this.spans.push({
      id,
      parentSpanId: parentExists ? (input.parentSpanId as string) : this.rootSpanId,
      name: input.name,
      kind: input.kind,
      status: 'unset',
      startedAt: input.startedAt ?? Date.now(),
      endedAt: 0,
      attributes: sanitizeAttributes(input.attributes),
      error: ''
    })
    // 返回 span ID
    return id
  }

  /** 结束指定 span；空 ID 或已结束/不存在时安全忽略。 */
  endSpan(spanId: string, input: EndSpanInput = {}): void {
    // 空 ID 不处理
    if (!spanId) return
    // 查找 span
    const span = this.spans.find((item) => item.id === spanId)
    // 不存在不处理
    if (!span) return
    // 已结束不覆盖
    if (span.endedAt > 0) return
    // 结束时间（不早于开始时间）
    const endedAt = Math.max(span.startedAt, input.endedAt ?? Date.now())
    // 写入结束时间与状态
    span.endedAt = endedAt
    span.status = input.status ?? 'ok'
    // 合并属性
    if (input.attributes) {
      span.attributes = { ...span.attributes, ...sanitizeAttributes(input.attributes) }
    }
    // 记录错误摘要
    if (input.error) span.error = String(input.error).slice(0, AGENT_RUNTIME_LIMITS.traceMaxAttributeChars)
  }

  /** 记录一个瞬时事件 span（开始即结束，例如 hook 执行完成）。 */
  addInstantSpan(input: StartSpanInput & { status?: AgentTraceSpanStatus; error?: string }): string {
    // 已发生时间
    const at = input.startedAt ?? Date.now()
    // 开始 span
    const id = this.startSpan({ ...input, startedAt: at })
    // 立即结束
    this.endSpan(id, { status: input.status, endedAt: at, error: input.error })
    // 返回 ID
    return id
  }

  /** 更新根 span 的附加属性（例如最终 usage、退出原因）。 */
  setRootAttributes(attributes: Record<string, unknown>): void {
    // 合并根属性
    this.attributes = { ...this.attributes, ...sanitizeAttributes(attributes) }
    // 同步到根 span
    const root = this.spans[0]
    if (root) root.attributes = { ...root.attributes, ...sanitizeAttributes(attributes) }
  }

  /** 结束整条 trace；重复调用只生效第一次。 */
  finish(status: AgentTraceStatus, options?: { endedAt?: number; error?: string; attributes?: Record<string, unknown> }): void {
    // 已结束直接返回
    if (this.endedAtMs > 0) return
    // 结束时间
    const endedAt = Math.max(this.meta.startedAt, options?.endedAt ?? Date.now())
    // 根 span 状态映射
    const rootStatus: AgentTraceSpanStatus = status === 'completed' ? 'ok' : status === 'error' ? 'error' : 'unset'
    // 结束根 span
    this.endSpan(this.rootSpanId, { status: rootStatus, endedAt, attributes: options?.attributes, error: options?.error })
    // 结束仍未关闭的子 span（例如异常中断时遗留的工具 span）
    for (const span of this.spans) {
      if (span.endedAt === 0) {
        span.endedAt = endedAt
        span.status = rootStatus
        if (options?.error && !span.error) span.error = options.error.slice(0, AGENT_RUNTIME_LIMITS.traceMaxAttributeChars)
      }
    }
    // 写入状态
    this.status = status
    this.endedAtMs = endedAt
    // 补记丢弃 span 数
    if (this.droppedSpans > 0) this.attributes.droppedSpans = this.droppedSpans
  }

  /** 阶段 20G：start 事件到达后补写助手消息 ID（采集器提前创建时消息 ID 尚不可知）。 */
  setMessageId(id: string): void {
    // 仅在原值为空时写入，避免覆盖
    if (!this.messageId && id) this.messageId = id
  }

  /** 生成可落库的完整 Trace 详情（含所有 span）。 */
  snapshot(): AgentTraceDetail {
    // 结束时间（未结束时用当前时间）
    const endedAt = this.endedAtMs > 0 ? this.endedAtMs : Date.now()
    // 逐条转视图并补 traceId
    const spans = this.spans.map((span) => ({ ...toSpanView(span), traceId: this.traceId }))
    // 返回详情
    return {
      traceId: this.traceId,
      conversationId: this.meta.conversationId,
      messageId: this.messageId,
      status: this.status,
      startedAt: toIso(this.meta.startedAt),
      endedAt: this.endedAtMs > 0 ? toIso(this.endedAtMs) : '',
      durationMs: Math.max(0, endedAt - this.meta.startedAt),
      spanCount: spans.length,
      errorSpanCount: spans.filter((span) => span.status === 'error').length,
      attributes: { ...this.attributes },
      spans
    }
  }
}

/** 阶段 40：按 traceId 做确定性头采样（同一 trace 在同采样率下结果稳定，便于复现与测试）。 */
export function shouldSampleTrace(traceId: string, sampleRate: number): boolean {
  // 非法或非正采样率一律不采样
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return false
  // 采样率 >= 1 全量采样
  if (sampleRate >= 1) return true
  // 取 traceId 前 8 位十六进制作为分桶值
  const hex = (traceId || '').replace(/[^0-9a-fA-F]/g, '').slice(0, 8)
  // traceId 不合法时保守放行，避免丢数据
  if (hex.length < 8) return true
  // 分成 10000 个桶
  const bucket = parseInt(hex, 16) % 10000
  // 命中桶即采样
  return bucket < Math.floor(sampleRate * 10000)
}

/**
 * 阶段 40：按 OpenTelemetry GenAI 语义约定派生属性（不改写本地自定义属性）。
 * 映射：agent → invoke_agent；model → chat；tool.<name>（排除 tool.route）→ execute_tool；
 * 补充 gen_ai.agent.id/name、gen_ai.request.model、gen_ai.tool.name、gen_ai.tool.call.id、
 * gen_ai.conversation.id、gen_ai.usage.input_tokens/output_tokens 与 error.type。
 */
export function deriveGenAiAttributes(
  trace: AgentTraceDetail,
  span: AgentTraceSpanView
): { semanticName: string; attributes: Record<string, unknown> } {
  // span 原属性
  const attrs = span.attributes ?? {}
  // 根 span 属性
  const rootAttrs = trace.attributes ?? {}
  // 是否为根运行 span
  const isRootAgent = span.kind === 'agent' && span.name === 'agent.run'
  // 派生属性
  const out: Record<string, unknown> = {}
  // 语义 span 名默认沿用原名（非 GenAI 语义 span 不改名）
  let semanticName = span.name
  // 根 Agent 运行
  if (isRootAgent) {
    // 操作名
    out['gen_ai.operation.name'] = 'invoke_agent'
    // Agent ID 与名称（当前未存展示名，统一用 agentId）
    const agentId = typeof rootAttrs.agentId === 'string' && rootAttrs.agentId ? rootAttrs.agentId : 'yunqi-agent'
    out['gen_ai.agent.id'] = agentId
    out['gen_ai.agent.name'] = agentId
    // 模型名
    if (typeof rootAttrs.modelId === 'string' && rootAttrs.modelId) out['gen_ai.request.model'] = rootAttrs.modelId
    // 会话 ID
    if (trace.conversationId) out['gen_ai.conversation.id'] = trace.conversationId
    // 整轮 Token 用量（根 span 汇总）
    const inputTokens = Number(rootAttrs.promptTokens)
    if (Number.isFinite(inputTokens) && inputTokens > 0) out['gen_ai.usage.input_tokens'] = inputTokens
    const outputTokens = Number(rootAttrs.completionTokens)
    if (Number.isFinite(outputTokens) && outputTokens > 0) out['gen_ai.usage.output_tokens'] = outputTokens
    // 语义 Span 名：invoke_agent {agentName}
    semanticName = `invoke_agent ${agentId}`
  } else if (span.kind === 'model') {
    // 模型请求
    out['gen_ai.operation.name'] = 'chat'
    // 模型名（优先 span 上的 modelId，其次根 span）
    const modelId =
      typeof attrs.modelId === 'string' && attrs.modelId
        ? attrs.modelId
        : typeof rootAttrs.modelId === 'string'
          ? rootAttrs.modelId
          : ''
    if (modelId) {
      out['gen_ai.request.model'] = modelId
      semanticName = `chat ${modelId}`
    }
    // 会话 ID
    if (trace.conversationId) out['gen_ai.conversation.id'] = trace.conversationId
    // 单次模型 span 自带 Token 时一并输出（当前仅根 span 汇总）
    const prompt = Number(attrs.promptTokens)
    if (Number.isFinite(prompt) && prompt > 0) out['gen_ai.usage.input_tokens'] = prompt
    const completion = Number(attrs.completionTokens)
    if (Number.isFinite(completion) && completion > 0) out['gen_ai.usage.output_tokens'] = completion
  } else if (span.kind === 'agent') {
    // 子 Agent / 后台 Agent
    out['gen_ai.operation.name'] = 'invoke_agent'
    const agentName =
      typeof attrs.subagent === 'string' && attrs.subagent
        ? attrs.subagent
        : typeof attrs.agentId === 'string' && attrs.agentId
          ? attrs.agentId
          : 'subagent'
    out['gen_ai.agent.name'] = agentName
    semanticName = `invoke_agent ${agentName}`
    if (trace.conversationId) out['gen_ai.conversation.id'] = trace.conversationId
  } else if (span.kind === 'tool' && span.name !== 'tool.route') {
    // 工具执行（tool.route 是路由决策内部 span，不映射）
    out['gen_ai.operation.name'] = 'execute_tool'
    // 工具名（优先属性，其次 span 名去掉前缀）
    const toolName =
      typeof attrs.toolName === 'string' && attrs.toolName
        ? attrs.toolName
        : span.name.startsWith('tool.')
          ? span.name.slice(5)
          : span.name
    out['gen_ai.tool.name'] = toolName
    // 工具调用 ID
    if (typeof attrs.callId === 'string' && attrs.callId) out['gen_ai.tool.call.id'] = attrs.callId
    // 会话 ID
    if (trace.conversationId) out['gen_ai.conversation.id'] = trace.conversationId
    // 语义 Span 名：execute_tool {toolName}
    semanticName = `execute_tool ${toolName}`
  }
  // 错误类型（Span 失败且原属性没有 error.type 时补默认值）
  if (span.status === 'error' && attrs['error.type'] === undefined) {
    // 优先用显式 errorType 属性
    out['error.type'] = typeof attrs.errorType === 'string' && attrs.errorType ? attrs.errorType : 'error'
  }
  // 返回语义名与派生属性
  return { semanticName, attributes: out }
}

/**
 * 把本地 Trace 组装成 OTLP JSON 结构（resourceSpans/scopeSpans/spans），
 * 字段沿用 OpenTelemetry 命名；阶段 40 补充 GenAI 语义属性与语义 Span 名。
 */
export function buildOtlpJsonPayload(trace: AgentTraceDetail, serviceName: string): unknown {
  // 时间字符串转纳秒
  const toUnixNano = (iso: string): string => {
    const ms = Date.parse(iso)
    return String((Number.isFinite(ms) ? ms : 0) * 1_000_000)
  }
  // 状态码映射：ok→1，error→2，unset→0
  const toStatusCode = (status: string): number => (status === 'ok' ? 1 : status === 'error' ? 2 : 0)
  // 属性值转 OTLP AnyValue：Token 用量类整数用 intValue，其余沿用 double/bool/string
  const toOtlpValue = (key: string, value: unknown): Record<string, unknown> => {
    // 数字：gen_ai.usage.* 且为整数时用 intValue（OTLP JSON 规范为字符串）
    if (typeof value === 'number') {
      if (key.startsWith('gen_ai.usage.') && Number.isInteger(value)) return { intValue: String(value) }
      return { doubleValue: value }
    }
    // 布尔
    if (typeof value === 'boolean') return { boolValue: value }
    // 其余转字符串
    return { stringValue: String(value) }
  }
  // 组装 OTLP 结构
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: serviceName } },
            { key: 'conversation.id', value: { stringValue: trace.conversationId } }
          ]
        },
        scopeSpans: [
          {
            scope: { name: 'yunqi-agent-trace', version: '2' },
            spans: trace.spans.map((span) => {
              // 派生 GenAI 语义属性与语义名
              const genAi = deriveGenAiAttributes(trace, span)
              // 合并属性：保留自定义属性，再补不存在的 gen_ai.* 键
              const merged: Record<string, unknown> = { ...(span.attributes ?? {}) }
              for (const [key, value] of Object.entries(genAi.attributes)) {
                if (merged[key] === undefined) merged[key] = value
              }
              // 返回 OTLP Span
              return {
                traceId: span.traceId,
                spanId: span.id,
                parentSpanId: span.parentSpanId || '',
                // 阶段 40：使用 GenAI 语义 Span 名（非语义 span 保持原名）
                name: genAi.semanticName,
                kind: span.kind === 'agent' ? 1 : 3,
                startTimeUnixNano: toUnixNano(span.startedAt),
                endTimeUnixNano: toUnixNano(span.endedAt || span.startedAt),
                attributes: Object.entries(merged).map(([key, value]) => ({
                  key,
                  value: toOtlpValue(key, value)
                })),
                status: {
                  code: toStatusCode(span.status),
                  ...(span.error ? { message: span.error } : {})
                }
              }
            })
          }
        ]
      }
    ]
  }
}

/**
 * 把本地 Trace 导出为 OTLP JSON 文本（缩进美化，用于文件导出），
 * 服务名固定为桌面端默认值（HTTP 推送场景由导出器传入可配置服务名）。
 */
export function exportTraceAsOtlpJson(trace: AgentTraceDetail): string {
  // 组装结构后序列化输出
  return JSON.stringify(buildOtlpJsonPayload(trace, 'yunqi-desktop-agent'), null, 2)
}