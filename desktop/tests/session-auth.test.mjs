// 阶段 32 修复回归测试：云端鉴权 401 自动续期并重试一次 + 会话失效不无限重试
import test from 'node:test'
import assert from 'node:assert/strict'
import Module, { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 测试编译产物根目录（tsc -p tests/tsconfig.agent-test.json 输出到 node_modules/.cache/agent-test-build）
const buildRoot = join(dirname(fileURLToPath(import.meta.url)), '../node_modules/.cache/agent-test-build')
// tsc 不重写 @shared/* 路径别名，这里在测试进程内把该别名映射到编译产物目录（等价 electron-vite 的别名解析）
const originalResolveFilename = Module._resolveFilename
Module._resolveFilename = function resolveWithSharedAlias(request, parent, isMain, options) {
  // @shared/xxx 映射成 buildRoot/shared/xxx.js
  if (typeof request === 'string' && request.startsWith('@shared/')) {
    return join(buildRoot, 'shared', `${request.slice('@shared/'.length)}.js`)
  }
  // 其余请求保持 Node 原生解析
  return originalResolveFilename.call(this, request, parent, isMain, options)
}

const require = createRequire(import.meta.url)
// 被测模块从编译产物加载
const { CloudClient } = require('../node_modules/.cache/agent-test-build/main/cloud-client/http.js')
const { createAuthorizedFetch } = require('../node_modules/.cache/agent-test-build/main/cloud-client/authorized-fetch.js')

/** 构造 JSON 响应，统一走标准 Response，避免手写假对象字段不全。 */
function jsonResponse(status, body) {
  // 序列化响应体
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

/** 取请求头里的 Authorization 值。 */
function authOf(call) {
  // fetch 第二参数 init.headers 中读取
  return call.init?.headers?.Authorization
}

test('CloudClient 会话型客户端：业务接口 401 时强制续期一次并用新令牌重试成功', async () => {
  // 记录每次 fetch 调用
  const calls = []
  // 替换全局 fetch：第一次返回 401，第二次返回成功数据
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    // 留存调用用于断言
    calls.push({ url, init })
    // 第一次返回令牌无效
    if (calls.length === 1) return jsonResponse(401, { detail: 'Token 无效或过期' })
    // 第二次用新令牌返回用户资料
    return jsonResponse(200, { user_id: 'u1', tenant_id: 't1', tenant_name: '租户', name: '张三', account: 'a', has_email: true })
  }
  try {
    // 记录续期时传入的旧令牌
    const refreshArgs = []
    // 构造会话型客户端
    const client = new CloudClient({
      baseUrl: 'http://example.test/api/v1',
      authProvider: {
        getAccessToken: async () => 'old-token',
        refreshAccessToken: async (stale) => {
          refreshArgs.push(stale)
          return 'new-token'
        }
      }
    })
    // 调业务接口
    const me = await client.getMe()
    // 业务调用最终成功
    assert.equal(me.user_id, 'u1')
    // 一共请求两次（原请求 + 重试一次）
    assert.equal(calls.length, 2)
    // 第一次带旧令牌
    assert.equal(authOf(calls[0]), 'Bearer old-token')
    // 第二次带续期后的新令牌
    assert.equal(authOf(calls[1]), 'Bearer new-token')
    // 续期时把失效令牌传给会话层用于判断是否已被并发刷新
    assert.deepEqual(refreshArgs, ['old-token'])
  } finally {
    // 还原全局 fetch
    globalThis.fetch = originalFetch
  }
})

test('CloudClient 会话型客户端：续期失败（会话失效）时只请求一次并抛出原始 401', async () => {
  // 记录请求次数
  let fetchCount = 0
  // 替换全局 fetch 始终返回 401
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    fetchCount += 1
    return jsonResponse(401, { detail: 'Token 无效或过期' })
  }
  try {
    // 构造会话型客户端，续期返回 null 表示会话已失效
    const client = new CloudClient({
      baseUrl: 'http://example.test/api/v1',
      authProvider: {
        getAccessToken: async () => 'expired-token',
        refreshAccessToken: async () => null
      }
    })
    // 期望抛出 401 可读错误
    await assert.rejects(
      () => client.getMe(),
      (error) => error.status === 401 && error.message === 'Token 无效或过期'
    )
    // 会话失效后不再重试
    assert.equal(fetchCount, 1)
  } finally {
    // 还原全局 fetch
    globalThis.fetch = originalFetch
  }
})

test('CloudClient 会话型客户端：重试后仍 401 直接抛出，不会无限重试', async () => {
  // 记录每次请求带的令牌
  const auths = []
  // 续期次数
  let refreshCount = 0
  // 替换全局 fetch 两次都返回 401
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    auths.push(init?.headers?.Authorization)
    // 第二次错误文案不同，确认抛的是重试后的错误
    return auths.length === 1
      ? jsonResponse(401, { detail: 'Token 无效或过期' })
      : jsonResponse(401, { detail: '重试后仍无效' })
  }
  try {
    // 构造会话型客户端
    const client = new CloudClient({
      baseUrl: 'http://example.test/api/v1',
      authProvider: {
        getAccessToken: async () => 'old-token',
        refreshAccessToken: async () => {
          refreshCount += 1
          return 'new-token'
        }
      }
    })
    // 期望抛出重试后的 401
    await assert.rejects(
      () => client.getMe(),
      (error) => error.status === 401 && error.message === '重试后仍无效'
    )
    // 只刷新一次
    assert.equal(refreshCount, 1)
    // 共请求两次：原请求 + 重试一次
    assert.equal(auths.length, 2)
  } finally {
    // 还原全局 fetch
    globalThis.fetch = originalFetch
  }
})

