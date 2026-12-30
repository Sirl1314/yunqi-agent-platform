/**
 * Agent 性能评测仓储（阶段 14E）：
 * - 从本地 agent_runs、tool_calls 聚合真实运行指标（完成率、耗时、工具成功率、token、重试率）；
 * - 按共享阈值与权重计算 0~100 综合分与验收结论；
 * - 所有查询强制按 tenant_id + user_id 隔离，只统计当前账号数据。
 */
import type { DatabaseSync } from 'node:sqlite'
import {
  AGENT_EVAL_THRESHOLDS,
  AGENT_EVAL_WEIGHTS,
  clampScore,
  percentile,
  resolveGrade,
  scoreEfficiency,
  scoreLatency
} from '../../../shared/agent-eval'
import type {
  AgentEvalCheck,
  AgentEvalDimension,
  AgentEvalSummary
} from '../../../shared/agent-eval'

/** 统计作用域。 */
export interface AgentEvalScope {
  // 租户 ID
  tenantId: string
  // 用户 ID
  userId: string
}

/** 运行表行结构。 */
interface RunRow {
  // 运行 ID
  id: string
  // 会话 ID
  conversation_id: string
  // 状态
  status: string
  // 开始时间
  started_at: string
  // 耗时毫秒
  duration_ms: number
  // 事件 JSON
  events_json: string
  // 创建时间
  created_at: string
}

/** 工具调用表行结构。 */
interface ToolCallRow {
  // 是否成功
  ok: number
  // 耗时毫秒
  duration_ms: number
}

/** 把毫秒格式化成中文短文案。 */
function formatDuration(ms: number): string {
  // 未采集
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  // 小于 1 秒
  if (ms < 1000) return `${Math.round(ms)}ms`
  // 小于 60 秒用秒
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  // 分钟 + 秒
  const minutes = Math.floor(ms / 60_000)
  // 剩余秒数
  const seconds = Math.round((ms % 60_000) / 1000)
  // 返回分钟秒
  return `${minutes}分${seconds}秒`
}

/** 把 token 数量格式化为 k 简写。 */
function formatTokens(value: number): string {
  // 非数字按 0
  if (!Number.isFinite(value) || value <= 0) return '—'
  // 大于等于 1000 用 k
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
  // 小数字直接展示
  return String(Math.round(value))
}

/** 解析并统计单条运行的事件：工具调用数、重试事件数、token 用量与耗时构成。 */
function inspectRunEvents(raw: string): {
  toolCalls: number
  retryEvents: number
  tokens: number
  timingSampled: boolean
  modelMs: number
  toolMs: number
  compactionCount: number
} {
  // 默认值
  let toolCalls = 0
  // 重试事件计数
  let retryEvents = 0
  // token 总数
  let tokens = 0
  // 是否采集到耗时构成
  let timingSampled = false
  // 模型耗时
  let modelMs = 0
  // 工具耗时
  let toolMs = 0
  // 上下文压缩次数
  let compactionCount = 0
  try {
    // 解析事件数组
    const events = JSON.parse(raw || '[]')
    // 非数组忽略
    if (!Array.isArray(events)) {
      return { toolCalls, retryEvents, tokens, timingSampled, modelMs, toolMs, compactionCount }
    }
    // 遍历事件
    for (const event of events) {
      // 跳过非对象
      if (!event || typeof event !== 'object') continue
      // 读取事件类型
      const type = (event as { type?: unknown }).type
      // 工具调用事件计数
      if (type === 'tool_call') toolCalls += 1
      // 自动重试/切换备用模型的进度事件
      if (type === 'progress') {
        // 进度文案
        const label = String((event as { label?: unknown }).label ?? '')
        // 命中重试或切换备用模型
        if (/自动重试|切换备用模型/.test(label)) retryEvents += 1
      }
      // 阶段 15：读取终态事件里的耗时构成
      const timing = (event as { timings?: { modelMs?: unknown; toolMs?: unknown; compactionCount?: unknown } }).timings
      // 存在合法耗时对象时覆盖本次运行样本
      if (timing && typeof timing === 'object') {
        // 标记有耗时样本
        timingSampled = true
        // 模型请求耗时
        modelMs = Math.max(0, Number(timing.modelMs) || 0)
        // 工具执行耗时
        toolMs = Math.max(0, Number(timing.toolMs) || 0)
        // 上下文压缩次数
        compactionCount = Math.max(0, Number(timing.compactionCount) || 0)
      }
      // 正常结束事件里带 token 用量
      if (type === 'done') {
        // 读取 usage
        const usage = (event as { usage?: { totalTokens?: unknown; promptTokens?: unknown; completionTokens?: unknown } }).usage
        // 优先 totalTokens，否则输入+输出
        const total = Number(usage?.totalTokens ?? 0) || Number(usage?.promptTokens ?? 0) + Number(usage?.completionTokens ?? 0)
        // 累计 token
        if (Number.isFinite(total) && total > 0) tokens += total
      }
    }
  } catch {
    // 事件损坏按无数据处理
  }
  // 返回统计
  return { toolCalls, retryEvents, tokens, timingSampled, modelMs, toolMs, compactionCount }
}

