/**
 * 阶段 17B 记忆系统化与语义召回离线测试（node:test + node:sqlite，不调用任何模型）。
 * 覆盖：本地特征相似度、冲突检测、时间衰减与访问强化；账号级/项目级作用域隔离与项目覆盖；
 * 去重合并、冲突替代、容量审计、提示词预算与访问统计；memory_* 工具读写与来源记录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { SCHEMA_SQL } = require(`${buildRoot}/main/local-db/schema.js`)
const {
  computeMemoryStrength,
  detectMemoryConflict,
  memorySimilarity,
  rankMemoriesForQuery,
  MS_PER_DAY
} = require(`${buildRoot}/main/local-db/memory-ranking.js`)
const {
  addMemoryDetailed,
  addMemory,
  listAllMemories,
  searchMemories,
  recallMemoriesForPrompt,
  updateMemory,
  listMemoryAudits,
  buildMemoriesPrompt
} = require(`${buildRoot}/main/local-db/repositories/memories.js`)
const { createMemoryTools } = require(`${buildRoot}/main/agent/tools/memory-tools.js`)
const { openDatabase, closeDatabase } = require(`${buildRoot}/main/local-db/client.js`)

/** 新建带完整 schema 的内存库。 */
function createMemoryDb() {
  // 内存 SQLite
  const db = new DatabaseSync(':memory:')
  // 建表
  db.exec(SCHEMA_SQL)
  // 返回连接
  return db
}

test('17B 排序纯函数：相似度、冲突检测、衰减与访问强化', () => {
  // 相关文本相似度应高于无关文本
  const related = memorySimilarity('看房时提醒用户带身份证和征信报告', [], '看房需要带什么材料')
  // 无关文本相似度
  const unrelated = memorySimilarity('回答房产问题时优先用表格对比', [], '看房需要带什么材料')
  // 相关度更高
  assert.ok(related > unrelated)
  // 数值变化判定冲突
  const numberConflict = detectMemoryConflict('购房预算 300 万', '购房预算 500 万')
  // 应判为冲突且原因明确
  assert.equal(numberConflict.conflict, true)
  // 否定极性变化判定冲突
  const negationConflict = detectMemoryConflict('用户喜欢三居室', '用户不喜欢三居室')
  // 应判为冲突
  assert.equal(negationConflict.conflict, true)
  // 构造基础记忆视图
  const base = {
    content: '测试记忆',
    tags: [],
    confidence: 0.8,
    importance: 0.5,
    lastUsedAt: '',
    useCount: 0,
    updatedAt: new Date().toISOString(),
    createdAt: new Date().toISOString()
  }
  // 当前强度
  const fresh = computeMemoryStrength(base, Date.now())
  // 60 天后的强度
  const old = computeMemoryStrength(base, Date.now() + 60 * MS_PER_DAY)
  // 时间衰减使强度下降
  assert.ok(old < fresh)
  // 访问次数增加会提升强度
  const used = computeMemoryStrength({ ...base, useCount: 5 }, Date.now())
  // 使用过的记忆更强
  assert.ok(used > fresh)
  // 项目级记忆在同项目下应获得加分并排在前面
  const accountItem = { ...base, id: 'a', projectId: '', status: 'active', strength: fresh, updatedAt: '2026-12-01T00:00:00.000Z' }
  // 项目级同内容条目
  const projectItem = { ...base, id: 'b', projectId: 'p1', status: 'active', strength: fresh, updatedAt: '2026-12-01T00:00:00.000Z' }
  // 排序
  const ranked = rankMemoriesForQuery([accountItem, projectItem], '', { projectId: 'p1' })
  // 项目级应优先
  assert.equal(ranked[0].id, 'b')
})

