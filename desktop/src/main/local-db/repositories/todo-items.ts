/**
 * 会话级待办 / 计划仓储（阶段 5E）。
 * 所有读写都强制带 tenant_id + user_id + conversation_id，禁止跨租户、跨用户、跨会话访问。
 * 写操作前先校验会话归属，避免在别人的会话下创建或修改待办。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { PlanStepStatus, TodoPhase } from '@shared/models'

/** 待办仓储的作用域：租户 + 用户 + 会话，全部来自主进程登录会话。 */
export interface TodoScope {
  /** 所属租户 ID。 */
  tenantId: string
  /** 所属用户 ID。 */
  userId: string
  /** 所属会话 ID。 */
  conversationId: string
}

/** 数据库里的待办项行结构（snake_case）。 */
interface TodoItemRow {
  // 主键
  id: string
  // 租户 ID
  tenant_id: string
  // 用户 ID
  user_id: string
  // 会话 ID
  conversation_id: string
  // 步骤描述
  step: string
  // 状态
  status: string
  // 完成说明
  note: string
  // 排序序号
  sort_order: number
  // 创建时间
  created_at: string
  // 更新时间
  updated_at: string
  // 完成时间
  completed_at: string
}

/** 待办项仓储视图。 */
export interface TodoItemRecord {
  /** 主键。 */
  id: string
  /** 所属租户。 */
  tenantId: string
  /** 所属用户。 */
  userId: string
  /** 所属会话。 */
  conversationId: string
  /** 步骤描述。 */
  step: string
  /** 状态。 */
  status: PlanStepStatus
  /** 完成说明。 */
  note: string
  /** 排序序号。 */
  sortOrder: number
  /** 创建时间 ISO。 */
  createdAt: string
  /** 更新时间 ISO。 */
  updatedAt: string
  /** 完成时间 ISO，未完成为空串。 */
  completedAt: string
}

/** 把数据库状态收敛为合法枚举。 */
function normalizeStatus(value: string): PlanStepStatus {
  // 进行中
  if (value === 'in_progress') return 'in_progress'
  // 已完成
  if (value === 'completed') return 'completed'
  // 其余按待处理
  return 'pending'
}

/** 行转视图。 */
function toRecord(row: TodoItemRow): TodoItemRecord {
  // 字段逐一映射，避免内部列名泄漏
  return {
    id: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    conversationId: row.conversation_id,
    step: row.step,
    status: normalizeStatus(row.status),
    note: row.note,
    sortOrder: Number(row.sort_order) || 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at
  }
}

