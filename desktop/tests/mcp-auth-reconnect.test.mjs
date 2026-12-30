/**
 * 阶段 74 离线回归测试：MCP 连接鉴权快照、401 识别与 OAuth 强制刷新。
 * 覆盖：云端令牌占位符识别、鉴权类型判断、连接快照指纹随令牌变化、
 * MCP SDK / 云端中文 401 错误识别、非鉴权错误不误判、OAuth 未到过期时间也能强制刷新回写。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 从编译产物加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { hasCloudTokenPlaceholder, detectAuthKind, buildAuthFingerprint, isMcpAuthError } = require(
  `${buildRoot}/main/mcp/auth-recovery.js`
)
const { CLOUD_ACCESS_TOKEN_PLACEHOLDER, buildCloudGatewayAuthHeaders } = require(`${buildRoot}/main/mcp/cloud-token.js`)
const { SCHEMA_SQL, COLUMN_PATCHES } = require(`${buildRoot}/main/local-db/schema.js`)
const oauth = require(`${buildRoot}/main/mcp/oauth.js`)

// 测试用可逆加密（生产是 Electron safeStorage）
oauth.setOAuthCrypto({
  encrypt: (plain) => Buffer.from(plain, 'utf8').toString('base64'),
  decrypt: (cipher) => (cipher ? Buffer.from(cipher, 'base64').toString('utf8') : '')
})

/** 建一个临时租户库，应用 schema 与补列。 */
function makeDb() {
  // 临时目录
  const dir = mkdtempSync(join(tmpdir(), 'mcp-auth-reconnect-'))
  // 打开测试库
  const db = new DatabaseSync(join(dir, 'app.db'))
  // 建表
  db.exec(SCHEMA_SQL)
  // 补齐增量列
  for (const [table, patches] of Object.entries(COLUMN_PATCHES)) {
    // 读现有列
    const columns = db.prepare(`PRAGMA table_info(${table})`).all()
    // 现有列名集合
    const names = new Set(columns.map((c) => c.name))
    // 逐条补列
    for (const patch of patches) {
      if (!names.has(patch.column)) db.exec(patch.ddl)
    }
  }
  // 返回测试库
  return db
}

/** 标准 OAuth 测试设置。 */
function makeSettings() {
  // 端点全部指向测试域名
  return {
    enabled: true,
    authorizeUrl: 'https://idp.test/authorize',
    tokenUrl: 'https://idp.test/token',
    clientId: 'client-1',
    clientSecret: 'secret-1',
    scopes: 'openid profile',
    callbackPort: 0
  }
}

test('鉴权类型识别：云端占位符 / OAuth / 静态配置', () => {
  // 市场安装的云端网关配置带 Authorization 占位符
  const cloudConfig = {
    id: 'srv-cloud',
    name: '云端服务',
    transport: 'streamable-http',
    url: 'http://example.test/mcp',
    headers: buildCloudGatewayAuthHeaders()
  }
  // 识别为云端占位符模式
  assert.equal(detectAuthKind(cloudConfig), 'cloud')
  // 请求头含占位符判定为 true
  assert.equal(hasCloudTokenPlaceholder(cloudConfig.headers), true)
  // 启用 OAuth 时优先归为 OAuth 模式
  assert.equal(detectAuthKind({ ...cloudConfig, oauth: makeSettings() }), 'oauth')
  // 静态 API Key 配置没有自动续期来源
  assert.equal(
    detectAuthKind({ id: 'srv-static', name: '静态', transport: 'streamable-http', headers: { 'X-Api-Key': 'abc' } }),
    'none'
  )
  // 无请求头配置归为静态
  assert.equal(hasCloudTokenPlaceholder(undefined), false)
})

test('鉴权快照指纹：令牌变化即变化，字段顺序无关，不暴露明文令牌', () => {
  // 旧令牌请求头
  const first = buildAuthFingerprint({ headers: { Authorization: `Bearer ${CLOUD_ACCESS_TOKEN_PLACEHOLDER}`, 'X-A': '1' } })
  // 同内容不同属性顺序
  const reordered = buildAuthFingerprint({ headers: { 'X-A': '1', Authorization: `Bearer ${CLOUD_ACCESS_TOKEN_PLACEHOLDER}` } })
  // 顺序不影响指纹
  assert.equal(first, reordered)
  // 真实令牌变化后指纹变化
  const tokenA = buildAuthFingerprint({ headers: { Authorization: 'Bearer token-a', 'X-A': '1' } })
  // 新令牌
  const tokenB = buildAuthFingerprint({ headers: { Authorization: 'Bearer token-b', 'X-A': '1' } })
  // 不同令牌指纹不同
  assert.notEqual(tokenA, tokenB)
  // 指纹是 64 位十六进制哈希，不含明文令牌
  assert.match(tokenA, /^[0-9a-f]{64}$/)
  assert.equal(tokenA.includes('token-a'), false)
  // stdio 环境变量令牌变化同样影响指纹
  assert.notEqual(buildAuthFingerprint({ env: { MCP_ACCESS_TOKEN: 'a' } }), buildAuthFingerprint({ env: { MCP_ACCESS_TOKEN: 'b' } }))
})