test('17B 作用域隔离与项目级覆盖：项目记忆只在当前项目召回，冲突时覆盖账号级', async () => {
  // 内存库
  const db = createMemoryDb()
  // 账号作用域
  const accountScope = { tenantId: 't1', userId: 'u1' }
  // 项目 A 作用域
  const projectScope = { tenantId: 't1', userId: 'u1', projectId: 'pA' }
  // 写入账号级预算记忆
  addMemory(db, accountScope, { content: '购房预算 300 万', tags: ['预算'], confidence: 0.9 })
  // 在项目 A 写入冲突预算记忆，应独立保存为项目级
  const projectResult = addMemoryDetailed(db, projectScope, {
    content: '购房预算 500 万',
    tags: ['预算'],
    sourceKind: 'tool',
    sourceConversationId: 'conv-1',
    confidence: 0.9
  })
  // 项目级是新建而不是替代账号级
  assert.equal(projectResult.action, 'created')
  // 项目 A 召回预算，应只返回项目级这一条
  const inProject = await searchMemories(db, projectScope, '购房预算')
  // 断言结果非空
  assert.ok(inProject.length >= 1)
  // 第一条为项目级
  assert.equal(inProject[0].projectId, 'pA')
  // 同内容账号级被项目级覆盖不重复出现
  assert.equal(inProject.filter((item) => item.content.includes('预算')).length, 1)
  // 项目 B 只能看到账号级预算
  const otherProject = await searchMemories(db, { ...projectScope, projectId: 'pB' }, '购房预算')
  // 返回账号级
  assert.equal(otherProject[0].content, '购房预算 300 万')
  // 普通无项目会话只召回账号级
  const noProject = await searchMemories(db, accountScope, '购房预算')
  // 只含账号级
  assert.equal(noProject.length, 1)
  // 其他用户完全隔离
  const otherUser = await searchMemories(db, { tenantId: 't1', userId: 'u2' }, '购房预算')
  // 无结果
  assert.equal(otherUser.length, 0)
  // 项目 A 会话工具强制 account 写入账号级
  const [saveTool] = createMemoryTools(db, projectScope, { conversationId: 'conv-1' })
  // 执行保存
  const saved = await saveTool.execute({ content: '用户每周五下午看房', scope: 'account', tags: ['时间'] })
  // 保存成功且落到账号级
  assert.equal(saved.ok, true)
  assert.equal(saved.item.projectId, '')
})

test('17B 去重合并、冲突替代与审计留痕', () => {
  // 内存库
  const db = createMemoryDb()
  // 作用域
  const scope = { tenantId: 't1', userId: 'u1' }
  // 首次写入
  const first = addMemoryDetailed(db, scope, { content: '购房预算 300 万', tags: ['预算'], sourceKind: 'manual' })
  // 新建
  assert.equal(first.action, 'created')
  // 重复写入同一内容
  const duplicate = addMemoryDetailed(db, scope, { content: '购房预算 300 万', tags: ['重要'], sourceKind: 'manual' })
  // 命中重复并合并标签
  assert.equal(duplicate.action, 'updated')
  assert.equal(duplicate.item.id, first.item.id)
  // 标签已合并
  assert.ok(duplicate.item.tags.includes('重要'))
  // 冲突写入新预算
  const conflict = addMemoryDetailed(db, scope, { content: '购房预算 500 万', tags: ['预算'], sourceKind: 'tool' })
  // 应替代旧记忆
  assert.equal(conflict.action, 'superseded')
  assert.deepEqual(conflict.supersededIds, [first.item.id])
  // 管理页包含非活跃记忆
  const all = listAllMemories(db, scope, {})
  // 应有两条
  assert.equal(all.length, 2)
  // 旧记忆状态为 superseded 并指向新记忆
  const oldItem = all.find((item) => item.id === first.item.id)
  assert.equal(oldItem.status, 'superseded')
  assert.equal(oldItem.supersededBy, conflict.item.id)
  // 默认只看活跃记忆
  const active = listAllMemories(db, scope, { activeOnly: true })
  assert.equal(active.length, 1)
  // 显式更新记忆触发同作用域近重复替代
  const updated = updateMemory(db, scope, conflict.item.id, { content: '购房预算 500 万以内', tags: ['预算', '上限'] })
  // 更新成功
  assert.equal(updated.id, conflict.item.id)
  // 审计至少包含创建、更新与替代记录
  const audits = listMemoryAudits(db, scope, 50)
  // 动作集合
  const actions = new Set(audits.map((audit) => audit.action))
  // 包含创建
  assert.ok(actions.has('create'))
  // 包含替代
  assert.ok(actions.has('supersede'))
  // 包含更新
  assert.ok(actions.has('update'))
})

test('17B 提示词预算裁剪与仅对实际注入项记使用', async () => {
  // 内存库
  const db = createMemoryDb()
  // 作用域
  const scope = { tenantId: 't1', userId: 'u1' }
  // 写入 3 条较长记忆
  addMemory(db, scope, { content: `看房偏好第一条：${'需要带身份证和征信报告'.repeat(6)}`, tags: ['看房'] })
  // 第二条
  addMemory(db, scope, { content: `看房偏好第二条：${'优先选择南北通透户型'.repeat(6)}`, tags: ['看房'] })
  // 第三条
  addMemory(db, scope, { content: `看房偏好第三条：${'小区交通便利有地铁'.repeat(6)}`, tags: ['看房'] })
  // 按 120 字符预算召回
  const selected = await recallMemoriesForPrompt(db, scope, '看房偏好', { limit: 10, maxChars: 120 })
  // 至少有一条
  assert.ok(selected.length >= 1)
  // 拼成的提示词不超过预算 + 固定标题开销
  const prompt = buildMemoriesPrompt(selected, 120)
  // 应包含省略标记或未超预算
  assert.ok(prompt.length <= 220)
  // 实际只对选中项记录使用
  const all = listAllMemories(db, scope, {})
  // 总条数
  assert.equal(all.length, 3)
  // 未选中的记忆使用次数应为 0
  const unselected = all.filter((item) => !selected.some((picked) => picked.id === item.id))
  // 未选中项使用次数为 0
  assert.ok(unselected.every((item) => item.useCount === 0))
  // 选中项使用次数至少为 1
  assert.ok(all.filter((item) => selected.some((picked) => picked.id === item.id)).every((item) => item.useCount === 1))
})

