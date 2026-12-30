import type { McpToolAnnotations, McpTransportKind, McpTrustLevel } from '@shared/models'

/**
 * MCP 传输协议类型：
 * - stdio：本地子进程，主线版本默认方案之一
 * - streamable-http：新版远程标准，主线版本默认方案之一
 * - sse：旧版 HTTP+SSE，仅用于兼容历史第三方 MCP
 */
export type McpTransportType = McpTransportKind

/** 主进程内部使用的完整 MCP 配置（含解密后的密钥，只用于连接，不传给渲染层）。 */
export interface McpServerConfig {
  /** 配置 ID。 */
  id: string
  /** 显示名称。 */
  name: string
  /** 传输协议。 */
  transport: McpTransportType
  /** stdio 可执行命令。 */
  command?: string
  /** stdio 启动参数。 */
  args?: string[]
  /** stdio 环境变量（已解密）。 */
  env?: Record<string, string>
  /** stdio 工作目录。 */
  cwd?: string
  /** 远程端点地址。 */
  url?: string
  /** 远程请求头（已解密）。 */
  headers?: Record<string, string>
  /** 是否启用。 */
  enabled?: boolean
  /** 信任等级。 */
  trustLevel?: McpTrustLevel
  /** 来源标识。 */
  source?: string
  /** 版本号。 */
  version?: string
  /** 阶段 25：来源官方市场条目 ID（用于订阅校验与计次），非市场来源为空。 */
  marketItemId?: string
  /** 允许调用的工具白名单；为空表示不过滤。 */
  enabledTools?: string[]
  /** 阶段 20F：OAuth 2.1 授权码 + PKCE 设置；未配置走静态 header/env。 */
  oauth?: McpOAuthSettings
}

/** MCP 工具信息（含风险注解）。 */
export interface McpToolInfo {
  /** 工具原始名称。 */
  name: string
  /** 工具描述。 */
  description: string
  /** 输入 JSON Schema。 */
  inputSchema: unknown
  /** 所属 MCP 配置 ID。 */
  serverId: string
  /** 风险注解，用于权限门控。 */
  annotations?: McpToolAnnotations
}

/**
 * 阶段 20F：MCP OAuth 2.1 授权码 + PKCE 连接器设置（对齐 Claude Code 插件 OAuth）。
 * 端点由用户从第三方服务开发者后台复制粘贴（端点直配，与 20E SSO 同策略），
 * 不依赖 RFC 9728/8414 动态 discovery——discovery 作为后续差距项。
 */
export interface McpOAuthSettings {
  /** 是否启用 OAuth 授权（开启后优先注入 OAuth 令牌而非静态 header）。 */
  enabled: boolean
  /** 授权端点（浏览器跳转）。 */
  authorizeUrl: string
  /** 令牌端点（code 换 token / refresh）。 */
  tokenUrl: string
  /** 客户端 ID。 */
  clientId: string
  /** 客户端密钥（机密客户端可选，加密存储）。 */
  clientSecret?: string
  /** 授权 scope，空格分隔。 */
  scopes: string
  /** 固定回调端口；0 或省略表示随机端口（默认，兼容未预注册回调的服务器）。 */
  callbackPort?: number
}