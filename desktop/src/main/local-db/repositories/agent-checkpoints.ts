/**
 * 主循环检查点仓储（阶段 14C；阶段 21K 扩展多版本历史）：
 * - 每完成一轮工具调用就把下一轮模型所需的完整消息数组写入本地库（`agent_checkpoints` 只留最新一份）；
 * - 同时追加一条历史版本到 `agent_checkpoint_versions`，保留最近 N 版，支持回滚到更早的工具轮次续跑；
 * - 中断、超时或上游故障后，用户可在原会话点击“继续执行”从下一步续跑，不必重做已成功工具；
 * - 所有读写强制按 tenant_id + user_id 隔离，正常完成后清除检查点（含历史版本）。
 */
import type { DatabaseSync } from 'node:sqlite'
// 阶段 21K：检查点保留版本数来自共享运行时配置，不在仓储里写死
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'

/** 检查点作用域。 */
export interface CheckpointScope {
  // 租户 ID
  tenantId: string
  // 用户 ID
  userId: string
}

/** 检查点视图。 */
export interface AgentCheckpointView {
  // 会话 ID
  conversationId: string
  // 运行 ID
  runId: string
  // 助手消息 ID
  messageId: string
  // 已完成轮次，下一次从该轮继续
  step: number
  // 下一轮直接传给模型的完整消息数组
  messages: unknown[]
  // 最后更新时间
  updatedAt: string
}

/** 阶段 21K：检查点历史版本摘要（不含消息正文，供恢复点选择器展示）。 */
export interface AgentCheckpointVersionSummary {
  // 版本自增 ID，续跑时作为 resumeCheckpointId 传回主进程
  id: number
  // 该版本已完成轮次
  step: number
  // 所属运行 ID
  runId: string
  // 版本创建时间
  createdAt: string
}

/** 阶段 21K：历史版本表行结构。 */
interface CheckpointVersionRow {
  // 版本自增 ID
  id: number
  // 会话 ID
  conversation_id: string
  // 运行 ID
  run_id: string
  // 助手消息 ID
  message_id: string
  // 已完成步数
  step: number
  // 消息 JSON
  messages_json: string
  // 创建时间
  created_at: string
}

/** 数据库行结构。 */
interface CheckpointRow {
  // 会话 ID
  conversation_id: string
  // 运行 ID
  run_id: string
  // 消息 ID
  message_id: string
  // 已完成步数
  step: number
  // 消息 JSON
  messages_json: string
  // 更新时间
  updated_at: string
}

