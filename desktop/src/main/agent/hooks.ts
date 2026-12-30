/**
 * 生命周期钩子管理器（阶段 7 起，阶段 16C 扩展）：
 * - 保留旧的 on/emit 事件监听 API（before_model / before_tool / after_tool / on_error / on_finish），
 *   兼容已有测试与内部旁路监听；
 * - 新增 runLifecycle：通过可选的 LifecycleHookExecutor 派发 PreToolUse / PostToolUse / Stop /
 *   PreCompact / SubagentStart / SubagentStop，返回可阻断、可改参、可注入上下文的结构化结果。
 */
import {
  createEmptyHookOutcome,
  type LifecycleHookExecutor,
  type LifecycleHookOutcome,
  type LifecycleHookPayloadBase
} from './hook-engine'
import type { LifecycleHookEvent } from '@shared/models'

/** 旧内部事件 + 阶段 16C 生命周期事件。 */
export type HookEvent =
  | 'before_model'
  | 'before_tool'
  | 'after_tool'
  | 'on_error'
  | 'on_finish'
  | LifecycleHookEvent

/** 旁路事件监听函数：只观察，不改变主循环决策。 */
export type HookHandler = (payload: unknown) => Promise<void> | void

export class HookManager {
  /** 旁路事件处理器表。 */
  private readonly handlers = new Map<HookEvent, HookHandler[]>()

  /**
   * @param lifecycle 可选的生命周期 Hook 执行器；不传时 runLifecycle 返回默认放行结果。
   */
  constructor(private readonly lifecycle?: LifecycleHookExecutor) {}

  /** 注册旁路事件监听。 */
  on(event: HookEvent, handler: HookHandler): void {
    // 取当前事件已有处理器列表
    const list = this.handlers.get(event) ?? []
    // 追加处理器
    list.push(handler)
    // 写回映射
    this.handlers.set(event, list)
  }

  /** 顺序派发旁路事件。 */
  async emit(event: HookEvent, payload: unknown): Promise<void> {
    // 逐个等待处理器完成
    for (const handler of this.handlers.get(event) ?? []) {
      // 等待当前处理器
      await handler(payload)
    }
  }

  /** 派发阶段 16C 生命周期事件并返回结构化决策。 */
  async runLifecycle(event: LifecycleHookEvent, payload: LifecycleHookPayloadBase): Promise<LifecycleHookOutcome> {
    // 未注入生命周期执行器时默认放行
    if (!this.lifecycle) return createEmptyHookOutcome()
    // 交给执行器运行
    return this.lifecycle.run(event, payload)
  }
}

/** 主循环用的安全钩子派发：单个钩子抛错只忽略，不影响模型调用与工具执行。 */
export async function emitHookSafe(
  hooks: HookManager | undefined,
  event: HookEvent,
  payload: unknown
): Promise<void> {
  // 没注入钩子管理器直接跳过
  if (!hooks) return
  try {
    // 依次等待所有钩子执行完成
    await hooks.emit(event, payload)
  } catch {
    // 钩子异常属于旁路问题，不打断主流程
  }
}

/** 安全派发生命周期事件：未注入或执行器异常时回退默认放行结果，避免旁路故障拖死主循环。 */
export async function runLifecycleHooksSafe(
  hooks: HookManager | undefined,
  event: LifecycleHookEvent,
  payload: LifecycleHookPayloadBase
): Promise<LifecycleHookOutcome> {
  // 没注入钩子管理器直接返回放行
  if (!hooks) return createEmptyHookOutcome()
  try {
    // 交给生命周期执行器
    return await hooks.runLifecycle(event, payload)
  } catch {
    // 执行器异常按放行处理，避免 Hook 故障中断任务
    return createEmptyHookOutcome()
  }
}