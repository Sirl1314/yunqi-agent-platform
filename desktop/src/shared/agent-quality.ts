/**
 * 阶段 40 线上质量评估共享契约（单一事实来源）：
 * - 定义运行质量状态、失败归因标签、告警与评分阈值、用户反馈原因；
 * - 提供不依赖模型与网络的确定性评估函数，供主进程落库、IPC 汇总、界面展示与离线测试共用；
 * - 阈值与文案集中在此，禁止在业务层散落魔法数字或重复中文标签。
 */

/** 单轮运行质量状态：健康 / 预警 / 较差。 */
export type AgentRunQualityStatus = 'healthy' | 'warning' | 'poor'

/** 运行质量状态中文名（报告、面板与日志共用）。 */
export const AGENT_QUALITY_STATUS_LABELS: Record<AgentRunQualityStatus, string> = {
  healthy: '健康',
  warning: '预警',
  poor: '较差'
}

/** 失败归因标签编码（稳定英文码，落库与聚合用）。 */
export type AgentQualityLabelCode =
  | 'run_error'
  | 'aborted'
  | 'empty_response'
  | 'tool_failure'
  | 'tool_retry_loop'
  | 'no_progress'
  | 'budget_exhausted'
  | 'context_heavy_compaction'
  | 'slow_run'
  | 'high_token'

/** 单条质量标签。 */
export interface AgentQualityLabel {
  /** 稳定编码 */
  code: AgentQualityLabelCode
  /** 中文展示名 */
  label: string
  /** 严重级别：预警扣分较少，较差直接判 poor */
  severity: 'warning' | 'poor'
}

/** 标签默认元信息（编码 → 中文名与默认严重级别）。 */
export const AGENT_QUALITY_LABEL_META: Record<
  AgentQualityLabelCode,
  { label: string; severity: 'warning' | 'poor' }
> = {
  run_error: { label: '运行报错', severity: 'poor' },
  aborted: { label: '运行中止', severity: 'warning' },
  empty_response: { label: '空回答', severity: 'poor' },
  tool_failure: { label: '工具调用失败', severity: 'warning' },
  tool_retry_loop: { label: '重复调用循环', severity: 'warning' },
  no_progress: { label: '无进展 / 重复调用提醒', severity: 'poor' },
  budget_exhausted: { label: '触发运行预算保护', severity: 'warning' },
  context_heavy_compaction: { label: '高频上下文压缩', severity: 'warning' },
  slow_run: { label: '单轮耗时过长', severity: 'warning' },
  high_token: { label: '单轮 Token 偏高', severity: 'warning' }
}

/** 线上质量规则阈值（集中配置，避免散落魔法数字）。 */
export const AGENT_QUALITY_RULES = {
  /** 单轮耗时达到该毫秒数记为慢运行（默认 120 秒）。 */
  slowRunMs: 120_000,
  /** 单轮累计 Token 达到该值记为高消耗（默认 80k）。 */
  highTokenCount: 80_000,
  /** 单轮上下文压缩次数达到该值记为高频压缩（默认 3 次）。 */
  heavyCompactionCount: 3,
  /** 相同工具 + 相同参数连续出现的次数阈值（默认 3 次）。 */
  repeatToolCallThreshold: 3,
  /** 工具失败次数达到该值直接判较差（默认 3 次）。 */
  toolFailureCountPoor: 3,
  /** 工具失败率达到该值且至少失败 2 次判较差（默认 0.5）。 */
  toolFailureRatePoor: 0.5,
  /** 评分扣分：较差标签 */
  poorLabelPenalty: 35,
  /** 评分扣分：预警标签 */
  warningLabelPenalty: 10,
  /** 质量评分下限 */
  minScore: 0,
  /** 质量评分上限 */
  maxScore: 100,
  /** 单个反馈备注最大长度 */
  feedbackNoteMaxLength: 500,
  /** 单条反馈最多选择的原因数量 */
  feedbackMaxReasons: 6,
  /** 问题列表默认返回条数上限 */
  recentIssuesLimit: 20
} as const

/** 用户反馈评价枚举。 */
export type MessageFeedbackRating = 'up' | 'down' | 'none'

