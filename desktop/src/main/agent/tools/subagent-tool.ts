/**
 * 子 Agent 工具（阶段 7 通用 Agent 增强）：
 * 主 Agent 把相对独立的只读调研子任务交给子 Agent 执行，子 Agent 使用独立上下文与只读工具集，
 * 只返回精简结果；主 Agent 负责汇总、决定后续动作与最终回复。
 */
import type { ToolDefinition, ToolExecutionContext } from '../tool-registry'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'

/** 子 Agent 执行结果。 */
export interface SubagentResult {
  /** 是否成功完成 */
  ok: boolean
  /** 子 Agent 最终中文结论（成功时返回） */
  result?: string
  /** 失败原因（失败时返回） */
  error?: string
  /** 阶段 20B：本次运行对应的子 Agent 会话 ID，后续可用 session_id 携带历史继续 */
  sessionId?: string
  /** 阶段 33：专家委派时回传 token 用量，供委派审计与时间线展示 */
  tokenUsage?: { promptTokens?: number; completionTokens?: number }
}

/** 子 Agent 运行函数：由主进程注入模型配置、只读/隔离写工具与权限门控；阶段 16A 支持取消信号，阶段 16D 支持自定义定义，阶段 20B 支持会话继续。 */
export type SubagentRunner = (input: {
  task: string
  context?: string
  signal?: AbortSignal
  /** 自定义子 Agent 定义名称或 ID；留空使用默认只读调研子 Agent，并行工具固定忽略该字段 */
  agent?: string
  /** 是否由并行工具发起：并行子任务不弹出交互式确认，避免多个请求互相覆盖 */
  parallel?: boolean
  /** 阶段 20B：子 Agent 会话 ID，携带历史继续（对齐 Claude Agent SDK resume） */
  sessionId?: string
}) => Promise<SubagentResult>

/** 子 Agent 工具名。 */
export const SUBAGENT_TOOL_NAME = 'subagent_run'

/** 并行子 Agent 工具名。 */
export const SUBAGENT_PARALLEL_TOOL_NAME = 'subagent_run_parallel'

/** 并行子任务最大数量，防止一次派生过多模型请求。 */
export const MAX_PARALLEL_SUBAGENT_TASKS = 6

/** 并行子任务默认并发上限。 */
const DEFAULT_PARALLEL_CONCURRENCY = 3