/** 聚合当前账号最近 N 天的评测指标。 */
export function getAgentEvalSummary(
  db: DatabaseSync,
  scope: AgentEvalScope,
  rangeDays = 30
): AgentEvalSummary {
  // 窗口天数收敛到 1~365
  const safeDays = Math.max(1, Math.min(365, Math.floor(rangeDays) || 30))
  // 当前时间
  const now = new Date()
  // 统计起点
  const cutoff = new Date(now.getTime() - safeDays * 24 * 60 * 60 * 1000)
  // SQLite datetime('now') 格式（UTC，无 T）
  const cutoffSql = cutoff.toISOString().slice(0, 19).replace('T', ' ')
  // 查询运行记录（最新 500 条参与统计与趋势）
  const runs = db
    .prepare(
      `SELECT id, conversation_id, status, started_at, duration_ms, events_json, created_at
       FROM agent_runs
       WHERE tenant_id = ? AND user_id = ? AND created_at >= ?
       ORDER BY created_at DESC
       LIMIT 500`
    )
    .all(scope.tenantId, scope.userId, cutoffSql) as unknown as RunRow[]
  // 查询窗口内全部工具调用
  const toolRows = db
    .prepare(
      `SELECT ok, duration_ms
       FROM tool_calls
       WHERE tenant_id = ? AND user_id = ? AND created_at >= ?
       LIMIT 5000`
    )
    .all(scope.tenantId, scope.userId, cutoffSql) as unknown as ToolCallRow[]

  // 各状态数量
  let completedRuns = 0
  // 错误数
  let errorRuns = 0
  // 中止数
  let abortedRuns = 0
  // 其他状态
  let otherRuns = 0
  // 正常完成耗时列表
  const completedDurations: number[] = []
  // 总 token
  let totalTokens = 0
  // 有 token 的运行数
  let tokenSampledRuns = 0
  // 重试事件总数
  let retryEvents = 0
  // 触发过重试的运行数
  let retryRuns = 0
  // 事件统计的工具调用总数
  let eventToolCalls = 0
  // 阶段 15：耗时构成样本累计
  let timingModelMsTotal = 0
  // 工具耗时累计
  let timingToolMsTotal = 0
  // 上下文压缩次数累计
  let timingCompactionTotal = 0
  // 耗时构成样本数
  let timingSampleCount = 0
  // 趋势列表（稍后反转）
  const trend: AgentEvalSummary['trend'] = []
  // 遍历运行记录（当前是按时间倒序）
  for (const run of runs) {
    // 解析事件
    const inspected = inspectRunEvents(run.events_json)
    // 累计事件中的工具调用
    eventToolCalls += inspected.toolCalls
    // 累计重试次数
    retryEvents += inspected.retryEvents
    // 阶段 15：累计耗时构成样本
    if (inspected.timingSampled) {
      // 样本数加一
      timingSampleCount += 1
      // 模型耗时
      timingModelMsTotal += inspected.modelMs
      // 工具耗时
      timingToolMsTotal += inspected.toolMs
      // 上下文压缩次数
      timingCompactionTotal += inspected.compactionCount
    }
    // 该运行是否发生过重试
    if (inspected.retryEvents > 0) retryRuns += 1
    // 有 token 数据才计入样本
    if (inspected.tokens > 0) {
      // 累计 token
      totalTokens += inspected.tokens
      // 样本数加一
      tokenSampledRuns += 1
    }
    // 运行耗时
    const durationMs = Math.max(0, Number(run.duration_ms) || 0)
    // 按状态归类
    if (run.status === 'completed') {
      // 完成数
      completedRuns += 1
      // 完成耗时参与分位计算
      if (durationMs > 0) completedDurations.push(durationMs)
    } else if (run.status === 'error') {
      // 错误数
      errorRuns += 1
    } else if (run.status === 'aborted') {
      // 中止数
      abortedRuns += 1
    } else {
      // running 等未终态
      otherRuns += 1
    }
    // 趋势只保留最近 20 条，稍后按时间正序
    if (trend.length < 20) {
      // 推入趋势项
      trend.push({
        id: run.id,
        status: run.status,
        startedAt: run.started_at || run.created_at,
        durationMs,
        toolCalls: inspected.toolCalls,
        completed: run.status === 'completed'
      })
    }
  }
  // 趋势按时间从旧到新
  trend.reverse()

  // 运行总数
  const totalRuns = runs.length
  // 完成率
  const completionRate = totalRuns > 0 ? completedRuns / totalRuns : 0
  // 错误率
  const errorRate = totalRuns > 0 ? errorRuns / totalRuns : 0
  // 中止率
  const abortRate = totalRuns > 0 ? abortedRuns / totalRuns : 0
  // 有耗时样本的完成运行平均耗时
  const avgDurationMs =
    completedDurations.length > 0
      ? completedDurations.reduce((sum, value) => sum + value, 0) / completedDurations.length
      : 0
  // 50 分位
  const p50DurationMs = percentile(completedDurations, 0.5)
  // 95 分位
  const p95DurationMs = percentile(completedDurations, 0.95)

  // 工具调用总数
  const totalToolCalls = toolRows.length
  // 工具成功数
  const successfulToolCalls = toolRows.reduce((count, row) => count + (Number(row.ok) ? 1 : 0), 0)
  // 工具成功率
  const toolSuccessRate = totalToolCalls > 0 ? successfulToolCalls / totalToolCalls : 0
  // 工具耗时列表
  const toolDurations = toolRows.map((row) => Math.max(0, Number(row.duration_ms) || 0))
  // 工具平均耗时
  const avgToolDurationMs =
    toolDurations.length > 0 ? toolDurations.reduce((sum, value) => sum + value, 0) / toolDurations.length : 0
  // 工具 95 分位耗时
  const p95ToolDurationMs = percentile(toolDurations, 0.95)
  // 平均每次运行工具调用次数：优先工具审计表，没有就用事件统计
  const effectiveToolCalls = totalToolCalls > 0 ? totalToolCalls : eventToolCalls
  // 计算平均值
  const avgToolCallsPerRun = totalRuns > 0 ? effectiveToolCalls / totalRuns : 0
  // 单任务平均 token（只按有 token 数据的运行平均值）
  const avgTokensPerCompleted = tokenSampledRuns > 0 ? totalTokens / tokenSampledRuns : 0
  // 重试运行占比
  const retryRunRate = totalRuns > 0 ? retryRuns / totalRuns : 0
  // 阶段 15：耗时构成样本数
  const timingSampledRuns = timingSampleCount
  // 平均模型耗时
  const avgRunModelMs = timingSampledRuns > 0 ? timingModelMsTotal / timingSampledRuns : 0
  // 平均工具耗时（按运行口径，不同于单次工具调用平均耗时）
  const avgRunToolMs = timingSampledRuns > 0 ? timingToolMsTotal / timingSampledRuns : 0
  // 平均上下文压缩次数
  const avgCompactionCount = timingSampledRuns > 0 ? timingCompactionTotal / timingSampledRuns : 0

  // 构建各评测维度
  const dimensions: AgentEvalDimension[] = []
  // 完成率维度：有样本才纳入
  dimensions.push({
    key: 'completion',
    label: '任务完成率',
    score: totalRuns > 0 ? clampScore(completionRate * 100) : 0,
    included: totalRuns > 0,
    detail: `${completedRuns}/${totalRuns} 次运行正常完成`
  })
  // 工具成功率维度：有工具调用才纳入
  dimensions.push({
    key: 'tool',
    label: '工具成功率',
    score: totalToolCalls > 0 ? clampScore(toolSuccessRate * 100) : 0,
    included: totalToolCalls > 0,
    detail: totalToolCalls > 0 ? `${successfulToolCalls}/${totalToolCalls} 次工具调用成功` : '窗口内暂无工具调用样本'
  })
  // 稳定性维度：错误与中止加权扣分
  const reliabilityRaw = totalRuns > 0 ? 100 - errorRate * 100 * 1.5 - abortRate * 100 * 0.4 : 0
  // 推入稳定性维度
  dimensions.push({
    key: 'reliability',
    label: '执行稳定性',
    score: clampScore(reliabilityRaw),
    included: totalRuns > 0,
    detail: `错误 ${errorRuns} 次，用户中止 ${abortedRuns} 次，自动重试 ${retryEvents} 次`
  })
  // 耗时维度：有完成耗时样本才纳入
  dimensions.push({
    key: 'latency',
    label: '响应耗时',
    score: completedDurations.length > 0 ? scoreLatency(p95DurationMs) : 0,
    included: completedDurations.length > 0,
    detail: completedDurations.length > 0 ? `P95 ${formatDuration(p95DurationMs)}，均值 ${formatDuration(avgDurationMs)}` : '暂无完成耗时样本'
  })
  // 效率维度：有 token 样本才纳入
  dimensions.push({
    key: 'efficiency',
    label: 'Token 效率',
    score: tokenSampledRuns > 0 ? scoreEfficiency(avgTokensPerCompleted) : 0,
    included: tokenSampledRuns > 0,
    detail: tokenSampledRuns > 0 ? `单任务平均 ${formatTokens(avgTokensPerCompleted)} tokens` : '暂无 token 用量样本'
  })

  // 按权重汇总纳入维度，并重新归一化缺失维度权重
  let weightedSum = 0
  // 实际权重总和
  let weightTotal = 0
  // 遍历维度
  for (const dimension of dimensions) {
    // 未纳入跳过
    if (!dimension.included) continue
    // 取该维度权重
    const weight = AGENT_EVAL_WEIGHTS[dimension.key]
    // 累加加权分
    weightedSum += dimension.score * weight
    // 累加权重
    weightTotal += weight
  }
  // 综合得分
  const overallScore = weightTotal > 0 ? clampScore(weightedSum / weightTotal) : 0

  // 验收检查项
  const checks: AgentEvalCheck[] = [
    {
      label: '任务完成率',
      actual: `${Math.round(completionRate * 100)}%`,
      target: `≥ ${Math.round(AGENT_EVAL_THRESHOLDS.completionRate * 100)}%`,
      passed: totalRuns > 0 && completionRate >= AGENT_EVAL_THRESHOLDS.completionRate
    },
    {
      label: '工具调用成功率',
      actual: totalToolCalls > 0 ? `${Math.round(toolSuccessRate * 100)}%` : '无样本',
      target: `≥ ${Math.round(AGENT_EVAL_THRESHOLDS.toolSuccessRate * 100)}%`,
      passed: totalToolCalls > 0 && toolSuccessRate >= AGENT_EVAL_THRESHOLDS.toolSuccessRate
    },
    {
      label: '错误率',
      actual: `${Math.round(errorRate * 100)}%`,
      target: `≤ ${Math.round(AGENT_EVAL_THRESHOLDS.maxErrorRate * 100)}%`,
      passed: totalRuns > 0 && errorRate <= AGENT_EVAL_THRESHOLDS.maxErrorRate
    },
    {
      label: 'P95 完成耗时',
      actual: formatDuration(p95DurationMs),
      target: `≤ ${formatDuration(AGENT_EVAL_THRESHOLDS.p95DurationMs)}`,
      passed: completedDurations.length > 0 && p95DurationMs <= AGENT_EVAL_THRESHOLDS.p95DurationMs
    },
    {
      label: '综合得分',
      actual: String(overallScore),
      target: `≥ ${AGENT_EVAL_THRESHOLDS.minOverallScore}`,
      passed: overallScore >= AGENT_EVAL_THRESHOLDS.minOverallScore
    }
  ]

  // 样本是否足够正式验收
  const enoughSamples = totalRuns >= AGENT_EVAL_THRESHOLDS.minRunsForAcceptance
  // 未通过原因
  const acceptanceNotes: string[] = []
  // 样本不足提示
  if (!enoughSamples) acceptanceNotes.push(`样本不足：至少需要 ${AGENT_EVAL_THRESHOLDS.minRunsForAcceptance} 次运行才给出正式验收结论`)
  // 逐项收集未通过原因
  for (const check of checks) {
    // 跳过已通过
    if (check.passed) continue
    // 样本不足时不再重复每项
    if (!enoughSamples) continue
    // 记录未通过项
    acceptanceNotes.push(`${check.label} 当前 ${check.actual}，目标 ${check.target}`)
  }
  // 是否通过验收
  const acceptancePassed = enoughSamples && checks.every((check) => check.passed)

  // 返回汇总
  return {
    rangeDays: safeDays,
    generatedAt: now.toISOString(),
    totalRuns,
    completedRuns,
    errorRuns,
    abortedRuns,
    otherRuns,
    completionRate,
    errorRate,
    abortRate,
    avgDurationMs,
    p50DurationMs,
    p95DurationMs,
    totalToolCalls,
    successfulToolCalls,
    toolSuccessRate,
    avgToolDurationMs,
    p95ToolDurationMs,
    avgToolCallsPerRun,
    totalTokens,
    tokenSampledRuns,
    avgTokensPerCompleted,
    retryEvents,
    retryRunRate,
    timingSampledRuns,
    avgRunModelMs,
    avgRunToolMs,
    avgCompactionCount,
    overallScore,
    grade: resolveGrade(overallScore, totalRuns),
    acceptancePassed,
    acceptanceNotes,
    dimensions,
    checks,
    trend
  }
}