/** 用户反馈原因选项（界面与校验共用）。 */
export const AGENT_FEEDBACK_REASONS: Array<{ id: string; label: string }> = [
  { id: 'wrong_answer', label: '答非所问 / 答案错误' },
  { id: 'wrong_tool', label: '工具用错或漏用' },
  { id: 'fabrication', label: '编造信息 / 引用不实' },
  { id: 'format_issue', label: '格式或产物不符合要求' },
  { id: 'too_slow', label: '太慢 / 卡住' },
  { id: 'unsafe', label: '不安全或越权' },
  { id: 'other', label: '其他' }
]

/** 反馈视图（持久化记录与界面回显共用）。 */
export interface MessageFeedbackView {
  /** 助手消息 ID */
  messageId: string
  /** 评价 */
  rating: MessageFeedbackRating
  /** 原因 ID 列表 */
  reasons: string[]
  /** 备注 */
  note: string
}

/** 反馈原因合法 ID 集合。 */
const FEEDBACK_REASON_IDS = new Set(AGENT_FEEDBACK_REASONS.map((item) => item.id))

/** 校验并收敛反馈原因数组：只保留已知 ID、去重、截断数量上限。 */
export function normalizeFeedbackReasons(input: unknown): string[] {
  // 非数组按空数组处理
  if (!Array.isArray(input)) return []
  // 结果数组
  const result: string[] = []
  // 逐项校验
  for (const item of input) {
    // 只接受字符串
    if (typeof item !== 'string') continue
    // 去除空白
    const id = item.trim()
    // 未知原因忽略
    if (!FEEDBACK_REASON_IDS.has(id)) continue
    // 已存在跳过
    if (result.includes(id)) continue
    // 达到上限后停止
    if (result.length >= AGENT_QUALITY_RULES.feedbackMaxReasons) break
    // 记录合法原因
    result.push(id)
  }
  // 返回清洗结果
  return result
}

/** 校验并清洗反馈备注：去首尾空白并截断到最大长度。 */
export function normalizeFeedbackNote(input: unknown): string {
  // 非字符串按空串
  if (typeof input !== 'string') return ''
  // 去首尾空白
  const trimmed = input.trim()
  // 超长截断
  return trimmed.length > AGENT_QUALITY_RULES.feedbackNoteMaxLength
    ? trimmed.slice(0, AGENT_QUALITY_RULES.feedbackNoteMaxLength)
    : trimmed
}

/** 校验反馈评价是否合法。 */
export function isMessageFeedbackRating(value: unknown): value is MessageFeedbackRating {
  // 只允许 up / down / none
  return value === 'up' || value === 'down' || value === 'none'
}

/** 单轮运行质量指标（落库 JSON 与界面展示共用）。 */
export interface AgentQualityMetrics {
  /** 运行耗时毫秒 */
  durationMs: number
  /** 工具调用总次数 */
  toolCalls: number
  /** 工具调用失败次数 */
  failedToolCalls: number
  /** 工具失败率 0~1 */
  toolFailureRate: number
  /** 累计 Token（无终态 usage 时为 0） */
  totalTokens: number
  /** 上下文压缩次数 */
  compactionCount: number
  /** 相同工具 + 参数的最大重复次数 */
  maxRepeatedToolCall: number
  /** 失败工具名列表（去重） */
  failedToolNames: string[]
}

/** 单轮运行质量评估结果。 */
export interface AgentQualityEvaluation {
  /** 质量状态 */
  status: AgentRunQualityStatus
  /** 质量评分 0~100 */
  score: number
  /** 命中标签列表 */
  labels: AgentQualityLabel[]
  /** 指标明细 */
  metrics: AgentQualityMetrics
}

/** 构造一个标签（严重级别取默认值或覆盖值）。 */
function createLabel(code: AgentQualityLabelCode, severityOverride?: 'warning' | 'poor'): AgentQualityLabel {
  // 读取默认元信息
  const meta = AGENT_QUALITY_LABEL_META[code]
  // 返回标签
  return { code, label: meta.label, severity: severityOverride ?? meta.severity }
}

