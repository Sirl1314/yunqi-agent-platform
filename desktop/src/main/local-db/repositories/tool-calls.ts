/**
 * 工具调用审计仓储：记录每次 MCP / 本地工具调用的入参、结果、耗时。
 * 所有读写按 tenant_id + user_id 隔离，供后续审计页面与问题排查使用。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

/** 新增工具调用记录的入参。 */
export interface ToolCallInput {
  /** 所属会话 ID。 */
  conversationId: string
  /** 所属助手消息 ID，可空。 */
  messageId?: string
  /** 模型生成的工具调用 ID。 */
  callId: string
  /** 工具名称（命名空间后的完整名）。 */
  toolName: string
  /** 所属 MCP 配置 ID，本地工具为空。 */
  serverId?: string
  /** 调用参数。 */
  args: unknown
  /** 执行结果（可能被截断）。 */
  result: unknown
  /** 是否成功。 */
  ok: boolean
  /** 执行耗时毫秒。 */
  durationMs: number
}

/** 控制单字段落库体积，避免超大结果撑爆 SQLite。 */
function safeJson(value: unknown, maxLength = 60000): string {
  // 先序列化，失败回退字符串描述
  let text: string
  try {
    text = JSON.stringify(value ?? null)
  } catch {
    text = JSON.stringify(String(value))
  }
  // 超过上限截断并标明
  if (text.length > maxLength) return `${text.slice(0, maxLength)}...[truncated]`
  return text
}

/** 写入一条工具调用记录，返回记录 ID。 */
export function addToolCall(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  input: ToolCallInput
): string {
  // 生成记录主键
  const id = randomUUID()
  // 写入 tool_calls 表
  db.prepare(
    `INSERT INTO tool_calls
     (id, tenant_id, user_id, conversation_id, message_id, call_id, tool_name, server_id, args_json, result_json, ok, duration_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    scope.tenantId,
    scope.userId,
    input.conversationId,
    input.messageId ?? '',
    input.callId,
    input.toolName,
    input.serverId ?? '',
    safeJson(input.args),
    safeJson(input.result),
    input.ok ? 1 : 0,
    Math.max(0, Math.round(input.durationMs)),
    new Date().toISOString()
  )
  // 返回主键
  return id
}