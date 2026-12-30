/**
 * 定时任务 IPC（阶段 8）：
 * - scheduler:list / save / delete / toggle / runNow / runs；
 * - 所有入口先校验登录，再按当前租户 + 用户隔离读写本地库；
 * - 立即运行只负责占用任务并异步执行，界面通过刷新列表查看状态与结果。
 */
import { app, ipcMain } from 'electron'
import type { DatabaseSync } from 'node:sqlite'
import type {
  PermissionMode,
  ScheduledTaskListResult,
  ScheduledTaskRunsResult,
  ScheduledTaskSaveInput
} from '@shared/models'
import { readSession } from '../auth/session-store'
import { openDatabase } from '../local-db/client'
import {
  createScheduledTask,
  deleteScheduledTask,
  getProject,
  getScheduledTaskRecord,
  listScheduledTaskRuns,
  listScheduledTasks,
  normalizeScheduledTaskName,
  normalizeScheduledTaskPrompt,
  setScheduledTaskEnabled,
  updateScheduledTask
} from '../local-db/repositories'
import { isValidProfileId } from '../models/store'
import { normalizeAgentMode } from '../agent/agent-mode'
import { computeNextRunAt, normalizeScheduledSchedule } from '../agent/scheduler/schedule'
import { startScheduledTaskNow } from '../agent/scheduler/service'

/** 鉴权并打开当前租户本地库；未登录返回 null。 */
function requireUserDb(): { db: DatabaseSync; tenantId: string; userId: string } | null {
  // 读本地登录会话
  const session = readSession()
  // 未登录直接拒绝
  if (!session) return null
  // 打开当前租户本地库
  const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
  // 返回库与账号身份
  return { db, tenantId: session.tenantId, userId: session.userId }
}

/** 规范化权限模式。 */
function normalizePermissionMode(value: unknown): PermissionMode {
  // 只接受三种合法值
  if (value === 'always_ask' || value === 'allow_all' || value === 'on_demand') return value
  // 缺省按需确认
  return 'on_demand'
}

