/**
 * 后台子 Agent 管理器（阶段 20B）：
 * - 对齐 Claude Code background subagents：派发后立即返回 run_id，不阻塞主 Agent 循环；
 * - 每个后台任务持独立 AbortController，不绑定主对话请求生命周期，主对话结束后继续运行；
 * - 全局并发受共享配置上限约束，单会话在途任务数受配置上限约束；
 * - 应用退出时中止全部活跃任务并把 running 记录标记为 interrupted（重启不自动续跑，对齐文档边界）。
 */
import type { DatabaseSync } from 'node:sqlite'
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
import {
  createSubagentRun,
  countSubagentRuns,
  markAllRunningSubagentRunsInterrupted,
  updateSubagentRun
} from '../local-db/repositories/subagent-runs'
// 阶段 20G：后台任务结束后落独立 Trace（属性挂 parent_trace_id 关联主链路）并推送 OTLP
import { TraceRecorder } from './tracing'
import { publishTraceToOtlpHttp } from './otlp-exporter'
import { saveAgentTrace } from '../local-db/repositories/traces'

/** 后台子 Agent 运行函数（由 IPC 层注入，内部自带模型配置、工具注册表与权限门控）。 */
export type BackgroundSubagentRunFn = (input: {
  // 子任务正文
  task: string
  // 可选补充背景
  context?: string
  // 可选自定义子 Agent 定义名
  agent?: string
  // 后台任务独立取消信号
  signal: AbortSignal
  // 后台任务不弹交互确认（与并行子任务一致）
  parallel: true
  // 该后台任务的子 Agent 会话 ID（首次运行无历史）
  sessionId: string
}) => Promise<{
  // 是否成功
  ok: boolean
  // 成功结论
  result?: string
  // 失败原因
  error?: string
  // 子 Agent 消息历史（落库供 resume）
  messages?: unknown[]
  // 工具调用次数
  toolCount?: number
}>

/** 活跃任务条目。 */
interface ActiveEntry {
  // 任务状态
  status: 'queued' | 'running'
  // 独立取消控制器
  controller: AbortController
}

/** 应用级活跃任务注册表：run_id -> 条目。 */
const activeRuns = new Map<string, ActiveEntry>()

/** 当前正在执行的并发数。 */
let runningCount = 0

/** 排队等待执行的唤醒函数队列。 */
const waitingQueue: Array<() => void> = []

/** 申请一个并发槽位；达到并发上限时挂起等待。 */
async function acquireSlot(): Promise<void> {
  // 未达上限直接占位
  if (runningCount < AGENT_RUNTIME_LIMITS.subagentBackgroundMaxConcurrency) {
    runningCount += 1
    return
  }
  // 排队等待
  await new Promise<void>((resolve) => {
    waitingQueue.push(resolve)
  })
}

/** 释放一个并发槽位并唤醒队首等待者。 */
function releaseSlot(): void {
  // 唤醒一个等待者（若有）
  const next = waitingQueue.shift()
  if (next) {
    next()
    return
  }
  // 无等待者则递减并发数
  runningCount -= 1
}

/**
 * 派发一个后台子 Agent 任务：
 * - 校验单会话在途任务上限；
 * - 先落库 running 记录（run_id 即子 Agent 会话 ID）；
 * - 立即返回，真正的模型执行在后台进行。
 */
