/**
 * 阶段 70：主进程日志服务（Electron 绑定层）。
 * - 定位日志目录（Electron 标准日志目录，Windows 即 userData\logs）；
 * - 接管主进程 console.* 同步落盘，并记录未捕获异常与未处理 Promise 拒绝；
 * - 为 IPC 提供渲染层日志上报、日志目录信息、打开目录与导出诊断包能力。
 */
import { app, BrowserWindow, dialog, shell } from 'electron'
import { existsSync, writeFileSync } from 'node:fs'
import { release } from 'node:os'
import { join } from 'node:path'
import { format } from 'node:util'
import {
  DesktopFileLogger,
  normalizeRendererReport,
  resolveLogLevel,
  type LogFileInfo,
  type LogLevel
} from './core'

// 全局单例写入器：初始化前为 null，所有写日志函数都安全降级
let logger: DesktopFileLogger | null = null
// 是否已接管 console（避免重复包裹导致一条日志多次落盘）
let consoleBridgeInstalled = false
// 是否已注册进程级异常监听
let processHandlersInstalled = false
// 保存被接管前的原始 console.error，供进程级异常处理器直接输出到终端
const rawConsoleError = console.error.bind(console)

/** 解析日志目录：优先 Electron 标准 logs 目录（Windows 即 userData\logs），异常时回退 userData/logs。 */
function resolveLogDir(): string {
  try {
    // Electron 会按平台返回标准日志目录，并自动创建
    return app.getPath('logs')
  } catch {
    // 极早期（ready 之前）取 logs 失败时，回退到同级的 userData/logs
    return join(app.getPath('userData'), 'logs')
  }
}

/** 初始化日志服务：应用启动最早期调用一次，后续调用幂等。 */
export function initLogger(): void {
  // 已初始化直接返回
  if (logger) return
  // 环境变量可临时调整级别（YUNQI_LOG_LEVEL=debug 排查问题），默认 info
  logger = new DesktopFileLogger({ dir: resolveLogDir(), level: resolveLogLevel(process.env['YUNQI_LOG_LEVEL']) })
  // 接管主进程 console，把现有全部 console.* 输出同步写入日志文件
  installConsoleBridge()
  // 注册进程级异常监听，保证崩溃与未处理拒绝都有记录
  installProcessErrorHandlers()
}

/** 写入一条主进程日志（供本模块与业务模块主动调用）。 */
export function writeLog(level: LogLevel, module: string, message: string, data?: Record<string, unknown>): boolean {
  // 未初始化时不抛错，直接返回失败
  if (!logger) return false
  // 交给文件写入器统一处理脱敏、截断与轮转
  return logger.write(level, 'main', module, message, data)
}

/** 接管 console.*：保留原控制台输出，同时把格式化后的文本写入日志文件。 */
function installConsoleBridge(): void {
  // 防止重复安装
  if (consoleBridgeInstalled) return
  // 标记已安装
  consoleBridgeInstalled = true
  // 各 console 方法到日志级别的映射
  const levelMap: Record<'log' | 'info' | 'warn' | 'error' | 'debug', LogLevel> = {
    log: 'info',
    info: 'info',
    warn: 'warn',
    error: 'error',
    debug: 'debug'
  }
  // 逐个方法包裹
  for (const method of Object.keys(levelMap) as Array<keyof typeof levelMap>) {
    // 保留原始方法引用并绑定 this，保证控制台输出与原来一致
    const original = console[method].bind(console)
    // 用新函数替换
    console[method] = (...args: unknown[]) => {
      // 先执行原控制台输出，不影响开发终端体验
      original(...args)
      try {
        // 用 Node util.format 把多参数格式化成单行可读文本
        const message = format(...args)
        // 写入日志文件（writeLog 内部已做脱敏与截断）
        writeLog(levelMap[method], 'console', message)
      } catch {
        // 日志桥接异常绝不影响原控制台输出与业务流程
      }
    }
  }
}

/** 注册进程级异常监听：未捕获异常与未处理 Promise 拒绝统一落 error 日志。 */
function installProcessErrorHandlers(): void {
  // 防止重复注册
  if (processHandlersInstalled) return
  // 标记已注册
  processHandlersInstalled = true
  // 主进程未捕获异常：写入日志并输出到原始 stderr，便于开发终端看到
  process.on('uncaughtException', (error: Error) => {
    // 写 error 日志，error 对象由写入器脱敏与序列化
    writeLog('error', 'process', `未捕获异常：${error.message}`, { error })
    // 同步输出一份原始错误到终端
    rawConsoleError('[logger] uncaughtException:', error)
  })
  // 未处理的 Promise 拒绝：写入日志并输出到终端
  process.on('unhandledRejection', (reason: unknown) => {
    // 错位信息尽量取可读文本
    const message = reason instanceof Error ? reason.message : String(reason)
    // 写 error 日志
    writeLog('error', 'process', `未处理的 Promise 拒绝：${message}`, { reason })
    // 同步输出到终端
    rawConsoleError('[logger] unhandledRejection:', reason)
  })
}