/** 稳定的参数序列化：对象键排序，避免键顺序不同导致重复调用检测失效。 */
function stableStringify(value: unknown): string {
  // 基本类型与 null 直接序列化
  if (value === null || typeof value !== 'object') {
    try {
      // JSON 序列化基本类型
      return JSON.stringify(value) ?? 'undefined'
    } catch {
      // 异常回退字符串
      return String(value)
    }
  }
  // 数组逐项递归
  if (Array.isArray(value)) {
    try {
      // 拼接数组元素序列化结果
      return `[${value.map((item) => stableStringify(item)).join(',')}]`
    } catch {
      // 循环引用等异常回退
      return '[]'
    }
  }
  // 对象按键排序后递归
  try {
    // 取对象键并排序
    const keys = Object.keys(value as Record<string, unknown>).sort()
    // 拼接键值对
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`)
      .join(',')}}`
  } catch {
    // 异常回退空对象
    return '{}'
  }
}

/** 评估一次 Agent 运行的质量：纯函数、确定性、不调用模型、不访问网络。 */
export function evaluateAgentRunQuality(input: {
  /** 运行终态 */
  status: string
  /** 运行耗时毫秒 */
  durationMs: number
  /** 运行事件数组（ChatAgentEvent 子集，宽松读取） */
  events: unknown[]
  /** 落库的最终助手正文（事件流不一定包含 token 增量事件，优先用它判断空回答） */
  assistantText?: string
}): AgentQualityEvaluation {
  // 指标默认值
  const metrics: AgentQualityMetrics = {
    durationMs: Math.max(0, Math.round(Number(input.durationMs) || 0)),
    toolCalls: 0,
    failedToolCalls: 0,
    toolFailureRate: 0,
    totalTokens: 0,
    compactionCount: 0,
    maxRepeatedToolCall: 0,
    failedToolNames: []
  }
  // 待匹配的工具调用：callId → 工具名
  const pendingCalls = new Map<string, string>()
  // 相同工具 + 参数签名计数
  const signatureCounts = new Map<string, number>()
  // 失败工具名集合
  const failedToolNameSet = new Set<string>()
  // 是否产生过正文文本：最终助手正文已落库时优先以它为准（事件流通常只保留 reasoning，不会持久化 token 事件）
  let hasAssistantText = typeof input.assistantText === 'string' && input.assistantText.trim().length > 0
  // 进度文案集合
  const progressLabels: string[] = []
  // 逐个事件读取
  for (const raw of Array.isArray(input.events) ? input.events : []) {
    // 跳过非对象事件
    if (!raw || typeof raw !== 'object') continue
    // 宽松读取事件对象
    const event = raw as Record<string, unknown>
    // 读取事件类型
    const type = typeof event.type === 'string' ? event.type : ''
    // 工具调用事件
    if (type === 'tool_call') {
      // 工具名
      const toolName = typeof event.toolName === 'string' ? event.toolName : 'unknown'
      // 调用 ID
      const callId = typeof event.callId === 'string' ? event.callId : ''
      // 调用次数 +1
      metrics.toolCalls += 1
      // 登记待匹配调用
      if (callId) pendingCalls.set(callId, toolName)
      // 计算工具 + 参数签名
      const signature = `${toolName}:${stableStringify(event.args)}`
      // 计数 +1
      const count = (signatureCounts.get(signature) ?? 0) + 1
      // 写回计数
      signatureCounts.set(signature, count)
      // 更新最大重复次数
      if (count > metrics.maxRepeatedToolCall) metrics.maxRepeatedToolCall = count
    } else if (type === 'tool_result') {
      // 工具结果是否成功
      const ok = event.ok !== false
      // 失败时累计
      if (!ok) {
        // 失败次数 +1
        metrics.failedToolCalls += 1
        // 读取调用 ID 与工具名
        const callId = typeof event.callId === 'string' ? event.callId : ''
        const toolName =
          typeof event.toolName === 'string' ? event.toolName : pendingCalls.get(callId) ?? 'unknown'
        // 记录失败工具名
        failedToolNameSet.add(toolName)
      }
      // 清理待匹配调用
      const callId = typeof event.callId === 'string' ? event.callId : ''
      if (callId) pendingCalls.delete(callId)
    } else if (type === 'progress') {
      // 读取进度文案
      const label = typeof event.label === 'string' ? event.label : ''
      // 保留非空文案
      if (label) progressLabels.push(label)
    } else if (type === 'token') {
      // 读取正文增量
      const text = typeof event.text === 'string' ? event.text : ''
      // 有非空白内容即视为有正文
      if (text.trim()) hasAssistantText = true
    } else if (type === 'done') {
      // 读取终态 usage
      const usage = event.usage as { totalTokens?: unknown; promptTokens?: unknown; completionTokens?: unknown } | undefined
      // 优先 totalTokens，其次输入 + 输出
      const total =
        Number(usage?.totalTokens ?? 0) || Number(usage?.promptTokens ?? 0) + Number(usage?.completionTokens ?? 0)
      // 合法正数才记录
      if (Number.isFinite(total) && total > 0) metrics.totalTokens = Math.round(total)
      // 读取耗时构成里的压缩次数
      const timings = event.timings as { compactionCount?: unknown } | undefined
      // 合法数字才记录
      if (timings && Number.isFinite(Number(timings.compactionCount))) {
        metrics.compactionCount = Math.max(0, Math.round(Number(timings.compactionCount)))
      }
    }
  }
  // 计算工具失败率
  metrics.toolFailureRate = metrics.toolCalls > 0 ? metrics.failedToolCalls / metrics.toolCalls : 0
  // 失败工具名转数组并排序
  metrics.failedToolNames = [...failedToolNameSet].sort()

  // 归一化终态
  const status = input.status === 'completed' || input.status === 'error' || input.status === 'aborted' ? input.status : 'running'
  // 命中标签列表
  const labels: AgentQualityLabel[] = []
  // 运行报错
  if (status === 'error') labels.push(createLabel('run_error'))
  // 运行中止按预警处理
  if (status === 'aborted') labels.push(createLabel('aborted'))
  // 正常完成但没有任何正文
  if (status === 'completed' && !hasAssistantText) labels.push(createLabel('empty_response'))
  // 工具失败：次数或失败率高时升级为较差
  if (metrics.failedToolCalls > 0) {
    // 判断是否严重
    const severe =
      metrics.failedToolCalls >= AGENT_QUALITY_RULES.toolFailureCountPoor ||
      (metrics.toolFailureRate >= AGENT_QUALITY_RULES.toolFailureRatePoor && metrics.failedToolCalls >= 2)
    // 记录工具失败标签
    labels.push(createLabel('tool_failure', severe ? 'poor' : 'warning'))
  }
  // 重复调用循环
  if (metrics.maxRepeatedToolCall >= AGENT_QUALITY_RULES.repeatToolCallThreshold) {
    labels.push(createLabel('tool_retry_loop'))
  }
  // 进度文案检测：无进展提醒 / 运行预算保护
  const joinedProgress = progressLabels.join('\n')
  if (/无进展|检测到重复调用/.test(joinedProgress)) labels.push(createLabel('no_progress'))
  if (/时长保护|已持续约|达到最大继续次数|步数上限|累计步数/.test(joinedProgress)) {
    labels.push(createLabel('budget_exhausted'))
  }
  // 高频上下文压缩
  if (metrics.compactionCount >= AGENT_QUALITY_RULES.heavyCompactionCount) {
    labels.push(createLabel('context_heavy_compaction'))
  }
  // 慢运行
  if (metrics.durationMs >= AGENT_QUALITY_RULES.slowRunMs) labels.push(createLabel('slow_run'))
  // 高 Token
  if (metrics.totalTokens >= AGENT_QUALITY_RULES.highTokenCount) labels.push(createLabel('high_token'))

  // 计算质量评分（显式标注 number，避免常量字面量类型收窄）
  let score: number = AGENT_QUALITY_RULES.maxScore
  // 逐条标签扣分
  for (const label of labels) {
    score -= label.severity === 'poor' ? AGENT_QUALITY_RULES.poorLabelPenalty : AGENT_QUALITY_RULES.warningLabelPenalty
  }
  // 夹取范围
  score = Math.max(AGENT_QUALITY_RULES.minScore, Math.min(AGENT_QUALITY_RULES.maxScore, Math.round(score)))
  // 根据标签严重级别推导状态
  const qualityStatus: AgentRunQualityStatus = labels.some((label) => label.severity === 'poor')
    ? 'poor'
    : labels.length > 0
      ? 'warning'
      : 'healthy'
  // 返回评估结果
  return { status: qualityStatus, score, labels, metrics }
}

