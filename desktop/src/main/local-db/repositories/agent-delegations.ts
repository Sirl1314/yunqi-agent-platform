/**
 * 专家委派记录仓储（阶段 33）：
 * 记录 Lead 每次把子任务交给隔离专家执行的开始/结束状态与结构化报告，
 * 用于时间线“专家协作”卡片还原、中断恢复与审计；全部按 tenant_id + user_id 隔离。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AgentDelegationView } from '@shared/models'

/** 数据库中的委派记录行（snake_case）。 */
interface DelegationRow {
  // 主键
  id: string
  // 会话 ID
  conversation_id: string
  // 父运行 ID（助手消息 ID）
  parent_run_id: string
  // 消息 ID
  message_id: string
  // 专家 ID
  agent_id: string
  // 专家名称
  agent_name: string
  // 子任务说明
  task: string
  // 上下文 JSON
  context_json: string
  // 状态
  status: string
  // 报告 JSON
  report_json: string
  // 错误原因
  error: string
  // 委派深度
  depth: number
  // 开始时间
  started_at: string
  // 结束时间
  finished_at: string
  // token 用量 JSON
  token_usage_json: string
  // traceId
  trace_id: string
}

/** 创建委派记录的入参。 */
export interface CreateDelegationInput {
  // 会话 ID
  conversationId: string
  // 父运行 ID
  parentRunId?: string
  // 消息 ID
  messageId?: string
  // 专家 ID
  agentId: string
  // 专家名称
  agentName: string
  // 子任务说明
  task: string
  // 上下文对象（可选）
  context?: Record<string, unknown>
  // 委派深度
  depth?: number
  // 链路 traceId
  traceId?: string
}

/** 结束委派记录的入参。 */
export interface FinishDelegationInput {
  // 终态：completed / failed / timeout / cancelled / interrupted
  status: 'completed' | 'failed' | 'timeout' | 'cancelled' | 'interrupted'
  // 结构化报告对象（成功时必填）
  report?: unknown
  // 错误原因
  error?: string
  // token 用量对象
  tokenUsage?: Record<string, unknown>
}

/** 把数据库行转成共享视图。 */
function toDelegationView(row: DelegationRow): AgentDelegationView {
  // 字段逐一映射
  return {
    id: row.id,
    conversationId: row.conversation_id,
    parentRunId: row.parent_run_id ?? '',
    messageId: row.message_id ?? '',
    agentId: row.agent_id ?? '',
    agentName: row.agent_name ?? '',
    task: row.task ?? '',
    status: row.status,
    reportJson: row.report_json ?? '{}',
    error: row.error ?? '',
    depth: Number(row.depth) || 1,
    startedAt: row.started_at ?? '',
    finishedAt: row.finished_at ?? '',
    tokenUsageJson: row.token_usage_json ?? '{}',
    traceId: row.trace_id ?? ''
  }
}

/** 写入一条 running 状态的委派记录并返回 ID。 */
export function createDelegationRecord(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  input: CreateDelegationInput
): string {
  // 生成委派 ID
  const id = randomUUID()
  // 当前时间
  const now = new Date().toISOString()
  // 插入记录
  db.prepare(
    `INSERT INTO agent_delegations (
       id, tenant_id, user_id, conversation_id, parent_run_id, message_id, agent_id, agent_name,
       task, context_json, status, report_json, error, depth, started_at, finished_at, token_usage_json, trace_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', '{}', '', ?, ?, '', '{}', ?)`
  ).run(
    id,
    // 租户隔离
    scope.tenantId,
    // 用户隔离
    scope.userId,
    input.conversationId,
    input.parentRunId ?? '',
    input.messageId ?? '',
    input.agentId,
    input.agentName,
    input.task.slice(0, 4000),
    JSON.stringify(input.context ?? {}),
    Math.max(1, Math.round(input.depth ?? 1)),
    now,
    input.traceId ?? ''
  )
  // 返回记录 ID
  return id
}

/** 更新委派终态（报告/错误/用量/结束时间），强制租户 + 用户隔离。 */
export function finishDelegationRecord(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  id: string,
  input: FinishDelegationInput
): void {
  // 只更新属于当前账号的记录
  db.prepare(
    `UPDATE agent_delegations
     SET status = ?, report_json = ?, error = ?, finished_at = ?, token_usage_json = ?
     WHERE id = ? AND tenant_id = ? AND user_id = ?`
  ).run(
    input.status,
    JSON.stringify(input.report ?? {}),
    (input.error ?? '').slice(0, 1000),
    new Date().toISOString(),
    JSON.stringify(input.tokenUsage ?? {}),
    id,
    scope.tenantId,
    scope.userId
  )
}

/** 列出当前账号最近的委派记录（可按会话过滤），按开始时间倒序。 */
export function listDelegations(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  options: { conversationId?: string; limit?: number } = {}
): AgentDelegationView[] {
  // 限制返回条数
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 200)
  // 可选会话过滤
  const conversationId = (options.conversationId ?? '').trim()
  // 按是否带会话条件选择 SQL
  const sql = conversationId
    ? `SELECT id, conversation_id, parent_run_id, message_id, agent_id, agent_name, task, context_json, status,
              report_json, error, depth, started_at, finished_at, token_usage_json, trace_id
       FROM agent_delegations
       WHERE tenant_id = ? AND user_id = ? AND conversation_id = ?
       ORDER BY started_at DESC, rowid DESC LIMIT ?`
    : `SELECT id, conversation_id, parent_run_id, message_id, agent_id, agent_name, task, context_json, status,
              report_json, error, depth, started_at, finished_at, token_usage_json, trace_id
       FROM agent_delegations
       WHERE tenant_id = ? AND user_id = ?
       ORDER BY started_at DESC, rowid DESC LIMIT ?`
  // 执行查询
  const rows = (conversationId
    ? db.prepare(sql).all(scope.tenantId, scope.userId, conversationId, limit)
    : db.prepare(sql).all(scope.tenantId, scope.userId, limit)) as unknown as DelegationRow[]
  // 映射为共享视图
  return rows.map(toDelegationView)
}

/** 应用启动/恢复时把残留 running 委派标记为 interrupted，避免界面一直转圈。 */
export function markInterruptedDelegations(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  conversationId?: string
): number {
  // 当前时间
  const now = new Date().toISOString()
  // 有会话条件时只清理该会话，否则清理该账号全部残留
  const result = conversationId
    ? db
        .prepare(
          `UPDATE agent_delegations SET status = 'interrupted', finished_at = ?, error = '任务中断，未完成'
           WHERE status = 'running' AND tenant_id = ? AND user_id = ? AND conversation_id = ?`
        )
        .run(now, scope.tenantId, scope.userId, conversationId)
    : db
        .prepare(
          `UPDATE agent_delegations SET status = 'interrupted', finished_at = ?, error = '任务中断，未完成'
           WHERE status = 'running' AND tenant_id = ? AND user_id = ?`
        )
        .run(now, scope.tenantId, scope.userId)
  // 返回受影响行数
  return Number(result.changes) || 0
}