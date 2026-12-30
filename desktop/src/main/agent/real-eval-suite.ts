/**
 * 阶段 16E 真实模型固定任务集运行器：
 * - 负责按固定顺序准备隔离工作区、调用可注入的真实模型适配器、执行确定性判分并汇总报告；
 * - 支持长任务在第 N 个检查点模拟中断后使用检查点自动续跑；
 * - 强制执行单条超时与外部取消，清理隔离目录，生成与基线比较后的 JSON 报告；
 * - 本模块自身不读取任何密钥、不直接调用模型，付费开关由 CLI 显式控制。
 */
import { randomUUID } from 'node:crypto'
import type {
  RealEvalAgentAdapter,
  RealEvalAgentRunResult,
  RealEvalCategorySummary,
  RealEvalItemResult,
  RealEvalReport,
  RealEvalTaskDefinition,
  RealEvalToolCallRecord,
  RealEvalUsageSummary,
  RunRealEvalSuiteOptions
} from '../../shared/agent-real-eval'
import {
  REAL_EVAL_CATEGORIES,
  REAL_EVAL_DEFAULT_TRIALS,
  REAL_EVAL_LONG_TASK_TIMEOUT_MS,
  REAL_EVAL_MAX_TRIALS,
  REAL_EVAL_MIN_TRIALS,
  REAL_EVAL_SUITE_VERSION,
  REAL_EVAL_TASK_TIMEOUT_MS
} from '../../shared/agent-real-eval'
import { compareRealEvalBaseline } from './real-eval-baseline'
import { evaluateRealEvalChecks, evaluateRealEvalTrajectory } from './real-eval-grader'
import { getRealEvalDatasetVersion, selectRealEvalTasks, validateRealEvalTasks } from './real-eval-tasks'
import { cleanupRealEvalRunRoot, createRealEvalRunRoot, prepareRealEvalWorkspace } from './real-eval-workspace'

/** 四舍五入到一位小数。 */
function round1(value: number): number {
  // 保留一位小数
  return Math.round(value * 10) / 10
}

/** 四舍五入到四位小数，用于通过率。 */
function round4(value: number): number {
  // 保留四位小数
  return Math.round(value * 10000) / 10000
}

/** 累加 Token 用量。 */
function mergeUsage(current: RealEvalUsageSummary | undefined, next: RealEvalUsageSummary | undefined): RealEvalUsageSummary | undefined {
  // 两侧都没有用量时返回 undefined
  if (!current && !next) return undefined
  // 取现有或零值
  const base = current ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
  // 新用量缺省为零
  const addition = next ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
  // 返回累加结果
  return {
    promptTokens: base.promptTokens + addition.promptTokens,
    completionTokens: base.completionTokens + addition.completionTokens,
    totalTokens: base.totalTokens + addition.totalTokens
  }
}

/** 计算 P95 耗时。 */
function percentile95(values: number[]): number {
  // 空列表返回 0
  if (values.length === 0) return 0
  // 升序排序
  const sorted = [...values].sort((a, b) => a - b)
  // 计算 P95 下标
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1))
  // 返回对应值
  return Math.round(sorted[index])
}

/** 生成报告 ID。 */
function defaultReportId(): string {
  // 使用 UUID 并去掉连字符
  return randomUUID().replace(/-/g, '')
}

/** 把适配器在超时/取消时返回的结果标准化。 */
function buildAbortResult(error: string): RealEvalAgentRunResult {
  // 返回空的取消结果
  return {
    finalText: '',
    toolCalls: [],
    steps: 0,
    durationMs: 0,
    aborted: true,
    error
  }
}

