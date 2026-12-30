/**
 * 子 Agent 会话运行记录仓储（阶段 20B）：
 * - 每次前台/后台子 Agent 运行都落一条记录，记录 ID 即子 Agent 会话 ID（session_id）；
 * - 支持携带历史继续（对齐 Claude Agent SDK resume）：下一次派发传 session_id，加载同一子 Agent 的消息历史；
 * - 后台任务结论按「消费一次」模式注入主对话，注入后置 consumed 标记；
 * - 所有读写强制按 tenant_id + user_id + conversation_id 隔离，防跨账号/跨会话串数据。
 */
import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'

/** 子 Agent 记录作用域。 */
export interface SubagentRunScope {
  // 租户 ID
  tenantId: string
  // 用户 ID
  userId: string
  // 会话 ID
  conversationId: string
}

/** 子 Agent 运行状态。 */
export type SubagentRunStatus = 'running' | 'completed' | 'failed' | 'interrupted'

/** 子 Agent 运行记录视图。 */
export interface SubagentRunView {
  // 子 Agent 会话 ID（可继续派发）
  id: string
  // 子 Agent 定义名（空为默认只读）
  agent: string
  // 运行模式：foreground / background
  runMode: string
  // 状态
  status: SubagentRunStatus
  // 任务摘要（截断后的任务正文）
  taskSummary: string
  // 最终结论（失败时为错误信息）
  result: string
  // 消息历史（可继续派发时使用）
  messages: unknown[]
  // 工具调用次数
  toolCount: number
  // 后台结论是否已注入主对话
  consumed: boolean
  // 创建/更新时间
  createdAt: string
  updatedAt: string
}

/** 数据库行结构。 */
interface SubagentRunRow {
  // 记录 ID
  id: string
  // 子 Agent 定义名
  agent: string
  // 运行模式
  run_mode: string
  // 状态
  status: string
  // 任务摘要
  task_summary: string
  // 结论
  result: string
  // 消息 JSON
  messages_json: string
  // 工具调用次数
  tool_count: number
  // 是否已消费
  consumed: number
  // 时间
  created_at: string
  updated_at: string
}

