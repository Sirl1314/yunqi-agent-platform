/**
 * 定时任务调度服务（阶段 8）：
 * - 每 15 秒扫描所有租户本地库中到期的任务并顺序执行；
 * - 应用启动时把遗留 running 任务重新排队，实现进程重启续跑；
 * - IPC 触发立即运行时通过与定时调度相同的占用与回写流程，避免重复执行。
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../../local-db/client'
import {
  claimScheduledTask,
  claimScheduledTaskManual,
  finishScheduledTask,
  getScheduledTaskRecord,
  listDueScheduledTasks,
  recoverInterruptedScheduledTasks
} from '../../local-db/repositories'
import type { ScheduledTaskRecord, ScheduledTaskScope } from '../../local-db/repositories'
import { computeNextRunAt } from './schedule'
import { executeScheduledTask } from './runner'

/** 调度扫描间隔（毫秒）。 */
const SCAN_INTERVAL_MS = 15_000

/** 每轮最多执行的任务数，避免一次扫描阻塞过久。 */
const MAX_TASKS_PER_TICK = 5

/** 用户数据目录，由主进程启动时传入。 */
let schedulerUserDataDir = ''

/** 周期扫描定时器。 */
let intervalTimer: NodeJS.Timeout | null = null

/** 立即唤醒定时器。 */
let quickTimer: NodeJS.Timeout | null = null

/** 是否已有扫描在执行。 */
let tickInFlight = false

/** 扫描期间是否又收到唤醒请求。 */
let pendingWake = false

/** 正在执行的任务 ID，防止同一任务被并发占用。 */
const runningTaskIds = new Set<string>()

/** 列出所有已存在本地库的租户连接。 */
function listTenantDatabases(): DatabaseSync[] {
  // 没初始化用户目录时返回空
  if (!schedulerUserDataDir) return []
  // 租户库根目录
  const tenantsDir = join(schedulerUserDataDir, 'tenants')
  // 目录还不存在说明没有本地数据
  if (!existsSync(tenantsDir)) return []
  // 结果列表
  const dbs: DatabaseSync[] = []
  try {
    // 遍历租户子目录
    for (const entry of readdirSync(tenantsDir, { withFileTypes: true })) {
      // 跳过非目录
      if (!entry.isDirectory()) continue
      // 只处理安全目录名
      if (!/^[A-Za-z0-9_-]+$/.test(entry.name)) continue
      // 只处理已存在 app.db 的租户，避免为陌生目录建库
      if (!existsSync(join(tenantsDir, entry.name, 'app.db'))) continue
      try {
        // 打开或复用租户库
        dbs.push(openDatabase({ userDataDir: schedulerUserDataDir, tenantId: entry.name }))
      } catch {
        // 单个损坏库不影响其他租户
      }
    }
  } catch {
    // 读取目录失败返回已收集结果
  }
  // 返回连接列表
  return dbs
}

/** 执行一个已经被占用的任务并回写状态与运行历史。 */
async function runClaimedTask(
  db: DatabaseSync,
  task: ScheduledTaskRecord,
  manual: boolean
): Promise<void> {
  // 登记运行中，阻止重复调度
  runningTaskIds.add(task.id)
  try {
    // 调用无界面执行器
    const outcome = await executeScheduledTask(db, task)
    // 计算本次结束后的下次运行时间与启用状态
    let nextRunAt = ''
    // 定时触发且为周期任务时，从当前时间推算下一次；单次任务执行后自动停用
    if (manual) {
      // 手动运行不改动原调度计划
      nextRunAt = task.enabled ? task.nextRunAt : ''
    } else if (task.enabled && task.scheduleKind !== 'once') {
      // 周期任务按当前时间推算下一次
      nextRunAt = computeNextRunAt(task.scheduleKind, task.scheduleExpr, Date.now())
    }
    // 任务结束后是否继续启用
    const enabledAfter = manual ? task.enabled : task.enabled && task.scheduleKind !== 'once'
    // 回写任务状态、运行历史与结果摘要
    finishScheduledTask(db, task, {
      status: outcome.ok ? 'success' : 'error',
      startedAt: new Date(Date.now() - outcome.durationMs).toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: outcome.durationMs,
      conversationId: outcome.conversationId,
      result: outcome.ok ? outcome.result : outcome.result || '',
      error: outcome.ok ? '' : outcome.error || '定时任务执行失败',
      nextRunAt,
      enabledAfter
    })
  } catch (err) {
    // 执行器理论不抛错，这里兜底避免任务一直停在 running
    try {
      finishScheduledTask(db, task, {
        status: 'error',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 0,
        conversationId: '',
        result: '',
        error: err instanceof Error ? err.message : '定时任务执行异常',
        nextRunAt: manual ? (task.enabled ? task.nextRunAt : '') : task.scheduleKind === 'once' ? '' : computeNextRunAt(task.scheduleKind, task.scheduleExpr, Date.now()),
        enabledAfter: manual ? task.enabled : task.enabled && task.scheduleKind !== 'once'
      })
    } catch {
      // 回写失败只能忽略，下次启动恢复 running 任务
    }
  } finally {
    // 移除运行中标记
    runningTaskIds.delete(task.id)
  }
}