/** 调用适配器并确保外层取消/超时能及时结束等待。 */
async function invokeAdapterWithAbort(
  adapter: RealEvalAgentAdapter,
  input: Parameters<RealEvalAgentAdapter['run']>[0],
  signal: AbortSignal,
  getAbortReason: () => string
): Promise<{ result: RealEvalAgentRunResult; timedOutByRace: boolean }> {
  // 标记是否由外层取消竞速先返回
  let abortedByRace = false
  // 外层取消时的兜底 Promise
  const abortPromise = new Promise<RealEvalAgentRunResult>((resolveAbort) => {
    // 取消回调
    const onAbort = (): void => {
      // 标记由竞速返回
      abortedByRace = true
      // 返回带原因的取消结果
      resolveAbort(buildAbortResult(getAbortReason()))
    }
    // 已经取消则立即返回
    if (signal.aborted) {
      onAbort()
      return
    }
    // 监听一次取消
    signal.addEventListener('abort', onAbort, { once: true })
  })
  // 适配器调用异常也转为结果，避免未捕获拒绝
  const runPromise = adapter.run(input).catch((error: unknown): RealEvalAgentRunResult => ({
    finalText: '',
    toolCalls: [],
    steps: 0,
    durationMs: 0,
    error: error instanceof Error ? error.message : String(error)
  }))
  // 竞速等待适配器或取消
  const result = await Promise.race([runPromise, abortPromise])
  // 如果竞速由取消先返回，给后台 Promise 挂接兜底，避免后续未处理拒绝
  if (abortedByRace) runPromise.catch(() => undefined)
  // 返回结果与竞速标记
  return { result, timedOutByRace: abortedByRace }
}

