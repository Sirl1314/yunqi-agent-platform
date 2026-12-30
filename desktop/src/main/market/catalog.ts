/**
 * 市场目录解析与归一化（阶段 5G）：
 * 官方目录与第三方远程目录使用同一套校验逻辑，统一输出 MarketItem。
 * 外部来源无论目录声明什么信任等级，都统一降级为 community。
 */
import type {
  MarketInstallSpec,
  MarketItem,
  MarketItemType,
  MarketPermissionPreview,
  McpTransportKind,
  McpTrustLevel
} from '@shared/models'

/** 归一化上下文：决定来源标识与信任等级下限。 */
export interface CatalogNormalizeContext {
  // 来源适配器 ID
  source: string
  // 来源显示名
  sourceName: string
  // 目录地址（条目未写 sourceUrl 时回退）
  sourceUrl: string
  // 强制信任等级（远程来源统一传 community）
  forceTrust?: McpTrustLevel
}

/** 把未知值收敛成字符串数组。 */
function toStringArray(value: unknown): string[] {
  // 数组时只保留非空字符串
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean)
  }
  // 其他类型返回空数组
  return []
}

/** 校验并收敛 MCP 传输协议。 */
function parseTransport(value: unknown): McpTransportKind | undefined {
  // 新版远程标准
  if (value === 'streamable-http' || value === 'http') return 'streamable-http'
  // 旧版远程兼容
  if (value === 'sse') return 'sse'
  // 本地 stdio
  if (value === 'stdio') return 'stdio'
  // 未声明返回 undefined
  return undefined
}

/** 校验并收敛信任等级。 */
function parseTrust(value: unknown): McpTrustLevel {
  // 官方
  if (value === 'official') return 'official'
  // 平台审核第三方
  if (value === 'verified') return 'verified'
  // 其余统一社区
  return 'community'
}

/** 构造权限预览：缺省字段补空数组，并按数组内容补齐摘要。 */
function normalizePermissions(raw: unknown, tools: string[]): MarketPermissionPreview {
  // 非对象按空对象处理
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  // 逐类读取权限数组
  const network = toStringArray(data.network)
  // 命令权限
  const commands = toStringArray(data.commands)
  // 文件权限
  const files = toStringArray(data.files)
  // 环境变量键名
  const envKeys = toStringArray(data.envKeys)
  // 请求头键名
  const headerKeys = toStringArray(data.headerKeys)
  // 工具列表优先取权限声明，否则复用条目 tools
  const permissionTools = toStringArray(data.tools)
  // 最终工具列表
  const finalTools = permissionTools.length > 0 ? permissionTools : tools
  // 摘要优先使用目录自带说明
  const summary = toStringArray(data.summary)
  // 目录没写摘要时按权限项自动生成
  if (summary.length === 0) {
    // 联网权限摘要
    if (network.length > 0) summary.push(`联网访问：${network.join('、')}`)
    // 命令权限摘要
    if (commands.length > 0) summary.push(`允许执行命令：${commands.join('、')}`)
    // 文件权限摘要
    if (files.length > 0) summary.push(`文件访问范围：${files.join('、')}`)
    // 环境变量摘要
    if (envKeys.length > 0) summary.push(`需要环境变量：${envKeys.join('、')}`)
    // 请求头摘要
    if (headerKeys.length > 0) summary.push(`需要请求头：${headerKeys.join('、')}`)
    // 工具摘要
    if (finalTools.length > 0) summary.push(`包含工具：${finalTools.join('、')}`)
  }
  // 返回统一权限结构
  return { network, commands, files, envKeys, headerKeys, tools: finalTools, summary }
}

/** 归一化安装规格，剔除未知字段与敏感值。 */
function normalizeInstallSpec(raw: unknown, fallbackTransport?: McpTransportKind): MarketInstallSpec {
  // 非对象按空对象处理
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  // 组装安装规格
  const spec: MarketInstallSpec = {}
  // 传输协议优先取 installSpec，其次条目级 transport
  const transport = parseTransport(data.transport) ?? fallbackTransport
  // 存在才写入
  if (transport) spec.transport = transport
  // stdio 启动命令
  if (typeof data.command === 'string' && data.command.trim()) spec.command = data.command.trim()
  // stdio 启动参数
  if (Array.isArray(data.args)) spec.args = toStringArray(data.args)
  // 环境变量键名
  if (Array.isArray(data.envKeys)) spec.envKeys = toStringArray(data.envKeys)
  // 远程 MCP 地址
  if (typeof data.url === 'string' && data.url.trim()) spec.url = data.url.trim()
  // 请求头键名
  if (Array.isArray(data.headerKeys)) spec.headerKeys = toStringArray(data.headerKeys)
  // 返回规格
  return spec
}

