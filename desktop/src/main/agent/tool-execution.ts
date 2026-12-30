/**
 * 统一工具执行契约（阶段 16A）：
 * - 每次工具调用都由主循环生成独立的 AbortSignal，同时合并用户取消与工具级超时；
 * - 参考 OpenAI Agents SDK 的 tool timeout 语义与 MCP 取消通知机制：即使工具自身不响应取消，框架层也必须及时返回结构化错误；
 * - 长耗时工具（bash / Python / 容器 / Skill / MCP / 浏览器 / 联网搜索 / 子 Agent）监听该信号并释放底层资源；
 * - 工具正常返回或自行抛出的业务错误沿用原结果；只有框架层取消、超时和未捕获异常转成统一结构化错误。
 */
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
import type { ToolDefinition, ToolTokenUsage } from './tool-registry'

/** 框架级工具错误码（工具业务错误仍由各工具自行返回）。 */
export const TOOL_ERROR_CODES = {
  /** 用户主动停止或外层任务被取消。 */
  CANCELLED: 'TOOL_CANCELLED',
  /** 工具超过本次调用允许的最长执行时间。 */
  TIMEOUT: 'TOOL_TIMEOUT',
  /** 工具执行抛出未捕获异常。 */
  EXECUTION_FAILED: 'TOOL_ERROR'
} as const

/** 框架级工具错误码联合类型。 */
export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[keyof typeof TOOL_ERROR_CODES]

/** 主循环传给统一执行契约的最小调用上下文。 */
export interface ToolInvocationContext {
  /** 模型生成的工具调用 ID。 */
  callId: string
  /** 外层运行取消信号；用户点击停止时会触发。 */
  signal?: AbortSignal
  /** 阶段 36 修复：工具内部模型调用完成后通过该回调上报 token 用量。 */
  onUsage?: (usage: ToolTokenUsage) => void
}

/** 统一工具执行结果：框架层关心是否成功、是否取消、是否超时以及原始结果。 */
export interface ToolExecutionOutcome {
  /** 回填给模型和审计的最终结果值。 */
  result: unknown
  /** 结果是否成功（约定 ok !== false）。 */
  ok: boolean
  /** 是否因用户取消而中止。 */
  cancelled: boolean
  /** 是否因工具级超时而中止。 */
  timedOut: boolean
  /** 从结果中提取出的错误码（如果有）。 */
  errorCode?: string
  /** 本次调用实际使用的超时配置，便于日志与排查。 */
  timeoutMs: number
}

/** 生成标准 AbortError，供取消路径使用。 */
function createAbortError(): Error {
  // 新建错误对象
  const error = new Error('工具执行已取消')
  // 统一 name，便于外部按 AbortError 识别
  error.name = 'AbortError'
  // 返回错误
  return error
}

/** 构造框架级结构化失败结果。 */
function frameworkFailure(code: ToolErrorCode, message: string, timeoutMs?: number): Record<string, unknown> {
  // 返回 {ok:false,error:{code,message}}，错误码供循环和界面稳定判断
  return {
    ok: false,
    error: {
      code,
      message,
      ...(timeoutMs === undefined ? {} : { timeoutMs })
    }
  }
}

/** 解析本次工具调用的有效超时时间：工具可声明覆盖，否则使用集中配置默认值。 */
export function resolveToolTimeoutMs(tool: ToolDefinition): number {
  // 工具显式配置的正数超时优先
  if (typeof tool.timeoutMs === 'number' && Number.isFinite(tool.timeoutMs) && tool.timeoutMs > 0) {
    return Math.floor(tool.timeoutMs)
  }
  // 未声明时使用集中配置的默认值
  return AGENT_RUNTIME_LIMITS.toolDefaultTimeoutMs
}

/** 从工具结果中提取标准错误码；仅识别 `error` 为对象且带 code 的情况。 */
export function extractToolResultErrorCode(result: unknown): string | undefined {
  // 非对象结果不包含错误码
  if (!result || typeof result !== 'object') return undefined
  // 取 error 字段
  const error = (result as { error?: unknown }).error
  // error 必须是对象且 code 为字符串
  if (!error || typeof error !== 'object') return undefined
  // 读取 code
  const code = (error as { code?: unknown }).code
  // 仅返回非空字符串
  return typeof code === 'string' && code.length > 0 ? code : undefined
}

/** 提取工具结果里的可读错误文本，用于框架日志与兜底展示。 */
function readResultErrorText(result: unknown): string | undefined {
  // 非对象结果没有错误文本
  if (!result || typeof result !== 'object') return undefined
  // 取 error 字段
  const error = (result as { error?: unknown }).error
  // 字符串错误直接返回
  if (typeof error === 'string') return error
  // 结构化错误读取 message
  if (error && typeof error === 'object') {
    // 取 message
    const message = (error as { message?: unknown }).message
    // 非空字符串才返回
    if (typeof message === 'string' && message.length > 0) return message
  }
  // 没有可读错误文本
  return undefined
}

/** 构造取消结果。 */
function cancelledOutcome(timeoutMs: number): ToolExecutionOutcome {
  // 返回 structured TOOL_CANCELLED，ok 为 false
  return {
    result: frameworkFailure(TOOL_ERROR_CODES.CANCELLED, '工具执行已被用户取消'),
    ok: false,
    cancelled: true,
    timedOut: false,
    errorCode: TOOL_ERROR_CODES.CANCELLED,
    timeoutMs
  }
}