/** 运行单条任务（含隔离工作区、超时控制、检查点续跑与判分）。 */
async function runSingleTask(
  task: RealEvalTaskDefinition,
  runRoot: string,
  options: RunRealEvalSuiteOptions
): Promise<RealEvalItemResult> {
  // 记录任务开始时间
  const startedAt = Date.now()
  // 确定单条超时
  const timeoutMs =
    options.timeoutOverrideMs ??
    (task.longRunning ? REAL_EVAL_LONG_TASK_TIMEOUT_MS : REAL_EVAL_TASK_TIMEOUT_MS)
  // 创建任务级取消控制器
  const controller = new AbortController()
  // 是否因超时取消
  let timedOut = false
  // 是否因外部取消
  let externallyCancelled = false
  // 外部取消监听器
  const onExternalAbort = (): void => {
    // 记录外部取消并中止
    externallyCancelled = true
    controller.abort()
  }
  // 外部信号已取消则立即中止
  if (options.signal?.aborted) onExternalAbort()
  // 否则监听外部取消
  else options.signal?.addEventListener('abort', onExternalAbort, { once: true })
  // 超时定时器
  const timer = setTimeout(() => {
    // 记录超时并中止
    timedOut = true
    controller.abort()
  }, timeoutMs)
  // 隔离工作区句柄
  let handle: ReturnType<typeof prepareRealEvalWorkspace> | undefined
  // 是否保留工作区
  const keepWorkspaces = options.keepWorkspaces === true
  // 默认失败结果构造器（阶段 40：补齐试验字段）
  const buildFailure = (error: string, toolCalls: RealEvalToolCallRecord[] = [], attempts = 1): RealEvalItemResult => ({
    id: task.id,
    name: task.name,
    category: task.category,
    difficulty: task.difficulty,
    passed: false,
    score: 0,
    detail: `运行失败：${error}`,
    durationMs: Date.now() - startedAt,
    attempts,
    steps: 0,
    toolCallCount: toolCalls.length,
    toolCalls,
    error,
    finalTextPreview: '',
    checks: [],
    trials: 1,
    passedTrials: 0,
    trialScores: [0]
  })
  try {
    // 准备隔离工作区
    handle = prepareRealEvalWorkspace(task, runRoot)
    // 汇总工具调用
    const allToolCalls: RealEvalToolCallRecord[] = []
    // 汇总 Token 用量
    let totalUsage: RealEvalUsageSummary | undefined
    // 最终回答
    let finalText = ''
    // 最终步数
    let steps = 0
    // 致命错误
    let fatalError: string | undefined
    // 实际尝试次数
    let attempts = 0
    // 续跑起点
    let resumedFromStep: number | undefined
    // 下一次尝试的续跑输入
    let pendingResume: { step: number; messages: unknown[] } | undefined
    // 下一次尝试是否模拟中断
    let interruptAfterSteps = task.interruptAfterSteps
    // 最多两次尝试：首次 + 一次检查点续跑
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      // 记录尝试次数
      attempts = attempt
      // 调用适配器并等待超时/取消
      const { result } = await invokeAdapterWithAbort(
        options.adapter,
        {
          task,
          workspaceRoot: handle.root,
          signal: controller.signal,
          resume: pendingResume,
          interruptAfterSteps
        },
        controller.signal,
        () => {
          // 区分超时与外部取消
          if (timedOut) return `任务超时（${timeoutMs}ms）`
          if (externallyCancelled) return '任务已被外部取消'
          return '任务已取消'
        }
      )
      // 累加工具调用
      allToolCalls.push(...(result.toolCalls ?? []))
      // 累加 Token
      totalUsage = mergeUsage(totalUsage, result.usage)
      // 更新最终回答
      if (result.finalText) finalText = result.finalText
      // 更新步数
      steps = Math.max(steps, result.steps ?? 0)
      // 如果按计划模拟中断，进入续跑
      if (result.interrupted) {
        // 没有检查点或已经是第二次仍中断，按失败处理
        if (!result.checkpoint || attempt >= 2) {
          fatalError = '模拟中断后未获得可用检查点或续跑后再次中断'
          break
        }
        // 记录检查点作为第二次尝试输入
        pendingResume = result.checkpoint
        // 记录续跑起点
        resumedFromStep = result.checkpoint.step
        // 第二次不再模拟中断
        interruptAfterSteps = undefined
        // 继续下一次尝试
        continue
      }
      // 模型/运行错误
      if (result.error) {
        fatalError = result.error
        break
      }
      // 被取消（非模拟中断）
      if (result.aborted) {
        fatalError = timedOut ? `任务超时（${timeoutMs}ms）` : externallyCancelled ? '任务已被外部取消' : '任务已取消'
        break
      }
      // 正常结束
      break
    }
    // 最终执行确定性判分（即使有错误也保留判分详情便于排查）
    const grade = evaluateRealEvalChecks(handle.root, task.checks, finalText)
    // 阶段 40：单次试验耗时（用于轨迹耗时约束与逐次统计）
    const trialDurationMs = Date.now() - startedAt
    // 阶段 40：有轨迹约束时执行轨迹级判分（必须/禁用工具、次数、步数、耗时、Token）
    const trajectoryResult = task.trajectory
      ? evaluateRealEvalTrajectory(task.trajectory, {
          toolCalls: allToolCalls,
          steps,
          durationMs: trialDurationMs,
          totalTokens: totalUsage?.totalTokens ?? 0
        })
      : null
    // 阶段 40：把轨迹判分作为一条额外检查项纳入结果
    const allCheckResults = trajectoryResult ? [...grade.results, trajectoryResult.check] : grade.results
    // 轨迹违反说明
    const trajectoryViolations = trajectoryResult?.violations ?? []
    // 有致命错误、判分不通过或轨迹约束违反都视为本次试验未通过
    const passed = !fatalError && grade.passed && trajectoryViolations.length === 0
    // 阶段 40：把轨迹约束视为等权一项计算得分（宽松兜底，避免直接归零）
    const rawScore = fatalError
      ? 0
      : trajectoryResult && trajectoryViolations.length > 0
        ? round1((grade.score * grade.results.length) / (grade.results.length + 1))
        : grade.score
    // 失败判分项标签
    const failedChecks = allCheckResults.filter((item) => !item.passed).map((item) => item.label)
    // 生成摘要
    const detail = fatalError
      ? `运行失败：${fatalError}`
      : trajectoryViolations.length > 0
        ? `轨迹约束未通过：${trajectoryViolations.slice(0, 3).join('；')}`
        : grade.passed
          ? `全部 ${task.checks.length} 项判分通过${attempts > 1 ? '（含断点续跑）' : ''}`
          : `判分未通过：${failedChecks.slice(0, 4).join('；')}${failedChecks.length > 4 ? ' 等' : ''}`
    // 构造任务结果（单次试验）
    const item: RealEvalItemResult = {
      id: task.id,
      name: task.name,
      category: task.category,
      difficulty: task.difficulty,
      passed,
      score: rawScore,
      detail,
      durationMs: trialDurationMs,
      attempts,
      resumedFromStep,
      steps,
      toolCallCount: allToolCalls.length,
      toolCalls: allToolCalls,
      usage: totalUsage,
      error: fatalError,
      finalTextPreview: finalText.length > 400 ? `${finalText.slice(0, 400)}…` : finalText,
      checks: allCheckResults,
      trials: 1,
      passedTrials: passed ? 1 : 0,
      trialScores: [rawScore],
      trajectoryViolations: trajectoryViolations.length > 0 ? trajectoryViolations : undefined
    }
    // 打印/回调前确保清理
    return item
  } catch (error) {
    // 捕获工作区准备或未知异常
    const message = error instanceof Error ? error.message : String(error)
    // 返回失败结果
    return buildFailure(message)
  } finally {
    // 清理超时定时器
    clearTimeout(timer)
    // 移除外部取消监听
    options.signal?.removeEventListener('abort', onExternalAbort)
    // 非保留模式清理当前任务目录
    if (!keepWorkspaces) handle?.cleanup()
  }
}

