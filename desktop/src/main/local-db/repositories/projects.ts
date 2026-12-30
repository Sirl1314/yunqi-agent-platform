/**
 * 项目仓储（阶段 5F 修订）：
 * - 项目属于某个租户下的某个用户，带项目名称与工作目录（项目下会话的 Agent 沙盒根目录）；
 * - 所有查询与写入强制带 tenant_id + user_id，跨账号互相不可见、不可改；
 * - 删除项目时把项目下的会话移回普通会话（project_id 置空、清空会话级 workspace_path），不删除聊天记录。
 */
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ProjectView } from '@shared/models'

/** 数据库里的项目行结构（snake_case）。 */
interface ProjectRow {
  // 项目主键
  id: string
  // 项目名称
  name: string
  // 项目工作目录绝对路径
  workspace_path: string
  // 项目下的会话数
  conversation_count: number
  // 创建时间
  created_at: string
  // 更新时间
  updated_at: string
}

/** 把项目行转成共享视图。 */
function toProjectView(row: ProjectRow): ProjectView {
  // 字段逐一映射，避免内部列名泄漏到渲染层
  return {
    id: row.id,
    name: row.name,
    workspacePath: row.workspace_path,
    conversationCount: Number(row.conversation_count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

/** 规范化项目名称：去首尾空白、最多 40 字，空名称抛错。 */
function normalizeProjectName(name: string | undefined): string {
  // 去空白并截断
  const next = (name ?? '').trim().slice(0, 40)
  // 空名称不允许
  if (!next) throw new Error('项目名称不能为空')
  // 返回规范名称
  return next
}

/** 规范化项目工作目录：去首尾空白并解析为绝对路径，空路径抛错。 */
function normalizeWorkspacePath(workspacePath: string | undefined): string {
  // 去空白
  const trimmed = (workspacePath ?? '').trim()
  // 空路径不允许
  if (!trimmed) throw new Error('请选择项目工作目录')
  // 返回规范绝对路径
  return resolve(trimmed)
}

/** 列出当前账号的全部项目（按更新时间倒序），并附上每个项目的会话数量。 */
export function listProjects(
  db: DatabaseSync,
  tenantId: string,
  userId: string
): ProjectView[] {
  // 子查询只统计同租户同用户的会话，避免串号
  const rows = db
    .prepare(
      `SELECT p.id, p.name, p.workspace_path, p.created_at, p.updated_at,
              (SELECT COUNT(*) FROM conversations c
               WHERE c.project_id = p.id AND c.tenant_id = p.tenant_id AND c.user_id = p.user_id) AS conversation_count
       FROM projects p
       WHERE p.tenant_id = ? AND p.user_id = ?
       ORDER BY p.updated_at DESC, p.rowid DESC`
    )
    .all(tenantId, userId) as unknown as ProjectRow[]
  // 映射成共享视图
  return rows.map(toProjectView)
}

/** 按 ID 取当前账号的项目，不存在或不属于当前账号返回 null。 */
export function getProject(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  id: string
): ProjectView | null {
  // 强制带 tenant_id + user_id 过滤
  const row = db
    .prepare(
      `SELECT p.id, p.name, p.workspace_path, p.created_at, p.updated_at,
              (SELECT COUNT(*) FROM conversations c
               WHERE c.project_id = p.id AND c.tenant_id = p.tenant_id AND c.user_id = p.user_id) AS conversation_count
       FROM projects p
       WHERE p.id = ? AND p.tenant_id = ? AND p.user_id = ?`
    )
    .get(id, tenantId, userId) as unknown as ProjectRow | undefined
  // 查不到返回 null
  return row ? toProjectView(row) : null
}

/** 新建项目并返回项目视图；名称与工作目录由调用方提前校验目录存在。 */
export function createProject(
  db: DatabaseSync,
  input: {
    tenantId: string
    userId: string
    name: string
    workspacePath: string
  }
): ProjectView {
  // 规范名称（空名称抛错）
  const name = normalizeProjectName(input.name)
  // 规范工作目录（空路径抛错）
  const workspacePath = normalizeWorkspacePath(input.workspacePath)
  // 生成项目 ID
  const id = randomUUID()
  // 当前时间 ISO 字符串
  const now = new Date().toISOString()
  // 插入项目行
  db.prepare(
    `INSERT INTO projects (id, tenant_id, user_id, name, workspace_path, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(id, input.tenantId, input.userId, name, workspacePath, now, now)
  // 返回刚创建的项目（会话数为 0）
  return { id, name, workspacePath, conversationCount: 0, createdAt: now, updatedAt: now }
}

/** 更新当前账号项目的名称或工作目录；项目不存在或不属于当前账号返回 null。 */
export function updateProject(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  id: string,
  input: { name?: string; workspacePath?: string }
): ProjectView | null {
  // 先查归属
  const existing = getProject(db, tenantId, userId, id)
  // 不存在或越权
  if (!existing) return null
  // 名称未传时沿用旧值，传了则重新校验
  const nextName = input.name === undefined ? existing.name : normalizeProjectName(input.name)
  // 工作目录未传时沿用旧值，传了则重新校验
  const nextWorkspacePath =
    input.workspacePath === undefined
      ? existing.workspacePath
      : normalizeWorkspacePath(input.workspacePath)
  // 更新时间
  const now = new Date().toISOString()
  // 带 tenant_id + user_id 条件更新
  db.prepare(
    `UPDATE projects SET name = ?, workspace_path = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ? AND user_id = ?`
  ).run(nextName, nextWorkspacePath, now, id, tenantId, userId)
  // 返回更新后的项目
  return getProject(db, tenantId, userId, id)
}

/**
 * 删除当前账号的项目；项目不存在或不属于当前账号返回 false。
 * 项目下的会话不删除，改为普通会话（project_id 置空、清空会话级 workspace_path 以回退到各自默认工作区）；
 * 绑定该项目的定时任务解绑为账号级任务，项目级长期记忆降级为账号级记忆，避免留下悬挂引用。
 */
export function deleteProject(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  id: string
): boolean {
  // 先确认项目归属，避免删到别人的项目或误改别人的会话
  const owned = getProject(db, tenantId, userId, id)
  // 不存在或越权
  if (!owned) return false
  // 事务内先迁移关联数据再删项目，保证不留下悬挂的 project_id
  db.exec('BEGIN')
  try {
    // 项目内会话移回普通会话，并清空会话级工作区路径（之后按默认会话工作区解析）
    db.prepare(
      `UPDATE conversations SET project_id = '', workspace_path = ''
       WHERE project_id = ? AND tenant_id = ? AND user_id = ?`
    ).run(id, tenantId, userId)
    // 绑定该项目的定时任务解绑为账号级任务，避免运行到已删除项目时创建会话失败
    db.prepare(
      `UPDATE scheduled_tasks SET project_id = ''
       WHERE project_id = ? AND tenant_id = ? AND user_id = ?`
    ).run(id, tenantId, userId)
    // 项目级长期记忆降级为账号级记忆，保留内容且仍可被检索，避免随项目删除变得不可见
    db.prepare(
      `UPDATE user_memories SET project_id = ''
       WHERE project_id = ? AND tenant_id = ? AND user_id = ?`
    ).run(id, tenantId, userId)
    // 删除项目本身
    db.prepare(`DELETE FROM projects WHERE id = ? AND tenant_id = ? AND user_id = ?`).run(
      id,
      tenantId,
      userId
    )
    // 提交事务
    db.exec('COMMIT')
  } catch (err) {
    // 出错回滚，避免只迁移了一半
    db.exec('ROLLBACK')
    // 继续抛出交给上层
    throw err
  }
  // 删除成功
  return true
}