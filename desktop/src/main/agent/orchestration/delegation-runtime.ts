/**
 * 专家委派运行时（阶段 33）：
 * 负责 agents-as-tools 的隔离执行编排：候选资格校验、深度/单轮次数/并行/超时/取消控制，
 * 结构化 ExpertReport 归一、agent_delegations 落库与 delegation_* 时间线事件发出。
 * 具体专家执行由主进程注入 SpecialistRunner（复用现有子 Agent 隔离运行器），本模块可离线单测。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { ChatAgentEvent } from '@shared/models'
import type { MultiAgentSettings } from '../../../shared/multi-agent-config'
import { createDelegationRecord, finishDelegationRecord } from '../../local-db/repositories'
import type { ExpertReport, SpecialistEntry, SpecialistRunner } from './types'

/** 单次委派请求输入。 */
export interface DelegationTaskInput {
  // 目标专家 ID
  agentId: string
  // 子任务说明
  task: string
  // 可选背景
  context?: string
}

/** 单次委派执行结果。 */
export interface DelegationExecutionResult {
  // 委派记录 ID（未落库时为占位空串）
  delegationId: string
  // 专家 ID
  agentId: string
  // 专家名称
  agentName: string
  // 原始任务
  task: string
  // 终态
  status: 'completed' | 'failed' | 'timeout' | 'cancelled'
  // 结构化报告
  report: ExpertReport
  // 错误原因
  error: string
  // 耗时毫秒
  durationMs: number
  // 超时或取消前专家已产出的部分结论（可选）
  partialResult?: string
  // token 用量
  tokenUsage: { promptTokens: number; completionTokens: number }
}

/** 委派运行时依赖。 */
export interface DelegationRuntimeDeps {
  // 本地数据库
  db: DatabaseSync
  // 账号作用域
  scope: { tenantId: string; userId: string }
  // 会话 ID
  conversationId: string
  // 父运行 ID（助手消息 ID）
  parentRunId?: string
  // 消息 ID
  messageId?: string
  // traceId
  traceId?: string
  // 当前委派深度（0 表示 Lead 顶层，专家内部为 1）
  depth?: number
  // 共享配置
  settings: MultiAgentSettings
  // 当前账号的完整专家条目
  entries: SpecialistEntry[]
  // 隔离执行的专家运行器
  runner: SpecialistRunner
  // 当前回合取消信号
  signal?: AbortSignal
  // 事件发送回调（推送渲染层 + 写入运行记录）
  emit: (event: ChatAgentEvent) => void
  // 阶段 63：委派实际开始后的审计回调（主进程据此写 tool_delegate 路由审计）
  onDelegation?: (info: { delegationId: string; agentId: string; agentName: string; task: string }) => void
}

/** 从专家文本结果解析结构化报告：优先解析 JSON，否则包装为 summary。 */
export function parseExpertReport(rawText: string): ExpertReport {
  // 去掉首尾空白
  const text = rawText.trim()
  // 空文本给出兜底摘要
  if (!text) return { summary: '专家未返回有效结论' }
  // 尝试提取 JSON 对象（模型可能用代码块包裹）
  try {
    // 去掉代码围栏
    const unfenced = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
    // 截取第一个对象
    const start = unfenced.indexOf('{')
    // 最后一个右括号
    const end = unfenced.lastIndexOf('}')
    // 存在完整对象时尝试解析
    if (start >= 0 && end > start) {
      // 解析候选对象
      const parsed = JSON.parse(unfenced.slice(start, end + 1)) as unknown
      // 校验对象且含非空 summary 字符串
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        // 转字段字典
        const data = parsed as Record<string, unknown>
        // summary 必须是非空字符串
        if (typeof data.summary === 'string' && data.summary.trim()) {
          // 归一 evidence/artifacts/confidence/needsUserInput
          const evidence = Array.isArray(data.evidence)
            ? data.evidence.filter((item): item is string => typeof item === 'string').slice(0, 12)
            : undefined
          // 产物引用保留 path/kind 合法字符串
          const artifacts = Array.isArray(data.artifacts)
            ? data.artifacts
                .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
                .map((item) => ({ path: String(item.path ?? ''), kind: String(item.kind ?? '') }))
                .filter((item) => item.path)
                .slice(0, 12)
            : undefined
          // 置信度 0~1
          const confidence = Number.isFinite(Number(data.confidence))
            ? Math.max(0, Math.min(1, Number(data.confidence)))
            : undefined
          // 返回结构化报告
          return {
            summary: data.summary.trim().slice(0, 4000),
            ...(evidence && evidence.length > 0 ? { evidence } : {}),
            ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
            ...(confidence !== undefined ? { confidence } : {}),
            ...(data.needsUserInput === true ? { needsUserInput: true } : {})
          }
        }
      }
    }
  } catch {
    // JSON 解析失败按纯文本结论处理
  }
  // 非 JSON 文本整体作为摘要
  return { summary: text.slice(0, 4000) }
}

