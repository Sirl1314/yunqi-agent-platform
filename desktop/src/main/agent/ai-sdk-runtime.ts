import type { AgentMode, ReasoningEffort } from '@shared/models'
import type { ModelClientConfig } from '../models/factory'
import { runToolLoop } from './loop'
import type { ToolCallAudit, ToolRouteTraceInfo } from './loop'
import type { AgentEvent, AgentRuntime, RunContext } from './runtime'
import type { PermissionDecision, PermissionGate, PermissionResponse } from './permission-gate'
import type { ToolRegistry } from './tool-registry'
// 生命周期钩子管理器（阶段 7）
import type { HookManager } from './hooks'
// 阶段 15：复用集中维护的主循环默认上限
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
// 阶段 15：上下文压缩方式（off 时关闭运行中压缩）
import type { ContextCompressionMode } from '../../shared/model-context'
// 阶段 29：用户输入策略类型（禁工具/禁搜/忽略记忆/只读方案/输出契约）
import type { InputPolicy } from './input-policy'

/** AI SDK 执行器创建参数。 */
export interface AiSdkRuntimeOptions {
  /** 本轮可用工具注册表。 */
  registry: ToolRegistry
  /** 权限门控。 */
  permissionGate: PermissionGate
  /** 最大模型轮次（单段），默认取集中配置（Todo/Plan 多步任务每步含状态更新会消耗多轮）。 */
  maxSteps?: number
  /** 模型流式输出空闲超时毫秒，默认取集中配置。 */
  modelIdleTimeoutMs?: number
  /** 阶段 15C：当前模型历史消息预算（token），用于运行中动态压缩。 */
  contextTokenBudget?: number
  /** 阶段 21V：模型原生上下文窗口（token），用于动态工具路由的 schema 占比判断。 */
  modelContextWindowTokens?: number
  /** 阶段 15C：上下文压缩方式；off 表示关闭运行中压缩。 */
  compressionMode?: ContextCompressionMode
  /** 阶段 15C：单段任务时长收尾保护毫秒。 */
  softTotalTimeoutMs?: number
  /** 阶段 15C：单段任务硬时长安全上限毫秒。 */
  hardTotalTimeoutMs?: number
  /** 阶段 15C：语义收敛检查回调，判断当前会话是否还有未完成待办。 */
  hasUnfinishedTodos?: () => boolean | Promise<boolean>
  /** 备用模型配置：主模型重试耗尽后自动切换，减少单模型故障导致任务中断。 */
  fallbackModelConfigs?: ModelClientConfig[]
  /** 单模型最大自动重试次数（不含首次请求），默认 2。 */
  modelRetries?: number
  /** 工具白名单；不传表示全部可用。 */
  allowedTools?: string[]
  /** 采样温度；不传使用模型默认 */
  temperature?: number
  /** 系统提示词。 */
  systemPrompt?: string
  /** 每步模型调用前动态追加的上下文（如当前会话未完成待办与阶段）。 */
  beforeStepContext?: () => string | Promise<string>
  /** 用户逐项权限确认通道：返回允许一次 / 始终允许 / 拒绝。 */
  confirmPermission?: (request: {
    callId: string
    toolName: string
    summary: string
    kind?: PermissionDecision['kind']
    targetPath?: string
    allowAlways?: boolean
  }) => Promise<PermissionResponse>
  /** 工具调用审计回调。 */
  onToolCall?: (record: ToolCallAudit) => void
  /** 阶段 21V：每步工具路由观测回调。 */
  onToolRoute?: (record: ToolRouteTraceInfo) => void
  /** 生命周期钩子管理器（阶段 7） */
  hooks?: HookManager
  /** 阶段 16C：会话工作区根目录，传给生命周期 Hook 作为 cwd 与载荷字段 */
  workspaceRoot?: string
  /** 阶段 16C：子 Agent 运行时关闭主循环 Stop Hook，改由 SubagentStop 事件负责 */
  disableStopHook?: boolean
  /** 阶段 14C：断点续跑使用的 AI SDK 消息数组 */
  resumeMessages?: unknown[]
  /** 阶段 14C：断点续跑起始轮次 */
  resumeStep?: number
  /** 阶段 14C：每轮工具结束后的检查点回调 */
  onCheckpoint?: (state: { step: number; messages: unknown[] }) => void
  /** 阶段 14C：正常完成时清理检查点 */
  onCheckpointClear?: () => void
  /** 阶段 18B：运行中上下文压缩回调（透传给 Trace 采集）。 */
  onContextCompacted?: (info: {
    droppedCount: number
    estimatedTokens: number
    reason: 'budget' | 'context_error'
    stage?: 'micro' | 'summary'
    durationMs?: number
  }) => void
  /** 阶段 18B：单次模型尝试回调（透传给 Trace 采集）。 */
  onModelAttempt?: (record: {
    step: number
    attempt: number
    candidateIndex: number
    modelId: string
    startedAt: number
    durationMs: number
    ok: boolean
    error?: string
  }) => void
  /** 阶段 20G：本轮 Trace 上下文，注入模型请求 traceparent 头（W3C 跨进程传播）。 */
  traceContext?: { traceId: string; spanId: string }
  /** 阶段 22：运行中用户引导来源；主循环在安全边界调用它取走当前待注入消息（FIFO）。 */
  takePendingSteering?: () => Array<{ id: string; text: string }>
  /** 阶段 29：本轮由用户输入解析出的策略（禁工具/禁搜/忽略记忆/只读方案/输出契约）。 */
  inputPolicy?: InputPolicy
  /** 阶段 37：当前工作模式（ask / plan / craft），用于解析默认搜索预算。 */
  agentMode?: AgentMode
  /** 阶段 37：当前智能体配置声明的联网搜索次数上限；null/undefined 表示跟随工作模式默认。 */
  searchMaxCalls?: number | null
}

