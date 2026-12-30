/**
 * 阶段 17C 会话/任务恢复闭环与计划审批离线测试（node:test + node:sqlite，不调用任何模型）。
 * 覆盖：检查点列表与重启恢复入口、删除会话清理检查点、会话分叉（消息/附件/待办快照）、
 * 任务级重规划（保留已完成、替换未完成、回到 plan 阶段）、计划审批切换执行与完成度语义收敛校验。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
// Agent 测试编译输出目录
const buildRoot = '../node_modules/.cache/agent-test-build'
const { SCHEMA_SQL } = require(`${buildRoot}/main/local-db/schema.js`)
const {
  createConversation,
  addMessage,
  listMessages,
  deleteConversation,
  forkConversation
} = require(`${buildRoot}/main/local-db/repositories/conversations.js`)
const {
  saveAgentCheckpoint,
  getAgentCheckpoint,
  listAgentCheckpoints,
  // 阶段 21K：检查点多版本历史相关接口
  listAgentCheckpointVersions,
  getAgentCheckpointVersion,
  clearAgentCheckpoint
} = require(`${buildRoot}/main/local-db/repositories/agent-checkpoints.js`)
const {
  createTodoService,
  hasUnfinishedTodos
} = require(`${buildRoot}/main/agent/todo/service.js`)
const { decideSemanticConvergence } = require(`${buildRoot}/main/agent/loop-controls.js`)
// 阶段 21K：检查点历史版本上限来自共享运行时配置
const { AGENT_RUNTIME_LIMITS } = require(`${buildRoot}/shared/agent-runtime-limits.js`)

/** 新建带完整 schema 的内存库。 */
function createDb() {
  // 内存 SQLite
  const db = new DatabaseSync(':memory:')
  // 建表
  db.exec(SCHEMA_SQL)
  // 返回连接
  return db
}

test('17C 检查点列表：按账号隔离列出未完成任务，删除会话同时清理检查点', () => {
  // 内存库
  const db = createDb()
  // 账号作用域
  const scope = { tenantId: 't1', userId: 'u1' }
  // 建两个会话
  const convA = createConversation(db, { ...scope, title: '会话 A' })
  // 第二个会话
  const convB = createConversation(db, { ...scope, title: '会话 B' })
  // 给 A 保存检查点
  saveAgentCheckpoint(db, scope, {
    conversationId: convA.id,
    runId: 'run-a',
    messageId: 'msg-a',
    step: 12,
    messages: [{ role: 'user', content: '继续处理任务 A' }]
  })
  // 给 B 保存检查点
  saveAgentCheckpoint(db, scope, {
    conversationId: convB.id,
    runId: 'run-b',
    messageId: 'msg-b',
    step: 3,
    messages: [{ role: 'user', content: '继续处理任务 B' }]
  })
  // 列出检查点
  const list = listAgentCheckpoints(db, scope)
  // 应有两条
  assert.equal(list.length, 2)
  // 带标题与步数（B 更新更晚排前）
  assert.equal(list[0].conversationId, convB.id)
  assert.equal(list[0].title, '会话 B')
  assert.equal(list[0].step, 3)
  // 其他用户看不到
  assert.equal(listAgentCheckpoints(db, { tenantId: 't1', userId: 'u2' }).length, 0)
  // 其他租户看不到
  assert.equal(listAgentCheckpoints(db, { tenantId: 't2', userId: 'u1' }).length, 0)
  // 检查点内完整消息仍可用于续跑
  const checkpoint = getAgentCheckpoint(db, scope, convA.id)
  assert.equal(checkpoint.messages.length, 1)
  assert.equal(checkpoint.messages[0].content, '继续处理任务 A')
  // 删除会话 B
  deleteConversation(db, 't1', 'u1', convB.id)
  // 列表中只剩 A（联表不返回孤儿）
  const after = listAgentCheckpoints(db, scope)
  assert.equal(after.length, 1)
  assert.equal(after[0].conversationId, convA.id)
  // 检查点表本身也清理了
  assert.equal(getAgentCheckpoint(db, scope, convB.id), null)
})

