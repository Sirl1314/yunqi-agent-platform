/**
 * 阶段 18C：Agent 开放协议与 Headless CLI 共享契约（单一事实来源）。
 * 设计参考：
 * - Codex App Server 的 Thread / Turn / Item 生命周期（item/started → item 增量 → item/completed，turn/completed）；
 * - Claude Code headless 的 --output-format text|json|stream-json 与最终 result 对象；
 * - JSON-RPC 2.0 新行分隔（NDJSON）传输，便于 CLI、IDE 与 SDK 客户端复用同一协议。
 * 本文件只放纯类型、参数解析与事件映射，不依赖 Electron 或数据库。
 */
import type { ChatAgentEvent, TodoPhase } from './models'
import { AGENT_RUNTIME_LIMITS } from './agent-runtime-limits'

/** 协议版本号，initialize 握手时返回。 */
export const AGENT_PROTOCOL_VERSION = '1.0.0'
/** 默认服务名，initialize 握手时返回。 */
export const AGENT_PROTOCOL_SERVER_NAME = 'yunqi-agent-app-server'
/** 支持的 headless 输出格式。 */
export const HEADLESS_OUTPUT_FORMATS = ['text', 'json', 'stream-json'] as const
/** headless 输出格式类型。 */
export type HeadlessOutputFormat = (typeof HEADLESS_OUTPUT_FORMATS)[number]
/** 支持的 headless 权限档位：默认只读，显式 --allow-write 才开放工作区内写文件。 */
export const HEADLESS_PERMISSION_MODES = ['read-only', 'workspace-write'] as const
/** headless 权限档位类型。 */
export type HeadlessPermissionMode = (typeof HEADLESS_PERMISSION_MODES)[number]
/** headless 默认只读工具白名单（不开放 shell / Python，避免无人值守执行任意命令）。 */
export const HEADLESS_READ_ONLY_TOOLS = ['file_read', 'file_glob', 'file_grep', 'image_view', 'document_parse'] as const
/** headless 允许写文件时追加的工具白名单（写入仍受 WorkspaceSandbox 约束；不开放后台命令避免遗留进程）。 */
export const HEADLESS_WRITE_TOOLS = ['file_read', 'file_glob', 'file_grep', 'image_view', 'file_write', 'file_edit', 'apply_patch', 'document_parse'] as const
/** Headless CLI 模型环境变量键（YUNQI_AGENT_* 优先，兼容复用 FANG_EVAL_* 的 FANG_EVAL_* 回退由 CLI 层映射）。 */
export const HEADLESS_ENV_KEYS = {
  provider: 'YUNQI_AGENT_PROVIDER',
  baseUrl: 'YUNQI_AGENT_BASE_URL',
  modelId: 'YUNQI_AGENT_MODEL_ID',
  apiKey: 'YUNQI_AGENT_API_KEY',
  effort: 'YUNQI_AGENT_EFFORT'
} as const

/** Headless CLI 解析后的选项。 */
export interface HeadlessCliOptions {
  /** 用户任务提示词。 */
  prompt: string
  /** 工作区根目录（绝对路径，默认当前目录）。 */
  cwd: string
  /** 输出格式。 */
  outputFormat: HeadlessOutputFormat
  /** 权限档位。 */
  permissionMode: HeadlessPermissionMode
  /** 是否显示帮助。 */
  help: boolean
  /** 最大模型轮次（可选，默认共享配置）。 */
  maxSteps?: number
  /** 会话 ID（可选，用于结果中的 session_id；不传自动生成）。 */
  sessionId?: string
}

