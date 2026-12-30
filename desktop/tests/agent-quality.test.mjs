/**
 * 阶段 14 通用 Agent 能力补齐测试：
 * 覆盖检查点仓储与账号隔离、自动记忆维护（触发/解析/去重/更新）、Agent 评测指标聚合与评分、
 * 文件修改历史与回滚、内置浏览器工具与假驱动交互。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { SCHEMA_SQL } = require(`${buildRoot}/main/local-db/schema.js`)
const {
  saveAgentCheckpoint,
  getAgentCheckpoint,
  clearAgentCheckpoint
} = require(`${buildRoot}/main/local-db/repositories/agent-checkpoints.js`)
const { listMemories } = require(`${buildRoot}/main/local-db/repositories/memories.js`)
const {
  shouldTriggerMemoryMaintenance,
  isNearDuplicateMemory,
  parseMaintenanceJson,
  maintainMemories
} = require(`${buildRoot}/main/agent/memory-maintenance.js`)
const { getAgentEvalSummary } = require(`${buildRoot}/main/local-db/repositories/agent-eval.js`)
const {
  compactModelMessages,
  estimateModelMessagesTokens,
  extractModelMessageText
} = require(`${buildRoot}/main/agent/context-budget.js`)
const {
  classifyModelError,
  isContextLengthError,
  isTransientToolFailure
} = require(`${buildRoot}/main/agent/model-error.js`)
const { FileHistoryStore } = require(`${buildRoot}/main/agent/file-history.js`)
const { createBrowserTools } = require(`${buildRoot}/main/agent/tools/browser-tools.js`)

/** 新建带完整 schema 的内存库。 */
function createMemoryDb() {
  // 内存 SQLite
  const db = new DatabaseSync(':memory:')
  // 建全部表
  db.exec(SCHEMA_SQL)
  // 返回库
  return db
}

