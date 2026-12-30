/**
 * 系统原生沙箱后端（阶段 39；阶段 39 修订补齐 Windows）：
 * - 不依赖 Docker Desktop，直接用操作系统自带能力限制命令类工具（bash_tool / run_python_script / Skill 脚本）；
 * - macOS 使用 Seatbelt（/usr/bin/sandbox-exec），Linux 使用 bubblewrap（bwrap）：
 *   共同边界：禁止网络出站，只允许写入当前工作区与临时目录（Skill 只读工作区时连工作区也不可写）；
 * - Windows 使用独立启动助手 win-sandbox-helper.exe（低完整性受限令牌 + Job Object + 工作区低完整性标签）：
 *   只允许写入工作区与沙箱临时目录，限制内存与进程数，助手退出自动杀掉整棵子进程树；
 *   网络出站由应用层命令策略审计/拦截（不建沙箱账号时无法无管理员做逐进程防火墙规则）；
 * - 可用性结果带缓存，测试或环境变化时可调用 resetNativeSandboxCache() 清空。
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { killProcessTree } from './process-tree'
import { SANDBOX_DEFAULTS, SANDBOX_ENV, readSandboxEnv } from './sandbox-config'

/** 原生沙箱子类型：macOS Seatbelt / Linux bubblewrap / Windows helper。 */
export type NativeSandboxKind = 'seatbelt' | 'bubblewrap' | 'windows'

/** 原生沙箱可用性探测结果。 */
export interface NativeSandboxAvailability {
  /** 是否可用。 */
  available: boolean
  /** 可用时的具体实现类型。 */
  kind?: NativeSandboxKind
  /** 不可用原因（用于日志与降级提示）。 */
  reason?: string
}

/** 原生沙箱执行参数（与容器执行参数结构保持一致，便于调用方切换）。 */
export interface NativeRunOptions {
  /** 要执行的命令（如 sh、python3、python）。 */
  command: string
  /** 传递给命令的参数列表。 */
  args: string[]
  /** 宿主机当前工作目录（必须在工作区内）。 */
  cwd: string
  /** 宿主机工作区根目录。 */
  workspaceRoot: string
  /** 超时时间（毫秒）。 */
  timeoutMs: number
  /** 工作区是否只读（Skill 脚本使用，防止篡改 Skill 包）。 */
  readOnlyWorkspace?: boolean
  /** 是否允许网络出站（默认 false：macOS 拒绝全部网络、Linux 断开网络命名空间）。 */
  allowNetwork?: boolean
  /** 取消信号，用户停止时立即终止子进程树。 */
  signal?: AbortSignal
  /** 子进程环境变量（由调用方传入白名单环境，未传时使用最小安全环境）。 */
  env?: NodeJS.ProcessEnv
}

/** 原生沙箱执行结果（与容器执行返回结构一致）。 */
export interface NativeProcessResult {
  /** 退出码，超时或启动失败为 -1。 */
  exitCode: number
  /** 标准输出（截断后）。 */
  stdout: string
  /** 标准错误（截断后）。 */
  stderr: string
  /** 是否超时。 */
  timedOut: boolean
  /** 是否因用户取消而终止。 */
  cancelled: boolean
  /** 输出是否被截断。 */
  truncated: boolean
}

/** 原生沙箱包装后的启动计划：直接交给 child_process.spawn 使用。 */
export interface NativeRunPlan {
  /** 实际启动的可执行文件（sandbox-exec / bwrap / 原命令）。 */
  command: string
  /** 启动参数列表。 */
  args: string[]
  /** 需要注入/覆盖的环境变量（无则为 undefined）。 */
  env?: Record<string, string>
}

/** 单路输出最大保留字符数（与容器沙箱保持一致）。 */
const MAX_NATIVE_OUTPUT_CHARS = 64 * 1024

/** 原生沙箱可用性缓存。 */
let nativeCache: { key: string; result: NativeSandboxAvailability } | null = null

/** macOS Seatbelt 可执行文件路径。 */
export const SEATBELT_BIN = '/usr/bin/sandbox-exec'

/** Linux bubblewrap 可执行文件默认命令（可用环境变量覆盖）。 */
export const BWRAP_DEFAULT_BIN = 'bwrap'