test('CloudClient 匿名客户端（登录/刷新等）：401 不触发续期，保持原有行为', async () => {
  // 记录请求次数
  let fetchCount = 0
  // 替换全局 fetch 返回 401
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    fetchCount += 1
    return jsonResponse(401, { detail: '邮箱或密码错误' })
  }
  try {
    // 匿名客户端不传 authProvider
    const client = new CloudClient({ baseUrl: 'http://example.test/api/v1' })
    // 期望直接抛出 401
    await assert.rejects(
      () => client.login('a@b.com', 'bad-password'),
      (error) => error.status === 401
    )
    // 只请求一次
    assert.equal(fetchCount, 1)
  } finally {
    // 还原全局 fetch
    globalThis.fetch = originalFetch
  }
})

test('createAuthorizedFetch：长任务模型请求遇到 401 时续期重放，POST 请求体保持完整', async () => {
  // 记录每次请求的令牌与请求体
  const seen = []
  // 底层假 fetch：第一次 401，第二次 200
  const baseFetch = async (request) => {
    // 读取请求体用于验证重放完整
    const bodyText = await request.clone().text()
    // 记录令牌与请求体
    seen.push({ auth: request.headers.get('Authorization'), body: bodyText })
    // 第一次模拟令牌过期
    if (seen.length === 1) return new Response('unauthorized', { status: 401 })
    // 第二次成功
    return new Response('ok', { status: 200 })
  }
  // 构造带鉴权 fetch
  const wrapped = createAuthorizedFetch(
    {
      getAccessToken: async () => 'token-1',
      refreshAccessToken: async (stale) => (stale === 'token-1' ? 'token-2' : null)
    },
    baseFetch
  )
  // 发起一次带 JSON 请求体的模型调用
  const res = await wrapped('http://example.test/llm/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'demo', messages: [{ role: 'user', content: '你好' }] })
  })
  // 最终成功
  assert.equal(res.status, 200)
  // 两次请求令牌分别是旧令牌与新令牌
  assert.deepEqual(seen.map((item) => item.auth), ['Bearer token-1', 'Bearer token-2'])
  // 两次请求体完全一致，证明重放没有丢 body
  assert.equal(seen[0].body, seen[1].body)
})

test('createAuthorizedFetch：非 401 响应原样返回，不触发续期；无令牌时报可读错误', async () => {
  // 续期次数
  let refreshCount = 0
  // 底层假 fetch 返回 429
  const baseFetch = async () => new Response('too many requests', { status: 429 })
  // 构造带鉴权 fetch
  const wrapped = createAuthorizedFetch(
    {
      getAccessToken: async () => 'token-1',
      refreshAccessToken: async () => {
        refreshCount += 1
        return 'token-2'
      }
    },
    baseFetch
  )
  // 429 原样返回
  const res = await wrapped('http://example.test/llm/v1/models')
  assert.equal(res.status, 429)
  // 非 401 不续期
  assert.equal(refreshCount, 0)
  // 未登录场景：取不到令牌直接抛可读错误，不调用底层 fetch
  const noTokenFetch = createAuthorizedFetch(
    {
      getAccessToken: async () => null,
      refreshAccessToken: async () => null
    },
    async () => {
      throw new Error('不应发起请求')
    },
    '登录状态已失效，请重新登录后再使用云栖云端网关模型'
  )
  await assert.rejects(() => noTokenFetch('http://example.test/llm/v1/models'), /登录状态已失效/)
})

test('CloudClient 超时：云端接受连接但不回数据时按超时抛中文错误，不再永久挂起', async () => {
  // 保存原始 fetch 以便测试结束还原
  const originalFetch = globalThis.fetch
  // 替换全局 fetch：模拟云端卡死，只有收到中止信号才拒绝，否则永远不返回
  globalThis.fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      // 保活兜底定时器：AbortSignal.timeout 的内部计时器是 unref 的，需要自己撑住事件循环；同时防止信号未生效时测试挂死
      const keepAlive = setTimeout(() => reject(new Error('测试兜底超时：中止信号未生效')), 2000)
      // 监听中止信号（AbortSignal.timeout 到期或调用方取消都会触发）
      init?.signal?.addEventListener('abort', () => {
        // 清掉兜底定时器
        clearTimeout(keepAlive)
        // 模拟真实 fetch 中止：以中止原因拒绝
        reject(init.signal.reason ?? new Error('aborted'))
      })
    })
  try {
    // 构造极短超时的客户端，避免测试等待真实 30 秒
    const client = new CloudClient({ baseUrl: 'http://example.test/api/v1', requestTimeoutMs: 30 })
    // 记录开始时间用于确认确实按超时快速返回
    const started = Date.now()
    // 捕获请求抛出的错误
    let caught = null
    try {
      // 调任意业务接口（云端永远不回）
      await client.getMe()
    } catch (err) {
      // 留存错误用于断言
      caught = err
    }
    // 必须抛出错误而不是一直挂起
    assert.ok(caught, '云端不回数据时应当抛出超时错误')
    // 状态码固定 408
    assert.equal(caught.status, 408)
    // 业务码固定 REQUEST_TIMEOUT，会话层按网络错误处理并保留本地会话
    assert.equal(caught.code, 'REQUEST_TIMEOUT')
    // 提示文案为统一中文文案
    assert.match(caught.message, /云端服务响应超时/)
    // 实际耗时远小于默认 30 秒，证明按注入的超时值生效
    assert.ok(Date.now() - started < 2000, '应当按超时配置快速结束')
  } finally {
    // 还原全局 fetch
    globalThis.fetch = originalFetch
  }
})