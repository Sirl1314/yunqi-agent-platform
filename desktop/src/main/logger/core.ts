/**
 * 阶段 70：桌面端本地运行日志核心（纯 Node 实现，不依赖 Electron，便于离线单测）。
 * 设计参考：
 * - electron-log v5：Windows 默认写入 %APPDATA%\{app}\logs\main.log，按大小轮转；
 * - VS Code：日志按进程分文件、启动会话可追溯，并提供给用户导出诊断信息的入口；
 * - 企业级可观测：日志写入前统一脱敏（API Key、Bearer、密码、URL 凭据），不让密钥落盘。
 * 取舍：不引入第三方依赖，自研轻量 JSON Lines 文件日志；写入失败永远不影响业务主流程。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

// 允许的日志级别（error 最高，debug 最低）
export type LogLevel = 'error' | 'warn' | 'info' | 'debug'
// 日志来源进程标识：主进程、渲染层、后台子进程
export type LogScope = 'main' | 'renderer' | 'worker'
// 单条日志（每行一条 JSON，写入 main.log）
export interface LogEntry {
  // 写入时间（ISO 8601 字符串）
  ts: string
  // 日志级别
  level: LogLevel
  // 来源进程
  scope: LogScope
  // 模块名（如 console、process、renderer、updater 等）
  module: string
  // 可读日志正文（已脱敏、已截断）
  message: string
  // 附加结构化数据（已脱敏，可选）
  data?: Record<string, unknown>
}

// 日志文件信息（供设置页与诊断包展示）
export interface LogFileInfo {
  // 文件名（如 main.log、main.1.log）
  name: string
  // 文件字节数
  size: number
  // 最后修改时间（ISO 字符串）
  mtime: string
}

// 渲染层上报日志的规范化结果
export interface RendererLogReport {
  // 规范化后的级别
  level: LogLevel
  // 模块名（默认 renderer）
  module: string
  // 日志正文
  message: string
  // 附加数据（渲染层传入的 name/filename/lineno/stack 等）
  data?: Record<string, unknown>
}

// 当前日志文件名（主日志）
export const LOG_FILE_NAME = 'main.log'
// 日志级别权重：数字越小越严重（与日志级别过滤配合使用）
const LEVEL_WEIGHT: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 }
// 单条日志正文最大字符数：防止超大文本把日志文件瞬间刷满
export const LOG_MAX_MESSAGE_CHARS = 4000
// 附加数据最大递归深度：防止深层对象或循环结构拖慢写入
export const LOG_MAX_DATA_DEPTH = 4
// 附加数据序列化后最大字符数：单条 data 超过后截断成字符串，避免日志行无限膨胀
export const LOG_MAX_DATA_CHARS = 8000
// 脱敏占位符
export const REDACTED = '[REDACTED]'

// 敏感字段名精确匹配：覆盖常见密钥、令牌、密码、Cookie 字段，不误伤 tokenCount 等统计字段
const SENSITIVE_KEY_RE =
  /^(?:authorization|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|client[_-]?secret|password|passwd|pwd|cookie|set-cookie|private[_-]?key|session[_-]?id|encryption[_-]?key)$/i
// Bearer 令牌：Authorization: Bearer xxx 这类文本中的令牌整体替换
const BEARER_RE = /\b(bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi
// key=value / key: value 形式的内联密钥：常见于错误信息与连接串
const INLINE_SECRET_RE =
  /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|pwd|authorization|cookie)\b(\s*[:=]\s*["']?)([^\s"',;&]{3,})/gi
// URL 中的用户凭据：scheme://user:pass@host 只保留用户名并隐藏密码
const URL_CREDENTIAL_RE = /(\/\/[^/\s:@]+:)[^/\s@]+@/g
// 常见厂商密钥前缀：sk-xxx、ghp_xxx 等直接整段替换
const PROVIDER_KEY_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g

/** 解析日志级别字符串；非法或空值回退到 info（集中配置入口，避免各处写默认值）。 */
export function resolveLogLevel(raw: string | undefined | null): LogLevel {
  // 统一转小写后比对白名单
  const normalized = String(raw ?? '').trim().toLowerCase()
  // 命中四个合法级别之一直接返回
  if (normalized === 'error' || normalized === 'warn' || normalized === 'info' || normalized === 'debug') {
    return normalized
  }
  // 其余情况（未设置、拼错）统一回退 info
  return 'info'
}

/** 判断单个字段名是否敏感：敏感字段的值在落盘前一律替换为占位符。 */
export function isSensitiveKey(key: string): boolean {
  // 用集中定义的正则判定，避免在各处手写字段名单
  return SENSITIVE_KEY_RE.test(key)
}