test('17C 会话分叉：复制到指定消息为止的消息、附件与待办快照，不复制检查点', () => {
  // 内存库
  const db = createDb()
  // 账号作用域
  const scope = { tenantId: 't1', userId: 'u1' }
  // 源会话
  const source = createConversation(db, { ...scope, title: '房源测算', model: 'm1', profileId: 'p1' })
  // 追加三条消息，第二条带附件
  addMessage(db, { ...scope, conversationId: source.id, role: 'user', content: '第一条' })
  // 第二条带附件
  const second = addMessage(db, {
    ...scope,
    conversationId: source.id,
    role: 'assistant',
    content: '第二条',
    attachments: [{ name: 'a.png', relativePath: 'uploads/a.png', kind: 'image', size: 12 }]
  })
  // 第三条
  addMessage(db, { ...scope, conversationId: source.id, role: 'user', content: '第三条' })
  // 给源会话保存检查点，验证不会复制
  saveAgentCheckpoint(db, scope, {
    conversationId: source.id,
    runId: 'r',
    messageId: 'm',
    step: 2,
    messages: []
  })
  // 创建待办与执行阶段
  const todoScope = { ...scope, conversationId: source.id }
  // 待办服务
  const todoService = createTodoService(db, todoScope)
  // 创建两项计划
  const created = todoService.create(['收集房源资料', '输出估算结论'])
  assert.equal(created.ok, true)
  // 切执行阶段
  assert.equal(todoService.setPhase('execute').ok, true)
  // 标记第一项完成
  const firstStep = created.data.created[0].id
  assert.equal(todoService.complete(firstStep, '已收集完成').ok, true)
  // 从第二条消息分叉（含第二条）
  const forked = forkConversation(db, 't1', 'u1', source.id, { upToMessageId: second.id })
  // 分叉成功
  assert.ok(forked)
  // 新会话 ID 不同且保留模型
  assert.notEqual(forked.conversation.id, source.id)
  assert.equal(forked.conversation.model, 'm1')
  // 标题加分支后缀
  assert.equal(forked.conversation.title, '房源测算（分支）')
  // 复制两条消息
  assert.equal(forked.copiedMessages, 2)
  // 分支只包含前两条消息与附件
  const copied = listMessages(db, 't1', 'u1', forked.conversation.id)
  assert.equal(copied.length, 2)
  assert.equal(copied[1].attachments?.length, 1)
  assert.equal(copied[1].attachments?.[0].relativePath, 'uploads/a.png')
  // 源会话消息不变
  assert.equal(listMessages(db, 't1', 'u1', source.id).length, 3)
  // 分支待办快照复制：2 项，第一项已完成，阶段 execute
  const branchTodo = createTodoService(db, { ...scope, conversationId: forked.conversation.id })
  const listed = branchTodo.list('all')
  assert.equal(listed.ok, true)
  assert.equal(listed.data.counts.total, 2)
  assert.equal(listed.data.counts.completed, 1)
  assert.equal(listed.data.phase, 'execute')
  // 分支不复制检查点
  assert.equal(getAgentCheckpoint(db, scope, forked.conversation.id), null)
  // 截止消息不存在时返回 null
  assert.equal(forkConversation(db, 't1', 'u1', source.id, { upToMessageId: 'missing' }), null)
  // 其他用户不能分叉
  assert.equal(forkConversation(db, 't1', 'u2', source.id), null)
})

