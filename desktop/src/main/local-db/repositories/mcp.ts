/**
 * MCP 配置仓储：按 tenant_id + user_id 隔离读写本地 SQLite 的 mcp_configs 表。
 * 环境变量与请求头使用 Electron safeStorage 加密后落盘，仓储负责加解密。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { McpServerInput, McpTransportKind, McpTrustLevel } from '@shared/models'
import { decryptSecret, encryptSecret } from '../../security/key-store'
import type { McpServerConfig } from '../../mcp/transports'

/** SQLite 行结构（snake_case）。 */
interface McpConfigRow {
  // 主键
  id: string
  // 租户 ID
  tenant_id: string
  // 用户 ID
  user_id: string
  // 名称
  name: string
  // 传输协议
  transport: string
  // stdio 命令
  command: string
  // stdio 参数 JSON
  args_json: string
  // 环境变量密文
  env_encrypted: string
  // stdio 工作目录
  cwd: string
  // 远程地址
  url: string
  // 旧请求头列保留兼容
  headers_json: string
  // 请求头密文
  headers_encrypted: string
  // 阶段 20F：OAuth 设置 JSON（非敏感字段）
  oauth_json: string
  // 阶段 20F：OAuth clientSecret 密文
  oauth_secret_encrypted: string
  // 是否启用
  enabled: number
  // 信任等级
  trust_level: string
  // 来源
  source: string
  // 版本
  version: string
  // 阶段 25：官方市场条目 ID
  market_item_id: string
  // 创建时间
  created_at: string
  // 更新时间
  updated_at: string
}

/** 把任意 JSON 文本解析成对象，失败回退空对象。 */
function parseObject(raw: string): Record<string, string> {
  // 空串直接返回空对象
  if (!raw) return {}
  // 解析并确认是普通对象
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, string>
    }
  } catch {
    // 解析失败按空对象处理，避免坏数据导致连接崩溃
  }
  return {}
}

/** 把任意 JSON 文本解析成字符串数组，失败回退空数组。 */
function parseStringArray(raw: string): string[] {
  // 空串直接返回空数组
  if (!raw) return []
  // 只接受数组并过滤非字符串项
  try {
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    // 解析失败按空数组处理
  }
  return []
}

/** 加密敏感 JSON 对象；空对象返回空串。 */
function encryptJson(value: Record<string, string> | undefined): string {
  // 没有内容就不写密文
  if (!value || Object.keys(value).length === 0) return ''
  // 加密前先序列化
  const plain = JSON.stringify(value)
  // 调用系统安全存储加密
  const cipher = encryptSecret(plain)
  // 加密不可用时不落明文，直接报错让用户知道
  if (!cipher) throw new Error('系统安全存储不可用，无法保存 MCP 密钥')
  return cipher
}

/** 解密敏感 JSON 密文；解密失败或空串返回空对象。 */
function decryptJsonObject(cipher: string): Record<string, string> {
  // 空串代表未配置
  if (!cipher) return {}
  // 解密成 JSON 文本
  const plain = decryptSecret(cipher)
  // 解密失败返回空对象
  if (!plain) return {}
  // 复用对象解析
  return parseObject(plain)
}

/** 校验并收敛传输协议枚举。 */
function normalizeTransport(value: string): McpTransportKind {
  // 支持显式 streamable-http、http 别名和旧 sse
  if (value === 'streamable-http' || value === 'http') return 'streamable-http'
  // 旧版远程 SSE
  if (value === 'sse') return 'sse'
  // 默认本地 stdio
  return 'stdio'
}

/** 校验并收敛信任等级枚举。 */
function normalizeTrust(value: string): McpTrustLevel {
  // 官方自营
  if (value === 'official') return 'official'
  // 平台审核第三方
  if (value === 'verified') return 'verified'
  // 其余统一按社区来源处理
  return 'community'
}