/** JSON-RPC 2.0 请求 ID。 */
export type JsonRpcId = string | number | null
/** JSON-RPC 2.0 请求对象。 */
export interface JsonRpcRequest {
  /** 协议版本。 */
  jsonrpc: '2.0'
  /** 请求 ID；通知消息没有该字段。 */
  id?: JsonRpcId
  /** 方法名。 */
  method: string
  /** 参数。 */
  params?: Record<string, unknown>
}
/** JSON-RPC 2.0 成功响应。 */
export interface JsonRpcSuccessResponse {
  /** 协议版本。 */
  jsonrpc: '2.0'
  /** 对应请求 ID。 */
  id: JsonRpcId
  /** 结果。 */
  result: unknown
}
/** JSON-RPC 2.0 错误响应。 */
export interface JsonRpcErrorResponse {
  /** 协议版本。 */
  jsonrpc: '2.0'
  /** 对应请求 ID。 */
  id: JsonRpcId
  /** 错误对象。 */
  error: {
    /** 错误码。 */
    code: number
    /** 可读消息。 */
    message: string
    /** 附加数据。 */
    data?: unknown
  }
}
/** JSON-RPC 2.0 通知消息。 */
export interface JsonRpcNotification {
  /** 协议版本。 */
  jsonrpc: '2.0'
  /** 方法名。 */
  method: string
  /** 参数。 */
  params?: Record<string, unknown>
}
/** JSON-RPC 2.0 响应联合。 */
export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse

/** JSON-RPC 标准错误码（与规范一致，禁止在业务处散落魔法数字）。 */
export const JSON_RPC_ERROR_CODES = {
  /** 解析错误。 */
  parseError: -32700,
  /** 无效请求。 */
  invalidRequest: -32600,
  /** 方法不存在。 */
  methodNotFound: -32601,
  /** 参数错误。 */
  invalidParams: -32602,
  /** 服务内部错误。 */
  internalError: -32603
} as const

/** 协议 Item 状态。 */
export type ProtocolItemStatus = 'inProgress' | 'completed' | 'failed' | 'interrupted'
/** 协议 Item 类型。 */
export type ProtocolItemType =
  | 'userMessage'
  | 'agentMessage'
  | 'reasoning'
  | 'toolCall'
  | 'approvalRequest'
  | 'plan'

/** 协议 Item 基础字段。 */
export interface ProtocolItemBase {
  /** Item 唯一 ID。 */
  id: string
  /** Item 类型。 */
  type: ProtocolItemType
  /** 生命周期状态。 */
  status: ProtocolItemStatus
}
/** 用户消息 Item。 */
export interface ProtocolUserMessageItem extends ProtocolItemBase {
  /** 类型。 */
  type: 'userMessage'
  /** 状态固定完成。 */
  status: 'completed'
  /** 文本内容。 */
  text: string
}
/** Agent 回复 Item。 */
export interface ProtocolAgentMessageItem extends ProtocolItemBase {
  /** 类型。 */
  type: 'agentMessage'
  /** 状态。 */
  status: ProtocolItemStatus
  /** 已累积文本。 */
  text: string
  /** 阶段：过程说明或最终回答。 */
  phase: 'commentary' | 'final_answer'
}
/** 推理摘要 Item。 */
export interface ProtocolReasoningItem extends ProtocolItemBase {
  /** 类型。 */
  type: 'reasoning'
  /** 状态。 */
  status: ProtocolItemStatus
  /** 推理摘要文本。 */
  summary: string
}
/** 工具调用 Item。 */
export interface ProtocolToolCallItem extends ProtocolItemBase {
  /** 类型。 */
  type: 'toolCall'
  /** 状态。 */
  status: ProtocolItemStatus
  /** 模型生成的调用 ID。 */
  callId: string
  /** 工具名。 */
  toolName: string
  /** 参数摘要（已截断）。 */
  argsPreview: string
  /** 是否成功（完成时写入）。 */
  ok?: boolean
  /** 耗时毫秒（完成时写入）。 */
  durationMs?: number
  /** 结果摘要（已截断）。 */
  resultPreview?: string
}
/** 权限审批 Item。 */
export interface ProtocolApprovalItem extends ProtocolItemBase {
  /** 类型。 */
  type: 'approvalRequest'
  /** 状态。 */
  status: ProtocolItemStatus
  /** 模型生成的调用 ID。 */
  callId: string
  /** 工具名。 */
  toolName: string
  /** 权限类型：普通工具 / 工作区越界 / 子 Agent 合并审批。 */
  kind: 'tool' | 'workspace' | 'subagent_merge'
  /** 请求摘要。 */
  summary: string
  /** 越界目标路径（如有）。 */
  targetPath?: string
}
/** 任务计划 Item。 */
export interface ProtocolPlanItem extends ProtocolItemBase {
  /** 类型。 */
  type: 'plan'
  /** 状态。 */
  status: 'completed'
  /** 阶段。 */
  phase?: TodoPhase
  /** 计划项文本。 */
  items: Array<{ text: string; completed: boolean }>
}
/** 协议 Item 联合。 */
export type ProtocolItem =
  | ProtocolUserMessageItem
  | ProtocolAgentMessageItem
  | ProtocolReasoningItem
  | ProtocolToolCallItem
  | ProtocolApprovalItem
  | ProtocolPlanItem

