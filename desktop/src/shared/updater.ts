/**
 * 阶段 30：桌面端自助更新共享契约（主进程 / 预加载 / 渲染层 / 离线测试共用）。
 * 本文件只放纯类型与纯函数，禁止依赖 electron 或 node 内置模块，便于离线单元测试。
 */

/** 更新器阶段：覆盖「未检查 → 检查中 → 已是最新 / 下载中 → 已下载 → 出错」完整流程。 */
export type UpdaterPhase =
  // 尚未检查过更新
  | 'idle'
  // 开发模式等不支持自动更新的环境
  | 'unsupported'
  // 正在向更新源查询最新版本
  | 'checking'
  // 已是最新版本，无需更新
  | 'not-available'
  // 发现新版本，正在后台下载安装包
  | 'downloading'
  // 新版本已下载完成，等待重启或退出应用时安装
  | 'downloaded'
  // 检查或下载失败
  | 'error'

/** 主进程推送给渲染层的更新器状态快照（单一事实来源，关于页与全局提示共用）。 */
export interface UpdaterState {
  /** 当前阶段 */
  phase: UpdaterPhase
  /** 当前已安装版本号（取自 Electron app.getVersion） */
  currentVersion: string
  /** 是否为打包后的安装版（开发模式不支持更新） */
  packaged: boolean
  /** 是否开启后台自动检查更新 */
  autoCheck: boolean
  /** 更新源地址（与云端同源的 /updates/desktop/win） */
  feedUrl: string
  /** 新版本号（发现更新后才有） */
  latestVersion?: string
  /** 新版本更新说明（来自 latest.yml 的 releaseNotes） */
  releaseNotes?: string
  /** 新版本发布日期（来自 latest.yml 的 releaseDate） */
  releaseDate?: string
  /** 下载进度百分比（0-100 整数） */
  percent?: number
  /** 已下载字节数 */
  transferredBytes?: number
  /** 安装包总字节数 */
  totalBytes?: number
  /** 当前下载速度（字节/秒） */
  bytesPerSecond?: number
  /** 用户可读的失败原因（已经过中文翻译，不含堆栈） */
  errorMessage?: string
  /** 最近一次完成检查的时间戳（毫秒） */
  checkedAt?: number
}

/** 立即重启安装的返回结果：busy 表示当前有任务在运行，禁止打断。 */
export interface UpdaterInstallResult {
  /** 是否已开始重启安装流程 */
  ok: boolean
  /** 失败原因码 */
  reason?: 'busy' | 'not-ready' | 'unsupported'
  /** 用户可读的失败说明 */
  message?: string
}

/** 更新偏好持久化结构（落盘到 userData/updater-prefs.json）。 */
export interface UpdaterPrefs {
  /** 是否开启后台自动检查更新 */
  autoCheck: boolean
}

/** 更新器参数集中定义，禁止在业务代码里散落魔法数字。 */
export const UPDATER_CONFIG = {
  /** 应用启动完成后延迟多久做首次静默检查（毫秒），避开启动高峰 */
  initialCheckDelayMs: 10_000,
  /** 后台静默检查周期（毫秒）：4 小时 */
  checkIntervalMs: 4 * 60 * 60 * 1000,
  /** 手动检查的最小间隔（毫秒），避免连点频繁请求更新服务 */
  manualCheckCooldownMs: 3_000,
  /** 更新源默认路径：与云端 nginx /updates 静态目录约定保持一致 */
  feedPath: '/updates/desktop/win'
} as const

/** 更新偏好默认值：默认开启自动检查（与主流桌面客户端一致） */
export const UPDATER_PREFS_DEFAULT: UpdaterPrefs = { autoCheck: true }

