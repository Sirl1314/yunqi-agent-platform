import type { EstimatedTokenCost, MessageArtifactView, PlanStepItem, TodoPhase } from '@shared/models'

export type AgentRole = 'system' | 'user' | 'assistant' | 'tool'

/** 传给模型的视觉图片输入（已从会话工作区读取为二进制，避免把本地路径直接暴露给上游）。 */
export interface AgentImageInput {
  /** 原始附件名，用于界面/提示说明与测试断言。 */
  name: string
  /** 图片 MIME 类型，如 image/png。 */
  mediaType: string
  /** 图片字节数据，由 AI SDK 转成 base64 data URL 发给多模态模型。 */
  data: Uint8Array
}

export interface AgentMessage {
  role: AgentRole
  content: string
  /** 用户消息附带的可视图片（仅支持视觉的模型会读取；文本文件仍由本地工具读取）。 */
  images?: AgentImageInput[]
  toolCallId?: string
  toolName?: string
}

export interface RunContext {
  tenantId: string
  userId: string
  conversationId: string
  agentId: string
  messages: AgentMessage[]
  signal?: AbortSignal
}

export type AgentEvent =
  | { type: 'start'; conversationId: string; messageId: string; startedAt?: string }
  // 状态事件：只描述当前在做什么（如“正在分析任务”“正在思考”），不携带步数比例
  | { type: 'progress'; label: string }
  // 模型思考内容（一轮分析完成后发出，原样透传上游推理文本，不做额外翻译）
  | { type: 'reasoning'; text: string }
  // 任务计划更新：仅复杂任务由模型显式调用 Todo/Plan 工具时产生
  | { type: 'plan'; items: PlanStepItem[]; phase?: TodoPhase; explanation?: string }
  | { type: 'token'; text: string }
  | { type: 'tool_call'; callId: string; toolName: string; args: unknown }
  | { type: 'tool_result'; callId: string; toolName: string; result: unknown; ok: boolean; durationMs?: number }
  | { type: 'permission_request'; callId: string; toolName: string; summary: string; kind?: 'tool' | 'workspace'; targetPath?: string; allowAlways?: boolean }
  // 阶段 19D：本次运行新生成的产物文件引用，供消息流内直接展示与预览
  | { type: 'artifact'; items: MessageArtifactView[] }
  // 阶段 22：运行中用户引导消息已在安全边界注入模型上下文（主进程据此分段落库并通知渲染层）
  | { type: 'steer_injected'; steerId: string; text: string }
  // 结束事件：durationMs 为本轮总耗时，aborted 表示用户主动中断，timings 为耗时构成
  // 阶段 34：主进程转发前会补齐 modelName / finishedAt（事件落库与推送共用同一份元信息，供聊天页底部展示）
  // 阶段 35：主进程转发前补齐 billing（计费来源与可确定的费用），与 usage / modelName / finishedAt 同一份终态元信息
  | { type: 'done'; messageId: string; usage?: TokenUsage; durationMs?: number; aborted?: boolean; timings?: AgentRunTimings; modelName?: string; finishedAt?: string; billing?: AgentBilling }
  // 错误事件：阶段 34 同样补齐模型名与结束时间
  | { type: 'error'; code: string; message: string; durationMs?: number; timings?: AgentRunTimings; modelName?: string; finishedAt?: string }

/** 本轮运行耗时构成（阶段 15）：用于评测看板与慢任务排查。 */
export interface AgentRunTimings {
  // 模型请求耗时（含重试与切换备用模型）
  modelMs: number
  // 工具执行耗时合计
  toolMs: number
  // 运行中上下文压缩触发次数
  compactionCount: number
}

export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
// 阶段 35：本轮若拿到上游返回的真实费用（美元），累计写入这里，供聊天页显示“花了多少钱”
  costUsd?: number
}

/** 阶段 35：本轮计费来源与可确定的费用，供聊天页按“金额 / token 明细”两种方式展示。 */
export interface AgentBilling {
  // 计费来源：cloud-gateway 走云栖官方云端网关（按平台 Token 额度扣减）；byok 使用自有 Key 或本地模型（由模型服务商结算）
  source: 'cloud-gateway' | 'byok'
  // 可直接确定的现金费用；只有上游返回真实费用时才有，缺失时聊天页展示输入 / 输出 = 合计 token
  cost?: { amount: number; currency: string }
  // 阶段 41：按模型配置单价与 token 数估算的参考费用，仅自有 Key / 中转站且用户配置单价后存在，只用于悬停提示
  estimated?: EstimatedTokenCost
}

export interface AgentRuntime {
  readonly name: string
  run(context: RunContext): AsyncIterable<AgentEvent>
}

export const RUNTIME_NAMES = {
  AI_SDK: 'ai-sdk',
  CLAUDE_AGENT: 'claude-agent'
} as const