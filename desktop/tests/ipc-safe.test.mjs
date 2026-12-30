/**
 * IPC 纯化工具测试：验证 Vue 响应式 Proxy（数组/嵌套对象）经 toPlainIpcData 后能被结构化克隆。
 * 对应缺陷：模型表单把 reactive 数组 reasoningLevels 直接传入 IPC 触发「An object could not be cloned.」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
// 读取共享纯化函数
const { toPlainIpcData } = require(`${buildRoot}/shared/ipc-safe.js`)

/** 构造模拟 Vue reactive 的深层 Proxy：数组和对象都被代理，模拟 get 读取时返回代理。 */
function deepProxy(target) {
  // 原始类型直接返回
  if (target === null || typeof target !== 'object') return target
  // 每个被代理过的对象复用同一个 Proxy，避免重复包装
  const cache = new WeakMap()
  // 递归包装函数
  const wrap = (value) => {
    // 原始类型不包装
    if (value === null || typeof value !== 'object') return value
    // 已有代理直接返回
    if (cache.has(value)) return cache.get(value)
    // 创建代理并在 get 时对子对象继续包装
    const proxy = new Proxy(value, {
      get(obj, key, receiver) {
        // 读取真实值
        const raw = Reflect.get(obj, key, receiver)
        // 子对象继续包装成代理，模拟 reactive 的深层响应式
        return typeof raw === 'object' && raw !== null ? wrap(raw) : raw
      }
    })
    // 记录缓存
    cache.set(value, proxy)
    // 返回代理
    return proxy
  }
  // 返回包装结果
  return wrap(target)
}

test('ipc-safe：未纯化的响应式 Proxy 直接 structuredClone 会抛错', () => {
  // 模拟 buildPayload 里嵌套的 reactive 数组
  const payload = { name: 'deepseek', reasoningLevels: deepProxy(['low', 'medium', 'high']) }
  // 直接克隆外层对象会因为嵌套 Proxy 抛 DataCloneError
  assert.throws(() => structuredClone(payload))
})

test('ipc-safe：toPlainIpcData 能把嵌套 Proxy 还原成可克隆的纯数据', () => {
  // 模拟表单提交的完整 payload：嵌套 Proxy 数组 + 嵌套 Proxy 对象
  const payload = {
    name: 'deepseek-chat',
    reasoningLevels: deepProxy(['low', 'medium', 'high']),
    extra: deepProxy({ nested: { flag: true, list: [1, 2, 3] } })
  }
  // 经过纯化
  const plain = toPlainIpcData(payload)
  // 纯化结果必须能被结构化克隆
  assert.doesNotThrow(() => structuredClone(plain))
  // 嵌套数组内容保持完整且是普通数组
  assert.deepEqual(plain.reasoningLevels, ['low', 'medium', 'high'])
  assert.equal(Array.isArray(plain.reasoningLevels), true)
  // 嵌套对象内容保持完整
  assert.deepEqual(plain.extra, { nested: { flag: true, list: [1, 2, 3] } })
})

test('ipc-safe：函数与 Symbol 字段被丢弃，循环引用不无限递归', () => {
  // 构造含函数、Symbol 与循环引用的对象
  const payload = { name: 'ok', onClick: () => 1, [Symbol('s')]: 'x' }
  // 自引用
  payload.self = payload
  // 经过纯化
  const plain = toPlainIpcData(payload)
  // 能正常结构化克隆
  assert.doesNotThrow(() => structuredClone(plain))
  // 函数字段被丢弃
  assert.equal('onClick' in plain, false)
  // 循环引用被保留为同一引用
  assert.equal(plain.self, plain)
})

test('ipc-safe：undefined 与普通原始值原样返回', () => {
  // undefined 原样返回
  assert.equal(toPlainIpcData(undefined), undefined)
  // 字符串原样返回
  assert.equal(toPlainIpcData('abc'), 'abc')
  // 普通对象克隆后值相等
  assert.deepEqual(toPlainIpcData({ a: 1, b: null, c: 'x' }), { a: 1, b: null, c: 'x' })
})