/** 规范化云端 API 根地址：去首尾空白与末尾斜杠，为空或非法时回退默认值。 */
export function normalizeCloudBaseUrl(raw: unknown, fallback = 'http://localhost:8000/api/v1'): string {
  // 非字符串按未配置处理
  const text = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : ''
  // 空串直接回退默认值
  if (!text) return fallback
  try {
    // 解析地址校验协议是否合法
    const parsed = new URL(text)
    // 只接受 http / https
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fallback
    // 返回规范化后的地址
    return text
  } catch {
    // 解析失败回退默认值
    return fallback
  }
}

/** 由云端 API 根地址推导更新源地址：与云端 API 同源，静态目录 /updates/desktop/win。 */
export function deriveUpdateFeedUrl(cloudBaseUrl: string): string {
  try {
    // 只取源站（协议 + 主机 + 端口），去掉 /api/v1 等路径
    const origin = new URL(String(cloudBaseUrl ?? '').trim()).origin
    // 拼接更新源静态目录
    return `${origin}${UPDATER_CONFIG.feedPath}`
  } catch {
    // 云端地址非法时返回空串，由调用方展示配置错误
    return ''
  }
}

/** 解析最终使用的更新源地址：显式覆盖优先，其次按云端同源推导。 */
export function resolveUpdateFeedUrl(cloudBaseUrl: string, explicitUrl?: string | null): string {
  // 显式配置优先（去掉首尾空白与末尾斜杠）
  const explicit = typeof explicitUrl === 'string' ? explicitUrl.trim().replace(/\/+$/, '') : ''
  // 有显式地址就直接使用
  if (explicit) return explicit
  // 否则按云端接口同源推导
  return deriveUpdateFeedUrl(cloudBaseUrl)
}

/** 校验更新源地址：允许 HTTP/HTTPS 自建更新源（单机 IP + HTTP 内测部署只需 HTTP，安装包完整性由清单 sha512 校验）。 */
export function validateUpdateFeedUrl(
  rawUrl: string
): { ok: true; url: string } | { ok: false; reason: string } {
  // 去掉首尾空白
  const text = String(rawUrl ?? '').trim()
  // 空地址直接失败
  if (!text) return { ok: false, reason: '未配置更新源地址，请检查云端地址或更新配置' }
  // 声明解析结果
  let parsed: URL
  try {
    // 解析 URL 校验格式
    parsed = new URL(text)
  } catch {
    // 格式非法
    return { ok: false, reason: '更新源地址格式不正确' }
  }
  // 去掉末尾斜杠后的规范地址
  const normalized = text.replace(/\/+$/, '')
  // HTTP 与 HTTPS 都允许，避免没有域名只能走 HTTP 的内测部署无法检查更新
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return { ok: true, url: normalized }
  // 其他协议不支持
  return { ok: false, reason: '更新源地址仅支持 http/https 协议' }
}

/** 解析落盘的更新偏好 JSON；文件缺失、损坏或字段类型不对时回退默认值。 */
export function parseUpdaterPrefs(raw: string | null | undefined): UpdaterPrefs {
  // 空内容回退默认值
  if (!raw) return { ...UPDATER_PREFS_DEFAULT }
  try {
    // 解析 JSON
    const parsed = JSON.parse(raw) as { autoCheck?: unknown }
    // 只有布尔值才认可
    if (typeof parsed?.autoCheck === 'boolean') return { autoCheck: parsed.autoCheck }
  } catch {
    // 损坏内容忽略，走默认值
  }
  // 回退默认值
  return { ...UPDATER_PREFS_DEFAULT }
}

/** 归一化更新说明：兼容纯字符串与 electron-updater 的按版本数组两种形态。 */
export function normalizeReleaseNotes(notes: unknown): string {
  // 字符串直接去空白返回
  if (typeof notes === 'string') return notes.trim()
  // 非数组按无说明处理
  if (!Array.isArray(notes)) return ''
  // 收集各版本文本
  const parts: string[] = []
  // 逐项解析
  for (const item of notes) {
    // 跳过非法项
    if (!item || typeof item !== 'object') continue
    // 读取 note 字段
    const note = (item as { note?: unknown }).note
    // 只收集非空字符串
    if (typeof note === 'string' && note.trim()) parts.push(note.trim())
  }
  // 多版本说明之间空行分隔
  return parts.join('\n\n')
}