/** 规范化并写入渲染层通过 IPC 上报的日志（仅白名单字段，自动脱敏与截断）。 */
export function writeRendererLog(payload: unknown): { ok: boolean } {
  // 未初始化时拒绝但不抛错
  if (!logger) return { ok: false }
  // 把渲染层任意 payload 规范化为安全报告
  const report = normalizeRendererReport(payload)
  // 非法报告直接忽略
  if (!report) return { ok: false }
  // 写入日志文件（scope 标记为 renderer 便于区分来源）
  const ok = logger.write(report.level, 'renderer', report.module, report.message, report.data)
  // 返回写入结果
  return { ok }
}

/** 读取日志目录与现有日志文件清单（设置页「运行日志」区块展示）。 */
export function getLoggerInfo(): { ok: true; dir: string; files: LogFileInfo[] } | { ok: false; message: string } {
  // 未初始化时返回可读错误
  if (!logger) return { ok: false, message: '日志服务尚未初始化' }
  // 返回目录与当前保留的文件列表
  return { ok: true, dir: logger.dir, files: logger.listFiles() }
}

/** 用系统文件管理器打开日志目录。 */
export async function openLogDirectory(): Promise<{ ok: boolean; message?: string }> {
  // 未初始化时返回可读错误
  if (!logger) return { ok: false, message: '日志服务尚未初始化' }
  // 目录不存在时先补建，保证打开的是有效目录
  if (!existsSync(logger.dir)) {
    // 直接调用写入器的创建目录能力：写一条 info 启动日志
    logger.write('info', 'main', 'logger', '初始化日志目录')
  }
  // 调用系统文件管理器打开目录；返回空串表示成功
  const error = await shell.openPath(logger.dir)
  // 有错误文本时转成可读失败
  return error ? { ok: false, message: error } : { ok: true }
}

/** 导出诊断包：弹系统保存框，把环境信息与全部保留日志写入单个文本文件。 */
export async function exportDiagnosticBundle(
  parentWindow?: BrowserWindow | null
): Promise<{ ok: boolean; cancelled?: boolean; path?: string; message?: string }> {
  // 未初始化时返回可读错误
  if (!logger) return { ok: false, message: '日志服务尚未初始化' }
  // 生成带本地时间的默认文件名：yunqi-diagnostics-YYYYMMDD-HHmmss.txt
  const now = new Date()
  // 补零工具：把数字固定为两位
  const pad = (value: number): string => String(value).padStart(2, '0')
  // 时间戳片段
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  // 默认保存位置放在文档目录，用户可在弹框中修改
  const defaultPath = join(app.getPath('documents'), `yunqi-diagnostics-${stamp}.txt`)
  // 系统保存对话框参数：限定 txt，避免误选其他类型
  const options = {
    title: '导出诊断包',
    defaultPath,
    filters: [{ name: '文本文件', extensions: ['txt'] }]
  }
  // 有父窗口时挂为模态框，否则独立弹出
  const result = parentWindow
    ? await dialog.showSaveDialog(parentWindow, options)
    : await dialog.showSaveDialog(options)
  // 用户取消时不写文件
  if (result.canceled || !result.filePath) return { ok: false, cancelled: true }
  // 组装环境与版本信息（不含任何用户身份或业务数据，避免泄露隐私）
  const meta = {
    exportedAt: now.toISOString(),
    appVersion: app.getVersion(),
    packaged: app.isPackaged,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    osRelease: release(),
    logDir: logger.dir,
    logFiles: logger.listFiles()
  }
  try {
    // 生成诊断包正文（环境信息 + 从旧到新的全部保留日志）
    const content = logger.buildDiagnosticsText(meta)
    // 写入用户选择的文件路径
    writeFileSync(result.filePath, content, 'utf8')
    // 记录一条导出日志，方便后续核对操作时间
    logger.write('info', 'main', 'logger', `诊断包已导出：${result.filePath}`)
    // 返回保存成功与最终路径
    return { ok: true, path: result.filePath }
  } catch (error) {
    // 写入失败时返回可读原因
    return { ok: false, message: error instanceof Error ? error.message : '写入诊断包失败' }
  }
}