/** 解析消息 JSON，失败返回空数组。 */
function parseMessages(json: string): unknown[] {
  // 尝试解析
  try {
    const parsed = JSON.parse(json || '[]')
    // 合法数组才返回
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/** 按条数与总字符上限裁剪消息历史，保留最近的消息（有界持久化，防止历史无限膨胀）。 */
export function trimSubagentMessages(messages: unknown[]): unknown[] {
  // 先按条数从最旧裁剪
  const maxMessages = AGENT_RUNTIME_LIMITS.subagentSessionMaxMessages
  const trimmed: unknown[] = messages.length > maxMessages ? messages.slice(messages.length - maxMessages) : [...messages]
  // 计算总字符数
  const totalChars = trimmed.reduce<number>((sum, item) => sum + JSON.stringify(item ?? '').length, 0)
  // 未超字符上限直接返回
  if (totalChars <= AGENT_RUNTIME_LIMITS.subagentSessionMaxChars) return trimmed
  // 超限时按「保留最近消息且总字符不超限」逐步裁剪
  const result: unknown[] = []
  let chars = 0
  // 从最旧到最新尝试装入
  for (let index = trimmed.length - 1; index >= 0; index -= 1) {
    // 当前消息序列化长度
    const size = JSON.stringify(trimmed[index] ?? '').length
    // 超过剩余预算且已有内容时停止
    if (chars + size > AGENT_RUNTIME_LIMITS.subagentSessionMaxChars && result.length > 0) break
    // 装入
    result.unshift(trimmed[index])
    chars += size
  }
  // 返回裁剪结果
  return result
}

/** 创建子 Agent 运行记录（status 默认 running）。 */
export function createSubagentRun(
  db: DatabaseSync,
  scope: SubagentRunScope,
  input: {
    // 子 Agent 定义名
    agent?: string
    // 运行模式
    runMode?: 'foreground' | 'background'
    // 任务摘要
    taskSummary?: string
  }
): SubagentRunView {
  // 生成记录 ID（同时是子 Agent 会话 ID）
  const id = randomUUID()
  // 当前时间
  const now = new Date().toISOString()
  // 插入记录
  db.prepare(
    `INSERT INTO agent_subagent_runs
       (id, tenant_id, user_id, conversation_id, agent, run_mode, status, task_summary, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)`
  ).run(
    id,
    scope.tenantId,
    scope.userId,
    scope.conversationId,
    (input.agent || '').trim().slice(0, 80),
    input.runMode === 'background' ? 'background' : 'foreground',
    (input.taskSummary || '').trim().slice(0, 500),
    now,
    now
  )
  // 返回视图
  return {
    id,
    agent: (input.agent || '').trim().slice(0, 80),
    runMode: input.runMode === 'background' ? 'background' : 'foreground',
    status: 'running',
    taskSummary: (input.taskSummary || '').trim().slice(0, 500),
    result: '',
    messages: [],
    toolCount: 0,
    consumed: false,
    createdAt: now,
    updatedAt: now
  }
}

/** 更新子 Agent 运行记录（只允许更新自己作用域内的记录）。 */
export function updateSubagentRun(
  db: DatabaseSync,
  scope: SubagentRunScope,
  runId: string,
  patch: {
    // 状态
    status?: SubagentRunStatus
    // 结论
    result?: string
    // 消息历史
    messages?: unknown[]
    // 工具调用次数
    toolCount?: number
    // 任务摘要
    taskSummary?: string
  }
): void {
  // 空 ID 不更新
  if (!runId) return
  // 当前时间
  const now = new Date().toISOString()
  // 读取现有行做作用域校验
  const existing = db
    .prepare(
      `SELECT id FROM agent_subagent_runs WHERE id = ? AND tenant_id = ? AND user_id = ? AND conversation_id = ?`
    )
    .get(runId, scope.tenantId, scope.userId, scope.conversationId) as unknown as { id: string } | undefined
  // 非本作用域直接忽略
  if (!existing) return
  // 逐字段组装更新（避免整体覆盖丢字段）
  if (patch.status) {
    db.prepare('UPDATE agent_subagent_runs SET status = ?, updated_at = ? WHERE id = ?').run(patch.status, now, runId)
  }
  if (typeof patch.result === 'string') {
    db.prepare('UPDATE agent_subagent_runs SET result = ?, updated_at = ? WHERE id = ?').run(patch.result, now, runId)
  }
  if (Array.isArray(patch.messages)) {
    // 有界裁剪后序列化落库
    const trimmed = trimSubagentMessages(patch.messages)
    let json = '[]'
    try {
      json = JSON.stringify(trimmed)
    } catch {
      json = '[]'
    }
    db.prepare('UPDATE agent_subagent_runs SET messages_json = ?, updated_at = ? WHERE id = ?').run(json, now, runId)
  }
  if (typeof patch.toolCount === 'number') {
    db.prepare('UPDATE agent_subagent_runs SET tool_count = ?, updated_at = ? WHERE id = ?').run(
      Math.max(0, Math.floor(patch.toolCount)),
      now,
      runId
    )
  }
  if (typeof patch.taskSummary === 'string') {
    db.prepare('UPDATE agent_subagent_runs SET task_summary = ?, updated_at = ? WHERE id = ?').run(
      patch.taskSummary.slice(0, 500),
      now,
      runId
    )
  }
}

/** 按 ID 读取子 Agent 运行记录（强制作用域隔离）；不存在返回 null。 */
export function getSubagentRun(db: DatabaseSync, scope: SubagentRunScope, runId: string): SubagentRunView | null {
  // 空 ID 返回 null
  if (!runId) return null
  // 强制同租户同用户同会话查询
  const row = db
    .prepare(
      `SELECT id, agent, run_mode, status, task_summary, result, messages_json, tool_count, consumed, created_at, updated_at
       FROM agent_subagent_runs
       WHERE id = ? AND tenant_id = ? AND user_id = ? AND conversation_id = ?`
    )
    .get(runId, scope.tenantId, scope.userId, scope.conversationId) as unknown as SubagentRunRow | undefined
  // 不存在返回 null
  if (!row) return null
  // 映射视图
  return {
    id: row.id,
    agent: row.agent || '',
    runMode: row.run_mode === 'background' ? 'background' : 'foreground',
    status: row.status as SubagentRunStatus,
    taskSummary: row.task_summary || '',
    result: row.result || '',
    messages: parseMessages(row.messages_json),
    toolCount: Number(row.tool_count) || 0,
    consumed: row.consumed === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

/** 列出指定会话的子 Agent 运行记录（默认按创建时间倒序，可选状态过滤）。 */
export function listSubagentRuns(
  db: DatabaseSync,
  scope: SubagentRunScope,
  options?: { statuses?: SubagentRunStatus[]; limit?: number }
): SubagentRunView[] {
  // 条数收敛到 1~100
  const safeLimit = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 50)))
  // 状态过滤列表
  const statuses = (options?.statuses ?? []).filter((item) => ['running', 'completed', 'failed', 'interrupted'].includes(item))
  // 有无状态过滤走不同 SQL
  const rows = statuses.length
    ? (db
        .prepare(
          `SELECT id, agent, run_mode, status, task_summary, result, messages_json, tool_count, consumed, created_at, updated_at
           FROM agent_subagent_runs
           WHERE tenant_id = ? AND user_id = ? AND conversation_id = ?
             AND status IN (${statuses.map(() => '?').join(',')})
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`
        )
        .all(scope.tenantId, scope.userId, scope.conversationId, ...statuses, safeLimit) as unknown as SubagentRunRow[])
    : (db
        .prepare(
          `SELECT id, agent, run_mode, status, task_summary, result, messages_json, tool_count, consumed, created_at, updated_at
           FROM agent_subagent_runs
           WHERE tenant_id = ? AND user_id = ? AND conversation_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`
        )
        .all(scope.tenantId, scope.userId, scope.conversationId, safeLimit) as unknown as SubagentRunRow[])
  // 映射视图
  return rows.map((row) => ({
    id: row.id,
    agent: row.agent || '',
    runMode: row.run_mode === 'background' ? 'background' : 'foreground',
    status: row.status as SubagentRunStatus,
    taskSummary: row.task_summary || '',
    result: row.result || '',
    messages: parseMessages(row.messages_json),
    toolCount: Number(row.tool_count) || 0,
    consumed: row.consumed === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }))
}

/**
 * 取出该会话「已完成但未消费」的后台子 Agent 结论并标记已消费（一次性注入）：
 * - 按完成时间顺序返回，保证多次派发时注入顺序稳定；
 * - 每条结论截断到共享配置上限，防止污染主对话上下文。
 */
export function consumeBackgroundResults(db: DatabaseSync, scope: SubagentRunScope): string[] {
  // 查询未消费的后台完成记录
  const rows = db
    .prepare(
      `SELECT id, result FROM agent_subagent_runs
       WHERE tenant_id = ? AND user_id = ? AND conversation_id = ?
         AND run_mode = 'background' AND consumed = 0 AND status IN ('completed', 'failed')
       ORDER BY updated_at ASC, rowid ASC
       LIMIT 20`
    )
    .all(scope.tenantId, scope.userId, scope.conversationId) as unknown as Array<{ id: string; result: string }>
  // 结果列表
  const results: string[] = []
  // 当前时间
  const now = new Date().toISOString()
  // 逐条截断并标记已消费
  for (const row of rows) {
    // 空结论也标记消费，避免反复取
    db.prepare('UPDATE agent_subagent_runs SET consumed = 1, updated_at = ? WHERE id = ?').run(now, row.id)
    // 空结论不注入
    const text = (row.result || '').trim()
    if (!text) continue
    // 截断到共享配置上限
    results.push(
      text.length > AGENT_RUNTIME_LIMITS.subagentBackgroundResultChars
        ? `${text.slice(0, AGENT_RUNTIME_LIMITS.subagentBackgroundResultChars)}…（结论过长已截断）`
        : text
    )
  }
  // 返回待注入结论
  return results
}

/** 统计指定作用域内处于指定状态的运行记录数（用于并发上限校验与状态条）。 */
export function countSubagentRuns(
  db: DatabaseSync,
  scope: SubagentRunScope,
  statuses: SubagentRunStatus[]
): number {
  // 空状态列表返回 0
  if (statuses.length === 0) return 0
  // 拼接占位符查询计数
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM agent_subagent_runs
       WHERE tenant_id = ? AND user_id = ? AND conversation_id = ? AND status IN (${statuses.map(() => '?').join(',')})`
    )
    .get(scope.tenantId, scope.userId, scope.conversationId, ...statuses) as unknown as { cnt: number } | undefined
  // 返回计数
  return Number(row?.cnt) || 0
}

/** 应用启动或退出时，把作用域内所有 running 记录标记为 interrupted（重启不自动续跑，对齐文档边界）。 */
export function markRunningSubagentRunsInterrupted(db: DatabaseSync, scope: SubagentRunScope): number {
  // 当前时间
  const now = new Date().toISOString()
  // 批量更新并返回受影响行数
  const result = db
    .prepare(
      `UPDATE agent_subagent_runs SET status = 'interrupted', updated_at = ?
       WHERE tenant_id = ? AND user_id = ? AND conversation_id = ? AND status = 'running'`
    )
    .run(now, scope.tenantId, scope.userId, scope.conversationId)
  // 返回受影响行数
  return Number(result.changes) || 0
}

/** 应用启动时，把全库所有 running 记录标记为 interrupted（进程崩溃/强杀恢复）。 */
export function markAllRunningSubagentRunsInterrupted(db: DatabaseSync): number {
  // 当前时间
  const now = new Date().toISOString()
  // 全库批量更新
  const result = db
    .prepare(`UPDATE agent_subagent_runs SET status = 'interrupted', updated_at = ? WHERE status = 'running'`)
    .run(now)
  // 返回受影响行数
  return Number(result.changes) || 0
}
