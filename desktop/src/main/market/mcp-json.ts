/**
 * mcpServers JSON 解析（阶段 5G）：
 * 兼容 Claude/Cursor 风格 { mcpServers: { name: {...} } }、{ servers: {...} } 与单个服务对象。
 * 解析结果统一为社区来源、默认不启用，供旧「导入 JSON」与市场在线导入共用（单一事实来源）。
 */
import type { McpServerInput, McpTransportKind } from '@shared/models'

/** 单个 MCP 在配置文档里的可选展示元信息（官方上传与权限预览共用同一套解析结果）。 */
export interface McpServerDocumentMeta {
  /** 描述 */
  description?: string
  /** 发布者 */
  publisher?: string
  /** 版本号 */
  version?: string
  /** 工具名列表 */
  tools?: string[]
}

/** mcpServers 文档解析结果：输入配置与按名称索引的展示元信息。 */
export interface ParsedMcpServersDocument {
  /** 解析出的 MCP 配置列表 */
  inputs: McpServerInput[]
  /** 按服务名索引的展示元信息 */
  metaByName: Record<string, McpServerDocumentMeta>
}

/** 把粘贴/下载的 mcpServers JSON 文本解析成输入配置与展示元信息。 */
export function parseMcpServersDocument(text: string): ParsedMcpServersDocument {
  // 去掉首尾空白
  const trimmed = text.trim()
  // 空文本直接报错
  if (!trimmed) throw new Error('导入内容不能为空')
  // 解析 JSON
  let parsed: unknown
  try {
    // 执行 JSON.parse
    parsed = JSON.parse(trimmed)
  } catch {
    // 解析失败给可读提示
    throw new Error('mcpServers 配置不是合法 JSON')
  }
  // 根节点必须是对象
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('导入内容必须是 JSON 对象')
  }
  // 根节点字段
  const root = parsed as Record<string, unknown>
  // 找到 servers 映射：优先 mcpServers，其次 servers，最后把根对象当单个服务
  let servers: Record<string, unknown>
  // 判断 mcpServers
  if (root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)) {
    // 使用 mcpServers 映射
    servers = root.mcpServers as Record<string, unknown>
  } else if (root.servers && typeof root.servers === 'object' && !Array.isArray(root.servers)) {
    // 兼容 servers 映射
    servers = root.servers as Record<string, unknown>
  } else {
    // 单个服务对象，名称用 imported
    servers = { imported: root }
  }
  // 结果列表
  const inputs: McpServerInput[] = []
  // 元信息表：按服务名索引，官方上传与预览共用
  const metaByName: Record<string, McpServerDocumentMeta> = {}
  // 逐个服务转换
  for (const [rawName, rawConfig] of Object.entries(servers)) {
    // 单条必须是对象
    if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) continue
    // 单条配置
    const item = rawConfig as Record<string, unknown>
    // 名称去空白，空名称跳过
    const name = rawName.trim()
    // 没有名字跳过
    if (!name) continue
    // 远程地址
    const url = typeof item.url === 'string' ? item.url.trim() : ''
    // 声明协议：type 或 transport
    const declared =
      typeof item.type === 'string' ? item.type : typeof item.transport === 'string' ? item.transport : ''
    // 有 URL 按远程协议，没 URL 按 stdio
    const transport: McpTransportKind = url
      ? declared === 'sse'
        ? 'sse'
        : 'streamable-http'
      : 'stdio'
    // 参数数组只保留字符串
    const args = Array.isArray(item.args)
      ? item.args.filter((arg): arg is string => typeof arg === 'string')
      : []
    // 环境变量只保留字符串值
    const env =
      item.env && typeof item.env === 'object' && !Array.isArray(item.env)
        ? Object.fromEntries(
            Object.entries(item.env as Record<string, unknown>).filter(
              (entry): entry is [string, string] => typeof entry[1] === 'string'
            )
          )
        : undefined
    // 请求头只保留字符串值
    const headers =
      item.headers && typeof item.headers === 'object' && !Array.isArray(item.headers)
        ? Object.fromEntries(
            Object.entries(item.headers as Record<string, unknown>).filter(
              (entry): entry is [string, string] => typeof entry[1] === 'string'
            )
          )
        : undefined
    // 版本号：兼容字符串扩展字段
    const version = typeof item.version === 'string' ? item.version.trim() : ''
    // 描述与发布者：只取字符串并去空白
    const description = typeof item.description === 'string' ? item.description.trim() : ''
    const publisher = typeof item.publisher === 'string' ? item.publisher.trim() : ''
    // 工具名数组：只保留非空字符串
    const tools = Array.isArray(item.tools)
      ? item.tools
          .filter((entry): entry is string => typeof entry === 'string')
          .map((entry) => entry.trim())
          .filter(Boolean)
      : []
    // 记录展示元信息（未提供的字段留空，避免预览与官方上传各写一套解析）
    metaByName[name] = {
      description: description || undefined,
      publisher: publisher || undefined,
      version: version || undefined,
      tools: tools.length > 0 ? tools : undefined
    }
    // 社区来源默认不启用
    inputs.push({
      name,
      transport,
      command: typeof item.command === 'string' ? item.command : '',
      args,
      env,
      cwd: typeof item.cwd === 'string' ? item.cwd : '',
      url,
      headers,
      enabled: false,
      trustLevel: 'community',
      source: 'import',
      version
    })
  }
  // 至少解析出一条
  if (inputs.length === 0) throw new Error('没有解析到可导入的 MCP 配置')
  // 返回配置与元信息
  return { inputs, metaByName }
}

/** 把 mcpServers JSON 文本解析成输入配置列表（旧调用方保持不变）。 */
export function parseMcpServersJson(text: string): McpServerInput[] {
  // 复用统一文档解析器，只返回配置列表
  return parseMcpServersDocument(text).inputs
}

/** 兼容旧 IPC 入参：接受字符串或 { json } 对象。 */
export function parseMcpServersPayload(payload: unknown): McpServerInput[] {
  // 字符串直接作为 JSON 文本
  if (typeof payload === 'string') return parseMcpServersJson(payload)
  // 对象取 json 字段
  const text = typeof (payload as { json?: unknown })?.json === 'string' ? (payload as { json: string }).json : ''
  // 走统一解析
  return parseMcpServersJson(text)
}