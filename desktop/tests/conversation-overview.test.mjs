/**
 * 阶段 32 对话摘要（概览）聚合单元测试：
 * - 五分区聚合：相关记忆 / 对话产物 / 对话资源 / 后台任务 / 任务规划；
 * - 对话产物过滤已删除文件与越界路径、按最新生成去重；对话资源去重且最新上传在前；
 * - 后台子 Agent 只保留后台模式且仅已结束任务展示结论；
 * - 记忆引用记录去重（同会话同记忆只记一次）、按引用时间倒序、跨租户/跨用户隔离；
 * - 无待办与计划阶段时 plan 为 null。
 * 仅使用内存 SQLite 与本地临时目录，不访问网络、不调用模型。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'

// 创建 CommonJS 加载器
const require = createRequire(import.meta.url)
// 测试构建目录
const buildRoot = '../node_modules/.cache/overview-test-build'
// 数据库 schema
const { SCHEMA_SQL } = require(`${buildRoot}/main/local-db/schema.js`)
// 对话摘要聚合器
const { buildConversationOverview } = require(`${buildRoot}/main/agent/conversation-overview.js`)
// 会话与消息仓储
const { createConversation, addMessage } = require(`${buildRoot}/main/local-db/repositories/conversations.js`)
// 记忆仓储
const { addMemoryDetailed } = require(`${buildRoot}/main/local-db/repositories/memories.js`)
// 记忆引用仓储
const { recordConversationMemoryRefs, listConversationMemoryRefs } = require(`${buildRoot}/main/local-db/repositories/conversation-overview.js`)
// 运行记录仓储
const { saveAgentRun } = require(`${buildRoot}/main/local-db/repositories/agent-runs.js`)
// 待办仓储
const { insertTodoRecords, updateTodoRecord, setTodoPhase } = require(`${buildRoot}/main/local-db/repositories/todo-items.js`)
// 子 Agent 运行记录仓储
const { createSubagentRun, updateSubagentRun } = require(`${buildRoot}/main/local-db/repositories/subagent-runs.js`)

/** 创建内存库与临时工作区。 */
function createEnv() {
  // 内存数据库
  const db = new DatabaseSync(':memory:')
  // 建表
  db.exec(SCHEMA_SQL)
  // 临时根目录
  const base = mkdtempSync(join(tmpdir(), 'yunqi-overview-'))
  // 工作区目录
  const workspaceRoot = join(base, 'workspace')
  // 创建目录
  mkdirSync(join(workspaceRoot, 'outputs'), { recursive: true })
  // 工作区外目录
  mkdirSync(join(base, 'outside'), { recursive: true })
  // 工作区外文件（用于越界路径校验）
  writeFileSync(join(base, 'outside', 'secret.txt'), 'secret', 'utf8')
  // 返回环境
  return { db, base, workspaceRoot }
}

/** 关闭数据库并清理临时目录。 */
function disposeEnv(env) {
  // 关闭数据库连接
  env.db.close()
  // 递归删除临时目录
  rmSync(env.base, { recursive: true, force: true })
}