/** 构造超时结果。 */
function timedOutOutcome(timeoutMs: number, toolName: string): ToolExecutionOutcome {
  // 秒数向上取整，保证不足 1 秒时仍显示可读时间
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000))
  // 返回 structured TOOL_TIMEOUT
  return {
    result: frameworkFailure(
      TOOL_ERROR_CODES.TIMEOUT,
      `工具 ${toolName} 执行超过 ${seconds} 秒，已中止本次调用`,
      timeoutMs
    ),
    ok: false,
    cancelled: false,
    timedOut: true,
    errorCode: TOOL_ERROR_CODES.TIMEOUT,
    timeoutMs
  }
}

/**
 * 统一执行一次工具调用：
 * 1. 外层已取消时直接返回 TOOL_CANCELLED，不启动工具；
 * 2. 合并父级取消信号和工具超时控制器，并传入 ToolExecutionContext.signal；
 * 3. 通过 Promise.race 保证即使工具忽略 signal，主循环也不会被永久挂住；
 * 4. 清理监听器和定时器，避免内存泄漏与后续误触发。
 */
export async function executeToolWithContract(
  tool: ToolDefinition,
  args: unknown,
  context: ToolInvocationContext
): Promise<ToolExecutionOutcome> {
  // 计算本次调用有效超时
  const timeoutMs = resolveToolTimeoutMs(tool)
  // 外层已经取消时不再启动任何实际工作
  if (context.signal?.aborted) return cancelledOutcome(timeoutMs)
  // 本次调用独立控制器，传给工具用于终止底层资源
  const controller = new AbortController()
  // 记录中止类型：取消优先于超时
  let abortKind: 'cancelled' | 'timeout' | null = null
  // 保存中止 Promise 的 reject 函数，用于立刻唤醒 race
  let notifyAbort: (() => void) | null = null
  // 创建中止竞争 Promise；只要触发 abort 就拒绝，让调用方立即恢复
  const abortPromise = new Promise<never>((_resolve, reject) => {
    // 保存拒绝入口
    notifyAbort = () => reject(createAbortError())
  })
  // 统一触发中止逻辑，保证只触发一次
  const triggerAbort = (kind: 'cancelled' | 'timeout'): void => {
    // 已有中止原因时不重复触发
    if (abortKind) return
    // 记录中止原因，用于后续区分取消与超时
    abortKind = kind
    // 先中止工具内的信号监听，让子进程/网络请求尽快停止
    controller.abort()
    // 再唤醒外层 race，保证即使工具不响应信号也能及时返回
    notifyAbort?.()
  }
  // 父级取消时转为本次工具取消
  const onParentAbort = (): void => triggerAbort('cancelled')
  // 如果外层有取消信号，绑定监听（只触发一次）
  if (context.signal) context.signal.addEventListener('abort', onParentAbort, { once: true })
  // 启动工具级超时定时器
  const timer = setTimeout(() => triggerAbort('timeout'), timeoutMs)
  // 启动工具执行；同步抛错也转成 rejected Promise，统一走 catch
  let execution: Promise<unknown>
  try {
    // 传入本次调用上下文与组合后的 signal
    execution = Promise.resolve(
      tool.execute(args, {
        // 保留调用 ID，工作区一次授权仍按 callId 绑定
        callId: context.callId,
        // 工具必须监听这个信号以释放底层资源
        signal: controller.signal,
        // 透传用量上报回调，供子 Agent / 委派工具回传内部模型 token 用量
        onUsage: context.onUsage
      })
    )
  } catch (error) {
    // 同步异常包装成 rejected Promise
    execution = Promise.reject(error)
  }
  // 先挂一个空 catch，防止取消后工具异步抛错被 Node 判为未处理拒绝
  execution.catch(() => undefined)
  try {
    // 让工具执行与取消/超时信号竞争，谁先结束就以谁为准
    const result = await Promise.race([execution, abortPromise])
    // 工具返回瞬间外层刚好取消，也按取消处理
    if (abortKind === 'cancelled' || context.signal?.aborted) return cancelledOutcome(timeoutMs)
    // 工具自身已返回但外层超时刚触发，也按超时处理，避免把过期结果交给模型
    if (abortKind === 'timeout') return timedOutOutcome(timeoutMs, tool.name)
    // 判断业务结果是否成功
    const ok = !(result && typeof result === 'object' && (result as { ok?: unknown }).ok === false)
    // 提取结果里的错误码
    const errorCode = extractToolResultErrorCode(result)
    // 返回原始结果与框架元数据
    return {
      result,
      ok,
      cancelled: false,
      timedOut: false,
      errorCode,
      timeoutMs
    }
  } catch (error) {
    // 取消导致的中止
    if (abortKind === 'cancelled' || context.signal?.aborted) return cancelledOutcome(timeoutMs)
    // 工具超时导致的中止
    if (abortKind === 'timeout') return timedOutOutcome(timeoutMs, tool.name)
    // 工具内部抛出的未捕获异常转为结构化错误，避免整个 Agent 运行崩溃
    const message = error instanceof Error ? error.message : String(error ?? '工具执行异常')
    // 记录可读错误文本（若工具错误对象里带 message）
    const detail = readResultErrorText(error) ?? message
    // 返回 TOOL_ERROR
    return {
      result: frameworkFailure(TOOL_ERROR_CODES.EXECUTION_FAILED, `工具 ${tool.name} 执行异常：${detail}`),
      ok: false,
      cancelled: false,
      timedOut: false,
      errorCode: TOOL_ERROR_CODES.EXECUTION_FAILED,
      timeoutMs
    }
  } finally {
    // 清理超时定时器，避免残留回调
    clearTimeout(timer)
    // 解绑父级取消监听，避免长时间运行累积监听器
    if (context.signal) context.signal.removeEventListener('abort', onParentAbort)
  }
}