/**
 * 阶段 5E Todo/Plan 模块测试（Node 内置 node:test + node:sqlite，不引入新测试框架）。
 * 先由 tests/tsconfig.todo-test.json 把相关主进程源码编译成 CommonJS 到 node_modules/.cache，
 * 再通过 createRequire 加载被测模块。
 * 覆盖：多步任务全流程、简单任务跳过与单步计划拒绝、完成说明校验、
 * 中断恢复（关闭再打开真实 SQLite 文件）、跨租户/跨用户/跨会话访问拒绝、工具定义。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/todo-test-build'
const { SCHEMA_SQL } = require(`${buildRoot}/main/local-db/schema.js`)
const { openDatabase, closeDatabase } = require(`${buildRoot}/main/local-db/client.js`)
const { createTodoService, buildTodoPromptContext } = require(`${buildRoot}/main/agent/todo/service.js`)
const { createTodoTools } = require(`${buildRoot}/main/agent/tools/todo-tools.js`)

// 测试用作用域
const scopeA = { tenantId: 'tenant-a', userId: 'user-a', conversationId: 'conv-a' }
const scopeB = { tenantId: 'tenant-b', userId: 'user-b', conversationId: 'conv-b' }

/** 新建内存库并写入两个相互隔离的会话。 */
function createMemoryDb() {
  // 内存 SQLite，直接执行完整 schema
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA_SQL)
  // 插入两个租户/用户/会话
  const insert = db.prepare(
    'INSERT INTO conversations (id, tenant_id, user_id, title) VALUES (?, ?, ?, ?)'
  )
  insert.run(scopeA.conversationId, scopeA.tenantId, scopeA.userId, '会话 A')
  insert.run(scopeB.conversationId, scopeB.tenantId, scopeB.userId, '会话 B')
  return db
}

test('多步任务：创建→确认执行→更新进行中→带说明完成→查询全部/未完成→移除', () => {
  const db = createMemoryDb()
  const service = createTodoService(db, scopeA)

  // 创建 3 步计划，默认进入 Plan 阶段
  const created = service.create(['核验购房资格', '计算首付与月供', '生成购房建议'], '多步骤任务')
  assert.equal(created.ok, true)
  assert.equal(created.data.phase, 'plan')
  assert.equal(created.data.plan.length, 3)
  assert.equal(created.data.plan.every((item) => item.status === 'pending'), true)

  const [first, second, third] = created.data.plan

  // Plan 阶段不能直接设为 in_progress
  const blocked = service.update(first.id, { status: 'in_progress' })
  assert.equal(blocked.ok, false)
  assert.match(blocked.error, /Plan 阶段/)

  // 用户确认后切 Execute 阶段
  const phase = service.setPhase('execute')
  assert.equal(phase.ok, true)
  assert.equal(phase.data.phase, 'execute')

  // 开始第一步
  const started = service.update(first.id, { status: 'in_progress' })
  assert.equal(started.ok, true)
  assert.equal(started.data.item.status, 'in_progress')

  // 同一时间不能有两个 in_progress
  const secondRunning = service.update(second.id, { status: 'in_progress' })
  assert.equal(secondRunning.ok, false)
  assert.match(secondRunning.error, /进行中的待办项/)

  // 完成第一步必须带说明
  const doneFirst = service.complete(first.id, '已核验社保与户籍，满足限购条件')
  assert.equal(doneFirst.ok, true)
  assert.equal(doneFirst.data.item.status, 'completed')
  assert.equal(doneFirst.data.item.note, '已核验社保与户籍，满足限购条件')

  // 第二步进行中并完成
  assert.equal(service.update(second.id, { status: 'in_progress' }).ok, true)
  assert.equal(service.complete(second.id, '按 30% 首付测算月供 8200 元').ok, true)

  // 未完成查询只剩第三步
  const unfinished = service.list('unfinished')
  assert.equal(unfinished.ok, true)
  assert.equal(unfinished.data.items.length, 1)
  assert.equal(unfinished.data.items[0].id, third.id)
  assert.deepEqual(unfinished.data.counts, { total: 3, unfinished: 1, completed: 2 })

  // 全部查询包含完成说明
  const all = service.list('all')
  assert.equal(all.data.items.length, 3)
  assert.equal(all.data.items[0].note, '已核验社保与户籍，满足限购条件')

  // 移除第三步后没有完成项，阶段仍保留但 execute 需要未完成项
  const removed = service.remove(third.id, '用户只要前两步')
  assert.equal(removed.ok, true)
  assert.equal(removed.data.removed.id, third.id)
  assert.equal(removed.data.plan.length, 2)

  // 删除剩余两项后清单清空且阶段清空
  assert.equal(service.remove(first.id).ok, true)
  const cleared = service.remove(second.id)
  assert.equal(cleared.ok, true)
  assert.equal(cleared.data.phase, null)
  assert.equal(cleared.data.plan.length, 0)

  db.close()
})