/**
 * Vercel AI SDK 执行器：把模型配置注入 Harness，委托 runToolLoop 跑完整工具循环。
 * 纯文本对话时工具集为空，等价于阶段 4 的流式输出行为。
 */
export class AiSdkRuntime implements AgentRuntime {
  // 执行器名，供后续按运行时名称分发
  readonly name = 'ai-sdk'

  // 模型配置、推理强度和 Harness 选项在创建时注入
  constructor(
    private readonly modelConfig: ModelClientConfig,
    private readonly effort: ReasoningEffort | null,
    private readonly options: AiSdkRuntimeOptions
  ) {}

  /** 返回主循环生成的事件流。 */
  run(context: RunContext): AsyncIterable<AgentEvent> {
    // 把模型配置与 Harness 选项合并成循环参数
    return runToolLoop(context, {
      modelConfig: this.modelConfig,
      fallbackModelConfigs: this.options.fallbackModelConfigs,
      modelRetries: this.options.modelRetries,
      effort: this.effort,
      registry: this.options.registry,
      permissionGate: this.options.permissionGate,
      // 未显式指定时使用集中默认轮次：分段兜底，续跑开启新段
      maxSteps: this.options.maxSteps ?? AGENT_RUNTIME_LIMITS.maxSteps,
      // 模型流式空闲超时默认取集中配置
      modelIdleTimeoutMs: this.options.modelIdleTimeoutMs ?? AGENT_RUNTIME_LIMITS.modelIdleTimeoutMs,
      // 阶段 15C：透传单轮时长保护、语义收敛回调、运行中压缩预算与压缩方式
      softTotalTimeoutMs: this.options.softTotalTimeoutMs,
      hardTotalTimeoutMs: this.options.hardTotalTimeoutMs,
      hasUnfinishedTodos: this.options.hasUnfinishedTodos,
      contextTokenBudget: this.options.contextTokenBudget,
      // 阶段 21V：透传模型窗口给动态工具路由策略
      modelContextWindowTokens: this.options.modelContextWindowTokens,
      compressionMode: this.options.compressionMode,
      allowedTools: this.options.allowedTools,
      // 透传自定义智能体温度
      temperature: this.options.temperature,
      systemPrompt: this.options.systemPrompt,
      beforeStepContext: this.options.beforeStepContext,
      confirmPermission: this.options.confirmPermission,
      onToolCall: this.options.onToolCall,
      // 阶段 21V：透传每步工具路由观测回调
      onToolRoute: this.options.onToolRoute,
      // 透传钩子管理器到主循环
      hooks: this.options.hooks,
      // 阶段 16C：透传工作区根目录与 Stop Hook 开关
      workspaceRoot: this.options.workspaceRoot,
      disableStopHook: this.options.disableStopHook,
      // 阶段 14C：透传断点续跑参数与检查点回调
      resumeMessages: this.options.resumeMessages,
      resumeStep: this.options.resumeStep,
      onCheckpoint: this.options.onCheckpoint,
      onCheckpointClear: this.options.onCheckpointClear,
      // 阶段 18B：透传压缩回调与模型尝试回调，供主进程记录 Trace Span
      onContextCompacted: this.options.onContextCompacted,
      onModelAttempt: this.options.onModelAttempt,
      // 阶段 20G：透传本轮 Trace 上下文，注入模型请求 traceparent 头
      traceContext: this.options.traceContext,
      // 阶段 22：透传运行中引导队列取数函数，供主循环在安全边界注入用户引导
      takePendingSteering: this.options.takePendingSteering,
      // 阶段 29：透传本轮用户输入策略，由主循环执行层硬拦截
      inputPolicy: this.options.inputPolicy,
      // 阶段 37：透传工作模式与智能体声明的搜索预算，由主循环解析成本轮执行预算
      agentMode: this.options.agentMode,
      // 阶段 37：智能体配置声明的搜索次数上限（null/undefined 跟随模式默认）
      searchMaxCalls: this.options.searchMaxCalls
    })
  }
}