/** 把数据库行转成内部配置，同时解密敏感字段。 */
function toConfig(row: McpConfigRow): McpServerConfig {
  // 解密环境变量
  const env = decryptJsonObject(row.env_encrypted)
  // 解密请求头；旧库只有 headers_json 时兼容读一次
  const legacyHeaders = parseObject(row.headers_json)
  // 新列优先，旧数据回退
  const headers = row.headers_encrypted ? decryptJsonObject(row.headers_encrypted) : legacyHeaders
  // 阶段 20F：解析 OAuth 设置并解密 clientSecret
  const oauthRaw = parseObject(row.oauth_json || '{}') as unknown as Record<string, unknown>
  // 有设置才构造（enabled 为字符串 "true" 时转布尔）
  const oauth = Object.keys(oauthRaw).length
    ? {
        enabled: oauthRaw.enabled === true || oauthRaw.enabled === 'true',
        authorizeUrl: typeof oauthRaw.authorizeUrl === 'string' ? oauthRaw.authorizeUrl : '',
        tokenUrl: typeof oauthRaw.tokenUrl === 'string' ? oauthRaw.tokenUrl : '',
        clientId: typeof oauthRaw.clientId === 'string' ? oauthRaw.clientId : '',
        clientSecret: row.oauth_secret_encrypted ? decryptSecret(row.oauth_secret_encrypted) || undefined : undefined,
        scopes: typeof oauthRaw.scopes === 'string' ? oauthRaw.scopes : '',
        callbackPort: typeof oauthRaw.callbackPort === 'number' ? oauthRaw.callbackPort : 0
      }
    : undefined
  // 逐字段映射
  return {
    id: row.id,
    name: row.name,
    transport: normalizeTransport(row.transport),
    command: row.command,
    args: parseStringArray(row.args_json),
    env,
    cwd: row.cwd,
    url: row.url,
    headers,
    enabled: Number(row.enabled) === 1,
    trustLevel: normalizeTrust(row.trust_level),
    source: row.source || 'manual',
    version: row.version || '',
    // 阶段 25：透传官方市场条目 ID，供工具运行时校验订阅并计次
    marketItemId: row.market_item_id || '',
    oauth
  }
}

/** MCP 配置查询的公共列清单（新增/查询复用，避免列名漂移）。 */
const MCP_CONFIG_COLUMNS = `id, tenant_id, user_id, name, transport, command, args_json, env_encrypted, cwd, url,
       headers_json, headers_encrypted, oauth_json, oauth_secret_encrypted, enabled, trust_level, source, version,
       market_item_id, created_at, updated_at`

/** 列出当前账号下的全部 MCP 配置。 */
export function listMcpConfigs(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string }
): McpServerConfig[] {
  // 只查当前租户 + 当前用户的配置，按创建时间倒序
  const rows = db
    .prepare(
      `SELECT ${MCP_CONFIG_COLUMNS}
       FROM mcp_configs
       WHERE tenant_id = ? AND user_id = ?
       ORDER BY created_at ASC, rowid ASC`
    )
    .all(scope.tenantId, scope.userId) as unknown as McpConfigRow[]
  // 逐行转内部配置
  return rows.map(toConfig)
}