/** 注册定时任务相关 IPC（scheduler:*）。 */
export function registerSchedulerIpc(): void {
  // 列出当前账号全部定时任务
  ipcMain.handle('scheduler:list', (): ScheduledTaskListResult => {
    // 鉴权
    const ctx = requireUserDb()
    // 未登录返回空列表
    if (!ctx) return { ok: false, message: '请先登录后再查看定时任务', tasks: [] }
    try {
      // 按租户 + 用户查询
      const tasks = listScheduledTasks(ctx.db, { tenantId: ctx.tenantId, userId: ctx.userId })
      // 返回结果
      return { ok: true, tasks }
    } catch (error) {
      // 异常转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '读取定时任务失败', tasks: [] }
    }
  })

  // 新建或更新定时任务
  ipcMain.handle(
    'scheduler:save',
    (_event, payload: ScheduledTaskSaveInput): ScheduledTaskListResult => {
      // 鉴权
      const ctx = requireUserDb()
      // 未登录拒绝
      if (!ctx) return { ok: false, message: '请先登录后再保存定时任务', tasks: [] }
      // 账号作用域
      const scope = { tenantId: ctx.tenantId, userId: ctx.userId }
      try {
        // 校验名称与提示词
        const name = normalizeScheduledTaskName(payload?.name)
        // 校验提示词
        const prompt = normalizeScheduledTaskPrompt(payload?.prompt)
        // 校验模型配置 ID 非空
        const profileId = String(payload?.profileId ?? '').trim()
        // 模型配置不能为空
        if (!profileId) return { ok: false, message: '请选择模型', tasks: [] }
        // 确认模型配置属于当前账号（阶段 21H：兼容云端网关目录虚拟 ID）
        if (!isValidProfileId(scope, profileId)) {
          return { ok: false, message: '模型配置不存在或已删除，请重新选择', tasks: [] }
        }
        // 校验周期配置
        const schedule = normalizeScheduledSchedule(payload?.scheduleKind, payload?.scheduleExpr)
        // 周期不合法直接返回
        if (!schedule.ok) return { ok: false, message: schedule.message, tasks: [] }
        // 校验可选项目归属
        const projectId = String(payload?.projectId ?? '').trim()
        // 指定项目时必须存在且属于当前账号
        if (projectId && !getProject(ctx.db, ctx.tenantId, ctx.userId, projectId)) {
          return { ok: false, message: '项目不存在或无权访问', tasks: [] }
        }
        // 组装规范化保存记录
        const record = {
          name,
          prompt,
          scheduleKind: payload.scheduleKind,
          scheduleExpr: schedule.schedule.expr,
          nextRunAt: schedule.schedule.nextRunAt,
          profileId,
          mode: normalizeAgentMode(payload?.mode),
          permissionMode: normalizePermissionMode(payload?.permissionMode),
          projectId,
          enabled: payload?.enabled !== false
        }
        // 编辑还是新建
        const id = String(payload?.id ?? '').trim()
        // 保存结果
        let task
        // 有 ID 时更新
        if (id) {
          task = updateScheduledTask(ctx.db, scope, id, record)
          // 不存在或越权
          if (!task) return { ok: false, message: '任务不存在或无权修改', tasks: [] }
        } else {
          // 新建任务
          task = createScheduledTask(ctx.db, scope, record)
        }
        // 返回最新列表与保存的任务
        const tasks = listScheduledTasks(ctx.db, scope)
        // 返回结果
        return { ok: true, tasks, task, message: id ? '定时任务已更新' : '定时任务已创建' }
      } catch (error) {
        // 异常转可读提示
        return { ok: false, message: error instanceof Error ? error.message : '保存定时任务失败', tasks: [] }
      }
    }
  )

  // 删除定时任务
  ipcMain.handle('scheduler:delete', (_event, id: string): ScheduledTaskListResult => {
    // 鉴权
    const ctx = requireUserDb()
    // 未登录拒绝
    if (!ctx) return { ok: false, message: '请先登录后再删除定时任务', tasks: [] }
    // 账号作用域
    const scope = { tenantId: ctx.tenantId, userId: ctx.userId }
    try {
      // 按归属删除
      const deleted = deleteScheduledTask(ctx.db, scope, String(id ?? ''))
      // 不存在或越权
      if (!deleted) return { ok: false, message: '任务不存在或无权删除', tasks: [] }
      // 返回最新列表
      return { ok: true, tasks: listScheduledTasks(ctx.db, scope), message: '定时任务已删除' }
    } catch (error) {
      // 异常转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '删除定时任务失败', tasks: [] }
    }
  })

  // 启用或停用定时任务
  ipcMain.handle(
    'scheduler:toggle',
    (_event, payload: { id?: string; enabled?: boolean }): ScheduledTaskListResult => {
      // 鉴权
      const ctx = requireUserDb()
      // 未登录拒绝
      if (!ctx) return { ok: false, message: '请先登录后再操作定时任务', tasks: [] }
      // 账号作用域
      const scope = { tenantId: ctx.tenantId, userId: ctx.userId }
      try {
        // 读取任务并校验归属
        const task = getScheduledTaskRecord(ctx.db, scope, String(payload?.id ?? ''))
        // 不存在或越权
        if (!task) return { ok: false, message: '任务不存在或无权修改', tasks: [] }
        // 目标启用状态
        const enabled = payload?.enabled === true
        // 启用时重新计算下次运行时间
        let nextRunAt = ''
        // 只有启用才计算
        if (enabled) {
          // 单次任务重新计算时原时间已过会返回空串
          nextRunAt = computeNextRunAt(task.scheduleKind, task.scheduleExpr, Date.now())
          // 单次时间已过拒绝启用
          if (!nextRunAt) return { ok: false, message: '单次任务时间已过，请编辑时间后再启用', tasks: [] }
        }
        // 更新启停状态
        const updated = setScheduledTaskEnabled(ctx.db, scope, task.id, enabled, nextRunAt)
        // 返回最新列表
        return {
          ok: true,
          tasks: listScheduledTasks(ctx.db, scope),
          task: updated,
          message: enabled ? '定时任务已启用' : '定时任务已停用'
        }
      } catch (error) {
        // 异常转可读提示
        return { ok: false, message: error instanceof Error ? error.message : '更新定时任务失败', tasks: [] }
      }
    }
  )

  // 立即运行一次
  ipcMain.handle('scheduler:runNow', (_event, id: string) => {
    // 鉴权
    const ctx = requireUserDb()
    // 未登录拒绝
    if (!ctx) return { ok: false, message: '请先登录后再运行定时任务' }
    // 账号作用域
    const scope = { tenantId: ctx.tenantId, userId: ctx.userId }
    try {
      // 交给调度服务占用并异步执行
      return startScheduledTaskNow(ctx.db, scope, String(id ?? ''))
    } catch (error) {
      // 异常转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '启动定时任务失败' }
    }
  })

  // 读取某个任务的运行历史
  ipcMain.handle(
    'scheduler:runs',
    (_event, payload: { taskId?: string; limit?: number }): ScheduledTaskRunsResult => {
      // 鉴权
      const ctx = requireUserDb()
      // 未登录拒绝
      if (!ctx) return { ok: false, message: '请先登录后再查看运行历史', runs: [] }
      // 账号作用域
      const scope = { tenantId: ctx.tenantId, userId: ctx.userId }
      try {
        // 先用带归属校验的列表判断任务是否存在
        const taskId = String(payload?.taskId ?? '').trim()
        // 确认任务归属
        if (!getScheduledTaskRecord(ctx.db, scope, taskId)) {
          return { ok: false, message: '任务不存在或无权查看', runs: [] }
        }
        // 查询最近运行记录
        const runs = listScheduledTaskRuns(ctx.db, scope, taskId, Number(payload?.limit) || 20)
        // 返回结果
        return { ok: true, runs }
      } catch (error) {
        // 异常转可读提示
        return { ok: false, message: error instanceof Error ? error.message : '读取运行历史失败', runs: [] }
      }
    }
  )
}