export function dispatchBackgroundSubagent(
  db: DatabaseSync,
  input: {
    // 租户 + 用户 + 会话作用域
    scope: { tenantId: string; userId: string; conversationId: string }
    // 子任务正文
    task: string
    // 可选补充背景
    context?: string
    // 可选自定义子 Agent 定义名
    agent?: string
    // 阶段 20G：父 Trace 上下文（派发该后台任务的主运行 span），用于全链路关联
    parentTrace?: { traceId: string; spanId: string }
  },
  runFn: BackgroundSubagentRunFn
): { ok: boolean; runId?: string; error?: string } {
  // 未提供执行函数直接失败
  if (typeof runFn !== 'function') return { ok: false, error: '后台子 Agent 执行函数未注入' }
  // 会话 ID 校验
  const conversationId = (input.scope.conversationId || '').trim()
  if (!conversationId) return { ok: false, error: '缺少会话 ID，无法派发后台子 Agent' }
  // 任务正文校验
  const task = (input.task || '').trim()
  if (!task) return { ok: false, error: '缺少子任务正文' }
  // 在途任务数：包括运行中与排队（两者都未落终态）
  const inFlight = countInFlightRuns(db, input.scope)
  // 超出单会话在途上限拒绝
  if (inFlight >= AGENT_RUNTIME_LIMITS.subagentBackgroundMaxInFlight) {
    return {
      ok: false,
      error: `当前会话在途后台子 Agent 已达上限（${AGENT_RUNTIME_LIMITS.subagentBackgroundMaxInFlight} 个），请等待部分任务完成后再派发`
    }
  }
  // 创建运行记录（ID 即子 Agent 会话 ID）
  const record = createSubagentRun(db, input.scope, {
    agent: input.agent,
    runMode: 'background',
    taskSummary: task
  })
  // 独立取消控制器
  const controller = new AbortController()
  // 登记活跃任务（先排队）
  activeRuns.set(record.id, { status: 'queued', controller })
  // 后台执行（不 await，立即返回）；带上父 Trace 上下文与派发时间供完成后落 Trace
  void executeBackgroundTask(db, input.scope, record.id, runFn, {
    task,
    context: input.context,
    agent: input.agent,
    signal: controller.signal,
    startedAt: Date.now(),
    parentTrace: input.parentTrace
  })
  // 立即返回任务 ID
  return { ok: true, runId: record.id }
}

/** 统计指定作用域内的在途任务数（running + queued 都以 DB running 状态表示）。 */
function countInFlightRuns(db: DatabaseSync, scope: { tenantId: string; userId: string; conversationId: string }): number {
  // 数据库层 running 记录数即真实在途数
  return countSubagentRuns(db, scope, ['running'])
}

/** 执行单个后台任务：等并发槽位 -> 运行 -> 落终态 -> 释放槽位。 */
async function executeBackgroundTask(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string; conversationId: string },
  runId: string,
  runFn: BackgroundSubagentRunFn,
  payload: {
    task: string
    context?: string
    agent?: string
    signal: AbortSignal
    // 阶段 20G：派发时间（Trace 起点）与父 Trace 上下文（全链路关联）
    startedAt: number
    parentTrace?: { traceId: string; spanId: string }
  }
): Promise<void> {
  // 等待并发槽位
  await acquireSlot()
  // 执行结果状态（供收尾 Trace 落库）
  let outcomeStatus: 'completed' | 'failed' = 'failed'
  try {
    // 标记为运行中
    const entry = activeRuns.get(runId)
    if (entry) entry.status = 'running'
    // 执行子 Agent（后台不弹交互确认）
    const result = await runFn({
      task: payload.task,
      ...(payload.context ? { context: payload.context } : {}),
      ...(payload.agent ? { agent: payload.agent } : {}),
      signal: payload.signal,
      parallel: true,
      sessionId: runId
    })
    // 写终态（取消时按 failed 记录，避免残留 running）
    if (payload.signal.aborted) {
      updateSubagentRun(db, scope, runId, {
        status: 'failed',
        result: '后台子 Agent 已停止',
        messages: result.messages ?? [],
        toolCount: result.toolCount ?? 0
      })
    } else if (result.ok) {
      updateSubagentRun(db, scope, runId, {
        status: 'completed',
        result: result.result ?? '',
        messages: result.messages ?? [],
        toolCount: result.toolCount ?? 0
      })
      // 记录成功状态
      outcomeStatus = 'completed'
    } else {
      updateSubagentRun(db, scope, runId, {
        status: 'failed',
        result: result.error || '后台子 Agent 执行失败',
        messages: result.messages ?? [],
        toolCount: result.toolCount ?? 0
      })
    }
  } catch (error) {
    // 执行异常落 failed
    try {
      updateSubagentRun(db, scope, runId, {
        status: 'failed',
        result: error instanceof Error ? error.message : '后台子 Agent 执行异常'
      })
    } catch {
      // 落库失败不再处理
    }
  } finally {
    // 阶段 20G：后台任务收尾落独立 Trace（parent_trace_id 关联主链路），失败不影响任务状态
    try {
      persistBackgroundTrace(db, scope, runId, payload, outcomeStatus)
    } catch {
      // Trace 落库失败不影响后台任务终态
    }
    // 清理活跃注册表并释放槽位
    activeRuns.delete(runId)
    releaseSlot()
  }
}