/** 按 ID 读取当前账号的一条 MCP 配置，账号不匹配返回 null。 */
export function getMcpConfig(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string; id: string }
): McpServerConfig | null {
  // 查询时同时带租户和用户条件，防止越权读别人配置
  const row = db
    .prepare(
      `SELECT ${MCP_CONFIG_COLUMNS}
       FROM mcp_configs
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    )
    .get(scope.id, scope.tenantId, scope.userId) as unknown as McpConfigRow | undefined
  // 不存在返回 null
  if (!row) return null
  // 转内部配置并解密
  return toConfig(row)
}

/** 新增或更新当前账号的 MCP 配置，返回落库后的内部配置。 */
export function saveMcpConfig(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  input: McpServerInput
): McpServerConfig {
  // 名称去空白后不能为空
  const name = input.name.trim()
  // 名称必填校验
  if (!name) throw new Error('MCP 名称不能为空')
  // 传输协议收敛
  const transport = normalizeTransport(input.transport)
  // 按协议校验必填地址或命令
  if (transport === 'stdio' && !input.command?.trim()) throw new Error('stdio 模式必须填写启动命令')
  // 远程模式必须填 URL
  if (transport !== 'stdio' && !input.url?.trim()) throw new Error('远程模式必须填写 URL')
  // URL 只允许 http/https，避免 file 等危险协议
  if (transport !== 'stdio' && !/^https?:\/\//i.test(input.url!.trim())) {
    throw new Error('远程 MCP 地址必须以 http:// 或 https:// 开头')
  }
  // 信任等级收敛
  const trustLevel = normalizeTrust(input.trustLevel ?? 'community')
  // 社区来源默认不自动启用，必须用户手动开启
  const enabled = trustLevel === 'community' ? false : input.enabled !== false
  // 参数必须是字符串数组
  const args = Array.isArray(input.args) ? input.args.filter((item) => typeof item === 'string') : []
  // 已有配置时判断是否为编辑
  const existing = input.id ? getMcpConfig(db, { ...scope, id: input.id }) : null
  // 编辑时检查名称不能和其他配置冲突
  const conflict = db
    .prepare(
      `SELECT id FROM mcp_configs
       WHERE tenant_id = ? AND user_id = ? AND name = ? AND id <> ?`
    )
    .get(scope.tenantId, scope.userId, name, input.id ?? '') as { id: string } | undefined
  // 同名冲突直接报错
  if (conflict) throw new Error(`已存在同名 MCP：${name}`)
  // 编辑且未重新填写密钥时沿用旧密文
  const envCipher =
    input.env !== undefined ? encryptJson(input.env) : encryptExistingEnv(db, input.id, scope)
  // 阶段 25：编辑时未传 marketItemId 则沿用旧值，避免手动编辑丢失官方来源绑定
  const marketItemId = input.marketItemId !== undefined ? input.marketItemId.trim() : (existing?.marketItemId ?? '')
  // 请求头同理
  const headersCipher =
    input.headers !== undefined ? encryptJson(input.headers) : encryptExistingHeaders(db, input.id, scope)
  // 阶段 20F：OAuth 设置列（非敏感 JSON + secret 密文）
  const oauthColumns = buildOAuthColumns(db, input, scope)
  // 当前时间 ISO 字符串
  const now = new Date().toISOString()
  // 新增时生成 UUID
  const id = existing ? existing.id : randomUUID()
  // 编辑走 UPDATE，避免覆盖 created_at
  if (existing) {
    db.prepare(
      `UPDATE mcp_configs
       SET name = ?, transport = ?, command = ?, args_json = ?, env_encrypted = ?, cwd = ?, url = ?,
           headers_encrypted = ?, oauth_json = ?, oauth_secret_encrypted = ?, enabled = ?, trust_level = ?, source = ?, version = ?, market_item_id = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    ).run(
      name,
      transport,
      input.command?.trim() ?? '',
      JSON.stringify(args),
      envCipher,
      input.cwd?.trim() ?? '',
      input.url?.trim() ?? '',
      headersCipher,
      oauthColumns.json,
      oauthColumns.secretCipher,
      enabled ? 1 : 0,
      trustLevel,
      input.source?.trim() || existing.source || 'manual',
      input.version?.trim() ?? '',
      marketItemId,
      now,
      id,
      scope.tenantId,
      scope.userId
    )
  } else {
    // 新增走 INSERT
    db.prepare(
      // 阶段 21T 热修：20 列对应 19 个占位符 + headers_json 默认字面量 '{}'，此前多写一个占位符导致新增 MCP 报 21 values for 20 columns
      `INSERT INTO mcp_configs
       (id, tenant_id, user_id, name, transport, command, args_json, env_encrypted, cwd, url,
        headers_json, headers_encrypted, oauth_json, oauth_secret_encrypted, enabled, trust_level, source, version, market_item_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      scope.tenantId,
      scope.userId,
      name,
      transport,
      input.command?.trim() ?? '',
      JSON.stringify(args),
      envCipher,
      input.cwd?.trim() ?? '',
      input.url?.trim() ?? '',
      headersCipher,
      oauthColumns.json,
      oauthColumns.secretCipher,
      enabled ? 1 : 0,
      trustLevel,
      input.source?.trim() || 'manual',
      input.version?.trim() ?? '',
      marketItemId,
      now,
      now
    )
  }
  // 返回最新落库配置
  const saved = getMcpConfig(db, { ...scope, id })
  // 理论上不会为空，做防御
  if (!saved) throw new Error('MCP 配置保存失败')
  return saved
}

/** 编辑配置未传 env 时读取旧密文，避免清空已有密钥。 */
function encryptExistingEnv(
  db: DatabaseSync,
  id: string | undefined,
  scope: { tenantId: string; userId: string }
): string {
  // 新建且没传 env 就是空密文
  if (!id) return ''
  // 查旧密文
  const row = db
    .prepare('SELECT env_encrypted FROM mcp_configs WHERE id = ? AND tenant_id = ? AND user_id = ?')
    .get(id, scope.tenantId, scope.userId) as { env_encrypted: string } | undefined
  // 原样返回旧密文
  return row?.env_encrypted ?? ''
}

/** 编辑配置未传 headers 时读取旧密文。 */
function encryptExistingHeaders(
  db: DatabaseSync,
  id: string | undefined,
  scope: { tenantId: string; userId: string }
): string {
  // 新建且没传 headers 就是空密文
  if (!id) return ''
  // 查旧密文
  const row = db
    .prepare('SELECT headers_encrypted FROM mcp_configs WHERE id = ? AND tenant_id = ? AND user_id = ?')
    .get(id, scope.tenantId, scope.userId) as { headers_encrypted: string } | undefined
  // 原样返回旧密文
  return row?.headers_encrypted ?? ''
}

/** 阶段 20F：构造 OAuth 两列值；编辑未传 oauth 时保留旧值，secret 单独加密。 */
function buildOAuthColumns(
  db: DatabaseSync,
  input: McpServerInput,
  scope: { tenantId: string; userId: string }
): { json: string; secretCipher: string } {
  // 编辑且未传 oauth：读取旧值原样保留
  if (input.oauth === undefined) {
    // 新建没有旧值
    if (!input.id) return { json: '{}', secretCipher: '' }
    // 查旧列
    const row = db
      .prepare('SELECT oauth_json, oauth_secret_encrypted FROM mcp_configs WHERE id = ? AND tenant_id = ? AND user_id = ?')
      .get(input.id, scope.tenantId, scope.userId) as
      | { oauth_json: string; oauth_secret_encrypted: string }
      | undefined
    // 原样返回旧值
    return { json: row?.oauth_json ?? '{}', secretCipher: row?.oauth_secret_encrypted ?? '' }
  }
  // 未启用：清空设置与密钥
  if (!input.oauth.enabled) return { json: '{}', secretCipher: '' }
  // 非敏感字段落 JSON
  const json = JSON.stringify({
    enabled: true,
    authorizeUrl: input.oauth.authorizeUrl?.trim() ?? '',
    tokenUrl: input.oauth.tokenUrl?.trim() ?? '',
    clientId: input.oauth.clientId?.trim() ?? '',
    scopes: input.oauth.scopes?.trim() ?? '',
    callbackPort: typeof input.oauth.callbackPort === 'number' ? input.oauth.callbackPort : 0
  })
  // clientSecret 单独加密
  const secret = (input.oauth.clientSecret ?? '').trim()
  // 有密钥才加密；编辑未重填密钥时保留旧密文
  let secretCipher = ''
  if (secret) {
    // 加密新密钥
    secretCipher = encryptSecret(secret)
    // 加密不可用直接报错，不落明文
    if (!secretCipher) throw new Error('系统安全存储不可用，无法保存 OAuth 密钥')
  } else if (input.id) {
    // 未重填：沿用旧密文
    const row = db
      .prepare('SELECT oauth_secret_encrypted FROM mcp_configs WHERE id = ? AND tenant_id = ? AND user_id = ?')
      .get(input.id, scope.tenantId, scope.userId) as { oauth_secret_encrypted: string } | undefined
    secretCipher = row?.oauth_secret_encrypted ?? ''
  }
  // 返回两列
  return { json, secretCipher }
}

/** 启停当前账号的 MCP 配置，返回是否成功。 */
export function toggleMcpConfig(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string; id: string },
  enabled: boolean
): boolean {
  // 更新时强制带租户与用户条件
  const result = db
    .prepare(
      `UPDATE mcp_configs SET enabled = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    )
    .run(enabled ? 1 : 0, new Date().toISOString(), scope.id, scope.tenantId, scope.userId)
  // 影响行数大于 0 表示成功
  return Number(result.changes) > 0
}