/** 单个失败标签聚合行。 */
export interface AgentQualityLabelCount {
  /** 标签编码 */
  code: AgentQualityLabelCode
  /** 中文名 */
  label: string
  /** 默认严重级别 */
  severity: 'warning' | 'poor'
  /** 命中次数 */
  count: number
  /** 占已评估运行比例 0~1 */
  ratio: number
}

/** 问题运行视图（最近问题列表）。 */
export interface AgentQualityIssueView {
  /** 助手消息 ID */
  messageId: string
  /** 会话 ID */
  conversationId: string
  /** 关联 Trace ID（可空） */
  traceId: string
  /** 质量状态 */
  status: AgentRunQualityStatus
  /** 质量评分 */
  score: number
  /** 命中标签 */
  labels: AgentQualityLabel[]
  /** 指标 */
  metrics: AgentQualityMetrics
  /** 评估时间 ISO */
  createdAt: string
}

/** 用户反馈汇总。 */
export interface AgentFeedbackSummary {
  /** 好评总数 */
  up: number
  /** 差评总数 */
  down: number
  /** 评价总数 */
  total: number
  /** 负面反馈率 0~1 */
  negativeRate: number
  /** 各原因被选择次数 */
  reasons: Array<{ id: string; label: string; count: number }>
}

/** 线上质量汇总（评测面板「质量诊断」页签使用）。 */
export interface AgentQualitySummary {
  /** 统计窗口天数 */
  rangeDays: number
  /** 窗口内总运行次数 */
  totalRuns: number
  /** 已完成质量评估的运行次数 */
  evaluatedRuns: number
  /** 评估覆盖率 0~1 */
  coverageRate: number
  /** 健康运行数 */
  healthyCount: number
  /** 预警运行数 */
  warningCount: number
  /** 较差运行数 */
  poorCount: number
  /** 平均质量分 */
  averageScore: number
  /** 标签分布（按次数降序） */
  labels: AgentQualityLabelCount[]
  /** 用户反馈汇总 */
  feedback: AgentFeedbackSummary
  /** 高频失败工具（按失败次数降序，最多 5 个） */
  topFailedTools: Array<{ toolName: string; failures: number; total: number }>
  /** 阶段 42：窗口内运行耗时 P95（毫秒） */
  p95DurationMs: number
  /** 阶段 42：阈值告警列表（空数组表示指标正常） */
  alerts: AgentQualityAlert[]
  /** 最近问题运行（非健康，按时间倒序） */
  recentIssues: AgentQualityIssueView[]
}