/** 写入一条运行记录。 */
function insertRun(db, input) {
  // 默认事件
  const events = input.events ?? [{ type: 'done', usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 } }]
  // 写入运行
  db.prepare(
    `INSERT INTO agent_runs (id, tenant_id, user_id, conversation_id, message_id, status, started_at, duration_ms, events_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    input.id,
    input.tenantId ?? 't1',
    input.userId ?? 'u1',
    input.conversationId ?? 'c1',
    input.messageId ?? `m-${input.id}`,
    input.status ?? 'completed',
    input.startedAt ?? '2026-12-24T10:00:00.000Z',
    input.durationMs ?? 10000,
    JSON.stringify(events),
    input.createdAt ?? '2026-12-24 10:00:00',
    input.createdAt ?? '2026-12-24 10:00:00'
  )
}

test('检查点按会话保存、读取并隔离不同账号', () => {
  // 内存库
  const db = createMemoryDb()
  // 用户 A 保存检查点
  saveAgentCheckpoint(db, { tenantId: 't1', userId: 'u1' }, {
    conversationId: 'c1',
    runId: 'r1',
    messageId: 'm1',
    step: 2,
    messages: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '继续' }]
  })
  // 读取应命中
  const loaded = getAgentCheckpoint(db, { tenantId: 't1', userId: 'u1' }, 'c1')
  // 步数与消息一致
  assert.equal(loaded.step, 2)
  assert.equal(loaded.messages.length, 2)
  // 用户 B 无法读取用户 A 的检查点
  assert.equal(getAgentCheckpoint(db, { tenantId: 't1', userId: 'u2' }, 'c1'), null)
  // 用户 B 也无法清除
  clearAgentCheckpoint(db, { tenantId: 't1', userId: 'u2' }, 'c1')
  assert.ok(getAgentCheckpoint(db, { tenantId: 't1', userId: 'u1' }, 'c1'))
  // 用户 A 清除后应消失
  clearAgentCheckpoint(db, { tenantId: 't1', userId: 'u1' }, 'c1')
  assert.equal(getAgentCheckpoint(db, { tenantId: 't1', userId: 'u1' }, 'c1'), null)
})

test('自动记忆维护：触发判断、JSON 解析、去重与更新', async () => {
  // 明显长期偏好触发
  assert.equal(shouldTriggerMemoryMaintenance('以后请记住，我的报告默认用简体中文短句'), true)
  // 普通任务不触发
  assert.equal(shouldTriggerMemoryMaintenance('帮我查一下上海今天的天气'), false)
  // 近重复判断
  assert.equal(isNearDuplicateMemory('用户偏好简体中文短句回答', '用户偏好简体中文短句回答。'), true)
  assert.equal(isNearDuplicateMemory('用户偏好简体中文', '用户生日是十月一日'), false)
  // 解析代码块包裹的 JSON
  const parsed = parseMaintenanceJson('```json\n{"add":[{"content":"用户偏好简短回答","tags":["偏好"]}],"update":[]}\n```')
  assert.equal(parsed.add.length, 1)
  // 内存库并预置一条旧记忆
  const db = createMemoryDb()
  const scope = { tenantId: 't1', userId: 'u1' }
  db.prepare(
    `INSERT INTO user_memories (id, tenant_id, user_id, content, tags, created_at, updated_at)
     VALUES ('old1', 't1', 'u1', '用户偏好较长的回复', '["偏好"]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
  ).run()
  // 假模型返回更新旧记忆 + 新增一条 + 重复一条
  const result = await maintainMemories({
    db,
    scope,
    userText: '以后记住，我的偏好是简体中文短句，另外记住我的职业是软件工程师',
    assistantText: '好的，已记住。',
    generate: async () =>
      JSON.stringify({
        update: [{ id: 'old1', content: '用户偏好简体中文短句回答', tags: ['偏好'] }],
        add: [
          { content: '用户是软件工程师', tags: ['背景'] },
          { content: '用户偏好简体中文短句回答。', tags: ['偏好'] }
        ]
      })
  })
  // 一条更新、一条新增、一条近重复跳过
  assert.equal(result.updated, 1)
  assert.equal(result.added, 1)
  assert.equal(result.skipped, 1)
  // 最终两条记忆且旧内容已被替换
  const memories = listMemories(db, scope)
  assert.equal(memories.length, 2)
  assert.ok(memories.some((item) => item.content.includes('简体中文短句')))
  assert.ok(memories.some((item) => item.content.includes('软件工程师')))
  // 其他账号看不到
  assert.equal(listMemories(db, { tenantId: 't1', userId: 'u2' }).length, 0)

  // 修复：普通对话消息不再只靠关键词，按用户轮次每 N 轮自动触发抽取（默认每 3 轮）
  assert.equal(shouldTriggerMemoryMaintenance('帮我整理一下深圳罗湖区的成交记录', { userTurnCount: 3 }), true)
  // 非间隔轮不触发
  assert.equal(shouldTriggerMemoryMaintenance('帮我整理一下深圳罗湖区的成交记录', { userTurnCount: 4 }), false)
  // 过短消息不触发
  assert.equal(shouldTriggerMemoryMaintenance('好的谢谢', { userTurnCount: 3 }), false)

  // 修复：周期触发的自动维护支持 delete 操作，删除被用户否定的过时记忆并写入审计
  // 预置两条旧记忆
  db.prepare(
    `INSERT INTO user_memories (id, tenant_id, user_id, content, tags, created_at, updated_at)
     VALUES ('old2', 't1', 'u1', '用户默认用英文回复', '["偏好"]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
  ).run()
  // 用普通任务消息 + 第 3 轮触发，假模型返回 delete + add
  const deleteResult = await maintainMemories({
    db,
    scope,
    userText: '请以后都用中文回复我，不要再写英文了，另外记录这个项目使用自研 Mock 数据',
    assistantText: '已调整。',
    userTurnCount: 3,
    generate: async () =>
      JSON.stringify({
        delete: [{ id: 'old2', reason: '用户明确改为中文回复' }],
        add: [{ content: '用户要求始终用中文回复', tags: ['偏好'] }]
      })
  })
  // 旧记忆被删除、新记忆新增
  assert.equal(deleteResult.ran, true)
  assert.equal(deleteResult.deleted, 1)
  assert.equal(deleteResult.added, 1)
  // 被删记忆不再出现在活跃列表
  assert.ok(!listMemories(db, scope).some((item) => item.id === 'old2'))
  // 非法 ID 的删除操作被跳过，不会越权删除
  const invalidDelete = await maintainMemories({
    db,
    scope,
    userText: '以后记住我的偏好',
    assistantText: '好。',
    generate: async () => JSON.stringify({ delete: [{ id: 'not-exist' }] })
  })
  assert.equal(invalidDelete.deleted, 0)
  assert.equal(invalidDelete.skipped, 1)
})

test('Agent 评测指标：真实聚合、账号隔离、评分与样本不足判定', () => {
  // 内存库
  const db = createMemoryDb()
  // 用户 A 写入 4 条完成运行（不足 5 条，应显示样本不足）
  for (let i = 0; i < 4; i += 1) {
    insertRun(db, {
      id: `r${i}`,
      durationMs: 10000 + i * 2000,
      events: [
        { type: 'tool_call', toolName: 'file_read' },
        { type: 'progress', label: '模型请求失败，正在自动重试（1/2）' },
        { type: 'done', usage: { promptTokens: 2000, completionTokens: 1000, totalTokens: 3000 } }
      ]
    })
  }
  // 用户 A 写入 1 条错误
  insertRun(db, { id: 'r-err', status: 'error', durationMs: 5000, events: [] })
  // 用户 B 写入大量错误运行，不能影响用户 A
  insertRun(db, { id: 'r-b', userId: 'u2', status: 'error', events: [] })
  // 用户 A 工具调用：3 成功 1 失败
  const insertTool = db.prepare(
    `INSERT INTO tool_calls (id, tenant_id, user_id, conversation_id, message_id, call_id, tool_name, ok, duration_ms, created_at)
     VALUES (?, 't1', ?, 'c1', 'm1', ?, 'file_read', ?, ?, '2026-12-24 10:00:00')`
  )
  insertTool.run('tc1', 'u1', 'call1', 1, 100)
  insertTool.run('tc2', 'u1', 'call2', 1, 200)
  insertTool.run('tc3', 'u1', 'call3', 1, 300)
  insertTool.run('tc4', 'u1', 'call4', 0, 400)
  insertTool.run('tc5', 'u2', 'call5', 0, 999)
  // 计算用户 A 最近 30 天指标
  const summary = getAgentEvalSummary(db, { tenantId: 't1', userId: 'u1' }, 30)
  // 总数 5、完成 4、错误 1
  assert.equal(summary.totalRuns, 5)
  assert.equal(summary.completedRuns, 4)
  assert.equal(summary.errorRuns, 1)
  // 完成率 0.8，工具成功率 0.75，重试率 0.8
  assert.equal(Math.round(summary.completionRate * 100), 80)
  assert.equal(Math.round(summary.toolSuccessRate * 100), 75)
  assert.equal(Math.round(summary.retryRunRate * 100), 80)
  // 样本已达 5 条，但完成率/工具成功率低于验收线，不应通过
  assert.equal(summary.acceptancePassed, false)
  assert.ok(summary.acceptanceNotes.length > 0)
  // P95 耗时应为正数
  assert.ok(summary.p95DurationMs > 0)
  // 趋势按时间正序且最多 20 条
  assert.equal(summary.trend.length, 5)
  // 用 5 条全成功、低耗时运行验证验收通过
  const db2 = createMemoryDb()
  for (let i = 0; i < 5; i += 1) {
    insertRun(db2, {
      id: `ok${i}`,
      durationMs: 8000,
      events: [{ type: 'done', usage: { promptTokens: 1500, completionTokens: 500, totalTokens: 2000 } }]
    })
  }
  // 5 条工具调用全部成功
  const insertTool2 = db2.prepare(
    `INSERT INTO tool_calls (id, tenant_id, user_id, conversation_id, message_id, call_id, tool_name, ok, duration_ms, created_at)
     VALUES (?, 't1', 'u1', 'c1', 'm1', ?, 'file_read', 1, 100, '2026-12-24 10:00:00')`
  )
  for (let i = 0; i < 5; i += 1) insertTool2.run(`tc${i}`, `c${i}`)
  // 汇总应通过验收且 A 级
  const good = getAgentEvalSummary(db2, { tenantId: 't1', userId: 'u1' }, 30)
  assert.equal(good.acceptancePassed, true)
  assert.equal(good.grade, 'A')
  assert.ok(good.overallScore >= 85)
})

test('文件修改历史：记录 create/edit 并校验一致后回滚', () => {
  // 临时工作区目录
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'fang-workspace-'))
  // 文件历史上层目录（测试中可与工作区分离）
  const historyDir = mkdtempSync(join(tmpdir(), 'fang-history-'))
  try {
    // 目标文件绝对路径
    const file = join(workspaceRoot, 'a.txt')
    // 初始写入文件
    writeFileSync(file, 'line1\nline2', 'utf8')
    // 文件历史仓储
    const store = new FileHistoryStore(historyDir, 'conv-1')
    // 首次创建记录
    const first = store.record({
      workspaceRoot,
      absPath: file,
      relativePath: 'a.txt',
      operation: 'create',
      beforeContent: null,
      afterContent: 'line1\nline2'
    })
    // 再记录一次编辑：line1\nline2 -> line1\nline2\nline3
    writeFileSync(file, 'line1\nline2\nline3', 'utf8')
    const second = store.record({
      workspaceRoot,
      absPath: file,
      relativePath: 'a.txt',
      operation: 'edit',
      beforeContent: 'line1\nline2',
      afterContent: 'line1\nline2\nline3'
    })
    // 列表应有两条记录且最新一条为编辑
    const list = store.list()
    assert.equal(list.length, 2)
    assert.equal(list[0].operation, 'edit')
    // 用最新记录回滚到 line1\nline2
    const result = store.revert(list[0].id, workspaceRoot)
    assert.equal(result.ok, true)
    assert.equal(readFileSync(file, 'utf8'), 'line1\nline2')
    // 回滚后内容与第二条修改前一致
    assert.ok(first && second)
  } finally {
    // 清理临时目录
    rmSync(workspaceRoot, { recursive: true, force: true })
    rmSync(historyDir, { recursive: true, force: true })
  }
})

test('内置浏览器工具：打开、快照、点击、输入、关闭均转发给驱动', async () => {
  // 调用记录
  const calls = []
  // 假页面快照
  const snapshot = { title: '示例页', url: 'https://example.com', text: '正文', truncated: false, elements: [{ ref: 'e1', tag: 'button', text: '提交' }] }
  // 假浏览器驱动
  const driver = {
    async open(url) {
      calls.push(['open', url])
      return { ...snapshot, url }
    },
    async snapshot() {
      calls.push(['snapshot'])
      return snapshot
    },
    async click(ref) {
      calls.push(['click', ref])
      return snapshot
    },
    async type(ref, text, submit) {
      calls.push(['type', ref, text, submit])
      return snapshot
    },
    async close() {
      calls.push(['close'])
    }
  }
  // 创建工具集
  const tools = createBrowserTools({ driver })
  // 构建按名称索引的映射
  const byName = new Map(tools.map((item) => [item.name, item]))
  // 打开网页
  const openResult = await byName.get('browser_open').execute({ url: 'https://example.com' }, { callId: 'c1' })
  assert.equal(openResult.ok, true)
  // 快照
  const snap = await byName.get('browser_snapshot').execute({}, { callId: 'c2' })
  assert.equal(snap.title, '示例页')
  // 点击
  const click = await byName.get('browser_click').execute({ ref: 'e1' }, { callId: 'c3' })
  assert.equal(click.ok, true)
  // 输入并提交
  const typed = await byName.get('browser_type').execute({ ref: 'e2', text: '你好', submit: true }, { callId: 'c4' })
  assert.equal(typed.ok, true)
  // 关闭
  await byName.get('browser_close').execute({}, { callId: 'c5' })
  // 验证所有调用顺序与参数
  assert.deepEqual(calls.map((item) => item[0]), ['open', 'snapshot', 'click', 'type', 'close'])
  assert.deepEqual(calls[3], ['type', 'e2', '你好', true])
})
test('阶段15运行中上下文压缩：保留工具调用与结果配对并生成摘要', () => {
  // 构造早期历史消息
  const messages = []
  for (let i = 0; i < 30; i += 1) {
    messages.push({ role: 'user', content: `第${i}轮问题：整理房产项目资料并核对户型价格。` })
    messages.push({ role: 'assistant', content: `第${i}轮回答：已整理完成，包含户型和价格说明。` })
  }
  // 当前工具调用与结果必须成对保留
  messages.push({
    role: 'assistant',
    content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'file_read', input: { path: 'a.pdf' } }]
  })
  messages.push({
    role: 'tool',
    content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'file_read', output: { type: 'json', value: { ok: true, data: '正文' } } }]
  })
  const result = compactModelMessages(messages, { maxTokens: 800, minKeepMessages: 2 })
  assert.equal(result.compacted, true)
  assert.ok(result.droppedCount > 0)
  // 保留消息不能以孤立 tool 消息开头
  assert.notEqual(result.messages[0].role, 'tool')
  // 最后两条保留当前工具调用与结果
  assert.equal(result.messages[result.messages.length - 2].role, 'assistant')
  assert.equal(result.messages[result.messages.length - 1].role, 'tool')
  // 摘要包含早期内容与工具名
  assert.match(result.summary, /第0轮问题/)
  assert.match(result.summary, /file_read|房产项目资料/)
  // 估算函数能识别工具结果文本
  assert.ok(estimateModelMessagesTokens(messages.slice(-2)) > 0)
  assert.match(extractModelMessageText(messages[messages.length - 1]), /file_read/)
})

test('阶段15模型错误分类：上下文超长、鉴权、限流、超时与配额区分', () => {
  const contextError = new Error('This model\'s maximum context length is 128000 tokens')
  assert.equal(isContextLengthError(contextError), true)
  assert.equal(classifyModelError(contextError).kind, 'context_length')
  const authError = Object.assign(new Error('invalid api key'), { status: 401 })
  assert.equal(classifyModelError(authError).kind, 'auth')
  assert.equal(classifyModelError(authError).retryable, false)
  const rateError = Object.assign(new Error('rate limit exceeded'), { status: 429 })
  assert.equal(classifyModelError(rateError).kind, 'rate_limit')
  assert.equal(classifyModelError(rateError).retryable, true)
  const timeoutError = Object.assign(new Error('request timed out'), { status: 504 })
  assert.equal(classifyModelError(timeoutError).kind, 'timeout')
  assert.equal(classifyModelError(timeoutError).retryable, true)
  const serverError = Object.assign(new Error('bad gateway'), { status: 502 })
  assert.equal(classifyModelError(serverError).retryable, true)
  const quotaError = new Error('insufficient_quota: exceeded your current quota')
  assert.equal(classifyModelError(quotaError).kind, 'quota')
  assert.equal(classifyModelError(quotaError).retryable, false)
  // 临时工具错误识别
  assert.equal(isTransientToolFailure({ ok: false, error: { message: 'socket hang up' } }), true)
  assert.equal(isTransientToolFailure({ ok: false, error: { message: '参数不存在' } }), false)
})

test('阶段15评测耗时构成：从运行耗时字段聚合模型与工具耗时', () => {
  const db = createMemoryDb()
  insertRun(db, {
    id: 'r-timing',
    events: [
      { type: 'done', usage: { promptTokens: 2000, completionTokens: 500, totalTokens: 2500 }, timings: { modelMs: 4200, toolMs: 1800, compactionCount: 2 } }
    ]
  })
  const summary = getAgentEvalSummary(db, { tenantId: 't1', userId: 'u1' }, 30)
  assert.equal(summary.timingSampledRuns, 1)
  assert.equal(summary.avgRunModelMs, 4200)
  assert.equal(summary.avgRunToolMs, 1800)
  assert.equal(summary.avgCompactionCount, 2)
})