/** 发给客户端的协议通知（由传输层补上 jsonrpc 字段）。 */
export interface ProtocolNotification {
  /** 方法名。 */
  method: string
  /** 参数。 */
  params: Record<string, unknown>
}

/** 把任意值安全裁剪成短预览字符串。 */
function previewValue(value: unknown, maxChars: number): string {
  // 序列化失败时退回复退为字符串
  let text: string
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value ?? null)
  } catch {
    text = String(value)
  }
  // 超长截断
  return text.length > maxChars ? `${text.slice(0, maxChars)}...[truncated]` : text
}

/** 把 ChatAgentEvent 转为 Thread/Turn/Item 生命周期通知的状态机。 */
export class AgentEventItemMapper {
  /** Agent 文本 Item ID。 */
  private readonly agentItemId: string
  /** 当前未完成的 Agent 文本 Item。 */
  private agentItem: ProtocolAgentMessageItem | null = null
  /** 工具调用 callId → 工具 Item。 */
  private readonly toolItems = new Map<string, ProtocolToolCallItem>()
  /** 权限请求 callId → 审批 Item。 */
  private readonly approvalItems = new Map<string, ProtocolApprovalItem>()
  /** 是否已收尾。 */
  private finished = false

  /** 构造映射器。 */
  constructor(
    /** 线程 ID。 */
    private readonly threadId: string,
    /** 回合 ID。 */
    private readonly turnId: string
  ) {
    // Agent 文本 Item ID 在本回合内稳定
    this.agentItemId = `agent-message:${turnId}`
  }

  /** 开始一个回合：发出 turn/started 与 userMessage 完成项。 */
  start(prompt: string): ProtocolNotification[] {
    // 通知列表
    const events: ProtocolNotification[] = [
      { method: 'turn/started', params: { threadId: this.threadId, turnId: this.turnId } },
      {
        method: 'item/completed',
        params: {
          threadId: this.threadId,
          turnId: this.turnId,
          item: { id: `user-message:${this.turnId}`, type: 'userMessage', status: 'completed', text: prompt }
        }
      }
    ]
    // 返回初始通知
    return events
  }

