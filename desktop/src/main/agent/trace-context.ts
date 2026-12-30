/**
 * 阶段 20G：当前 Trace 上下文传播（AsyncLocalStorage）。
 * - 对齐 OpenAI Agents SDK 用 AsyncLocalStorage / contextvar 跟踪当前 trace 的做法：
 *   工具执行、模型客户端等深层调用无需层层传参，即可读到当前运行的 trace_id / span_id；
 * - 主对话、子 Agent、定时任务各自在运行边界用 runWithTraceContext 包裹，互不串扰。
 */
import { AsyncLocalStorage } from 'node:async_hooks'

/** 传播中的 Trace 上下文（W3C 语义的最小集）。 */
export interface TraceContext {
  /** 32 位十六进制 trace ID。 */
  traceId: string
  /** 16 位十六进制 span ID（当前操作）。 */
  spanId: string
}

/** 进程级存储实例，单例。 */
const storage = new AsyncLocalStorage<TraceContext>()

/** 在给定 Trace 上下文中执行回调，返回其结果（支持异步）。 */
export function runWithTraceContext<T>(context: TraceContext, fn: () => T): T {
  // 用 AsyncLocalStorage 包裹执行
  return storage.run(context, fn)
}

/** 读取当前异步链路上的 Trace 上下文；不在运行边界内时返回 null。 */
export function getTraceContext(): TraceContext | null {
  // 取当前存储值
  return storage.getStore() ?? null
}