test('简单任务跳过：禁止单步计划、超过 12 项拒绝、已有未完成清单禁止重复创建', () => {
  const db = createMemoryDb()
  const service = createTodoService(db, scopeA)

  // 单步计划被拒绝
  const single = service.create(['直接回答用户问题'])
  assert.equal(single.ok, false)
  assert.match(single.error, /至少需要 2 个步骤/)

  // 重复步骤被拒绝
  const duplicate = service.create(['核验资格', '核验资格'])
  assert.equal(duplicate.ok, false)
  assert.match(duplicate.error, /重复步骤/)

  // 超过 12 项被拒绝
  const tooMany = service.create(Array.from({ length: 13 }, (_, i) => `步骤 ${i + 1}`))
  assert.equal(tooMany.ok, false)
  assert.match(tooMany.error, /不能超过 12 个/)

  // 创建成功后重复创建被拒绝
  assert.equal(service.create(['步骤一', '步骤二']).ok, true)
  const again = service.create(['新步骤一', '新步骤二'])
  assert.equal(again.ok, false)
  assert.match(again.error, /已有未完成待办清单/)

  // 简单任务没有计划时上下文为空，不占提示词
  const emptyDb = createMemoryDb()
  assert.equal(buildTodoPromptContext(emptyDb, scopeA), '')
  emptyDb.close()

  db.close()
})

test('完成理由校验：空说明或纯空白拒绝且状态不变，Plan 阶段禁止完成', () => {
  const db = createMemoryDb()
  const service = createTodoService(db, scopeA)
  const created = service.create(['步骤一', '步骤二'])
  const item = created.data.plan[0]

  // Plan 阶段不能完成
  const early = service.complete(item.id, '提前完成')
  assert.equal(early.ok, false)
  assert.match(early.error, /Plan 阶段/)

  // 切到 Execute
  assert.equal(service.setPhase('execute').ok, true)

  // 空字符串被拒绝
  const emptyNote = service.complete(item.id, '   ')
  assert.equal(emptyNote.ok, false)
  assert.match(emptyNote.error, /完成说明/)

  // 缺少 note 字段被拒绝
  const missingNote = service.complete(item.id)
  assert.equal(missingNote.ok, false)

  // 状态没有被脏写（空说明被过滤后不会带出 note 字段）
  const state = service.list('all')
  assert.equal(state.data.items[0].status, 'pending')
  assert.equal(state.data.items[0].note || '', '')

  // 超长说明被拒绝
  const longNote = service.complete(item.id, '字'.repeat(501))
  assert.equal(longNote.ok, false)
  assert.match(longNote.error, /500 字/)

  // 正常完成
  assert.equal(service.complete(item.id, '已获取所需数据并核对').ok, true)
  db.close()
})