/** 校验会话是否属于当前租户与用户，跨租户/跨用户/跨会话返回 false。 */
export function isConversationOwned(db: DatabaseSync, scope: TodoScope): boolean {
  // 只按完整作用域查会话，缺一不可
  const row = db
    .prepare(
      `SELECT 1 AS ok FROM conversations
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    )
    .get(scope.conversationId, scope.tenantId, scope.userId) as { ok: number } | undefined
  // 查到才算拥有
  return Boolean(row)
}

/** 列出当前会话全部待办项，按排序序号与创建顺序正序。 */
export function listTodoRecords(db: DatabaseSync, scope: TodoScope): TodoItemRecord[] {
  // 强制三列作用域过滤
  const rows = db
    .prepare(
      `SELECT id, tenant_id, user_id, conversation_id, step, status, note, sort_order,
              created_at, updated_at, completed_at
       FROM todo_items
       WHERE tenant_id = ? AND user_id = ? AND conversation_id = ?
       ORDER BY sort_order ASC, created_at ASC, rowid ASC`
    )
    .all(scope.tenantId, scope.userId, scope.conversationId) as unknown as TodoItemRow[]
  // 逐行转视图
  return rows.map(toRecord)
}

/** 列出当前会话未完成（pending + in_progress）的待办项。 */
export function listUnfinishedTodoRecords(db: DatabaseSync, scope: TodoScope): TodoItemRecord[] {
  // 复用全量查询后按状态过滤，保证排序一致
  return listTodoRecords(db, scope).filter((item) => item.status !== 'completed')
}

/** 按 ID 取当前作用域下的单个待办项，不存在或不属于当前作用域返回 null。 */
export function getTodoRecord(
  db: DatabaseSync,
  scope: TodoScope,
  id: string
): TodoItemRecord | null {
  // 带完整作用域条件查询，天然拒绝跨租户/跨用户/跨会话
  const row = db
    .prepare(
      `SELECT id, tenant_id, user_id, conversation_id, step, status, note, sort_order,
              created_at, updated_at, completed_at
       FROM todo_items
       WHERE id = ? AND tenant_id = ? AND user_id = ? AND conversation_id = ?`
    )
    .get(id, scope.tenantId, scope.userId, scope.conversationId) as unknown as
    | TodoItemRow
    | undefined
  // 找不到返回 null
  return row ? toRecord(row) : null
}

/** 查找当前会话里除指定项以外的进行中待办项（用于保证同时只有一个 in_progress）。 */
export function findOtherInProgressTodo(
  db: DatabaseSync,
  scope: TodoScope,
  excludeId?: string
): TodoItemRecord | null {
  // 查询全部待办后过滤，保证作用域一致
  const records = listTodoRecords(db, scope)
  // 找到第一个进行中且不是当前项的记录
  return (
    records.find((item) => item.status === 'in_progress' && item.id !== excludeId) ?? null
  )
}

/** 删除当前会话全部未完成待办项（阶段 17C：任务级重规划替换未完成步骤，保留已完成历史）。 */
export function removeUnfinishedTodoRecords(db: DatabaseSync, scope: TodoScope): number {
  // 只删未完成项并强制租户 + 用户 + 会话隔离
  const result = db
    .prepare(
      `DELETE FROM todo_items
       WHERE tenant_id = ? AND user_id = ? AND conversation_id = ? AND status != 'completed'`
    )
    .run(scope.tenantId, scope.userId, scope.conversationId)
  // 返回删除条数
  return Number(result.changes ?? 0)
}

/** 批量创建待办项（同事务写入），返回新创建记录；调用方需先校验会话归属。 */
export function insertTodoRecords(
  db: DatabaseSync,
  scope: TodoScope,
  steps: string[]
): TodoItemRecord[] {
  // 当前时间 ISO
  const now = new Date().toISOString()
  // 查询当前最大排序号，新项排在已有项之后
  const maxRow = db
    .prepare(
      `SELECT COALESCE(MAX(sort_order), -1) AS max_order
       FROM todo_items
       WHERE tenant_id = ? AND user_id = ? AND conversation_id = ?`
    )
    .get(scope.tenantId, scope.userId, scope.conversationId) as { max_order: number } | undefined
  // 起始排序号
  let nextOrder = Number(maxRow?.max_order ?? -1) + 1
  // 事务保证批量创建要么全部成功要么全部回滚
  db.exec('BEGIN')
  try {
    // 已创建记录列表
    const created: TodoItemRecord[] = []
    // 逐条插入
    for (const step of steps) {
      // 生成主键
      const id = randomUUID()
      // 当前项排序号
      const sortOrder = nextOrder
      // 递增排序号
      nextOrder += 1
      // 插入待办行
      db.prepare(
        `INSERT INTO todo_items
         (id, tenant_id, user_id, conversation_id, step, status, note, sort_order, created_at, updated_at, completed_at)
         VALUES (?, ?, ?, ?, ?, 'pending', '', ?, ?, ?, '')`
      ).run(id, scope.tenantId, scope.userId, scope.conversationId, step, sortOrder, now, now)
      // 收集返回视图
      created.push({
        id,
        tenantId: scope.tenantId,
        userId: scope.userId,
        conversationId: scope.conversationId,
        step,
        status: 'pending',
        note: '',
        sortOrder,
        createdAt: now,
        updatedAt: now,
        completedAt: ''
      })
    }
    // 提交事务
    db.exec('COMMIT')
    // 返回新建记录
    return created
  } catch (err) {
    // 出错回滚
    db.exec('ROLLBACK')
    // 继续抛出由上层转为可读错误
    throw err
  }
}

/** 更新待办项字段；只更新传入的字段，找不到或不属于作用域返回 null。 */
export function updateTodoRecord(
  db: DatabaseSync,
  scope: TodoScope,
  id: string,
  patch: {
    step?: string
    status?: PlanStepStatus
    note?: string
    completedAt?: string
  }
): TodoItemRecord | null {
  // 先按作用域取原记录，不存在直接返回 null
  const current = getTodoRecord(db, scope, id)
  if (!current) return null
  // 合并新字段
  const nextStep = patch.step !== undefined ? patch.step : current.step
  const nextStatus = patch.status !== undefined ? patch.status : current.status
  const nextNote = patch.note !== undefined ? patch.note : current.note
  const nextCompletedAt =
    patch.completedAt !== undefined ? patch.completedAt : current.completedAt
  // 当前时间 ISO
  const now = new Date().toISOString()
  // 带完整作用域条件更新，防止改到别的租户/用户/会话
  db.prepare(
    `UPDATE todo_items
     SET step = ?, status = ?, note = ?, completed_at = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ? AND user_id = ? AND conversation_id = ?`
  ).run(
    nextStep,
    nextStatus,
    nextNote,
    nextCompletedAt,
    now,
    id,
    scope.tenantId,
    scope.userId,
    scope.conversationId
  )
  // 返回更新后的记录
  return getTodoRecord(db, scope, id)
}

/** 删除待办项；不存在或不属于作用域返回 null。 */
export function deleteTodoRecord(
  db: DatabaseSync,
  scope: TodoScope,
  id: string
): TodoItemRecord | null {
  // 先取原记录用于返回与确认归属
  const current = getTodoRecord(db, scope, id)
  if (!current) return null
  // 带完整作用域条件删除
  const result = db
    .prepare(
      `DELETE FROM todo_items
       WHERE id = ? AND tenant_id = ? AND user_id = ? AND conversation_id = ?`
    )
    .run(id, scope.tenantId, scope.userId, scope.conversationId)
  // 没删到说明状态已变，按不存在处理
  if (Number(result.changes) === 0) return null
  // 返回被删除的记录
  return current
}

/** 读取当前会话的计划阶段；未设置返回 null。 */
export function getTodoPhase(db: DatabaseSync, scope: TodoScope): TodoPhase | null {
  // 带完整作用域查询阶段行
  const row = db
    .prepare(
      `SELECT phase FROM todo_plans
       WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?`
    )
    .get(scope.conversationId, scope.tenantId, scope.userId) as { phase: string } | undefined
  // 没有记录表示没有计划阶段
  if (!row) return null
  // 只认 plan / execute
  return row.phase === 'execute' ? 'execute' : 'plan'
}

/** 设置当前会话的计划阶段；传 null 表示清空阶段（待办清空时使用）。 */
export function setTodoPhase(
  db: DatabaseSync,
  scope: TodoScope,
  phase: TodoPhase | null
): void {
  // 当前时间 ISO
  const now = new Date().toISOString()
  // 清空阶段直接删行
  if (phase === null) {
    db.prepare(
      `DELETE FROM todo_plans
       WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?`
    ).run(scope.conversationId, scope.tenantId, scope.userId)
    return
  }
  // 查是否已有阶段行
  const existing = db
    .prepare(
      `SELECT conversation_id FROM todo_plans
       WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?`
    )
    .get(scope.conversationId, scope.tenantId, scope.userId) as
    | { conversation_id: string }
    | undefined
  if (existing) {
    // 已有则更新阶段
    db.prepare(
      `UPDATE todo_plans SET phase = ?, updated_at = ?
       WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?`
    ).run(phase, now, scope.conversationId, scope.tenantId, scope.userId)
    return
  }
  // 没有则插入新阶段行
  db.prepare(
    `INSERT INTO todo_plans (conversation_id, tenant_id, user_id, phase, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(scope.conversationId, scope.tenantId, scope.userId, phase, now, now)
}