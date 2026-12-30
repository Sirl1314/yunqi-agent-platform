/**
 * 阶段 22：运行中用户引导（Steering）队列单元测试。
 * 覆盖 FIFO 注入顺序、文本归一化、空文本/超长/队列满/单轮上限/重复/关闭等拒绝原因与文案映射。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 从测试构建目录加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { SteeringQueue, normalizeSteeringText, describeSteeringReject } = require(`${buildRoot}/main/agent/steering.js`)
const { combineSteerTexts } = require(`${buildRoot}/shared/steering.js`)
const { AGENT_RUNTIME_LIMITS } = require(`${buildRoot}/shared/agent-runtime-limits.js`)

/** 构造测试用队列（显式上限，避免依赖集中配置默认值变化影响单测）。 */
function createQueue(overrides = {}) {
  // 返回带明确上限的队列实例
  return new SteeringQueue({
    // 同时等待注入上限
    maxPending: 2,
    // 单条字符上限（20 足够容纳普通测试文案与超长校验）
    maxChars: 20,
    // 单轮接受上限
    maxPerRun: 3,
    ...overrides
  })
}

test('引导文本归一化：非字符串为空串，字符串去除首尾空白', () => {
  // 各种非字符串输入都按空文本处理
  assert.equal(normalizeSteeringText(undefined), '')
  assert.equal(normalizeSteeringText(null), '')
  assert.equal(normalizeSteeringText(123), '')
  assert.equal(normalizeSteeringText({ text: 'x' }), '')
  // 正常字符串去除首尾空白
  assert.equal(normalizeSteeringText('  改用方案 B  '), '改用方案 B')
})

test('引导队列 FIFO：按入队顺序 drain 取走全部并在入队时归一化文本', () => {
  // 创建队列
  const queue = createQueue()
  // 第一条入队
  const first = queue.enqueue({ id: 's1', text: '  先查 2025 年数据  ', createdAt: 100 })
  // 第二条入队
  const second = queue.enqueue({ id: 's2', text: '只看南昌', createdAt: 200 })
  // 两次入队都成功
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  // 文本已去除首尾空白
  assert.equal(first.input.text, '先查 2025 年数据')
  // 待注入数量为 2
  assert.equal(queue.pendingCount(), 2)
  // 一次 drain 取走全部且保持 FIFO
  const drained = queue.drain()
  assert.deepEqual(
    drained.map((item) => item.id),
    ['s1', 's2']
  )
  // 取走后队列为空，重复 drain 返回空数组
  assert.equal(queue.pendingCount(), 0)
  assert.deepEqual(queue.drain(), [])
})

test('引导队列拒绝：空文本、超长、队列满、单轮上限、重复 ID 分别返回原因码', () => {
  // 创建队列（maxPending=2 / maxChars=20 / maxPerRun=3）
  const queue = createQueue()
  // 空文本拒绝
  assert.deepEqual(queue.enqueue({ id: 'empty', text: '   ' }), { ok: false, reason: 'empty_text' })
  // 超长文本拒绝（长度 22 > 20）
  assert.equal(queue.enqueue({ id: 'long', text: '一二三四五六七八九十甲一二三四五六七八九十乙' }).reason, 'too_long')
  // 两条正常入队占满等待队列
  assert.equal(queue.enqueue({ id: 'a', text: '第一条' }).ok, true)
  assert.equal(queue.enqueue({ id: 'b', text: '第二条' }).ok, true)
  // 队列满后第三条被拒绝
  assert.equal(queue.enqueue({ id: 'c', text: '第三条' }).reason, 'queue_full')
  // 重复 ID 也属于拒绝情形（先取走让队列不满，再重复提交同 ID 验证 duplicate）
  queue.drain()
  assert.equal(queue.enqueue({ id: 'a', text: '重复' }).ok, true)
  assert.equal(queue.enqueue({ id: 'a', text: '重复' }).reason, 'duplicate')
  // 已接受 3 条（a、b、a），达到单轮上限 maxPerRun=3 后再入队返回 limit_reached
  queue.drain()
  assert.equal(queue.enqueue({ id: 'last', text: '第四条' }).reason, 'limit_reached')
})

test('引导队列关闭：拒绝后续入队并清空未注入条目', () => {
  // 创建队列并放入一条待注入
  const queue = createQueue()
  assert.equal(queue.enqueue({ id: 's1', text: '调整方向' }).ok, true)
  // 关闭队列（模拟用户停止或运行收尾）
  queue.close()
  // 关闭标记生效
  assert.equal(queue.isClosed(), true)
  // 未注入条目被清空
  assert.equal(queue.pendingCount(), 0)
  assert.deepEqual(queue.drain(), [])
  // 关闭后新引导返回 closed，由渲染层回退为下一轮发送
  assert.deepEqual(queue.enqueue({ id: 's2', text: '继续' }), { ok: false, reason: 'closed' })
})

test('强行引导合并：待注入队列按顺序排在当前草稿前，去空白并过滤空项', () => {
  // 多条排队 + 当前草稿合并
  assert.equal(combineSteerTexts([' 先看南昌 ', '', ' 只看 2025 年 '], '  算了不要  '), '先看南昌\n只看 2025 年\n算了不要')
  // 只有草稿
  assert.equal(combineSteerTexts([], '  直接换方案 B  '), '直接换方案 B')
  // 只有排队文本
  assert.equal(combineSteerTexts(['只保留结论'], ''), '只保留结论')
  // 全部为空
  assert.equal(combineSteerTexts([null, undefined, '   '], '   '), '')
})

test('集中配置：steering 上限已配置且拒绝文案集中可读', () => {
  // 集中配置存在且为正整数
  assert.ok(Number.isInteger(AGENT_RUNTIME_LIMITS.steeringMaxChars) && AGENT_RUNTIME_LIMITS.steeringMaxChars > 0)
  assert.ok(Number.isInteger(AGENT_RUNTIME_LIMITS.steeringMaxPending) && AGENT_RUNTIME_LIMITS.steeringMaxPending > 0)
  assert.ok(Number.isInteger(AGENT_RUNTIME_LIMITS.steeringMaxPerRun) && AGENT_RUNTIME_LIMITS.steeringMaxPerRun > 0)
  // 所有拒绝原因都有非空中文提示
  for (const reason of ['empty_text', 'too_long', 'queue_full', 'limit_reached', 'duplicate', 'closed']) {
    // 提示非空且为字符串
    const message = describeSteeringReject(reason)
    assert.equal(typeof message, 'string')
    assert.ok(message.length > 0)
  }
  // 未知原因有兜底提示
  assert.ok(describeSteeringReject(undefined).length > 0)
})