/** 把异常/失败统一转成失败结果对象（不写库，由调用方决定是否落库）。 */
function makeRejectedResult(params: {
  // 任务输入
  task: DelegationTaskInput
  // 专家名称
  agentName: string
  // 错误原因
  error: string
  // 终态
  status: 'failed' | 'timeout' | 'cancelled'
}): DelegationExecutionResult {
  // 返回统一结构
  return {
    delegationId: '',
    agentId: params.task.agentId,
    agentName: params.agentName,
    task: params.task.task,
    status: params.status,
    report: { summary: params.error },
    error: params.error,
    durationMs: 0,
    tokenUsage: { promptTokens: 0, completionTokens: 0 }
  }
}

/** 专家委派运行时：一个回合创建一个实例，共享“剩余委派次数”预算。 */
export class DelegationRuntime {
  // 已发起的有效委派次数（单轮共享预算）
  private usedCount = 0
  // 依赖集合
  private readonly deps: DelegationRuntimeDeps

  /** 构造函数保存依赖。 */
  constructor(deps: DelegationRuntimeDeps) {
    // 保存依赖引用
    this.deps = deps
  }

  /** 当前回合剩余可委派次数。 */
  remaining(): number {
    // 配置上限减去已用次数，最小为 0
    return Math.max(0, this.deps.settings.maxDelegationsPerTurn - this.usedCount)
  }

  /** 校验专家是否可作为委派目标（存在、就绪、未禁用自动调用）。 */
  private resolveEntry(agentId: string): SpecialistEntry | null {
    // 按 ID 精确查找
    const entry = this.deps.entries.find((item) => item.card.id === agentId) ?? null
    // 不存在或未就绪不可调用
    if (!entry || !entry.card.ready) return null
    // manual 策略不允许自动委派
    if (entry.card.handoffPolicy === 'manual') return null
    // 返回专家条目
    return entry
  }

