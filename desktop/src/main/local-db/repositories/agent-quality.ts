/**
 * 阶段 40：线上质量评估与用户反馈仓储。
 * - 持久化每轮运行的确定性质量评估（状态、评分、失败标签、指标）；
 * - 持久化用户对助手回答的 👍/👎 反馈与原因标签；
 * - 聚合质量诊断汇总（覆盖率、标签分布、负面反馈率、高频失败工具、最近问题运行）；
 * - 所有读写强制 tenant_id + user_id 隔离，跨账号不可见。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  AGENT_QUALITY_LABEL_META,
  AGENT_FEEDBACK_REASONS,
  AGENT_QUALITY_RULES,
  evaluateAgentQualityAlerts,
  evaluateAgentRunQuality,
  normalizeFeedbackNote,
  normalizeFeedbackReasons
} from '../../../shared/agent-quality'
import type {
  AgentFeedbackSummary,
  AgentQualityEvaluation,
  AgentQualityIssueView,
  AgentQualityLabel,
  AgentQualityLabelCode,
  AgentQualityLabelCount,
  AgentQualityMetrics,
  AgentQualitySummary,
  MessageFeedbackRating,
  MessageFeedbackView
} from '../../../shared/agent-quality'

/** 账号级作用域。 */
export interface AgentQualityScope {
  // 租户 ID
  tenantId: string
  // 用户 ID
  userId: string
}

/** 保存质量评估所需入参。 */
export interface SaveAgentQualityEvaluationInput {
  // 助手消息 ID（与运行一一对应）
  messageId: string
  // 会话 ID
  conversationId: string
  // 关联 Trace ID（可空）
  traceId?: string
  // 确定性评估结果
  evaluation: AgentQualityEvaluation
  // 可选：回填历史运行时保留原运行时间，避免所有历史记录都挤到当前时刻
  createdAt?: string
}

/** 更新用户反馈所需入参。 */
export interface SaveMessageFeedbackInput {
  // 助手消息 ID
  messageId: string
  // 会话 ID
  conversationId: string
  // 评价：up 好评 / down 差评 / none 撤销
  rating: MessageFeedbackRating
  // 差评原因 ID 列表（可空）
  reasons?: unknown
  // 补充备注（可空）
  note?: unknown
}

/** 质量评估表行结构。 */
interface QualityRow {
  // 主键
  id: string
  // 会话 ID
  conversation_id: string
  // 助手消息 ID
  message_id: string
  // Trace ID
  trace_id: string
  // 状态
  status: string
  // 评分
  score: number
  // 标签 JSON
  labels_json: string
  // 指标 JSON
  metrics_json: string
  // 创建时间
  created_at: string
}

/** 反馈表行结构。 */
interface FeedbackRow {
  // 助手消息 ID
  message_id: string
  // 会话 ID
  conversation_id: string
  // 评价
  rating: string
  // 原因 JSON
  reasons_json: string
  // 备注
  note: string
}

/** 空指标默认值（解析失败兜底）。 */
const EMPTY_METRICS: AgentQualityMetrics = {
  durationMs: 0,
  toolCalls: 0,
  failedToolCalls: 0,
  toolFailureRate: 0,
  totalTokens: 0,
  compactionCount: 0,
  maxRepeatedToolCall: 0,
  failedToolNames: []
}

/** 四舍五入四位小数，用于比例。 */
function round4(value: number): number {
  // 保留四位小数
  return Math.round(value * 10000) / 10000
}

/** 把天数窗口收敛到 1~365 并转 SQLite UTC 时间下界。 */
function resolveCutoff(rangeDays: number): { days: number; cutoffSql: string } {
  // 收敛天数
  const days = Math.max(1, Math.min(365, Math.floor(rangeDays) || 30))
  // 计算起点
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
  // 转 SQLite datetime('now') 格式（UTC，无 T）
  return { days, cutoffSql: cutoff.toISOString().slice(0, 19).replace('T', ' ') }
}

