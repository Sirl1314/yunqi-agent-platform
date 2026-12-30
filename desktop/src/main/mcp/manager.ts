import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { app } from 'electron'
import { join } from 'node:path'
import type { McpTestResult, McpToolAnnotations } from '@shared/models'
// 云端 MCP Gateway 需要当前登录账号的 access token，用占位符在每次解析连接与调用前动态替换并自动续期
import { readSession } from '../auth/session-store'
// 阶段 74：云端 MCP 令牌临近过期先自动续期，收到 401 时单飞强制续期后重连重试
import { ensureValidSession, forceRefreshSession } from '../auth/session-manager'
// 阶段 20F：MCP OAuth 凭证注入与自动刷新
import { getOAuthToken, injectOAuthIntoConfig } from './oauth'
// 阶段 45：云端网关令牌占位符与请求头构造器（与市场安装器共用单一事实来源）
import { CLOUD_ACCESS_TOKEN_PLACEHOLDER } from './cloud-token'
// 阶段 74：鉴权类型识别、连接鉴权快照指纹与 401 错误识别纯函数
import { buildAuthFingerprint, detectAuthKind, hasCloudTokenPlaceholder, isMcpAuthError } from './auth-recovery'
// 阶段 74：连接鉴权类型与连接条目字段共用同一类型定义
import type { McpAuthKind } from './auth-recovery'
import { openDatabase } from '../local-db/client'
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
// 阶段 16B：MCP stdio 启动前的环境变量与工作目录隔离策略
import { buildIsolatedStdioLaunch } from '../agent/security/mcp-stdio-policy'
// 阶段 16B：沙箱配置环境变量名集中入口
import { SANDBOX_ENV } from '../agent/security/sandbox-config'
import type { McpServerConfig, McpToolInfo } from './transports'
// 修复（P1）：多类型 content 块与 structuredContent 标准化下沉到纯函数模块，便于离线回归测试
import { normalizeMcpResult } from './result-normalizer'
import type { McpCallToolResult } from './result-normalizer'

/** 单次连接/列表/调用的默认超时毫秒数（阶段 16A：统一从共享配置读取）。 */
const DEFAULT_TIMEOUT_MS = AGENT_RUNTIME_LIMITS.mcpConnectTimeoutMs

/** 已建立连接的条目。 */
interface ConnectionEntry {
  // MCP 客户端实例
  client: Client
  // 底层传输，关闭时一并清理
  transport: Transport
  // 该连接对应的配置
  config: McpServerConfig
  // 缓存的工具列表
  tools: McpToolInfo[]
  // 最近一次使用时间戳
  lastUsedAt: number
  // 阶段 74：建连时最终请求头/环境变量的鉴权快照指纹，令牌续期变化后用于触发自动重连
  authFingerprint: string
  // 阶段 74：该连接的鉴权类型，决定 401 时走云端会话续期还是 OAuth 强制刷新
  authKind: McpAuthKind
  // 阶段 74：云端 MCP 建连时使用的 access token（仅内存保存，供 401 续期判断是否已被并发刷新）
  cloudToken?: string
}

/** 给 Promise 套一层超时，防止第三方 MCP 卡死主进程流程。 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  // 创建超时定时器与中止信号
  let timer: NodeJS.Timeout | undefined
  // 包装成竞速 Promise
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}超时（${ms}ms）`)), ms)
  })
  // 无论成功失败都清理定时器
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  }) as Promise<T>
}

/** 解析当前账号的 MCP stdio 隔离根目录：优先环境变量覆盖，其次按租户/用户分目录。 */
function resolveMcpSandboxRoot(): string {
  // 读取显式覆盖路径（测试或高级部署使用）
  const override = (process.env[SANDBOX_ENV.mcpSandboxRoot] ?? '').trim()
  // 有覆盖值直接使用
  if (override) return override
  try {
    // 读取当前登录会话，按租户与用户隔离隔离目录
    const session = readSession()
    // 已登录时按 tenants/<租户>/users/<用户>/mcp-sandboxes 分目录
    if (session?.tenantId && session?.userId) {
      return join(app.getPath('userData'), 'tenants', session.tenantId, 'users', session.userId, 'mcp-sandboxes')
    }
  } catch {
    // 会话读取失败时回退到 userData 下的通用隔离目录
  }
  // 未登录或读取失败时使用 userData 根目录下的 mcp-sandboxes
  return join(app.getPath('userData'), 'mcp-sandboxes')
}

