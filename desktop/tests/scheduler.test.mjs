/**
 * 阶段 8 定时任务测试（Node 内置 node:test + node:sqlite）。
 * 覆盖：周期校验与下一次触发时间计算、任务仓储账号隔离、到期扫描、
 * 原子占用、异常中断恢复续跑、完成回写运行历史与删除清理。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/scheduler-test-build'
const { SCHEMA_SQL } = require(`${buildRoot}/main/local-db/schema.js`)
const {
  normalizeScheduledSchedule,
  computeNextRunAt,
  describeScheduledTaskSchedule
} = require(`${buildRoot}/main/agent/scheduler/schedule.js`)
const {
  listScheduledTasks,
  getScheduledTaskRecord,
  getScheduledTaskView,
  createScheduledTask,
  updateScheduledTask,
  deleteScheduledTask,
  setScheduledTaskEnabled,
  listDueScheduledTasks,
  listRunningScheduledTasks,
  recoverInterruptedScheduledTasks,
  claimScheduledTask,
  claimScheduledTaskManual,
  setScheduledTaskRunningConversation,
  finishScheduledTask,
  listScheduledTaskRuns
} = require(`${buildRoot}/main/local-db/repositories/scheduled-tasks.js`)

/** 新建带完整 schema 的内存库。 */
function createMemoryDb() {
  // 内存 SQLite
  const db = new DatabaseSync(':memory:')
  // 建表
  db.exec(SCHEMA_SQL)
  // 返回连接
  return db
}

/** 构造一条合法任务保存记录。 */
function makeTaskInput(overrides = {}) {
  // 默认 2026-12-24 10:00 本地时间之后的一小时
  const nextRunAt = new Date(2026, 11, 24, 11, 0, 0).toISOString()
  // 合并覆盖项
  return {
    name: '测试任务',
    prompt: '请输出今日提醒',
    scheduleKind: 'once',
    scheduleExpr: nextRunAt,
    nextRunAt,
    profileId: 'profile-1',
    mode: 'craft',
    permissionMode: 'on_demand',
    projectId: '',
    enabled: true,
    ...overrides
  }
}

test('周期校验：once / interval / daily / weekly 与非法输入', () => {
  // 基准时间 2026-12-23 10:00 本地时间（周三）
  const now = new Date(2026, 11, 23, 10, 0, 0).getTime()
  // 单次未来时间合法
  const once = normalizeScheduledSchedule('once', new Date(2026, 11, 23, 12, 30, 0).toISOString(), now)
  assert.equal(once.ok, true)
  assert.equal(once.schedule.nextRunAt, new Date(2026, 11, 23, 12, 30, 0).toISOString())
  // 单次过去时间拒绝
  const past = normalizeScheduledSchedule('once', new Date(2026, 11, 23, 9, 0, 0).toISOString(), now)
  assert.equal(past.ok, false)
  assert.match(past.message, /晚于当前时间/)
  // 固定间隔
  const interval = normalizeScheduledSchedule('interval', '15', now)
  assert.equal(interval.ok, true)
  assert.equal(interval.schedule.expr, '15')
  assert.equal(interval.schedule.nextRunAt, new Date(now + 15 * 60_000).toISOString())
  assert.equal(describeScheduledTaskSchedule('interval', '15'), '每 15 分钟')
  // 非法间隔拒绝
  assert.equal(normalizeScheduledSchedule('interval', '0', now).ok, false)
  assert.equal(normalizeScheduledSchedule('interval', 'abc', now).ok, false)
  // 每天：当天时间已过则顺延到明天
  const daily = normalizeScheduledSchedule('daily', '09:30', now)
  assert.equal(daily.ok, true)
  assert.equal(daily.schedule.expr, '09:30')
  assert.equal(daily.schedule.nextRunAt, new Date(2026, 11, 24, 9, 30, 0).toISOString())
  // 每天：当天时间未到则今天执行
  const dailyLater = normalizeScheduledSchedule('daily', '18:00', now)
  assert.equal(dailyLater.schedule.nextRunAt, new Date(2026, 11, 23, 18, 0, 0).toISOString())
  // 每周：周三选周一，应排到下周一
  const weekly = normalizeScheduledSchedule('weekly', '1,09:00', now)
  assert.equal(weekly.ok, true)
  assert.equal(weekly.schedule.nextRunAt, new Date(2026, 11, 28, 9, 0, 0).toISOString())
  assert.equal(describeScheduledTaskSchedule('weekly', '1,09:00'), '每周一 09:00')
  // 非法格式拒绝
  assert.equal(normalizeScheduledSchedule('daily', '25:00', now).ok, false)
  assert.equal(normalizeScheduledSchedule('weekly', '8,09:00', now).ok, false)
  assert.equal(normalizeScheduledSchedule('unknown', 'x', now).ok, false)
  // 单次任务下一次计算：过期返回空串
  assert.equal(computeNextRunAt('once', new Date(now - 1000).toISOString(), now), '')
})

