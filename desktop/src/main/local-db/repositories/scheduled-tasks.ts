/**
 * 定时 / 后台任务仓储（阶段 8）：
 * - 所有账号级读写强制带 tenant_id + user_id，防止跨账号查看或修改；
 * - 调度器跨账号扫描到期任务时使用独立的系统级查询函数；
 * - 时间统一存 ISO 字符串，保证字符串比较与时间顺序一致。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AgentMode,
  PermissionMode,
  ScheduledTaskRunView,
  ScheduledTaskScheduleKind,
  ScheduledTaskStatus,
  ScheduledTaskView
} from '@shared/models'

/** 定时任务账号作用域。 */
export interface ScheduledTaskScope {
  // 租户 ID
  tenantId: string
  // 用户 ID
  userId: string
}

/** 保存到数据库的规范化任务输入。 */
export interface ScheduledTaskSaveRecord {
  // 任务名称
  name: string
  // 提示词
  prompt: string
  // 触发方式
  scheduleKind: ScheduledTaskScheduleKind
  // 触发表达式
  scheduleExpr: string
  // 下次运行时间 ISO
  nextRunAt: string
  // 模型配置 ID
  profileId: string
  // 工作模式
  mode: AgentMode
  // 权限模式
  permissionMode: PermissionMode
  // 可选项目 ID
  projectId: string
  // 是否启用
  enabled: boolean
}

/** 系统级定时任务记录（包含归属账号，仅调度器内部使用）。 */
export interface ScheduledTaskRecord extends ScheduledTaskView {
  // 归属租户
  tenantId: string
  // 归属用户
  userId: string
  // 当前正在执行时创建的会话 ID（进程强杀恢复时用于定位孤儿会话）
  runningConversationId: string
  // 当前正在执行这一轮的开始时间 ISO
  runningStartedAt: string
}

/** 数据库行结构。 */
interface ScheduledTaskRow {
  // 主键
  id: string
  // 租户
  tenant_id: string
  // 用户
  user_id: string
  // 名称
  name: string
  // 提示词
  prompt: string
  // 触发方式
  schedule_kind: string
  // 触发表达式
  schedule_expr: string
  // 模型配置 ID
  profile_id: string
  // 工作模式
  mode: string
  // 权限模式
  permission_mode: string
  // 项目 ID
  project_id: string
  // 是否启用
  enabled: number
  // 状态
  status: string
  // 下次运行
  next_run_at: string
  // 上次运行
  last_run_at: string
  // 最近错误
  last_error: string
  // 最近会话
  last_conversation_id: string
  // 正在执行时创建的会话 ID
  running_conversation_id: string
  // 正在执行这一轮的开始时间
  running_started_at: string
  // 最近结果
  last_result: string
  // 运行次数
  run_count: number
  // 创建时间
  created_at: string
  // 更新时间
  updated_at: string
}

/** 运行历史数据库行。 */
interface ScheduledTaskRunRow {
  // 主键
  id: string
  // 任务 ID
  task_id: string
  // 状态
  status: string
  // 会话 ID
  conversation_id: string
  // 开始时间
  started_at: string
  // 结束时间
  finished_at: string
  // 耗时
  duration_ms: number
  // 结果
  result: string
  // 错误
  error: string
  // 创建时间
  created_at: string
}

/** 规范化触发方式：非法值落回单次。 */
function normalizeKind(value: string): ScheduledTaskScheduleKind {
  // 只接受四种枚举
  if (value === 'interval' || value === 'daily' || value === 'weekly' || value === 'once') return value
  // 兜底单次
  return 'once'
}

/** 规范化状态：非法值落回空闲。 */
function normalizeStatus(value: string): ScheduledTaskStatus {
  // 只接受五种枚举
  if (value === 'running' || value === 'success' || value === 'error' || value === 'cancelled' || value === 'idle') {
    return value
  }
  // 兜底空闲
  return 'idle'
}

/** 规范化工作模式。 */
function normalizeMode(value: string): AgentMode {
  // plan 与 ask 原样保留，其余按 craft
  return value === 'plan' || value === 'ask' ? value : 'craft'
}