/** 阶段 40：把同一任务的多次试验结果聚合为一条任务结果（pass^k 口径：全部试验通过才算通过）。 */
function aggregateTaskTrials(task: RealEvalTaskDefinition, trialItems: RealEvalItemResult[]): RealEvalItemResult {
  // 试验次数（至少 1）
  const trials = Math.max(1, trialItems.length)
  // 通过试验数
  const passedTrials = trialItems.filter((item) => item.passed).length
  // 每次试验得分
  const trialScores = trialItems.map((item) => item.score)
  // 平均得分
  const averageScore = round1(trialScores.reduce((sum, value) => sum + value, 0) / trials)
  // 第一条失败试验（用于展示失败详情）
  const failedTrial = trialItems.find((item) => !item.passed)
  // 展示用样本（优先失败试验，其次最后一次）
  const sample = failedTrial ?? trialItems[trials - 1]
  // 合并多次试验的 Token 用量
  let usage: RealEvalUsageSummary | undefined
  for (const item of trialItems) usage = mergeUsage(usage, item.usage)
  // 汇总并去重轨迹违反说明
  const trajectoryViolations = [...new Set(trialItems.flatMap((item) => item.trajectoryViolations ?? []))]
  // 所有试验都报错才保留错误字段
  const error = trialItems.every((item) => Boolean(item.error)) ? trialItems[0].error : undefined
  // 生成汇总说明
  const detail =
    passedTrials === trials
      ? `${trials} 次试验全部通过`
      : `${trials} 次试验通过 ${passedTrials} 次；${sample.detail}`
  // 返回聚合结果
  return {
    id: task.id,
    name: task.name,
    category: task.category,
    difficulty: task.difficulty,
    // 严格口径：所有试验都通过才算任务通过
    passed: passedTrials === trials,
    // 任务得分取多次试验平均分
    score: averageScore,
    // 详情
    detail,
    // 单次试验平均耗时
    durationMs: Math.round(trialItems.reduce((sum, item) => sum + item.durationMs, 0) / trials),
    // 单次试验最大尝试次数（含断点续跑）
    attempts: Math.max(...trialItems.map((item) => item.attempts)),
    // 续跑起点（如有）
    resumedFromStep: trialItems.find((item) => item.resumedFromStep !== undefined)?.resumedFromStep,
    // 单次试验平均步数
    steps: Math.round(trialItems.reduce((sum, item) => sum + item.steps, 0) / trials),
    // 单次试验平均工具调用次数
    toolCallCount: Math.round(trialItems.reduce((sum, item) => sum + item.toolCallCount, 0) / trials),
    // 工具调用明细取展示样本
    toolCalls: sample.toolCalls,
    // 多次试验 Token 合计
    usage,
    // 全部失败时保留错误
    error,
    // 最终回答预览取展示样本
    finalTextPreview: sample.finalTextPreview,
    // 判分项取展示样本
    checks: sample.checks,
    // 试验次数
    trials,
    // 通过试验数
    passedTrials,
    // 每次试验得分
    trialScores,
    // 轨迹违反说明
    trajectoryViolations: trajectoryViolations.length > 0 ? trajectoryViolations : undefined
  }
}