/** 保存或覆盖当前会话检查点。 */
export function saveAgentCheckpoint(
  db: DatabaseSync,
  scope: CheckpointScope,
  input: {
    // 会话 ID
    conversationId: string
    // 运行 ID
    runId: string
    // 助手消息 ID
    messageId: string
    // 已完成步数
    step: number
    // 下一轮消息数组
    messages: unknown[]
  }
): void {
  // 会话 ID 去空白
  const conversationId = (input.conversationId || '').trim()
  // 无会话 ID 不保存
  if (!conversationId) return
  // 序列化消息数组，序列化失败直接跳过检查点保存
  let messagesJson = '[]'
  try {
    messagesJson = JSON.stringify(input.messages ?? [])
  } catch {
    return
  }
  // 当前时间
  const now = new Date().toISOString()
  // 收敛后的已完成步数
  const safeStep = Math.max(0, Math.floor(input.step || 0))
  // 写入或覆盖（同一会话只保留最新检查点）
  db.prepare(
    `INSERT INTO agent_checkpoints (conversation_id, tenant_id, user_id, run_id, message_id, step, messages_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(conversation_id) DO UPDATE SET
       run_id = excluded.run_id,
       message_id = excluded.message_id,
       step = excluded.step,
       messages_json = excluded.messages_json,
       updated_at = excluded.updated_at
     WHERE agent_checkpoints.tenant_id = excluded.tenant_id AND agent_checkpoints.user_id = excluded.user_id`
  ).run(
    conversationId,
    scope.tenantId,
    scope.userId,
    input.runId || '',
    input.messageId || '',
    safeStep,
    messagesJson,
    now
  )
  // 阶段 21K：追加一条历史版本（每次工具轮次完成写一份，可回滚到更早一步续跑）
  db.prepare(
    `INSERT INTO agent_checkpoint_versions
       (conversation_id, tenant_id, user_id, run_id, message_id, step, messages_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    conversationId,
    scope.tenantId,
    scope.userId,
    input.runId || '',
    input.messageId || '',
    safeStep,
    messagesJson,
    now
  )
  // 阶段 21K：只保留最近 checkpointMaxVersions 个版本，超出的按最旧优先清理
  db.prepare(
    `DELETE FROM agent_checkpoint_versions
     WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?
       AND id NOT IN (
         SELECT id FROM agent_checkpoint_versions
         WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?
         ORDER BY id DESC
         LIMIT ?
       )`
  ).run(
    conversationId,
    scope.tenantId,
    scope.userId,
    conversationId,
    scope.tenantId,
    scope.userId,
    // 版本上限来自共享配置
    AGENT_RUNTIME_LIMITS.checkpointMaxVersions
  )
}

/** 读取当前会话最新检查点；不存在或不属于当前账号返回 null。 */
export function getAgentCheckpoint(
  db: DatabaseSync,
  scope: CheckpointScope,
  conversationId: string
): AgentCheckpointView | null {
  // 会话 ID 去空白
  const id = (conversationId || '').trim()
  // 空 ID 直接返回 null
  if (!id) return null
  // 强制同租户同用户查询
  const row = db
    .prepare(
      `SELECT conversation_id, run_id, message_id, step, messages_json, updated_at
       FROM agent_checkpoints
       WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?`
    )
    .get(id, scope.tenantId, scope.userId) as unknown as CheckpointRow | undefined
  // 不存在返回 null
  if (!row) return null
  // 解析消息数组
  let messages: unknown[] = []
  try {
    const parsed = JSON.parse(row.messages_json || '[]')
    if (Array.isArray(parsed)) messages = parsed
  } catch {
    messages = []
  }
  // 没有有效消息的检查点视为不可续跑
  if (messages.length === 0) return null
  // 返回视图
  return {
    conversationId: row.conversation_id,
    runId: row.run_id,
    messageId: row.message_id,
    step: Number(row.step) || 0,
    messages,
    updatedAt: row.updated_at
  }
}

/** 清除当前会话检查点（正常完成或用户放弃续跑），同时清空全部历史版本。 */
export function clearAgentCheckpoint(db: DatabaseSync, scope: CheckpointScope, conversationId: string): void {
  // 会话 ID 去空白
  const id = (conversationId || '').trim()
  // 空 ID 不处理
  if (!id) return
  // 强制同租户同用户删除最新检查点
  db.prepare('DELETE FROM agent_checkpoints WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?').run(
    id,
    scope.tenantId,
    scope.userId
  )
  // 阶段 21K：同步清理历史版本，避免放弃后仍残留在恢复点列表
  db.prepare('DELETE FROM agent_checkpoint_versions WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?').run(
    id,
    scope.tenantId,
    scope.userId
  )
}

/** 阶段 21K：列出某会话的检查点历史版本（按 id 倒序，最新在前），供恢复点选择器展示。 */
export function listAgentCheckpointVersions(
  db: DatabaseSync,
  scope: CheckpointScope,
  conversationId: string,
  limit: number = AGENT_RUNTIME_LIMITS.checkpointMaxVersions
): AgentCheckpointVersionSummary[] {
  // 会话 ID 去空白
  const id = (conversationId || '').trim()
  // 空 ID 返回空列表
  if (!id) return []
  // 条数收敛到 1~max，防止异常入参拉爆列表
  const safeLimit = Math.max(1, Math.min(AGENT_RUNTIME_LIMITS.checkpointMaxVersions, Math.floor(limit || 1)))
  // 强制同租户同用户查询，只取摘要列不读消息正文
  const rows = db
    .prepare(
      `SELECT id, step, run_id, created_at
       FROM agent_checkpoint_versions
       WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?
       ORDER BY id DESC
       LIMIT ?`
    )
    .all(id, scope.tenantId, scope.userId, safeLimit) as unknown as Array<{
    // 版本 ID
    id: number
    // 已完成步数
    step: number
    // 运行 ID
    run_id: string
    // 创建时间
    created_at: string
  }>
  // 映射为共享摘要字段
  return rows.map((row) => ({
    id: Number(row.id) || 0,
    step: Math.max(0, Number(row.step) || 0),
    runId: row.run_id || '',
    createdAt: row.created_at || ''
  }))
}

/** 阶段 21K：读取指定历史版本检查点（用于回滚到更早一步续跑）；不存在或越权返回 null。 */
export function getAgentCheckpointVersion(
  db: DatabaseSync,
  scope: CheckpointScope,
  conversationId: string,
  versionId: number
): AgentCheckpointView | null {
  // 会话 ID 去空白
  const id = (conversationId || '').trim()
  // 版本 ID 收敛为正整数，不合法直接返回 null
  const vid = Math.floor(Number(versionId) || 0)
  // 任一关键 ID 缺失直接返回 null
  if (!id || vid <= 0) return null
  // 强制同租户同用户且属于该会话查询
  const row = db
    .prepare(
      `SELECT id, conversation_id, run_id, message_id, step, messages_json, created_at
       FROM agent_checkpoint_versions
       WHERE id = ? AND conversation_id = ? AND tenant_id = ? AND user_id = ?`
    )
    .get(vid, id, scope.tenantId, scope.userId) as unknown as CheckpointVersionRow | undefined
  // 不存在或不属于当前账号返回 null
  if (!row) return null
  // 解析消息数组
  let messages: unknown[] = []
  try {
    const parsed = JSON.parse(row.messages_json || '[]')
    if (Array.isArray(parsed)) messages = parsed
  } catch {
    messages = []
  }
  // 没有有效消息的版本视为不可续跑
  if (messages.length === 0) return null
  // 返回与最新检查点一致的视图结构
  return {
    conversationId: row.conversation_id,
    runId: row.run_id,
    messageId: row.message_id,
    step: Number(row.step) || 0,
    messages,
    updatedAt: row.created_at
  }
}

/** 列出当前账号所有未完成会话检查点（阶段 17C：应用重启后检测可恢复任务）。 */
export function listAgentCheckpoints(
  db: DatabaseSync,
  scope: CheckpointScope,
  limit = 20
): Array<{
  // 会话 ID
  conversationId: string
  // 会话标题
  title: string
  // 所属项目 ID
  projectId: string
  // 已完成步数
  step: number
  // 最近更新时间
  updatedAt: string
}> {
  // 条数收敛到 1~50
  const safeLimit = Math.max(1, Math.min(50, Math.floor(limit || 20)))
  // 联表会话标题与项目并强制按租户 + 用户过滤
  const rows = db
    .prepare(
      `SELECT c.id AS conversation_id, COALESCE(c.title, '') AS title, COALESCE(c.project_id, '') AS project_id,
              a.step, a.updated_at
       FROM agent_checkpoints a
       INNER JOIN conversations c
         ON c.id = a.conversation_id AND c.tenant_id = a.tenant_id AND c.user_id = a.user_id
       WHERE a.tenant_id = ? AND a.user_id = ?
       ORDER BY a.updated_at DESC, a.rowid DESC
       LIMIT ?`
    )
    .all(scope.tenantId, scope.userId, safeLimit) as unknown as Array<{
    conversation_id: string
    title: string
    project_id: string
    step: number
    updated_at: string
  }>
  // 映射为共享摘要字段
  return rows.map((row) => ({
    conversationId: row.conversation_id,
    title: row.title || '未命名会话',
    projectId: row.project_id || '',
    step: Math.max(0, Number(row.step) || 0),
    updatedAt: row.updated_at
  }))
}