/** 规范化权限模式。 */
function normalizePermissionMode(value: string): PermissionMode {
  // 只接受三种合法值
  if (value === 'always_ask' || value === 'allow_all' || value === 'on_demand') return value
  // 默认按需确认
  return 'on_demand'
}

/** 把数据库行转成任务视图。 */
function toTaskView(row: ScheduledTaskRow): ScheduledTaskView {
  // 组装共享视图
  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    scheduleKind: normalizeKind(row.schedule_kind),
    scheduleExpr: row.schedule_expr,
    nextRunAt: row.next_run_at,
    profileId: row.profile_id,
    mode: normalizeMode(row.mode),
    permissionMode: normalizePermissionMode(row.permission_mode),
    projectId: row.project_id,
    enabled: Number(row.enabled) === 1,
    status: normalizeStatus(row.status),
    lastRunAt: row.last_run_at,
    lastError: row.last_error,
    lastConversationId: row.last_conversation_id,
    lastResult: row.last_result,
    runCount: Number(row.run_count) || 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

/** 把数据库行转成系统级记录（附带账号归属）。 */
function toTaskRecord(row: ScheduledTaskRow): ScheduledTaskRecord {
  // 在视图基础上补租户、用户与运行中会话字段
  return {
    ...toTaskView(row),
    tenantId: row.tenant_id,
    userId: row.user_id,
    runningConversationId: row.running_conversation_id || '',
    runningStartedAt: row.running_started_at || ''
  }
}

/** 把运行历史行转成视图。 */
function toRunView(row: ScheduledTaskRunRow): ScheduledTaskRunView {
  // 返回统一视图
  return {
    id: row.id,
    taskId: row.task_id,
    status: row.status === 'error' ? 'error' : 'success',
    conversationId: row.conversation_id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: Number(row.duration_ms) || 0,
    result: row.result,
    error: row.error,
    createdAt: row.created_at
  }
}

/** 规范化名称：去空白、限制 100 字，空串抛错。 */
export function normalizeScheduledTaskName(name: string | undefined): string {
  // 去空白并截断
  const value = String(name ?? '').trim().slice(0, 100)
  // 名称不能为空
  if (!value) throw new Error('任务名称不能为空')
  // 返回名称
  return value
}

/** 规范化提示词：去空白、限制 8000 字，空串抛错。 */
export function normalizeScheduledTaskPrompt(prompt: string | undefined): string {
  // 去空白并截断
  const value = String(prompt ?? '').trim().slice(0, 8000)
  // 提示词不能为空
  if (!value) throw new Error('任务提示词不能为空')
  // 返回提示词
  return value
}

/** 列出当前账号的全部定时任务。 */
export function listScheduledTasks(db: DatabaseSync, scope: ScheduledTaskScope): ScheduledTaskView[] {
  // 强制同租户同用户过滤，按更新时间倒序
  const rows = db
    .prepare(
      `SELECT * FROM scheduled_tasks
       WHERE tenant_id = ? AND user_id = ?
       ORDER BY updated_at DESC, rowid DESC`
    )
    .all(scope.tenantId, scope.userId) as unknown as ScheduledTaskRow[]
  // 映射成视图
  return rows.map(toTaskView)
}

/** 读取单个任务（带账号过滤，不存在返回 undefined）。 */
export function getScheduledTaskRecord(
  db: DatabaseSync,
  scope: ScheduledTaskScope,
  id: string
): ScheduledTaskRecord | undefined {
  // 任务 ID 去空白
  const taskId = String(id ?? '').trim()
  // 空 ID 直接返回
  if (!taskId) return undefined
  // 按作用域查询
  const row = db
    .prepare('SELECT * FROM scheduled_tasks WHERE id = ? AND tenant_id = ? AND user_id = ?')
    .get(taskId, scope.tenantId, scope.userId) as unknown as ScheduledTaskRow | undefined
  // 转换后返回
  return row ? toTaskRecord(row) : undefined
}

/** 读取单个任务视图。 */
export function getScheduledTaskView(
  db: DatabaseSync,
  scope: ScheduledTaskScope,
  id: string
): ScheduledTaskView | undefined {
  // 复用系统级读取，去掉账号字段
  const record = getScheduledTaskRecord(db, scope, id)
  // 没有返回 undefined
  if (!record) return undefined
  // 解构出账号字段，剩余字段就是视图
  const { tenantId: _tenantId, userId: _userId, ...view } = record
  // 返回视图
  return view
}

/** 创建一条定时任务。 */
export function createScheduledTask(
  db: DatabaseSync,
  scope: ScheduledTaskScope,
  input: ScheduledTaskSaveRecord
): ScheduledTaskView {
  // 生成主键
  const id = randomUUID()
  // 当前 ISO 时间
  const now = new Date().toISOString()
  // 写入数据库
  db.prepare(
    `INSERT INTO scheduled_tasks (
       id, tenant_id, user_id, name, prompt, schedule_kind, schedule_expr, profile_id,
       mode, permission_mode, project_id, enabled, status, next_run_at, last_run_at,
       last_error, last_conversation_id, last_result, run_count, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, '', '', '', '', 0, ?, ?)`
  ).run(
    id,
    scope.tenantId,
    scope.userId,
    input.name,
    input.prompt,
    input.scheduleKind,
    input.scheduleExpr,
    input.profileId,
    input.mode,
    input.permissionMode,
    input.projectId,
    input.enabled ? 1 : 0,
    input.enabled ? input.nextRunAt : '',
    now,
    now
  )
  // 重新读取并返回视图
  return getScheduledTaskView(db, scope, id) as ScheduledTaskView
}

/** 更新一条任务配置；不存在或越权返回 undefined。 */
export function updateScheduledTask(
  db: DatabaseSync,
  scope: ScheduledTaskScope,
  id: string,
  input: ScheduledTaskSaveRecord
): ScheduledTaskView | undefined {
  // 先确认任务属于当前账号
  const existing = getScheduledTaskRecord(db, scope, id)
  // 不存在直接返回
  if (!existing) return undefined
  // 当前 ISO 时间
  const now = new Date().toISOString()
  // 更新配置与下次运行时间；启用标记变化时同步重置状态为空闲
  db.prepare(
    `UPDATE scheduled_tasks
     SET name = ?, prompt = ?, schedule_kind = ?, schedule_expr = ?, profile_id = ?,
         mode = ?, permission_mode = ?, project_id = ?, enabled = ?, next_run_at = ?,
         status = CASE WHEN status = 'running' THEN 'running' ELSE 'idle' END,
         updated_at = ?
     WHERE id = ? AND tenant_id = ? AND user_id = ?`
  ).run(
    input.name,
    input.prompt,
    input.scheduleKind,
    input.scheduleExpr,
    input.profileId,
    input.mode,
    input.permissionMode,
    input.projectId,
    input.enabled ? 1 : 0,
    input.enabled ? input.nextRunAt : '',
    now,
    existing.id,
    scope.tenantId,
    scope.userId
  )
  // 返回最新视图
  return getScheduledTaskView(db, scope, existing.id)
}

/** 删除任务及其运行历史；不存在或越权返回 false。 */
export function deleteScheduledTask(db: DatabaseSync, scope: ScheduledTaskScope, id: string): boolean {
  // 任务 ID 去空白
  const taskId = String(id ?? '').trim()
  // 空 ID 直接失败
  if (!taskId) return false
  // 先按作用域删除任务
  const result = db
    .prepare('DELETE FROM scheduled_tasks WHERE id = ? AND tenant_id = ? AND user_id = ?')
    .run(taskId, scope.tenantId, scope.userId)
  // 没删到说明不存在或越权
  if (Number(result.changes ?? 0) <= 0) return false
  // 同步清理运行历史
  db.prepare('DELETE FROM scheduled_task_runs WHERE task_id = ? AND tenant_id = ? AND user_id = ?').run(
    taskId,
    scope.tenantId,
    scope.userId
  )
  // 返回成功
  return true
}

/** 启停任务：停用时清空 next_run_at，启用时写入新的 next_run_at。 */
export function setScheduledTaskEnabled(
  db: DatabaseSync,
  scope: ScheduledTaskScope,
  id: string,
  enabled: boolean,
  nextRunAt: string
): ScheduledTaskView | undefined {
  // 先确认归属
  const existing = getScheduledTaskRecord(db, scope, id)
  // 不存在返回
  if (!existing) return undefined
  // 当前 ISO 时间
  const now = new Date().toISOString()
  // 更新启停与下次时间
  db.prepare(
    `UPDATE scheduled_tasks
     SET enabled = ?, next_run_at = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ? AND user_id = ?`
  ).run(enabled ? 1 : 0, enabled ? nextRunAt : '', now, existing.id, scope.tenantId, scope.userId)
  // 返回最新视图
  return getScheduledTaskView(db, scope, existing.id)
}

/** 系统级查询：列出当前到期且可运行的任务（跨账号，仅调度器使用）。 */
export function listDueScheduledTasks(db: DatabaseSync, nowIso: string): ScheduledTaskRecord[] {
  // 只取启用、非运行中、next_run_at 已到期的任务
  const rows = db
    .prepare(
      `SELECT * FROM scheduled_tasks
       WHERE enabled = 1 AND status != 'running' AND next_run_at != '' AND next_run_at <= ?
       ORDER BY next_run_at ASC
       LIMIT 20`
    )
    .all(nowIso) as unknown as ScheduledTaskRow[]
  // 转成带账号归属的记录
  return rows.map(toTaskRecord)
}

/** 系统级查询：列出所有被中断的 running 任务（跨账号，仅调度器启动恢复使用）。 */
export function listRunningScheduledTasks(db: DatabaseSync): ScheduledTaskRecord[] {
  // 查询运行中的任务
  const rows = db
    .prepare("SELECT * FROM scheduled_tasks WHERE status = 'running'")
    .all() as unknown as ScheduledTaskRow[]
  // 转换并返回
  return rows.map(toTaskRecord)
}

/** 记录运行中任务当前会话与开始时间，供进程强杀后恢复时定位孤儿会话。 */
export function setScheduledTaskRunningConversation(
  db: DatabaseSync,
  record: Pick<ScheduledTaskRecord, 'id' | 'tenantId' | 'userId'>,
  conversationId: string,
  startedAt: string
): void {
  // 只更新当前账号且仍处于 running 的任务，避免覆盖已经结束的记录
  db.prepare(
    `UPDATE scheduled_tasks
     SET running_conversation_id = ?, running_started_at = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ? AND user_id = ? AND status = 'running'`
  ).run(conversationId, startedAt, new Date().toISOString(), record.id, record.tenantId, record.userId)
}

/** 把强杀遗留的孤儿会话标记为中断：补一条中断说明，并把仍为 running 的运行记录改为 aborted。 */
function markInterruptedConversation(
  db: DatabaseSync,
  task: ScheduledTaskRecord,
  conversationId: string,
  nowIso: string
): void {
  // 先确认会话存在且属于任务所属账号，避免跨账号误写
  const conversation = db
    .prepare('SELECT id FROM conversations WHERE id = ? AND tenant_id = ? AND user_id = ?')
    .get(conversationId, task.tenantId, task.userId) as { id: string } | undefined
  // 会话不存在或不属于该账号时跳过标记
  if (!conversation) return
  // 把该会话中仍处于 running 的 Agent 运行记录标记为中止
  db.prepare(
    `UPDATE agent_runs
     SET status = 'aborted', updated_at = ?
     WHERE conversation_id = ? AND tenant_id = ? AND user_id = ? AND status = 'running'`
  ).run(nowIso, conversationId, task.tenantId, task.userId)
  // 检查会话里是否已有助手回复，已有说明执行器已完成落库，不再重复追加
  const assistant = db
    .prepare(
      `SELECT id FROM messages
       WHERE conversation_id = ? AND tenant_id = ? AND user_id = ? AND role = 'assistant'
       LIMIT 1`
    )
    .get(conversationId, task.tenantId, task.userId) as { id: string } | undefined
  // 只有用户消息的孤儿会话才补中断说明
  if (!assistant) {
    // 生成中断说明消息 ID
    const messageId = randomUUID()
    // 写入一条助手消息，让用户打开会话时能明确看到本次执行被中断
    db.prepare(
      `INSERT INTO messages (id, conversation_id, tenant_id, user_id, role, content, created_at)
       VALUES (?, ?, ?, ?, 'assistant', ?, ?)`
    ).run(messageId, conversationId, task.tenantId, task.userId, '[任务中断] 应用已退出，本次定时任务未完成；任务已重新排队，稍后会自动重试。', nowIso)
    // 同步会话消息数与更新时间，保持侧栏排序与计数一致
    db.prepare(
      `UPDATE conversations
       SET message_count = message_count + 1, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    ).run(nowIso, conversationId, task.tenantId, task.userId)
  }
}

/** 系统级恢复：把上次进程退出遗留的 running 任务重新排队，并标记中断的孤儿会话与运行历史。 */
export function recoverInterruptedScheduledTasks(db: DatabaseSync, nowIso: string): number {
  // 先取出所有 running 任务，逐个处理以便定位孤儿会话与写入失败历史
  const tasks = listRunningScheduledTasks(db)
  // 记录成功恢复的数量
  let recovered = 0
  // 逐条恢复，单条失败不影响其他任务
  for (const task of tasks) {
    // 事务保证任务状态、运行历史与孤儿会话标记要么一起成功要么一起回滚
    db.exec('BEGIN IMMEDIATE')
    try {
      // 统一的中断原因文案
      const message = '上次运行因应用退出中断，已重新排队'
      // 有运行中会话时补中断说明并把运行记录标记为中止
      if (task.runningConversationId) {
        // 标记孤儿会话与运行记录
        markInterruptedConversation(db, task, task.runningConversationId, nowIso)
      }
      // 解析本轮开始时间用于估算中断耗时
      const startedMs = task.runningStartedAt ? Date.parse(task.runningStartedAt) : NaN
      // 当前恢复时间毫秒
      const nowMs = Date.parse(nowIso)
      // 时间都合法时计算耗时，否则记 0
      const durationMs = Number.isFinite(startedMs) && Number.isFinite(nowMs) ? Math.max(0, nowMs - startedMs) : 0
      // 写入一条失败运行历史，让用户能在运行历史看到中断原因
      db.prepare(
        `INSERT INTO scheduled_task_runs (
           id, task_id, tenant_id, user_id, status, conversation_id, started_at,
           finished_at, duration_ms, result, error, created_at
         ) VALUES (?, ?, ?, ?, 'error', ?, ?, ?, ?, '', ?, ?)`
      ).run(
        randomUUID(),
        task.id,
        task.tenantId,
        task.userId,
        task.runningConversationId || '',
        task.runningStartedAt || nowIso,
        nowIso,
        durationMs,
        message,
        nowIso
      )
      // 更新任务：回到空闲、保留中断会话为最近会话、清空运行中字段并按启用状态重排
      db.prepare(
        `UPDATE scheduled_tasks
         SET status = 'idle',
             last_error = ?,
             last_conversation_id = CASE WHEN running_conversation_id != '' THEN running_conversation_id ELSE last_conversation_id END,
             run_count = run_count + 1,
             running_conversation_id = '',
             running_started_at = '',
             next_run_at = CASE WHEN enabled = 1 THEN ? ELSE '' END,
             updated_at = ?
         WHERE id = ? AND tenant_id = ? AND user_id = ? AND status = 'running'`
      ).run(message, nowIso, nowIso, task.id, task.tenantId, task.userId)
      // 提交事务
      db.exec('COMMIT')
      // 成功恢复数量加一
      recovered += 1
    } catch {
      // 单条恢复失败时回滚，不影响其他 running 任务
      db.exec('ROLLBACK')
    }
  }
  // 返回恢复条数
  return recovered
}

/** 原子占用任务：只有启用且非运行中才能标记 running。 */
export function claimScheduledTask(
  db: DatabaseSync,
  record: Pick<ScheduledTaskRecord, 'id' | 'tenantId' | 'userId'>,
  nowIso: string
): boolean {
  // 条件更新防止并发重复执行
  const result = db
    .prepare(
      `UPDATE scheduled_tasks
       SET status = 'running', updated_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ? AND enabled = 1 AND status != 'running'`
    )
    .run(nowIso, record.id, record.tenantId, record.userId)
  // 影响行数大于 0 才算抢到执行权
  return Number(result.changes ?? 0) > 0
}

/** 手动作业占用：不受启用标记限制，只要求当前不在运行中。 */
export function claimScheduledTaskManual(
  db: DatabaseSync,
  record: Pick<ScheduledTaskRecord, 'id' | 'tenantId' | 'userId'>,
  nowIso: string
): boolean {
  // 条件更新：只拦截运行中的任务，停用任务也允许手动执行一次
  const result = db
    .prepare(
      `UPDATE scheduled_tasks
       SET status = 'running', updated_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ? AND status != 'running'`
    )
    .run(nowIso, record.id, record.tenantId, record.userId)
  // 影响行数大于 0 表示抢到执行权
  return Number(result.changes ?? 0) > 0
}

/** 任务本次执行结束后的状态回写参数。 */
export interface ScheduledTaskFinishInput {
  // 运行状态
  status: 'success' | 'error'
  // 开始时间 ISO
  startedAt: string
  // 结束时间 ISO
  finishedAt: string
  // 耗时毫秒
  durationMs: number
  // 创建的会话 ID
  conversationId: string
  // 结果摘要
  result: string
  // 错误信息
  error: string
  // 下次运行时间，空串表示不再自动触发
  nextRunAt: string
  // 任务结束后是否仍启用（单次任务结束后自动停用）
  enabledAfter: boolean
}

/** 写入一次运行历史并回写任务状态，返回最新任务视图。 */
export function finishScheduledTask(
  db: DatabaseSync,
  record: Pick<ScheduledTaskRecord, 'id' | 'tenantId' | 'userId'>,
  input: ScheduledTaskFinishInput
): ScheduledTaskView | undefined {
  // 生成运行记录 ID
  const runId = randomUUID()
  // 写入运行历史
  db.prepare(
    `INSERT INTO scheduled_task_runs (
       id, task_id, tenant_id, user_id, status, conversation_id, started_at,
       finished_at, duration_ms, result, error, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    runId,
    record.id,
    record.tenantId,
    record.userId,
    input.status,
    input.conversationId,
    input.startedAt,
    input.finishedAt,
    input.durationMs,
    input.result.slice(0, 4000),
    input.error.slice(0, 2000),
    input.finishedAt
  )
  // 更新任务状态、最近结果与下次运行时间
  db.prepare(
    `UPDATE scheduled_tasks
     SET status = ?, last_run_at = ?, last_error = ?, last_conversation_id = ?, last_result = ?,
         run_count = run_count + 1, next_run_at = ?, enabled = ?, updated_at = ?,
         running_conversation_id = '', running_started_at = ''
     WHERE id = ? AND tenant_id = ? AND user_id = ?`
  ).run(
    input.status,
    input.finishedAt,
    input.error.slice(0, 2000),
    input.conversationId,
    input.result.slice(0, 4000),
    input.enabledAfter ? input.nextRunAt : '',
    input.enabledAfter ? 1 : 0,
    input.finishedAt,
    record.id,
    record.tenantId,
    record.userId
  )
  // 返回最新视图
  return getScheduledTaskView(db, record, record.id)
}

/** 列出某个任务最近的运行历史。 */
export function listScheduledTaskRuns(
  db: DatabaseSync,
  scope: ScheduledTaskScope,
  taskId: string,
  limit = 20
): ScheduledTaskRunView[] {
  // 先确认任务归属
  const task = getScheduledTaskRecord(db, scope, taskId)
  // 不存在返回空
  if (!task) return []
  // 限制条数范围
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit) || 20))
  // 按时间倒序查询
  const rows = db
    .prepare(
      `SELECT id, task_id, status, conversation_id, started_at, finished_at, duration_ms, result, error, created_at
       FROM scheduled_task_runs
       WHERE task_id = ? AND tenant_id = ? AND user_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`
    )
    .all(task.id, scope.tenantId, scope.userId, safeLimit) as unknown as ScheduledTaskRunRow[]
  // 映射成视图
  return rows.map(toRunView)
}

/** 系统级读取任务归属（供调度器执行结束后回写使用）。 */
export function getScheduledTaskByIdSystem(db: DatabaseSync, id: string): ScheduledTaskRecord | undefined {
  // 按主键查询
  const row = db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as unknown as ScheduledTaskRow | undefined
  // 转换后返回
  return row ? toTaskRecord(row) : undefined
}