/** 安全解析标签 JSON。 */
function parseLabels(raw: string): AgentQualityLabel[] {
  try {
    // 解析数组
    const parsed = JSON.parse(raw || '[]') as unknown
    // 非数组按空
    if (!Array.isArray(parsed)) return []
    // 逐项过滤合法标签
    return parsed
      .filter((item): item is AgentQualityLabel => Boolean(item && typeof item === 'object' && typeof (item as AgentQualityLabel).code === 'string'))
      .map((item) => ({
        code: item.code,
        label: typeof item.label === 'string' ? item.label : AGENT_QUALITY_LABEL_META[item.code]?.label ?? item.code,
        severity: item.severity === 'poor' ? 'poor' : 'warning'
      }))
  } catch {
    // 损坏数据按空数组
    return []
  }
}

/** 安全解析指标 JSON。 */
function parseMetrics(raw: string): AgentQualityMetrics {
  try {
    // 解析对象
    const parsed = JSON.parse(raw || '{}') as Partial<AgentQualityMetrics> | null
    // 空对象兜底
    if (!parsed || typeof parsed !== 'object') return { ...EMPTY_METRICS, failedToolNames: [] }
    // 逐项兜底合并
    return {
      durationMs: Number(parsed.durationMs) || 0,
      toolCalls: Number(parsed.toolCalls) || 0,
      failedToolCalls: Number(parsed.failedToolCalls) || 0,
      toolFailureRate: Number(parsed.toolFailureRate) || 0,
      totalTokens: Number(parsed.totalTokens) || 0,
      compactionCount: Number(parsed.compactionCount) || 0,
      maxRepeatedToolCall: Number(parsed.maxRepeatedToolCall) || 0,
      failedToolNames: Array.isArray(parsed.failedToolNames) ? parsed.failedToolNames.map((item) => String(item)) : []
    }
  } catch {
    // 损坏数据按默认指标
    return { ...EMPTY_METRICS, failedToolNames: [] }
  }
}

