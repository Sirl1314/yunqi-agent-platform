/**
 * 阶段 77：侧栏会话置顶与时间分组离线测试（node:test + node:sqlite，不调用任何模型）。
 * 覆盖：置顶/取消置顶持久化、置顶不改 updated_at、置顶优先排序与账号隔离、时间分组边界与空分组省略。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
// Agent 测试编译输出目录
const buildRoot = '../node_modules/.cache/agent-test-build'
// 本地库建表 SQL 与补列配置
const { SCHEMA_SQL, COLUMN_PATCHES } = require(`${buildRoot}/main/local-db/schema.js`)
// 会话仓储：建会话、列表、置顶
const {
  createConversation,
  listConversations,
  setConversationPinned
} = require(`${buildRoot}/main/local-db/repositories/conversations.js`)
// 时间分组纯函数与标题常量
const {
  groupConversationsByTime,
  CONVERSATION_TIME_GROUP_LABELS
} = require(`${buildRoot}/shared/conversation-groups.js`)

/** 新建带完整 schema 的内存库。 */
function createDb() {
  // 内存 SQLite
  const db = new DatabaseSync(':memory:')
  // 建表
  db.exec(SCHEMA_SQL)
  // 返回连接
  return db
}

/** 构造本地时间 ISO，便于按自然日边界验证分组。 */
function localIso(year, month, day, hour = 12, minute = 0) {
  // JS 月份从 0 开始，这里入参按 1~12 月传入
  return new Date(year, month - 1, day, hour, minute, 0).toISOString()
}

test('77 会话置顶：置顶优先排序、取消置顶恢复时间序、不改变 updated_at、账号隔离', () => {
  // 内存库
  const db = createDb()
  // 当前账号作用域
  const scope = { tenantId: 't1', userId: 'u1' }
  // 建三个普通会话
  const convA = createConversation(db, { ...scope, title: '会话 A' })
  // 第二个
  const convB = createConversation(db, { ...scope, title: '会话 B' })
  // 第三个
  const convC = createConversation(db, { ...scope, title: '会话 C' })
  // 新建会话默认未置顶
  assert.equal(convA.pinnedAt, '')
  // 人为调整 updated_at 拉开时间差：B 最新、A 次之、C 最旧
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(localIso(2026, 12, 29, 11), convB.id)
  // A 为昨天
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(localIso(2026, 12, 28, 10), convA.id)
  // C 为上周
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(localIso(2026, 12, 20, 10), convC.id)
  // 记录置顶前 A 的更新时间
  const beforeA = listConversations(db, scope).find((item) => item.id === convA.id).updatedAt
  // 置顶 A
  const pinnedA = setConversationPinned(db, scope.tenantId, scope.userId, convA.id, true)
  // 置顶成功且带置顶时间
  assert.ok(pinnedA && pinnedA.pinnedAt)
  // 置顶不能修改 updated_at，否则会话会跳到「今天」分组
  assert.equal(pinnedA.updatedAt, beforeA)
  // 列表第一条是置顶的 A
  assert.equal(listConversations(db, scope)[0].id, convA.id)
  // 未置顶会话仍按更新时间倒序：B 在 C 前
  const unpinnedIds = listConversations(db, scope).filter((item) => !item.pinnedAt).map((item) => item.id)
  // 断言顺序
  assert.deepEqual(unpinnedIds, [convB.id, convC.id])
  // 再置顶 C，最新置顶的应排在置顶区最前
  setConversationPinned(db, scope.tenantId, scope.userId, convC.id, true)
  // 置顶区顺序为 C、A
  assert.deepEqual(
    listConversations(db, scope).map((item) => item.id),
    [convC.id, convA.id, convB.id]
  )
  // 其他账号不能置顶 A 的会话
  assert.equal(setConversationPinned(db, 't1', 'u2', convA.id, false), null)
  // A 仍然处于置顶状态
  assert.ok(listConversations(db, scope).find((item) => item.id === convA.id).pinnedAt)
  // 取消置顶 A 后回到按更新时间排序：B、A、C（C 仍置顶）
  setConversationPinned(db, scope.tenantId, scope.userId, convA.id, false)
  // 列表顺序为置顶 C、未置顶 B、未置顶 A
  assert.deepEqual(
    listConversations(db, scope).map((item) => item.id),
    [convC.id, convB.id, convA.id]
  )
  // A 的 pinnedAt 清空
  assert.equal(listConversations(db, scope).find((item) => item.id === convA.id).pinnedAt, '')
  // 其他租户看不到任何会话
  assert.equal(listConversations(db, { tenantId: 't2', userId: 'u1' }).length, 0)
})