/** 删除当前账号的 MCP 配置，返回是否成功。 */
/** 从指定表的工具白名单 JSON 中移除某个 MCP 服务（serverId:前缀）的全部工具键。 */
function removeMcpWhitelistEntries(
  db: DatabaseSync,
  table: 'agent_configs' | 'subagent_configs',
  scope: { tenantId: string; userId: string },
  serverId: string
): void {
  // 只处理当前账号自己的记录
  const rows = db
    .prepare(`SELECT id, tools_json FROM ${table} WHERE tenant_id = ? AND user_id = ?`)
    .all(scope.tenantId, scope.userId) as Array<{ id: string; tools_json: string }>
  // 该 MCP 服务写入白名单时的键前缀
  const prefix = `${serverId}:`
  // 逐条检查白名单
  for (const row of rows) {
    // 解析失败或结构异常直接跳过，避免破坏已有配置
    let list: unknown
    try {
      list = JSON.parse(row.tools_json || '[]')
    } catch {
      continue
    }
    // 只处理数组
    if (!Array.isArray(list)) continue
    // 过滤掉属于该 MCP 服务的工具键，保留内置工具与其他 MCP 工具
    const next = list.filter((entry) => typeof entry !== 'string' || !entry.startsWith(prefix))
    // 没有变化就不写库
    if (next.length === list.length) continue
    // 写回清理后的白名单
    db.prepare(
      `UPDATE ${table} SET tools_json = ? WHERE id = ? AND tenant_id = ? AND user_id = ?`
    ).run(JSON.stringify(next), row.id, scope.tenantId, scope.userId)
  }
}

