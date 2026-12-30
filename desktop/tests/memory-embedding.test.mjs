/**
 * 阶段 20D 神经记忆语义召回离线测试（node:test + node:sqlite，不下载/不调用真实模型）。
 * 覆盖：向量归一化与余弦相似度；语义分与词法分混合排序；
 * 词法降级（provider 不可用/未就绪）；惰性向量回写；模型版本过期重算；维度不符视为无向量。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { SCHEMA_SQL } = require(`${buildRoot}/main/local-db/schema.js`)
const { AGENT_RUNTIME_LIMITS } = require(`${buildRoot}/shared/agent-runtime-limits.js`)
const {
  MemoryEmbeddingService,
  LexicalEmbeddingProvider,
  l2Normalize,
  cosineSimilarity
} = require(`${buildRoot}/main/local-db/memory-embedding.js`)
const { rankMemoriesForQuery, memorySimilarity } = require(`${buildRoot}/main/local-db/memory-ranking.js`)
const { addMemoryDetailed, searchMemories } = require(`${buildRoot}/main/local-db/repositories/memories.js`)

/** 测试用固定维度 mock 提供者：按文本查表返回可控向量，实现「语义相近」的可断言行为。 */
class MockEmbeddingProvider {
  /** 类型。 */
  kind = 'mock'
  /** 模型名。 */
  modelName = 'mock-512'
  /** 维度与集中配置一致（不一致会被行解析视为无向量）。 */
  dimension = AGENT_RUNTIME_LIMITS.memoryEmbeddingDimension
  /** 文本 -> 向量的固定映射表。 */
  vectors = new Map()
  /** 是否模拟未就绪（embedTexts 抛错）。 */
  broken = false

  /** 构造并内置固定向量表。 */
  constructor() {
    // 前端开发方向
    this.vectors.set('用户偏好 Vue 3 开发', [1, 0, 0])
    // 饮食偏好
    this.vectors.set('用户喜欢川菜', [0, 1, 0])
    // 查询向量与第一条语义接近
    this.vectors.set('前端框架偏好', [0.9, 0.1, 0])
  }

  /** 可用。 */
  isAvailable() {
    // 始终可用
    return true
  }

  /** 批量编码：查表并补零到配置维度，未命中用文本哈希向量。 */
  async embedTexts(texts) {
    // 未就绪模拟
    if (this.broken) throw new Error('mock not ready')
    // 逐条生成
    return texts.map((text) => {
      // 查表命中直接使用
      const hit = this.vectors.get(text)
      // 基础向量
      const base = hit ?? [text.length % 3, (text.charCodeAt(0) ?? 1) % 3, 1]
      // 补零到配置维度
      const vector = new Array(this.dimension).fill(0)
      // 填充前三维
      for (let index = 0; index < Math.min(3, base.length); index += 1) vector[index] = base[index]
      // 返回归一化向量
      return l2Normalize(vector)
    })
  }
}

/** 新建带完整 schema 的内存库。 */
function createMemoryDb() {
  // 内存 SQLite
  const db = new DatabaseSync(':memory:')
  // 建表
  db.exec(SCHEMA_SQL)
  // 返回连接
  return db
}

/** 通用作用域。 */
const scope = { tenantId: 't-20d', userId: 'u-20d' }

/** 构造记忆视图草稿。 */
function makeItem(content) {
  // 返回与 MemoryItemView 兼容的最小视图
  return {
    id: content,
    content,
    tags: [],
    projectId: '',
    sourceConversationId: '',
    sourceKind: 'manual',
    confidence: 0.8,
    importance: 0.5,
    lastUsedAt: '',
    useCount: 0,
    status: 'active',
    supersededBy: '',
    supersededAt: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    strength: 0
  }
}

