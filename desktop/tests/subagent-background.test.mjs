/**
 * 阶段 20B 子 Agent 会话持久化与后台运行离线测试（node:test + node:sqlite，不调用任何模型）。
 * 覆盖：子 Agent 运行记录仓储（创建/更新/查询/作用域隔离/消息裁剪/一次性消费注入）；
 * subagent_run 的 session_id 继续参数透传与返回；后台派发与状态查询工具行为。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { SCHEMA_SQL } = require(`${buildRoot}/main/local-db/schema.js`)
const {
  createSubagentRun,
  updateSubagentRun,
  getSubagentRun,
  listSubagentRuns,
  consumeBackgroundResults,
  countSubagentRuns,
  trimSubagentMessages,
  markAllRunningSubagentRunsInterrupted
} = require(`${buildRoot}/main/local-db/repositories/subagent-runs.js`)
const {
  createSubagentTool,
  createSubagentBackgroundTool,
  createSubagentBackgroundStatusTool
} = require(`${buildRoot}/main/agent/tools/subagent-tool.js`)

/** 新建带完整 schema 的内存库。 */
function createMemoryDb() {
  // 内存 SQLite
  const db = new DatabaseSync(':memory:')
  // 建表
  db.exec(SCHEMA_SQL)
  return db
}

/** 测试作用域。 */
function makeScope(conversationId = 'conv-1') {
  return { tenantId: 'tenant-a', userId: 'user-1', conversationId }
}

test('子 Agent 运行记录：创建、更新、读取与作用域隔离', () => {
  // 构造环境
  const db = createMemoryDb()
  const scope = makeScope()
  // 创建前台记录
  const record = createSubagentRun(db, scope, { agent: '', runMode: 'foreground', taskSummary: '调研楼盘 A' })
  // 初始状态为 running
  assert.equal(record.status, 'running')
  assert.equal(record.runMode, 'foreground')
  assert.equal(record.taskSummary, '调研楼盘 A')
  // 更新为完成态并写入消息历史
  updateSubagentRun(db, scope, record.id, {
    status: 'completed',
    result: '结论：楼盘 A 单价 1.2 万',
    messages: [{ role: 'user', content: '调研楼盘 A' }, { role: 'assistant', content: '结论：楼盘 A 单价 1.2 万' }],
    toolCount: 3
  })
  // 读取验证
  const loaded = getSubagentRun(db, scope, record.id)
  assert.ok(loaded)
  assert.equal(loaded.status, 'completed')
  assert.equal(loaded.result, '结论：楼盘 A 单价 1.2 万')
  assert.equal(loaded.messages.length, 2)
  assert.equal(loaded.toolCount, 3)
  // 跨会话查询返回 null（作用域隔离）
  const foreign = getSubagentRun(db, makeScope('conv-2'), record.id)
  assert.equal(foreign, null)
  // 跨用户查询返回 null
  const foreignUser = getSubagentRun(db, { tenantId: 'tenant-a', userId: 'user-2', conversationId: 'conv-1' }, record.id)
  assert.equal(foreignUser, null)
  // 列出本会话记录
  const list = listSubagentRuns(db, scope)
  assert.equal(list.length, 1)
  // 按状态过滤
  assert.equal(listSubagentRuns(db, scope, { statuses: ['running'] }).length, 0)
  assert.equal(listSubagentRuns(db, scope, { statuses: ['completed'] }).length, 1)
})

test('子 Agent 消息历史有界裁剪：条数与总字符上限', () => {
  // 构造 60 条消息（超条数上限 40）
  const messages = Array.from({ length: 60 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: `第 ${index} 条` }))
  // 裁剪后保留最近 40 条
  const trimmed = trimSubagentMessages(messages)
  assert.equal(trimmed.length, 40)
  // 保留的是最近内容
  assert.equal(trimmed[0].content, '第 20 条')
  assert.equal(trimmed[trimmed.length - 1].content, '第 59 条')
  // 超长单条内容会继续按字符裁剪（保留最近且总量不超上限）
  const huge = Array.from({ length: 40 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    content: `${index}-${'x'.repeat(5000)}`
  }))
  const trimmedHuge = trimSubagentMessages(huge)
  // 总字符数必须在上限内
  const total = trimmedHuge.reduce((sum, item) => sum + JSON.stringify(item).length, 0)
  assert.ok(total <= 120_000 + 5_000)
})