/** 读取原生沙箱开关：auto（默认）/ off（禁用原生后端）。 */
export function getNativeSandboxMode(): 'auto' | 'off' {
  // 读取集中配置的开关并转小写
  const raw = readSandboxEnv(SANDBOX_ENV.native, SANDBOX_DEFAULTS.native).toLowerCase()
  // 仅显式 off 时禁用，其余一律按自动探测处理
  return raw === 'off' ? 'off' : 'auto'
}

/** 读取 bubblewrap 可执行文件路径（默认 bwrap）。 */
export function getBwrapBin(): string {
  // 从集中配置读取环境变量覆盖值
  return readSandboxEnv(SANDBOX_ENV.bwrapBin, BWRAP_DEFAULT_BIN)
}

/** 判断当前平台对应的原生沙箱类型（macOS / Linux / Windows）。 */
export function getNativeSandboxKind(): NativeSandboxKind | null {
  // macOS 对应 Seatbelt
  if (process.platform === 'darwin') return 'seatbelt'
  // Linux 对应 bubblewrap
  if (process.platform === 'linux') return 'bubblewrap'
  // 阶段 39 修订：Windows 对应独立低完整性助手
  if (process.platform === 'win32') return 'windows'
  // 其他平台暂无原生后端
  return null
}

/** 阶段 39 修订：定位 Windows 原生沙箱助手 exe（打包后在 resources/win-sandbox，开发态在 desktop/resources/win-sandbox）。 */
export function getWindowsSandboxHelperPath(): string {
  // 环境变量显式覆盖优先（测试或高级部署使用）
  const override = readSandboxEnv(SANDBOX_ENV.winHelper, SANDBOX_DEFAULTS.winHelper)
  // 非空覆盖值直接返回
  if (override) return override
  // 打包安装后 electron-builder extraResources 复制到 process.resourcesPath/win-sandbox
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  // 存在 resourcesPath 时优先探测打包路径
  if (resourcesPath) {
    // 拼接安装目录下的助手路径（electron-builder extraResources 复制位置）
    const packaged = join(resourcesPath, 'win-sandbox', 'win-sandbox-helper.exe')
    // 文件存在直接返回
    if (existsSync(packaged)) return packaged
    // 兼容随 asarUnpack 打包到 app.asar.unpacked 的情况
    const unpacked = join(resourcesPath, 'app.asar.unpacked', 'resources', 'win-sandbox', 'win-sandbox-helper.exe')
    // 存在时同样直接返回
    if (existsSync(unpacked)) return unpacked
  }
  // 开发态候选：在 desktop 目录运行或在仓库根目录运行
  const cwd = process.cwd()
  // 组装候选路径列表
  const candidates = [
    // electron-vite dev 默认工作目录 desktop
    join(cwd, 'resources', 'win-sandbox', 'win-sandbox-helper.exe'),
    // 仓库根目录直接运行
    join(cwd, 'desktop', 'resources', 'win-sandbox', 'win-sandbox-helper.exe')
  ]
  // 返回第一个存在的路径，否则返回首选路径用于错误提示
  return candidates.find((item) => existsSync(item)) ?? candidates[0]
}

/** 阶段 39 修订：计算每个工作区独立的 Windows 沙箱临时目录（放在应用数据目录，不打进工作区快照）。 */
export function getWindowsSandboxTempDir(workspaceRoot: string): string {
  // 工作区绝对路径转小写后取哈希前 12 位作为隔离目录名
  const hash = createHash('sha256').update(resolve(workspaceRoot).toLowerCase()).digest('hex').slice(0, 12)
  // 本地应用数据根目录：优先 LOCALAPPDATA，其次 USERPROFILE\AppData\Local，最后用户主目录
  const localBase = process.env.LOCALAPPDATA || join(process.env.USERPROFILE || homedir(), 'AppData', 'Local')
  // 拼接应用专属沙箱临时根目录
  return join(localBase, 'fang-agent-desktop', 'win-sandbox-tmp', hash)
}

/** 阶段 39 修订：把容器内存配置（如 512m / 1g）解析为 MB 整数，供 Windows Job Object 复用集中配置。 */
export function parseSandboxMemoryMb(raw: string): number {
  // 匹配数字 + 可选单位 m/g/b
  const match = /^\s*(\d+(?:\.\d+)?)\s*([mg])?b?\s*$/i.exec(raw)
  // 不合法或非正数时回退 512MB
  if (!match) return 512
  // 解析数值
  const value = Number(match[1])
  // 非有限数回退默认
  if (!Number.isFinite(value) || value <= 0) return 512
  // 单位为 g 时换算为 MB
  const mb = match[2] && match[2].toLowerCase() === 'g' ? value * 1024 : value
  // 至少 64MB，避免误配置把正常进程直接压死
  return Math.max(64, Math.round(mb))
}