  /** 消费一个运行时事件，返回 0～N 条协议通知。 */
  push(event: ChatAgentEvent): ProtocolNotification[] {
    // 已收尾后忽略后续事件
    if (this.finished) return []
    // 通知缓冲区
    const out: ProtocolNotification[] = []
    if (event.type === 'token') {
      // 首段文本到达时启动 agentMessage Item
      if (!this.agentItem) {
        // 创建过程阶段 Item
        this.agentItem = {
          id: this.agentItemId,
          type: 'agentMessage',
          status: 'inProgress',
          text: '',
          phase: 'commentary'
        }
        // 发出 started
        out.push(this.itemEvent('item/started', this.agentItem))
      }
      // 累积文本
      this.agentItem.text += event.text
      // 发出增量
      out.push({
        method: 'item/delta',
        params: {
          threadId: this.threadId,
          turnId: this.turnId,
          itemId: this.agentItemId,
          delta: event.text
        }
      })
    } else if (event.type === 'reasoning') {
      // 推理摘要作为独立 Item，一次性开始并完成
      const item: ProtocolReasoningItem = {
        id: `reasoning:${this.turnId}:${event.text.length}`,
        type: 'reasoning',
        status: 'completed',
        summary: event.text
      }
      // 发出 started 与 completed
      out.push(this.itemEvent('item/started', { ...item, summary: '' }))
      out.push(this.itemEvent('item/completed', item))
    } else if (event.type === 'plan') {
      // 计划更新作为 completed plan Item
      const item: ProtocolPlanItem = {
        id: `plan:${this.turnId}:${Date.now()}`,
        type: 'plan',
        status: 'completed',
        phase: event.phase,
        items: event.items.map((entry) => ({ text: entry.step, completed: entry.status === 'completed' }))
      }
      // 发出 completed
      out.push(this.itemEvent('item/completed', item))
    } else if (event.type === 'tool_call') {
      // 创建工具 Item 并开始
      const item: ProtocolToolCallItem = {
        id: `tool:${event.callId}`,
        type: 'toolCall',
        status: 'inProgress',
        callId: event.callId,
        toolName: event.toolName,
        argsPreview: previewValue(event.args, AGENT_RUNTIME_LIMITS.traceMaxAttributeChars)
      }
      // 记录并按 callId 映射
      this.toolItems.set(event.callId, item)
      // 发出 started
      out.push(this.itemEvent('item/started', item))
    } else if (event.type === 'permission_request') {
      // 创建审批 Item（inProgress 表示等待用户处理）
      const item: ProtocolApprovalItem = {
        id: `approval:${event.callId}`,
        type: 'approvalRequest',
        status: 'inProgress',
        callId: event.callId,
        toolName: event.toolName,
        kind: event.kind ?? 'tool',
        summary: event.summary,
        targetPath: event.targetPath
      }
      // 记录并按 callId 映射
      this.approvalItems.set(event.callId, item)
      // 发出 started
      out.push(this.itemEvent('item/started', item))
    } else if (event.type === 'tool_result') {
      // 完成对应的审批 Item（工具已执行说明审批流程已结束）
      const approval = this.approvalItems.get(event.callId)
      if (approval) {
        // 标记审批已处理
        approval.status = 'completed'
        // 发出 completed
        out.push(this.itemEvent('item/completed', approval))
        // 清理映射
        this.approvalItems.delete(event.callId)
      }
      // 完成工具 Item
      const tool = this.toolItems.get(event.callId)
      if (tool) {
        // 写入结果
        tool.status = event.ok ? 'completed' : 'failed'
        tool.ok = event.ok
        tool.durationMs = event.durationMs ?? 0
        tool.resultPreview = previewValue(event.result, AGENT_RUNTIME_LIMITS.traceMaxAttributeChars)
        // 发出 completed
        out.push(this.itemEvent('item/completed', tool))
        // 清理映射
        this.toolItems.delete(event.callId)
      }
    } else if (event.type === 'progress') {
      // 进度文案保持为轻量通知，不伪造步数
      out.push({
        method: 'turn/progress',
        params: { threadId: this.threadId, turnId: this.turnId, label: event.label }
      })
    } else if (event.type === 'done') {
      // 收尾所有未完成 Item
      out.push(...this.completeOpenItems())
      // 完成 agentMessage（有文本时）
      if (this.agentItem) {
        // 标记最终回答阶段并完成
        this.agentItem.phase = 'final_answer'
        this.agentItem.status = 'completed'
        // 发出 completed
        out.push(this.itemEvent('item/completed', this.agentItem))
      }
      // 发出 turn/completed
      out.push({
        method: 'turn/completed',
        params: {
          threadId: this.threadId,
          turnId: this.turnId,
          status: event.aborted ? 'interrupted' : 'completed',
          durationMs: event.durationMs ?? 0,
          usage: (event as { usage?: HeadlessTokenUsage }).usage ?? null
        }
      })
      // 标记已收尾
      this.finished = true
    } else if (event.type === 'error') {
      // 收尾所有未完成 Item
      out.push(...this.completeOpenItems('failed'))
      // agentMessage 有文本则标记失败，否则不发空 Item
      if (this.agentItem) {
        // 标记失败
        this.agentItem.status = 'failed'
        // 发出 completed
        out.push(this.itemEvent('item/completed', this.agentItem))
      }
      // 发出失败 turn/completed
      out.push({
        method: 'turn/completed',
        params: {
          threadId: this.threadId,
          turnId: this.turnId,
          status: 'failed',
          code: event.code,
          error: event.message,
          durationMs: event.durationMs ?? 0
        }
      })
      // 标记已收尾
      this.finished = true
    }
    // 返回通知
    return out
  }