/** 对任意文本做脱敏：替换 Bearer、内联密钥、URL 凭据与常见厂商密钥。 */
export function redactText(value: string): string {
  // 依次执行四类替换，保证密钥形态的文本都以占位符落盘
  return value
    // 替换 Bearer 后面的令牌本体，保留前缀便于识别这是鉴权头
    .replace(BEARER_RE, `$1${REDACTED}`)
    // 替换 key=value / key: value 中的密钥值
    .replace(INLINE_SECRET_RE, `$1$2${REDACTED}`)
    // 替换 URL 里的密码段（保留用户名与 @）
    .replace(URL_CREDENTIAL_RE, `$1${REDACTED}@`)
    // 替换常见厂商前缀的密钥整段
    .replace(PROVIDER_KEY_RE, REDACTED)
}

/** 对任意结构化数据递归脱敏与可序列化归一：敏感键替换、循环引用、深度与 Error 兜底。 */
export function redactValue(value: unknown, depth = 0, seen?: WeakSet<object>): unknown {
  // 首次进入时初始化循环引用检测集合
  const visited = seen ?? new WeakSet<object>()
  // 基础原始类型直接返回（null/undefined 由序列化处理）
  if (value === null || value === undefined) return value
  // 字符串按文本规则脱敏
  if (typeof value === 'string') return redactText(value)
  // 数字、布尔原样保留
  if (typeof value === 'number' || typeof value === 'boolean') return value
  // bigint 转字符串，避免 JSON.stringify 抛错
  if (typeof value === 'bigint') return value.toString()
  // 函数与 symbol 不落盘具体内容
  if (typeof value === 'function') return '[Function]'
  // symbol 只保留描述文本
  if (typeof value === 'symbol') return value.toString()
  // 超过最大深度统一截断，避免深层对象拖慢写入
  if (depth >= LOG_MAX_DATA_DEPTH) return '[Truncated]'
  // Date 转标准 ISO 字符串
  if (value instanceof Date) return value.toISOString()
  // Error 保留名称、消息与堆栈，并对堆栈做脱敏
  if (value instanceof Error) {
    return { name: value.name, message: redactText(value.message), stack: redactText(value.stack ?? '') }
  }
  // 对象类型：先做循环引用检测
  if (typeof value === 'object') {
    // 已访问过的对象标记为循环，避免栈溢出
    if (visited.has(value)) return '[Circular]'
    // 记录当前对象进入访问集合
    visited.add(value)
    // 数组逐个元素递归脱敏
    if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1, visited))
    // 普通对象逐键处理
    const output: Record<string, unknown> = {}
    // 遍历自有可枚举键
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      // 敏感键直接替换占位符，不读取真实内容
      output[key] = isSensitiveKey(key) ? REDACTED : redactValue(item, depth + 1, visited)
    }
    // 返回脱敏后的普通对象
    return output
  }
  // 其余未知类型转字符串
  return redactText(String(value))
}

/** 按级别权重判断是否需要写入：当前配置级别越宽松，允许写入的级别越多。 */
export function shouldLog(level: LogLevel, currentLevel: LogLevel): boolean {
  // error=0 … debug=3，级别数字小于等于当前阈值即允许写入
  return LEVEL_WEIGHT[level] <= LEVEL_WEIGHT[currentLevel]
}

/** 把渲染层上报的任意 payload 规范化为安全日志报告；非法（缺少正文）返回 null。 */
export function normalizeRendererReport(payload: unknown): RendererLogReport | null {
  // 只接受非数组对象
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  // 取对象字段
  const record = payload as Record<string, unknown>
  // 正文必须是非空字符串
  const rawMessage = typeof record['message'] === 'string' ? record['message'] : ''
  // 去空白后为空直接拒绝
  const message = rawMessage.trim()
  // 没有可读正文时不落盘
  if (!message) return null
  // 级别走白名单，非法值降级为 error（渲染层主动上报大部分是异常）
  const rawLevel = String(record['level'] ?? '').toLowerCase()
  // 仅允许四个合法级别
  const level: LogLevel = rawLevel === 'debug' || rawLevel === 'info' || rawLevel === 'warn' || rawLevel === 'error' ? rawLevel : 'error'
  // 模块名只接受短字符串，非法回退 renderer
  const rawModule = typeof record['module'] === 'string' ? record['module'].trim() : ''
  // 限制长度并兜底默认值
  const module = (rawModule || 'renderer').slice(0, 64)
  // 收集附加诊断字段（仅保留白名单键，避免渲染层塞入任意大对象）
  const data: Record<string, unknown> = {}
  // 允许携带的定位字段
  for (const key of ['name', 'filename', 'lineno', 'colno', 'stack', 'source', 'reason']) {
    // 存在的字段才写入
    if (record[key] !== undefined) data[key] = record[key]
  }
  // 返回规范化结果（message 截断交给类写入时统一处理）
  return { level, module, message, data: Object.keys(data).length > 0 ? data : undefined }
}