/** 保存（首次插入 / 后续更新）一轮运行的质量评估；同一消息只保留一条。 */
export function saveAgentQualityEvaluation(
  db: DatabaseSync,
  scope: AgentQualityScope,
  input: SaveAgentQualityEvaluationInput
): void {
  // 空消息 ID 不落库，避免脏数据
  if (!input.messageId) return
  // 序列化标签
  const labelsJson = JSON.stringify(input.evaluation.labels ?? [])
  // 序列化指标
  const metricsJson = JSON.stringify(input.evaluation.metrics)
  // 当前时间 ISO
  const now = new Date().toISOString()
  // 兼容 SQLite datetime('now') 风格的时间文本（回填历史运行时允许保留原创建时间）
  const insertTimeSql = (input.createdAt || now).slice(0, 19).replace('T', ' ')
  try {
    // 兼容 SQLite datetime('now') 风格的时间文本
    const nowSql = now.slice(0, 19).replace('T', ' ')
    // 查询是否已有同消息评估
    const existing = db
      .prepare(
        `SELECT id FROM agent_quality_evaluations
         WHERE message_id = ? AND tenant_id = ? AND user_id = ?`
      )
      .get(input.messageId, scope.tenantId, scope.userId) as { id: string } | undefined
    // 已存在则更新
    if (existing) {
      db.prepare(
        `UPDATE agent_quality_evaluations
         SET conversation_id = ?, trace_id = ?, status = ?, score = ?, labels_json = ?, metrics_json = ?, updated_at = ?
         WHERE id = ? AND tenant_id = ? AND user_id = ?`
      ).run(
        input.conversationId,
        input.traceId ?? '',
        input.evaluation.status,
        Math.round(input.evaluation.score),
        labelsJson,
        metricsJson,
        nowSql,
        existing.id,
        scope.tenantId,
        scope.userId
      )
      // 更新完成直接返回
      return
    }
    // 首次插入
    db.prepare(
      `INSERT INTO agent_quality_evaluations
       (id, tenant_id, user_id, conversation_id, message_id, trace_id, status, score, labels_json, metrics_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      randomUUID(),
      scope.tenantId,
      scope.userId,
      input.conversationId,
      input.messageId,
      input.traceId ?? '',
      input.evaluation.status,
      Math.round(input.evaluation.score),
      labelsJson,
      metricsJson,
      insertTimeSql,
      nowSql
    )
  } catch {
    // 质量评估落库失败不影响对话与主流程
  }
}

/** 回填窗口内缺失的历史运行质量评估（只读 agent_runs / messages / agent_traces 后幂等写入，不调用模型）。 */
export function backfillAgentQualityEvaluations(
  db: DatabaseSync,
  scope: AgentQualityScope,
  rangeDays = 30
): number {
  // 计算统计窗口
  const { cutoffSql } = resolveCutoff(rangeDays)
  // 待回填运行行结构
  interface BackfillRow {
    // 助手消息 ID
    message_id: string
    // 会话 ID
    conversation_id: string
    // 运行终态
    status: string
    // 耗时毫秒
    duration_ms: number
    // 事件 JSON
    events_json: string
    // 运行创建时间
    created_at: string
    // 消息表里的最终助手正文
    assistant_content: string
    // 对应 Trace ID
    trace_id: string
  }
  // 查询缺少质量评估的终态运行（最多 1000 条，避免首次打开面板卡顿）
  const rows = db
    .prepare(
      `SELECT r.message_id, r.conversation_id, r.status, r.duration_ms, r.events_json, r.created_at,
              COALESCE(m.content, '') AS assistant_content,
              COALESCE(t.id, '') AS trace_id
       FROM agent_runs r
       LEFT JOIN messages m
         ON m.id = r.message_id AND m.tenant_id = r.tenant_id AND m.user_id = r.user_id
       LEFT JOIN agent_traces t
         ON t.message_id = r.message_id AND t.tenant_id = r.tenant_id AND t.user_id = r.user_id
       LEFT JOIN agent_quality_evaluations q
         ON q.message_id = r.message_id AND q.tenant_id = r.tenant_id AND q.user_id = r.user_id
       WHERE r.tenant_id = ? AND r.user_id = ?
         AND r.status IN ('completed', 'error', 'aborted')
         AND r.created_at >= ?
         AND q.id IS NULL
       ORDER BY r.created_at ASC
       LIMIT 1000`
    )
    .all(scope.tenantId, scope.userId, cutoffSql) as unknown as BackfillRow[]
  // 记录成功回填数量
  let count = 0
  // 逐条重建确定性评估
  for (const row of rows) {
    try {
      // 解析运行事件，损坏时按空事件处理
      let events: unknown[] = []
      // 尝试解析 JSON
      try {
        // 解析结果必须是数组
        const parsed = JSON.parse(row.events_json || '[]') as unknown
        // 仅接受数组
        if (Array.isArray(parsed)) events = parsed
      } catch {
        // 损坏事件按空数组回填，避免影响其他历史记录
        events = []
      }
      // 用共享确定性评估器重建质量结果
      const evaluation = evaluateAgentRunQuality({
        status: row.status,
        durationMs: Number(row.duration_ms) || 0,
        events,
        assistantText: row.assistant_content || ''
      })
      // 写入质量评估表（保留原运行时间）
      saveAgentQualityEvaluation(db, scope, {
        messageId: row.message_id,
        conversationId: row.conversation_id,
        traceId: row.trace_id || '',
        evaluation,
        createdAt: row.created_at
      })
      // 回填数量加一
      count += 1
    } catch {
      // 单条失败不影响其余历史运行回填
    }
  }
  // 返回本次回填数量
  return count
}

/** 保存或撤销一条消息反馈：rating=none 时删除已有反馈。 */
export function saveMessageFeedback(
  db: DatabaseSync,
  scope: AgentQualityScope,
  input: SaveMessageFeedbackInput
): { ok: boolean; message?: string } {
  // 校验消息 ID
  if (!input.messageId || !input.conversationId) return { ok: false, message: '缺少消息或会话 ID' }
  // 校验评价枚举
  if (input.rating !== 'up' && input.rating !== 'down' && input.rating !== 'none') {
    return { ok: false, message: '不支持的反馈类型' }
  }
  // 当前 SQLite 风格时间
  const nowSql = new Date().toISOString().slice(0, 19).replace('T', ' ')
  try {
    // 撤销评价：删除已有记录
    if (input.rating === 'none') {
      db.prepare(
        `DELETE FROM message_feedback
         WHERE message_id = ? AND tenant_id = ? AND user_id = ?`
      ).run(input.messageId, scope.tenantId, scope.userId)
      // 返回成功
      return { ok: true }
    }
    // 清洗原因列表
    const reasons = input.rating === 'down' ? normalizeFeedbackReasons(input.reasons) : []
    // 清洗备注（好评不存备注）
    const note = input.rating === 'down' ? normalizeFeedbackNote(input.note) : ''
    // 序列化原因
    const reasonsJson = JSON.stringify(reasons)
    // 查询已有反馈
    const existing = db
      .prepare(
        `SELECT id FROM message_feedback
         WHERE message_id = ? AND tenant_id = ? AND user_id = ?`
      )
      .get(input.messageId, scope.tenantId, scope.userId) as { id: string } | undefined
    // 已存在则更新
    if (existing) {
      db.prepare(
        `UPDATE message_feedback
         SET conversation_id = ?, rating = ?, reasons_json = ?, note = ?, updated_at = ?
         WHERE id = ? AND tenant_id = ? AND user_id = ?`
      ).run(
        input.conversationId,
        input.rating,
        reasonsJson,
        note,
        nowSql,
        existing.id,
        scope.tenantId,
        scope.userId
      )
      // 返回成功
      return { ok: true }
    }
    // 首次插入
    db.prepare(
      `INSERT INTO message_feedback
       (id, tenant_id, user_id, conversation_id, message_id, rating, reasons_json, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      randomUUID(),
      scope.tenantId,
      scope.userId,
      input.conversationId,
      input.messageId,
      input.rating,
      reasonsJson,
      note,
      nowSql,
      nowSql
    )
    // 返回成功
    return { ok: true }
  } catch (error) {
    // 异常返回可读原因
    return { ok: false, message: error instanceof Error ? error.message : '保存反馈失败' }
  }
}

/** 读取指定会话下当前账号的反馈，用于界面回显。 */
export function listMessageFeedback(
  db: DatabaseSync,
  scope: AgentQualityScope,
  conversationId: string
): MessageFeedbackView[] {
  try {
    // 按账号与会话查询反馈
    const rows = db
      .prepare(
        `SELECT message_id, conversation_id, rating, reasons_json, note
         FROM message_feedback
         WHERE tenant_id = ? AND user_id = ? AND conversation_id = ?`
      )
      .all(scope.tenantId, scope.userId, conversationId) as unknown as FeedbackRow[]
    // 逐行转换视图
    return rows.map((row) => {
      // 解析原因列表
      let reasons: string[] = []
      try {
        // 解析 JSON 数组并过滤字符串
        const parsed = JSON.parse(row.reasons_json || '[]') as unknown
        reasons = Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
      } catch {
        // 损坏数据按空数组
        reasons = []
      }
      // 归一化评价枚举
      const rating: MessageFeedbackRating = row.rating === 'up' || row.rating === 'down' ? row.rating : 'none'
      // 返回视图
      return { messageId: row.message_id, rating, reasons, note: row.note || '' }
    })
  } catch {
    // 表不存在或异常时按空列表
    return []
  }
}

/** 聚合当前账号最近 N 天的线上质量与反馈诊断汇总。 */
export function getAgentQualitySummary(
  db: DatabaseSync,
  scope: AgentQualityScope,
  rangeDays = 30
): AgentQualitySummary {
  // 计算窗口
  const { days, cutoffSql } = resolveCutoff(rangeDays)
  // 窗口内总运行次数
  let totalRuns = 0
  // 窗口内评估记录行
  let rows: QualityRow[] = []
  // 查询运行总数
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count FROM agent_runs
         WHERE tenant_id = ? AND user_id = ? AND created_at >= ?
           AND status IN ('completed', 'error', 'aborted')`
      )
      .get(scope.tenantId, scope.userId, cutoffSql) as { count?: number } | undefined
    // 记录总数
    totalRuns = Number(row?.count) || 0
  } catch {
    // 查询失败按 0
    totalRuns = 0
  }
  // 查询质量评估记录（限制 1 万条防止极端数据拖慢界面）
  try {
    rows = db
      .prepare(
        `SELECT id, conversation_id, message_id, trace_id, status, score, labels_json, metrics_json, created_at
         FROM agent_quality_evaluations
         WHERE tenant_id = ? AND user_id = ? AND created_at >= ?
         ORDER BY created_at DESC
         LIMIT 10000`
      )
      .all(scope.tenantId, scope.userId, cutoffSql) as unknown as QualityRow[]
  } catch {
    // 查询失败按空
    rows = []
  }
  // 状态计数
  let healthyCount = 0
  let warningCount = 0
  let poorCount = 0
  // 评分累计
  let scoreSum = 0
  // 标签计数映射
  const labelCounts = new Map<AgentQualityLabelCode, { label: string; severity: 'warning' | 'poor'; count: number }>()
  // 问题运行列表
  const recentIssues: AgentQualityIssueView[] = []
  // 阶段 42：窗口内运行耗时列表（用于计算 P95 告警）
  const durationSamples: number[] = []
  // 逐条处理评估记录
  for (const row of rows) {
    // 归一化状态
    const status = row.status === 'poor' ? 'poor' : row.status === 'warning' ? 'warning' : 'healthy'
    // 累计状态
    if (status === 'healthy') healthyCount += 1
    else if (status === 'warning') warningCount += 1
    else poorCount += 1
    // 累计分数
    scoreSum += Number(row.score) || 0
    // 解析标签与指标
    const labels = parseLabels(row.labels_json)
    const metrics = parseMetrics(row.metrics_json)
    // 记录有效耗时样本
    if (metrics.durationMs > 0) durationSamples.push(metrics.durationMs)
    // 逐标签计数
    for (const label of labels) {
      // 现有计数或默认
      const current = labelCounts.get(label.code) ?? {
        label: label.label,
        severity: label.severity,
        count: 0
      }
      // 计数 +1
      current.count += 1
      // 写回映射
      labelCounts.set(label.code, current)
    }
    // 非健康运行进入最近问题列表（限制条数）
    if (status !== 'healthy' && recentIssues.length < AGENT_QUALITY_RULES.recentIssuesLimit) {
      recentIssues.push({
        messageId: row.message_id,
        conversationId: row.conversation_id,
        traceId: row.trace_id || '',
        status,
        score: Number(row.score) || 0,
        labels,
        metrics,
        createdAt: row.created_at
      })
    }
  }
  // 已评估数
  const evaluatedRuns = rows.length
  // 标签分布转数组并按次数降序
  const labels: AgentQualityLabelCount[] = [...labelCounts.entries()]
    .map(([code, value]) => ({
      code,
      label: value.label,
      severity: value.severity,
      count: value.count,
      ratio: evaluatedRuns > 0 ? round4(value.count / evaluatedRuns) : 0
    }))
    .sort((a, b) => b.count - a.count)

  // 反馈行集合
  let feedbackRows: FeedbackRow[] = []
  try {
    feedbackRows = db
      .prepare(
        `SELECT message_id, conversation_id, rating, reasons_json, note
         FROM message_feedback
         WHERE tenant_id = ? AND user_id = ? AND created_at >= ?`
      )
      .all(scope.tenantId, scope.userId, cutoffSql) as unknown as FeedbackRow[]
  } catch {
    // 查询失败按空
    feedbackRows = []
  }
  // 好评/差评计数
  let up = 0
  let down = 0
  // 原因计数映射（初始化为 0，保证界面能展示完整原因选项）
  const reasonCounts = new Map<string, number>(AGENT_FEEDBACK_REASONS.map((item) => [item.id, 0]))
  // 逐条反馈处理
  for (const row of feedbackRows) {
    // 好评计数
    if (row.rating === 'up') up += 1
    // 差评计数与原因统计
    if (row.rating === 'down') {
      down += 1
      try {
        // 解析原因数组
        const parsed = JSON.parse(row.reasons_json || '[]') as unknown
        // 合法数组逐项计数
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            // 只统计已知原因字符串
            if (typeof item === 'string' && reasonCounts.has(item)) {
              reasonCounts.set(item, (reasonCounts.get(item) ?? 0) + 1)
            }
          }
        }
      } catch {
        // 损坏原因 JSON 忽略
      }
    }
  }
  // 反馈总数
  const feedbackTotal = up + down
  // 汇总反馈
  const feedback: AgentFeedbackSummary = {
    up,
    down,
    total: feedbackTotal,
    negativeRate: feedbackTotal > 0 ? round4(down / feedbackTotal) : 0,
    reasons: AGENT_FEEDBACK_REASONS.map((item) => ({
      id: item.id,
      label: item.label,
      count: reasonCounts.get(item.id) ?? 0
    }))
  }

  // 高频失败工具（失败次数降序取前 5）
  let topFailedTools: Array<{ toolName: string; failures: number; total: number }> = []
  try {
    const toolRows = db
      .prepare(
        `SELECT tool_name,
                COUNT(*) AS total,
                SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS failures
         FROM tool_calls
         WHERE tenant_id = ? AND user_id = ? AND created_at >= ?
         GROUP BY tool_name
         HAVING failures > 0
         ORDER BY failures DESC, total DESC
         LIMIT 5`
      )
      .all(scope.tenantId, scope.userId, cutoffSql) as unknown as Array<{ tool_name: string; total: number; failures: number }>
    // 转驼峰视图
    topFailedTools = toolRows.map((row) => ({
      toolName: row.tool_name,
      failures: Number(row.failures) || 0,
      total: Number(row.total) || 0
    }))
  } catch {
    // 查询失败按空数组
    topFailedTools = []
  }

  // 阶段 42：计算 P95 耗时（排序后取最近秩位置）
  const sortedDurations = [...durationSamples].sort((a, b) => a - b)
  // 最近秩索引
  const p95Index = sortedDurations.length > 0 ? Math.min(sortedDurations.length - 1, Math.ceil(sortedDurations.length * 0.95) - 1) : -1
  // P95 耗时
  const p95DurationMs = p95Index >= 0 ? sortedDurations[p95Index] : 0
  // 平均质量分
  const averageScore = evaluatedRuns > 0 ? Math.round(scoreSum / evaluatedRuns) : 0
  // 阶段 42：按集中阈值评估告警
  const alerts = evaluateAgentQualityAlerts({
    evaluatedRuns,
    poorCount,
    averageScore,
    labels,
    feedback,
    p95DurationMs
  })
  // 返回汇总
  return {
    rangeDays: days,
    totalRuns,
    evaluatedRuns,
    coverageRate: totalRuns > 0 ? round4(Math.min(1, evaluatedRuns / totalRuns)) : 0,
    healthyCount,
    warningCount,
    poorCount,
    averageScore,
    labels,
    feedback,
    topFailedTools,
    p95DurationMs,
    alerts,
    recentIssues
  }
}