  /** 执行单个委派：资格校验 → 深度/预算控制 → 落库 → 超时执行 → 报告归一 → 收尾事件。 */
  async runOne(taskInput: DelegationTaskInput, index = 0): Promise<DelegationExecutionResult> {
    // 规范化任务文本
    const task = taskInput.task.trim().slice(0, 4000)
    // 查找专家条目
    const entry = this.resolveEntry(taskInput.agentId)
    // 专家不存在/未就绪时直接拒绝（不占用轮次预算）
    if (!entry) {
      // 返回失败结果
      return makeRejectedResult({
        task: taskInput,
        agentName: taskInput.agentId,
        error: `专家「${taskInput.agentId}」不存在、未就绪或不允许自动委派`,
        status: 'failed'
      })
    }
    // 当前深度（顶层为 0）
    const currentDepth = this.deps.depth ?? 0
    // 超过最大委派深度直接拒绝，防止递归爆炸
    if (currentDepth >= this.deps.settings.maxDelegationDepth) {
      // 返回失败结果
      return makeRejectedResult({
        task: taskInput,
        agentName: entry.card.name,
        error: `已达到最大委派深度（${this.deps.settings.maxDelegationDepth}），专家内部不可继续委派`,
        status: 'failed'
      })
    }
    // 单轮预算用尽直接拒绝
    if (this.usedCount >= this.deps.settings.maxDelegationsPerTurn) {
      // 返回失败结果
      return makeRejectedResult({
        task: taskInput,
        agentName: entry.card.name,
        error: `本轮委派次数已达上限（${this.deps.settings.maxDelegationsPerTurn}）`,
        status: 'failed'
      })
    }
    // 任务文本为空直接拒绝
    if (!task) {
      // 返回失败结果
      return makeRejectedResult({ task: taskInput, agentName: entry.card.name, error: '缺少委派任务说明', status: 'failed' })
    }
    // 占用一次单轮预算
    this.usedCount += 1
    // 本次委派深度 = 父深度 + 1
    const depth = currentDepth + 1
    // 写入 running 记录并拿到委派 ID
    const delegationId = createDelegationRecord(this.deps.db, this.deps.scope, {
      conversationId: this.deps.conversationId,
      parentRunId: this.deps.parentRunId,
      messageId: this.deps.messageId,
      agentId: entry.card.id,
      agentName: entry.card.name,
      task,
      context: { context: taskInput.context ?? '', depth },
      depth,
      traceId: this.deps.traceId
    })
    // 阶段 63：通知调用方记录一次真实的模型自主委派审计，失败不影响委派执行
    try {
      // 回调携带委派 ID、专家与任务摘要
      this.deps.onDelegation?.({
        delegationId,
        agentId: entry.card.id,
        agentName: entry.card.name,
        task: task.slice(0, 300)
      })
    } catch {
      // 审计回调异常不影响委派执行
    }
    // 记录开始时间
    const startedAt = Date.now()
    // 发出 delegation_start 事件，时间线立即出现“专家协作”卡片
    this.deps.emit({
      type: 'delegation_start',
      delegationId,
      agentId: entry.card.id,
      agentName: entry.card.name,
      task,
      index
    })
    // 本次委派独立取消控制器
    const controller = new AbortController()
    // 超时类型：idle=长时间无进展（看门狗），max=达到单次最长总时长
    let timeoutKind: '' | 'idle' | 'max' = ''
    // 无进展超时毫秒（生产配置由 normalizeMultiAgentSettings 保证不低于 30 秒；这里保留 50ms 下限便于自动化测试注入短阈值）
    const idleTimeoutMs = Math.max(50, Math.round(this.deps.settings.delegationIdleTimeoutMs || 5 * 60_000))
    // 单次最长总时长毫秒（支持数小时长任务；下限 100ms 便于测试）
    const maxDurationMs = Math.max(100, Math.round(this.deps.settings.delegationMaxDurationMs || 8 * 60 * 60_000))
    // 无进展看门狗定时器（每次收到活动心跳后重新计时）
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    // 重新布置无进展看门狗
    const armIdleTimer = (): void => {
      // 已取消/超时后不再重新计时
      if (controller.signal.aborted) return
      // 清理旧定时器
      if (idleTimer) clearTimeout(idleTimer)
      // 重新计时：连续无任何进展达到阈值才判定卡死
      idleTimer = setTimeout(() => {
        // 记录超时类型为无进展
        timeoutKind = 'idle'
        // 中止专家执行（保存已有成果由收尾逻辑处理）
        controller.abort()
      }, idleTimeoutMs)
    }
    // 启动首次无进展看门狗
    armIdleTimer()
    // 单次委派最长总时长定时器（即使一直有进展也不允许无限运行）
    const maxTimer = setTimeout(() => {
      // 记录超时类型为最长总时长
      timeoutKind = 'max'
      // 中止专家执行
      controller.abort()
    }, maxDurationMs)
    // 父回合取消同步到专家执行
    const onParentAbort = (): void => controller.abort()
    // 绑定父取消信号
    this.deps.signal?.addEventListener('abort', onParentAbort, { once: true })
    // 默认结果
    let status: DelegationExecutionResult['status'] = 'failed'
    // 原始文本
    let rawResult = ''
    // 错误原因
    let error = ''
    // token 用量
    let tokenUsage = { promptTokens: 0, completionTokens: 0 }
    try {
      // 父回合已取消则不再执行专家
      if (this.deps.signal?.aborted) {
        // 标记取消
        status = 'cancelled'
        // 错误原因
        error = '主对话已取消，专家委派未执行'
      } else {
        // 调用注入的隔离专家运行器，并传入活动心跳回调用于重置无进展看门狗
        const outcome = await this.deps.runner({
          agentId: entry.card.id,
          task,
          context: taskInput.context,
          signal: controller.signal,
          onProgress: () => armIdleTimer()
        })
        // 读取 token 用量
        tokenUsage = {
          promptTokens: Math.max(0, Math.round(outcome.tokenUsage?.promptTokens ?? 0)),
          completionTokens: Math.max(0, Math.round(outcome.tokenUsage?.completionTokens ?? 0))
        }
        // 保留专家中止前已经产出的部分结论
        if (outcome.partialResult?.trim()) rawResult = outcome.partialResult
        // 成功且有结论
        if (outcome.ok && outcome.result?.trim()) {
          // 标记完成
          status = 'completed'
          // 保存专家原始文本
          rawResult = outcome.result
        } else {
          // 判断超时/取消/普通失败
          status = timeoutKind ? 'timeout' : controller.signal.aborted ? 'cancelled' : 'failed'
          // 按具体超时类型生成可读原因
          error = timeoutKind
            ? timeoutKind === 'idle'
              ? `专家执行超时：连续 ${Math.round(idleTimeoutMs / 1000)} 秒无任何新输出或工具调用，判定为长时间无进展`
              : `专家执行超时：达到单次委派最长时长（${Math.round((maxDurationMs / 3_600_000) * 10) / 10} 小时）`
            : outcome.error || (controller.signal.aborted ? '专家执行已取消' : '专家没有返回有效结论')
        }
      }
    } catch (err) {
      // 异常路径按超时/取消/失败归类
      status = timeoutKind ? 'timeout' : controller.signal.aborted ? 'cancelled' : 'failed'
      // 按具体超时类型生成可读原因
      error = timeoutKind
        ? timeoutKind === 'idle'
          ? `专家执行超时：连续 ${Math.round(idleTimeoutMs / 1000)} 秒无任何新输出或工具调用，判定为长时间无进展`
          : `专家执行超时：达到单次委派最长时长（${Math.round((maxDurationMs / 3_600_000) * 10) / 10} 小时）`
        : err instanceof Error
          ? err.message
          : '专家执行异常'
    } finally {
      // 清理无进展看门狗定时器
      if (idleTimer) clearTimeout(idleTimer)
      // 清理最长总时长定时器
      clearTimeout(maxTimer)
      // 解绑父取消监听
      this.deps.signal?.removeEventListener('abort', onParentAbort)
    }
    // 耗时
    const durationMs = Math.max(0, Date.now() - startedAt)
    // 归一结构化报告：成功解析结构化报告；失败/超时若已有中间成果则一并保留，避免白跑
    const partialText = rawResult.trim()
    // 生成报告对象
    const report: ExpertReport =
      status === 'completed'
        ? parseExpertReport(rawResult)
        : partialText
          ? { summary: `${error || '专家执行失败'}\n\n【中止前已产出内容】\n${partialText.slice(0, 3000)}` }
          : { summary: error || '专家执行失败' }
    // 写入终态与报告/token 用量
    try {
      finishDelegationRecord(this.deps.db, this.deps.scope, delegationId, {
        status,
        report,
        error,
        tokenUsage
      })
    } catch {
      // 委派记录落库失败不影响主流程
    }
    // 发出 delegation_done 事件，更新时间线卡片状态
    this.deps.emit({
      type: 'delegation_done',
      delegationId,
      agentId: entry.card.id,
      agentName: entry.card.name,
      status,
      summary: report.summary.slice(0, 600),
      ...(error ? { error } : {}),
      durationMs,
      promptTokens: tokenUsage.promptTokens,
      completionTokens: tokenUsage.completionTokens
    })
    // 返回完整结果
    return {
      delegationId,
      agentId: entry.card.id,
      agentName: entry.card.name,
      task,
      status,
      report,
      error,
      durationMs,
      ...(partialText ? { partialResult: partialText } : {}),
      tokenUsage
    }
  }