/** 把 stdio 配置转成 SDK 传输：阶段 16B 起使用白名单环境变量与账号隔离目录。 */
function createStdioTransport(config: McpServerConfig): Transport {
  // 生成隔离启动参数：只继承最小系统环境变量 + 服务自身 env，cwd/HOME/TMP 指向隔离目录
  const launch = buildIsolatedStdioLaunch(config, { sandboxRoot: resolveMcpSandboxRoot() })
  // 创建 stdio 传输，stderr 设为 pipe 避免污染主进程标准输出
  return new StdioClientTransport({
    // 使用隔离策略校验后的命令
    command: launch.command,
    // 使用原始启动参数
    args: launch.args,
    // 只传入白名单过滤后的环境变量，绝不继承 process.env 全量
    env: launch.env,
    // 工作目录固定为账号隔离目录，忽略用户配置的 cwd
    cwd: launch.cwd,
    stderr: 'pipe'
  })
}

/** 把请求头里的云端令牌占位符替换成当前登录账号的有效 access token（临近过期会先自动续期）。 */
async function resolveCloudConfig(config: McpServerConfig): Promise<McpServerConfig> {
  // 没有请求头就不处理
  if (!config.headers) return config
  // 不包含云端令牌占位符原样返回
  if (!hasCloudTokenPlaceholder(config.headers)) return config
  // 读当前有效登录会话：临近过期会先单飞续期，会话失效返回 null
  const session = await ensureValidSession()
  // 未登录或续期失败直接报可读错误，避免带着过期令牌反复失败
  if (!session?.accessToken) throw new Error('登录状态已失效，请重新登录后再连接云端 MCP')
  // 逐个替换请求头中的占位符
  const headers: Record<string, string> = {}
  // 遍历原请求头
  for (const [key, value] of Object.entries(config.headers)) {
    // 替换全部占位符
    headers[key] = typeof value === 'string' ? value.split(CLOUD_ACCESS_TOKEN_PLACEHOLDER).join(session.accessToken) : value
  }
  // 返回带真实令牌的临时配置，不写回本地配置
  return { ...config, headers }
}

/** 阶段 74：一次连接鉴权解析结果，用于建连与判断已有连接是否令牌过期/换令牌。 */
interface PreparedConnectionConfig {
  // 注入 OAuth / 云端登录令牌后的最终配置（仅内存使用，不落盘）
  config: McpServerConfig
  // 最终 headers/env 的鉴权快照指纹
  authFingerprint: string
  // 鉴权类型
  authKind: McpAuthKind
  // 云端 MCP 本次使用的 access token（仅云端占位符模式有值）
  cloudToken?: string
}

/** 阶段 74：统一解析一次连接的鉴权配置：OAuth 过期自动刷新、云端令牌临近过期自动续期，并生成快照指纹。 */
async function prepareConnectionConfig(config: McpServerConfig): Promise<PreparedConnectionConfig> {
  // 按 OAuth 设置注入令牌（过期且有 refresh token 时自动刷新）
  const oauthApplied = await applyOAuthConfig(config)
  // 把云端令牌占位符替换成当前有效登录令牌（临近过期先自动续期）
  const resolved = await resolveCloudConfig(oauthApplied)
  // 按原始配置判断鉴权类型，避免 OAuth 覆盖 Authorization 后误判为静态配置
  const authKind = detectAuthKind(config)
  // 云端占位符模式记录本次使用的登录令牌，供 401 时单飞续期比对
  const cloudToken = authKind === 'cloud' ? readSession()?.accessToken : undefined
  // 返回最终配置与鉴权快照
  return { config: resolved, authFingerprint: buildAuthFingerprint(resolved), authKind, cloudToken }
}

