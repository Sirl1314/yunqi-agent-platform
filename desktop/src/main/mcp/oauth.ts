/**
 * 阶段 20F：MCP OAuth 2.1 授权码 + PKCE 连接器（对齐 Claude Code 插件 OAuth 的能力方向）。
 *
 * 流程（参考 MCP Authorization 规范 / RFC 7636 PKCE / RFC 8252 原生应用回环回调）：
 *   1. 生成 PKCE verifier/challenge 与一次性 state；
 *   2. 在本机起临时回环 HTTP 服务器（127.0.0.1 随机端口）接收 /callback；
 *   3. 用系统浏览器打开授权端点，用户完成登录授权；
 *   4. 校验回调 state 后，用 code + verifier 向令牌端点换 access/refresh token；
 *   5. 凭证加密后按（连接 ID + 租户 + 用户）落库，注入时自动刷新。
 *
 * 与 Claude Code 的差距（记录在 docs/10 第 28 节）：不做 RFC 9728/8414 动态 discovery、
 * 不做 DCR/CIMD 动态客户端注册，端点三件套由用户直配（可离线测试、内网可用）。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { URL } from 'node:url'
import type { DatabaseSync } from 'node:sqlite'
import type { McpOAuthSettings } from './transports'
import { decryptSecret, encryptSecret } from '../security/key-store'

/** 凭证加密实现（生产走 Electron safeStorage，测试注入可逆实现）。 */
let cryptoImpl: { encrypt: (plain: string) => string; decrypt: (cipher: string) => string } = {
  encrypt: encryptSecret,
  decrypt: decryptSecret
}

/** 替换加密实现（仅测试使用；返回空串表示加密不可用）。 */
export function setOAuthCrypto(impl: { encrypt: (plain: string) => string; decrypt: (cipher: string) => string }): void {
  cryptoImpl = impl
}

/** 凭证落库行结构（access/refresh 均为 safeStorage 密文）。 */
export interface McpOAuthTokenRow {
  // 连接配置 ID（复合主键之一）
  conn_id: string
  // 租户 ID（复合主键之一）
  tenant_id: string
  // 用户 ID（复合主键之一）
  user_id: string
  // 访问令牌密文
  access_token: string
  // 刷新令牌密文（无刷新令牌为空串）
  refresh_token: string
  // 到期时间戳（毫秒）
  expires_at: number
  // 授权 scope
  scope: string
  // 更新时间戳（毫秒）
  updated_at: number
}

/** 一次授权流程的运行时状态（state 防 CSRF，verifier 换 code）。 */
interface PendingFlow {
  // 关联的连接 ID
  connId: string
  // 一次性 state
  state: string
  // PKCE verifier
  verifier: string
  // 设置的客户端信息
  settings: McpOAuthSettings
  // 创建时间戳，用于超时清理
  startedAt: number
}

/** 内存中的进行中授权流程表（本机单实例；重启后作废，凭证已换到手则落库）。 */
const pendingFlows = new Map<string, PendingFlow>()

/** 单次授权流程最长等待毫秒数（超时自动清理，防止僵尸流程）。 */
const FLOW_TTL_MS = 10 * 60 * 1000

/** PKCE verifier 随机字节数（Base64URL 后 43 字符，符合 RFC 7636 下限）。 */
const VERIFIER_BYTES = 32

/** token 请求超时毫秒数。 */
const TOKEN_TIMEOUT_MS = 15_000

