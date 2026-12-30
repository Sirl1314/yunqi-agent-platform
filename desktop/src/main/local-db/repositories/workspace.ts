/**
 * 工作区仓储（阶段 5F）：
 * - 会话绑定的工作区根目录（conversations.workspace_path）；
 * - 工作区外路径的「始终允许」授权（workspace_grants）；
 * - 越界授权审计记录（workspace_audit）。
 * 所有读写强制带 tenant_id + user_id + conversation_id，跨账号/跨会话互相隔离。
 */
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isPathWithin, normalizePathForCompare } from '../../security/workspace-paths'

/** 工作区作用域：租户 + 用户 + 会话。 */
export interface WorkspaceScope {
  // 所属租户
  tenantId: string
  // 所属用户
  userId: string
  // 所属会话
  conversationId: string
}

/** 工作区「始终允许」授权记录。 */
export interface WorkspaceGrantRecord {
  // 授权记录主键
  id: string
  // 被授权的绝对路径（目录授权覆盖其子目录，文件授权精确匹配）
  path: string
  // 授权时间
  createdAt: string
}

/** 越界授权结论：允许一次 / 始终允许 / 拒绝 / 全部允许模式自动授权 / 阶段16B策略审计放行 / 阶段16C Hook 审计 / 阶段16D 子 Agent 改动合并审批。 */
export type WorkspaceDecisionKind =
  | 'allow_once'
  | 'always'
  | 'deny'
  | 'allow_all'
  | 'policy_audit'
  | 'hook_audit'
  | 'subagent_merge'

/** 写入越界授权审计的入参。 */
export interface WorkspaceAuditInput {
  // 模型生成的工具调用 ID
  callId: string
  // 工具名称
  toolName: string
  // 被请求访问的目标绝对路径
  targetPath: string
  // 用户或策略的最终结论
  decision: WorkspaceDecisionKind
  // 补充说明（例如权限策略拒绝原因）
  detail?: string
}

/** 越界授权审计记录。 */
export interface WorkspaceAuditRecord {
  // 审计记录主键
  id: string
  // 工具调用 ID
  callId: string
  // 工具名称
  toolName: string
  // 目标绝对路径
  targetPath: string
  // 结论
  decision: string
  // 补充说明
  detail: string
  // 记录时间
  createdAt: string
}

/** 数据库里的授权行结构。 */
interface GrantRow {
  // 记录主键
  id: string
  // 被授权路径
  path: string
  // 授权时间
  created_at: string
}

/** 数据库里的审计行结构。 */
interface AuditRow {
  // 记录主键
  id: string
  // 调用 ID
  call_id: string
  // 工具名
  tool_name: string
  // 目标路径
  target_path: string
  // 结论
  decision: string
  // 补充说明
  detail: string
  // 记录时间
  created_at: string
}

/** 会话的工作区绑定信息：所属项目与自定义工作区路径。 */
export interface ConversationWorkspaceBinding {
  // 所属项目 ID（空串表示普通会话）
  projectId: string
  // 会话自定义工作区路径（空串表示未绑定）
  workspacePath: string
}

/** 读取本账号会话的工作区绑定；会话不存在或不属于当前账号返回 null。 */
export function getConversationWorkspaceBinding(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  conversationId: string
): ConversationWorkspaceBinding | null {
  // 强制带租户与用户条件查询，防止读到别人的会话配置
  const row = db
    .prepare(
      `SELECT project_id, workspace_path FROM conversations WHERE id = ? AND tenant_id = ? AND user_id = ?`
    )
    .get(conversationId, tenantId, userId) as unknown as
    | { project_id?: string; workspace_path?: string }
    | undefined
  // 查不到说明会话不存在或越权
  if (!row) return null
  // 老数据缺失字段时兜底空串
  return {
    projectId: String(row.project_id ?? ''),
    workspacePath: String(row.workspace_path ?? '')
  }
}

/** 读取本账号会话绑定的工作区根目录；会话不存在或不属于当前账号返回 null，未绑定返回空串。 */
export function getConversationWorkspacePath(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  conversationId: string
): string | null {
  // 复用绑定查询读取 workspace_path
  const binding = getConversationWorkspaceBinding(db, tenantId, userId, conversationId)
  // 会话不存在或越权
  if (!binding) return null
  // 返回自定义工作区路径（空串表示未绑定）
  return binding.workspacePath
}

/** 更新本账号会话绑定的工作区根目录；会话不存在或不属于当前账号返回 false。 */
export function setConversationWorkspacePath(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  conversationId: string,
  path: string
): boolean {
  // 带归属条件更新，防止改到别人的会话
  const result = db
    .prepare(
      `UPDATE conversations SET workspace_path = ? WHERE id = ? AND tenant_id = ? AND user_id = ?`
    )
    .run(path, conversationId, tenantId, userId)
  // 影响行数大于 0 表示更新成功
  return Number(result.changes) > 0
}

