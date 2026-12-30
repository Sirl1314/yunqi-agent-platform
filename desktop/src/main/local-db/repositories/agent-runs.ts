/**
 * Agent 运行记录仓储：持久化单轮执行的耗时、状态与结构化事件流，
 * 用于聊天页重新打开会话时还原思考与执行链。所有查询强制 tenant_id + user_id 隔离。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AgentRunRecordView, AgentRunStatusKind, ChatAgentEvent } from '@shared/models'

/** 数据库行结构（snake_case）。 */
interface AgentRunRow {
  // 主键
  id: string
  // 租户 ID
  tenant_id: string
  // 用户 ID
  user_id: string
  // 会话 ID
  conversation_id: string
  // 对应助手消息 ID
  message_id: string
  // 状态
  status: string
  // 开始时间 ISO
  started_at: string
  // 耗时毫秒
  duration_ms: number
  // 结构化事件 JSON
  events_json: string
  // 创建时间
  created_at: string
  // 更新时间
  updated_at: string
}

/** 保存一轮运行记录所需的入参。 */
export interface AgentRunSaveInput {
  // 对应助手消息 ID
  messageId: string
  // 所属会话
  conversationId: string
  // 状态
  status: AgentRunStatusKind
  // 开始时间 ISO
  startedAt: string
  // 耗时毫秒
  durationMs: number
  // 事件流（不含 token 增量）
  events: ChatAgentEvent[]
}

/** 校验并收敛状态枚举。 */
function normalizeStatus(value: string): AgentRunStatusKind {
  // 完成
  if (value === 'completed') return 'completed'
  // 出错
  if (value === 'error') return 'error'
  // 中止
  if (value === 'aborted') return 'aborted'
  // 其余按运行中
  return 'running'
}

/** 安全解析事件 JSON，失败返回空数组。 */
function parseEvents(raw: string): ChatAgentEvent[] {
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as ChatAgentEvent[]) : []
  } catch {
    return []
  }
}

/** 控制落库事件体积：超长推理文本截断，避免把 SQLite 撑大。 */
function serializeEvents(events: ChatAgentEvent[]): string {
  // 推理文本累计上限 20KB
  let reasoningBudget = 20_000
  // 逐条裁剪推理增量
  const clipped = events.map((event) => {
    if (event.type !== 'reasoning') return event
    if (reasoningBudget <= 0) return { type: 'reasoning', text: '' } as ChatAgentEvent
    const text = event.text.slice(0, reasoningBudget)
    reasoningBudget -= text.length
    return { type: 'reasoning', text } as ChatAgentEvent
  })
  // 序列化
  try {
    return JSON.stringify(clipped)
  } catch {
    return '[]'
  }
}

/** 行转共享视图。 */
function toView(row: AgentRunRow): AgentRunRecordView {
  return {
    id: row.id,
    messageId: row.message_id,
    conversationId: row.conversation_id,
    status: normalizeStatus(row.status),
    startedAt: row.started_at,
    durationMs: Number(row.duration_ms) || 0,
    events: parseEvents(row.events_json)
  }
}

/**
 * 保存（首次插入 / 后续更新）一轮运行记录。
 * 以 message_id 唯一索引保证同一轮只保留一条记录。
 */
export function saveAgentRun(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  input: AgentRunSaveInput
): void {
  // 当前时间
  const now = new Date().toISOString()
  // 序列化事件
  const eventsJson = serializeEvents(input.events)
  // 先查是否已有同 message_id 记录
  const existing = db
    .prepare(
      `SELECT id FROM agent_runs
       WHERE message_id = ? AND tenant_id = ? AND user_id = ?`
    )
    .get(input.messageId, scope.tenantId, scope.userId) as { id: string } | undefined
  if (existing) {
    // 更新已有记录
    db.prepare(
      `UPDATE agent_runs
       SET status = ?, started_at = ?, duration_ms = ?, events_json = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    ).run(
      input.status,
      input.startedAt,
      Math.max(0, Math.round(input.durationMs)),
      eventsJson,
      now,
      existing.id,
      scope.tenantId,
      scope.userId
    )
    return
  }
  // 首次插入
  db.prepare(
    `INSERT INTO agent_runs
     (id, tenant_id, user_id, conversation_id, message_id, status, started_at, duration_ms, events_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    randomUUID(),
    scope.tenantId,
    scope.userId,
    input.conversationId,
    input.messageId,
    input.status,
    input.startedAt,
    Math.max(0, Math.round(input.durationMs)),
    eventsJson,
    now,
    now
  )
}

/** 按会话读取全部运行记录，按创建时间正序。 */
export function listAgentRuns(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  conversationId: string
): AgentRunRecordView[] {
  // 强制租户与用户过滤
  const rows = db
    .prepare(
      `SELECT id, tenant_id, user_id, conversation_id, message_id, status, started_at,
              duration_ms, events_json, created_at, updated_at
       FROM agent_runs
       WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?
       ORDER BY created_at ASC, rowid ASC`
    )
    .all(conversationId, scope.tenantId, scope.userId) as unknown as AgentRunRow[]
  // 逐行转视图
  return rows.map(toView)
}