/** 运行真实模型固定任务集并生成报告。 */
export async function runRealEvalSuite(options: RunRealEvalSuiteOptions): Promise<RealEvalReport> {
  // 校验任务定义完整性
  const problems = validateRealEvalTasks()
  // 任务集不合法直接拒绝运行
  if (problems.length > 0) throw new Error(`真实评测任务集校验失败：${problems.join('；')}`)
  // 按过滤条件选择任务
  const tasks = selectRealEvalTasks(options.taskIds)
  // 指定任务为空时抛错
  if (tasks.length === 0) throw new Error('没有可运行的真实评测任务，请检查 taskIds')
  // 校验请求的 ID 是否存在
  if (options.taskIds && options.taskIds.length > 0) {
    // 已选任务 ID 集合
    const selectedIds = new Set(tasks.map((task) => task.id))
    // 找出不存在的 ID
    const missingIds = options.taskIds.filter((id) => !selectedIds.has(id))
    // 存在未知 ID 直接抛错
    if (missingIds.length > 0) throw new Error(`未知任务 ID：${missingIds.join('、')}`)
  }
  // 阶段 40：校验并归一化每条任务的试验次数
  const trials = options.trials ?? REAL_EVAL_DEFAULT_TRIALS
  // 必须是 1～REAL_EVAL_MAX_TRIALS 的整数
  if (!Number.isInteger(trials) || trials < REAL_EVAL_MIN_TRIALS || trials > REAL_EVAL_MAX_TRIALS) {
    throw new Error(`trials 必须为 ${REAL_EVAL_MIN_TRIALS}～${REAL_EVAL_MAX_TRIALS} 的整数`)
  }
  // 开始时间
  const startedAt = Date.now()
  // 时间源
  const now = options.now ?? (() => new Date())
  // 报告 ID
  const reportId = options.createId ? options.createId() : defaultReportId()
  // 临时 runRoot
  const runRoot = options.workspaceRunRoot ?? createRealEvalRunRoot()
  // 任务结果列表
  const items: RealEvalItemResult[] = []
  try {
    // 逐条执行，保持固定顺序
    for (let index = 0; index < tasks.length; index += 1) {
      // 当前任务
      const task = tasks[index]
      // 收集本条任务的多次试验结果
      const trialItems: RealEvalItemResult[] = []
      // 每条任务独立跑 trials 次（每次使用全新隔离工作区）
      for (let trial = 1; trial <= trials; trial += 1) {
        // 运行单次试验
        const trialItem = await runSingleTask(task, runRoot, options)
        // 记录单次结果
        trialItems.push(trialItem)
      }
      // 聚合为一条任务结果
      const item = trials === 1 ? trialItems[0] : aggregateTaskTrials(task, trialItems)
      // 收集结果
      items.push(item)
      // 通知进度
      options.onItemComplete?.(item, index + 1, tasks.length)
    }
  } finally {
    // 非保留模式清理整个临时根目录
    if (!options.keepWorkspaces) cleanupRealEvalRunRoot(runRoot)
  }
  // 统计严格通过（所有试验均通过）的任务数
  const passedCount = items.filter((item) => item.passed).length
  // 任务总数
  const total = items.length
  // 试验总次数
  const totalTrials = total * trials
  // 单次试验通过总数
  const passedTrialsTotal = items.reduce((sum, item) => sum + item.passedTrials, 0)
  // 阶段 40：单次试验通过率（pass@1 口径）
  const passRate = totalTrials > 0 ? round4(passedTrialsTotal / totalTrials) : 0
  // 阶段 40：pass^k（全部试验通过的任务占比，可靠性口径）
  const passAllRate = total > 0 ? round4(passedCount / total) : 0
  // 阶段 40：pass@k（至少一次通过的任务占比）
  const passAtLeastOnceRate = total > 0 ? round4(items.filter((item) => item.passedTrials > 0).length / total) : 0
  // 阶段 40：轨迹约束违反总数
  const trajectoryViolationCount = items.reduce((sum, item) => sum + (item.trajectoryViolations?.length ?? 0), 0)
  // 总分（各任务得分均值）
  const score = total > 0 ? round1(items.reduce((sum, item) => sum + item.score, 0) / total) : 0
  // 总 Token 与输入/输出 Token
  let totalTokens = 0
  let promptTokens = 0
  let completionTokens = 0
  // 逐条累加
  for (const item of items) {
    totalTokens += item.usage?.totalTokens ?? 0
    promptTokens += item.usage?.promptTokens ?? 0
    completionTokens += item.usage?.completionTokens ?? 0
  }
  // 生成分类汇总（固定分类顺序）
  const categories: RealEvalCategorySummary[] = REAL_EVAL_CATEGORIES.map((category) => {
    // 该分类下的任务
    const categoryItems = items.filter((item) => item.category === category.key)
    // 严格通过数（全部试验通过）
    const categoryPassed = categoryItems.filter((item) => item.passed).length
    // 阶段 40：分类单次试验通过率（与总报告口径一致）
    const categoryPassRate =
      categoryItems.length > 0
        ? round4(
            categoryItems.reduce((sum, item) => sum + item.passedTrials, 0) / (categoryItems.length * trials)
          )
        : 0
    // 总分均值
    const categoryScore =
      categoryItems.length > 0 ? round1(categoryItems.reduce((sum, item) => sum + item.score, 0) / categoryItems.length) : 0
    // 返回分类汇总
    return {
      category: category.key,
      label: category.label,
      total: categoryItems.length,
      passed: categoryPassed,
      passRate: categoryPassRate,
      score: categoryScore
    }
  }).filter((category) => category.total > 0)
  // 构造基础报告
  const baseReport: RealEvalReport = {
    id: reportId,
    suiteVersion: REAL_EVAL_SUITE_VERSION,
    // 阶段 40：数据集内容版本（任务定义哈希）
    datasetVersion: getRealEvalDatasetVersion(),
    // 阶段 40：每条任务试验次数
    trials,
    // 阶段 40：pass^k 与 pass@k
    passAllRate,
    passAtLeastOnceRate,
    // 阶段 40：轨迹约束违反总数
    trajectoryViolationCount,
    generatedAt: now().toISOString(),
    model: options.model,
    total,
    passed: passedCount,
    failed: total - passedCount,
    passRate,
    score,
    allPassed: passedCount === total && total > 0,
    durationMs: Date.now() - startedAt,
    totalTokens,
    promptTokens,
    completionTokens,
    avgDurationMs: total > 0 ? Math.round(items.reduce((sum, item) => sum + item.durationMs, 0) / total) : 0,
    p95DurationMs: percentile95(items.map((item) => item.durationMs)),
    categories,
    items,
    baseline: {
      hasBaseline: false,
      comparable: true,
      currentScore: score,
      regressions: [],
      improvements: [],
      categoryDeltas: [],
      passed: true,
      notes: []
    }
  }
  // 与基线比较并写入报告
  baseReport.baseline = compareRealEvalBaseline(baseReport, options.baselineReport ?? null, options.baselineOptions)
  // 返回完整报告
  return baseReport
}