/** 单文件大小上限（字节）：超过后触发轮转（与 electron-log 默认 1MB 轮转量级一致）。 */
export const LOG_DEFAULT_MAX_BYTES = 1024 * 1024
/** 日志文件保留总数：main.log + main.1.log … main.4.log 共 5 份。 */
export const LOG_DEFAULT_MAX_FILES = 5

// 桌面日志文件写入器：负责任务级过滤、脱敏、JSON 序列化、轮转与读取
export class DesktopFileLogger {
  // 日志目录绝对路径
  readonly dir: string
  // 当前生效的日志级别
  level: LogLevel
  // 单文件大小上限（字节）
  private readonly maxBytes: number
  // 保留文件总数（含当前 main.log）
  private readonly maxFiles: number
  // 时间源（测试可注入固定时间）
  private readonly now: () => Date
  // 最近一次写入是否失败（只记录状态，不抛异常）
  lastWriteFailed = false

  constructor(options: { dir: string; level?: LogLevel; maxBytes?: number; maxFiles?: number; now?: () => Date }) {
    // 保存日志目录
    this.dir = options.dir
    // 未显式传级别时走集中解析
    this.level = options.level ?? 'info'
    // 保存单文件上限，非法值回退默认
    this.maxBytes = options.maxBytes && options.maxBytes > 0 ? options.maxBytes : LOG_DEFAULT_MAX_BYTES
    // 保存保留文件数，至少保留 1 份
    this.maxFiles = options.maxFiles && options.maxFiles >= 1 ? options.maxFiles : LOG_DEFAULT_MAX_FILES
    // 保存时间源
    this.now = options.now ?? (() => new Date())
  }

  /** 当前主日志文件绝对路径。 */
  get mainFilePath(): string {
    // main.log 固定位于日志目录下
    return join(this.dir, LOG_FILE_NAME)
  }

  /** 第 index 份轮转文件路径：index=0 为 main.log，index>=1 为 main.{index}.log。 */
  filePathAt(index: number): string {
    // 主日志沿用固定文件名
    if (index <= 0) return this.mainFilePath
    // 轮转文件用序号区分，序号越大越旧
    return join(this.dir, `main.${index}.log`)
  }

  /** 写入一条日志：返回是否真正落盘；任何 IO 异常都吞掉，绝不影响业务主流程。 */
  write(level: LogLevel, scope: LogScope, module: string, message: string, data?: Record<string, unknown>): boolean {
    // 低于当前级别的日志直接丢弃
    if (!shouldLog(level, this.level)) return false
    // 主日志正文先脱敏再截断，避免密钥写入磁盘
    const safeMessage = redactText(String(message ?? '')).slice(0, LOG_MAX_MESSAGE_CHARS)
    // 组装日志条目
    const entry: LogEntry = {
      // 写入时间取当前时间源
      ts: this.now().toISOString(),
      // 日志级别
      level,
      // 来源进程
      scope,
      // 模块名截断保护
      module: String(module || 'app').slice(0, 64),
      // 已脱敏正文
      message: safeMessage
    }
    // 有附加数据时先脱敏并限制体积
    if (data !== undefined) {
      // 递归脱敏
      const redacted = redactValue(data)
      // 尝试序列化以评估体积
      let serialized = ''
      try {
        // 序列化为紧凑 JSON
        serialized = JSON.stringify(redacted)
      } catch {
        // 序列化失败时降级为字符串占位
        serialized = '"[Unserializable]"'
      }
      // 超过体积上限时改成截断字符串，保证单行不会无限膨胀
      entry.data =
        serialized.length > LOG_MAX_DATA_CHARS
          ? { truncated: true, preview: serialized.slice(0, LOG_MAX_DATA_CHARS) }
          : (redacted as Record<string, unknown>)
    }
    try {
      // 目录不存在时递归创建
      mkdirSync(this.dir, { recursive: true })
      // 序列化为单行 JSON（日志正文里的换行由 JSON 转义）
      const line = `${JSON.stringify(entry)}\n`
      // 本次写入的字节数（UTF-8 实际长度）
      const nextBytes = Buffer.byteLength(line, 'utf8')
      // 写入前检查是否需要轮转
      this.rotateIfNeeded(nextBytes)
      // 追加写入主日志文件
      appendFileSync(this.mainFilePath, line, 'utf8')
      // 标记写入成功
      this.lastWriteFailed = false
      // 返回成功
      return true
    } catch {
      // 磁盘满、权限不足等异常只记录状态，不往控制台递归报错
      this.lastWriteFailed = true
      // 返回失败
      return false
    }
  }