/** 创建子 Agent 工具（阶段 16D 支持通过 agent 参数复用自定义子 Agent 定义）。 */
export function createSubagentTool(
  runner: SubagentRunner,
  options?: { timeoutMs?: number }
): ToolDefinition {
  // 返回工具定义
  return {
    name: SUBAGENT_TOOL_NAME,
    description:
      '派生一个子 Agent 处理相对独立的调研、阅读、信息整理或工作区写入子任务，返回精简结论。默认子 Agent 只读（可读取文件、加载 Skill、查询只读 MCP、联网搜索与搜索记忆）；若系统提示词列出了自定义子 Agent 定义，可在 agent 字段填入定义名称，复用其提示词、模型、工具与权限；可写子 Agent 只能在独立隔离工作区中修改文件，改动需用户审批后才会合并到主工作区。会话未完成前可用 session_id 携带同一子 Agent 的历史继续追问（先前的结论里会返回 session_id）。只在任务可以拆成独立子问题时使用；简单单步问题不要调用，主 Agent 负责汇总与最终回复。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '交给子 Agent 的明确子任务，用中文说明目标与期望输出' },
        context: { type: 'string', description: '可选补充背景，例如已确认的文件路径、关键词或约束' },
        agent: {
          type: 'string',
          description: '可选自定义子 Agent 定义名称（见系统提示词中的自定义子 Agent 列表）；留空使用默认只读子 Agent'
        },
        session_id: {
          type: 'string',
          description: '可选子 Agent 会话 ID（来自此前 subagent_run 返回的 session_id），携带同一子 Agent 的历史继续'
        }
      },
      required: ['task'],
      additionalProperties: false
    },
    // 可写子 Agent 可能修改隔离工作区并请求合并，不能声明为只读
    annotations: { readOnlyHint: false, destructiveHint: true },
    // 单个子 Agent 外层执行超时取集中配置；写子 Agent 由主进程注入更长超时
    timeoutMs: options?.timeoutMs ?? AGENT_RUNTIME_LIMITS.subagentTimeoutMs,
    execute: async (args: unknown, context?: ToolExecutionContext) => {
      // 取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 读取子任务正文
      const task = String(data.task ?? '').trim()
      // 读取可选自定义子 Agent 名称
      const agentName = String(data.agent ?? '').trim()
      // 读取可选会话 ID
      const sessionId = String(data.session_id ?? '').trim()
      // 子任务为空直接报错
      if (!task) return { ok: false, error: '缺少 task 参数' }
      // 读取可选背景
      const background = String(data.context ?? '').trim()
      try {
        // 交给主进程注入的运行器执行；只有存在取消信号、自定义子 Agent 名称或会话 ID 时才传入对应字段，保持测试与旧调用结构兼容
        const result = await runner({
          task: task.slice(0, 4000),
          context: background.slice(0, 4000),
          ...(agentName ? { agent: agentName.slice(0, 80) } : {}),
          ...(sessionId ? { sessionId: sessionId.slice(0, 80) } : {}),
          ...(context?.signal ? { signal: context.signal } : {})
        })
        // 阶段 36 修复：成功与失败都把子 Agent 内部消耗的 token 上报给主循环用量统计
        if (result.tokenUsage) context?.onUsage?.(result.tokenUsage)
        // 成功返回结论（附带会话 ID 供后续继续）
        if (result.ok) {
          return {
            ok: true,
            result: result.result ?? '',
            ...(result.sessionId ? { session_id: result.sessionId } : {}),
            note: agentName
              ? '以上为自定义子 Agent 返回的结论，请主 Agent 核实后汇总'
              : '以上为只读子 Agent 返回的结论，请主 Agent 核实后汇总'
          }
        }
        // 失败返回原因
        return { ok: false, error: result.error || '子 Agent 执行失败' }
      } catch (error) {
        // 运行异常转可读错误
        return { ok: false, error: error instanceof Error ? error.message : '子 Agent 执行异常' }
      }
    }
  }
}

/** 并行子任务入参。 */
interface ParallelTaskInput {
  // 子任务说明
  task: string
  // 可选背景
  context: string
}

/** 并行子任务执行结果。 */
interface ParallelTaskOutput {
  // 原任务说明（截断后）
  task: string
  // 是否成功
  ok: boolean
  // 成功结论
  result?: string
  // 失败原因
  error?: string
  // 阶段 36 修复：子任务内部 token 用量（内部汇总用，不进入工具输出）
  tokenUsage?: { promptTokens?: number; completionTokens?: number }
}

/** 按并发上限执行任务并保持输入顺序返回结果。 */
async function runWithConcurrency<TInput, TOutput>(
  inputs: TInput[],
  limit: number,
  worker: (input: TInput, index: number) => Promise<TOutput>,
  signal?: AbortSignal
): Promise<TOutput[]> {
  // 预分配结果数组，保证输出顺序与输入一致
  const outputs = new Array<TOutput>(inputs.length)
  // 下一个待处理下标
  let nextIndex = 0
  // 启动若干并发工人
  const workers = Array.from({ length: Math.max(1, Math.min(limit, inputs.length)) }, async () => {
    // 循环领取任务直到取完
    while (true) {
      // 阶段 16A：外层取消后不再领取新子任务
      if (signal?.aborted) return
      // 原子领取当前下标
      const current = nextIndex
      nextIndex += 1
      // 超出范围结束该工人
      if (current >= inputs.length) return
      // 执行当前任务并写入对应位置
      outputs[current] = await worker(inputs[current], current)
    }
  })
  // 等待全部工人完成
  await Promise.all(workers)
  // 返回保序结果
  return outputs
}

/**
 * 创建并行只读子 Agent 工具（阶段 14B）：
 * 把一个复杂调研任务拆成多个相互独立的子任务并发执行，显著缩短多来源资料收集耗时。
 */