test('定时任务仓储：账号隔离、更新、启停、到期查询与删除', () => {
  // 内存库
  const db = createMemoryDb()
  // 两个账号作用域
  const scopeA = { tenantId: 'tenant-a', userId: 'user-a' }
  const scopeB = { tenantId: 'tenant-b', userId: 'user-b' }
  // A 创建一条已到期任务
  const dueInput = makeTaskInput({ nextRunAt: new Date(Date.now() - 60_000).toISOString() })
  const created = createScheduledTask(db, scopeA, dueInput)
  assert.equal(created.status, 'idle')
  assert.equal(created.enabled, true)
  // A 列表可见
  assert.equal(listScheduledTasks(db, scopeA).length, 1)
  // B 看不到也改不了
  assert.equal(listScheduledTasks(db, scopeB).length, 0)
  assert.equal(getScheduledTaskView(db, scopeB, created.id), undefined)
  assert.equal(deleteScheduledTask(db, scopeB, created.id), false)
  assert.equal(updateScheduledTask(db, scopeB, created.id, makeTaskInput({ name: '越权修改' })), undefined)
  // A 更新名称与周期
  const updated = updateScheduledTask(
    db,
    scopeA,
    created.id,
    makeTaskInput({ name: '每天提醒', scheduleKind: 'daily', scheduleExpr: '09:00', nextRunAt: new Date(Date.now() + 3600_000).toISOString() })
  )
  assert.equal(updated.name, '每天提醒')
  assert.equal(updated.scheduleKind, 'daily')
  // 停用后 next_run_at 清空且不会到期
  const disabled = setScheduledTaskEnabled(db, scopeA, created.id, false, '')
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.nextRunAt, '')
  assert.equal(listDueScheduledTasks(db, new Date(Date.now() + 1000).toISOString()).length, 0)
  // 重新启用并设置过去时间，应在到期查询里出现
  setScheduledTaskEnabled(db, scopeA, created.id, true, new Date(Date.now() - 1000).toISOString())
  const due = listDueScheduledTasks(db, new Date(Date.now()).toISOString())
  assert.equal(due.length, 1)
  assert.equal(due[0].tenantId, 'tenant-a')
  assert.equal(due[0].userId, 'user-a')
  // 删除只删自己的，A 删除后任务与历史都清理
  assert.equal(deleteScheduledTask(db, scopeA, created.id), true)
  assert.equal(listScheduledTasks(db, scopeA).length, 0)
  assert.equal(listScheduledTaskRuns(db, scopeA, created.id).length, 0)
})

