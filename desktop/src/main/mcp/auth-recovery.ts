/**
 * 阶段 74：MCP 连接鉴权快照与 401 识别纯函数。
 * 背景：云端 MCP 与 OAuth MCP 的令牌会过期/轮换，若把令牌写死在长连接请求头里，
 * 过期后所有工具调用都会 401；这里集中提供鉴权类型识别、快照指纹与 401 错误识别，
 * 供 McpManager 在调用前主动重连、调用中收到 401 时单次续期重连，便于离线单测。
 */
import { createHash } from 'node:crypto'
import type { McpServerConfig } from './transports'
import { CLOUD_ACCESS_TOKEN_PLACEHOLDER } from './cloud-token'

/** MCP 连接的鉴权类型：cloud=平台云端令牌占位符，oauth=第三方 OAuth，none=静态配置无自动续期。 */
export type McpAuthKind = 'cloud' | 'oauth' | 'none'

/** 判断请求头中是否包含云端登录令牌占位符。 */
export function hasCloudTokenPlaceholder(headers: Record<string, string> | undefined): boolean {
  // 没有请求头直接返回 false
  if (!headers) return false
  // 任意请求头值包含占位符即需要注入平台登录令牌
  return Object.values(headers).some(
    (value) => typeof value === 'string' && value.includes(CLOUD_ACCESS_TOKEN_PLACEHOLDER)
  )
}

/** 识别 MCP 配置的鉴权类型：OAuth 优先，其次云端占位符，其余静态配置不自动续期。 */
export function detectAuthKind(config: McpServerConfig): McpAuthKind {
  // 启用 OAuth 时走 OAuth 令牌刷新链路
  if (config.oauth?.enabled) return 'oauth'
  // 请求头含平台令牌占位符时走云端会话续期链路
  if (hasCloudTokenPlaceholder(config.headers)) return 'cloud'
  // 静态请求头/环境变量（用户自填 API Key 等）没有统一续期来源
  return 'none'
}

/** 构造 MCP 连接鉴权快照指纹：对最终 headers 与环境变量稳定排序后做 SHA-256，令牌变化即指纹变化。 */
export function buildAuthFingerprint(config: Pick<McpServerConfig, 'headers' | 'env'>): string {
  // 请求头按键名排序，避免对象属性顺序不同导致误判
  const headers = Object.entries(config.headers ?? {}).sort(([left], [right]) => left.localeCompare(right))
  // 环境变量按键名排序，覆盖 stdio 注入的 OAuth 令牌场景
  const env = Object.entries(config.env ?? {}).sort(([left], [right]) => left.localeCompare(right))
  // 用哈希保存快照，不把真实令牌明文放进数据结构
  return createHash('sha256').update(JSON.stringify({ headers, env })).digest('hex')
}

/** 判断错误是否属于 HTTP 401 鉴权失败（MCP SDK StreamableHTTPError / SSE 错误 / 云端中文提示）。 */
export function isMcpAuthError(error: unknown): boolean {
  // 非对象错误无法判断状态码
  if (!error || typeof error !== 'object') return false
  // 读出常见状态字段，兼容 SDK 的 code 与自定义 status
  const candidate = error as { code?: unknown; status?: unknown; message?: unknown; cause?: unknown }
  // 数字状态码为 401 直接命中
  if (candidate.code === 401 || candidate.status === 401) return true
  // 被包装错误的 cause 递归判断，兼容连接层二次包装
  if (candidate.cause && isMcpAuthError(candidate.cause)) return true
  // 部分传输只把 401 写进文案，读取文案兜底识别
  const message = typeof candidate.message === 'string' ? candidate.message : String(error)
  // 覆盖云端 get_current_claims 中文提示、OAuth invalid_token、HTTP 401 等常见 401 文案
  return /Token\s*无效或过期|invalid[_\s-]?token|unauthori[sz]ed|HTTP\s*401|status(?:\s*code)?\s*\(?401\)?|\(401\)/i.test(
    message
  )
}