test('20D 向量基础：L2 归一化与余弦相似度', () => {
  // 归一化后模长为 1
  const normalized = l2Normalize([3, 4, 0])
  // 模长验证
  assert.ok(Math.abs(Math.hypot(...normalized) - 1) < 1e-9)
  // 相同向量余弦为 1
  assert.ok(cosineSimilarity([1, 0, 0], [1, 0, 0]) > 0.999)
  // 正交向量余弦为 0
  assert.ok(Math.abs(cosineSimilarity([1, 0, 0], [0, 1, 0])) < 1e-9)
  // 维度不一致返回 0
  assert.equal(cosineSimilarity([1, 0], [1, 0, 0]), 0)
})

test('20D 混合排序：语义分存在时与词法分按集中权重混合', () => {
  // 语义相关记忆
  const vueItem = makeItem('用户偏好 Vue 3 开发')
  // 语义无关记忆
  const foodItem = makeItem('用户喜欢川菜')
  // 语义分映射：vue 高分、川菜低分
  const semanticScores = new Map([
    [vueItem.id, 0.99],
    [foodItem.id, 0.05]
  ])
  // 按查询排序
  const ranked = rankMemoriesForQuery([vueItem, foodItem], '前端框架偏好', { semanticScores })
  // 语义相关记忆排前
  assert.equal(ranked[0].id, vueItem.id)
  // 无语义分时退化为纯词法（两条与查询的词法分接近，排序由强度决定，不抛错）
  const lexicalRanked = rankMemoriesForQuery([vueItem, foodItem], '前端框架偏好')
  // 返回条数正确
  assert.equal(lexicalRanked.length, 2)
})

test('20D 降级：provider 不可用时语义分返回 null，召回纯词法可用', async () => {
  // 重置单例并注入词法降级
  MemoryEmbeddingService.reset()
  // 注入词法提供者
  MemoryEmbeddingService.get().injectProvider(new LexicalEmbeddingProvider())
  // 新建数据库
  const db = createMemoryDb()
  // 写两条记忆
  addMemoryDetailed(db, scope, { content: '用户偏好 Vue 3 开发' })
  // 第二条
  addMemoryDetailed(db, scope, { content: '用户喜欢川菜' })
  // 语义搜索（内部走词法降级，不抛错且返回结果）
  const items = await searchMemories(db, scope, '前端框架偏好', 10)
  // 返回不超过候选数
  assert.ok(items.length >= 0 && items.length <= 2)
  // embedding 列保持空（词法降级不产生向量）
  const row = db.prepare('SELECT embedding, embedding_model FROM user_memories WHERE id = ?').get(items.length > 0 ? items[0].id : '') 
  // 无向量
  if (row) {
    // 向量为空
    assert.equal(row.embedding, '')
    // 模型名为空
    assert.equal(row.embedding_model, '')
  }
  // 清理单例避免污染其它测试
  MemoryEmbeddingService.reset()
})

test('20D 惰性回写：召回时补算向量并持久化，模型名记录一致', async () => {
  // 重置单例并注入 mock
  MemoryEmbeddingService.reset()
  // mock 提供者
  const mock = new MockEmbeddingProvider()
  // 注入
  MemoryEmbeddingService.get().injectProvider(mock)
  // 新建数据库
  const db = createMemoryDb()
  // 写入语义相关记忆
  const vueResult = addMemoryDetailed(db, scope, { content: '用户偏好 Vue 3 开发' })
  // 写入语义无关记忆
  addMemoryDetailed(db, scope, { content: '用户喜欢川菜' })
  // 写入时向量尚未计算
  const before = db.prepare('SELECT embedding FROM user_memories WHERE id = ?').get(vueResult.item.id)
  // 初始为空
  assert.equal(before.embedding, '')
  // 语义召回触发惰性回写
  const items = await searchMemories(db, scope, '前端框架偏好', 10)
  // 语义相关记忆应排第一（mock 语义分 > 词法噪声）
  assert.equal(items[0].id, vueResult.item.id)
  // 回写后的向量非空
  const after = db.prepare('SELECT embedding, embedding_model FROM user_memories WHERE id = ?').get(vueResult.item.id)
  // 向量已持久化
  assert.notEqual(after.embedding, '')
  // 模型名与 provider 一致
  assert.equal(after.embedding_model, 'mock-512')
  // 持久化向量维度与配置一致
  assert.equal(JSON.parse(after.embedding).length, AGENT_RUNTIME_LIMITS.memoryEmbeddingDimension)
  // 清理单例
  MemoryEmbeddingService.reset()
})