/** 阶段 42：线上质量阈值告警规则（集中配置，避免散落魔法数字）。 */
export const AGENT_QUALITY_ALERT_RULES = {
  /** 触发率类告警所需最少已评估运行数（样本太少不报警，避免误报） */
  minEvaluatedRuns: 5,
  /** 较差运行占比：预警阈值 */
  poorRateWarning: 0.1,
  /** 较差运行占比：严重阈值 */
  poorRateCritical: 0.2,
  /** 平均质量分：预警阈值（低于该值） */
  averageScoreWarning: 85,
  /** 平均质量分：严重阈值（低于该值） */
  averageScoreCritical: 70,
  /** 负面反馈率预警阈值（需同时满足最少反馈数） */
  negativeFeedbackRateWarning: 0.3,
  /** 负面反馈率告警所需最少反馈数 */
  minFeedbackCount: 3,
  /** 工具失败归因标签占比预警阈值 */
  toolFailureLabelRateWarning: 0.2,
  /** 运行耗时 P95 预警阈值（毫秒） */
  p95DurationWarningMs: 120_000,
  /** 运行耗时 P95 严重阈值（毫秒） */
  p95DurationCriticalMs: 240_000
} as const

/** 告警级别。 */
export type AgentQualityAlertLevel = 'warning' | 'critical'

