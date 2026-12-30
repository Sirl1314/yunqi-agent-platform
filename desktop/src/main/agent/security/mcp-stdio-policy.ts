/**
 * MCP stdio 子进程隔离策略（阶段 16B）：
 * - 参考 MCP 官方安全实践：stdio 第三方服务不得继承宿主全部环境变量，应限制工作目录与凭据范围；
 * - 只透传最小系统环境变量白名单 + 该服务自身配置的 env，默认不再把 process.env 全量传给子进程；
 * - 为每个服务创建独立隔离目录作为 cwd、HOME、USERPROFILE、TMP 根目录，阻止默认读写用户主目录；
 * - 禁止以 shell 解释器作为启动命令，避免通过 shell -c 绕过静态参数边界。
 */
import { chmodSync, mkdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

/** MCP stdio 隔离启动参数。 */
export interface IsolatedStdioLaunch {
  /** 最终启动命令。 */
  command: string
  /** 最终启动参数列表。 */
  args: string[]
  /** 隔离后的工作目录（同时作为 HOME/USERPROFILE/TMP 根目录）。 */
  cwd: string
  /** 经过白名单过滤并注入服务配置后的环境变量。 */
  env: Record<string, string>
  /** 最终注入的环境变量键名列表（仅键名，供审计展示，不输出任何值）。 */
  envKeys: string[]
  /** 隔离过程中的非致命提示（例如忽略自定义 cwd）。 */
  warnings: string[]
}

/** 仅允许继承的最小系统环境变量名（大小写按常见平台保留）。 */
const SYSTEM_ENV_ALLOWLIST = [
  // 可执行文件搜索路径
  'PATH',
  'Path',
  // Windows 可执行扩展名解析
  'PATHEXT',
  // Windows 系统目录（原生模块与系统命令依赖）
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'WINDIR',
  // Windows 命令解释器路径（仅作为环境信息，不等同允许 shell 启动命令）
  'ComSpec',
  'COMSPEC',
  // 语言与区域设置
  'LANG',
  'LC_ALL',
  'LC_CTYPE'
]

/** 禁止作为 MCP 启动命令的 shell 解释器名称（小写，去掉 .exe）。 */
const FORBIDDEN_SHELL_COMMANDS = new Set([
  // POSIX 常见 shell
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  // Windows 脚本宿主与 PowerShell
  'cmd',
  'powershell',
  'pwsh',
  'wscript',
  'cscript'
])

/** 校验环境变量名合法性的正则。 */
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/** 把服务 ID 清洗成安全目录名，防止路径穿越或特殊字符。 */
function sanitizeServerId(serverId: string): string {
  // 只保留字母数字、下划线与短横线
  const safe = serverId.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+/, '')
  // 空结果回退默认名
  return safe || 'mcp-server'
}

/** 确保目录存在并尽量收紧权限（Windows 忽略 chmod 失败）。 */
function ensurePrivateDir(dir: string): void {
  // 递归创建目录并设置仅当前用户可访问模式
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // 非 Windows 平台再显式 chmod 一次，防止 umask 导致权限偏宽
  if (process.platform !== 'win32') {
    try {
      // 收紧为 0700
      chmodSync(dir, 0o700)
    } catch {
      // 文件系统不支持 chmod 时忽略
    }
  }
}

/**
 * 生成 MCP stdio 服务的隔离启动参数。
 * @param config 原始 MCP 配置（仅读取 id/command/args/cwd/env）
 * @param options sandboxRoot 为每个账号独立的 MCP 沙箱根目录；sourceEnv 缺省为 process.env
 */
export function buildIsolatedStdioLaunch(
  config: {
    /** 服务配置 ID。 */
    id: string
    /** 启动命令。 */
    command?: string
    /** 启动参数。 */
    args?: string[]
    /** 用户配置的环境变量。 */
    env?: Record<string, string>
    /** 用户配置的工作目录（出于隔离默认忽略）。 */
    cwd?: string
  },
  options: { sandboxRoot: string; sourceEnv?: NodeJS.ProcessEnv }
): IsolatedStdioLaunch {
  // 读取并清理启动命令
  const command = (config.command ?? '').trim()
  // 空命令直接拒绝
  if (!command) throw new Error('MCP stdio 缺少启动命令')
  // 启动命令不能包含换行或 NUL 等控制字符
  if (/[\0\r\n]/.test(command)) throw new Error('MCP stdio 启动命令包含非法控制字符')
  // 取命令基名并去掉 Windows 的 .exe 后缀
  const baseName = basename(command).toLowerCase().replace(/\.exe$/, '')
  // 禁止用 shell 解释器作为启动命令
  if (FORBIDDEN_SHELL_COMMANDS.has(baseName)) {
    throw new Error(`MCP stdio 禁止使用 shell 解释器「${baseName}」作为启动命令，请直接指定服务可执行文件`)
  }
  // 解析并创建账号级沙箱根目录
  const sandboxRoot = resolve(options.sandboxRoot)
  // 创建根目录并收紧权限
  ensurePrivateDir(sandboxRoot)
  // 为当前服务创建独立隔离目录
  const cwd = join(sandboxRoot, sanitizeServerId(config.id))
  // 创建服务隔离目录
  ensurePrivateDir(cwd)
  // 在隔离目录下创建临时目录
  const tmpDir = join(cwd, 'tmp')
  // 创建临时目录
  ensurePrivateDir(tmpDir)
  // 生成提示列表
  const warnings: string[] = []
  // 配置了自定义 cwd 时记录提示，但不使用它以避免逃出隔离目录
  if ((config.cwd ?? '').trim()) {
    warnings.push('已忽略 MCP 自定义工作目录，统一使用账号隔离目录作为子进程 cwd')
  }
  // 读取来源环境变量，默认当前进程环境
  const sourceEnv = options.sourceEnv ?? process.env
  // 结果环境对象
  const env: Record<string, string> = {}
  // 仅复制最小系统环境变量白名单
  for (const key of SYSTEM_ENV_ALLOWLIST) {
    // 仅复制存在的字符串值
    if (typeof sourceEnv[key] === 'string') env[key] = sourceEnv[key] as string
  }
  // 将 HOME 与 USERPROFILE 指向隔离目录，阻止默认读取用户主目录配置
  env.HOME = cwd
  env.USERPROFILE = cwd
  // 将临时目录变量指向隔离目录下的 tmp
  env.TMP = tmpDir
  env.TEMP = tmpDir
  env.TMPDIR = tmpDir
  // 合并服务自身配置的环境变量（例如 API Key）
  for (const [key, value] of Object.entries(config.env ?? {})) {
    // 校验环境变量名合法性
    if (!ENV_KEY_PATTERN.test(key)) throw new Error(`MCP 环境变量名不合法：${key}`)
    // 只接受字符串值
    if (typeof value !== 'string') throw new Error(`MCP 环境变量 ${key} 的值必须是字符串`)
    // 写入服务专属环境变量（允许覆盖默认项）
    env[key] = value
  }
  // 启动参数只保留字符串
  const args = (config.args ?? []).map((item) => String(item))
  // 返回隔离后的启动配置与环境变量键列表
  return {
    command,
    args,
    cwd,
    env,
    envKeys: Object.keys(env).sort(),
    warnings
  }
}