  /** 构造 item 通知。 */
  private itemEvent(method: 'item/started' | 'item/completed', item: ProtocolItem): ProtocolNotification {
    // 返回通知
    return { method, params: { threadId: this.threadId, turnId: this.turnId, item } }
  }

  /** 完成尚未关闭的工具/审批 Item。 */
  private completeOpenItems(status: ProtocolItemStatus = 'interrupted'): ProtocolNotification[] {
    // 通知缓冲区
    const out: ProtocolNotification[] = []
    // 关闭遗留工具 Item
    for (const item of this.toolItems.values()) {
      // 标记终态
      item.status = status
      // 发出 completed
      out.push(this.itemEvent('item/completed', item))
    }
    // 清空映射
    this.toolItems.clear()
    // 关闭遗留审批 Item
    for (const item of this.approvalItems.values()) {
      // 标记终态
      item.status = status
      // 发出 completed
      out.push(this.itemEvent('item/completed', item))
    }
    // 清空映射
    this.approvalItems.clear()
    // 返回通知
    return out
  }
}

/** Headless CLI 帮助文本。 */
export function getHeadlessHelpText(): string {
  // 返回说明
  return [
    '云栖 Headless Agent CLI（阶段 18C）',
    '',
    '用法：',
    '  corepack pnpm run agent:headless -- "<任务提示词>" [选项]',
    '',
    '选项：',
    '  --cwd <dir>                 工作区根目录，默认当前目录（所有文件操作限制在该目录内）',
    '  --output-format <format>    text | json | stream-json，默认 text',
    '  --allow-write               允许在工作区内写/改文件（含 apply_patch 多文件补丁）；默认只读（file_read / file_glob / file_grep / image_view / document_parse）；后台命令工具不开放给无人值守 Headless',
    '  --max-steps <n>             最大模型轮次（受共享上限约束）',
    '  --session-id <id>           指定结果中的 session_id，默认自动生成',
    '  --help                      显示帮助',
    '',
    '环境变量：',
    '  YUNQI_AGENT_PROVIDER        openai | anthropic | google | openai-compatible | cloud-gateway',
    '  YUNQI_AGENT_BASE_URL        模型 API 根地址',
    '  YUNQI_AGENT_MODEL_ID        模型 ID',
    '  YUNQI_AGENT_API_KEY         API Key（本机地址可空）',
    '  YUNQI_AGENT_EFFORT          low | medium | high | max（可选）',
    '',
    '注意：该命令会调用真实模型并产生 Token 费用；无人值守模式不开放 shell / Python / MCP 工具。'
  ].join('\n')
}

