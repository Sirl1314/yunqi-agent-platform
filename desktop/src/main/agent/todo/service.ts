/**
 * Todo/Plan 服务层（阶段 5E）：
 * 把会话级待办仓储包装成工具可调用的业务能力，负责校验规则：
 * - 只允许操作当前登录租户 + 用户 + 会话下的待办；
 * - 计划至少 2 项（禁止单步计划）、最多 12 项；
 * - 同一时间最多一个 in_progress；
 * - 完成待办必须填写完成说明 note；
 * - Plan 阶段只规划等待确认，Execute 阶段才能推进/完成；
 * - 同时生成每步模型调用前注入的未完成清单上下文。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { PlanStepItem, PlanStepStatus, TodoPhase } from '@shared/models'
import {
  deleteTodoRecord,
  findOtherInProgressTodo,
  getTodoPhase,
  getTodoRecord,
  insertTodoRecords,
  isConversationOwned,
  listTodoRecords,
  removeUnfinishedTodoRecords,
  setTodoPhase,
  updateTodoRecord
} from '../../local-db/repositories/todo-items'
import type { TodoItemRecord, TodoScope } from '../../local-db/repositories/todo-items'

/** 统一的工具/服务返回结构：成功带 data，失败带中文 error。 */
export type TodoResult<T> = { ok: true; data: T } | { ok: false; error: string }

/** 把任意输入转成去掉首尾空白的字符串。 */
function asText(value: unknown): string {
  // 只接受字符串，其余按空串处理
  return typeof value === 'string' ? value.trim() : ''
}

/** 把数据库记录映射成前端/计划事件使用的 PlanStepItem。 */
export function toPlanItems(records: TodoItemRecord[]): PlanStepItem[] {
  // 逐条映射
  return records.map((item) => ({
    // 带 ID 方便模型后续更新/完成/移除
    id: item.id,
    // 步骤描述
    step: item.step,
    // 状态
    status: item.status,
    // 完成说明只有非空时才带出
    ...(item.note ? { note: item.note } : {})
  }))
}

/** 校验并归一化创建计划时传入的步骤列表。 */
function normalizeSteps(input: unknown): { ok: true; steps: string[] } | { ok: false; error: string } {
  // 必须是数组
  if (!Array.isArray(input)) return { ok: false, error: 'steps 必须是字符串数组' }
  // 禁止单步计划（简单任务不建计划）
  if (input.length < 2) return { ok: false, error: '计划至少需要 2 个步骤，单步或简单任务不要创建计划' }
  // 最多 12 项，防止上下文与 UI 过载
  if (input.length > 12) return { ok: false, error: '计划步骤不能超过 12 个' }
  // 归一化后的步骤
  const steps: string[] = []
  // 已出现的步骤集合，防止重复执行
  const seen = new Set<string>()
  // 逐项校验
  for (const raw of input) {
    // 去空白
    const step = asText(raw)
    // 必填校验
    if (!step) return { ok: false, error: '每个计划步骤都必须填写非空描述' }
    // 长度限制
    if (step.length > 120) return { ok: false, error: '单个计划步骤描述不能超过 120 字' }
    // 重复步骤直接拒绝
    if (seen.has(step)) return { ok: false, error: `计划中存在重复步骤：${step}` }
    // 记录已出现
    seen.add(step)
    // 收集步骤
    steps.push(step)
  }
  // 返回归一化步骤
  return { ok: true, steps }
}

/** 判断当前会话是否还有未完成待办（阶段 15C：语义收敛检查用）。 */
export function hasUnfinishedTodos(db: DatabaseSync, scope: TodoScope): boolean {
  // 会话不属于当前租户/用户时按无待办处理，避免越权读取
  if (!isConversationOwned(db, scope)) return false
  // 读取当前会话全部待办并判断是否存在未完成项
  return listTodoRecords(db, scope).some((item) => item.status !== 'completed')
}