/** 按传输协议创建对应传输实例。 */
function createTransport(config: McpServerConfig): Transport {
  // 本地子进程模式
  if (config.transport === 'stdio') return createStdioTransport(config)
  // 远程模式必须提供合法 URL
  const url = config.url?.trim() ?? ''
  // 空 URL 直接报错
  if (!url) throw new Error('远程 MCP 缺少 URL')
  // 解析 URL 对象
  const endpoint = new URL(url)
  // 统一构造请求头
  const requestInit = { headers: config.headers ?? {} }
  // 旧版 HTTP+SSE 兼容
  if (config.transport === 'sse') return new SSEClientTransport(endpoint, { requestInit })
  // 新版 Streamable HTTP 标准
  return new StreamableHTTPClientTransport(endpoint, { requestInit })
}

/**
 * 阶段 20F：建连前注入 OAuth 访问令牌（自动刷新过期凭证）。
 * 远程传输注入 Authorization 请求头，stdio 注入 MCP_ACCESS_TOKEN 环境变量。
 */
async function applyOAuthConfig(config: McpServerConfig): Promise<McpServerConfig> {
  // 未配置 OAuth 不处理
  if (!config.oauth?.enabled) return config
  // 读当前登录会话（凭证按账号隔离）
  const session = readSession()
  // 未登录无法取凭证
  if (!session?.tenantId || !session?.userId) throw new Error('OAuth MCP 需要先登录云栖账号')
  // 打开当前租户本地库
  const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
  // 取有效令牌（过期自动刷新）
  const result = await getOAuthToken(
    db,
    { tenantId: session.tenantId, userId: session.userId },
    config.id,
    config.oauth
  )
  // 无凭证
  if (result.status === 'missing') throw new Error('该 MCP 尚未完成 OAuth 授权，请先在配置中点击授权')
  // 过期且无法刷新
  if (result.status === 'expired') throw new Error('该 MCP 的 OAuth 授权已过期，请重新授权')
  // 令牌注入
  const injected = injectOAuthIntoConfig(
    config,
    result.accessToken ?? '',
    result.refreshToken ?? '',
    config.transport === 'stdio'
  )
  // 按传输方式合并回配置副本
  if (config.transport === 'stdio') {
    return { ...config, env: { ...(config.env ?? {}), ...(injected.env ?? {}) } }
  }
  return { ...config, headers: { ...(config.headers ?? {}), ...(injected.headers ?? {}) } }
}

/** 把 SDK 工具列表归一化成内部结构，保留风险注解。 */
function normalizeTool(
  raw: { name: string; description?: string; inputSchema?: unknown; annotations?: McpToolAnnotations },
  serverId: string
): McpToolInfo {
  // 返回统一结构
  return {
    name: raw.name,
    description: raw.description ?? '',
    inputSchema: raw.inputSchema ?? { type: 'object', properties: {} },
    serverId,
    annotations: raw.annotations
      ? {
          readOnlyHint: raw.annotations.readOnlyHint,
          destructiveHint: raw.annotations.destructiveHint,
          idempotentHint: raw.annotations.idempotentHint,
          openWorldHint: raw.annotations.openWorldHint
        }
      : undefined
  }
}

/**
 * MCP 连接管理器：负责连接、列工具、调用工具、测试连接与关闭。
 * 按配置 ID 维护连接池；配置变更或禁用时调用方需要 close 对应 ID。
 */