test('17C 任务级重规划：保留已完成历史、原子替换未完成步骤并回到 plan 阶段', () => {
  // 内存库
  const db = createDb()
  // 账号作用域
  const scope = { tenantId: 't1', userId: 'u1' }
  // 会话
  const conv = createConversation(db, { ...scope, title: '重规划测试' })
  // 待办作用域
  const todoScope = { ...scope, conversationId: conv.id }
  // 待办服务
  const todoService = createTodoService(db, todoScope)
  // 创建初始计划
  const created = todoService.create(['收集资料', '生成报告'])
  assert.equal(created.ok, true)
  // 切执行
  assert.equal(todoService.setPhase('execute').ok, true)
  // 完成第一步
  assert.equal(todoService.complete(created.data.created[0].id, '资料已齐').ok, true)
  // 把第二步设为进行中
  assert.equal(todoService.update(created.data.created[1].id, { status: 'in_progress' }).ok, true)
  // 执行重规划
  const replanned = todoService.replan(['补充市场比较案例', '调整估值参数', '生成最终报告'], '原方案缺少可比案例')
  // 重规划成功
  assert.equal(replanned.ok, true)
  // 回到 plan 阶段等待确认
  assert.equal(replanned.data.phase, 'plan')
  // 新步骤 3 项且全部 pending
  assert.equal(replanned.data.created.length, 3)
  assert.ok(replanned.data.created.every((item) => item.status === 'pending'))
  // 完整清单保留已完成的第一项 + 3 项新步骤 = 4 项
  assert.equal(replanned.data.plan.length, 4)
  assert.equal(replanned.data.plan[0].status, 'completed')
  // 旧未完成项已被移除
  assert.ok(!replanned.data.plan.some((item) => item.step === '生成报告'))
  // 存在未完成项
  assert.equal(hasUnfinishedTodos(db, todoScope), true)
  // 审批后切换执行
  assert.equal(todoService.setPhase('execute').ok, true)
  // 逐项完成所有未完成步骤
  for (const item of replanned.data.created) {
    assert.equal(todoService.complete(item.id, '已完成').ok, true)
  }
  // 全部完成后无未完成待办
  assert.equal(hasUnfinishedTodos(db, todoScope), false)
  // 完成度语义收敛：无未完成项直接判定完成
  assert.equal(decideSemanticConvergence({ hasUnfinishedTodos: false, wrapUpMode: false, convergenceNudges: 0, maxConvergenceNudges: 2 }), 'complete')
  // 有未完成项首次提醒继续
  assert.equal(decideSemanticConvergence({ hasUnfinishedTodos: true, wrapUpMode: false, convergenceNudges: 0, maxConvergenceNudges: 2 }), 'nudge')
  // 多次提醒后仍有未完成项则暂停并保留检查点
  assert.equal(decideSemanticConvergence({ hasUnfinishedTodos: true, wrapUpMode: false, convergenceNudges: 2, maxConvergenceNudges: 2 }), 'pause')
  // 收尾模式下有未完成项立即暂停
  assert.equal(decideSemanticConvergence({ hasUnfinishedTodos: true, wrapUpMode: true, convergenceNudges: 0, maxConvergenceNudges: 2 }), 'pause')
  // 新会话没有计划时重规划返回可读错误
  const emptyConv = createConversation(db, { ...scope, title: '空计划' })
  // 空计划服务
  const emptyService = createTodoService(db, { ...scope, conversationId: emptyConv.id })
  // 重规划失败
  const failed = emptyService.replan(['步骤一', '步骤二'])
  assert.equal(failed.ok, false)
  assert.ok(failed.error.includes('todo_create'))
})

test('21K 检查点多版本：每次保存留一份历史版本，可按版本回滚，越权不可读，清除/删会话同步清理', () => {
  // 内存库
  const db = createDb()
  // 账号作用域
  const scope = { tenantId: 't1', userId: 'u1' }
  // 会话
  const conv = createConversation(db, { ...scope, title: '多版本检查点' })
  // 连续完成三轮，各写一份检查点
  saveAgentCheckpoint(db, scope, {
    conversationId: conv.id,
    runId: 'run-1',
    messageId: 'msg-1',
    step: 1,
    messages: [{ role: 'user', content: '第一步' }]
  })
  // 第二轮
  saveAgentCheckpoint(db, scope, {
    conversationId: conv.id,
    runId: 'run-1',
    messageId: 'msg-1',
    step: 2,
    messages: [{ role: 'user', content: '第一步' }, { role: 'assistant', content: '第二步完成' }]
  })
  // 第三轮
  saveAgentCheckpoint(db, scope, {
    conversationId: conv.id,
    runId: 'run-1',
    messageId: 'msg-1',
    step: 3,
    messages: [
      { role: 'user', content: '第一步' },
      { role: 'assistant', content: '第二步完成' },
      { role: 'assistant', content: '第三步完成' }
    ]
  })
  // 历史版本应有 3 份且最新在前
  const versions = listAgentCheckpointVersions(db, scope, conv.id)
  assert.equal(versions.length, 3)
  assert.equal(versions[0].step, 3)
  assert.equal(versions[2].step, 1)
  // 最新检查点是第 3 轮
  assert.equal(getAgentCheckpoint(db, scope, conv.id).step, 3)
  // 回滚读取第 1 轮版本：消息正文只含第一步
  const first = getAgentCheckpointVersion(db, scope, conv.id, versions[2].id)
  assert.ok(first)
  assert.equal(first.step, 1)
  assert.equal(first.messages.length, 1)
  assert.equal(first.messages[0].content, '第一步')
  // 指定版本不存在返回 null
  assert.equal(getAgentCheckpointVersion(db, scope, conv.id, 999999), null)
  // 其他用户不能读该版本
  assert.equal(getAgentCheckpointVersion(db, { tenantId: 't1', userId: 'u2' }, conv.id, versions[0].id), null)
  // 其他租户也不能读
  assert.equal(getAgentCheckpointVersion(db, { tenantId: 't2', userId: 'u1' }, conv.id, versions[0].id), null)
  // 版本列表同样按账号隔离
  assert.equal(listAgentCheckpointVersions(db, { tenantId: 't1', userId: 'u2' }, conv.id).length, 0)
  // 跨会话不能拿别的会话的版本
  const otherConv = createConversation(db, { ...scope, title: '另一个会话' })
  assert.equal(getAgentCheckpointVersion(db, scope, otherConv.id, versions[0].id), null)
  // 放弃续跑：最新检查点与历史版本一并清空
  clearAgentCheckpoint(db, scope, conv.id)
  assert.equal(getAgentCheckpoint(db, scope, conv.id), null)
  assert.equal(listAgentCheckpointVersions(db, scope, conv.id).length, 0)
  // 再写两版后删除会话：最新检查点与历史版本都随会话清理
  saveAgentCheckpoint(db, scope, { conversationId: conv.id, runId: 'r', messageId: 'm', step: 1, messages: [{ role: 'user', content: 'a' }] })
  saveAgentCheckpoint(db, scope, { conversationId: conv.id, runId: 'r', messageId: 'm', step: 2, messages: [{ role: 'user', content: 'b' }] })
  assert.equal(listAgentCheckpointVersions(db, scope, conv.id).length, 2)
  deleteConversation(db, 't1', 'u1', conv.id)
  assert.equal(getAgentCheckpoint(db, scope, conv.id), null)
  assert.equal(listAgentCheckpointVersions(db, scope, conv.id).length, 0)
})