test('中断恢复：关闭并重新打开同一 SQLite 文件后仍能读取未完成清单与上下文', () => {
  // 临时目录作为 userDataDir
  const dir = mkdtempSync(join(tmpdir(), 'fang-todo-recovery-'))
  try {
    // 第一次打开租户库
    const db1 = openDatabase({ userDataDir: dir, tenantId: scopeA.tenantId })
    // 写入会话
    db1
      .prepare('INSERT INTO conversations (id, tenant_id, user_id, title) VALUES (?, ?, ?, ?)')
      .run(scopeA.conversationId, scopeA.tenantId, scopeA.userId, '恢复测试会话')
    // 创建计划并推进到第一步进行中
    const service1 = createTodoService(db1, scopeA)
    const created = service1.create(['收集楼盘资料', '对比三个楼盘', '输出推荐结论'])
    const [first, second] = created.data.plan
    assert.equal(service1.setPhase('execute').ok, true)
    assert.equal(service1.update(first.id, { status: 'in_progress' }).ok, true)
    assert.equal(service1.complete(first.id, '已整理三个候选楼盘').ok, true)
    assert.equal(service1.update(second.id, { status: 'in_progress' }).ok, true)

    // 模拟应用退出关闭数据库连接
    closeDatabase(scopeA.tenantId)

    // 重新打开同一文件，创建新的服务实例（模拟中断后恢复）
    const db2 = openDatabase({ userDataDir: dir, tenantId: scopeA.tenantId })
    const service2 = createTodoService(db2, scopeA)

    // 未完成项仍存在：第二步 in_progress、第三步 pending
    const unfinished = service2.list('unfinished')
    assert.equal(unfinished.ok, true)
    assert.equal(unfinished.data.items.length, 2)
    assert.equal(unfinished.data.items[0].status, 'in_progress')
    assert.equal(unfinished.data.phase, 'execute')

    // 每步注入上下文包含阶段、进度、未完成项及 id
    const context = service2.getContext()
    assert.match(context, /当前阶段：Execute/)
    assert.match(context, /当前进度：1\/3 已完成/)
    assert.match(context, new RegExp(second.id))
    assert.match(context, /对比三个楼盘/)
    assert.match(context, /输出推荐结论/)

    // 清空内存态后仍可从存储恢复：构建上下文函数直接读库
    const direct = buildTodoPromptContext(db2, scopeA)
    assert.match(direct, /对比三个楼盘/)
    closeDatabase(scopeA.tenantId)
  } finally {
    // 清理临时目录
    rmSync(dir, { recursive: true, force: true })
  }
})