export class McpManager {
  // 连接池：配置 ID -> 连接条目
  private readonly connections = new Map<string, ConnectionEntry>()
  // 正在建立中的连接，防止并发重复拉起子进程
  private readonly connecting = new Map<string, Promise<ConnectionEntry>>()
  // 最近一次错误信息，供列表状态展示
  private readonly errors = new Map<string, string>()

  /** 返回指定配置当前是否已连接。 */
  isConnected(serverId: string): boolean {
    // 连接池里存在即已连接
    return this.connections.has(serverId)
  }

  /** 返回指定配置最近一次错误信息。 */
  getError(serverId: string): string | undefined {
    // 从错误表读取
    return this.errors.get(serverId)
  }

  /** 建立连接并缓存工具列表；失败时关闭残留传输并抛出可读错误。 */
  async connect(config: McpServerConfig): Promise<ConnectionEntry> {
    // 正在连接或核对鉴权则复用同一个 Promise，防止并发重复拉起子进程与重复重连
    const pending = this.connecting.get(config.id)
    if (pending) return pending
    // 创建连接任务（鉴权快照核对也放进单飞任务内，避免并发请求同时关闭/重建产生竞态）
    const task = (async () => {
      // 先检查是否已有连接
      const existing = this.connections.get(config.id)
      if (existing) {
        // 重新解析当前鉴权配置；解析失败说明会话或 OAuth 授权已失效
        let prepared: PreparedConnectionConfig
        try {
          // OAuth 过期自动刷新、云端令牌临近过期自动续期
          prepared = await prepareConnectionConfig(config)
        } catch (error) {
          // 凭证不可用时关闭旧连接，避免后续继续拿失效令牌调用
          await this.closeIfCurrent(config.id, existing)
          // 把可读错误抛给调用方
          throw error
        }
        // 鉴权快照一致说明令牌未变，直接复用旧连接
        if (existing.authFingerprint === prepared.authFingerprint) return existing
        // 令牌已变化（续期/切换账号）：只关闭仍是这条旧连接的条目，随后重建
        await this.closeIfCurrent(config.id, existing)
      }
      // 阶段 20F + 阶段 74：统一注入 OAuth 令牌与当前有效云端登录令牌
      const prepared = await prepareConnectionConfig(config)
      // 创建底层传输，云端 MCP 使用本次解析出的最新登录令牌
      const transport = createTransport(prepared.config)
      // 创建 MCP 客户端，声明客户端名称版本
      const client = new Client(
        { name: 'fang-agent-desktop', version: '0.1.0' },
        { capabilities: {} }
      )
      // 监听传输关闭，清理缓存连接（仅清理本传输对应的条目，避免旧传输关闭误删重连后的新连接）
      transport.onclose = () => {
        // 只有当前连接仍是本传输时才删除
        if (this.connections.get(config.id)?.transport === transport) this.connections.delete(config.id)
      }
      // 监听传输错误，记录可读信息
      transport.onerror = (error: Error) => {
        this.errors.set(config.id, error.message || String(error))
      }
      try {
        // 建立连接，带超时保护
        await withTimeout(client.connect(transport), DEFAULT_TIMEOUT_MS, '连接 MCP 服务')
        // 拉取工具列表
        const listed = await withTimeout(client.listTools(), DEFAULT_TIMEOUT_MS, '获取 MCP 工具列表')
        // 归一化工具列表
        const tools = (listed.tools ?? []).map((item) =>
          normalizeTool(
            {
              name: item.name,
              description: item.description,
              inputSchema: item.inputSchema,
              annotations: item.annotations
            },
            config.id
          )
        )
        // 组装连接条目
        const entry: ConnectionEntry = {
          client,
          transport,
          config,
          tools,
          lastUsedAt: Date.now(),
          // 阶段 74：记录本次建连的鉴权快照与类型，后续调用前比对是否过期
          authFingerprint: prepared.authFingerprint,
          authKind: prepared.authKind,
          // 云端令牌仅内存保存，供 401 单飞续期时识别失效令牌
          ...(prepared.cloudToken ? { cloudToken: prepared.cloudToken } : {})
        }
        // 放入连接池并清掉旧错误
        this.connections.set(config.id, entry)
        this.errors.delete(config.id)
        // 返回条目
        return entry
      } catch (error) {
        // 连接失败关闭客户端并记录错误
        const message = error instanceof Error ? error.message : String(error)
        this.errors.set(config.id, message)
        try {
          await client.close()
        } catch {
          // 关闭失败忽略
        }
        throw new Error(message)
      }
    })()
    // 记录正在连接
    this.connecting.set(config.id, task)
    try {
      // 等待连接完成
      return await task
    } finally {
      // 结束后移除连接中标记
      this.connecting.delete(config.id)
    }
  }