  /** 判断当前文件加新行是否超过上限，超过则按序号轮转并把最旧文件删除。 */
  private rotateIfNeeded(nextBytes: number): void {
    // 主日志文件不存在时无需轮转
    if (!existsSync(this.mainFilePath)) return
    // 取当前文件大小
    const currentSize = statSync(this.mainFilePath).size
    // 还没写就超限（极端小上限）或加上新行不超限时保持现状
    if (currentSize + nextBytes <= this.maxBytes) return
    // 删除最旧的一份（序号 maxFiles-1）
    const oldest = this.filePathAt(this.maxFiles - 1)
    // 存在才删除
    if (existsSync(oldest)) rmSync(oldest, { force: true })
    // 从次旧到最新依次后移一位
    for (let index = this.maxFiles - 2; index >= 1; index -= 1) {
      // 当前轮转文件
      const source = this.filePathAt(index)
      // 下一份（更旧）文件
      const target = this.filePathAt(index + 1)
      // 存在才移动
      if (existsSync(source)) renameSync(source, target)
    }
    // 保留 1 份以上时把当前 main.log 挪为 main.1.log
    if (this.maxFiles > 1) renameSync(this.mainFilePath, this.filePathAt(1))
    // 只有 1 份保留时直接清空当前文件
    else rmSync(this.mainFilePath, { force: true })
  }

  /** 列出当前日志目录下的日志文件（新→旧），供设置页与诊断包展示。 */
  listFiles(): LogFileInfo[] {
    // 结果数组
    const files: LogFileInfo[] = []
    // 按序号 0..maxFiles-1 遍历（0 是最新主日志）
    for (let index = 0; index < this.maxFiles; index += 1) {
      // 取候选路径
      const filePath = this.filePathAt(index)
      // 不存在的跳过
      if (!existsSync(filePath)) continue
      try {
        // 读取文件元信息
        const info = statSync(filePath)
        // 收集文件名、大小与修改时间
        files.push({ name: filePath.slice(this.dir.length + 1), size: info.size, mtime: info.mtime.toISOString() })
      } catch {
        // 元信息读取失败时跳过该文件
      }
    }
    // 返回文件列表
    return files
  }

  /** 读取当前主日志末尾 maxLines 行，供快速预览或外部诊断。 */
  readRecentLines(maxLines = 200): string[] {
    // 主日志不存在时返回空数组
    if (!existsSync(this.mainFilePath)) return []
    try {
      // 按 UTF-8 读取全文后按行切分
      const lines = readFileSync(this.mainFilePath, 'utf8').split(/\r?\n/).filter((line) => line.length > 0)
      // 只取末尾指定行数
      return maxLines > 0 ? lines.slice(-maxLines) : lines
    } catch {
      // 读取失败返回空数组
      return []
    }
  }

  /** 收集全部保留日志（从最旧到最新）拼成纯文本，供诊断包导出。 */
  collectAllLogsText(): string {
    // 分段收集
    const sections: string[] = []
    // 从最旧轮转文件倒序读到主日志
    for (let index = this.maxFiles - 1; index >= 0; index -= 1) {
      // 候选文件路径
      const filePath = this.filePathAt(index)
      // 不存在跳过
      if (!existsSync(filePath)) continue
      try {
        // 读取该文件全文
        const content = readFileSync(filePath, 'utf8').trimEnd()
        // 为空不收录
        if (!content) continue
        // 用分隔标题标出文件边界，方便人工排查
        sections.push(`===== ${filePath.slice(this.dir.length + 1)} =====\n${content}`)
      } catch {
        // 单个文件读失败不影响其余文件
      }
    }
    // 用空行连接所有日志文件
    return sections.join('\n\n')
  }

  /** 生成诊断包文本：系统与运行环境信息 + 全部保留日志。 */
  buildDiagnosticsText(meta: Record<string, unknown>): string {
    // 头部环境信息（同样经过脱敏，防止环境变量类字段带入密钥）
    const header = JSON.stringify(redactValue(meta), null, 2)
    // 全部日志正文
    const logs = this.collectAllLogsText()
    // 拼装最终诊断文本
    return [
      '===== 云栖桌面端诊断包 =====',
      // 环境与版本信息
      header,
      '',
      '===== 运行日志 =====',
      // 日志为空时给出明确提示
      logs || '（暂无日志文件）',
      ''
    ].join('\n')
  }
}

/** 统计日志目录下的文件数（供测试与展示使用）。 */
export function countLogFiles(dir: string): number {
  // 目录不存在视为 0
  if (!existsSync(dir)) return 0
  try {
    // 只统计 main.log 与 main.N.log 形式的日志文件
    return readdirSync(dir).filter((name) => /^main(\.\d+)?\.log$/.test(name)).length
  } catch {
    // 读取失败返回 0
    return 0
  }
}