  /** 并行/顺序执行一组委派：超出单轮预算的任务直接返回失败，并发受 maxParallelDelegations 限制。 */
  async runMany(tasks: DelegationTaskInput[]): Promise<DelegationExecutionResult[]> {
    // 输出数组保持输入顺序
    const outputs = new Array<DelegationExecutionResult>(tasks.length)
    // 预校验：超过剩余预算的任务直接记失败，不占用并发
    const runnable: number[] = []
    // 逐个检查预算与任务数组长度
    for (let index = 0; index < tasks.length; index += 1) {
      // 超过单轮总预算的请求直接返回失败
      if (this.usedCount >= this.deps.settings.maxDelegationsPerTurn) {
        // 解析专家名称用于提示
        const entry = this.resolveEntry(tasks[index].agentId)
        // 写入失败结果
        outputs[index] = makeRejectedResult({
          task: tasks[index],
          agentName: entry?.card.name ?? tasks[index].agentId,
          error: `本轮委派次数已达上限（${this.deps.settings.maxDelegationsPerTurn}）`,
          status: 'failed'
        })
      } else {
        // 加入可执行列表
        runnable.push(index)
      }
    }
    // 并发工人数受配置限制
    const concurrency = Math.max(1, Math.min(this.deps.settings.maxParallelDelegations, runnable.length || 1))
    // 下一个待领取位置
    let cursor = 0
    // 启动并发工人
    const workers = Array.from({ length: concurrency }, async () => {
      // 循环领取任务直到取完
      while (true) {
        // 父回合取消后不再领取新任务
        if (this.deps.signal?.aborted) return
        // 原子领取下标
        const current = cursor
        cursor += 1
        // 取完退出
        if (current >= runnable.length) return
        // 输入下标
        const taskIndex = runnable[current]
        // 执行单个委派（内部检查预算并占用）
        outputs[taskIndex] = await this.runOne(tasks[taskIndex], taskIndex)
      }
    })
    // 等待所有工人结束
    await Promise.all(workers)
    // 若父回合取消导致部分任务未执行，补充取消结果占位
    for (let index = 0; index < outputs.length; index += 1) {
      // 未写入结果的位置补取消结果
      if (!outputs[index]) {
        // 查找专家名
        const entry = this.resolveEntry(tasks[index].agentId)
        // 补结果
        outputs[index] = makeRejectedResult({
          task: tasks[index],
          agentName: entry?.card.name ?? tasks[index].agentId,
          error: '主对话已取消，专家委派未执行',
          status: 'cancelled'
        })
      }
    }
    // 返回保序结果
    return outputs
  }
}