/** 阶段 39 修订：生成 Windows 原生沙箱内使用的环境变量（HOME/USERPROFILE/TEMP 均指向工作区或沙箱临时目录）。 */
export function buildWindowsNativeEnv(base: NodeJS.ProcessEnv | undefined, workspaceRoot: string, tempDir: string): Record<string, string> {
  // 先复用通用白名单环境与 Python 输出设置
  const env = buildNativeEnv(base)
  // HOME 指向工作区，避免工具把配置写进真实用户目录（低完整性也写不进去）
  env.HOME = resolve(workspaceRoot)
  // USERPROFILE 同样指向工作区
  env.USERPROFILE = resolve(workspaceRoot)
  // 标准临时目录变量
  env.TMP = tempDir
  // 兼容 Python tempfile / 各类工具
  env.TEMP = tempDir
  // TMPDIR 兼容部分跨平台脚本
  env.TMPDIR = tempDir
  // 返回最终环境
  return env
}

/** 阶段 39 修订：生成 Windows 原生沙箱启动计划（启动助手 exe，参数里携带工作区/目录/资源限制与原始命令）。 */
export function buildWindowsRunPlan(options: {
  /** 宿主机命令。 */
  command: string
  /** 命令参数。 */
  args: string[]
  /** 宿主机工作目录（位于工作区内）。 */
  cwd: string
  /** 宿主机工作区根目录。 */
  workspaceRoot: string
  /** 工作区是否只读（Skill 脚本使用）。 */
  readOnlyWorkspace?: boolean
  /** 调用方提供的环境变量白名单。 */
  env?: NodeJS.ProcessEnv
}): NativeRunPlan {
  // 解析工作区绝对路径
  const workspace = resolve(options.workspaceRoot)
  // 解析工作目录绝对路径
  const cwd = resolve(options.cwd)
  // 每个工作区独立的沙箱临时目录
  const tempDir = getWindowsSandboxTempDir(workspace)
  // 复用容器内存上限集中配置并解析为 MB
  const memoryMb = parseSandboxMemoryMb(readSandboxEnv(SANDBOX_ENV.containerMemory, SANDBOX_DEFAULTS.containerMemory))
  // 复用容器进程数上限集中配置
  const parsedProcesses = Number.parseInt(readSandboxEnv(SANDBOX_ENV.containerPidsLimit, SANDBOX_DEFAULTS.containerPidsLimit), 10)
  // 非法值回退 256
  const maxProcesses = Number.isFinite(parsedProcesses) && parsedProcesses > 0 ? parsedProcesses : 256
  // 助手参数列表
  const args: string[] = [
    // 工作区根目录
    '--workspace', workspace,
    // 当前工作目录
    '--cwd', cwd,
    // 沙箱临时目录
    '--temp-dir', tempDir,
    // 内存上限（MB）
    '--memory-mb', String(memoryMb),
    // 最大活动进程数
    '--max-processes', String(maxProcesses)
  ]
  // 只读工作区时追加只读标记
  if (options.readOnlyWorkspace) args.push('--readonly')
  // 命令分隔符与目标命令
  args.push('--', options.command, ...options.args)
  // 返回启动计划：命令为助手 exe，环境变量已做 Windows 适配
  return {
    command: getWindowsSandboxHelperPath(),
    args,
    env: buildWindowsNativeEnv(options.env, workspace, tempDir)
  }
}

/** 阶段 39 修订：按平台组装 shell 命令调用方式（Windows 用 cmd /d /s /c，Unix 用 sh -lc）。 */
export function buildNativeShellInvocation(command: string): { command: string; args: string[] } {
  // Windows 使用系统 cmd.exe 执行整条命令字符串
  if (process.platform === 'win32') {
    // 返回 cmd 参数：/d 禁用 AutoRun，/s 保留引号规则，/c 执行后退出
    return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', command] }
  }
  // macOS / Linux 使用登录 shell
  return { command: 'sh', args: ['-lc', command] }
}

/**
 * 探测系统原生沙箱是否可用（带缓存）。
 * macOS 检查 sandbox-exec 是否存在；Linux 执行 bwrap --version 检查安装与可执行性。
 */