export function createSubagentParallelTool(runner: SubagentRunner): ToolDefinition {
  // 返回工具定义
  return {
    name: SUBAGENT_PARALLEL_TOOL_NAME,
    description:
      `并行派生 2~${MAX_PARALLEL_SUBAGENT_TASKS} 个只读子 Agent，同时处理彼此独立的调研/阅读/资料整理子任务并返回各自结论。适合需要并行查多个楼盘、多个文件或多个信息源的场景；子任务之间不要有先后依赖。子 Agent 只读，不能写文件或执行命令。`,
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: `并行子任务列表，长度 2~${MAX_PARALLEL_SUBAGENT_TASKS}`,
          items: {
            type: 'object',
            properties: {
              task: { type: 'string', description: '子任务目标与期望输出' },
              context: { type: 'string', description: '可选补充背景' }
            },
            required: ['task'],
            additionalProperties: false
          }
        }
      },
      required: ['tasks'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    // 阶段 16A：并行子 Agent 整体超时取集中配置
    timeoutMs: AGENT_RUNTIME_LIMITS.subagentTimeoutMs,
    execute: async (args: unknown, context?: ToolExecutionContext) => {
      // 取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 读取任务数组
      const rawTasks = Array.isArray(data.tasks) ? data.tasks : []
      // 过滤并规范化子任务
      const tasks: ParallelTaskInput[] = []
      // 遍历原始任务
      for (const item of rawTasks) {
        // 支持字符串或 { task, context } 两种入参写法
        const record = item && typeof item === 'object' ? (item as Record<string, unknown>) : {}
        // 提取任务正文
        const task = String(typeof item === 'string' ? item : record.task ?? '').trim()
        // 空任务跳过
        if (!task) continue
        // 只保留前 6 个任务
        if (tasks.length >= MAX_PARALLEL_SUBAGENT_TASKS) break
        // 追加规范任务
        tasks.push({
          task: task.slice(0, 4000),
          context: String(record.context ?? '').trim().slice(0, 4000)
        })
      }
      // 至少需要两个子任务才值得并行
      if (tasks.length < 2) return { ok: false, error: 'tasks 至少需要包含 2 个有效子任务' }
      // 并发执行并保持输入顺序
      const results = await runWithConcurrency<ParallelTaskInput, ParallelTaskOutput>(
        tasks,
        DEFAULT_PARALLEL_CONCURRENCY,
        async (item) => {
          // 单个子任务异常不影响其他子任务
          try {
            // 阶段 16A：外层取消后直接跳过该子任务，避免继续消耗模型额度
            if (context?.signal?.aborted) return { task: item.task, ok: false, error: '子 Agent 执行已取消' }
            // 调用主进程注入的运行器；只有存在取消信号时才传入，保持测试与旧调用结构兼容
            const result = await runner({
              task: item.task,
              context: item.context,
              // 标记并行任务：子 Agent 需要交互确认时统一拒绝，避免多个确认框互相覆盖
              parallel: true,
              ...(context?.signal ? { signal: context.signal } : {})
            })
            // 成功结果（附带内部 token 用量供汇总上报）
            if (result.ok) {
              return {
                task: item.task,
                ok: true,
                result: result.result ?? '',
                ...(result.tokenUsage ? { tokenUsage: result.tokenUsage } : {})
              }
            }
            // 失败结果（同样保留已消耗的 token 用量）
            return {
              task: item.task,
              ok: false,
              error: result.error || '子 Agent 执行失败',
              ...(result.tokenUsage ? { tokenUsage: result.tokenUsage } : {})
            }
          } catch (error) {
            // 运行异常转可读错误
            return { task: item.task, ok: false, error: error instanceof Error ? error.message : '子 Agent 执行异常' }
          }
        },
        // 阶段 16A：透传取消信号，停止继续派发子任务
        context?.signal
      )
      // 阶段 36 修复：汇总所有并行子任务内部 token 用量并上报主循环，避免并行子 Agent 漏计量
      let parallelPromptTokens = 0
      // 并行输出 token 合计
      let parallelCompletionTokens = 0
      // 逐项累计
      for (const item of results) {
        // 读取输入 token
        parallelPromptTokens += Math.max(0, Math.round(Number(item.tokenUsage?.promptTokens) || 0))
        // 读取输出 token
        parallelCompletionTokens += Math.max(0, Math.round(Number(item.tokenUsage?.completionTokens) || 0))
      }
      // 有实际用量时上报
      if (parallelPromptTokens + parallelCompletionTokens > 0) {
        context?.onUsage?.({ promptTokens: parallelPromptTokens, completionTokens: parallelCompletionTokens })
      }
      // 阶段 16A：取消时立刻返回取消结果，避免把未完成子任务当成成功汇总
      if (context?.signal?.aborted) return { ok: false, error: '并行子 Agent 已取消', results }
      // 统计成功数量
      const successCount = results.filter((item) => item.ok).length
      // 返回每个子任务的保序结果，供主 Agent 汇总
      return {
        ok: successCount > 0,
        total: results.length,
        successCount,
        results,
        note: '以上为并行只读子 Agent 返回的结果，按 tasks 顺序对应；请主 Agent 核实冲突信息后统一汇总'
      }
    }
  }
}