/** 生成 base64url 字符串（去掉 = + / 转义）。 */
function base64Url(input: Buffer): string {
  // 转 base64 后替换非 URL 安全字符
  return input.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

/** 生成 PKCE 密钥对：verifier 与 S256 challenge（RFC 7636）。 */
export function generatePkcePair(): { verifier: string; challenge: string } {
  // 随机 verifier
  const verifier = base64Url(randomBytes(VERIFIER_BYTES))
  // challenge = base64url(sha256(verifier))
  const challenge = base64Url(createHash('sha256').update(verifier).digest())
  // 返回密钥对
  return { verifier, challenge }
}

/** 校验 OAuth 设置是否可用：启用必须同时有客户端 ID 和两端点。 */
export function validateOAuthSettings(settings: McpOAuthSettings | undefined): string | null {
  // 未启用不校验
  if (!settings?.enabled) return null
  // 客户端 ID 必填
  if (!settings.clientId.trim()) return 'OAuth 需要填写客户端 ID'
  // 授权端点必填
  if (!settings.authorizeUrl.trim()) return 'OAuth 需要填写授权端点'
  // 令牌端点必填
  if (!settings.tokenUrl.trim()) return 'OAuth 需要填写令牌端点'
  // 两端点必须 https（本机回环测试除外）
  const authorizeOk = /^https:\/\//i.test(settings.authorizeUrl.trim()) || settings.authorizeUrl.trim().startsWith('http://127.0.0.1')
  const tokenOk = /^https:\/\//i.test(settings.tokenUrl.trim()) || settings.tokenUrl.trim().startsWith('http://127.0.0.1')
  if (!authorizeOk || !tokenOk) return 'OAuth 端点必须以 https:// 开头'
  // 校验通过
  return null
}

/** 构造授权跳转 URL：授权码 + PKCE S256 + 一次性 state。 */
export function buildAuthorizeUrl(
  settings: McpOAuthSettings,
  redirectUri: string,
  challenge: string,
  state: string
): string {
  // 解析基础端点
  const url = new URL(settings.authorizeUrl.trim())
  // 固定响应类型
  url.searchParams.set('response_type', 'code')
  // 客户端 ID
  url.searchParams.set('client_id', settings.clientId.trim())
  // 回环回调地址
  url.searchParams.set('redirect_uri', redirectUri)
  // PKCE challenge
  url.searchParams.set('code_challenge', challenge)
  // 只用 S256
  url.searchParams.set('code_challenge_method', 'S256')
  // 一次性 state 防 CSRF
  url.searchParams.set('state', state)
  // 有 scope 才带
  const scopes = (settings.scopes ?? '').trim()
  if (scopes) url.searchParams.set('scope', scopes)
  // 返回完整 URL
  return url.toString()
}

/** 令牌端点请求体（code 交换与 refresh 共用构建）。 */
function buildTokenParams(
  settings: McpOAuthSettings,
  redirectUri: string,
  fields: Record<string, string>
): URLSearchParams {
  // 基础参数
  const params = new URLSearchParams()
  // 客户端 ID
  params.set('client_id', settings.clientId.trim())
  // 有 clientSecret 才带（公共客户端省略）
  const secret = (settings.clientSecret ?? '').trim()
  if (secret) params.set('client_secret', secret)
  // 逐项填充 grant 相关字段
  for (const [key, value] of Object.entries(fields)) {
    params.set(key, value)
  }
  // 保证 redirect_uri 始终带上（refresh 可省略，但多数服务器容忍重复）
  if (!fields.redirect_uri) params.set('redirect_uri', redirectUri)
  return params
}

/** 向令牌端点发请求并解析 JSON，非 2xx 抛可读错误。 */
async function requestToken(
  settings: McpOAuthSettings,
  params: URLSearchParams,
  fetchImpl: typeof fetch
): Promise<Record<string, unknown>> {
  // 构造请求
  const response = await fetchImpl(settings.tokenUrl.trim(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString()
  })
  // 非 2xx
  if (!response.ok) {
    throw new Error(`令牌端点返回 ${response.status}，授权失败`)
  }
  // 解析 JSON
  const json = (await response.json()) as Record<string, unknown>
  // 无访问令牌视为失败
  if (!json.access_token) throw new Error('令牌端点未返回 access_token')
  // 返回响应
  return json
}

/**
 * 授权完成回调处理：校验 state 后交换令牌并写库。
 * 拆成独立函数方便单测注入 fetchImpl 与存储回调。
 */
export async function exchangeCodeForTokens(
  settings: McpOAuthSettings,
  redirectUri: string,
  code: string,
  verifier: string,
  fetchImpl: typeof fetch
): Promise<{ accessToken: string; refreshToken: string; expiresAt: number; scope: string }> {
  // code 交换令牌
  const json = await requestToken(
    settings,
    buildTokenParams(settings, redirectUri, {
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier
    }),
    fetchImpl
  )
  // 有效期（秒转毫秒，缺省 3600）
  const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : 3600
  // 返回标准化凭证
  return {
    accessToken: String(json.access_token),
    refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : '',
    expiresAt: Date.now() + expiresIn * 1000,
    scope: typeof json.scope === 'string' ? json.scope : ''
  }
}

/** 用 refresh token 换新访问令牌，返回 null 表示不可刷新。 */
export async function refreshAccessToken(
  settings: McpOAuthSettings,
  refreshToken: string,
  fetchImpl: typeof fetch
): Promise<{ accessToken: string; refreshToken: string; expiresAt: number; scope: string } | null> {
  // 无刷新令牌无法刷新
  if (!refreshToken) return null
  // 发起刷新请求
  const json = await requestToken(
    settings,
    buildTokenParams(settings, '', { grant_type: 'refresh_token', refresh_token: refreshToken }),
    fetchImpl
  )
  // 有效期
  const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : 3600
  // 返回新凭证（服务端可能轮换 refresh token）
  return {
    accessToken: String(json.access_token),
    refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
    scope: typeof json.scope === 'string' ? json.scope : ''
  }
}

/** 凭证入库：令牌字段用 safeStorage 加密，只落密文。 */
export function saveOAuthTokens(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  connId: string,
  tokens: { accessToken: string; refreshToken: string; expiresAt: number; scope: string }
): void {
  // 加密访问令牌
  const accessCipher = cryptoImpl.encrypt(tokens.accessToken)
  // 加密刷新令牌（没有则为空串）
  const refreshCipher = tokens.refreshToken ? cryptoImpl.encrypt(tokens.refreshToken) : ''
  // 加密不可用直接报错，绝不落明文
  if (!accessCipher) throw new Error('系统安全存储不可用，无法保存 OAuth 令牌')
  // upsert：同连接同账号重复授权覆盖旧凭证
  db.prepare(
    `INSERT INTO mcp_oauth_tokens (conn_id, tenant_id, user_id, access_token, refresh_token, expires_at, scope, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(conn_id, tenant_id, user_id) DO UPDATE SET
       access_token = excluded.access_token,
       refresh_token = excluded.refresh_token,
       expires_at = excluded.expires_at,
       scope = excluded.scope,
       updated_at = excluded.updated_at`
  ).run(
    connId,
    scope.tenantId,
    scope.userId,
    accessCipher,
    refreshCipher,
    tokens.expiresAt,
    tokens.scope,
    Date.now()
  )
}

/** 读取并解密凭证；无记录或解密失败返回 null。 */
export function loadOAuthTokens(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  connId: string
): { accessToken: string; refreshToken: string; expiresAt: number; scope: string } | null {
  // 按连接 + 租户 + 用户查
  const row = db
    .prepare(
      `SELECT access_token, refresh_token, expires_at, scope
       FROM mcp_oauth_tokens
       WHERE conn_id = ? AND tenant_id = ? AND user_id = ?`
    )
    .get(connId, scope.tenantId, scope.userId) as
    | { access_token: string; refresh_token: string; expires_at: number; scope: string }
    | undefined
  // 无记录
  if (!row) return null
  // 解密访问令牌
  const accessToken = cryptoImpl.decrypt(row.access_token)
  // 解密失败（例如系统密钥变化）按无凭证处理
  if (!accessToken) return null
  // 解密刷新令牌
  const refreshToken = row.refresh_token ? cryptoImpl.decrypt(row.refresh_token) : ''
  // 返回明文凭证
  return {
    accessToken,
    refreshToken,
    expiresAt: Number(row.expires_at) || 0,
    scope: row.scope || ''
  }
}

/** 删除某连接的凭证（撤销授权/删除配置时调用）。 */
export function deleteOAuthTokens(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  connId: string
): void {
  // 按连接 + 租户 + 用户删除
  db.prepare('DELETE FROM mcp_oauth_tokens WHERE conn_id = ? AND tenant_id = ? AND user_id = ?').run(
    connId,
    scope.tenantId,
    scope.userId
  )
}

/**
 * 启动浏览器授权流程：起回环服务器 → 开浏览器 → 等回调 → 交换令牌 → 入库。
 * deps 注入便于单测；返回 null 表示用户未完成（关闭/超时/取消）。
 */
export async function startOAuthFlow(
  settings: McpOAuthSettings,
  connId: string,
  deps: {
    // 打开系统浏览器
    openExternal: (url: string) => Promise<void>
    // 令牌落库
    save: (
      tokens: { accessToken: string; refreshToken: string; expiresAt: number; scope: string }
    ) => void
    // HTTP 请求实现（默认全局 fetch）
    fetchImpl?: typeof fetch
    // 固定回调端口（0 表示随机）
    callbackPort?: number
    // 流程等待超时（毫秒）
    timeoutMs?: number
  }
): Promise<{ ok: boolean; message: string }> {
  // 校验设置
  const invalid = validateOAuthSettings(settings)
  if (invalid) return { ok: false, message: invalid }
  // 生成 PKCE 与 state
  const pkce = generatePkcePair()
  const state = randomUUID()
  // 流程超时
  const timeoutMs = deps.timeoutMs ?? FLOW_TTL_MS
  // 等待回调和超时的 Promise 外部 resolve 钩子
  let settle: (result: { ok: boolean; message: string }) => void
  const done = new Promise<{ ok: boolean; message: string }>((resolve) => {
    settle = resolve
  })
  // 记录进行中流程
  const flow: PendingFlow = { connId, state, verifier: pkce.verifier, settings, startedAt: Date.now() }
  pendingFlows.set(state, flow)
  // 起回环服务器
  const server = createServer((req, res) => {
    // 只处理 /callback
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (parsed.pathname !== '/callback') {
      res.writeHead(404).end()
      return
    }
    // 读回调参数
    const code = parsed.searchParams.get('code') ?? ''
    const returnedState = parsed.searchParams.get('state') ?? ''
    const error = parsed.searchParams.get('error') ?? ''
    // 先回一个简单页面，避免浏览器卡在请求上
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<html><body><p>授权完成，请返回云栖应用。</p></body></html>')
    // 异步处理交换（不在请求内阻塞回包）
    void (async () => {
      // state 校验（防 CSRF/重放）
      if (!returnedState || returnedState !== state) {
        settle({ ok: false, message: '授权回调 state 校验失败' })
        return
      }
      // 授权服务器报错
      if (error) {
        settle({ ok: false, message: `授权被拒绝：${error}` })
        return
      }
      // 无 code
      if (!code) {
        settle({ ok: false, message: '授权回调缺少 code' })
        return
      }
      try {
        // 交换令牌
        const tokens = await exchangeCodeForTokens(
          settings,
          `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`,
          code,
          pkce.verifier,
          deps.fetchImpl ?? fetch
        )
        // 入库
        deps.save(tokens)
        // 成功
        settle({ ok: true, message: '授权成功' })
      } catch (err) {
        // 交换失败
        settle({ ok: false, message: err instanceof Error ? err.message : '授权失败' })
      }
    })()
  })
  // 监听回环地址随机端口
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(deps.callbackPort && deps.callbackPort > 0 ? deps.callbackPort : 0, '127.0.0.1', () => resolve())
  })
  // 实际端口
  const port = (server.address() as AddressInfo).port
  // 组装授权 URL
  const redirectUri = `http://127.0.0.1:${port}/callback`
  const authorizeUrl = buildAuthorizeUrl(settings, redirectUri, pkce.challenge, state)
  try {
    // 打开系统浏览器
    await deps.openExternal(authorizeUrl)
    // 等待回调或超时（同时监听用户取消）
    const result = await Promise.race([
      done,
      new Promise<{ ok: boolean; message: string }>((resolve) => {
        setTimeout(() => resolve({ ok: false, message: '授权超时，请重试' }), timeoutMs)
      })
    ])
    // 清理流程记录
    pendingFlows.delete(state)
    // 关闭服务器
    server.close()
    return result
  } catch (err) {
    // 打开浏览器失败
    pendingFlows.delete(state)
    server.close()
    return { ok: false, message: err instanceof Error ? err.message : '无法打开浏览器' }
  }
}