/** 主动停止单个后台任务（只影响仍活跃的任务）。 */
export function stopBackgroundSubagent(runId: string): boolean {
  // 找活跃条目
  const entry = activeRuns.get(runId)
  // 不存在或已完成返回 false
  if (!entry) return false
  // 触发取消
  entry.controller.abort()
  return true
}

/**
 * 阶段 20G：后台任务收尾落独立 Trace。
 * - 独立 traceId（不占用主对话 Trace 的 message_id 唯一键），根属性记录 parent_trace_id 关联主链路；
 * - message_id 用合成键 subagent-bg-<runId>，重复执行时替换旧记录；
 * - 落库后按配置推送 OTLP（未配置端点时 no-op）。
 */
function persistBackgroundTrace(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string; conversationId: string },
  runId: string,
  payload: { startedAt: number; parentTrace?: { traceId: string; spanId: string } },
  outcomeStatus: 'completed' | 'failed'
): void {
  // 创建采集器（独立 trace，根 span 为 agent.run）
  const recorder = new TraceRecorder({
    tenantId: scope.tenantId,
    userId: scope.userId,
    conversationId: scope.conversationId,
    messageId: `subagent-bg-${runId}`,
    agentId: 'subagent-background',
    modelId: '',
    startedAt: payload.startedAt
  })
  // 根属性：父链路关联 + 后台运行标识
  recorder.setRootAttributes({
    parentTraceId: payload.parentTrace?.traceId ?? '',
    parentSpanId: payload.parentTrace?.spanId ?? '',
    backgroundRunId: runId
  })
  // 记录执行段 span（从派发到完成，覆盖整个后台任务耗时）
  const spanId = recorder.startSpan({ name: 'subagent.background', kind: 'agent', startedAt: payload.startedAt })
  recorder.endSpan(spanId, {
    status: outcomeStatus === 'completed' ? 'ok' : 'error',
    endedAt: Date.now()
  })
  // 结束并落库 + 推送 OTLP
  recorder.finish(outcomeStatus === 'completed' ? 'completed' : 'error', { endedAt: Date.now() })
  saveAgentTrace(db, { tenantId: scope.tenantId, userId: scope.userId }, recorder.snapshot())
  // 不 await，避免拖慢后台任务收尾
  void publishTraceToOtlpHttp(recorder.snapshot())
}

/** 查询某个后台任务在内存中的活跃状态；不在内存中返回 null。 */
export function getActiveBackgroundState(runId: string): ActiveEntry['status'] | null {
  // 读取活跃条目状态
  const entry = activeRuns.get(runId)
  return entry ? entry.status : null
}

/** 当前活跃（排队 + 运行中）的后台任务数量，供状态条展示。 */
export function countActiveBackgroundRuns(): number {
  // 注册表大小即活跃数
  return activeRuns.size
}

/**
 * 应用退出前收尾：
 * - 中止全部活跃后台任务；
 * - 把当前库中所有 running 记录标记为 interrupted；
 * - 清空注册表，防止退出后悬挂。
 */
export function shutdownBackgroundManager(db: DatabaseSync | null): void {
  // 中止全部活跃任务
  for (const [, entry] of activeRuns) {
    try {
      entry.controller.abort()
    } catch {
      // 中止失败忽略
    }
  }
  // 清空注册表
  activeRuns.clear()
  // 标记当前库 running 记录为 interrupted
  if (db) {
    try {
      markAllRunningSubagentRunsInterrupted(db)
    } catch {
      // 标记失败不影响退出
    }
  }
}