test('后台结论一次性消费注入：只注入一次且标记 consumed', () => {
  // 构造环境
  const db = createMemoryDb()
  const scope = makeScope()
  // 后台完成记录
  const done = createSubagentRun(db, scope, { agent: '', runMode: 'background', taskSummary: '后台任务 1' })
  updateSubagentRun(db, scope, done.id, { status: 'completed', result: '后台结论一' })
  // 前台完成记录（不应被注入）
  const fg = createSubagentRun(db, scope, { agent: '', runMode: 'foreground', taskSummary: '前台任务' })
  updateSubagentRun(db, scope, fg.id, { status: 'completed', result: '前台结论' })
  // 第一次消费拿到后台结论
  const first = consumeBackgroundResults(db, scope)
  assert.deepEqual(first, ['后台结论一'])
  // 第二次消费为空（一次性）
  const second = consumeBackgroundResults(db, scope)
  assert.deepEqual(second, [])
  // 消费后记录标记 consumed
  const loaded = getSubagentRun(db, scope, done.id)
  assert.equal(loaded.consumed, true)
  // running 状态的后台记录不会被消费
  const running = createSubagentRun(db, scope, { agent: '', runMode: 'background', taskSummary: '后台任务 2' })
  assert.deepEqual(consumeBackgroundResults(db, scope), [])
  // running 完成后可被消费
  updateSubagentRun(db, scope, running.id, { status: 'failed', result: '后台失败原因' })
  assert.deepEqual(consumeBackgroundResults(db, scope), ['后台失败原因'])
})

test('崩溃恢复：running 记录全量标记 interrupted', () => {
  // 构造环境
  const db = createMemoryDb()
  const scope = makeScope()
  // 两条 running 记录
  const run1 = createSubagentRun(db, scope, { runMode: 'background' })
  const run2 = createSubagentRun(db, scope, { runMode: 'foreground' })
  // 全量标记
  const changed = markAllRunningSubagentRunsInterrupted(db)
  assert.equal(changed, 2)
  // 状态更新为 interrupted
  assert.equal(getSubagentRun(db, scope, run1.id).status, 'interrupted')
  assert.equal(getSubagentRun(db, scope, run2.id).status, 'interrupted')
})

test('subagent_run 工具：session_id 透传与返回，缺少 task 报错', async () => {
  // 记录收到的输入
  const received = []
  // 假运行器：回显 sessionId 并返回成功
  const runner = async (input) => {
    received.push(input)
    return { ok: true, result: '结论', sessionId: input.sessionId || 'new-session' }
  }
  // 创建工具
  const tool = createSubagentTool(runner)
  // 无 task 报错
  const bad = await tool.execute({}, {})
  assert.equal(bad.ok, false)
  // 带 session_id 调用
  const out = await tool.execute({ task: '继续调研', session_id: 'sess-1' }, {})
  // 透传成功
  assert.equal(received[0].sessionId, 'sess-1')
  // 返回结果带 session_id
  assert.equal(out.ok, true)
  assert.equal(out.session_id, 'sess-1')
  // 不带 session_id 时运行器收到空值且返回新会话 ID
  const out2 = await tool.execute({ task: '新任务' }, {})
  assert.equal(received[1].sessionId, undefined)
  assert.equal(out2.session_id, 'new-session')
})

test('subagent_background 工具：派发任务并返回 run_id，空任务报错', async () => {
  // 记录派发请求
  const dispatched = []
  // 假派发函数：立即成功
  const dispatch = async (input) => {
    dispatched.push(input)
    return { ok: true, runId: `run-${dispatched.length}` }
  }
  // 创建工具
  const tool = createSubagentBackgroundTool(dispatch)
  // 空任务数组报错
  const bad = await tool.execute({ tasks: [] }, {})
  assert.equal(bad.ok, false)
  // 派发两个任务
  const out = await tool.execute({ tasks: [{ task: '任务 A' }, { task: '任务 B', context: '背景' }] }, {})
  assert.equal(out.ok, true)
  assert.equal(out.dispatched, 2)
  assert.equal(out.runs.length, 2)
  assert.equal(out.runs[0].run_id, 'run-1')
  assert.equal(out.runs[1].run_id, 'run-2')
  // 派发函数收到完整入参
  assert.equal(dispatched[0].task, '任务 A')
  assert.equal(dispatched[1].context, '背景')
})

test('subagent_background_status 工具：查询状态与结论', async () => {
  // 假查询函数
  const query = async (input) => {
    // 指定 ID 查询
    if (input.runIds?.length) {
      return input.runIds.map((id) => ({ runId: id, agent: '', task: '任务', status: 'completed', result: `结论-${id}` }))
    }
    // 默认返回两条（一条运行中）
    return [
      { runId: 'r1', agent: '', task: '任务 1', status: 'completed', result: '结论 1' },
      { runId: 'r2', agent: '', task: '任务 2', status: 'running', result: '' }
    ]
  }
  // 创建工具
  const tool = createSubagentBackgroundStatusTool(query)
  // 指定 ID 查询
  const byId = await tool.execute({ run_ids: ['r1', 'r2'] }, {})
  assert.equal(byId.ok, true)
  assert.equal(byId.items.length, 2)
  assert.equal(byId.items[0].result, '结论-r1')
  // 默认查询：running 计数为 1
  const all = await tool.execute({}, {})
  assert.equal(all.running, 1)
  assert.equal(all.total, 2)
})
