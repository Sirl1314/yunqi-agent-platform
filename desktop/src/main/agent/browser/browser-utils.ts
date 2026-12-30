/**
 * 内置浏览器纯函数工具（阶段 17A）：
 * - URL 规范化、下载文件名清洗与重名去重、等待/重试参数收敛；
 * - 不依赖 Electron，便于在 Node 单元测试中直接验证。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'

/** 校验并规范化可访问 URL，只允许 http/https。 */
export function normalizeBrowserUrl(input: string): string {
  // 去首尾空白并兼容非字符串输入
  const raw = (typeof input === 'string' ? input : '').trim()
  // 空值直接拒绝
  if (!raw) throw new Error('缺少 url 参数')
  // 未写协议时默认补 https://
  const withProtocol = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) ? raw : `https://${raw}`
  // 解析 URL
  let parsed: URL
  try {
    // 使用标准 URL 解析器校验
    parsed = new URL(withProtocol)
  } catch {
    // 解析失败给出可读错误
    throw new Error(`URL 格式不合法：${raw}`)
  }
  // 只允许 http/https，禁止 file/javascript/data 等本地协议
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('内置浏览器只允许访问 http/https 地址')
  }
  // 返回规范化后的 URL 字符串
  return parsed.toString()
}

/** 清洗下载文件名，去掉路径分隔符、控制字符与非法字符，避免目录穿越。 */
export function sanitizeDownloadFilename(input: string): string {
  // 取最后一段文件名，去掉 Unix/Windows 路径
  const base = String(input || '').split(/[\\/]/).pop() || ''
  // 去掉控制字符与 Windows 非法字符
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, '_').replace(/^\.+/, '').trim()
  // 空文件名回退为通用名称
  const safe = cleaned || 'download.bin'
  // 限制文件名长度，保留扩展名
  if (safe.length <= 120) return safe
  // 截取扩展名
  const dot = safe.lastIndexOf('.')
  // 扩展名过长时整体截断
  const ext = dot > 0 && safe.length - dot <= 16 ? safe.slice(dot) : ''
  // 返回截断后的文件名
  return safe.slice(0, 120 - ext.length) + ext
}

/** 在下载目录内生成不重名的目标路径；文件名形如 report.pdf、report (1).pdf。 */
export function buildUniqueDownloadPath(
  dir: string,
  filename: string,
  exists: (path: string) => boolean = existsSync
): string {
  // 先清洗文件名
  const safe = sanitizeDownloadFilename(filename)
  // 首次尝试直接使用原名
  let candidate = join(dir, safe)
  // 已存在时追加序号
  let index = 1
  while (exists(candidate)) {
    // 拆分扩展名
    const dot = safe.lastIndexOf('.')
    // 有扩展名时保留扩展名
    const stem = dot > 0 ? safe.slice(0, dot) : safe
    // 有扩展名时保留后缀
    const ext = dot > 0 ? safe.slice(dot) : ''
    // 生成带序号的新文件名
    candidate = join(dir, `${stem} (${index})${ext}`)
    // 序号递增
    index += 1
  }
  // 返回最终路径
  return candidate
}

/** 收敛 click/type 后等待毫秒数到共享配置范围。 */
export function clampBrowserWaitMs(value: unknown, maxMs: number, fallback = AGENT_RUNTIME_LIMITS.browserDefaultWaitMs): number {
  // 转数字
  const num = Number(value)
  // 非数字用默认值
  if (!Number.isFinite(num)) return fallback
  // 限制在 0~maxMs
  return Math.max(0, Math.min(maxMs, Math.floor(num)))
}

/** 收敛元素重试毫秒数到共享配置范围。 */
export function clampBrowserRetryMs(value: unknown, fallback = AGENT_RUNTIME_LIMITS.browserDefaultRetryMs): number {
  // 转数字
  const num = Number(value)
  // 非数字用默认值
  if (!Number.isFinite(num)) return fallback
  // 限制在 0~最大重试毫秒
  return Math.max(0, Math.min(AGENT_RUNTIME_LIMITS.browserMaxRetryMs, Math.floor(num)))
}

/** 收敛 browser_wait 超时毫秒数到共享配置范围。 */
export function clampBrowserWaitTimeoutMs(value: unknown): number {
  // 转数字
  const num = Number(value)
  // 非数字用默认等待超时
  if (!Number.isFinite(num)) return AGENT_RUNTIME_LIMITS.browserWaitDefaultMs
  // 限制在 0~最大等待超时
  return Math.max(0, Math.min(AGENT_RUNTIME_LIMITS.browserWaitMaxMs, Math.floor(num)))
}

/** 收敛下载等待超时毫秒数到 0~browserWaitMaxMs。 */
export function clampDownloadWaitTimeoutMs(value: unknown): number {
  // 转数字
  const num = Number(value)
  // 非数字用默认等待超时
  if (!Number.isFinite(num)) return AGENT_RUNTIME_LIMITS.browserWaitDefaultMs
  // 限制在 0~最大等待超时
  return Math.max(0, Math.min(AGENT_RUNTIME_LIMITS.browserWaitMaxMs, Math.floor(num)))
}