test('21K 检查点版本裁剪：超过上限只保留最近 N 版，最新检查点不受影响', () => {
  // 内存库
  const db = createDb()
  // 账号作用域
  const scope = { tenantId: 't1', userId: 'u1' }
  // 会话
  const conv = createConversation(db, { ...scope, title: '版本裁剪' })
  // 版本上限（来自共享配置）
  const maxVersions = AGENT_RUNTIME_LIMITS.checkpointMaxVersions
  // 写入超过上限 3 轮
  for (let step = 1; step <= maxVersions + 3; step += 1) {
    saveAgentCheckpoint(db, scope, {
      conversationId: conv.id,
      runId: 'run',
      messageId: 'msg',
      step,
      messages: [{ role: 'user', content: `第 ${step} 轮` }]
    })
  }
  // 历史版本数量被裁剪到上限
  const versions = listAgentCheckpointVersions(db, scope, conv.id)
  assert.equal(versions.length, maxVersions)
  // 保留的是最新的 maxVersions 版：最新是最后一轮，最旧是可裁窗口起点
  assert.equal(versions[0].step, maxVersions + 3)
  assert.equal(versions[versions.length - 1].step, 4)
  // 最新检查点仍是最新一轮
  assert.equal(getAgentCheckpoint(db, scope, conv.id).step, maxVersions + 3)
  // 请求超量列表也被收敛到上限
  assert.equal(listAgentCheckpointVersions(db, scope, conv.id, 999).length, maxVersions)
})
test('21P 检查点编解码：保留图片字节，旧损坏图片片段降级不阻断续跑', () => {
  // 加载检查点编解码器（编译输出）
  const { encodeCheckpointMessages, decodeCheckpointMessages } = require(`${buildRoot}/main/agent/checkpoint-codec.js`)
  // 模拟带图片视觉输入、工具调用与工具结果的运行时消息
  const imageBytes = new Uint8Array([137, 80, 78, 71, 13, 10])
  // 原始消息数组
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', image: imageBytes, mediaType: 'image/png' }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'demo', input: { path: 'a.png' } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call-1', toolName: 'demo', output: { type: 'json', value: { ok: true } } }] }
  ]
  // 编码后必须可 JSON 往返，且图片字节以 base64 标记保存而不是数字键对象
  const encoded = encodeCheckpointMessages(messages)
  assert.equal(encoded[0].content[1].image.__yunqiCheckpointBinary, 'base64')
  // 模拟写入数据库再读出的 JSON 往返
  const roundTripped = JSON.parse(JSON.stringify(encoded))
  // 解码后图片恢复为 Uint8Array 且内容一致
  const decoded = decodeCheckpointMessages(roundTripped)
  assert.ok(decoded[0].content[1].image instanceof Uint8Array)
  assert.deepEqual(Array.from(decoded[0].content[1].image), Array.from(imageBytes))
  assert.equal(decoded[1].content[0].input.path, 'a.png')
  assert.equal(decoded[2].content[0].output.value.ok, true)
  // 旧版本 JSON 序列化损坏的图片对象（数字键对象）应降级为文本占位而不是让续跑报 Invalid prompt
  const legacy = [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', image: { '0': 137, '1': 80 }, mediaType: 'image/png' }] }]
  // 清洗后的消息
  const repaired = decodeCheckpointMessages(legacy)
  assert.equal(repaired[0].content[1].type, 'text')
  assert.match(repaired[0].content[1].text, /历史图片/)
})
