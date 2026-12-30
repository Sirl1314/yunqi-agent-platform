/**
 * 阶段 20F MCP OAuth 连接器离线测试（node:test + node:sqlite，无 electron、无真实 IdP）。
 * 覆盖：PKCE 密钥对；授权 URL 参数；设置校验；code 换令牌与 refresh（mock fetch）；
 * 凭证加密落库与读取；过期自动刷新回写；无凭证/过期状态；令牌注入（header 与 stdio env）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { SCHEMA_SQL, COLUMN_PATCHES } = require(`${buildRoot}/main/local-db/schema.js`)
const oauth = require(`${buildRoot}/main/mcp/oauth.js`)

const {
  generatePkcePair,
  buildAuthorizeUrl,
  validateOAuthSettings,
  exchangeCodeForTokens,
  refreshAccessToken,
  saveOAuthTokens,
  loadOAuthTokens,
  deleteOAuthTokens,
  getOAuthToken,
  injectOAuthIntoConfig,
  setOAuthCrypto
} = oauth

// 测试用可逆加密（生产是 Electron safeStorage）
setOAuthCrypto({
  encrypt: (plain) => Buffer.from(plain, 'utf8').toString('base64'),
  decrypt: (cipher) => (cipher ? Buffer.from(cipher, 'base64').toString('utf8') : '')
})

/** 建一个临时租户库，应用 schema 与补列。 */
function makeDb() {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-oauth-'))
  const db = new DatabaseSync(join(dir, 'app.db'))
  db.exec(SCHEMA_SQL)
  for (const [table, patches] of Object.entries(COLUMN_PATCHES)) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all()
    const names = new Set(columns.map((c) => c.name))
    for (const patch of patches) {
      if (!names.has(patch.column)) db.exec(patch.ddl)
    }
  }
  return db
}