/** 单条线上质量阈值告警。 */
export interface AgentQualityAlert {
  /** 稳定告警编码 */
  code: string
  /** 中文名称 */
  label: string
  /** 级别：warning 预警 / critical 严重 */
  level: AgentQualityAlertLevel
  /** 当前指标值 */
  value: number
  /** 触发阈值 */
  threshold: number
  /** 可读说明 */
  message: string
}

/** 阈值告警计算入参（只取汇总里已有的确定性字段）。 */
export interface AgentQualityAlertInput {
  /** 已评估运行数 */
  evaluatedRuns: number
  /** 较差运行数 */
  poorCount: number
  /** 平均质量分 */
  averageScore: number
  /** 标签分布 */
  labels: AgentQualityLabelCount[]
  /** 反馈汇总 */
  feedback: AgentFeedbackSummary
  /** 运行耗时 P95 */
  p95DurationMs: number
}

/** 按集中阈值评估线上质量是否触发告警；纯函数、确定性、不调用模型。 */
export function evaluateAgentQualityAlerts(input: AgentQualityAlertInput): AgentQualityAlert[] {
  // 告警结果数组
  const alerts: AgentQualityAlert[] = []
  // 样本数足够时才评估比例与平均分告警
  if (input.evaluatedRuns >= AGENT_QUALITY_ALERT_RULES.minEvaluatedRuns) {
    // 较差运行占比
    const poorRate = input.evaluatedRuns > 0 ? input.poorCount / input.evaluatedRuns : 0
    // 较差占比达到严重阈值
    if (poorRate >= AGENT_QUALITY_ALERT_RULES.poorRateCritical) {
      // 推入严重告警
      alerts.push({
        code: 'poor_rate',
        label: '较差运行占比过高',
        level: 'critical',
        value: Math.round(poorRate * 10000) / 10000,
        threshold: AGENT_QUALITY_ALERT_RULES.poorRateCritical,
        message: `最近 ${input.evaluatedRuns} 次已评估运行中较差占比 ${(poorRate * 100).toFixed(1)}%，超过严重阈值 ${(AGENT_QUALITY_ALERT_RULES.poorRateCritical * 100).toFixed(0)}%`
      })
    } else if (poorRate >= AGENT_QUALITY_ALERT_RULES.poorRateWarning) {
      // 推入预警
      alerts.push({
        code: 'poor_rate',
        label: '较差运行占比偏高',
        level: 'warning',
        value: Math.round(poorRate * 10000) / 10000,
        threshold: AGENT_QUALITY_ALERT_RULES.poorRateWarning,
        message: `最近 ${input.evaluatedRuns} 次已评估运行中较差占比 ${(poorRate * 100).toFixed(1)}%，超过预警阈值 ${(AGENT_QUALITY_ALERT_RULES.poorRateWarning * 100).toFixed(0)}%`
      })
    }
    // 平均质量分过低
    if (input.averageScore > 0 && input.averageScore < AGENT_QUALITY_ALERT_RULES.averageScoreCritical) {
      // 严重告警
      alerts.push({
        code: 'average_score',
        label: '平均质量分过低',
        level: 'critical',
        value: input.averageScore,
        threshold: AGENT_QUALITY_ALERT_RULES.averageScoreCritical,
        message: `平均质量分 ${input.averageScore}，低于严重阈值 ${AGENT_QUALITY_ALERT_RULES.averageScoreCritical}`
      })
    } else if (input.averageScore > 0 && input.averageScore < AGENT_QUALITY_ALERT_RULES.averageScoreWarning) {
      // 预警
      alerts.push({
        code: 'average_score',
        label: '平均质量分偏低',
        level: 'warning',
        value: input.averageScore,
        threshold: AGENT_QUALITY_ALERT_RULES.averageScoreWarning,
        message: `平均质量分 ${input.averageScore}，低于预警阈值 ${AGENT_QUALITY_ALERT_RULES.averageScoreWarning}`
      })
    }
  }
  // 负面反馈率告警：需要足够反馈样本
  if (
    input.feedback.total >= AGENT_QUALITY_ALERT_RULES.minFeedbackCount &&
    input.feedback.negativeRate >= AGENT_QUALITY_ALERT_RULES.negativeFeedbackRateWarning
  ) {
    // 推入预警
    alerts.push({
      code: 'negative_feedback',
      label: '负面反馈率偏高',
      level: 'warning',
      value: input.feedback.negativeRate,
      threshold: AGENT_QUALITY_ALERT_RULES.negativeFeedbackRateWarning,
      message: `最近 ${input.feedback.total} 条反馈中负面占比 ${(input.feedback.negativeRate * 100).toFixed(1)}%，超过预警阈值 ${(AGENT_QUALITY_ALERT_RULES.negativeFeedbackRateWarning * 100).toFixed(0)}%`
    })
  }
  // 工具失败标签占比告警
  const toolFailureLabel = input.labels.find((item) => item.code === 'tool_failure')
  // 占比超过阈值即报警
  if (toolFailureLabel && toolFailureLabel.ratio >= AGENT_QUALITY_ALERT_RULES.toolFailureLabelRateWarning) {
    // 推入预警
    alerts.push({
      code: 'tool_failure_rate',
      label: '工具失败占比偏高',
      level: 'warning',
      value: toolFailureLabel.ratio,
      threshold: AGENT_QUALITY_ALERT_RULES.toolFailureLabelRateWarning,
      message: `工具调用失败标签占已评估运行 ${(toolFailureLabel.ratio * 100).toFixed(1)}%，超过预警阈值 ${(AGENT_QUALITY_ALERT_RULES.toolFailureLabelRateWarning * 100).toFixed(0)}%`
    })
  }
  // 运行耗时 P95 告警（样本足够才评估）
  if (input.evaluatedRuns >= AGENT_QUALITY_ALERT_RULES.minEvaluatedRuns && input.p95DurationMs > 0) {
    // 超过严重阈值
    if (input.p95DurationMs >= AGENT_QUALITY_ALERT_RULES.p95DurationCriticalMs) {
      alerts.push({
        code: 'p95_duration',
        label: '运行耗时 P95 过长',
        level: 'critical',
        value: input.p95DurationMs,
        threshold: AGENT_QUALITY_ALERT_RULES.p95DurationCriticalMs,
        message: `运行耗时 P95 为 ${Math.round(input.p95DurationMs / 1000)} 秒，超过严重阈值 ${Math.round(AGENT_QUALITY_ALERT_RULES.p95DurationCriticalMs / 1000)} 秒`
      })
    } else if (input.p95DurationMs >= AGENT_QUALITY_ALERT_RULES.p95DurationWarningMs) {
      alerts.push({
        code: 'p95_duration',
        label: '运行耗时 P95 偏长',
        level: 'warning',
        value: input.p95DurationMs,
        threshold: AGENT_QUALITY_ALERT_RULES.p95DurationWarningMs,
        message: `运行耗时 P95 为 ${Math.round(input.p95DurationMs / 1000)} 秒，超过预警阈值 ${Math.round(AGENT_QUALITY_ALERT_RULES.p95DurationWarningMs / 1000)} 秒`
      })
    }
  }
  // 严重告警排前面，同级保持生成顺序
  return alerts.sort((a, b) => (a.level === b.level ? 0 : a.level === 'critical' ? -1 : 1))
}

/** 阶段 42：离线评测 Dataset 中沉淀的任务视图。 */
export interface AgentEvalDatasetTaskView {
  /** 任务 ID（沉淀后稳定） */
  id: string
  /** 任务名称 */
  name: string
  /** 来源：issue 线上问题 / manual 手动 */
  source: string
  /** 来源助手消息 ID */
  sourceMessageId: string
  /** 来源 Trace ID */
  sourceTraceId: string
  /** 原始用户提示词 */
  prompt: string
  /** 归因标签中文名列表 */
  labels: string[]
  /** 任务定义 JSON（标准 RealEvalTaskDefinition 结构，可导出） */
  taskJson: string
  /** 创建时间 */
  createdAt: string
  /** 更新时间 */
  updatedAt: string
}