/** 解析 Headless CLI 参数；未知参数或缺失值抛可读错误。 */
export function parseHeadlessCliArgs(argv: string[]): HeadlessCliOptions {
  // 默认选项
  const options: HeadlessCliOptions = {
    prompt: '',
    // 空串表示未指定，由 CLI 入口在执行时解析为当前工作目录（shared 层不依赖 Node 类型）
    cwd: '',
    outputFormat: 'text',
    permissionMode: 'read-only',
    help: false
  }
  // 位置参数提示词片段
  const promptParts: string[] = []
  // 遍历参数
  for (let index = 0; index < argv.length; index += 1) {
    // 当前参数
    const raw = argv[index]
    // 帮助
    if (raw === '--help' || raw === '-h') {
      options.help = true
      continue
    }
    // 允许写文件
    if (raw === '--allow-write') {
      options.permissionMode = 'workspace-write'
      continue
    }
    // 解析 --flag=value 形式
    const equalIndex = raw.indexOf('=')
    const flag = equalIndex >= 0 ? raw.slice(0, equalIndex) : raw
    // 带值参数集合
    const valueFlags = ['--cwd', '--output-format', '--max-steps', '--session-id', '--prompt']
    if (valueFlags.includes(flag)) {
      // 取参数值
      const value = equalIndex >= 0 ? raw.slice(equalIndex + 1) : argv[index + 1]
      // 缺值报错
      if (value === undefined || value.trim() === '') throw new Error(`参数 ${flag} 缺少值`)
      // 非等号形式跳过下一个参数
      if (equalIndex < 0) index += 1
      if (flag === '--cwd') options.cwd = value
      else if (flag === '--output-format') {
        // 校验输出格式
        if (!(HEADLESS_OUTPUT_FORMATS as readonly string[]).includes(value)) {
          throw new Error(`不支持的输出格式：${value}（可选：${HEADLESS_OUTPUT_FORMATS.join(' / ')}）`)
        }
        options.outputFormat = value as HeadlessOutputFormat
      } else if (flag === '--max-steps') {
        // 解析正整数并受共享配置上限约束
        const parsed = Number(value)
        if (!Number.isInteger(parsed) || parsed <= 0) throw new Error('--max-steps 必须是正整数')
        options.maxSteps = Math.min(parsed, AGENT_RUNTIME_LIMITS.maxTotalTaskSteps)
      } else if (flag === '--session-id') options.sessionId = value.trim()
      else if (flag === '--prompt') promptParts.push(value)
      continue
    }
    // 其余以 - 开头的参数视为未知参数
    if (raw.startsWith('-')) throw new Error(`未知参数：${raw}`)
    // 位置参数作为提示词
    promptParts.push(raw)
  }
  // 合并提示词
  options.prompt = promptParts.join(' ').trim()
  // 返回解析结果
  return options
}

/** Token 用量（与主进程运行时 TokenUsage 结构一致）。 */
export interface HeadlessTokenUsage {
  /** 输入 token。 */
  promptTokens: number
  /** 输出 token。 */
  completionTokens: number
  /** 总 token。 */
  totalTokens: number
}

/** Headless 最终 result 对象（与 Claude Code headless result 字段风格对齐）。 */
export interface HeadlessResultObject {
  /** 固定类型。 */
  type: 'result'
  /** 结果子类型。 */
  subtype: 'success' | 'error_during_execution' | 'error_max_turns' | 'interrupted'
  /** 是否错误结果（调用方据此判断，不解析文本）。 */
  is_error: boolean
  /** 最终文本回答。 */
  result: string
  /** 会话 ID。 */
  session_id: string
  /** 总耗时毫秒。 */
  duration_ms: number
  /** Token 用量。 */
  usage: HeadlessTokenUsage | null
  /** 模型 ID。 */
  model: string
  /** 权限档位。 */
  permission_mode: HeadlessPermissionMode
  /** 本轮允许的工具。 */
  tools: string[]
  /** 错误消息（失败时）。 */
  error?: string
}

/** Headless 初始化事件（stream-json 首行）。 */
export interface HeadlessInitEvent {
  /** 固定类型。 */
  type: 'system'
  /** 固定子类型。 */
  subtype: 'init'
  /** 会话 ID。 */
  session_id: string
  /** 模型 ID。 */
  model: string
  /** 允许的工具。 */
  tools: string[]
  /** 权限档位。 */
  permission_mode: HeadlessPermissionMode
  /** 协议版本。 */
  protocol_version: string
}

/** 把协议通知包装成带 type 的 stream-json 行。 */
export function toHeadlessStreamEvent(notification: ProtocolNotification): Record<string, unknown> {
  // 直接展开方法名与参数，补 type 字段便于消费端 switch
  return { type: notification.method, ...notification.params }
}