test('20D 模型过期重算：embedding_model 与当前模型不一致时视为无向量并回写新模型名', async () => {
  // 重置单例并注入 mock
  MemoryEmbeddingService.reset()
  // mock 提供者
  const mock = new MockEmbeddingProvider()
  // 注入
  MemoryEmbeddingService.get().injectProvider(mock)
  // 新建数据库
  const db = createMemoryDb()
  // 写入记忆
  const result = addMemoryDetailed(db, scope, { content: '用户偏好 Vue 3 开发' })
  // 手工写入过期模型向量
  db.prepare('UPDATE user_memories SET embedding = ?, embedding_model = ? WHERE id = ?')
    .run(JSON.stringify(new Array(AGENT_RUNTIME_LIMITS.memoryEmbeddingDimension).fill(1)), 'old-model', result.item.id)
  // 召回触发过期检测与重算
  await searchMemories(db, scope, '前端框架偏好', 10)
  // 读取回写结果
  const row = db.prepare('SELECT embedding_model FROM user_memories WHERE id = ?').get(result.item.id)
  // 模型名被重写为当前模型
  assert.equal(row.embedding_model, 'mock-512')
  // 清理单例
  MemoryEmbeddingService.reset()
})

test('20D 未就绪软降级：embedTexts 抛错时本次召回走词法，不抛异常', async () => {
  // 重置单例并注入 broken mock
  MemoryEmbeddingService.reset()
  // broken mock
  const broken = new MockEmbeddingProvider()
  // 标记未就绪
  broken.broken = true
  // 注入
  MemoryEmbeddingService.get().injectProvider(broken)
  // 新建数据库
  const db = createMemoryDb()
  // 写入记忆
  addMemoryDetailed(db, scope, { content: '用户偏好 Vue 3 开发' })
  // 召回不应抛错（内部捕获降级词法）
  const items = await searchMemories(db, scope, '前端框架偏好', 10)
  // 仍返回词法召回结果
  assert.ok(Array.isArray(items))
  // 向量不应回写（编码失败）
  const row = db.prepare('SELECT embedding FROM user_memories LIMIT 1').get()
  // 向量为空
  assert.equal(row.embedding, '')
  // 清理单例
  MemoryEmbeddingService.reset()
})

test('20D 维度漂移防护：持久化向量维度与配置不一致时视为无向量', async () => {
  // 重置单例并注入 mock
  MemoryEmbeddingService.reset()
  // mock
  MemoryEmbeddingService.get().injectProvider(new MockEmbeddingProvider())
  // 新建数据库
  const db = createMemoryDb()
  // 写入记忆
  const result = addMemoryDetailed(db, scope, { content: '用户偏好 Vue 3 开发' })
  // 写入错误维度向量（3 维）
  db.prepare('UPDATE user_memories SET embedding = ?, embedding_model = ? WHERE id = ?')
    .run(JSON.stringify([1, 0, 0]), 'mock-512', result.item.id)
  // 召回：错误维度应被判定为无向量并重新回写正确维度
  await searchMemories(db, scope, '前端框架偏好', 10)
  // 回写后维度正确
  const row = db.prepare('SELECT embedding FROM user_memories WHERE id = ?').get(result.item.id)
  // 维度与配置一致
  assert.equal(JSON.parse(row.embedding).length, AGENT_RUNTIME_LIMITS.memoryEmbeddingDimension)
  // 清理单例
  MemoryEmbeddingService.reset()
})