/** 执行一轮到期任务扫描。 */
async function tick(): Promise<void> {
  // 已有扫描在执行则记下待扫描标记，结束后再跑一轮
  if (tickInFlight) {
    pendingWake = true
    return
  }
  // 标记扫描中
  tickInFlight = true
  try {
    // 本轮已处理数量
    let processed = 0
    // 当前时间
    const nowIso = new Date().toISOString()
    // 遍历所有租户库
    for (const db of listTenantDatabases()) {
      // 查询当前到期任务
      const dueTasks = listDueScheduledTasks(db, nowIso)
      // 逐个占用并执行
      for (const task of dueTasks) {
        // 达到单轮上限后留待下一轮
        if (processed >= MAX_TASKS_PER_TICK) {
          pendingWake = true
          break
        }
        // 跳过本进程正在执行的任务
        if (runningTaskIds.has(task.id)) continue
        // 原子占用任务
        if (!claimScheduledTask(db, task, new Date().toISOString())) continue
        // 计数加一
        processed += 1
        // 顺序执行并等待完成
        await runClaimedTask(db, task, false)
      }
      // 本轮已满时跳出租户循环
      if (processed >= MAX_TASKS_PER_TICK) break
    }
  } finally {
    // 结束扫描标记
    tickInFlight = false
    // 如果扫描期间有新的唤醒请求或本轮达到上限，稍后再扫一次
    if (pendingWake) {
      pendingWake = false
      scheduleQuickTick(500)
    }
  }
}

/** 安排一次延迟不久的扫描。 */
function scheduleQuickTick(delayMs: number): void {
  // 未初始化时不调度
  if (!intervalTimer) return
  // 已有更快或待执行定时器时先清掉，避免堆积
  if (quickTimer) clearTimeout(quickTimer)
  // 延迟执行
  quickTimer = setTimeout(() => {
    // 清空句柄
    quickTimer = null
    // 执行扫描
    void tick()
  }, Math.max(0, delayMs))
}

/** 唤醒调度器立即扫描一次（手动运行或测试用）。 */
export function wakeScheduler(): void {
  // 安排很快执行
  scheduleQuickTick(100)
}

/** 启动定时任务调度器：恢复中断任务、注册周期扫描并立即扫描一次。 */
export function startScheduler(userDataDir: string): void {
  // 已启动则不重复启动
  if (intervalTimer) return
  // 保存用户数据目录
  schedulerUserDataDir = userDataDir
  // 当前时间
  const nowIso = new Date().toISOString()
  // 恢复上次退出时遗留的运行中任务
  for (const db of listTenantDatabases()) {
    try {
      // 标记为重新排队
      recoverInterruptedScheduledTasks(db, nowIso)
    } catch {
      // 单个库恢复失败不影响其他租户
    }
  }
  // 注册周期扫描
  intervalTimer = setInterval(() => {
    // 到点扫描
    void tick()
  }, SCAN_INTERVAL_MS)
  // 不阻止进程退出
  intervalTimer.unref?.()
  // 启动后马上扫描一次，处理停机期间错过的任务
  scheduleQuickTick(300)
}

/** 停止调度器（应用退出或测试清理用）。 */
export function stopScheduler(): void {
  // 清理周期定时器
  if (intervalTimer) clearInterval(intervalTimer)
  // 清理唤醒定时器
  if (quickTimer) clearTimeout(quickTimer)
  // 重置句柄
  intervalTimer = null
  quickTimer = null
  // 重置待扫描标记
  pendingWake = false
}

/** 阶段 30：是否有正在运行的定时任务，供更新器判断能否立即重启安装。 */
export function hasRunningScheduledTasks(): boolean {
  // 正在执行的任务集合非空即视为有任务在运行
  return runningTaskIds.size > 0
}

/** 立即手动运行一次任务：异步执行，立即返回是否成功占用。 */
export function startScheduledTaskNow(
  db: DatabaseSync,
  scope: ScheduledTaskScope,
  taskId: string
): { ok: boolean; message?: string } {
  // 读取任务并校验归属
  const task = getScheduledTaskRecord(db, scope, taskId)
  // 不存在或越权
  if (!task) return { ok: false, message: '任务不存在或无权运行' }
  // 正在运行禁止重复触发
  if (task.status === 'running' || runningTaskIds.has(task.id)) {
    return { ok: false, message: '任务正在运行中，请稍候' }
  }
  // 原子占用任务
  if (!claimScheduledTaskManual(db, task, new Date().toISOString())) {
    return { ok: false, message: '任务正在运行中，请稍候' }
  }
  // 异步执行，不阻塞 IPC
  void runClaimedTask(db, task, true)
  // 返回已开始
  return { ok: true, message: '任务已开始运行' }
}