/** 后台子 Agent 工具名。 */
export const SUBAGENT_BACKGROUND_TOOL_NAME = 'subagent_background'

/** 后台子 Agent 状态查询工具名。 */
export const SUBAGENT_BACKGROUND_STATUS_TOOL_NAME = 'subagent_background_status'

/** 后台子 Agent 派发函数：由主进程注入（内部包含模型配置、注册表与权限门控），立即返回任务 ID。 */
export type BackgroundSubagentDispatcher = (input: {
  // 子任务正文
  task: string
  // 可选补充背景
  context?: string
  // 可选自定义子 Agent 定义名（仅只读定义，写定义后台化被拒绝）
  agent?: string
}) => Promise<{ ok: boolean; runId?: string; error?: string }>

/** 后台子 Agent 状态查询函数：返回指定或本会话全部后台任务状态。 */
export type BackgroundSubagentStatusQuerier = (input: {
  // 可选任务 ID 列表；缺省返回本会话全部后台任务
  runIds?: string[]
}) => Promise<
  Array<{
    // 任务 ID（同时是子 Agent 会话 ID，可传给 subagent_run 的 session_id 继续）
    runId: string
    // 子 Agent 定义名
    agent: string
    // 任务摘要
    task: string
    // 状态：running / completed / failed / interrupted
    status: string
    // 结论或错误（完成后）
    result: string
  }>
>

/**
 * 创建后台子 Agent 派发工具（阶段 20B）：
 * 对齐 Claude Code background subagents——派发后立即返回，不阻塞主循环；
 * 完成后结论会在后续轮次自动注入主对话，也可用 subagent_background_status 主动查询。
 */