/** 列出当前会话的全部「始终允许」授权，按路径长度倒序方便优先匹配更具体的授权。 */
export function listWorkspaceGrants(
  db: DatabaseSync,
  scope: WorkspaceScope
): WorkspaceGrantRecord[] {
  // 按作用域查询授权记录
  const rows = db
    .prepare(
      `SELECT id, path, created_at FROM workspace_grants
       WHERE tenant_id = ? AND user_id = ? AND conversation_id = ?
       ORDER BY length(path) DESC, created_at ASC`
    )
    .all(scope.tenantId, scope.userId, scope.conversationId) as unknown as GrantRow[]
  // 映射成对外结构
  return rows.map((row) => ({ id: row.id, path: row.path, createdAt: row.created_at }))
}

/** 新增一条「始终允许」授权（重复路径幂等返回已有记录）。 */
export function addWorkspaceGrant(
  db: DatabaseSync,
  scope: WorkspaceScope,
  targetPath: string
): WorkspaceGrantRecord {
  // 统一解析为绝对路径，避免同一路径不同写法重复授权
  const normalized = normalizeGrantPath(targetPath)
  // 幂等插入，唯一索引冲突时忽略
  db.prepare(
    `INSERT OR IGNORE INTO workspace_grants (id, tenant_id, user_id, conversation_id, path, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    randomUUID(),
    scope.tenantId,
    scope.userId,
    scope.conversationId,
    normalized,
    new Date().toISOString()
  )
  // 读回实际记录（可能是刚插入的，也可能是早已存在的）
  const row = db
    .prepare(
      `SELECT id, path, created_at FROM workspace_grants
       WHERE tenant_id = ? AND user_id = ? AND conversation_id = ? AND path = ?`
    )
    .get(scope.tenantId, scope.userId, scope.conversationId, normalized) as unknown as GrantRow
  // 返回授权记录
  return { id: row.id, path: row.path, createdAt: row.created_at }
}

/** 查找能覆盖目标绝对路径的授权：目录授权覆盖子目录，文件授权精确匹配；没有返回 null。 */
export function findWorkspaceGrant(
  db: DatabaseSync,
  scope: WorkspaceScope,
  absPath: string
): WorkspaceGrantRecord | null {
  // 读取全部授权（已按路径长度倒序）
  const grants = listWorkspaceGrants(db, scope)
  // 目标路径归一化用于比较
  const normalizedTarget = normalizePathForCompare(absPath)
  // 逐条检查是否覆盖目标
  for (const grant of grants) {
    // 授权路径等于目标或在目标上级目录都算命中
    if (isPathWithin(grant.path, normalizedTarget)) return grant
  }
  // 没有匹配的授权
  return null
}

/** 删除当前会话的一条授权；不存在或不属于当前作用域返回 false。 */
export function deleteWorkspaceGrant(
  db: DatabaseSync,
  scope: WorkspaceScope,
  id: string
): boolean {
  // 带作用域条件删除
  const result = db
    .prepare(
      `DELETE FROM workspace_grants WHERE id = ? AND tenant_id = ? AND user_id = ? AND conversation_id = ?`
    )
    .run(id, scope.tenantId, scope.userId, scope.conversationId)
  // 影响行数大于 0 表示删除成功
  return Number(result.changes) > 0
}

/** 写入一条越界授权审计记录，返回记录 ID。 */
export function addWorkspaceAudit(
  db: DatabaseSync,
  scope: WorkspaceScope,
  input: WorkspaceAuditInput
): string {
  // 生成审计记录主键
  const id = randomUUID()
  // 写入审计表
  db.prepare(
    `INSERT INTO workspace_audit
     (id, tenant_id, user_id, conversation_id, call_id, tool_name, target_path, decision, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    scope.tenantId,
    scope.userId,
    scope.conversationId,
    input.callId,
    input.toolName,
    normalizeGrantPath(input.targetPath),
    input.decision,
    (input.detail ?? '').slice(0, 1000),
    new Date().toISOString()
  )
  // 返回主键
  return id
}

/** 按时间倒序列出当前会话的越界授权审计记录（用于排查与后续审计页面）。 */
export function listWorkspaceAudits(
  db: DatabaseSync,
  scope: WorkspaceScope,
  limit = 100
): WorkspaceAuditRecord[] {
  // 限制单次返回条数，避免列表过长
  const safeLimit = Math.min(Math.max(Math.round(limit), 1), 500)
  // 按作用域倒序查询
  const rows = db
    .prepare(
      `SELECT id, call_id, tool_name, target_path, decision, detail, created_at
       FROM workspace_audit
       WHERE tenant_id = ? AND user_id = ? AND conversation_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`
    )
    .all(scope.tenantId, scope.userId, scope.conversationId, safeLimit) as unknown as AuditRow[]
  // 映射成对外结构
  return rows.map((row) => ({
    id: row.id,
    callId: row.call_id,
    toolName: row.tool_name,
    targetPath: row.target_path,
    decision: row.decision,
    detail: row.detail,
    createdAt: row.created_at
  }))
}

/** 把授权路径规范为绝对路径字符串（去首尾空白，解析 . 与 ..）。 */
function normalizeGrantPath(input: string): string {
  // 去掉首尾空白
  const trimmed = input.trim()
  // 空路径原样返回，由调用方校验
  if (!trimmed) return ''
  // 解析为绝对路径并保留原始大小写，便于界面展示
  return resolve(trimmed)
}