test('五分区聚合：记忆/产物/资源/后台任务/任务规划全部按预期输出', () => {
  // 建立环境
  const env = createEnv()
  try {
    // 作用域
    const tenantId = 'tenant-a'
    const userId = 'user-a'
    // 新建会话
    const conv = createConversation(env.db, { tenantId, userId, title: '摘要测试' })
    // 会话作用域
    const scope = { tenantId, userId, conversationId: conv.id }
    // 写入工作区产物文件
    writeFileSync(join(env.workspaceRoot, 'outputs', 'old.md'), '# old', 'utf8')
    writeFileSync(join(env.workspaceRoot, 'outputs', 'new.md'), '# new', 'utf8')
    // 用户先上传一张旧图片，再上传同名路径资源与一个文件资源（验证去重与顺序）
    addMessage(env.db, {
      conversationId: conv.id,
      tenantId,
      userId,
      role: 'user',
      content: '先看这张图',
      attachments: [
        { name: 'a.png', relativePath: 'uploads/a.png', kind: 'image', size: 10 },
        { name: 'doc.pdf', relativePath: 'uploads/doc.pdf', kind: 'file', size: 2048 }
      ]
    })
    // 第二条用户消息重复上传 a.png 并新增 b.png
    addMessage(env.db, {
      conversationId: conv.id,
      tenantId,
      userId,
      role: 'user',
      content: '再补一张',
      attachments: [
        { name: 'a.png', relativePath: 'uploads/a.png', kind: 'image', size: 10 },
        { name: 'b.png', relativePath: 'uploads/b.png', kind: 'image', size: 20 }
      ]
    })
    // 第一轮执行记录：生成 old.md 与越界路径
    saveAgentRun(env.db, { tenantId, userId }, {
      messageId: 'msg-1',
      conversationId: conv.id,
      status: 'completed',
      startedAt: '2026-12-26T01:00:00.000Z',
      durationMs: 100,
      events: [
        {
          type: 'artifact',
          items: [
            { relativePath: 'outputs/old.md', name: 'old.md', kind: 'document', size: 5, source: 'write_file' },
            // 越界路径必须被过滤
            { relativePath: '../outside/secret.txt', name: 'secret.txt', kind: 'document', size: 6, source: 'write_file' }
          ]
        }
      ]
    })
    // 第二轮执行记录：先再次引用 old.md，再新生成 new.md，另引用已删除文件 missing.md
    saveAgentRun(env.db, { tenantId, userId }, {
      messageId: 'msg-2',
      conversationId: conv.id,
      status: 'completed',
      startedAt: '2026-12-26T02:00:00.000Z',
      durationMs: 120,
      events: [
        {
          type: 'artifact',
          items: [
            { relativePath: 'outputs/old.md', name: 'old.md', kind: 'document', size: 5, source: 'write_file' },
            { relativePath: 'outputs/new.md', name: 'new.md', kind: 'document', size: 5, source: 'write_file' },
            { relativePath: 'outputs/missing.md', name: 'missing.md', kind: 'document', size: 1, source: 'write_file' }
          ]
        }
      ]
    })
    // 新增两条长期记忆
    const memoryA = addMemoryDetailed(env.db, { tenantId, userId }, { content: '用户偏好中文回复', tags: ['偏好', '语言'], sourceKind: 'manual' })
    const memoryB = addMemoryDetailed(env.db, { tenantId, userId }, { content: '项目使用 Vue 3', tags: ['技术栈'], sourceKind: 'manual' })
    // 断言新增成功并生成记忆 ID
    assert.ok(memoryA.item?.id)
    assert.ok(memoryB.item?.id)
    // 先记录 B（被召回），延迟后记录 A，验证列表按引用时间倒序
    recordConversationMemoryRefs(env.db, scope, conv.id, [memoryB.item.id], 'recall')
    recordConversationMemoryRefs(env.db, scope, conv.id, [memoryA.item.id, memoryB.item.id], 'save')
    // 同一会话同一记忆重复引用只保留首次
    recordConversationMemoryRefs(env.db, scope, conv.id, [memoryA.item.id], 'search')
    // 写入待办并设置计划阶段
    const todos = insertTodoRecords(env.db, scope, ['整理需求', '编写代码'])
    // 把第一项标记为已完成并写完成说明
    updateTodoRecord(env.db, scope, todos[0].id, { status: 'completed', note: '已完成需求整理' })
    // 设置计划阶段为执行中
    setTodoPhase(env.db, scope, 'execute')
    // 创建一条后台子 Agent 与一条前台子 Agent
    const bgRun = createSubagentRun(env.db, scope, { agent: 'researcher', runMode: 'background', taskSummary: '调研资料' })
    // 完成后写入结论
    updateSubagentRun(env.db, scope, bgRun.id, { status: 'completed', result: '调研完成摘要' })
    // 创建一条仍在运行的后台子 Agent
    const runningRun = createSubagentRun(env.db, scope, { agent: 'coder', runMode: 'background', taskSummary: '编写模块' })
    // 前台子 Agent 不应出现在后台任务分区
    createSubagentRun(env.db, scope, { agent: 'helper', runMode: 'foreground', taskSummary: '前台任务' })
    // 模拟当前工作区两个后台命令会话
    const shellSessions = [
      {
        sessionId: 'shell-1',
        command: 'pnpm dev',
        relativeCwd: '.',
        status: 'running',
        backend: 'host',
        startedAt: '2026-12-26T03:00:00.000Z',
        exitCode: null
      },
      {
        sessionId: 'shell-2',
        command: 'pnpm test',
        relativeCwd: 'desktop',
        status: 'exited',
        backend: 'container',
        startedAt: '2026-12-26T02:30:00.000Z',
        exitCode: 0
      }
    ]
    // 执行聚合
    const result = buildConversationOverview({
      db: env.db,
      tenantId,
      userId,
      conversationId: conv.id,
      workspaceRoot: env.workspaceRoot,
      shellSessions
    })
    // 相关记忆按引用时间倒序，且去重保留两条
    assert.equal(result.memories.length, 2)
    // 最新引用的应是 A
    assert.equal(result.memories[0].id, memoryA.item.id)
    // 记忆正文与标签正确
    assert.equal(result.memories[0].content, '用户偏好中文回复')
    assert.deepEqual(result.memories[0].tags, ['偏好', '语言'])
    // 对话产物：new.md 在前、old.md 在后；越界与缺失文件被过滤
    assert.deepEqual(
      result.artifacts.map((item) => item.relativePath),
      ['outputs/new.md', 'outputs/old.md']
    )
    // 对话资源：最新消息里的 b.png 在前，重复 a.png 只保留一次，文件资源保留
    assert.deepEqual(
      result.resources.map((item) => item.relativePath),
      ['uploads/b.png', 'uploads/a.png', 'uploads/doc.pdf']
    )
    // 后台子 Agent 只包含后台模式两条
    assert.equal(result.backgroundSubagents.length, 2)
    // 已完成的子 Agent 展示结论
    const completedView = result.backgroundSubagents.find((item) => item.runId === bgRun.id)
    assert.equal(completedView.result, '调研完成摘要')
    // 运行中的子 Agent 不展示结论
    const runningView = result.backgroundSubagents.find((item) => item.runId === runningRun.id)
    assert.equal(runningView.result, '')
    // 后台命令会话字段原样映射
    assert.deepEqual(result.backgroundShells, shellSessions)
    // 任务规划：阶段为 execute，包含两项待办
    assert.equal(result.plan.phase, 'execute')
    assert.equal(result.plan.items.length, 2)
    // 第一项已完成且带说明
    assert.equal(result.plan.items[0].status, 'completed')
    assert.equal(result.plan.items[0].note, '已完成需求整理')
    // 第二项仍为 pending
    assert.equal(result.plan.items[1].status, 'pending')
  } finally {
    // 清理环境
    disposeEnv(env)
  }
})