test('17B 记忆工具：项目会话默认写入项目级并记录来源，检索只返回相关项', async () => {
  // 内存库
  const db = createMemoryDb()
  // 项目作用域
  const scope = { tenantId: 't1', userId: 'u1', projectId: 'pA' }
  // 创建工具
  const [saveTool, searchTool, forgetTool] = createMemoryTools(db, scope, { conversationId: 'conv-9' })
  // 保存一条无关记忆
  const other = await saveTool.execute({ content: '回答房产问题时优先用表格对比', tags: ['格式'] })
  // 保存成功
  assert.equal(other.ok, true)
  // 保存一条项目记忆
  const saved = await saveTool.execute({ content: '本项目看房时重点提醒带身份证和征信报告', tags: ['看房'], importance: 0.9 })
  // 保存成功
  assert.equal(saved.ok, true)
  // 默认写入项目级
  assert.equal(saved.item.projectId, 'pA')
  // 来源为模型工具
  assert.equal(saved.item.sourceKind, 'tool')
  // 来源会话已记录
  assert.equal(saved.item.sourceConversationId, 'conv-9')
  // 只检索与看房相关的记忆
  const searched = await searchTool.execute({ query: '看房材料' })
  // 搜索成功
  assert.equal(searched.ok, true)
  // 只返回看房记忆，不返回表格记忆
  assert.ok(searched.items.length >= 1)
  // 所有命中项都应与看房相关
  assert.ok(searched.items.every((item) => item.content.includes('看房')))
  // 使用次数已更新
  assert.ok(searched.items[0].useCount >= 1)
  // 没有项目时强制保存项目级应报错
  const [plainSave] = createMemoryTools(db, { tenantId: 't1', userId: 'u1' })
  // 执行保存
  const failed = await plainSave.execute({ content: '无项目强制项目级', scope: 'project' })
  // 返回可读错误
  assert.equal(failed.ok, false)
  // 删除记忆成功
  const forgotten = await forgetTool.execute({ id: other.item.id })
  // 删除成功
  assert.equal(forgotten.ok, true)
  // 再次删除失败
  const again = await forgetTool.execute({ id: other.item.id })
  // 已不存在
  assert.equal(again.ok, false)
})

test('17B 老库迁移：旧 user_memories 表自动补列、建审计表并保留旧数据', () => {
  // 临时 userData 目录
  const userDataDir = mkdtempSync(join(tmpdir(), 'memory-migrate-'))
  try {
    // 租户库目录
    const tenantDir = join(userDataDir, 'tenants', 't1')
    // 建目录
    mkdirSync(tenantDir, { recursive: true })
    // 先按阶段 7 旧结构建库并写入一条旧记忆
    const legacy = new DatabaseSync(join(tenantDir, 'app.db'))
    // 旧表只有 6 列
    legacy.exec(`CREATE TABLE user_memories (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`)
    // 写入旧数据
    legacy.prepare("INSERT INTO user_memories (id, tenant_id, user_id, content, tags) VALUES ('m-old', 't1', 'u1', '旧记忆：偏好电梯房', '[]')").run()
    // 关闭旧库
    legacy.close()
    // 用正式入口重新打开，应触发补列与索引
    const db = openDatabase({ userDataDir, tenantId: 't1' })
    // 读取列名
    const columns = db.prepare('PRAGMA table_info(user_memories)').all().map((item) => item.name)
    // 新列已补齐
    assert.ok(columns.includes('project_id'))
    assert.ok(columns.includes('status'))
    assert.ok(columns.includes('confidence'))
    // 旧数据保留且默认值正确
    const items = listAllMemories(db, { tenantId: 't1', userId: 'u1' }, {})
    // 旧记录仍在
    assert.equal(items.length, 1)
    // 默认账号级
    assert.equal(items[0].projectId, '')
    // 默认活跃
    assert.equal(items[0].status, 'active')
    // 审计表可用
    addMemoryDetailed(db, { tenantId: 't1', userId: 'u1' }, { content: '旧库迁移后新增记忆', sourceKind: 'manual' })
    // 应写入审计
    assert.equal(listMemoryAudits(db, { tenantId: 't1', userId: 'u1' }, 10).length, 1)
    // 关闭并清理缓存连接
    closeDatabase('t1')
  } finally {
    // 删除临时目录
    rmSync(userDataDir, { recursive: true, force: true })
  }
})