import { app, ipcMain, shell } from 'electron'
import { join } from 'node:path'
import type {
  McpServerInput,
  McpServerView,
  McpTestResult,
  McpToolView,
  McpTransportKind,
  McpTrustLevel
} from '@shared/models'
import { readSession } from '../auth/session-store'
import { openDatabase } from '../local-db/client'
import {
  addMarketAudit,
  deleteMcpConfig,
  getMcpConfig,
  getMcpConfigCreatedAt,
  listMcpConfigs,
  saveMcpConfig,
  toMcpServerView,
  toggleMcpConfig
} from '../local-db/repositories'
import { mcpManager } from '../mcp/manager'
import { deleteOAuthTokens, loadOAuthTokens, saveOAuthTokens, startOAuthFlow } from '../mcp/oauth'
import type { McpServerConfig } from '../mcp/transports'
import { parseMcpServersPayload } from '../market/mcp-json'
import { cleanupRemovedOfficialInstalls } from '../market/official-cleanup'

/** 取当前登录账号与租户作用域；未登录返回 null。 */
function currentScope(): { tenantId: string; userId: string } | null {
  // 读本地会话
  const session = readSession()
  // 未登录直接返回空
  if (!session) return null
  // 返回作用域
  return { tenantId: session.tenantId, userId: session.userId }
}

/** 打开当前登录租户的本地库；未登录返回 null。 */
function currentDb(): { db: ReturnType<typeof openDatabase>; scope: { tenantId: string; userId: string } } | null {
  // 取作用域
  const scope = currentScope()
  // 未登录
  if (!scope) return null
  // 打开当前租户库
  const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: scope.tenantId })
  // 返回库和作用域
  return { db, scope }
}

/** 校验协议枚举。 */
function parseTransport(value: unknown): McpTransportKind {
  // 新版远程标准
  if (value === 'streamable-http' || value === 'http') return 'streamable-http'
  // 旧版兼容
  if (value === 'sse') return 'sse'
  // 默认 stdio
  return 'stdio'
}

/** 校验信任等级枚举。 */
function parseTrust(value: unknown): McpTrustLevel {
  // 官方
  if (value === 'official') return 'official'
  // 审核第三方
  if (value === 'verified') return 'verified'
  // 社区
  return 'community'
}

/** 把 IPC 传来的未知 payload 收敛成 McpServerInput。 */
function parseInput(payload: unknown): McpServerInput {
  // 必须是对象
  const data = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
  // 参数数组只保留字符串
  const args = Array.isArray(data.args)
    ? data.args.filter((item): item is string => typeof item === 'string')
    : []
  // 环境变量对象只保留字符串值
  const env =
    data.env && typeof data.env === 'object' && !Array.isArray(data.env)
      ? Object.fromEntries(
          Object.entries(data.env as Record<string, unknown>).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string'
          )
        )
      : undefined
  // 请求头同理
  const headers =
    data.headers && typeof data.headers === 'object' && !Array.isArray(data.headers)
      ? Object.fromEntries(
          Object.entries(data.headers as Record<string, unknown>).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string'
          )
        )
      : undefined
  // 阶段 20F：解析 OAuth 设置（enabled 为 false 时忽略其余字段）
  const oauthRaw = (data.oauth && typeof data.oauth === 'object' ? data.oauth : {}) as Record<string, unknown>
  const oauthEnabled = oauthRaw.enabled === true
  const oauth = oauthEnabled
    ? {
        enabled: true,
        authorizeUrl: typeof oauthRaw.authorizeUrl === 'string' ? oauthRaw.authorizeUrl : '',
        tokenUrl: typeof oauthRaw.tokenUrl === 'string' ? oauthRaw.tokenUrl : '',
        clientId: typeof oauthRaw.clientId === 'string' ? oauthRaw.clientId : '',
        clientSecret: typeof oauthRaw.clientSecret === 'string' ? oauthRaw.clientSecret : '',
        scopes: typeof oauthRaw.scopes === 'string' ? oauthRaw.scopes : '',
        callbackPort: typeof oauthRaw.callbackPort === 'number' ? oauthRaw.callbackPort : 0
      }
    : undefined
  // 组装输入
  return {
    id: typeof data.id === 'string' ? data.id : undefined,
    name: typeof data.name === 'string' ? data.name : '',
    transport: parseTransport(data.transport),
    command: typeof data.command === 'string' ? data.command : '',
    args,
    env,
    cwd: typeof data.cwd === 'string' ? data.cwd : '',
    url: typeof data.url === 'string' ? data.url : '',
    headers,
    enabled: data.enabled === true,
    trustLevel: parseTrust(data.trustLevel),
    source: typeof data.source === 'string' ? data.source : 'manual',
    version: typeof data.version === 'string' ? data.version : '',
    oauth
  }
}