/**
 * 归一化单条市场条目。
 * 校验失败时抛错，由调用方决定跳过该条还是整体失败。
 */
export function normalizeMarketItem(raw: unknown, context: CatalogNormalizeContext): MarketItem {
  // 条目必须是对象
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('市场条目必须是对象')
  // 读取原始字段
  const data = raw as Record<string, unknown>
  // 类型只接受 mcp 或 skill
  const type: MarketItemType = data.type === 'skill' ? 'skill' : 'mcp'
  // 名称必填
  const name = typeof data.name === 'string' ? data.name.trim() : ''
  // 名称校验
  if (!name) throw new Error('市场条目缺少 name')
  // 条目 ID 优先取显式 id，否则由来源与名称拼出
  const id = typeof data.id === 'string' && data.id.trim() ? data.id.trim() : `${context.source}-${name}`
  // 工具名列表
  const tools = toStringArray(data.tools)
  // 条目级传输协议
  const transport = parseTransport(data.transport)
  // 安装规格
  const installSpec = normalizeInstallSpec(data.installSpec, transport)
  // 信任等级：外部来源强制社区
  const trustLevel = context.forceTrust ?? parseTrust(data.trustLevel)
  // 来源链接优先条目自己的，其次目录地址
  const sourceUrl = typeof data.sourceUrl === 'string' && data.sourceUrl.trim() ? data.sourceUrl.trim() : context.sourceUrl
  // 返回统一结构
  return {
    // 条目 ID
    id,
    // 来源适配器 ID
    source: context.source,
    // 来源显示名
    sourceName: context.sourceName,
    // 条目类型
    type,
    // 名称
    name,
    // 描述缺省为空
    description: typeof data.description === 'string' ? data.description.trim() : '',
    // 发布者缺省未知
    publisher: typeof data.publisher === 'string' && data.publisher.trim() ? data.publisher.trim() : '未知来源',
    // 版本缺省 1.0.0
    version: typeof data.version === 'string' && data.version.trim() ? data.version.trim() : '1.0.0',
    // MCP 传输协议
    transport: installSpec.transport ?? transport,
    // 安装规格
    installSpec,
    // 工具名列表
    tools,
    // 权限预览
    permissions: normalizePermissions(data.permissions, tools),
    // 信任等级
    trustLevel,
    // 来源链接
    sourceUrl,
    // 可选校验和
    checksum: typeof data.checksum === 'string' ? data.checksum : undefined,
    // 可选标签
    tags: toStringArray(data.tags)
  }
}

/** 从目录 JSON 文本解析出条目列表；格式不合法时抛出可读错误。 */
export function parseMarketCatalog(text: string, context: CatalogNormalizeContext): MarketItem[] {
  // JSON 解析
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('市场目录不是合法 JSON')
  }
  // 根节点必须是对象
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('市场目录必须是 JSON 对象')
  // 读取 items 数组
  const root = parsed as Record<string, unknown>
  // items 必须是数组
  if (!Array.isArray(root.items)) throw new Error('市场目录缺少 items 数组')
  // 逐条归一化
  const items: MarketItem[] = []
  // 遍历全部条目
  for (const raw of root.items) {
    try {
      // 归一化后加入列表
      items.push(normalizeMarketItem(raw, context))
    } catch {
      // 单条格式错误跳过，不影响其他条目
      continue
    }
  }
  // 至少返回一条可用条目
  return items
}

/** 按关键词与类型过滤市场条目。 */
export function filterMarketItems(
  items: MarketItem[],
  query: string,
  type?: MarketItemType | ''
): MarketItem[] {
  // 关键词统一小写去空白
  const keyword = query.trim().toLowerCase()
  // 过滤并返回
  return items.filter((item) => {
    // 类型过滤
    if (type && item.type !== type) return false
    // 无关键词时全部保留
    if (!keyword) return true
    // 拼接可搜索字段
    const haystack = [
      item.name,
      item.description,
      item.publisher,
      item.version,
      ...(item.tags ?? []),
      ...item.tools,
      ...item.permissions.summary
    ]
      .join(' ')
      .toLowerCase()
    // 模糊包含匹配
    return haystack.includes(keyword)
  })
}