  /** 获取指定配置的工具列表；未连接时自动连接。 */
  async listTools(config: McpServerConfig): Promise<McpToolInfo[]> {
    // 确保已连接
    const entry = await this.connect(config)
    // 更新使用时间
    entry.lastUsedAt = Date.now()
    // 返回缓存工具列表
    return entry.tools
  }

  /** 调用指定配置的工具，返回标准化结果 {ok, data?, error?}；阶段 16A 支持取消信号和独立超时。 */
  async callTool(
    config: McpServerConfig,
    toolName: string,
    args: unknown,
    options: { signal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<McpCallToolResult> {
    // 阶段 16A：进入调用前已取消时不建立连接、不发送请求
    if (options.signal?.aborted) {
      throw new Error('MCP 工具调用已取消')
    }
    // 参数必须是对象，非对象按空对象处理
    const input: Record<string, unknown> =
      args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
    // 阶段 74：记录本次使用的连接，401 续期时只关闭仍属于本次失败的旧连接
    let entry: ConnectionEntry | null = null
    try {
      // 确保已连接（连接前会自动核对/续期云端令牌与 OAuth 令牌）
      entry = await this.connect(config)
      // 在连接上发起一次工具调用并标准化结果
      return await this.invokeToolOnEntry(entry, toolName, input, options)
    } catch (error) {
      // 阶段 74：只有可自动续期的连接（云端占位符/OAuth）收到 401 才续期重连，且最多重试一次
      if (options.signal?.aborted || !isMcpAuthError(error) || detectAuthKind(config) === 'none') throw error
      // 单飞续期或强制刷新 OAuth 令牌，返回 false 表示凭证已无法自动恢复
      const refreshed = await this.recoverAuthAfterUnauthorized(config, entry)
      // 刷新失败把原始鉴权错误抛给调用方（云端会话失效时会话层已通知登录）
      if (!refreshed) throw error
      // 刷新后连接建立期间用户已取消，不再发送重试请求
      if (options.signal?.aborted) throw new Error('MCP 工具调用已取消')
      // 用最新凭证重新建立连接，并由 connect 重新拉取工具列表
      const retryEntry = await this.connect(config)
      // 在新连接上重试一次同一个工具调用
      return await this.invokeToolOnEntry(retryEntry, toolName, input, options)
    }
  }

  /** 阶段 74：在指定连接上发起一次工具调用并标准化返回结构。 */
  private async invokeToolOnEntry(
    entry: ConnectionEntry,
    toolName: string,
    input: Record<string, unknown>,
    options: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<McpCallToolResult> {
    // 阶段 16A：连接建立期间可能已被取消，再检查一次避免发送后续请求
    if (options.signal?.aborted) {
      throw new Error('MCP 工具调用已取消')
    }
    // 更新使用时间
    entry.lastUsedAt = Date.now()
    // 调用工具：通过 MCP SDK 的 RequestOptions 传取消信号与请求超时，SDK 会在取消时发送 notifications/cancelled
    const result = await entry.client.callTool(
      { name: toolName, arguments: input },
      undefined,
      {
        // 用户取消时由 SDK 中止等待并通知服务端取消请求
        signal: options.signal,
        // 单次工具调用超时取集中配置，进度通知可重置超时
        timeout: options.timeoutMs ?? AGENT_RUNTIME_LIMITS.mcpToolTimeoutMs,
        resetTimeoutOnProgress: true
      }
    )
    // 修复（P1）：用纯函数标准化 content 多类型块与 structuredContent，保留图片/资源链接与文本
    const normalized = normalizeMcpResult(result)
    // 提取标准化后的文本、图片、资源链接与主载荷
    const { texts, media, resourceLinks } = normalized
    // 主载荷优先 structuredContent/文本/媒体摘要；三者皆无时兜底原始结果，避免丢失信息
    const data = normalized.data !== undefined ? normalized.data : result
    // 工具标记 isError 时返回失败结构，同时保留已解析的媒体/资源元数据
    if (result.isError) {
      // 错误文案优先使用文本块
      const message = texts.length > 0 ? texts.join('\n') : 'MCP 工具返回错误'
      // 返回失败结构
      return {
        ok: false,
        error: { code: 'MCP_TOOL_ERROR', message },
        data,
        ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
        ...(media.length > 0 ? { media } : {}),
        ...(resourceLinks.length > 0 ? { resourceLinks } : {})
      }
    }
    // 正常返回：保留结构化内容与多类型内容块
    return {
      ok: true,
      data,
      ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
      ...(media.length > 0 ? { media } : {}),
      ...(resourceLinks.length > 0 ? { resourceLinks } : {})
    }
  }

  /** 阶段 74：收到 401 后刷新凭证（云端会话单飞续期 / OAuth 强制刷新），返回是否可重连重试。 */
  private async recoverAuthAfterUnauthorized(
    config: McpServerConfig,
    failedEntry: ConnectionEntry | null
  ): Promise<boolean> {
    // 识别连接鉴权类型
    const kind = detectAuthKind(config)
    // 只关闭本次失败对应的旧连接，避免并发请求刚重建的新连接被误关
    if (failedEntry) await this.closeIfCurrent(config.id, failedEntry)
    // 云端占位符模式：用建连时的旧令牌触发单飞续期，其他请求已续期时直接复用新会话
    if (kind === 'cloud') {
      // 强制续期一次（会话失效时由会话层清理并通知渲染层）
      const renewed = await forceRefreshSession(failedEntry?.cloudToken)
      // 拿到新访问令牌才允许重连重试
      return Boolean(renewed?.accessToken)
    }
    // OAuth 模式：服务端 401 说明令牌可能被提前吊销，需跳过本地过期时间判断强制刷新
    if (kind === 'oauth') {
      try {
        // 读当前登录会话获取租户/用户作用域（OAuth 凭证按账号隔离）
        const session = readSession()
        // 未登录或缺少作用域无法读取 OAuth 凭证
        if (!session?.tenantId || !session?.userId) return false
        // 打开当前租户本地库
        const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
        // 强制刷新 OAuth 令牌（第 6 个参数 forceRefresh=true）
        const result = await getOAuthToken(
          db,
          { tenantId: session.tenantId, userId: session.userId },
          config.id,
          config.oauth,
          fetch,
          true
        )
        // 只有刷新成功拿到有效令牌才允许重连重试
        return result.status === 'valid'
      } catch {
        // 刷新异常按失败处理，把原始 401 抛回调用方
        return false
      }
    }
    // 静态配置没有自动续期来源
    return false
  }

  /** 阶段 74：仅当连接池里仍是被本次失败使用的旧连接时才关闭，避免误关并发重连好的新连接。 */
  private async closeIfCurrent(serverId: string, expected: ConnectionEntry): Promise<void> {
    // 连接池已换成别的连接（并发重连成功）时不关闭
    if (this.connections.get(serverId) !== expected) return
    // 关闭旧连接并清错误
    await this.close(serverId)
  }

  /** 测试一个临时配置（不写入连接池），返回连接结果与工具列表。 */
  async test(config: McpServerConfig): Promise<McpTestResult> {
    // 临时客户端
    const client = new Client({ name: 'fang-agent-desktop-test', version: '0.1.0' }, { capabilities: {} })
    // 临时传输
    let transport: Transport | null = null
    try {
      // 阶段 74：统一注入 OAuth 与当前有效云端登录令牌（过期自动续期）
      const prepared = await prepareConnectionConfig(config)
      // 创建传输，测试连接使用本次解析出的最新令牌
      transport = createTransport(prepared.config)
      // 连接并带超时
      await withTimeout(client.connect(transport), DEFAULT_TIMEOUT_MS, '连接 MCP 服务')
      // 拉取工具列表
      const listed = await withTimeout(client.listTools(), DEFAULT_TIMEOUT_MS, '获取 MCP 工具列表')
      // 归一化工具
      const tools = (listed.tools ?? []).map((item) =>
        normalizeTool(
          {
            name: item.name,
            description: item.description,
            inputSchema: item.inputSchema,
            annotations: item.annotations
          },
          config.id
        )
      )
      // 读取服务端信息
      const serverInfo = client.getServerVersion()
      // 返回成功结果
      return {
        ok: true,
        message: `连接成功，发现 ${tools.length} 个工具`,
        tools,
        serverInfo: {
          name: serverInfo?.name ?? config.name,
          version: serverInfo?.version ?? ''
        }
      }
    } catch (error) {
      // 返回失败信息
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error)
      }
    } finally {
      // 无论成功失败都关闭临时客户端
      try {
        await client.close()
      } catch {
        // 关闭失败忽略
      }
    }
  }

  /** 测试已保存配置：真实重连并缓存连接，让成功状态点变绿、失败状态点变红并保留错误信息。 */
  async testSaved(config: McpServerConfig): Promise<McpTestResult> {
    // 先关闭旧连接与旧错误，确保本次点击是重新建立连接而不是复用可能失效的缓存
    await this.close(config.id)
    try {
      // 走正常连接池建立连接（内部会拉取工具列表，并在成功后清除旧错误）
      const entry = await this.connect(config)
      // 读取服务端返回的版本信息
      const serverInfo = entry.client.getServerVersion()
      // 组装测试成功结果
      const result: McpTestResult = {
        ok: true,
        message: `连接成功，发现 ${entry.tools.length} 个工具`,
        tools: entry.tools,
        serverInfo: {
          name: serverInfo?.name ?? config.name,
          version: serverInfo?.version ?? ''
        }
      }
      // 未启用的配置只做临时测试，不保留常驻连接与子进程；状态点保持未启用样式
      if (!config.enabled) await this.close(config.id)
      // 返回测试结果
      return result
    } catch (error) {
      // connect 已把错误写入 errors，列表刷新后状态点显示为红色并展示具体错误
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }

  /** 关闭指定配置的连接并清理状态。 */
  async close(serverId: string): Promise<void> {
    // 取出连接条目
    const entry = this.connections.get(serverId)
    // 从连接池移除
    this.connections.delete(serverId)
    this.errors.delete(serverId)
    // 没连接就直接返回
    if (!entry) return
    // 关闭客户端
    try {
      await entry.client.close()
    } catch {
      // 关闭失败忽略，避免影响调用方
    }
  }

  /** 关闭全部连接，应用退出或切换账号时调用。 */
  async closeAll(): Promise<void> {
    // 拷贝所有 ID 后逐个关闭
    const ids = Array.from(this.connections.keys())
    // 逐个关闭
    for (const id of ids) await this.close(id)
  }
}

/** 全局单例：主进程内共享一份 MCP 连接池。 */
export const mcpManager = new McpManager()