/** 生成“未完成待办清单 + 阶段说明”的上下文块，注入每步模型调用的系统提示词。 */
export function buildTodoPromptContext(db: DatabaseSync, scope: TodoScope): string {
  // 会话不属于当前租户/用户时绝不注入任何信息
  if (!isConversationOwned(db, scope)) return ''
  // 读取当前会话全部待办
  const records = listTodoRecords(db, scope)
  // 没有待办就不注入，避免简单任务也带计划上下文
  if (records.length === 0) return ''
  // 当前阶段
  const phase = getTodoPhase(db, scope) ?? 'plan'
  // 未完成项
  const unfinished = records.filter((item) => item.status !== 'completed')
  // 已完成数量
  const completedCount = records.length - unfinished.length
  // 上下文行
  const lines: string[] = ['【当前会话待办清单（跨轮次持久化）】']
  // 阶段说明
  if (phase === 'plan') {
    // Plan 阶段：等待用户确认，禁止执行
    lines.push(
      '当前阶段：Plan（计划已生成，等待用户确认）。请向用户说明计划并等待确认，必要时先提出澄清问题；本轮不要调用其他执行类工具，也不要把待办项设为 in_progress 或 completed。用户明确确认后，先调用 todo_set_phase 切换 phase="execute"，再开始执行。'
    )
  } else {
    // Execute 阶段：按清单逐项执行
    lines.push(
      '当前阶段：Execute（执行中）。请按清单顺序逐项推进：开始某项前用 todo_update 把该项设为 in_progress；完成后必须调用 todo_complete 并填写 note 完成说明；不要遗漏、重复或提前结束，全部完成后向用户汇总结果。'
    )
  }
  // 真实进度
  lines.push(`当前进度：${completedCount}/${records.length} 已完成`)
  // 未完成清单
  if (unfinished.length > 0) {
    lines.push('未完成项（按顺序，id 用于更新/完成/移除）：')
    // 逐项列出 id、状态与描述
    for (const item of unfinished) {
      lines.push(`- [${item.status}] id=${item.id} ${item.step}`)
    }
  } else {
    // 全部完成时明确告知，避免模型重复执行
    lines.push('所有待办项均已完成；本轮无需继续执行旧计划，可用 todo_list 查询全部记录，如有新复杂任务再创建新计划。')
  }
  // 通用约束
  lines.push(
    '约束：只能操作当前会话的待办；简单任务（3~5 步内可完成）不要创建计划；禁止生成单步计划；不要重复创建未完成清单中已有的步骤。'
  )
  // 限制上下文体量，避免异常长文本撑爆提示词
  return lines.join('\n').slice(0, 4000)
}

/** Todo/Plan 服务接口。 */
export interface TodoService {
  /** 创建一份新的任务计划（至少 2 项），创建后进入 Plan 阶段等待确认。 */
  create(
    steps: unknown,
    explanation?: unknown
  ): TodoResult<{ created: PlanStepItem[]; plan: PlanStepItem[]; phase: TodoPhase; explanation?: string }>
  /** 更新待办项描述或 pending/in_progress 状态。 */
  update(
    id: unknown,
    patch: { step?: unknown; status?: unknown }
  ): TodoResult<{ item: PlanStepItem; plan: PlanStepItem[]; phase: TodoPhase | null }>
  /** 完成待办项，必须附完成说明 note。 */
  complete(
    id: unknown,
    note: unknown
  ): TodoResult<{ item: PlanStepItem; plan: PlanStepItem[]; phase: TodoPhase | null }>
  /** 移除待办项。 */
  remove(
    id: unknown,
    reason?: unknown
  ): TodoResult<{ removed: PlanStepItem; plan: PlanStepItem[]; phase: TodoPhase | null }>
  /** 任务级重规划：原子替换全部未完成步骤，保留已完成历史，并回到 Plan 阶段等待确认。 */
  replan(
    steps: unknown,
    explanation?: unknown
  ): TodoResult<{ created: PlanStepItem[]; plan: PlanStepItem[]; phase: TodoPhase; explanation?: string }>
  /** 查询未完成或全部待办项。 */
  list(scopeKind?: unknown): TodoResult<{
    items: PlanStepItem[]
    phase: TodoPhase | null
    counts: { total: number; unfinished: number; completed: number }
  }>
  /** 切换 Plan / Execute 阶段。 */
  setPhase(phase: unknown): TodoResult<{ phase: TodoPhase; plan: PlanStepItem[] }>
  /** 生成当前未完成清单上下文（供每步模型调用注入）。 */
  getContext(): string
}