/**
 * 取连接可用的访问令牌：有效直接返回；过期但有 refresh 则自动刷新并回写；否则返回 null。
 * 返回状态供渲染层展示（valid/expired/missing）。
 */
export async function getOAuthToken(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  connId: string,
  settings: McpOAuthSettings | undefined,
  fetchImpl: typeof fetch = fetch,
  forceRefresh = false
): Promise<{ status: 'valid' | 'expired' | 'missing'; accessToken?: string; refreshToken?: string }> {
  // 未启用或无设置
  if (!settings?.enabled) return { status: 'missing' }
  // 读凭证
  const stored = loadOAuthTokens(db, scope, connId)
  // 无凭证
  if (!stored) return { status: 'missing' }
  // 阶段 74：非强制刷新时，未过期直接可用（提前 60 秒判定，避免临界过期）
  if (!forceRefresh && stored.expiresAt > Date.now() + 60_000) {
    return { status: 'valid', accessToken: stored.accessToken, refreshToken: stored.refreshToken }
  }
  // 过期或服务端 401 要求强制刷新：有 refresh token 就尝试刷新
  if (stored.refreshToken) {
    try {
      const refreshed = await refreshAccessToken(settings, stored.refreshToken, fetchImpl)
      if (refreshed) {
        // 回写新凭证（刷新令牌旋转后旧刷新令牌立即失效）
        saveOAuthTokens(db, scope, connId, refreshed)
        // 返回新令牌
        return { status: 'valid', accessToken: refreshed.accessToken, refreshToken: refreshed.refreshToken }
      }
    } catch {
      // 刷新失败按过期处理，提示重新授权
    }
  }
  // 无法刷新
  return { status: 'expired' }
}

/**
 * 把 OAuth 令牌注入到 MCP 配置副本：
 * - 远程传输注入 Authorization: Bearer 请求头（MCP 官方推荐方式，不落环境变量）；
 * - stdio 子进程注入 MCP_ACCESS_TOKEN / MCP_REFRESH_TOKEN 环境变量（MCP 生态惯例）。
 * 纯函数，便于单测。
 */
export function injectOAuthIntoConfig(
  config: { headers?: Record<string, string>; env?: Record<string, string> },
  accessToken: string,
  refreshToken: string,
  isStdio: boolean
): { headers?: Record<string, string>; env?: Record<string, string> } {
  // 远程：合并 Authorization 头（已有自定义头保留）
  if (!isStdio) {
    const headers = { ...(config.headers ?? {}) }
    headers['Authorization'] = `Bearer ${accessToken}`
    return { headers }
  }
  // stdio：注入官方惯例环境变量
  const env = { ...(config.env ?? {}) }
  env['MCP_ACCESS_TOKEN'] = accessToken
  if (refreshToken) env['MCP_REFRESH_TOKEN'] = refreshToken
  return { env }
}