export function createSubagentBackgroundTool(dispatch: BackgroundSubagentDispatcher): ToolDefinition {
  // 返回工具定义
  return {
    name: SUBAGENT_BACKGROUND_TOOL_NAME,
    description:
      `并行派发 1~${MAX_PARALLEL_SUBAGENT_TASKS} 个后台子 Agent 任务，立即返回每个任务的 run_id，主 Agent 不必等待，可继续执行其他工作或先回复用户。适合耗时长、不阻塞当前对话的独立调研/阅读/资料整理任务（后台子 Agent 只读，不能写文件或执行命令）。任务完成后结论会在后续轮次自动注入对话，也可用 subagent_background_status 查询进度；需要立即拿到结论时改用 subagent_run。`,
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: `后台子任务列表，长度 1~${MAX_PARALLEL_SUBAGENT_TASKS}`,
          items: {
            type: 'object',
            properties: {
              task: { type: 'string', description: '子任务目标与期望输出' },
              context: { type: 'string', description: '可选补充背景' },
              agent: {
                type: 'string',
                description: '可选只读自定义子 Agent 定义名称；可写子 Agent 不支持后台运行'
              }
            },
            required: ['task'],
            additionalProperties: false
          }
        }
      },
      required: ['tasks'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    // 派发本身只是登记，给短超时即可
    timeoutMs: 30_000,
    execute: async (args: unknown, context?: ToolExecutionContext) => {
      // 取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 读取任务数组
      const rawTasks = Array.isArray(data.tasks) ? data.tasks : []
      // 规范化子任务
      const tasks: ParallelTaskInput[] = []
      // 遍历原始任务
      for (const item of rawTasks) {
        // 支持字符串或 { task, context } 两种入参写法
        const record = item && typeof item === 'object' ? (item as Record<string, unknown>) : {}
        // 提取任务正文
        const task = String(typeof item === 'string' ? item : record.task ?? '').trim()
        // 空任务跳过
        if (!task) continue
        // 只保留前 6 个任务
        if (tasks.length >= MAX_PARALLEL_SUBAGENT_TASKS) break
        // 追加规范任务
        tasks.push({
          task: task.slice(0, 4000),
          context: String(record.context ?? '').trim().slice(0, 4000)
        })
      }
      // 至少需要 1 个子任务
      if (tasks.length < 1) return { ok: false, error: 'tasks 至少需要包含 1 个有效子任务' }
      // 派发结果
      const runs: Array<{ run_id: string; task: string; status: string; error?: string }> = []
      // 逐个派发（派发本身很快，串行登记即可）
      for (const item of tasks) {
        // 外层取消后停止继续派发
        if (context?.signal?.aborted) return { ok: false, error: '后台子 Agent 派发已取消', runs }
        try {
          // 调用主进程注入的派发函数
          const outcome = await dispatch({ task: item.task, context: item.context })
          // 登记成功
          if (outcome.ok && outcome.runId) {
            runs.push({ run_id: outcome.runId, task: item.task, status: 'running' })
          } else {
            // 登记失败原因
            runs.push({ run_id: '', task: item.task, status: 'rejected', error: outcome.error || '派发失败' })
          }
        } catch (error) {
          // 派发异常
          runs.push({
            run_id: '',
            task: item.task,
            status: 'rejected',
            error: error instanceof Error ? error.message : '派发异常'
          })
        }
      }
      // 统计成功派发数
      const dispatched = runs.filter((item) => item.run_id).length
      // 全部失败返回失败
      if (dispatched === 0) {
        return { ok: false, error: runs.map((item) => item.error).filter(Boolean).join('；') || '后台子 Agent 派发失败', runs }
      }
      // 返回派发结果
      return {
        ok: true,
        dispatched,
        total: runs.length,
        runs,
        note: `已派发 ${dispatched} 个后台子 Agent，可先回复用户或继续其他工作；稍后调用 subagent_background_status 查询结论，任务完成后的结论也会自动注入后续对话`
      }
    }
  }
}

/**
 * 创建后台子 Agent 状态查询工具（阶段 20B）：
 * 查询指定 run_id 或本会话全部后台任务的状态与结论。
 */
export function createSubagentBackgroundStatusTool(query: BackgroundSubagentStatusQuerier): ToolDefinition {
  // 返回工具定义
  return {
    name: SUBAGENT_BACKGROUND_STATUS_TOOL_NAME,
    description:
      '查询此前 subagent_background 派发的后台子 Agent 任务状态与结论。传 run_ids 查询指定任务，不传则返回本会话全部后台任务（含已完成结论）。后台任务仍在运行时返回 running，可稍后再查；结论只读，供主 Agent 汇总或回答用户。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        run_ids: {
          type: 'array',
          description: '可选任务 ID 列表（来自 subagent_background 返回的 run_id）',
          items: { type: 'string' }
        }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    timeoutMs: 30_000,
    execute: async (args: unknown) => {
      // 取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 解析任务 ID 列表
      const runIds = Array.isArray(data.run_ids)
        ? data.run_ids.map((item) => String(item).trim()).filter(Boolean).slice(0, 20)
        : []
      try {
        // 调用主进程注入的查询函数
        const rows = await query({ runIds })
        // 映射输出字段
        const items = rows.map((row) => ({
          run_id: row.runId,
          task: row.task,
          agent: row.agent || '',
          status: row.status,
          result: row.result
        }))
        // 统计各状态
        const running = items.filter((item) => item.status === 'running').length
        // 返回状态列表
        return {
          ok: true,
          total: items.length,
          running,
          items,
          note: running > 0 ? `仍有 ${running} 个任务运行中，稍后可再次查询` : '全部后台任务已有终态'
        }
      } catch (error) {
        // 查询异常转可读错误
        return { ok: false, error: error instanceof Error ? error.message : '查询后台子 Agent 状态异常' }
      }
    }
  }
}