export function deleteMcpConfig(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string; id: string }
): boolean {
  // 事务内删除配置并清理智能体/子智能体工具白名单中的悬挂工具键
  db.exec('BEGIN')
  try {
    // 删除同样按租户和用户隔离
    const result = db
      .prepare('DELETE FROM mcp_configs WHERE id = ? AND tenant_id = ? AND user_id = ?')
      .run(scope.id, scope.tenantId, scope.userId)
    // 影响行数大于 0 表示删掉了
    const removed = Number(result.changes) > 0
    // 只有真正删除了配置才清理引用，避免越权或不存在时误改白名单
    if (removed) {
      // 清理自定义/官方智能体配置里的白名单工具键
      removeMcpWhitelistEntries(db, 'agent_configs', scope, scope.id)
      // 清理子智能体配置里的白名单工具键
      removeMcpWhitelistEntries(db, 'subagent_configs', scope, scope.id)
    }
    // 提交事务
    db.exec('COMMIT')
    // 返回是否删除成功
    return removed
  } catch (err) {
    // 出错回滚，避免只删了配置没清引用
    db.exec('ROLLBACK')
    // 继续抛出交给上层
    throw err
  }
}

/** 把内部配置映射成渲染层视图：只返回密钥键名，不返回密钥值。 */
export function toMcpServerView(
  config: McpServerConfig,
  extra: { createdAt?: string; status?: 'connected' | 'disconnected' | 'error'; statusMessage?: string } = {}
) {
  // 只取环境变量的键名
  const envKeys = Object.keys(config.env ?? {})
  // OAuth 视图：不返回 clientSecret 明文，只给渲染层是否有密钥
  const oauth = config.oauth
    ? {
        enabled: config.oauth.enabled,
        authorizeUrl: config.oauth.authorizeUrl,
        tokenUrl: config.oauth.tokenUrl,
        clientId: config.oauth.clientId,
        hasClientSecret: Boolean(config.oauth.clientSecret),
        scopes: config.oauth.scopes,
        callbackPort: config.oauth.callbackPort ?? 0
      }
    : undefined
  // 返回视图对象
  return {
    id: config.id,
    name: config.name,
    transport: config.transport,
    command: config.command ?? '',
    args: config.args ?? [],
    envKeys,
    cwd: config.cwd ?? '',
    url: config.url ?? '',
    hasHeaders: Object.keys(config.headers ?? {}).length > 0,
    enabled: config.enabled === true,
    trustLevel: config.trustLevel ?? 'community',
    source: config.source ?? 'manual',
    version: config.version ?? '',
    status: extra.status ?? 'disconnected',
    statusMessage: extra.statusMessage,
    createdAt: extra.createdAt ?? '',
    oauth
  }
}

/** 读取配置行的创建时间，用于列表展示。 */
export function getMcpConfigCreatedAt(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string; id: string }
): string {
  // 查创建时间
  const row = db
    .prepare('SELECT created_at FROM mcp_configs WHERE id = ? AND tenant_id = ? AND user_id = ?')
    .get(scope.id, scope.tenantId, scope.userId) as { created_at: string } | undefined
  // 没有返回空串
  return row?.created_at ?? ''
}