test('401 错误识别：SDK 状态码、云端中文提示、嵌套 cause 命中，非鉴权错误不误判', () => {
  // MCP SDK StreamableHTTPError 带 code=401
  assert.equal(isMcpAuthError(Object.assign(new Error('Error POSTing to endpoint'), { code: 401 })), true)
  // 实际线上错误文案（无 code 时按中文提示兜底）
  assert.equal(isMcpAuthError(new Error('Streamable HTTP error: Error POSTing to endpoint: {"detail":"Token 无效或过期"}')), true)
  // OAuth invalid_token 文案
  assert.equal(isMcpAuthError(new Error('invalid_token: access token expired')), true)
  // SSE 非 200 状态码文案
  assert.equal(isMcpAuthError(new Error('SSE error: Non-200 status code (401)')), true)
  // 被包装的 cause 递归命中
  assert.equal(isMcpAuthError(new Error('连接失败', { cause: Object.assign(new Error('unauthorized'), { status: 401 }) })), true)
  // 超时错误不误判
  assert.equal(isMcpAuthError(new Error('连接 MCP 服务超时（10000ms）')), false)
  // 普通 403 权限不足不触发令牌续期
  assert.equal(isMcpAuthError(Object.assign(new Error('Forbidden'), { code: 403 })), false)
  // 非对象错误安全返回 false
  assert.equal(isMcpAuthError(null), false)
  assert.equal(isMcpAuthError('401'), false)
})

test('OAuth 强制刷新：本地时间未过期但服务端返回 401 时也能换新令牌并回写', async () => {
  // 建测试库
  const db = makeDb()
  // 测试作用域
  const scope = { tenantId: 't1', userId: 'u1' }
  // 测试配置
  const settings = makeSettings()
  // 保存一个本地看起来仍有效（10 分钟后过期）的令牌
  oauth.saveOAuthTokens(db, scope, 'conn-1', {
    accessToken: 'at-local-valid',
    refreshToken: 'rt-old',
    expiresAt: Date.now() + 600_000,
    scope: ''
  })
  // 普通取令牌直接返回本地令牌，不调用刷新
  let fetchCount = 0
  // 构造刷新用假 fetch
  const fetchImpl = async (_url, init) => {
    // 记录刷新次数
    fetchCount += 1
    // 解析请求体
    const body = new URLSearchParams(init.body)
    // 断言走 refresh_token 流程
    assert.equal(body.get('grant_type'), 'refresh_token')
    assert.equal(body.get('refresh_token'), 'rt-old')
    // 返回新令牌并轮换 refresh token
    return { ok: true, json: async () => ({ access_token: 'at-forced-new', refresh_token: 'rt-new', expires_in: 600 }) }
  }
  // 非强制：直接返回旧令牌
  const normal = await oauth.getOAuthToken(db, scope, 'conn-1', settings, fetchImpl, false)
  assert.equal(normal.status, 'valid')
  assert.equal(normal.accessToken, 'at-local-valid')
  assert.equal(fetchCount, 0)
  // 强制刷新（服务端 401 场景）：即使本地未过期也换新令牌
  const forced = await oauth.getOAuthToken(db, scope, 'conn-1', settings, fetchImpl, true)
  assert.equal(forced.status, 'valid')
  assert.equal(forced.accessToken, 'at-forced-new')
  assert.equal(fetchCount, 1)
  // 新令牌与轮换后的刷新令牌已落库
  const stored = oauth.loadOAuthTokens(db, scope, 'conn-1')
  assert.equal(stored.accessToken, 'at-forced-new')
  assert.equal(stored.refreshToken, 'rt-new')
  db.close()
})

test('OAuth 强制刷新失败：无 refresh token 时返回 expired，不无限重试', async () => {
  // 建测试库
  const db = makeDb()
  // 测试作用域
  const scope = { tenantId: 't1', userId: 'u1' }
  // 保存无 refresh token 且本地未过期的凭证
  oauth.saveOAuthTokens(db, scope, 'conn-2', {
    accessToken: 'at-no-refresh',
    refreshToken: '',
    expiresAt: Date.now() + 600_000,
    scope: ''
  })
  // 强制刷新应返回 expired，提示用户重新授权
  const forced = await oauth.getOAuthToken(db, scope, 'conn-2', makeSettings(), async () => {
    throw new Error('不应发起刷新请求')
  }, true)
  assert.equal(forced.status, 'expired')
  db.close()
})