/** 把字节数格式化成易读文本（B / KB / MB），非法值按 0 处理。 */
export function formatBytes(bytes: number | undefined | null): string {
  // 非法或非正数统一显示 0 B
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '0 B'
  // 小于 1KB 显示字节
  if (bytes < 1024) return `${Math.round(bytes)} B`
  // 小于 1MB 显示 KB（十位数以内保留 1 位小数）
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`
  // 其余显示 MB
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 把进度百分比裁剪成 0-100 的整数，非法值按 0 处理。 */
export function clampPercent(value: unknown): number {
  // 非有限数字按 0 处理
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0
  // 四舍五入并限制在 0-100
  return Math.max(0, Math.min(100, Math.round(n)))
}

/** 把更新器 / 网络异常翻译成用户可读的中文提示，不暴露堆栈与技术细节。 */
export function describeUpdaterError(error: unknown): string {
  // 读取错误码（electron-updater 的网络错误与业务错误都带 code）
  const code = String((error as { code?: unknown })?.code ?? '')
  // 读取错误消息
  const message = String((error as { message?: unknown })?.message ?? error ?? '')
  // 合并匹配，兼容只带 code 或只带 message 的情况
  const combined = `${code} ${message}`
  // 非 HTTPS 更新源被拒绝
  if (/ERR_UPDATER_INSECURE_FEED|insecure/i.test(combined)) return '更新源必须使用 HTTPS，请检查服务端配置'
  // 更新清单不存在（服务端还没发布过版本）
  if (/ERR_UPDATER_CHANNEL_FILE_NOT_FOUND|\b404\b/.test(combined)) return '更新服务暂未发布新版本'
  // 网络不可达、超时、连接被拒
  if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ERR_INTERNET_DISCONNECTED|net::ERR|socket hang up|fetch failed/i.test(combined)) {
    return '无法连接更新服务，请检查网络或稍后重试'
  }
  // 清单版本号不是合法 semver
  if (/ERR_UPDATER_INVALID_VERSION|invalid semver/i.test(combined)) return '更新清单的版本号无效，请联系管理员'
  // 清单缺少安装包条目
  if (/ERR_UPDATER_.*FILES|no files|Latest version not found/i.test(combined)) return '更新清单缺少安装包信息，请联系管理员'
  // 安装包完整性校验失败
  if (/sha512|checksum|digest|signature/i.test(combined)) return '更新包校验未通过，已取消本次更新'
  // 磁盘写入或权限问题
  if (/EROFS|EACCES|EPERM|ENOSPC/i.test(combined)) return '写入更新文件失败，请检查磁盘空间或权限'
  // 已经是中文的简短业务提示原样保留（例如我们自己抛出的提示）
  const firstLine = message
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)[0] ?? ''
  // 长度适中才直接展示
  if (firstLine && firstLine.length <= 80 && /[\u4e00-\u9fa5]/.test(firstLine)) return firstLine
  // 兜底统一文案
  return '检查更新失败，请稍后重试'
}

/** 初始状态工厂：保证主进程各分支返回结构一致。 */
export function createInitialUpdaterState(input: {
  /** 当前安装版本号 */
  currentVersion: string
  /** 是否打包安装版 */
  packaged: boolean
  /** 是否开启自动检查 */
  autoCheck: boolean
  /** 更新源地址 */
  feedUrl: string
}): UpdaterState {
  // 返回完整状态快照
  return {
    // 开发模式直接标记不支持，打包版从「未检查」开始
    phase: input.packaged ? 'idle' : 'unsupported',
    // 当前版本号
    currentVersion: input.currentVersion,
    // 是否打包安装版
    packaged: input.packaged,
    // 自动检查开关
    autoCheck: input.autoCheck,
    // 更新源地址
    feedUrl: input.feedUrl
  }
}