export function isNativeSandboxAvailable(): NativeSandboxAvailability {
  // 原生沙箱开关关闭时直接返回不可用
  if (getNativeSandboxMode() === 'off') {
    return { available: false, reason: '已通过环境变量禁用原生沙箱' }
  }
  // 获取当前平台对应的原生沙箱类型
  const kind = getNativeSandboxKind()
  // 不支持的平台返回明确原因
  if (!kind) {
    return { available: false, reason: '当前平台暂不支持原生沙箱（请安装并启动 Docker Desktop 使用容器沙箱）' }
  }
  // 读取 bubblewrap 路径并参与缓存键计算
  const bwrapBin = getBwrapBin()
  // Windows 助手路径并参与缓存键计算
  const winHelper = kind === 'windows' ? getWindowsSandboxHelperPath() : ''
  // 缓存键由平台、类型与路径组成
  const cacheKey = `${process.platform}:${kind}:${kind === 'bubblewrap' ? bwrapBin : kind === 'windows' ? winHelper : SEATBELT_BIN}`
  // 命中缓存直接返回
  if (nativeCache && nativeCache.key === cacheKey) return nativeCache.result
  // 阶段 39 修订：Windows 检查助手 exe 是否存在
  if (kind === 'windows') {
    // 助手存在即视为可用（脚本编译/安装时产出）
    const ok = existsSync(winHelper)
    // 组装探测结果
    const result: NativeSandboxAvailability = ok
      ? { available: true, kind }
      : { available: false, kind, reason: `未找到 Windows 原生沙箱助手 ${winHelper}（请先运行 node scripts/build-win-sandbox-helper.mjs）` }
    // 写入缓存并返回
    nativeCache = { key: cacheKey, result }
    return result
  }
  // macOS：检查 sandbox-exec 文件是否存在
  if (kind === 'seatbelt') {
    // sandbox-exec 存在即视为可用
    const ok = existsSync(SEATBELT_BIN)
    // 组装探测结果
    const result: NativeSandboxAvailability = ok
      ? { available: true, kind }
      : { available: false, kind, reason: `未找到 ${SEATBELT_BIN}` }
    // 写入缓存并返回
    nativeCache = { key: cacheKey, result }
    return result
  }
  // Linux：执行 bwrap --version 探测（短超时避免卡住主进程）
  try {
    // 同步执行版本探测命令
    const probe = spawnSync(bwrapBin, ['--version'], { timeout: 2000, windowsHide: true, encoding: 'utf8' })
    // 退出码 0 视为可用
    if (probe.status === 0) {
      // 组装可用结果
      const result: NativeSandboxAvailability = { available: true, kind }
      // 写入缓存并返回
      nativeCache = { key: cacheKey, result }
      return result
    }
    // 命令存在但退出异常
    const result: NativeSandboxAvailability = {
      available: false,
      kind,
      reason: `bubblewrap（${bwrapBin}）不可用：${(probe.stderr || probe.error?.message || `退出码 ${probe.status}`).trim()}`
    }
    // 写入缓存并返回
    nativeCache = { key: cacheKey, result }
    return result
  } catch (error) {
    // 未安装或启动失败
    const result: NativeSandboxAvailability = {
      available: false,
      kind,
      reason: `bubblewrap（${bwrapBin}）不可用：${error instanceof Error ? error.message : String(error)}`
    }
    // 写入缓存并返回
    nativeCache = { key: cacheKey, result }
    return result
  }
}

/** 清空原生沙箱可用性缓存（测试或环境变化时调用）。 */
export function resetNativeSandboxCache(): void {
  // 清空缓存
  nativeCache = null
}