/** 给配置补充创建时间并转成渲染层视图。 */
function buildView(config: McpServerConfig, createdAt: string): McpServerView {
  // 连接中或已连接显示 connected
  const status = mcpManager.isConnected(config.id)
    ? 'connected'
    : mcpManager.getError(config.id)
      ? 'error'
      : 'disconnected'
  // 转视图并附带状态
  return toMcpServerView(config, {
    createdAt,
    status,
    statusMessage: mcpManager.getError(config.id)
  })
}

/** 把粘贴的第三方 mcpServers JSON 解析成配置输入列表（统一复用市场解析器）。 */
function parseImportPayload(payload: unknown): McpServerInput[] {
  // 复用阶段 5G 的统一解析，兼容 mcpServers / servers / 单服务对象
  return parseMcpServersPayload(payload)
}

/** 注册 MCP 管理相关 IPC：列表、保存、导入、测试、工具列表、启停、删除。 */
export function registerMcpIpc(): void {
  // 列出当前账号的 MCP 配置
  ipcMain.handle('mcp:list', async (): Promise<McpServerView[]> => {
    // 鉴权
    const ctx = currentDb()
    // 未登录返回空列表
    if (!ctx) return []
    // 自动清理云端已删除官方条目的本机 MCP 副本（云端异常时静默跳过，不阻断列表）
    await cleanupRemovedOfficialInstalls(ctx.db, ctx.scope, app.getPath('userData'))
    // 查询配置
    const configs = listMcpConfigs(ctx.db, ctx.scope)
    // 逐条转视图
    return configs.map((config) =>
      buildView(config, getMcpConfigCreatedAt(ctx.db, { ...ctx.scope, id: config.id }))
    )
  })

  // 新增或编辑 MCP 配置
  ipcMain.handle('mcp:save', (_event, payload: unknown) => {
    // 鉴权
    const ctx = currentDb()
    // 未登录
    if (!ctx) return { ok: false, message: '请先登录后再管理 MCP' }
    try {
      // 解析入参
      const input = parseInput(payload)
      // 如果编辑已有配置且通信字段发生变化，关闭旧连接
      if (input.id) void mcpManager.close(input.id)
      // 保存
      const saved = saveMcpConfig(ctx.db, ctx.scope, input)
      // 返回视图
      const view = buildView(saved, getMcpConfigCreatedAt(ctx.db, { ...ctx.scope, id: saved.id }))
      // 社区来源强制未启用，给出提示
      return {
        ok: true,
        server: view,
        message:
          saved.trustLevel === 'community' && !saved.enabled
            ? '已保存。社区来源默认不启用，请确认权限后手动开启。'
            : '已保存'
      }
    } catch (error) {
      // 错误转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '保存 MCP 失败' }
    }
  })

  // 从粘贴的 mcpServers JSON 导入（第三方社区来源，默认不启用）
  ipcMain.handle('mcp:import', (_event, payload: unknown) => {
    // 鉴权
    const ctx = currentDb()
    // 未登录
    if (!ctx) return { ok: false, message: '请先登录后再导入 MCP', imported: [], failed: [] }
    try {
      // 解析出所有配置
      const inputs = parseImportPayload(payload)
      // 成功列表
      const imported: McpServerView[] = []
      // 失败列表
      const failed: Array<{ name: string; message: string }> = []
      // 逐条保存
      for (const input of inputs) {
        try {
          // 保存配置
          const saved = saveMcpConfig(ctx.db, ctx.scope, input)
          // 记录成功视图
          imported.push(buildView(saved, getMcpConfigCreatedAt(ctx.db, { ...ctx.scope, id: saved.id })))
        } catch (error) {
          // 单条失败不影响其他配置
          failed.push({
            name: input.name,
            message: error instanceof Error ? error.message : '保存失败'
          })
        }
      }
      // 返回导入结果
      return {
        ok: imported.length > 0,
        message: `已导入 ${imported.length} 个 MCP，默认未启用；请逐项确认权限后手动开启`,
        imported,
        failed
      }
    } catch (error) {
      // 整体解析失败
      return {
        ok: false,
        message: error instanceof Error ? error.message : '导入内容解析失败',
        imported: [],
        failed: []
      }
    }
  })

  // 测试连接：支持传已有 id，或直接传未保存的配置
  ipcMain.handle('mcp:test', async (_event, payload: unknown): Promise<McpTestResult> => {
    // 鉴权
    const ctx = currentDb()
    // 未登录
    if (!ctx) return { ok: false, message: '请先登录后再测试 MCP' }
    try {
      // 取 payload 里的 id
      const id = (payload as { id?: unknown })?.id
      // 测试配置
      let config: McpServerConfig | null = null
      if (typeof id === 'string' && id) {
        // 按 id 取已保存配置，同时校验归属
        config = getMcpConfig(ctx.db, { ...ctx.scope, id })
        // 不存在或越权
        if (!config) return { ok: false, message: 'MCP 配置不存在或无权访问' }
        // 已保存配置：真实重连并写入连接池/错误状态，保证列表状态点与测试结果一致
        return await mcpManager.testSaved(config)
      }
      // 临时配置：未保存也能先测试连接
      const input = parseInput(payload)
      // 临时 ID
      config = { ...input, id: 'test-connection' }
      // 基本校验
      if (config.transport === 'stdio' && !config.command?.trim()) {
        return { ok: false, message: 'stdio 模式必须填写启动命令' }
      }
      // 远程必须填 URL
      if (config.transport !== 'stdio' && !config.url?.trim()) {
        return { ok: false, message: '远程模式必须填写 URL' }
      }
      // 调管理器测试临时配置（不写入连接池）
      return await mcpManager.test(config)
    } catch (error) {
      // 异常转失败结果
      return { ok: false, message: error instanceof Error ? error.message : '测试 MCP 失败' }
    }
  })

  // 获取某个配置的工具列表
  ipcMain.handle('mcp:listTools', async (_event, id: string): Promise<{ ok: boolean; tools: McpToolView[]; message?: string }> => {
    // 鉴权
    const ctx = currentDb()
    // 未登录
    if (!ctx) return { ok: false, tools: [], message: '请先登录后再查看 MCP 工具' }
    // 取配置
    const config = getMcpConfig(ctx.db, { ...ctx.scope, id })
    // 不存在或越权
    if (!config) return { ok: false, tools: [], message: 'MCP 配置不存在或无权访问' }
    try {
      // 连接并拉取工具
      const tools = await mcpManager.listTools(config)
      // 转工具视图
      return {
        ok: true,
        tools: tools.map((item) => ({
          name: item.name,
          description: item.description,
          inputSchema: item.inputSchema,
          serverId: item.serverId,
          annotations: item.annotations
        }))
      }
    } catch (error) {
      // 连接失败
      return { ok: false, tools: [], message: error instanceof Error ? error.message : '获取工具列表失败' }
    }
  })

  // 启停某个 MCP 配置
  ipcMain.handle('mcp:toggle', async (_event, payload: { id?: string; enabled?: boolean; confirmed?: boolean }) => {
    // 鉴权
    const ctx = currentDb()
    // 未登录
    if (!ctx) return { ok: false, message: '请先登录后再操作 MCP' }
    // 校验入参
    if (!payload?.id) return { ok: false, message: '缺少 MCP ID' }
    // 先查原配置，用于社区来源启用确认与审计
    const existing = getMcpConfig(ctx.db, { ...ctx.scope, id: payload.id })
    // 不存在或越权
    if (!existing) return { ok: false, message: 'MCP 配置不存在或无权访问' }
    // 社区来源启用前必须确认权限预览
    if (payload.enabled === true && existing.trustLevel === 'community' && payload.confirmed !== true) {
      return { ok: false, message: '社区来源需先确认权限预览后再启用' }
    }
    // 更新启用状态
    const changed = toggleMcpConfig(ctx.db, { ...ctx.scope, id: payload.id }, payload.enabled === true)
    // 更新失败
    if (!changed) return { ok: false, message: 'MCP 配置不存在或无权访问' }
    // 记录启停审计，便于追溯社区来源的确认动作
    addMarketAudit(ctx.db, ctx.scope, {
      itemType: 'mcp',
      itemId: existing.id,
      name: existing.name,
      version: existing.version ?? '',
      source: existing.source ?? 'manual',
      trustLevel: existing.trustLevel ?? 'community',
      action: payload.enabled === true ? 'enable' : 'disable',
      decision: payload.enabled === true && existing.trustLevel === 'community' ? 'confirmed' : 'allowed',
      detail: payload.enabled === true ? '手动启用 MCP 配置' : '手动停用 MCP 配置'
    })
    // 停用时关闭已有连接，启用时延迟到首次调用自动连接
    if (payload.enabled !== true) await mcpManager.close(payload.id)
    // 返回成功
    return { ok: true, message: payload.enabled === true ? '已启用' : '已停用' }
  })

  // 删除某个 MCP 配置
  ipcMain.handle('mcp:delete', async (_event, id: string) => {
    // 鉴权
    const ctx = currentDb()
    // 未登录
    if (!ctx) return { ok: false, message: '请先登录后再删除 MCP' }
    // 删除前先查原配置，用于审计
    const existing = getMcpConfig(ctx.db, { ...ctx.scope, id })
    // 先关闭连接
    await mcpManager.close(id)
    // 删除记录
    const removed = deleteMcpConfig(ctx.db, { ...ctx.scope, id })
    // 不存在或越权
    if (!removed) return { ok: false, message: 'MCP 配置不存在或无权访问' }
    // 阶段 20F：连带清理该连接的 OAuth 凭证
    deleteOAuthTokens(ctx.db, ctx.scope, id)
    // 写删除审计
    if (existing) {
      addMarketAudit(ctx.db, ctx.scope, {
        itemType: 'mcp',
        itemId: existing.id,
        name: existing.name,
        version: existing.version ?? '',
        source: existing.source ?? 'manual',
        trustLevel: existing.trustLevel ?? 'community',
        action: 'remove',
        decision: 'allowed',
        detail: '删除 MCP 配置'
      })
    }
    // 返回成功
    return { ok: true, message: '已删除' }
  })

  // 阶段 20F：启动浏览器 OAuth 授权流程（code + PKCE 回环回调）
  ipcMain.handle('mcp:oauth-start', async (_event, id: string) => {
    // 鉴权
    const ctx = currentDb()
    // 未登录
    if (!ctx) return { ok: false, message: '请先登录后再授权 MCP' }
    // 取配置并校验归属
    const config = getMcpConfig(ctx.db, { ...ctx.scope, id })
    // 不存在或越权
    if (!config) return { ok: false, message: 'MCP 配置不存在或无权访问' }
    // 未启用 OAuth
    if (!config.oauth?.enabled) return { ok: false, message: '该 MCP 未启用 OAuth 授权' }
    try {
      // 启动授权流程
      return await startOAuthFlow(config.oauth, config.id, {
        openExternal: (url) => shell.openExternal(url),
        save: (tokens) => saveOAuthTokens(ctx.db, ctx.scope, config.id, tokens),
        callbackPort: config.oauth?.callbackPort ?? 0
      })
    } catch (error) {
      // 异常转可读结果
      return { ok: false, message: error instanceof Error ? error.message : 'OAuth 授权失败' }
    }
  })

  // 阶段 20F：查询 OAuth 凭证状态（渲染层展示授权/过期状态）
  ipcMain.handle('mcp:oauth-status', async (_event, id: string) => {
    // 鉴权
    const ctx = currentDb()
    // 未登录
    if (!ctx) return { status: 'missing' }
    // 取配置
    const config = getMcpConfig(ctx.db, { ...ctx.scope, id })
    // 不存在或未启用 OAuth
    if (!config?.oauth?.enabled) return { status: 'missing' }
    // 查凭证状态（不触发网络刷新）
    const stored = loadOAuthTokens(ctx.db, ctx.scope, id)
    // 无凭证
    if (!stored) return { status: 'missing' }
    // 有效
    if (stored.expiresAt > Date.now()) return { status: 'valid' }
    // 过期（刷新交给连接时自动处理）
    return { status: 'expired' }
  })

  // 阶段 20F：撤销 OAuth 凭证
  ipcMain.handle('mcp:oauth-revoke', async (_event, id: string) => {
    // 鉴权
    const ctx = currentDb()
    // 未登录
    if (!ctx) return { ok: false, message: '请先登录后再操作' }
    // 关闭旧连接避免带旧令牌继续使用
    await mcpManager.close(id)
    // 删除凭证
    deleteOAuthTokens(ctx.db, ctx.scope, id)
    // 返回成功
    return { ok: true, message: '已撤销授权，下次连接需重新授权' }
  })
}