/** 标准测试设置。 */
function makeSettings() {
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

/** 构造 mock fetch：按请求 body 返回 token JSON。 */
function makeFetch(handler) {
  return async (_url, init) => {
    const body = new URLSearchParams(init.body)
    return {
      ok: true,
      json: async () => handler(Object.fromEntries(body.entries()))
    }
  }
}

test('PKCE：verifier 合法且 challenge 为 S256 摘要', () => {
  const pair = generatePkcePair()
  // verifier 43~128 字符（RFC 7636）
  assert.ok(pair.verifier.length >= 43 && pair.verifier.length <= 128)
  // challenge 是 base64url，不含 +/= 等字符
  assert.ok(/^[A-Za-z0-9_-]+$/.test(pair.challenge))
  // challenge 长度 43（32 字节 SHA256）
  assert.equal(pair.challenge.length, 43)
  // 两次生成不相同
  assert.notEqual(generatePkcePair().verifier, pair.verifier)
})

test('授权 URL：包含 code/PKCE/state/scope 参数', () => {
  const settings = makeSettings()
  const url = buildAuthorizeUrl(settings, 'http://127.0.0.1:34567/callback', 'challenge-abc', 'state-123')
  const parsed = new URL(url)
  assert.equal(parsed.searchParams.get('response_type'), 'code')
  assert.equal(parsed.searchParams.get('client_id'), 'client-1')
  assert.equal(parsed.searchParams.get('redirect_uri'), 'http://127.0.0.1:34567/callback')
  assert.equal(parsed.searchParams.get('code_challenge'), 'challenge-abc')
  assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(parsed.searchParams.get('state'), 'state-123')
  assert.equal(parsed.searchParams.get('scope'), 'openid profile')
})

test('设置校验：缺端点/客户端/非 https 被拒绝', () => {
  // 未启用不校验
  assert.equal(validateOAuthSettings({ ...makeSettings(), enabled: false }), null)
  // 缺客户端 ID
  assert.ok(validateOAuthSettings({ ...makeSettings(), clientId: '' }))
  // 缺授权端点
  assert.ok(validateOAuthSettings({ ...makeSettings(), authorizeUrl: '' }))
  // 非 https 端点
  assert.ok(validateOAuthSettings({ ...makeSettings(), tokenUrl: 'http://evil.test/token' }))
  // 完整配置通过
  assert.equal(validateOAuthSettings(makeSettings()), null)
})

test('code 换令牌：带 verifier 与 secret，解析有效期', async () => {
  const fetchImpl = makeFetch((body) => {
    // 断言关键参数
    assert.equal(body.grant_type, 'authorization_code')
    assert.equal(body.code, 'auth-code-1')
    assert.equal(body.code_verifier, 'verifier-1')
    assert.equal(body.client_id, 'client-1')
    assert.equal(body.client_secret, 'secret-1')
    return { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 120, scope: 'openid' }
  })
  const tokens = await exchangeCodeForTokens(
    makeSettings(),
    'http://127.0.0.1:8080/callback',
    'auth-code-1',
    'verifier-1',
    fetchImpl
  )
  assert.equal(tokens.accessToken, 'at-1')
  assert.equal(tokens.refreshToken, 'rt-1')
  // 有效期约 120 秒后的时间戳
  assert.ok(tokens.expiresAt > Date.now() + 115_000)
  assert.equal(tokens.scope, 'openid')
})

test('refresh：用 refresh_token 换新令牌并保留轮换逻辑', async () => {
  const fetchImpl = makeFetch((body) => {
    assert.equal(body.grant_type, 'refresh_token')
    assert.equal(body.refresh_token, 'rt-old')
    return { access_token: 'at-new', expires_in: 300 }
  })
  const refreshed = await refreshAccessToken(makeSettings(), 'rt-old', fetchImpl)
  assert.equal(refreshed.accessToken, 'at-new')
  // 服务端未轮换时保留旧 refresh
  assert.equal(refreshed.refreshToken, 'rt-old')
})

test('凭证落库：加密存储、按连接+租户+用户隔离、可撤销', () => {
  const db = makeDb()
  const scope = { tenantId: 't1', userId: 'u1' }
  saveOAuthTokens(db, scope, 'conn-1', { accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: Date.now() + 1000, scope: 's' })
  // 读回一致
  const loaded = loadOAuthTokens(db, scope, 'conn-1')
  assert.equal(loaded.accessToken, 'at-1')
  assert.equal(loaded.refreshToken, 'rt-1')
  // 其他用户读不到
  assert.equal(loadOAuthTokens(db, { tenantId: 't1', userId: 'u2' }, 'conn-1'), null)
  // 其他租户读不到
  assert.equal(loadOAuthTokens(db, { tenantId: 't2', userId: 'u1' }, 'conn-1'), null)
  // 撤销后读不到
  deleteOAuthTokens(db, scope, 'conn-1')
  assert.equal(loadOAuthTokens(db, scope, 'conn-1'), null)
  db.close()
})

test('取令牌：有效直接返回，过期自动刷新回写，无凭证/不可刷新正确降级', async () => {
  const db = makeDb()
  const scope = { tenantId: 't1', userId: 'u1' }
  const settings = makeSettings()
  // 无凭证
  const missing = await getOAuthToken(db, scope, 'conn-9', settings, makeFetch(() => ({})))
  assert.equal(missing.status, 'missing')
  // 未启用 OAuth 也视为无凭证
  const disabled = await getOAuthToken(db, scope, 'conn-9', { ...settings, enabled: false }, makeFetch(() => ({})))
  assert.equal(disabled.status, 'missing')
  // 有效凭证直接返回
  saveOAuthTokens(db, scope, 'conn-1', { accessToken: 'at-1', refreshToken: '', expiresAt: Date.now() + 600_000, scope: '' })
  const valid = await getOAuthToken(db, scope, 'conn-1', settings, makeFetch(() => ({})))
  assert.equal(valid.status, 'valid')
  assert.equal(valid.accessToken, 'at-1')
  // 过期且无 refresh：expired
  saveOAuthTokens(db, scope, 'conn-2', { accessToken: 'at-old', refreshToken: '', expiresAt: Date.now() - 1000, scope: '' })
  const expired = await getOAuthToken(db, scope, 'conn-2', settings, makeFetch(() => ({})))
  assert.equal(expired.status, 'expired')
  // 过期但有 refresh：自动刷新并回写
  saveOAuthTokens(db, scope, 'conn-3', { accessToken: 'at-old', refreshToken: 'rt-1', expiresAt: Date.now() - 1000, scope: '' })
  const fetchImpl = makeFetch(() => ({ access_token: 'at-fresh', expires_in: 600 }))
  const refreshed = await getOAuthToken(db, scope, 'conn-3', settings, fetchImpl)
  assert.equal(refreshed.status, 'valid')
  assert.equal(refreshed.accessToken, 'at-fresh')
  // 回写后库里是新令牌
  assert.equal(loadOAuthTokens(db, scope, 'conn-3').accessToken, 'at-fresh')
  db.close()
})

test('注入：远程走 Authorization 头，stdio 走 MCP_ACCESS_TOKEN 环境变量', () => {
  // 远程
  const remote = injectOAuthIntoConfig({ headers: { 'X-Custom': '1' } }, 'at-1', 'rt-1', false)
  assert.equal(remote.headers['Authorization'], 'Bearer at-1')
  assert.equal(remote.headers['X-Custom'], '1')
  assert.equal(remote.env, undefined)
  // stdio
  const stdio = injectOAuthIntoConfig({ env: { 'PATH': '/usr/bin' } }, 'at-2', 'rt-2', true)
  assert.equal(stdio.env['MCP_ACCESS_TOKEN'], 'at-2')
  assert.equal(stdio.env['MCP_REFRESH_TOKEN'], 'rt-2')
  assert.equal(stdio.env['PATH'], '/usr/bin')
})
