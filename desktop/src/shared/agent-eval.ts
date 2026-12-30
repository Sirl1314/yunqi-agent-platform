/**
 * Agent 性能评测指标与验收阈值（阶段 14E，单一事实来源）：
 * - 主进程计算与渲染层展示共用这里的类型、阈值与评分公式；
 * - 所有阈值集中配置，禁止在页面或 IPC 中散落魔法数字；
 * - 评分只用于产品验收与趋势对比，不等同于模型能力榜单。
 */

/** 评测口径配置：所有验收阈值集中维护。 */
export const AGENT_EVAL_THRESHOLDS = {
  /** 最少样本数：少于该数量只显示趋势，不给出正式验收结论。 */
  minRunsForAcceptance: 5,
  /** 任务完成率目标（正常完成 / 全部运行）。 */
  completionRate: 0.85,
  /** 工具调用成功率目标。 */
  toolSuccessRate: 0.9,
  /** 错误率上限（error 运行 / 全部运行）。 */
  maxErrorRate: 0.1,
  /** 95 分位运行耗时目标毫秒（2 分钟）。 */
  p95DurationMs: 120_000,
  /** 95 分位耗时满分阈值毫秒（20 秒），低于此值延迟维度满分。 */
  latencyFullScoreMs: 20_000,
  /** 95 分位耗时零分阈值毫秒（300 秒），高于此值延迟维度按最低 20 分。 */
  latencyZeroScoreMs: 300_000,
  /** 单任务平均 token 目标（8 万），低于此值效率满分。 */
  tokensPerTaskTarget: 80_000,
  /** 单任务平均 token 零分阈值（50 万）。 */
  tokensPerTaskZero: 500_000,
  /** 综合验收最低分。 */
  minOverallScore: 75,
  /** 综合等级线。 */
  grades: { A: 85, B: 70, C: 55 }
} as const

/** 综合评分权重（缺失维度的权重会自动按比例重分配）。 */
export const AGENT_EVAL_WEIGHTS = {
  // 任务完成率
  completion: 0.35,
  // 工具调用成功率
  tool: 0.2,
  // 执行稳定性（错误/中止惩罚）
  reliability: 0.2,
  // 耗时表现（p95）
  latency: 0.15,
  // Token 效率（单任务平均 token）
  efficiency: 0.1
} as const

/** 单个评测维度的展示结构。 */
export interface AgentEvalDimension {
  // 维度键
  key: 'completion' | 'tool' | 'reliability' | 'latency' | 'efficiency'
  // 展示名称
  label: string
  // 0~100 得分
  score: number
  // 是否纳入综合评分（无样本时为 false）
  included: boolean
  // 维度说明
  detail: string
}

/** 验收检查项。 */
export interface AgentEvalCheck {
  // 检查项名称
  label: string
  // 当前值文案
  actual: string
  // 目标值文案
  target: string
  // 是否通过
  passed: boolean
}

/** 评测汇总结果。 */
export interface AgentEvalSummary {
  // 统计窗口天数
  rangeDays: number
  // 生成时间 ISO
  generatedAt: string
  // 总运行数
  totalRuns: number
  // 正常完成数
  completedRuns: number
  // 错误数
  errorRuns: number
  // 用户中止数
  abortedRuns: number
  // 进行中或未知状态数
  otherRuns: number
  // 任务完成率 0~1
  completionRate: number
  // 错误率 0~1
  errorRate: number
  // 中止率 0~1
  abortRate: number
  // 平均完成耗时毫秒
  avgDurationMs: number
  // 50 分位完成耗时毫秒
  p50DurationMs: number
  // 95 分位完成耗时毫秒
  p95DurationMs: number
  // 工具调用总数
  totalToolCalls: number
  // 工具调用成功数
  successfulToolCalls: number
  // 工具调用成功率 0~1（无调用时为 0）
  toolSuccessRate: number
  // 工具调用平均耗时毫秒
  avgToolDurationMs: number
  // 工具调用 95 分位耗时毫秒
  p95ToolDurationMs: number
  // 平均每次运行工具调用次数
  avgToolCallsPerRun: number
  // 总 token 数（仅统计有 usage 的运行）
  totalTokens: number
  // 有 token 统计的运行数
  tokenSampledRuns: number
  // 每个正常完成任务的平均 token（无样本为 0）
  avgTokensPerCompleted: number
  // 模型自动重试/切换备用模型次数（来自执行链 progress 事件）
  retryEvents: number
  // 触发过重试的运行占比 0~1
  retryRunRate: number
  // 阶段 15：带耗时构成的运行样本数
  timingSampledRuns: number
  // 阶段 15：每次完成运行平均模型请求耗时毫秒
  avgRunModelMs: number
  // 阶段 15：每次完成运行平均工具执行耗时毫秒
  avgRunToolMs: number
  // 阶段 15：每次完成运行平均上下文压缩次数
  avgCompactionCount: number
  // 综合得分 0~100
  overallScore: number
  // 综合等级 A/B/C/D/样本不足
  grade: 'A' | 'B' | 'C' | 'D' | '样本不足'
  // 是否达到正式验收标准
  acceptancePassed: boolean
  // 未通过原因列表
  acceptanceNotes: string[]
  // 各维度得分
  dimensions: AgentEvalDimension[]
  // 验收检查项
  checks: AgentEvalCheck[]
  // 最近 N 次运行趋势（按时间从旧到新）
  trend: Array<{
    // 运行 ID
    id: string
    // 运行状态
    status: string
    // 开始时间
    startedAt: string
    // 耗时毫秒
    durationMs: number
    // 工具调用数（从事件统计）
    toolCalls: number
    // 是否正常完成
    completed: boolean
  }>
}