test('定时任务调度状态：原子占用、重启恢复续跑、完成回写与运行历史', () => {
  // 内存库
  const db = createMemoryDb()
  // 作用域
  const scope = { tenantId: 'tenant-a', userId: 'user-a' }
  // 当前时间
  const now = new Date()
  // 创建已到期周期任务
  const task = createScheduledTask(
    db,
    scope,
    makeTaskInput({
      scheduleKind: 'interval',
      scheduleExpr: '30',
      nextRunAt: new Date(now.getTime() - 1000).toISOString()
    })
  )
  // 读取带账号归属的完整记录
  const taskRecord = getScheduledTaskRecord(db, scope, task.id)
  // 第一次占用成功
  assert.equal(claimScheduledTask(db, taskRecord, now.toISOString()), true)
  // 运行中再次占用失败，防止重复执行
  assert.equal(claimScheduledTask(db, taskRecord, now.toISOString()), false)
  // 手动占用也失败
  assert.equal(claimScheduledTaskManual(db, taskRecord, now.toISOString()), false)
  // 模拟执行器创建会话、写入用户消息与 running 运行记录后被进程强杀
  const orphanConvId = 'conv-orphan'
  db.prepare(
    `INSERT INTO conversations (id, tenant_id, user_id, title, message_count, created_at, updated_at)
     VALUES (?, 'tenant-a', 'user-a', '定时·测试任务', 1, ?, ?)`
  ).run(orphanConvId, now.toISOString(), now.toISOString())
  // 写入孤儿会话的用户消息
  db.prepare(
    `INSERT INTO messages (id, conversation_id, tenant_id, user_id, role, content, created_at)
     VALUES ('msg-orphan-user', ?, 'tenant-a', 'user-a', 'user', '请输出今日提醒', ?)`
  ).run(orphanConvId, now.toISOString())
  // 写入仍处于 running 的 Agent 运行记录
  db.prepare(
    `INSERT INTO agent_runs (id, tenant_id, user_id, conversation_id, message_id, status, started_at, duration_ms, events_json, created_at, updated_at)
     VALUES ('run-orphan', 'tenant-a', 'user-a', ?, 'msg-orphan-assistant', 'running', ?, 0, '[]', ?, ?)`
  ).run(orphanConvId, now.toISOString(), now.toISOString(), now.toISOString())
  // 记录运行中会话，模拟执行器创建会话后的落库
  setScheduledTaskRunningConversation(db, taskRecord, orphanConvId, now.toISOString())
  // 到期扫描会跳过 running
  assert.equal(listDueScheduledTasks(db, new Date(now.getTime() + 1000).toISOString()).length, 0)
  // 重启恢复：running 变回 idle，next_run_at 重置为当前时间以便续跑
  assert.equal(listRunningScheduledTasks(db).length, 1)
  const recoveredAt = new Date(now.getTime() + 5000).toISOString()
  assert.equal(recoverInterruptedScheduledTasks(db, recoveredAt), 1)
  const recovered = getScheduledTaskRecord(db, scope, task.id)
  assert.equal(recovered.status, 'idle')
  assert.equal(recovered.nextRunAt, recoveredAt)
  assert.match(recovered.lastError, /重新排队/)
  // 运行中字段清空且最近会话指向被中断的孤儿会话
  assert.equal(recovered.runningConversationId, '')
  assert.equal(recovered.runningStartedAt, '')
  assert.equal(recovered.lastConversationId, orphanConvId)
  // 中断运行已写入一条失败历史，运行次数加一
  assert.equal(recovered.runCount, 1)
  const interruptedRuns = listScheduledTaskRuns(db, scope, task.id)
  assert.equal(interruptedRuns.length, 1)
  assert.equal(interruptedRuns[0].status, 'error')
  assert.equal(interruptedRuns[0].conversationId, orphanConvId)
  assert.match(interruptedRuns[0].error, /重新排队/)
  // 孤儿会话被补上中断说明，running 运行记录改为 aborted
  const orphanMessages = db.prepare('SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY rowid').all(orphanConvId)
  assert.equal(orphanMessages.length, 2)
  assert.equal(orphanMessages[1].role, 'assistant')
  assert.match(orphanMessages[1].content, /\[任务中断\]/)
  const orphanRun = db.prepare('SELECT status FROM agent_runs WHERE id = ?').get('run-orphan')
  assert.equal(orphanRun.status, 'aborted')
  // 会话消息数同步更新为 2
  const orphanConv = db.prepare('SELECT message_count FROM conversations WHERE id = ?').get(orphanConvId)
  assert.equal(Number(orphanConv.message_count), 2)
  // 再次占用并完成一次运行
  assert.equal(claimScheduledTask(db, recovered, recoveredAt), true)
  // 下一次运行时间按 30 分钟后计算
  const nextRunAt = computeNextRunAt('interval', '30', Date.now())
  const finished = finishScheduledTask(db, recovered, {
    status: 'success',
    startedAt: recoveredAt,
    finishedAt: new Date(now.getTime() + 10000).toISOString(),
    durationMs: 1234,
    conversationId: 'conv-1',
    result: '执行完成',
    error: '',
    nextRunAt,
    enabledAfter: true
  })
  assert.equal(finished.status, 'success')
  assert.equal(finished.runCount, 2)
  assert.equal(finished.lastConversationId, 'conv-1')
  assert.equal(finished.lastResult, '执行完成')
  assert.equal(finished.nextRunAt, nextRunAt)
  assert.equal(finished.enabled, true)
  // 运行历史可读取：最近一次成功排在最前
  const runs = listScheduledTaskRuns(db, scope, task.id)
  assert.equal(runs.length, 2)
  assert.equal(runs[0].status, 'success')
  assert.equal(runs[0].conversationId, 'conv-1')
  // 另一个账号读不到历史
  assert.equal(listScheduledTaskRuns(db, { tenantId: 'tenant-b', userId: 'user-b' }, task.id).length, 0)
  // 单次任务结束自动停用
  const onceTask = createScheduledTask(db, scope, makeTaskInput({ name: '单次' }))
  // 手动占用停用任务也允许
  setScheduledTaskEnabled(db, scope, onceTask.id, false, '')
  const disabledRecord = getScheduledTaskRecord(db, scope, onceTask.id)
  assert.equal(claimScheduledTaskManual(db, disabledRecord, now.toISOString()), true)
  const onceFinished = finishScheduledTask(db, disabledRecord, {
    status: 'error',
    startedAt: now.toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: 100,
    conversationId: '',
    result: '',
    error: '模型不存在',
    nextRunAt: '',
    enabledAfter: false
  })
  assert.equal(onceFinished.status, 'error')
  assert.equal(onceFinished.enabled, false)
  assert.equal(onceFinished.lastError, '模型不存在')
})