test('访问隔离：跨租户、跨用户、跨会话均被拒绝且看不到任何待办', () => {
  const db = createMemoryDb()
  const serviceA = createTodoService(db, scopeA)
  // A 创建计划
  const created = serviceA.create(['A 的步骤一', 'A 的步骤二'])
  const itemId = created.data.plan[0].id

  // 跨租户（会话不存在于该租户/用户）
  const crossTenant = createTodoService(db, {
    tenantId: 'tenant-b',
    userId: 'user-a',
    conversationId: 'conv-a'
  })
  // 跨用户（同一租户、会话 id 相同但用户不同）
  const crossUser = createTodoService(db, {
    tenantId: 'tenant-a',
    userId: 'user-b',
    conversationId: 'conv-a'
  })
  // 跨会话（同一租户/用户但换一个自己拥有的会话）
  db.prepare('INSERT INTO conversations (id, tenant_id, user_id, title) VALUES (?, ?, ?, ?)').run(
    'conv-a2',
    scopeA.tenantId,
    scopeA.userId,
    '会话 A2'
  )
  const crossConversation = createTodoService(db, { ...scopeA, conversationId: 'conv-a2' })

  // 跨租户/跨用户作用域连会话归属都不成立，全部操作被拒绝
  for (const service of [crossTenant, crossUser]) {
    assert.equal(service.list('all').ok, false)
    assert.equal(service.list('all').error, '会话不存在或无权访问')
    assert.equal(service.create(['越权一', '越权二']).ok, false)
    assert.equal(service.update(itemId, { status: 'in_progress' }).ok, false)
    assert.equal(service.complete(itemId, '越权完成').ok, false)
    assert.equal(service.remove(itemId).ok, false)
    assert.equal(service.setPhase('execute').ok, false)
    assert.equal(service.getContext(), '')
  }

  // 跨会话：同一租户/用户自己的另一个会话可以正常使用，但看不到也改不到 A 会话的待办
  assert.equal(crossConversation.list('all').ok, true)
  assert.equal(crossConversation.list('all').data.items.length, 0)
  assert.equal(crossConversation.update(itemId, { status: 'in_progress' }).ok, false)
  assert.equal(crossConversation.complete(itemId, '跨会话完成').ok, false)
  assert.equal(crossConversation.remove(itemId).ok, false)
  assert.equal(crossConversation.setPhase('execute').ok, false)
  assert.equal(crossConversation.getContext(), '')

  // B 自己的会话 db 里没有 A 的数据，且 A 的待办未被越权改动
  assert.equal(createTodoService(db, scopeB).list('all').ok, true)
  assert.equal(createTodoService(db, scopeB).list('all').data.items.length, 0)
  const own = serviceA.list('all')
  assert.equal(own.ok, true)
  assert.equal(own.data.items.length, 2)
  assert.equal(own.data.phase, 'plan')
  assert.equal(own.data.items[0].status, 'pending')

  db.close()
})

test('工具定义：7 个内置 todo_* 工具（含阶段 17C 重规划）、JSON Schema 与简单任务跳过说明', async () => {
  const db = createMemoryDb()
  const tools = createTodoTools(db, scopeA)
  const names = tools.map((item) => item.name)
  assert.deepEqual(names, [
    'todo_create',
    'todo_update',
    'todo_complete',
    'todo_remove',
    'todo_replan',
    'todo_list',
    'todo_set_phase'
  ])

  // 重规划工具要求 steps 必填且说明为可选
  const replanTool = tools.find((item) => item.name === 'todo_replan')
  assert.deepEqual(replanTool.inputSchema.required, ['steps'])
  assert.match(replanTool.description, /原子替换/)

  // 所有工具都是本地 Harness 工具，不是 MCP
  assert.equal(tools.every((item) => item.source === 'local'), true)

  // 创建工具描述与 schema 体现简单任务跳过、至少 2 项
  const createTool = tools.find((item) => item.name === 'todo_create')
  assert.match(createTool.description, /3~5 步/)
  assert.match(createTool.description, /单步计划/)
  assert.equal(createTool.inputSchema.properties.steps.minItems, 2)
  assert.deepEqual(createTool.inputSchema.required, ['steps'])

  // 完成工具要求 note 必填
  const completeTool = tools.find((item) => item.name === 'todo_complete')
  assert.deepEqual(completeTool.inputSchema.required, ['id', 'note'])
  assert.match(completeTool.description, /必须填写完成说明/)

  // 通过工具调用走通创建→切阶段→完成
  const createResult = await createTool.execute({ steps: ['步骤甲', '步骤乙'] })
  assert.equal(createResult.ok, true)
  const id = createResult.data.plan[0].id
  const setPhaseTool = tools.find((item) => item.name === 'todo_set_phase')
  assert.equal((await setPhaseTool.execute({ phase: 'execute' })).ok, true)
  const result = await completeTool.execute({ id, note: '已完成步骤甲' })
  assert.equal(result.ok, true)
  assert.equal(result.data.item.status, 'completed')

  // 只读查询工具标注 readOnlyHint
  const listTool = tools.find((item) => item.name === 'todo_list')
  assert.equal(listTool.annotations.readOnlyHint, true)
  assert.equal((await listTool.execute({ scope: 'all' })).data.counts.completed, 1)

  db.close()
})