/**
 * 为某个会话创建 Todo 服务实例。
 * scope 必须来自主进程登录会话，禁止由渲染层直接传入。
 */
export function createTodoService(db: DatabaseSync, scope: TodoScope): TodoService {
  /** 统一处理会话归属校验，失败返回中文错误。 */
  function ensureOwned(): TodoResult<{ plan: PlanStepItem[]; phase: TodoPhase | null }> {
    // 会话不属于当前租户/用户直接拒绝
    if (!isConversationOwned(db, scope)) {
      return { ok: false, error: '会话不存在或无权访问' }
    }
    // 校验通过，返回当前计划快照
    return {
      ok: true,
      data: {
        plan: toPlanItems(listTodoRecords(db, scope)),
        phase: getTodoPhase(db, scope)
      }
    }
  }

  return {
    create(stepsInput, explanationInput) {
      // 校验会话归属
      const owned = ensureOwned()
      if (!owned.ok) return owned
      // 校验步骤列表
      const normalized = normalizeSteps(stepsInput)
      if (!normalized.ok) return { ok: false, error: normalized.error }
      // 已有未完成清单时禁止重复创建
      const existing = listTodoRecords(db, scope)
      const unfinished = existing.filter((item) => item.status !== 'completed')
      if (unfinished.length > 0) {
        return {
          ok: false,
          error: '当前会话已有未完成待办清单，请先继续执行、完成或移除后再创建新计划'
        }
      }
      try {
        // 批量写入待办项
        const createdRecords = insertTodoRecords(db, scope, normalized.steps)
        // 创建计划后进入 Plan 阶段等待用户确认
        setTodoPhase(db, scope, 'plan')
        // 规划说明（可选）
        const explanation = asText(explanationInput).slice(0, 300)
        // 返回新建项、完整计划与阶段
        return {
          ok: true,
          data: {
            created: toPlanItems(createdRecords),
            plan: toPlanItems(listTodoRecords(db, scope)),
            phase: 'plan',
            ...(explanation ? { explanation } : {})
          }
        }
      } catch (err) {
        // 数据库异常转可读错误
        return { ok: false, error: err instanceof Error ? err.message : '创建待办计划失败' }
      }
    },

    update(idInput, patch) {
      // 校验会话归属
      const owned = ensureOwned()
      if (!owned.ok) return owned
      // 待办项 ID
      const id = asText(idInput)
      if (!id) return { ok: false, error: '缺少待办项 id' }
      // 取原待办项（带完整作用域过滤）
      const current = getTodoRecord(db, scope, id)
      if (!current) return { ok: false, error: '待办项不存在或无权访问' }
      // 待更新字段
      const nextStepRaw = patch?.step
      const nextStatusRaw = patch?.status
      // 是否传了 step
      const hasStep = nextStepRaw !== undefined
      // 是否传了 status
      const hasStatus = nextStatusRaw !== undefined
      // 至少改一项
      if (!hasStep && !hasStatus) return { ok: false, error: '至少提供 step 或 status 之一' }
      // 归一化后的字段
      let nextStep: string | undefined
      let nextStatus: PlanStepStatus | undefined
      // 校验步骤描述
      if (hasStep) {
        const step = asText(nextStepRaw)
        if (!step) return { ok: false, error: '步骤描述不能为空' }
        if (step.length > 120) return { ok: false, error: '单个步骤描述不能超过 120 字' }
        nextStep = step
      }
      // 校验状态
      if (hasStatus) {
        const status = asText(nextStatusRaw)
        // 完成必须走 todo_complete 以便强制填写完成说明
        if (status === 'completed') {
          return { ok: false, error: '完成待办项请调用 todo_complete，并填写完成说明 note' }
        }
        // 只允许待处理/进行中
        if (status !== 'pending' && status !== 'in_progress') {
          return { ok: false, error: 'status 只能是 pending 或 in_progress（完成请用 todo_complete）' }
        }
        nextStatus = status
      }
      // 已完成项不允许直接回退状态
      if (hasStatus && current.status === 'completed') {
        return { ok: false, error: '已完成的待办项不能直接改回 pending 或 in_progress' }
      }
      // 当前阶段
      const phase = getTodoPhase(db, scope)
      // 进入进行中必须处于 Execute 阶段
      if (nextStatus === 'in_progress') {
        if (phase !== 'execute') {
          return {
            ok: false,
            error: '当前处于 Plan 阶段，计划尚未确认执行；请等待用户确认并调用 todo_set_phase 切换到 execute 后再推进'
          }
        }
        // 同时最多一个进行中
        const other = findOtherInProgressTodo(db, scope, id)
        if (other) {
          return {
            ok: false,
            error: `已有进行中的待办项（id=${other.id}：${other.step}），请先完成或改回 pending`
          }
        }
      }
      try {
        // 更新数据库
        const updated = updateTodoRecord(db, scope, id, {
          ...(nextStep !== undefined ? { step: nextStep } : {}),
          ...(nextStatus !== undefined ? { status: nextStatus } : {})
        })
        // 并发变化导致查不到
        if (!updated) return { ok: false, error: '待办项不存在或无权访问' }
        // 返回更新后的单项与完整计划
        return {
          ok: true,
          data: {
            item: toPlanItems([updated])[0],
            plan: toPlanItems(listTodoRecords(db, scope)),
            phase: getTodoPhase(db, scope)
          }
        }
      } catch (err) {
        // 数据库异常转可读错误
        return { ok: false, error: err instanceof Error ? err.message : '更新待办项失败' }
      }
    },

    complete(idInput, noteInput) {
      // 校验会话归属
      const owned = ensureOwned()
      if (!owned.ok) return owned
      // 待办项 ID
      const id = asText(idInput)
      if (!id) return { ok: false, error: '缺少待办项 id' }
      // 完成说明必填
      const note = asText(noteInput)
      if (!note) {
        return { ok: false, error: '完成待办项必须填写完成说明或理由（note），不能为空' }
      }
      // 完成说明长度限制
      if (note.length > 500) {
        return { ok: false, error: '完成说明不能超过 500 字' }
      }
      // 取原待办项
      const current = getTodoRecord(db, scope, id)
      if (!current) return { ok: false, error: '待办项不存在或无权访问' }
      // 已完成不重复完成
      if (current.status === 'completed') {
        return { ok: false, error: '该待办项已完成，无需重复标记完成' }
      }
      // 必须处于 Execute 阶段才能标记完成
      const phase = getTodoPhase(db, scope)
      if (phase !== 'execute') {
        return {
          ok: false,
          error: '当前处于 Plan 阶段，计划尚未确认执行；请等待用户确认并调用 todo_set_phase 切换到 execute 后再完成待办项'
        }
      }
      try {
        // 标记完成并记录说明与完成时间
        const updated = updateTodoRecord(db, scope, id, {
          status: 'completed',
          note,
          completedAt: new Date().toISOString()
        })
        if (!updated) return { ok: false, error: '待办项不存在或无权访问' }
        // 返回完成后单项与完整计划
        return {
          ok: true,
          data: {
            item: toPlanItems([updated])[0],
            plan: toPlanItems(listTodoRecords(db, scope)),
            phase: getTodoPhase(db, scope)
          }
        }
      } catch (err) {
        // 数据库异常转可读错误
        return { ok: false, error: err instanceof Error ? err.message : '完成待办项失败' }
      }
    },

    remove(idInput, reasonInput) {
      // 校验会话归属
      const owned = ensureOwned()
      if (!owned.ok) return owned
      // 待办项 ID
      const id = asText(idInput)
      if (!id) return { ok: false, error: '缺少待办项 id' }
      // 取原项
      const current = getTodoRecord(db, scope, id)
      if (!current) return { ok: false, error: '待办项不存在或无权访问' }
      try {
        // 删除待办项
        const removed = deleteTodoRecord(db, scope, id)
        if (!removed) return { ok: false, error: '待办项不存在或无权访问' }
        // 读取剩余项
        const remaining = listTodoRecords(db, scope)
        // 清单被清空时同时清掉阶段
        if (remaining.length === 0) setTodoPhase(db, scope, null)
        // 移除原因只用于审计/返回说明（tool_calls 已记录参数）
        const reason = asText(reasonInput).slice(0, 300)
        // 返回被移除项、剩余计划与阶段
        return {
          ok: true,
          data: {
            removed: {
              ...toPlanItems([removed])[0],
              ...(reason ? { note: reason } : {})
            },
            plan: toPlanItems(remaining),
            phase: remaining.length === 0 ? null : getTodoPhase(db, scope)
          }
        }
      } catch (err) {
        // 数据库异常转可读错误
        return { ok: false, error: err instanceof Error ? err.message : '移除待办项失败' }
      }
    },

    list(scopeKindInput) {
      // 校验会话归属
      const owned = ensureOwned()
      if (!owned.ok) return owned
      // 查询范围，默认只查未完成
      const scopeKind = asText(scopeKindInput) || 'unfinished'
      if (scopeKind !== 'unfinished' && scopeKind !== 'all') {
        return { ok: false, error: 'scope 只能是 unfinished 或 all' }
      }
      try {
        // 读取全部记录
        const records = listTodoRecords(db, scope)
        // 按查询范围过滤
        const selected =
          scopeKind === 'all' ? records : records.filter((item) => item.status !== 'completed')
        // 统计
        const completed = records.filter((item) => item.status === 'completed').length
        // 返回列表、阶段与统计
        return {
          ok: true,
          data: {
            items: toPlanItems(selected),
            phase: getTodoPhase(db, scope),
            counts: {
              total: records.length,
              unfinished: records.length - completed,
              completed
            }
          }
        }
      } catch (err) {
        // 数据库异常转可读错误
        return { ok: false, error: err instanceof Error ? err.message : '查询待办项失败' }
      }
    },

    setPhase(phaseInput) {
      // 校验会话归属
      const owned = ensureOwned()
      if (!owned.ok) return owned
      // 阶段只允许 plan / execute
      const phase = asText(phaseInput)
      if (phase !== 'plan' && phase !== 'execute') {
        return { ok: false, error: 'phase 只能是 plan 或 execute' }
      }
      // 取当前全部待办
      const records = listTodoRecords(db, scope)
      // 没有清单时不能设置阶段
      if (records.length === 0) {
        return { ok: false, error: '当前会话还没有待办计划，请先调用 todo_create 创建计划' }
      }
      // 切到执行阶段必须还有未完成项
      if (phase === 'execute') {
        const unfinished = records.filter((item) => item.status !== 'completed')
        if (unfinished.length === 0) {
          return { ok: false, error: '当前没有未完成的待办项，无需进入执行阶段' }
        }
      }
      try {
        // 写入阶段
        setTodoPhase(db, scope, phase)
        // 返回最新阶段与计划
        return {
          ok: true,
          data: {
            phase,
            plan: toPlanItems(records)
          }
        }
      } catch (err) {
        // 数据库异常转可读错误
        return { ok: false, error: err instanceof Error ? err.message : '切换计划阶段失败' }
      }
    },

    replan(stepsInput, explanationInput) {
      // 校验会话归属
      const owned = ensureOwned()
      if (!owned.ok) return owned
      // 归一化新步骤（至少 2 项、最多 12 项、不重复）
      const normalized = normalizeSteps(stepsInput)
      if (!normalized.ok) return normalized
      // 当前已有待办
      const before = listTodoRecords(db, scope)
      // 没有计划时引导先创建
      if (before.length === 0) {
        return { ok: false, error: '当前会话还没有待办计划，请先调用 todo_create 创建计划' }
      }
      // 重规划说明（可选）
      const explanation = asText(explanationInput).slice(0, 500)
      try {
        // 原子替换全部未完成项，已完成项保留为历史
        removeUnfinishedTodoRecords(db, scope)
        // 写入新的待执行步骤
        const created = insertTodoRecords(db, scope, normalized.steps)
        // 重规划后回到 Plan 阶段，由用户确认后再执行
        setTodoPhase(db, scope, 'plan')
        // 读取完整清单（含已完成历史）
        const plan = toPlanItems(listTodoRecords(db, scope))
        // 返回新创建步骤、完整计划与阶段
        return {
          ok: true,
          data: {
            created: toPlanItems(created),
            plan,
            phase: 'plan',
            ...(explanation ? { explanation } : {})
          }
        }
      } catch (err) {
        // 数据库异常转可读错误
        return { ok: false, error: err instanceof Error ? err.message : '重新规划待办失败' }
      }
    },

    getContext() {
      // 复用独立上下文生成函数，保证每步注入内容一致
      return buildTodoPromptContext(db, scope)
    }
  }
}