test('77 老库补列：conversations 缺少 pinned_at 时自动补列且默认未置顶', () => {
  // 内存库
  const db = new DatabaseSync(':memory:')
  // 模拟老库：只建含基础列的 conversations 表
  db.exec("CREATE TABLE conversations (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '')")
  // 插入一条老会话
  db.prepare('INSERT INTO conversations (id, tenant_id, user_id, title) VALUES (?, ?, ?, ?)').run('old-1', 't1', 'u1', '老会话')
  // 取出 pinned_at 补列配置
  const patch = COLUMN_PATCHES.conversations.find((item) => item.column === 'pinned_at')
  // 必须有补列配置，否则老库升级会报错
  assert.ok(patch)
  // 执行补列
  db.exec(patch.ddl)
  // 老会话默认未置顶
  const row = db.prepare('SELECT pinned_at FROM conversations WHERE id = ?').get('old-1')
  // 默认值必须为空串
  assert.equal(row.pinned_at, '')
})

test('77 时间分组：置顶单独一组，其余按今天/昨天/7 天内/30 天内/更早分组并组内倒序', () => {
  // 固定当前时间为 2026-12-29 12:00（本地时区）
  const now = new Date(2026, 11, 29, 12, 0, 0)
  // 构造跨组样本，故意打乱输入顺序
  const items = [
    // 今天较早
    { id: 'today-1', pinnedAt: '', updatedAt: localIso(2026, 12, 29, 9), createdAt: localIso(2026, 12, 29, 9) },
    // 更早（超过 30 天）
    { id: 'earlier-1', pinnedAt: '', updatedAt: localIso(2026, 11, 1, 10), createdAt: localIso(2026, 11, 1, 10) },
    // 置顶较早
    { id: 'pin-old', pinnedAt: localIso(2026, 12, 20, 8), updatedAt: localIso(2026, 12, 28, 8), createdAt: localIso(2026, 12, 1) },
    // 昨天
    { id: 'yesterday-1', pinnedAt: '', updatedAt: localIso(2026, 12, 28, 23), createdAt: localIso(2026, 12, 1) },
    // 今天较晚
    { id: 'today-2', pinnedAt: '', updatedAt: localIso(2026, 12, 29, 11), createdAt: localIso(2026, 12, 29, 8) },
    // 7 天内（12-24，5 天前）
    { id: 'week-1', pinnedAt: '', updatedAt: localIso(2026, 12, 24, 10), createdAt: localIso(2026, 12, 1) },
    // 30 天内（12-10，19 天前）
    { id: 'month-1', pinnedAt: '', updatedAt: localIso(2026, 12, 10, 10), createdAt: localIso(2026, 12, 1) },
    // 置顶较新
    { id: 'pin-new', pinnedAt: localIso(2026, 12, 29, 7), updatedAt: localIso(2026, 12, 2, 8), createdAt: localIso(2026, 12, 1) }
  ]
  // 执行分组
  const groups = groupConversationsByTime(items, now)
  // 分组键顺序固定
  assert.deepEqual(groups.map((group) => group.key), ['pinned', 'today', 'yesterday', 'last7Days', 'last30Days', 'earlier'])
  // 标题文案符合约定
  assert.deepEqual(groups.map((group) => group.label), ['置顶', '今天', '昨天', '7 天内', '30 天内', '更早'])
  // 置顶组按置顶时间倒序
  assert.deepEqual(groups[0].items.map((item) => item.id), ['pin-new', 'pin-old'])
  // 今天组按更新时间倒序
  assert.deepEqual(groups[1].items.map((item) => item.id), ['today-2', 'today-1'])
  // 其余组各自正确
  assert.deepEqual(groups[2].items.map((item) => item.id), ['yesterday-1'])
  // 7 天内
  assert.deepEqual(groups[3].items.map((item) => item.id), ['week-1'])
  // 30 天内
  assert.deepEqual(groups[4].items.map((item) => item.id), ['month-1'])
  // 更早
  assert.deepEqual(groups[5].items.map((item) => item.id), ['earlier-1'])
  // 缺失分组标题常量校验
  assert.equal(CONVERSATION_TIME_GROUP_LABELS.pinned, '置顶')
})

test('77 时间分组：空分组省略、非法时间归入更早、未来时间归入今天', () => {
  // 固定当前时间
  const now = new Date(2026, 11, 29, 12, 0, 0)
  // 只有今天的会话与一条非法时间会话
  const groups = groupConversationsByTime(
    [
      // 今天
      { id: 'ok', pinnedAt: '', updatedAt: localIso(2026, 12, 29, 8) },
      // 非法时间
      { id: 'bad', pinnedAt: '', updatedAt: 'not-a-date' },
      // 未来时间（时钟偏差）按今天处理
      { id: 'future', pinnedAt: '', updatedAt: localIso(2026, 12, 30, 8) }
    ],
    now
  )
  // 只输出非空分组
  assert.deepEqual(groups.map((group) => group.key), ['today', 'earlier'])
  // 今天的组内按时间倒序，未来时间排前
  assert.deepEqual(groups[0].items.map((item) => item.id), ['future', 'ok'])
  // 非法时间归入更早
  assert.deepEqual(groups[1].items.map((item) => item.id), ['bad'])
})