/** 把路径转义为 Seatbelt Scheme 字符串字面量内容（转义反斜杠与双引号）。 */
export function escapeSeatbeltPath(pathValue: string): string {
  // 先转义反斜杠再加转义双引号
  return resolve(pathValue).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * 生成 macOS Seatbelt 策略文本（纯函数，供执行与单测共用）。
 * 规则：默认允许读取系统文件，显式拒绝网络出站与所有文件写入，
 * 只放行工作区（非只读模式）与系统临时目录、/dev 标准流。
 */
export function buildSeatbeltProfile(options: {
  /** 宿主机工作区根目录。 */
  workspaceRoot: string
  /** 工作区是否只读。 */
  readOnlyWorkspace?: boolean
  /** 是否允许网络出站（默认 false）。 */
  allowNetwork?: boolean
}): string {
  // 工作区路径转义为 Scheme 字符串
  const workspace = escapeSeatbeltPath(options.workspaceRoot)
  // 逐行组装策略文本
  const lines: string[] = ['(version 1)', '(allow default)']
  // 默认禁止全部网络访问，显式允许时跳过
  if (!options.allowNetwork) lines.push('(deny network*)')
  // 禁止所有文件写入
  lines.push('(deny file-write*)')
  // 收集可写路径：工作区（非只读时）+ 临时目录 + 标准设备
  const writable: string[] = []
  // 非只读时允许写工作区
  if (!options.readOnlyWorkspace) writable.push(`(subpath "${workspace}")`)
  // macOS 临时目录与 /tmp 允许写（Python 临时文件、缓存等）
  writable.push('(subpath "/private/tmp")', '(subpath "/tmp")', '(subpath "/private/var/folders")')
  // 标准输出/错误/空设备允许写，保证命令输出正常
  writable.push('(literal "/dev/null")', '(literal "/dev/tty")', '(literal "/dev/stdout")', '(literal "/dev/stderr")')
  // 逐条放行可写路径
  for (const rule of writable) lines.push(`(allow file-write* ${rule})`)
  // 返回完整策略文本
  return lines.join('\n')
}

/** 组装 macOS Seatbelt 启动计划：sandbox-exec -p <profile> -- <command> <args...>。 */
export function buildSeatbeltRunPlan(options: {
  /** 宿主机工作区根目录。 */
  workspaceRoot: string
  /** 工作区是否只读。 */
  readOnlyWorkspace?: boolean
  /** 是否允许网络出站。 */
  allowNetwork?: boolean
  /** 要执行的命令。 */
  command: string
  /** 命令参数。 */
  args: string[]
}): NativeRunPlan {
  // 生成策略文本
  const profile = buildSeatbeltProfile(options)
  // 返回 sandbox-exec 启动计划；工作目录由 spawn cwd 指定
  return {
    command: SEATBELT_BIN,
    args: ['-p', profile, options.command, ...options.args],
    env: buildNativeEnv()
  }
}

/**
 * 组装 Linux bubblewrap 启动计划（纯函数，供执行与单测共用）。
 * 边界：只读根文件系统 + 独立网络/进程/IPC/UTS 命名空间 + /tmp 独立 tmpfs，
 * 只把工作区 bind 到原路径（只读模式用 ro-bind），工作目录固定为 cwd。
 */
export function buildBubblewrapRunPlan(options: {
  /** 宿主机工作区根目录。 */
  workspaceRoot: string
  /** 宿主机当前工作目录（位于工作区内）。 */
  cwd: string
  /** 工作区是否只读。 */
  readOnlyWorkspace?: boolean
  /** 是否允许网络出站。 */
  allowNetwork?: boolean
  /** 要执行的命令。 */
  command: string
  /** 命令参数。 */
  args: string[]
}): NativeRunPlan {
  // 解析绝对路径，避免相对路径导致 bind 失败
  const workspace = resolve(options.workspaceRoot)
  // 解析绝对工作目录
  const cwd = resolve(options.cwd)
  // 启动 bwrap 的参数列表
  const args: string[] = [
    // 父进程退出（超时或取消被杀）时自动结束沙箱内全部进程
    '--die-with-parent',
    // 创建新会话，脱离控制终端
    '--new-session'
  ]
  // 默认断开网络命名空间，显式允许网络时跳过
  if (!options.allowNetwork) args.push('--unshare-net')
  // 隔离进程与 IPC/UTS 命名空间
  args.push('--unshare-pid', '--unshare-ipc', '--unshare-uts')
  // 以只读方式挂载根文件系统
  args.push('--ro-bind', '/', '/')
  // 提供基础设备节点
  args.push('--dev', '/dev')
  // 挂载独立 proc
  args.push('--proc', '/proc')
  // 独立可写临时目录（退出即丢）
  args.push('--tmpfs', '/tmp')
  // 工作区按读写/只读模式重新挂到原路径，覆盖只读根上的同名目录
  args.push(options.readOnlyWorkspace ? '--ro-bind' : '--bind', workspace, workspace)
  // 切换到目标工作目录
  args.push('--chdir', cwd)
  // 注入环境变量
  args.push('--setenv', 'HOME', '/tmp', '--setenv', 'TMPDIR', '/tmp', '--setenv', 'WORKSPACE_ROOT', workspace)
  // 命令分隔符
  args.push('--', options.command, ...options.args)
  // 返回启动计划
  return { command: getBwrapBin(), args, env: undefined }
}

/** 生成原生沙箱内使用的环境变量（显式覆盖 HOME/TMP 到临时目录，避免写入宿主机用户目录）。 */
export function buildNativeEnv(base?: NodeJS.ProcessEnv): Record<string, string> {
  // 复制调用方传入的白名单环境变量并转成字符串值
  const env: Record<string, string> = {}
  // 遍历来源环境
  for (const [key, value] of Object.entries(base ?? process.env)) {
    // 跳过 undefined 项
    if (typeof value === 'string') env[key] = value
  }
  // 把 HOME 与 TMPDIR 指向沙箱内可写的 /tmp（Seatbelt 放行 /tmp，bwrap 挂载独立 tmpfs）
  env.HOME = '/tmp'
  // 临时目录同样指向 /tmp
  env.TMPDIR = '/tmp'
  // TMP 兼容部分工具
  env.TMP = '/tmp'
  // 关闭 Python 输出缓冲，保证流式输出及时
  env.PYTHONUNBUFFERED = '1'
  // Python 输出统一 UTF-8
  env.PYTHONIOENCODING = 'utf-8'
  // 返回最终环境
  return env
}

/**
 * 根据当前平台生成原生沙箱启动计划；平台不支持或已禁用时返回 null。
 */
export function buildNativeRunPlan(options: {
  /** 宿主机命令。 */
  command: string
  /** 命令参数。 */
  args: string[]
  /** 宿主机工作目录。 */
  cwd: string
  /** 宿主机工作区根目录。 */
  workspaceRoot: string
  /** 工作区是否只读。 */
  readOnlyWorkspace?: boolean
  /** 是否允许网络出站。 */
  allowNetwork?: boolean
  /** 调用方提供的环境变量白名单。 */
  env?: NodeJS.ProcessEnv
}): NativeRunPlan | null {
  // 获取当前平台原生沙箱类型
  const kind = getNativeSandboxKind()
  // 非支持平台返回 null
  if (!kind) return null
  // 阶段 39 修订：Windows 走助手启动计划（环境已指向工作区与沙箱临时目录）
  if (kind === 'windows') {
    return buildWindowsRunPlan({
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      workspaceRoot: options.workspaceRoot,
      readOnlyWorkspace: options.readOnlyWorkspace,
      env: options.env
    })
  }
  // 按类型组装启动计划
  const plan =
    kind === 'seatbelt'
      ? buildSeatbeltRunPlan({
          workspaceRoot: options.workspaceRoot,
          readOnlyWorkspace: options.readOnlyWorkspace,
          allowNetwork: options.allowNetwork,
          command: options.command,
          args: options.args
        })
      : buildBubblewrapRunPlan({
          workspaceRoot: options.workspaceRoot,
          cwd: options.cwd,
          readOnlyWorkspace: options.readOnlyWorkspace,
          allowNetwork: options.allowNetwork,
          command: options.command,
          args: options.args
        })
  // 把调用方传入的白名单环境变量合并进原生环境
  return { ...plan, env: buildNativeEnv(options.env) }
}

/** 收集原生沙箱子进程输出并做字符截断。 */
function createOutputCollector(): {
  /** 追加输出片段。 */
  append: (target: 'stdout' | 'stderr', chunk: Buffer) => void
  /** 返回最终输出。 */
  finish: () => { stdout: string; stderr: string; truncated: boolean }
} {
  // 标准输出缓存
  let stdout = ''
  // 标准错误缓存
  let stderr = ''
  // 截断标记
  let truncated = false
  // 返回收集器
  return {
    // 追加片段
    append(target, chunk) {
      // 阶段 39 修订：Windows 下原生沙箱里的 cmd 输出可能为 GBK，先按严格 UTF-8 解码失败再回退 GB18030
      const text =
        process.platform === 'win32'
          ? (() => {
              // 先尝试严格 UTF-8（Python / Node 等主动输出 UTF-8 的程序）
              try {
                return new TextDecoder('utf-8', { fatal: true }).decode(chunk)
              } catch {
                // 非 UTF-8 时按中文 Windows OEM 代码页 GB18030 解码
                return new TextDecoder('gb18030').decode(chunk)
              }
            })()
          : chunk.toString('utf8')
      // 按目标追加并限制长度
      if (target === 'stdout') {
        // 仍有空间才拼接
        if (stdout.length < MAX_NATIVE_OUTPUT_CHARS) {
          // 拼接并截断
          stdout = (stdout + text).slice(0, MAX_NATIVE_OUTPUT_CHARS)
          // 达到上限标记截断
          if (stdout.length >= MAX_NATIVE_OUTPUT_CHARS) truncated = true
        } else {
          // 已满标记截断
          truncated = true
        }
      } else if (stderr.length < MAX_NATIVE_OUTPUT_CHARS) {
        // 拼接错误输出并截断
        stderr = (stderr + text).slice(0, MAX_NATIVE_OUTPUT_CHARS)
        // 达到上限标记截断
        if (stderr.length >= MAX_NATIVE_OUTPUT_CHARS) truncated = true
      } else {
        // 错误输出已满也标记截断
        truncated = true
      }
    },
    // 返回最终输出
    finish() {
      // 返回输出与截断状态
      return { stdout, stderr, truncated }
    }
  }
}

/**
 * 在系统原生沙箱内执行命令（macOS Seatbelt / Linux bubblewrap）。
 * 超时或用户取消时杀掉整个子进程树；平台不支持时返回失败结果而不是静默放行。
 */
export function runInNativeSandbox(options: NativeRunOptions): Promise<NativeProcessResult> {
  // 已取消则立即返回
  if (options.signal?.aborted) {
    return Promise.resolve({ exitCode: -1, stdout: '', stderr: '', timedOut: false, cancelled: true, truncated: false })
  }
  // 组装启动计划
  const plan = buildNativeRunPlan(options)
  // 平台不支持时明确报错，避免无隔离执行
  if (!plan) {
    return Promise.resolve({
      exitCode: -1,
      stdout: '',
      stderr: '当前平台没有可用的原生沙箱后端',
      timedOut: false,
      cancelled: false,
      truncated: false
    })
  }
  // 返回 Promise
  return new Promise((resolvePromise) => {
    // 创建输出收集器
    const collector = createOutputCollector()
    // 是否超时
    let timedOut = false
    // 是否取消
    let cancelled = false
    // 是否已结算
    let settled = false
    // 启动沙箱包装进程
    const child = spawn(plan.command, plan.args, {
      cwd: options.cwd,
      // 优先使用原生沙箱环境（已覆盖 HOME/TMP），无则回退调用方环境
      env: plan.env ?? options.env ?? process.env,
      windowsHide: true
    })
    // 收集标准输出
    child.stdout?.on('data', (chunk: Buffer) => collector.append('stdout', chunk))
    // 收集标准错误
    child.stderr?.on('data', (chunk: Buffer) => collector.append('stderr', chunk))
    // 非交互命令关闭标准输入，避免子进程等待输入卡住
    child.stdin?.end()
    // 终止进程树（bwrap 带 --die-with-parent，沙箱内子进程会一并退出）
    const terminate = (): void => {
      // 杀掉包装进程树
      killProcessTree(child)
    }
    // 超时定时器
    const timer = setTimeout(() => {
      // 标记超时
      timedOut = true
      // 终止进程树
      terminate()
    }, Math.max(1000, options.timeoutMs))
    // 取消监听
    const onAbort = (): void => {
      // 标记取消
      cancelled = true
      // 终止进程树
      terminate()
    }
    // 绑定取消信号
    options.signal?.addEventListener('abort', onAbort, { once: true })
    // 启动失败
    child.on('error', (error) => {
      // 已结算则忽略
      if (settled) return
      // 标记结算并清理
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      // 收集输出
      const output = collector.finish()
      // 返回失败结果
      resolvePromise({
        exitCode: -1,
        stdout: output.stdout,
        stderr: `${output.stderr}${error.message}`,
        timedOut,
        cancelled,
        truncated: output.truncated
      })
    })
    // 进程退出
    child.on('close', (code) => {
      // 已结算则忽略
      if (settled) return
      // 标记结算并清理
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      // 收集输出
      const output = collector.finish()
      // 返回结果（超时/取消统一退出码 -1）
      resolvePromise({
        exitCode: timedOut || cancelled ? -1 : (code ?? -1),
        stdout: output.stdout,
        stderr: output.stderr,
        timedOut,
        cancelled,
        truncated: output.truncated
      })
    })
  })
}