test('跨租户与跨用户隔离：其他账号读不到本会话任何分区数据', () => {
  // 建立环境
  const env = createEnv()
  try {
    // 会话归属租户 A 用户 A
    const conv = createConversation(env.db, { tenantId: 'tenant-a', userId: 'user-a', title: '隔离测试' })
    // 本会话写入记忆与引用、待办、子 Agent
    const mem = addMemoryDetailed(env.db, { tenantId: 'tenant-a', userId: 'user-a' }, { content: 'A 的私有记忆', sourceKind: 'manual' })
    recordConversationMemoryRefs(env.db, { tenantId: 'tenant-a', userId: 'user-a' }, conv.id, [mem.item.id], 'recall')
    // 写入待办
    insertTodoRecords(env.db, { tenantId: 'tenant-a', userId: 'user-a', conversationId: conv.id }, ['A 的任务'])
    // 写入后台子 Agent
    createSubagentRun(env.db, { tenantId: 'tenant-a', userId: 'user-a', conversationId: conv.id }, { runMode: 'background', taskSummary: 'A 的后台任务' })
    // 同租户其他用户读取结果应为空
    const otherUser = buildConversationOverview({
      db: env.db,
      tenantId: 'tenant-a',
      userId: 'user-b',
      conversationId: conv.id,
      workspaceRoot: env.workspaceRoot,
      shellSessions: []
    })
    assert.equal(otherUser.memories.length, 0)
    assert.equal(otherUser.backgroundSubagents.length, 0)
    assert.equal(otherUser.plan, null)
    // 其他租户同用户读取结果也应为空
    const otherTenant = buildConversationOverview({
      db: env.db,
      tenantId: 'tenant-b',
      userId: 'user-a',
      conversationId: conv.id,
      workspaceRoot: env.workspaceRoot,
      shellSessions: []
    })
    assert.equal(otherTenant.memories.length, 0)
    assert.equal(otherTenant.backgroundSubagents.length, 0)
    assert.equal(otherTenant.plan, null)
    // 仓储层引用列表同样按作用域隔离
    assert.deepEqual(listConversationMemoryRefs(env.db, { tenantId: 'tenant-b', userId: 'user-a', conversationId: conv.id }), [])
  } finally {
    // 清理环境
    disposeEnv(env)
  }
})

test('记忆引用记录：不存在的记忆 ID 不产生引用，空数组安全无副作用', () => {
  // 建立环境
  const env = createEnv()
  try {
    // 新建会话
    const conv = createConversation(env.db, { tenantId: 'tenant-a', userId: 'user-a', title: '引用测试' })
    // 会话作用域
    const scope = { tenantId: 'tenant-a', userId: 'user-a', conversationId: conv.id }
    // 空数组与不存在 ID 都调用一次
    recordConversationMemoryRefs(env.db, scope, conv.id, [], 'recall')
    recordConversationMemoryRefs(env.db, scope, conv.id, ['not-exist-id'], 'save')
    // JOIN user_memories 后查不到任何引用
    assert.deepEqual(listConversationMemoryRefs(env.db, scope), [])
  } finally {
    // 清理环境
    disposeEnv(env)
  }
})