/** 计算分位数（空数组返回 0）。 */
export function percentile(values: number[], ratio: number): number {
  // 过滤非法数字并升序排序
  const sorted = values.filter((value) => Number.isFinite(value) && value >= 0).sort((a, b) => a - b)
  // 空数组返回 0
  if (sorted.length === 0) return 0
  // 下标按比例收敛
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))
  // 返回对应分位值
  return sorted[index]
}

/** 把数值限制在 0~100。 */
export function clampScore(value: number): number {
  // 非数字按 0
  if (!Number.isFinite(value)) return 0
  // 收敛到 0~100
  return Math.max(0, Math.min(100, Math.round(value)))
}

/** 计算耗时维度得分：p95 越低分越高。 */
export function scoreLatency(p95Ms: number): number {
  // 未采集到耗时返回 0
  if (!Number.isFinite(p95Ms) || p95Ms <= 0) return 0
  // 满分线以内直接 100
  if (p95Ms <= AGENT_EVAL_THRESHOLDS.latencyFullScoreMs) return 100
  // 超过零分线按最低 20 分
  if (p95Ms >= AGENT_EVAL_THRESHOLDS.latencyZeroScoreMs) return 20
  // 线性扣分：满分线到零分线映射到 100~20
  const span = AGENT_EVAL_THRESHOLDS.latencyZeroScoreMs - AGENT_EVAL_THRESHOLDS.latencyFullScoreMs
  // 当前超出满分线的比例
  const overflow = p95Ms - AGENT_EVAL_THRESHOLDS.latencyFullScoreMs
  // 返回线性分数
  return clampScore(100 - (overflow / span) * 80)
}

/** 计算 Token 效率维度得分：单任务平均 token 越低分越高。 */
export function scoreEfficiency(avgTokens: number): number {
  // 无 token 数据由调用方决定是否纳入
  if (!Number.isFinite(avgTokens) || avgTokens <= 0) return 0
  // 目标线以内满分
  if (avgTokens <= AGENT_EVAL_THRESHOLDS.tokensPerTaskTarget) return 100
  // 超过零分线按最低 20 分
  if (avgTokens >= AGENT_EVAL_THRESHOLDS.tokensPerTaskZero) return 20
  // 线性扣分
  const span = AGENT_EVAL_THRESHOLDS.tokensPerTaskZero - AGENT_EVAL_THRESHOLDS.tokensPerTaskTarget
  // 超出目标线的 token 数
  const overflow = avgTokens - AGENT_EVAL_THRESHOLDS.tokensPerTaskTarget
  // 返回线性分数
  return clampScore(100 - (overflow / span) * 80)
}

/** 根据综合得分给出等级。 */
export function resolveGrade(score: number, totalRuns: number): AgentEvalSummary['grade'] {
  // 样本不足不评级
  if (totalRuns < AGENT_EVAL_THRESHOLDS.minRunsForAcceptance) return '样本不足'
  // A 级
  if (score >= AGENT_EVAL_THRESHOLDS.grades.A) return 'A'
  // B 级
  if (score >= AGENT_EVAL_THRESHOLDS.grades.B) return 'B'
  // C 级
  if (score >= AGENT_EVAL_THRESHOLDS.grades.C) return 'C'
  // 其余 D 级
  return 'D'
}