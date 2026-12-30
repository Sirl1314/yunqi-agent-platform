/**
 * 本地文件与命令工具（阶段 5F）：
 * - file_read：读取工作区内文本文件（支持按行 offset/limit）；
 * - file_write：写入或追加文本文件；
 * - file_edit：按精确文本匹配替换文件内容；
 * - bash_tool：在工作区内执行系统命令（默认工作区根目录为 cwd）；
 * - run_python_script：执行工作区内 Python 脚本或内联代码。
 *
 * 所有工具执行前都必须经过 PermissionGate；路径统一走 WorkspaceSandbox 沙盒校验：
 * 工作区内按权限门控策略确认，工作区外必须先拿到用户的「允许一次 / 始终允许」授权。
 * 进程类工具不经过系统 shell 拼接参数（bash_tool 按设计走系统 shell 执行单条命令字符串），
 * 固定环境变量白名单、超时与输出截断，避免泄露宿主敏感环境变量或撑爆上下文。
 */
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, extname, resolve } from 'node:path'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'
// 编码质检：命令落盘后检查文本文件是否出现双重编码乱码或替换字符
import { inspectTextEncodingIssue } from '../../../shared/text-encoding'
import type { ToolDefinition, ToolExecutionContext } from '../tool-registry'
import type { SandboxPathInfo, WorkspaceSandbox } from '../workspace/sandbox'
import { evaluatePythonCode, evaluateShellCommand } from '../security/command-policy'
import { resolveSandboxBackend, runInContainer, toContainerPath } from '../security/container-sandbox'
// 阶段 39：系统原生沙箱执行器（macOS Seatbelt / Linux bubblewrap）
// 阶段 39 修订：原生沙箱执行与跨平台 shell/Python 调用构建
import { buildNativeShellInvocation, runInNativeSandbox } from '../security/native-sandbox'
// 阶段 16B：受保护路径（.git / 密钥 / .env）检查，文件与命令工具统一复用
import { evaluateProtectedPath, type ProtectedPathResult } from '../security/protected-path'
// 阶段 16A：统一终止子进程树，保证取消和超时路径跨平台一致
import { killProcessTree } from '../security/process-tree'
// 阶段 14B：文件修改历史记录器（可选注入，用于 diff 审查与回滚）
import type { FileHistoryStore } from '../file-history'
// 阶段 19A：工作区 glob/grep 与网页抓取工具
import { createSearchTools, type WebFetchDeps } from './search-tools'
// 阶段 19B：结构化批量补丁解析与内容应用纯函数
import { applyPatchToContent, parseApplyPatch } from '../../../shared/apply-patch'
// 阶段 19C：后台命令会话管理器（默认使用全局单例，测试可注入独立实例）
import { backgroundShellManager, type BackgroundShellManager } from './background-shell'
// 阶段 19C：本地图片查看工具
import { createImageTools } from './image-tools'
// 阶段 20A：命令执行前的工作区快照、执行后改动 diff、备份与回滚登记
import {
  backupWorkspaceFiles,
  createWorkspaceSnapshot,
  diffWorkspaceIndex,
  getCommandSnapshot,
  registerCommandSnapshot,
  restoreWorkspaceFiles,
  scanWorkspace,
  unregisterCommandSnapshot,
  type WorkspaceChanges
} from '../workspace-snapshot'

/** 单次读取文件的最大字节数：支持 .agent-data 中数千条宽表数据文件，超大文件仍可用 run_python_script 直接分析。 */
const MAX_READ_FILE_BYTES = 16 * 1024 * 1024
/** 单次写入内容的最大字节数。 */
const MAX_WRITE_BYTES = 1024 * 1024
/** 内联 Python 代码最大长度。 */
const MAX_PYTHON_CODE_LENGTH = 200 * 1024
/** 单路输出最大保留字符数。 */
const MAX_OUTPUT_CHARS = 64 * 1024
/** 单路原始输出最大保留字节数（允许 3~4 字节 UTF-8 中文，解码后再按字符数截断）。 */
const MAX_OUTPUT_BYTES = MAX_OUTPUT_CHARS * 4
/** 命令默认超时（阶段 16A：统一从共享运行时配置读取）。 */
const DEFAULT_BASH_TIMEOUT_MS = AGENT_RUNTIME_LIMITS.bashDefaultTimeoutMs
/** 命令最大超时。 */
const MAX_BASH_TIMEOUT_MS = AGENT_RUNTIME_LIMITS.bashMaxTimeoutMs
/** Python 默认超时。 */
const DEFAULT_PYTHON_TIMEOUT_MS = AGENT_RUNTIME_LIMITS.pythonDefaultTimeoutMs
/** Python 最大超时。 */
const MAX_PYTHON_TIMEOUT_MS = AGENT_RUNTIME_LIMITS.pythonMaxTimeoutMs
/** bash_tool 落盘编码质检覆盖的文本扩展名（网页、报告、数据、脚本等）。 */
const ENCODING_QA_EXTS = new Set([
  '.html', '.htm', '.xhtml', '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv',
  '.xml', '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.vue', '.py', '.sh', '.ps1', '.bat', '.sql', '.yaml', '.yml'
])
/** 单个文件编码质检最大读取字节数，避免大文件拖慢命令返回。 */
const ENCODING_QA_MAX_FILE_BYTES = 1024 * 1024
/** 单次命令最多质检的文件数。 */
const ENCODING_QA_MAX_FILES = 20

/**
 * 收集 bash_tool 本次新增/修改文本文件的编码异常告警。
 * 典型场景：Windows PowerShell 5.1 的 Invoke-WebRequest 把未声明 charset 的 UTF-8 网页按 ISO-8859-1 解码后再写盘，
 * 产出双重编码乱码文件；这里把问题直接回传给模型，促使其在交付前修正。
 * @param root 当前会话工作区根目录
 * @param changes 本次命令的改动集合
 */
function collectEncodingWarnings(
  root: string,
  changes: WorkspaceChanges | undefined
): Array<{ path: string; message: string }> {
  // 没有改动直接返回空列表
  if (!changes) return []
  // 结果列表
  const warnings: Array<{ path: string; message: string }> = []
  // 已检查过的相对路径，避免重复读取
  const seen = new Set<string>()
  // 合并新增与修改的文件列表
  const candidates = [...changes.created, ...changes.modified]
  // 逐个检查候选文件
  for (const relPath of candidates) {
    // 达到文件数上限停止
    if (warnings.length >= ENCODING_QA_MAX_FILES) break
    // 空路径或已检查过跳过
    if (!relPath || seen.has(relPath)) continue
    // 记录已检查
    seen.add(relPath)
    // 扩展名不在文本范围跳过
    if (!ENCODING_QA_EXTS.has(extname(relPath).toLowerCase())) continue
    // 拼出工作区内绝对路径
    const absPath = resolve(root, relPath)
    // 读取与检查过程异常时静默跳过，不影响命令结果
    try {
      // 读取文件元信息
      const info = statSync(absPath)
      // 非普通文件或超过大小上限跳过
      if (!info.isFile() || info.size > ENCODING_QA_MAX_FILE_BYTES) continue
      // 读取原始字节并检查编码问题
      const issue = inspectTextEncodingIssue(new Uint8Array(readFileSync(absPath)))
      // 有问题则记录告警
      if (issue) warnings.push({ path: relPath, message: issue })
    } catch {
      // 文件可能已被后续命令删除或不可读，忽略
    }
  }
  // 返回全部编码告警
  return warnings
}

/** 允许透传给本地子进程的环境变量白名单（Windows 与 Linux 常见项）。 */
const ENV_ALLOWLIST = [
  'PATH',
  'Path',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'LANG',
  'LC_ALL',
  'PATHEXT',
  'ComSpec',
  'COMSPEC',
  'PYTHONIOENCODING',
  'PYTHONUTF8'
]

/** 子进程执行结果。 */
interface ProcessResult {
  // 退出码，超时被杀时为 -1
  exitCode: number
  // 标准输出（已截断）
  stdout: string
  // 标准错误（已截断）
  stderr: string
  // 是否超时
  timedOut: boolean
  // 阶段 16A：是否因用户取消而终止
  cancelled: boolean
  // 输出是否被截断
  truncated: boolean
}

/** 本地工具创建选项。 */
export interface LocalToolsOptions {
  /** 当前会话的工作区沙盒实例。 */
  sandbox: WorkspaceSandbox
  /** 阶段 14B：文件修改历史记录器；提供后 file_write/file_edit 会保存前后快照供 diff 审查与回滚。 */
  fileHistory?: FileHistoryStore
  /** 阶段 19A：web_fetch 依赖注入（测试可替换 fetch 与 DNS 解析）。 */
  webFetchDeps?: WebFetchDeps
  /** 阶段 19C：后台命令会话管理器（不传时使用应用全局单例）。 */
  backgroundShellManager?: BackgroundShellManager
  /** 阶段 19C：是否启用后台命令工具（定时任务等无人值守入口应传 false，避免留下常驻进程）。 */
  enableBackgroundShell?: boolean
}

/** 把未知参数收敛成对象。 */
function asObject(args: unknown): Record<string, unknown> {
  // 只有对象才按字段读取，其余当空对象
  return args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
}

/** 读取字符串参数并去掉首尾空白。 */
function asTrimmedString(value: unknown): string {
  // 非字符串一律当空串
  return typeof value === 'string' ? value.trim() : ''
}

/** 读取可选数字参数（毫秒/行号等），非法值返回 undefined。 */
function asOptionalNumber(value: unknown): number | undefined {
  // 数字或数字字符串都接受
  const num = Number(value)
  // 非有限数字视为没传
  return Number.isFinite(num) ? num : undefined
}

/** 统一的失败结果结构（与 Skill 工具/MCP 工具约定一致）。 */
function fail(error: string, data?: unknown): { ok: false; error: string; data?: unknown } {
  // 有附加数据就带上，方便模型与界面排查
  return data === undefined ? { ok: false, error } : { ok: false, error, data }
}

/** 阶段 16B：把策略拒绝或策略审计写入工作区审计表（无 callId 或写入失败时静默跳过）。 */
function recordPolicyAudit(
  sandbox: WorkspaceSandbox,
  context: ToolExecutionContext | undefined,
  toolName: string,
  target: string,
  decision: 'deny' | 'policy_audit',
  detail: string
): void {
  // 没有调用 ID 无法关联审计记录
  if (!context?.callId) return
  try {
    // 委托沙盒写入当前租户/用户/会话作用域审计表
    sandbox.recordAudit({
      callId: context.callId,
      toolName,
      // 目标字段复用为命令或路径摘要，限制长度避免溢出
      targetPath: target.slice(0, 240),
      decision,
      // 详情限制长度并保留规则与原因
      detail: detail.slice(0, 500)
    })
  } catch {
    // 审计写入失败不影响安全拒绝本身
  }
}

/** 阶段 16B：文件类工具命中受保护路径时的统一拒绝结果（附带规则并留审计）。 */
function rejectProtectedPath(
  sandbox: WorkspaceSandbox,
  context: ToolExecutionContext | undefined,
  toolName: string,
  absPath: string,
  relativePath: string,
  result: ProtectedPathResult
): { ok: false; error: string; data: unknown } {
  // 写入拒绝审计，便于追溯 Agent 尝试访问敏感文件
  recordPolicyAudit(sandbox, context, toolName, absPath, 'deny', result.reason ?? '受保护路径拒绝访问')
  // 返回统一错误结构与规则标识
  return {
    ok: false,
    error: result.reason ?? '受保护路径禁止访问',
    data: {
      rule: result.rule ?? 'protected-path',
      path: relativePath
    }
  }
}

/** 解析并校验路径是否允许当前工具调用访问（工作区内或已获授权）。 */
function resolveToolPath(
  sandbox: WorkspaceSandbox,
  callId: string | undefined,
  input: string
): { info?: SandboxPathInfo; error?: string } {
  // 空路径直接返回可读错误
  if (!input) return { error: '缺少 path 参数' }
  try {
    // 沙盒解析绝对路径与越界状态
    const info = sandbox.resolve(input)
    // 工作区外必须已有「始终允许」或本次「允许一次」授权
    if (!sandbox.isAllowed(callId, info.absPath)) {
      return { error: `目标路径超出工作区且未获得授权：${info.absPath}` }
    }
    // 校验通过返回路径信息
    return { info }
  } catch (error) {
    // 解析失败返回可读原因
    return { error: error instanceof Error ? error.message : '路径解析失败' }
  }
}

/** 阶段 75：解析 Python 解释器命令，bash_tool 与 run_python_script 共用同一份配置。 */
export function resolvePythonCommand(): string {
  // 优先使用外部显式配置的 PYTHON 路径，其次按平台选默认命令
  const configured = process.env.PYTHON?.trim()
  // 配置存在直接采用，保证两个工具看到同一解释器
  if (configured) return configured
  // Windows 默认 python，Linux/macOS 默认 python3
  return process.platform === 'win32' ? 'python' : 'python3'
}

/**
 * 阶段 75：识别 PowerShell「退出码 0 但 stderr 已有错误”的假成功。
 * PowerShell 默认非终止错误不会改变退出码，bash_tool 仅看 exitCode 会把失败误判为成功。
 */
export function hasPowerShellStderrError(command: string, stderr: string): boolean {
  // stderr 为空不算失败
  if (!stderr.trim()) return false
  // 仅命令显式调用 powershell/pwsh 时才启用该判定，避免误伤普通程序日志
  if (!/\b(?:powershell|pwsh)(?:\.exe)?\b/i.test(command)) return false
  // 命中 PowerShell 标准错误记录特征即判为失败（中英文环境均包含 CategoryInfo / FullyQualifiedErrorId 等）
  return /CategoryInfo|FullyQualifiedErrorId|At line:|Write-Error|MethodInvocationException|RuntimeException|PSArgumentException|Exception:/i.test(
    stderr
  )
}

/** 组装白名单环境变量并注入工作区目录变量。 */
function buildToolEnv(workspaceRoot: string, pythonCommand: string = resolvePythonCommand()): NodeJS.ProcessEnv {
  // 结果环境对象
  const env: NodeJS.ProcessEnv = {}
  // 只复制白名单变量
  for (const key of ENV_ALLOWLIST) {
    // 存在才复制
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  // 阶段 75：把 run_python_script 实际使用的解释器同步给 shell，方便 bash_tool 调用同一 Python
  env.PYTHON = pythonCommand
  // 当 PYTHON 配置为绝对/相对路径时，把其所在目录前置进 PATH，保证 python 命令解析一致
  if (pythonCommand.includes('/') || pythonCommand.includes('\\')) {
    // 取解释器所在目录
    const pythonDir = dirname(pythonCommand)
    // 合并原 PATH 并把 Python 目录放最前
    const mergedPath = [pythonDir, env.PATH ?? env.Path ?? ''].filter(Boolean).join(delimiter)
    // Windows 同时写入 PATH/Path，兼容不同大小写读取方式
    if (process.platform === 'win32') {
      // 大写 PATH 供部分工具读取
      env.PATH = mergedPath
      // 常见 Path 供 cmd.exe 读取
      env.Path = mergedPath
    } else {
      // Unix 统一使用 PATH
      env.PATH = mergedPath
    }
  }
  // 注入当前工作区根目录，供脚本读取
  env.WORKSPACE_ROOT = workspaceRoot
  // 兼容常见脚本里的 WORKSPACE_DIR 变量名
  env.WORKSPACE_DIR = workspaceRoot
  // Python 输出不缓冲
  env.PYTHONUNBUFFERED = '1'
  // Python 使用 UTF-8 输出
  env.PYTHONIOENCODING = 'utf-8'
  // 返回环境
  return env
}

/**
 * 把子进程原始输出字节解码成字符串。
 * Windows 下 cmd 内置命令（dir/echo 等）按系统 OEM 代码页（中文系统为 GBK/CP936）输出，
 * 直接按 UTF-8 解码会乱码；这里先尝试严格 UTF-8（兼容 Python 等显式 UTF-8 输出），
 * 失败时回退 GB18030（GBK 超集）。非 Windows 平台统一按 UTF-8 解码。
 */
function decodeProcessOutput(buffer: Buffer): string {
  // 没有输出直接返回空串
  if (buffer.length === 0) return ''
  // Windows 需要兼容 OEM 代码页
  if (process.platform === 'win32') {
    // 第一优先：严格 UTF-8，兼容主动输出 UTF-8 的程序
    try {
      // fatal: true 遇到非法 UTF-8 字节会抛错，便于进入 GB18030 回退
      return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    } catch {
      // 非 UTF-8 输出按中文系统 OEM 代码页 GB18030 解码
      try {
        // GB18030 是 GBK 的超集，兼容中文 Windows cmd 输出
        return new TextDecoder('gb18030').decode(buffer)
      } catch {
        // 运行环境不支持 GB18030 时退回宽松 UTF-8，尽量保留可读内容
        return buffer.toString('utf8')
      }
    }
  }
  // Linux / macOS 默认按 UTF-8 解码
  return buffer.toString('utf8')
}

/**
 * 统一子进程执行器：超时强杀、stdout/stderr 各自截断到 64KB。
 * shell 为 true 时由系统 shell 解释整条命令字符串（bash_tool 使用）；
 * shell 为 false 时直接启动可执行文件并逐参数传递（run_python_script 使用，避免注入）。
 * 输出先按原始字节缓存，结束时统一解码，避免多字节中文被 chunk 边界截断。
 */
function runProcess(
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; shell: boolean; env: NodeJS.ProcessEnv; signal?: AbortSignal }
): Promise<ProcessResult> {
  // 返回 Promise，保证 close / error 只结算一次
  return new Promise((resolvePromise) => {
    // 阶段 16A：调用前已经取消时直接返回取消结果，不再启动子进程
    if (options.signal?.aborted) {
      // 返回取消占位结果
      resolvePromise({
        exitCode: -1,
        stdout: '',
        stderr: '',
        timedOut: false,
        cancelled: true,
        truncated: false
      })
      // 结束本次执行
      return
    }
    // 标准输出原始字节缓存
    const stdoutChunks: Buffer[] = []
    // 标准错误原始字节缓存
    const stderrChunks: Buffer[] = []
    // 已累计的标准输出字节数
    let stdoutBytes = 0
    // 已累计的标准错误字节数
    let stderrBytes = 0
    // 输出是否被截断
    let truncated = false
    // 是否已超时
    let timedOut = false
    // 阶段 16A：是否因用户取消而终止
    let cancelled = false
    // 是否已结算
    let settled = false
    // 启动子进程（windowsHide 避免闪黑框）
    const child = spawn(command, args, {
      // 工作目录固定在已授权的工作区内
      cwd: options.cwd,
      // 是否走系统 shell
      shell: options.shell,
      // 只透传白名单环境变量
      env: options.env,
      // Windows 下不弹出命令行窗口
      windowsHide: true
    })
    // 把输出片段追加到字节缓存并限制原始字节上限
    const appendChunk = (chunks: Buffer[], currentBytes: number, chunk: Buffer): number => {
      // 已达到字节上限，后续内容丢弃并标记截断
      if (currentBytes >= MAX_OUTPUT_BYTES) {
        // 标记截断
        truncated = true
        // 返回原字节数
        return currentBytes
      }
      // 计算当前片段还能保留多少字节
      const remaining = MAX_OUTPUT_BYTES - currentBytes
      // 片段超过剩余空间时只取前面部分
      if (chunk.length > remaining) {
        // 保留剩余允许的字节
        chunks.push(chunk.subarray(0, remaining))
        // 标记截断
        truncated = true
        // 返回达到上限后的总字节数
        return MAX_OUTPUT_BYTES
      }
      // 未超过上限时完整保留该片段
      chunks.push(chunk)
      // 返回累加后的字节数
      return currentBytes + chunk.length
    }
    // 统一读取并解码输出（结束或启动失败时调用）
    const collectOutput = (): { stdout: string; stderr: string } => {
      // 合并 stdout 字节并按编码策略解码
      let stdoutText = decodeProcessOutput(Buffer.concat(stdoutChunks))
      // 合并 stderr 字节并按编码策略解码
      let stderrText = decodeProcessOutput(Buffer.concat(stderrChunks))
      // 解码后字符数超过上限时截断 stdout
      if (stdoutText.length > MAX_OUTPUT_CHARS) {
        // 截取前 64K 字符
        stdoutText = stdoutText.slice(0, MAX_OUTPUT_CHARS)
        // 标记截断
        truncated = true
      }
      // 解码后字符数超过上限时截断 stderr
      if (stderrText.length > MAX_OUTPUT_CHARS) {
        // 截取前 64K 字符
        stderrText = stderrText.slice(0, MAX_OUTPUT_CHARS)
        // 标记截断
        truncated = true
      }
      // 返回最终文本
      return { stdout: stdoutText, stderr: stderrText }
    }
    // 收集标准输出
    child.stdout?.on('data', (chunk: Buffer) => {
      // 追加原始字节到 stdout 缓存
      stdoutBytes = appendChunk(stdoutChunks, stdoutBytes, chunk)
    })
    // 收集标准错误
    child.stderr?.on('data', (chunk: Buffer) => {
      // 追加原始字节到 stderr 缓存
      stderrBytes = appendChunk(stderrChunks, stderrBytes, chunk)
    })
    // 超时定时器：到点后杀整棵进程树
    const timer = setTimeout(() => {
      // 标记超时
      timedOut = true
      // 统一终止子进程树
      killProcessTree(child)
    }, options.timeoutMs)
    // 阶段 16A：取消监听器：用户点击停止后立即终止子进程树
    const onAbort = (): void => {
      // 标记为取消而非超时
      cancelled = true
      // 统一终止子进程树
      killProcessTree(child)
    }
    // 绑定外部取消信号
    options.signal?.addEventListener('abort', onAbort, { once: true })
    // 启动失败（例如 python 命令不存在）
    child.on('error', (error) => {
      // 已结算则忽略
      if (settled) return
      // 标记已结算并清理定时器与取消监听
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      // 取出已收到的输出
      const output = collectOutput()
      // 返回错误信息
      resolvePromise({
        exitCode: -1,
        stdout: output.stdout,
        stderr: `${output.stderr}${error.message}`,
        timedOut,
        cancelled,
        truncated
      })
    })
    // 进程结束
    child.on('close', (code) => {
      // 已结算则忽略
      if (settled) return
      // 标记已结算并清理定时器与取消监听
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      // 取出完整输出并解码
      const output = collectOutput()
      // 取消或超时统一返回 -1，其余用真实退出码
      resolvePromise({
        exitCode: timedOut || cancelled ? -1 : (code ?? -1),
        stdout: output.stdout,
        stderr: output.stderr,
        timedOut,
        cancelled,
        truncated
      })
    })
  })
}

/** 校验工作目录参数：未传默认工作区根目录，传了则必须已获得访问授权且是目录。 */
function resolveCwd(
  sandbox: WorkspaceSandbox,
  callId: string | undefined,
  rawCwd: string
): { cwd?: string; relativeCwd?: string; error?: string } {
  // 没传 cwd 默认用工作区根目录
  if (!rawCwd) return { cwd: sandbox.root, relativeCwd: '.' }
  // 解析并校验路径授权
  const resolved = resolveToolPath(sandbox, callId, rawCwd)
  // 校验失败直接返回错误
  if (!resolved.info) return { error: resolved.error }
  try {
    // 目录必须存在
    if (!existsSync(resolved.info.absPath)) return { error: `工作目录不存在：${resolved.info.absPath}` }
    // 必须是文件夹
    if (!statSync(resolved.info.absPath).isDirectory()) return { error: `工作目录不是文件夹：${resolved.info.absPath}` }
  } catch (error) {
    // stat 失败返回可读错误
    return { error: error instanceof Error ? error.message : '读取工作目录失败' }
  }
  // 返回已授权的目录
  return { cwd: resolved.info.absPath, relativeCwd: resolved.info.relativePath }
}

/** 把毫秒数限制在 [min, max] 区间。 */
function clampNumber(value: number, min: number, max: number): number {
  // 取整后夹紧
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** 为当前会话创建本地文件与命令工具列表。 */
export function createLocalTools(options: LocalToolsOptions): ToolDefinition[] {
  // 取出沙盒实例
  const { sandbox } = options
  // 阶段 10：判断当前工作区命令是否运行在隔离容器中，用于生成工具说明
  const initialSandboxBackend = resolveSandboxBackend({ workspaceRoot: sandbox.root, cwd: sandbox.root }).backend
  // 容器后端说明开关
  const containerSandboxReady = initialSandboxBackend === 'container'
  // 阶段 39：原生沙箱后端说明开关（macOS Seatbelt / Linux bubblewrap）
  const nativeSandboxReady = initialSandboxBackend === 'native'

  // file_read：读取工作区内文本文件
  const fileReadTool: ToolDefinition = {
    name: 'file_read',
    description:
      '读取当前工作区内的文本文件内容。按行读取用 offset/limit（默认 200 行，最大 1000 行）；读取超长单行或大文件分段可用 charOffset/maxChars（字符偏移从 0 开始）。返回 totalChars、startCharOffset、nextOffset/nextCharOffset 用于无损续读。路径优先使用相对工作区根目录的相对路径。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对于工作区根目录的文件路径，例如 reports/draft.md 或 .agent-data/xxx.json' },
        offset: { type: 'integer', description: '按行读取时的起始行号（从 1 开始），默认 1' },
        limit: { type: 'integer', description: '按行读取时最多读取行数，默认 200，最大 1000' },
        charOffset: { type: 'integer', description: '按字符偏移读取时的起始位置（从 0 开始）；传入后进入字符分块模式' },
        maxChars: { type: 'integer', description: '字符分块模式下本次最多读取字符数，可配合 nextCharOffset 连续读取完整文件' }
      },
      required: ['path'],
      additionalProperties: false
    },
    execute: async (args: unknown, context?: ToolExecutionContext) => {
      // 读取参数对象
      const data = asObject(args)
      // 取文件路径
      const pathInput = asTrimmedString(data.path)
      // 沙盒校验路径
      const resolved = resolveToolPath(sandbox, context?.callId, pathInput)
      // 校验失败返回可读错误
      if (!resolved.info) return fail(resolved.error ?? '路径不合法')
      // 阶段 16B：读取前检查是否命中 .git / 凭证等受保护路径
      const protectedResult = evaluateProtectedPath(resolved.info.absPath, sandbox.root)
      // 命中受保护路径直接拒绝并留审计
      if (protectedResult.protected) {
        return rejectProtectedPath(sandbox, context, 'file_read', resolved.info.absPath, resolved.info.relativePath, protectedResult)
      }
      // 目标绝对路径
      const absPath = resolved.info.absPath
      try {
        // 文件必须存在
        if (!existsSync(absPath)) return fail(`文件不存在：${resolved.info.relativePath}`)
        // 取文件信息
        const info = statSync(absPath)
        // 不允许读取目录
        if (!info.isFile()) return fail(`目标不是文件：${resolved.info.relativePath}`)
        // 超过读取上限直接拒绝
        if (info.size > MAX_READ_FILE_BYTES) {
          return fail(`文件过大（${info.size} 字节，上限 ${MAX_READ_FILE_BYTES} 字节），请改用 bash_tool 处理`)
        }
        // 读原始字节
        const buffer = readFileSync(absPath)
        // 含 NUL 字节视为二进制文件，拒绝按文本读取
        if (buffer.includes(0)) return fail('不支持读取二进制文件')
        // 按 UTF-8 解码文本
        const text = buffer.toString('utf8')
        // 按换行拆行（兼容 CRLF 与 LF）
        const lines = text.length === 0 ? [] : text.split(/\r?\n/)
        // 文件总字符数，供模型判断还有多少内容
        const totalChars = text.length
        // 显式传入 charOffset 或仅传 maxChars 时进入字符分块模式，支持超长单行与大文件无损续读
        const charOffsetInput = asOptionalNumber(data.charOffset)
        // 字符模式判定：charOffset 有值，或没有 offset/limit 但显式传了 maxChars
        const charMode = charOffsetInput !== undefined || (asOptionalNumber(data.maxChars) !== undefined && asOptionalNumber(data.offset) === undefined)
        // 字符分块模式
        if (charMode) {
          // 起始字符偏移（夹在 0 到文件总字符数）
          const startCharOffset = clampNumber(charOffsetInput ?? 0, 0, totalChars)
          // 剩余可读字符数
          const remainChars = Math.max(0, totalChars - startCharOffset)
          // 单次最大字符数：未显式传时读取剩余全部，最终由上下文塑形层按模型 token 预算分块
          const requestedMaxChars = asOptionalNumber(data.maxChars)
          // 限制在合法范围
          const maxChars = requestedMaxChars !== undefined
            ? clampNumber(requestedMaxChars, 1, AGENT_RUNTIME_LIMITS.toolOutputRawSafetyMaxChars)
            : remainChars
          // 本次结束偏移
          const endCharOffset = Math.min(totalChars, startCharOffset + maxChars)
          // 截取字符区间
          const content = text.slice(startCharOffset, endCharOffset)
          // 是否还有后续字符
          const truncated = endCharOffset < totalChars
          // 返回字符分块结果与续读游标
          return {
            ok: true,
            data: {
              path: resolved.info.relativePath,
              mode: 'char',
              charOffset: startCharOffset,
              startCharOffset,
              charsRead: content.length,
              totalChars,
              totalLines: lines.length,
              truncated,
              nextCharOffset: truncated ? endCharOffset : null,
              content
            }
          }
        }
        // 计算起始行（从 1 开始，最小 1）
        const offset = clampNumber(asOptionalNumber(data.offset) ?? 1, 1, Math.max(1, lines.length))
        // 计算读取行数（默认 200，最大 1000）
        const limit = clampNumber(asOptionalNumber(data.limit) ?? 200, 1, 1000)
        // 截取目标行区间
        const selected = lines.slice(offset - 1, offset - 1 + limit)
        // 起始行在整个文件中的字符偏移（用文本实际换行符长度累加，兼容 CRLF 与 LF）
        let startCharOffset = 0
        // 逐行累加前面所有行与换行符的长度
        for (let lineIndex = 0; lineIndex < offset - 1; lineIndex += 1) {
          // 当前行文本长度
          startCharOffset += lines[lineIndex].length
          // 检查换行是 CRLF 还是 LF，并加入对应长度
          startCharOffset += text.charCodeAt(startCharOffset) === 13 && text.charCodeAt(startCharOffset + 1) === 10 ? 2 : 1
        }
        // 拼接读取内容
        const content = selected.join('\n')
        // 是否还有后续未读行
        const truncated = offset - 1 + selected.length < lines.length
        // 下一行真实字符偏移（truncated 时按实际换行符长度计算，兼容 CRLF 的 2 字符换行）
        let nextLineCharOffset: number | null = null
        // 仅在还有后续行时计算
        if (truncated) {
          // 当前返回内容结束后的换行符起点
          const newlineStart = startCharOffset + content.length
          // 判断该换行是否为 CRLF
          const newlineLength = text.charCodeAt(newlineStart) === 13 && text.charCodeAt(newlineStart + 1) === 10 ? 2 : 1
          // 下一行起始字符偏移 = 换行符起点 + 换行符长度
          nextLineCharOffset = newlineStart + newlineLength
        }
        // 返回读取结果（补充总字符数、字符起点与续读游标，便于模型无损翻页）
        return {
          ok: true,
          data: {
            path: resolved.info.relativePath,
            mode: 'lines',
            offset,
            lines: selected.length,
            totalLines: lines.length,
            totalChars,
            startCharOffset,
            charOffset: startCharOffset,
            charsRead: content.length,
            nextOffset: truncated ? offset - 1 + selected.length + 1 : null,
            nextCharOffset: nextLineCharOffset,
            truncated,
            content
          }
        }
      } catch (error) {
        // 读取异常转可读提示
        return fail(error instanceof Error ? error.message : '读取文件失败')
      }
    }
  }

  // file_write：创建、覆盖或追加文本文件
  const fileWriteTool: ToolDefinition = {
    name: 'file_write',
    description:
      '在当前工作区内创建或写入文本文件（默认覆盖，append=true 时追加）。会自动创建不存在的父目录。需要用户确认；工作区外路径还需额外授权。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对于工作区根目录的文件路径' },
        content: { type: 'string', description: '要写入的完整文本内容' },
        append: { type: 'boolean', description: '为 true 时追加到文件末尾，默认 false 覆盖写入' }
      },
      required: ['path', 'content'],
      additionalProperties: false
    },
    execute: async (args: unknown, context?: ToolExecutionContext) => {
      // 读取参数对象
      const data = asObject(args)
      // 取文件路径
      const pathInput = asTrimmedString(data.path)
      // 写入内容必须是字符串
      if (typeof data.content !== 'string') return fail('缺少 content 参数（必须是字符串）')
      // 取写入内容
      const content = data.content
      // 计算内容字节数
      const bytes = Buffer.byteLength(content, 'utf8')
      // 超过大小上限拒绝写入
      if (bytes > MAX_WRITE_BYTES) return fail(`写入内容过大（${bytes} 字节，上限 ${MAX_WRITE_BYTES} 字节）`)
      // 沙盒校验路径
      const resolved = resolveToolPath(sandbox, context?.callId, pathInput)
      // 校验失败返回可读错误
      if (!resolved.info) return fail(resolved.error ?? '路径不合法')
      // 阶段 16B：写入前检查是否命中 .git / 凭证等受保护路径
      const protectedResult = evaluateProtectedPath(resolved.info.absPath, sandbox.root)
      // 命中受保护路径直接拒绝并留审计，避免覆盖 hooks 或密钥
      if (protectedResult.protected) {
        return rejectProtectedPath(sandbox, context, 'file_write', resolved.info.absPath, resolved.info.relativePath, protectedResult)
      }
      // 目标绝对路径
      const absPath = resolved.info.absPath
      // 是否追加模式
      const append = data.append === true
      try {
        // 目标已存在时校验不能是目录
        if (existsSync(absPath) && statSync(absPath).isDirectory()) {
          return fail(`目标是目录，不能写入：${resolved.info.relativePath}`)
        }
        // 记录写入前是否已存在
        const existed = existsSync(absPath)
        // 阶段 14B：写入前读取原文快照，供修改后 diff 审查与回滚
        let beforeContent: string | null = null
        // 仅文本且在读取上限内才保存快照
        if (existed && statSync(absPath).size <= MAX_READ_FILE_BYTES) {
          try {
            // 读取修改前文本
            const beforeBuffer = readFileSync(absPath)
            // 含 NUL 视为二进制，不记录文本快照
            if (!beforeBuffer.includes(0)) beforeContent = beforeBuffer.toString('utf8')
          } catch {
            // 读取失败时不记录快照，不影响写入
          }
        }
        // 自动创建父目录
        mkdirSync(dirname(absPath), { recursive: true })
        // 追加还是覆盖写入
        if (append) {
          // 追加到文件末尾
          appendFileSync(absPath, content, 'utf8')
        } else {
          // 覆盖写入整个文件
          writeFileSync(absPath, content, 'utf8')
        }
        // 阶段 14B：记录本次修改的前后快照与 diff
        let changeId: string | undefined
        // 新文件或成功拿到原文文本时记录
        if (options.fileHistory && (!existed || beforeContent !== null)) {
          // 追加模式的成功后文本为原文 + 新内容，覆盖模式为写入内容
          const afterContent = append ? `${beforeContent ?? ''}${content}` : content
          // 写入历史记录
          const change = options.fileHistory.record({
            workspaceRoot: sandbox.root,
            absPath,
            relativePath: resolved.info.relativePath,
            operation: existed ? (append ? 'append' : 'overwrite') : 'create',
            beforeContent,
            afterContent
          })
          // 记录成功时带回变更 ID
          if (change) changeId = change.id
        }
        // 返回写入结果
        return {
          ok: true,
          data: { path: resolved.info.relativePath, bytes, created: !existed, appended: append, changeId }
        }
      } catch (error) {
        // 写入失败返回可读原因
        return fail(error instanceof Error ? error.message : '写入文件失败')
      }
    }
  }

  // file_edit：精确文本替换
  const fileEditTool: ToolDefinition = {
    name: 'file_edit',
    description:
      '在当前工作区内编辑文本文件：把 old_string 精确替换为 new_string。默认要求 old_string 在文件中唯一匹配，replace_all=true 时替换全部匹配。需要用户确认；工作区外路径还需额外授权。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对于工作区根目录的文件路径' },
        old_string: { type: 'string', description: '要被替换的原文（必须与文件内容完全一致，含空白与缩进）' },
        new_string: { type: 'string', description: '替换后的新文本' },
        replace_all: { type: 'boolean', description: '为 true 时替换所有匹配项，默认 false 仅允许唯一匹配' }
      },
      required: ['path', 'old_string', 'new_string'],
      additionalProperties: false
    },
    execute: async (args: unknown, context?: ToolExecutionContext) => {
      // 读取参数对象
      const data = asObject(args)
      // 取文件路径
      const pathInput = asTrimmedString(data.path)
      // 取原文与新文本（不做 trim，保留缩进空白）
      const oldString = typeof data.old_string === 'string' ? data.old_string : ''
      // 新文本允许为空串（表示删除匹配内容）
      const newString = typeof data.new_string === 'string' ? data.new_string : ''
      // 原文本不能为空
      if (!oldString) return fail('old_string 不能为空')
      // 新旧完全一致没有意义
      if (oldString === newString) return fail('old_string 与 new_string 相同，无需修改')
      // 是否替换全部
      const replaceAll = data.replace_all === true
      // 沙盒校验路径
      const resolved = resolveToolPath(sandbox, context?.callId, pathInput)
      // 校验失败返回可读错误
      if (!resolved.info) return fail(resolved.error ?? '路径不合法')
      // 阶段 16B：编辑前检查是否命中受保护路径
      const protectedResult = evaluateProtectedPath(resolved.info.absPath, sandbox.root)
      // 命中受保护路径直接拒绝并留审计
      if (protectedResult.protected) {
        return rejectProtectedPath(sandbox, context, 'file_edit', resolved.info.absPath, resolved.info.relativePath, protectedResult)
      }
      // 目标绝对路径
      const absPath = resolved.info.absPath
      try {
        // 文件必须存在
        if (!existsSync(absPath)) return fail(`文件不存在：${resolved.info.relativePath}`)
        // 取文件信息
        const info = statSync(absPath)
        // 只能编辑文件
        if (!info.isFile()) return fail(`目标不是文件：${resolved.info.relativePath}`)
        // 超过读取上限拒绝编辑
        if (info.size > MAX_READ_FILE_BYTES) return fail('文件过大，无法编辑')
        // 读取原文本
        const buffer = readFileSync(absPath)
        // 含 NUL 视为二进制文件
        if (buffer.includes(0)) return fail('不支持编辑二进制文件')
        // 解码文本
        const text = buffer.toString('utf8')
        // 统计匹配次数（按非重叠切分）
        const occurrences = text.split(oldString).length - 1
        // 没找到匹配
        if (occurrences === 0) return fail(`未在文件中找到要替换的文本：${resolved.info.relativePath}`)
        // 多处匹配且未允许全部替换
        if (occurrences > 1 && !replaceAll) {
          return fail(`要替换的文本在文件中出现 ${occurrences} 次，请提供更多上下文或设置 replace_all=true`)
        }
        // 执行替换
        const nextText = replaceAll
          ? text.split(oldString).join(newString)
          : text.replace(oldString, newString)
        // 写回文件
        writeFileSync(absPath, nextText, 'utf8')
        // 阶段 14B：记录编辑前后的文本快照与 diff，供界面审查和回滚
        const change = options.fileHistory?.record({
          workspaceRoot: sandbox.root,
          absPath,
          relativePath: resolved.info.relativePath,
          operation: 'edit',
          beforeContent: text,
          afterContent: nextText
        })
        // 返回替换结果，附带变更记录 ID
        return {
          ok: true,
          data: {
            path: resolved.info.relativePath,
            replaced: replaceAll ? occurrences : 1,
            bytes: Buffer.byteLength(nextText, 'utf8'),
            changeId: change?.id
          }
        }
      } catch (error) {
        // 编辑失败返回可读原因
        return fail(error instanceof Error ? error.message : '编辑文件失败')
      }
    }
  }

  // 阶段 19B：apply_patch，多文件结构化补丁
  const applyPatchTool: ToolDefinition = {
    name: 'apply_patch',
    description:
      '在当前工作区内原子地应用结构化补丁（Codex apply_patch 风格），一次可新增、更新、删除多个文件。格式：以 *** Begin Patch 开头、*** End Patch 结尾；新增用 *** Add File: 路径 后接 + 开头的行；更新用 *** Update File: 路径 后接一个或多个 @@ 修改块，块内空格前缀为上下文、- 为删除、+ 为新增；删除用 *** Delete File: 路径。更新块按上下文在文件中唯一匹配，建议包含足够上下文行；同一路径不能重复操作；任一步失败会回滚本次已写入的文件。适合多文件或大段修改，替代多次 file_edit；需要用户确认，工作区外路径还需额外授权。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        patch: {
          type: 'string',
          description: '完整的 *** Begin Patch ... *** End Patch 补丁文本'
        }
      },
      required: ['patch'],
      additionalProperties: false
    },
    execute: async (args: unknown, context?: ToolExecutionContext) => {
      // 读取入参
      const data = asObject(args)
      // 补丁必须是字符串
      const patch = typeof data.patch === 'string' ? data.patch : ''
      // 空补丁直接拒绝
      if (!patch.trim()) return fail('缺少 patch 参数')
      // 解析补丁文本为结构化文件操作
      const parsed = parseApplyPatch(patch)
      // 解析失败返回可读错误
      if (!parsed.ok) return fail(parsed.error)
      // 计划执行的变更列表
      const planned: Array<{
        path: string
        relativePath: string
        absPath: string
        operation: 'create' | 'edit' | 'delete'
        beforeContent: string | null
        afterContent: string
        replaced: number
        addedLines: number
      }> = []
      // 逐个操作做路径授权、受保护路径检查与内容预计算
      for (const operation of parsed.operations) {
        // 沙盒解析并校验路径是否已授权
        const resolved = resolveToolPath(sandbox, context?.callId, operation.path)
        // 路径不合法或越界未授权
        if (!resolved.info) return fail(resolved.error ?? `路径不合法：${operation.path}`)
        // 取绝对路径与相对路径
        const absPath = resolved.info.absPath
        // 相对路径统一展示
        const relativePath = resolved.info.relativePath
        // 命中受保护路径直接拒绝并写审计
        const protectedResult = evaluateProtectedPath(absPath, sandbox.root)
        // 受保护路径拒绝
        if (protectedResult.protected) {
          return rejectProtectedPath(sandbox, context, 'apply_patch', absPath, relativePath, protectedResult)
        }
        // 新增文件操作
        if (operation.kind === 'add') {
          // 目标已存在则拒绝，避免静默覆盖
          if (existsSync(absPath)) return fail(`新增文件失败，目标已存在：${relativePath}`)
          // 计算内容字节数
          const bytes = Buffer.byteLength(operation.content, 'utf8')
          // 超过单文件上限拒绝
          if (bytes > AGENT_RUNTIME_LIMITS.applyPatchMaxFileBytes) {
            return fail(`新增文件过大：${relativePath}（上限 ${AGENT_RUNTIME_LIMITS.applyPatchMaxFileBytes} 字节）`)
          }
          // 记录新增计划
          planned.push({
            path: operation.path,
            relativePath,
            absPath,
            operation: 'create',
            beforeContent: null,
            afterContent: operation.content,
            replaced: 0,
            addedLines: operation.lineCount
          })
          continue
        }
        // 更新与删除都要求目标已存在且是文本文件
        if (!existsSync(absPath)) return fail(`文件不存在：${relativePath}`)
        // 取文件信息
        const info = statSync(absPath)
        // 目标必须是文件
        if (!info.isFile()) return fail(`目标不是文件：${relativePath}`)
        // 超过单文件上限拒绝处理
        if (info.size > AGENT_RUNTIME_LIMITS.applyPatchMaxFileBytes) {
          return fail(`文件过大，无法应用补丁：${relativePath}（上限 ${AGENT_RUNTIME_LIMITS.applyPatchMaxFileBytes} 字节）`)
        }
        // 读取原始字节
        const buffer = readFileSync(absPath)
        // 含 NUL 视为二进制文件拒绝
        if (buffer.includes(0)) return fail(`不支持对二进制文件应用补丁：${relativePath}`)
        // 解码原文本
        const beforeContent = buffer.toString('utf8')
        // 删除文件操作
        if (operation.kind === 'delete') {
          // 记录删除计划（afterContent 空串仅用于历史记录展示）
          planned.push({
            path: operation.path,
            relativePath,
            absPath,
            operation: 'delete',
            beforeContent,
            afterContent: '',
            replaced: 0,
            addedLines: 0
          })
          continue
        }
        // 更新文件操作：在内存中应用全部修改块
        const appliedContent = applyPatchToContent(beforeContent, operation.hunks, relativePath)
        // 应用失败返回具体修改块错误
        if (!appliedContent.ok) return fail(appliedContent.error)
        // 更新后内容大小检查
        const afterBytes = Buffer.byteLength(appliedContent.content, 'utf8')
        // 超过上限拒绝
        if (afterBytes > AGENT_RUNTIME_LIMITS.applyPatchMaxFileBytes) {
          return fail(`更新后文件过大：${relativePath}（上限 ${AGENT_RUNTIME_LIMITS.applyPatchMaxFileBytes} 字节）`)
        }
        // 记录更新计划
        planned.push({
          path: operation.path,
          relativePath,
          absPath,
          operation: 'edit',
          beforeContent,
          afterContent: appliedContent.content,
          replaced: appliedContent.replacements,
          addedLines: 0
        })
      }
      // 已写入文件的变更列表，用于失败回滚
      const appliedChanges: typeof planned = []
      try {
        // 依次写盘
        for (const change of planned) {
          // 删除文件
          if (change.operation === 'delete') {
            // 删除目标文件
            rmSync(change.absPath, { force: true })
          } else {
            // 创建父目录
            mkdirSync(dirname(change.absPath), { recursive: true })
            // 写入新增或更新后的内容
            writeFileSync(change.absPath, change.afterContent, 'utf8')
          }
          // 记录已执行变更
          appliedChanges.push(change)
        }
      } catch (error) {
        // 任一步失败时逆序回滚已写入文件
        for (const change of [...appliedChanges].reverse()) {
          try {
            // 原文件不存在则删除新建文件
            if (change.beforeContent === null) {
              rmSync(change.absPath, { force: true })
            } else {
              // 恢复原内容
              mkdirSync(dirname(change.absPath), { recursive: true })
              writeFileSync(change.absPath, change.beforeContent, 'utf8')
            }
          } catch {
            // 单文件回滚失败不中断其余回滚
          }
        }
        // 返回失败原因
        return fail(`应用补丁失败并已尝试回滚：${error instanceof Error ? error.message : '未知错误'}`)
      }
      // 写入文件修改历史并组装返回结果
      const files = planned.map((change) => {
        // 记录历史快照（若注入了 fileHistory）
        const record = options.fileHistory?.record({
          workspaceRoot: sandbox.root,
          absPath: change.absPath,
          relativePath: change.relativePath,
          operation: change.operation,
          beforeContent: change.beforeContent,
          afterContent: change.afterContent
        })
        // 返回单文件摘要
        return {
          path: change.relativePath,
          operation: change.operation,
          replacements: change.replaced,
          addedLines: change.addedLines,
          changeId: record?.id
        }
      })
      // 返回成功结果
      return {
        ok: true,
        data: {
          fileCount: files.length,
          files,
          changeIds: files.map((file) => file.changeId).filter((id): id is string => Boolean(id))
        }
      }
    }
  }

  // 阶段 75：按平台区分 shell 探测语法，Windows cmd.exe 下禁止提示 POSIX 的 || true / ; true
  const shellProbeRule =
    process.platform === 'win32'
      ? 'Windows 下当前命令实际由 cmd.exe 执行：探测缺失命令用 `where 名称 >nul 2>&1` 并配合 `if errorlevel 1`，禁止使用 POSIX 的 `|| true` 或 `; true`；复杂 PowerShell 脚本先写入 .ps1 文件再执行 `powershell -NoProfile -ExecutionPolicy Bypass -File xxx.ps1`，脚本开头加 `$ErrorActionPreference = "Stop"`，避免非终止错误被当成成功。'
      : '探测环境时把可能缺失的工具/导入用 `|| true` 或末尾追加 `; true` 收尾，不要把正常探测显示成命令失败。'
  // 阶段 75：明确 PowerShell 非终止错误会被识别为失败，提醒模型不要只看着退出码为 0 就继续
  const powershellStderrRule =
    process.platform === 'win32'
      ? '若 PowerShell 退出码为 0 但 stderr 包含 CategoryInfo / FullyQualifiedErrorId 等错误记录，本工具会直接按失败返回，请先修复脚本再继续。'
      : ''
  // bash_tool：在工作区内执行系统命令
  const bashTool: ToolDefinition = {
    name: 'bash_tool',
    description: containerSandboxReady
      ? '在当前工作区的隔离 Linux 容器内执行 shell 命令（sh -lc），工作区挂载在 /workspace，容器无网络且根文件系统只读。返回退出码、stdout 与 stderr。shell 退出码取最后一条子命令的退出状态，探测环境时把可能缺失的工具/导入用 `|| true` 或不影响结论的方式收尾（或末尾追加 `; true`），不要把正常探测显示为命令失败。按需确认模式下每次执行都需要用户确认；禁止直接访问 .git / .env / 密钥等受保护路径；容器不可用时不会静默降级，会明确提示（按需确认 / 始终询问模式要求二次确认宿主机执行，全部允许模式自动降级并留审计）。'
      : nativeSandboxReady
        ? `在当前工作区的系统原生沙箱内执行 shell 命令（${process.platform === 'win32' ? 'Windows 使用 cmd.exe /d /s /c' : 'sh -lc'}）：${process.platform === 'win32' ? '禁止写入工作区外文件，限制内存与进程数，助手退出自动清理子进程；网络出站由应用层命令策略审计/拦截' : '禁止网络出站，只允许写入当前工作区与临时目录'}。返回退出码、stdout 与 stderr。shell 退出码取最后一条子命令的退出状态，${shellProbeRule}${powershellStderrRule}按需确认模式下每次执行都需要用户确认；禁止直接访问 .git / .env / 密钥等受保护路径。保存网页或文本文件时注意编码：优先用 web_fetch 抓取网页；Windows PowerShell 5.1 的 Invoke-WebRequest 在响应未声明 charset 时会按 ISO-8859-1 解码导致中文乱码，下载原始文件请用 -OutFile 或 curl.exe 保存原始字节，落盘后确认文本中文显示正常。`
        : `在当前工作区目录内执行系统命令（Windows 走 cmd.exe，Linux/macOS 走系统 shell），返回退出码、stdout 与 stderr。shell 退出码取最后一条子命令的退出状态，${shellProbeRule}${powershellStderrRule}按需确认模式下每次执行都需要用户确认；禁止直接访问 .git / .env / 密钥等受保护路径；容器沙箱不可用时不会静默降级，会明确提示（按需确认 / 始终询问模式要求二次确认宿主机执行，全部允许模式自动降级并留审计）。保存网页或文本文件时注意编码：优先用 web_fetch 抓取网页；Windows PowerShell 5.1 的 Invoke-WebRequest 在响应未声明 charset 时会按 ISO-8859-1 解码导致中文乱码，下载原始文件请用 -OutFile 或 curl.exe 保存原始字节，落盘后确认文本中文显示正常。`,
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的完整命令字符串' },
        cwd: { type: 'string', description: '可选，命令执行目录（相对工作区根目录）；默认工作区根目录' },
        timeout_ms: { type: 'integer', description: '可选，超时毫秒数，默认 30000，最大 120000' }
      },
      required: ['command'],
      additionalProperties: false
    },
    // 阶段 16A：外层执行契约最大超时与工具最大超时一致，防止绕过工具内上限
    timeoutMs: MAX_BASH_TIMEOUT_MS,
    execute: async (args: unknown, context?: ToolExecutionContext) => {
      // 读取参数对象
      const data = asObject(args)
      // 取命令文本并去首尾空白
      const command = asTrimmedString(data.command)
      // 空命令拒绝
      if (!command) return fail('缺少 command 参数')
      // 解析并校验 cwd
      const cwdResult = resolveCwd(sandbox, context?.callId, asTrimmedString(data.cwd))
      // 校验失败返回错误
      if (!cwdResult.cwd) return fail(cwdResult.error ?? '工作目录不合法')
      // 阶段 10：选择执行后端（Docker 容器优先，不可用回退宿主机策略）
      const sandboxDecision = resolveSandboxBackend({ workspaceRoot: sandbox.root, cwd: cwdResult.cwd })
      // 阶段 9：命令安全策略检查（危险命令、工作区外路径、越界相对路径）
      const policy = evaluateShellCommand(command, {
        workspaceRoot: sandbox.root,
        cwd: cwdResult.cwd,
        skipPathCheck: sandboxDecision.backend === 'container'
      })
      // 策略拒绝时直接返回可读原因与规则标识
      if (!policy.allowed) {
        // 阶段 16B：把策略拒绝与受保护路径命中写入审计
        recordPolicyAudit(
          sandbox,
          context,
          'bash_tool',
          command,
          'deny',
          `${policy.reason ?? '命令被安全策略拒绝'}${policy.protectedPath ? `；命中=${policy.protectedPath.token}` : ''}`
        )
        return fail(policy.reason ?? '命令被安全策略拒绝', {
          rule: policy.rule,
          protectedPath: policy.protectedPath,
          networkEgress: policy.networkEgress
        })
      }
      // 阶段 16B：出网策略为 audit/allowlist 放行时写入策略审计记录
      if (policy.networkEgress?.detected) {
        recordPolicyAudit(
          sandbox,
          context,
          'bash_tool',
          command,
          'policy_audit',
          `出网策略=${policy.networkEgress.policy}；${policy.networkEgress.summary}`
        )
      }
      // 计算超时时间
      const timeoutMs = clampNumber(
        asOptionalNumber(data.timeout_ms) ?? DEFAULT_BASH_TIMEOUT_MS,
        1000,
        MAX_BASH_TIMEOUT_MS
      )
      // 阶段 20A：执行前对工作区做快照，并备份全部可备份文件用于回滚（有界）
      const beforeSnapshot = await createWorkspaceSnapshot(sandbox.root)
      // 执行前全量备份（新增文件无需备份，回滚时直接删除）
      const backup = await backupWorkspaceFiles(sandbox.root, beforeSnapshot.id)
      // 阶段 39 修订：原生沙箱 shell 调用按平台构建（Windows cmd.exe / Unix sh）
      const nativeShell = buildNativeShellInvocation(command)
      // 后端选择：容器内用 sh；原生沙箱按平台；否则宿主机系统 shell
      const result =
        sandboxDecision.backend === 'container'
          ? await runInContainer({
              command: 'sh',
              args: ['-lc', command],
              cwd: cwdResult.cwd,
              workspaceRoot: sandbox.root,
              timeoutMs,
              // 阶段 16A：把统一工具取消信号传入容器执行器
              signal: context?.signal
            })
          : sandboxDecision.backend === 'native'
            ? await runInNativeSandbox({
                command: nativeShell.command,
                args: nativeShell.args,
                cwd: cwdResult.cwd,
                workspaceRoot: sandbox.root,
                timeoutMs,
                // 透传白名单环境变量，原生沙箱会再覆盖 HOME/TMP 到临时目录
                env: buildToolEnv(sandbox.root),
                // 阶段 16A：把统一工具取消信号传入原生沙箱执行器
                signal: context?.signal
              })
            : await runProcess(command, [], {
                cwd: cwdResult.cwd,
                timeoutMs,
                shell: true,
                env: buildToolEnv(sandbox.root),
                // 阶段 16A：把统一工具取消信号传入宿主机子进程
                signal: context?.signal
              })
      // 阶段 20A：执行后重新扫描工作区，diff 出本次命令的改动
      const afterScan = await scanWorkspace(sandbox.root)
      // 对比前后索引得出改动集合
      const changes = diffWorkspaceIndex(beforeSnapshot.index, afterScan.index)
      // 改动摘要与回滚信息（无改动时保持 undefined）
      let changesSummary: WorkspaceChanges | undefined
      let snapshotId: string | undefined
      let rollbackWarning: string | undefined
      // 有任意改动才登记快照
      if (changes.createdTotal > 0 || changes.modifiedTotal > 0 || changes.deletedTotal > 0) {
        // 登记快照记录，供 workspace_rollback 回滚
        registerCommandSnapshot({ snapshot: beforeSnapshot, changes, backup, toolName: 'bash_tool' })
        // 填充返回字段
        changesSummary = changes
        snapshotId = beforeSnapshot.id
        // 已备份集合
        const backedUpSet = new Set(backup.backedUp)
        // 统计被改但未备份的文件数（超出字节/单文件上限）
        const unbackedChanged = [...changes.modified, ...changes.deleted].filter((rel) => !backedUpSet.has(rel)).length
        // 有未备份的改动文件时明确提示回滚受限
        if (unbackedChanged > 0) {
          rollbackWarning = `有 ${unbackedChanged} 个被改动的文件未备份（超出单文件或总字节上限），回滚时无法恢复这些文件`
        }
      }
      // 对本次命令新增/修改的文本文件做编码质检，发现乱码直接随结果回传
      const encodingWarnings = collectEncodingWarnings(sandbox.root, changesSummary)
      // 组装返回数据：附带沙箱风险提示与出网审计信息，确保降级不是静默发生
      const resultData = {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
        cancelled: result.cancelled,
        truncated: result.truncated,
        cwd: cwdResult.relativeCwd,
        backend: sandboxDecision.backend,
        sandboxRisk: sandboxDecision.risk,
        sandboxWarning: sandboxDecision.warning,
        networkEgress: policy.networkEgress,
        // 阶段 20A：本次命令的工作区改动与回滚凭据
        changes: changesSummary,
        snapshotId,
        rollbackWarning,
        // 落盘编码质检告警：非空时必须在交付前修复或重新抓取
        encodingWarnings,
        encodingWarningHint:
          encodingWarnings.length > 0
            ? '检测到落盘文本疑似编码异常（如 PowerShell 5.1 Invoke-WebRequest 把 UTF-8 按 ISO-8859-1 解码）。请改用 web_fetch 抓取，或用 -OutFile/curl.exe 保存原始字节，修正后重新检查中文内容再交付。'
            : undefined
      }
      // 用户取消优先于其他错误，直接返回可读原因
      if (result.cancelled) return fail('命令执行已取消', resultData)
      // 超时按失败返回
      if (result.timedOut) return fail(`命令执行超时（${timeoutMs} 毫秒）`, resultData)
      // 非零退出码按失败返回
      if (result.exitCode !== 0) return fail(`命令退出码 ${result.exitCode}`, resultData)
      // 阶段 75：PowerShell 退出码为 0 但 stderr 有错误记录时按失败返回，避免“假成功”白跑一轮
      if (hasPowerShellStderrError(command, result.stderr)) {
        // 标记假成功并返回可读错误，保留 stdout/stderr 方便模型修复脚本
        return fail('PowerShell 退出码为 0，但 stderr 包含错误信息（疑似非终止错误），命令实际未成功', {
          ...resultData,
          powershellStderrError: true
        })
      }
      // 成功返回
      return { ok: true, data: resultData }
    }
  }

  // 阶段 19C：取后台会话管理器与是否启用后台命令工具
  const shellManager = options.backgroundShellManager ?? backgroundShellManager
  // 默认启用，无人值守入口可显式关闭
  const backgroundShellEnabled = options.enableBackgroundShell !== false

  // 阶段 19C：bash_background_start，启动受管后台命令会话
  const bashBackgroundStartTool: ToolDefinition = {
    name: 'bash_background_start',
    description: containerSandboxReady
      ? '在工作区目录内后台启动长时命令（如构建、测试监听），立即返回 session_id 与初始输出，不会阻塞等待命令结束。每个后台会话运行在独立隔离 Linux 容器内（sh -lc），工作区挂载在 /workspace，容器无网络且根文件系统只读；仍需用户确认，受命令安全策略、受保护路径与最长运行时限约束。启动后用 bash_background_output 轮询输出、bash_background_kill 停止；同一工作区最多保留有限数量的后台会话。注意容器无网络且不映射端口，无法从本机访问容器内监听的端口。'
      : '在工作区目录内后台启动长时命令（如构建、测试监听、开发服务器），立即返回 session_id 与初始输出，不会阻塞等待命令结束。依赖宿主机 shell 执行；仍需用户确认，受命令安全策略、受保护路径与最长运行时限约束。启动后用 bash_background_output 轮询输出、bash_background_kill 停止；同一工作区最多保留有限数量的后台会话。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的完整命令字符串' },
        cwd: { type: 'string', description: '可选，命令执行目录（相对工作区根目录）；默认工作区根目录' },
        timeout_ms: {
          type: 'integer',
          description: `可选，最长运行毫秒数，默认与最大 ${AGENT_RUNTIME_LIMITS.backgroundShellMaxRuntimeMs}（超时会自动终止进程树或隔离容器）`
        },
        yield_ms: {
          type: 'integer',
          description: `可选，启动后等待初始输出/结束的毫秒数，默认 ${AGENT_RUNTIME_LIMITS.backgroundShellYieldDefaultMs}，最大 ${AGENT_RUNTIME_LIMITS.backgroundShellYieldMaxMs}`
        }
      },
      required: ['command'],
      additionalProperties: false
    },
    // 外层执行契约只需覆盖初始 yield 等待与启动开销
    timeoutMs: AGENT_RUNTIME_LIMITS.backgroundShellYieldMaxMs + 5_000,
    execute: async (args: unknown, context?: ToolExecutionContext) => {
      // 读取入参
      const data = asObject(args)
      // 取命令文本
      const command = asTrimmedString(data.command)
      // 空命令拒绝
      if (!command) return fail('缺少 command 参数')
      // 校验工作目录
      const cwdResult = resolveCwd(sandbox, context?.callId, asTrimmedString(data.cwd))
      // 目录非法返回可读错误
      if (!cwdResult.cwd) return fail(cwdResult.error ?? '工作目录不合法')
      // 判断当前命令应走容器还是宿主机后端
      const sandboxDecision = resolveSandboxBackend({ workspaceRoot: sandbox.root, cwd: cwdResult.cwd })
      // 阶段 31：沙箱后端（容器 / 原生沙箱）为每个后台会话启动独立隔离实例，不再因容器沙箱拒绝后台命令
      const backend: 'host' | 'container' | 'native' =
        sandboxDecision.backend === 'container' ? 'container' : sandboxDecision.backend === 'native' ? 'native' : 'host'
      // 命令安全策略检查（危险命令、受保护路径、出网行为；容器后端由挂载边界保证路径隔离，跳过宿主机路径扫描，与 bash_tool 一致）
      const policy = evaluateShellCommand(command, {
        workspaceRoot: sandbox.root,
        cwd: cwdResult.cwd,
        skipPathCheck: backend === 'container'
      })
      // 策略拒绝时记录审计并返回原因
      if (!policy.allowed) {
        // 写入策略拒绝审计
        recordPolicyAudit(
          sandbox,
          context,
          'bash_background_start',
          command,
          'deny',
          `${policy.reason ?? '命令被安全策略拒绝'}${policy.protectedPath ? `；命中=${policy.protectedPath.token}` : ''}`
        )
        // 返回可读拒绝原因
        return fail(policy.reason ?? '命令被安全策略拒绝', {
          rule: policy.rule,
          protectedPath: policy.protectedPath,
          networkEgress: policy.networkEgress
        })
      }
      // 检测到出网行为时写入策略审计
      if (policy.networkEgress?.detected) {
        // 记录出网策略审计
        recordPolicyAudit(
          sandbox,
          context,
          'bash_background_start',
          command,
          'policy_audit',
          `出网策略=${policy.networkEgress.policy}；${policy.networkEgress.summary}`
        )
      }
      // 计算最长运行时间，限制在 1 秒到集中上限之间
      const timeoutMs = clampNumber(
        asOptionalNumber(data.timeout_ms) ?? AGENT_RUNTIME_LIMITS.backgroundShellMaxRuntimeMs,
        1_000,
        AGENT_RUNTIME_LIMITS.backgroundShellMaxRuntimeMs
      )
      // 计算初始等待时间
      const yieldMs = clampNumber(
        asOptionalNumber(data.yield_ms) ?? AGENT_RUNTIME_LIMITS.backgroundShellYieldDefaultMs,
        0,
        AGENT_RUNTIME_LIMITS.backgroundShellYieldMaxMs
      )
      // 启动受管会话
      const started = shellManager.start({
        command,
        cwd: cwdResult.cwd,
        relativeCwd: cwdResult.relativeCwd ?? '.',
        workspaceRoot: sandbox.root,
        env: buildToolEnv(sandbox.root),
        timeoutMs,
        // 阶段 31：按后端隔离容器或宿主机 shell 启动会话
        backend
      })
      // 启动失败返回错误
      if (!started.ok) return fail(started.error)
      // 等待初始输出或结束
      const polled = await shellManager.poll(started.session.id, sandbox.root, {
        offset: 0,
        waitMs: yieldMs,
        maxChars: AGENT_RUNTIME_LIMITS.backgroundShellOutputDefaultChars,
        signal: context?.signal
      })
      // 理论上刚启动不会查不到，兜底保护
      if (!polled) return fail('后台命令会话启动后丢失')
      // 返回会话与初始输出
      return {
        ok: true,
        data: {
          ...polled,
          // 使用实际解析到的宿主机策略后端名称（policy / host 等），不写死
          backend: sandboxDecision.backend,
          timeoutMs,
          sandboxRisk: sandboxDecision.risk,
          sandboxWarning: sandboxDecision.warning,
          networkEgress: policy.networkEgress,
          message: polled.running
            ? '后台命令仍在运行：请用 bash_background_output 并传入 nextOffset 作为 cursor 轮询新输出，必要时用 bash_background_kill 停止'
            : '后台命令已结束，可继续执行后续步骤'
        }
      }
    }
  }

  // 阶段 19C：bash_background_output，轮询后台命令输出
  const bashBackgroundOutputTool: ToolDefinition = {
    name: 'bash_background_output',
    description:
      '读取 bash_background_start 启动的后台命令会话输出与状态。可用 cursor（上次返回的 nextOffset）增量读取，不传 cursor 返回最新尾部窗口；wait_ms 内若有新输出或进程退出会提前返回；进程仍在运行且暂无新输出时等待后返回当前状态。返回 nextOffset 供下次轮询，hasMore=true 表示还有未返回输出需要继续用同一 cursor 读取。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'bash_background_start 返回的 sessionId' },
        cursor: { type: 'integer', description: '可选，上次返回的 nextOffset；用于只读取之后的新输出' },
        wait_ms: {
          type: 'integer',
          description: `可选，等待新输出/进程退出的毫秒数，默认 ${AGENT_RUNTIME_LIMITS.backgroundShellWaitDefaultMs}，最大 ${AGENT_RUNTIME_LIMITS.backgroundShellWaitMaxMs}`
        },
        max_chars: {
          type: 'integer',
          description: `可选，单次最多返回字符数，默认 ${AGENT_RUNTIME_LIMITS.backgroundShellOutputDefaultChars}，最大 ${AGENT_RUNTIME_LIMITS.backgroundShellOutputMaxChars}`
        }
      },
      required: ['session_id'],
      additionalProperties: false
    },
    // 外层超时覆盖最长等待与调度开销
    timeoutMs: AGENT_RUNTIME_LIMITS.backgroundShellWaitMaxMs + 5_000,
    execute: async (args: unknown, context?: ToolExecutionContext) => {
      // 读取入参
      const data = asObject(args)
      // 取会话 ID
      const sessionId = asTrimmedString(data.session_id)
      // 缺少会话 ID 拒绝
      if (!sessionId) return fail('缺少 session_id 参数')
      // 检查会话存在且属于当前工作区
      if (!shellManager.get(sessionId, sandbox.root)) return fail(`找不到当前工作区的后台命令会话：${sessionId}`)
      // 解析可选游标
      const cursor = asOptionalNumber(data.cursor)
      // 等待时间
      const waitMs = clampNumber(
        asOptionalNumber(data.wait_ms) ?? AGENT_RUNTIME_LIMITS.backgroundShellWaitDefaultMs,
        0,
        AGENT_RUNTIME_LIMITS.backgroundShellWaitMaxMs
      )
      // 返回字符上限
      const maxChars = clampNumber(
        asOptionalNumber(data.max_chars) ?? AGENT_RUNTIME_LIMITS.backgroundShellOutputDefaultChars,
        500,
        AGENT_RUNTIME_LIMITS.backgroundShellOutputMaxChars
      )
      // 轮询输出
      const result = await shellManager.poll(sessionId, sandbox.root, {
        offset: cursor === undefined ? undefined : Math.max(0, Math.trunc(cursor)),
        waitMs,
        maxChars,
        signal: context?.signal
      })
      // 会话不存在兜底
      if (!result) return fail(`找不到当前工作区的后台命令会话：${sessionId}`)
      // 返回轮询结果；等待被外层取消时附加说明
      return {
        ok: true,
        data: {
          ...result,
          ...(context?.signal?.aborted ? { waitCancelled: true } : {})
        }
      }
    }
  }

  // 阶段 19C：bash_background_kill，停止后台命令会话
  const bashBackgroundKillTool: ToolDefinition = {
    name: 'bash_background_kill',
    description:
      '停止由 bash_background_start 启动且仍在运行的后台命令会话，终止后台进程（宿主机进程树或隔离容器）并等待短暂宽限后返回最终状态与退出码。只能停止当前工作区的会话；已结束的会话直接返回当前状态。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '要停止的后台命令会话 ID' }
      },
      required: ['session_id'],
      additionalProperties: false
    },
    timeoutMs: AGENT_RUNTIME_LIMITS.backgroundShellKillGraceMs + 5_000,
    execute: async (args: unknown) => {
      // 读取入参
      const data = asObject(args)
      // 取会话 ID
      const sessionId = asTrimmedString(data.session_id)
      // 缺少会话 ID 拒绝
      if (!sessionId) return fail('缺少 session_id 参数')
      // 停止会话
      const result = await shellManager.kill(sessionId, sandbox.root)
      // 找不到会话返回可读错误
      if (!result) return fail(`找不到当前工作区的后台命令会话：${sessionId}`)
      // 返回停止结果
      return {
        ok: true,
        data: {
          ...result,
          message: result.killed ? '已终止后台命令会话' : '该后台命令会话此前已结束，无需再次停止'
        }
      }
    }
  }

  // run_python_script：执行 Python 脚本文件或内联代码
  const runPythonTool: ToolDefinition = {
    name: 'run_python_script',
    description: `${containerSandboxReady
        ? '在当前工作区的隔离 Linux 容器内运行 Python 脚本：可用 path 指定工作区内 .py 文件，或用 code 传入内联代码。工作区挂载在 /workspace，容器无网络且根文件系统只读。按需确认模式下每次执行都需要用户确认；禁止直接访问 .git / .env / 密钥等受保护路径；容器不可用时不会静默降级，会明确提示（按需确认 / 始终询问模式要求二次确认宿主机执行，全部允许模式自动降级并留审计）。'
      : nativeSandboxReady
        ? `在当前工作区的系统原生沙箱内运行 Python 脚本：可用 path 指定工作区内 .py 文件，或用 code 传入内联代码。${process.platform === 'win32' ? '禁止写入工作区外文件，限制内存与进程数；网络出站由应用层命令策略审计/拦截' : '禁止网络出站，只允许写入当前工作区与临时目录'}。按需确认模式下每次执行都需要用户确认；禁止直接访问 .git / .env / 密钥等受保护路径。`
      : '在当前工作区内运行 Python 脚本：可以用 path 指定工作区内的 .py 文件，也可以用 code 传入内联代码；可带命令行参数 args。按需确认模式下每次执行都需要用户确认；禁止直接访问 .git / .env / 密钥等受保护路径；容器沙箱不可用时不会静默降级，会明确提示（按需确认 / 始终询问模式要求二次确认宿主机执行，全部允许模式自动降级并留审计）。'} 阶段 75 提醒：不要假设当前 Python 环境安装了 PIL/Pillow 等第三方库；仅查看/裁剪/缩放图片时优先用 image_view 的 crop 与 max_edge 参数，别为此写脚本。`,
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '可选，相对于工作区根目录的 .py 脚本路径（与 code 二选一）' },
        code: { type: 'string', description: '可选，直接执行的 Python 内联代码（与 path 二选一）' },
        args: { type: 'array', items: { type: 'string' }, description: '可选，传给脚本的命令行参数' },
        cwd: { type: 'string', description: '可选，脚本执行目录（相对工作区根目录）；默认工作区根目录' },
        timeout_ms: { type: 'integer', description: '可选，超时毫秒数，默认 60000，最大 180000' }
      },
      additionalProperties: false
    },
    // 阶段 16A：外层执行契约最大超时与 Python 最大超时一致
    timeoutMs: MAX_PYTHON_TIMEOUT_MS,
    execute: async (args: unknown, context?: ToolExecutionContext) => {
      // 读取参数对象
      const data = asObject(args)
      // 脚本路径与内联代码
      const scriptPathInput = asTrimmedString(data.path)
      // 内联代码不做 trim，保留缩进
      const code = typeof data.code === 'string' ? data.code : ''
      // 二选一校验
      if (!scriptPathInput && !code) return fail('请提供 path 或 code 其中之一')
      // 同时提供会歧义，直接拒绝
      if (scriptPathInput && code) return fail('path 与 code 只能二选一')
      // 内联代码长度限制
      if (code.length > MAX_PYTHON_CODE_LENGTH) return fail('内联 Python 代码过长')
      // 命令行参数只保留字符串
      const scriptArgs = Array.isArray(data.args)
        ? data.args.filter((item): item is string => typeof item === 'string')
        : []
      // 解析并校验 cwd
      const cwdResult = resolveCwd(sandbox, context?.callId, asTrimmedString(data.cwd))
      // 校验失败返回错误
      if (!cwdResult.cwd) return fail(cwdResult.error ?? '工作目录不合法')
      // 阶段 75：选择 Python 解释器时与 bash_tool 共用同一解析函数，避免两个工具看到不同 Python
      const pythonCommand = resolvePythonCommand()
      // 启动参数
      let spawnArgs: string[]
      // 返回给模型的相对脚本路径
      let displayPath = ''
      // 实际要审查与执行的 Python 源码（脚本文件或内联代码）
      let pythonSource = code
      // 脚本模式下的宿主机绝对路径，容器模式下转换成 /workspace 路径
      let scriptAbsPath = ''
      // 走脚本文件模式
      if (scriptPathInput) {
        // 沙盒校验脚本路径
        const resolved = resolveToolPath(sandbox, context?.callId, scriptPathInput)
        // 校验失败返回错误
        if (!resolved.info) return fail(resolved.error ?? '路径不合法')
        // 阶段 16B：执行前检查脚本是否位于受保护路径
        const protectedScript = evaluateProtectedPath(resolved.info.absPath, sandbox.root)
        // 命中受保护路径拒绝执行并留审计
        if (protectedScript.protected) {
          return rejectProtectedPath(sandbox, context, 'run_python_script', resolved.info.absPath, resolved.info.relativePath, protectedScript)
        }
        // 脚本必须存在且为文件
        if (!existsSync(resolved.info.absPath)) return fail(`脚本不存在：${resolved.info.relativePath}`)
        // 取文件信息
        const statInfo = statSync(resolved.info.absPath)
        // 不能是目录
        if (!statInfo.isFile()) return fail(`目标不是文件：${resolved.info.relativePath}`)
        // 脚本过大直接拒绝，避免读取撑爆内存
        if (statInfo.size > MAX_READ_FILE_BYTES) return fail('Python 脚本过大，无法执行')
        // 读取脚本源码用于安全审查
        pythonSource = readFileSync(resolved.info.absPath, 'utf8')
        // 记录宿主机脚本绝对路径
        scriptAbsPath = resolved.info.absPath
        // 第一个参数是脚本绝对路径
        spawnArgs = [resolved.info.absPath, ...scriptArgs]
        // 记录展示用路径
        displayPath = resolved.info.relativePath
      } else {
        // 内联代码模式：python -c code [args...]
        spawnArgs = ['-c', code, ...scriptArgs]
        // 内联代码没有脚本路径
        displayPath = '<inline>'
      }
      // 阶段 10：选择执行后端（Docker 容器优先，不可用回退宿主机策略）
      const sandboxDecision = resolveSandboxBackend({ workspaceRoot: sandbox.root, cwd: cwdResult.cwd })
      // 阶段 9：对实际执行的 Python 源码做静态安全审查
      const policy = evaluatePythonCode(pythonSource, {
        workspaceRoot: sandbox.root,
        cwd: cwdResult.cwd,
        skipPathCheck: sandboxDecision.backend === 'container'
      })
      // 策略拒绝时返回可读原因与规则标识
      if (!policy.allowed) {
        // 阶段 16B：把 Python 策略拒绝写入审计
        recordPolicyAudit(
          sandbox,
          context,
          'run_python_script',
          displayPath || code.slice(0, 160),
          'deny',
          `${policy.reason ?? 'Python 代码被安全策略拒绝'}${policy.protectedPath ? `；命中=${policy.protectedPath.token}` : ''}`
        )
        return fail(policy.reason ?? 'Python 代码被安全策略拒绝', {
          rule: policy.rule,
          protectedPath: policy.protectedPath
        })
      }
      // 计算超时时间
      const timeoutMs = clampNumber(
        asOptionalNumber(data.timeout_ms) ?? DEFAULT_PYTHON_TIMEOUT_MS,
        1000,
        MAX_PYTHON_TIMEOUT_MS
      )
      // 阶段 20A：执行前对工作区做快照，并备份全部可备份文件用于回滚（有界）
      const beforeSnapshot = await createWorkspaceSnapshot(sandbox.root)
      // 执行前全量备份（新增文件无需备份，回滚时直接删除）
      const backup = await backupWorkspaceFiles(sandbox.root, beforeSnapshot.id)
      // 容器后端使用 python3 并把脚本路径映射到 /workspace
      const result =
        sandboxDecision.backend === 'container'
          ? await runInContainer({
              command: 'python3',
              args: scriptPathInput
                ? [toContainerPath(sandbox.root, scriptAbsPath), ...scriptArgs]
                : ['-c', code, ...scriptArgs],
              cwd: cwdResult.cwd,
              workspaceRoot: sandbox.root,
              timeoutMs,
              // 阶段 16A：把统一工具取消信号传入容器执行器
              signal: context?.signal
            })
          : sandboxDecision.backend === 'native'
            ? await runInNativeSandbox({
                // 阶段 39 修订：复用上面按环境变量/平台选出的 Python 解释器（Windows 默认 python）
                command: pythonCommand,
                args: spawnArgs,
                cwd: cwdResult.cwd,
                workspaceRoot: sandbox.root,
                timeoutMs,
                // 透传白名单环境变量，并同步当前 Python 解释器配置
                env: buildToolEnv(sandbox.root, pythonCommand),
                // 阶段 16A：把统一工具取消信号传入原生沙箱执行器
                signal: context?.signal
              })
            : await runProcess(pythonCommand, spawnArgs, {
                cwd: cwdResult.cwd,
                timeoutMs,
                shell: false,
                env: buildToolEnv(sandbox.root, pythonCommand),
                // 阶段 16A：把统一工具取消信号传入宿主机 Python 子进程
                signal: context?.signal
              })
      // 阶段 20A：执行后重新扫描工作区，diff 出本次命令的改动
      const afterScan = await scanWorkspace(sandbox.root)
      // 对比前后索引得出改动集合
      const changes = diffWorkspaceIndex(beforeSnapshot.index, afterScan.index)
      // 改动摘要与回滚信息（无改动时保持 undefined）
      let changesSummary: WorkspaceChanges | undefined
      let snapshotId: string | undefined
      let rollbackWarning: string | undefined
      // 有任意改动才登记快照
      if (changes.createdTotal > 0 || changes.modifiedTotal > 0 || changes.deletedTotal > 0) {
        // 登记快照记录，供 workspace_rollback 回滚
        registerCommandSnapshot({ snapshot: beforeSnapshot, changes, backup, toolName: 'run_python_script' })
        // 填充返回字段
        changesSummary = changes
        snapshotId = beforeSnapshot.id
        // 已备份集合
        const backedUpSet = new Set(backup.backedUp)
        // 统计被改但未备份的文件数（超出字节/单文件上限）
        const unbackedChanged = [...changes.modified, ...changes.deleted].filter((rel) => !backedUpSet.has(rel)).length
        // 有未备份的改动文件时明确提示回滚受限
        if (unbackedChanged > 0) {
          rollbackWarning = `有 ${unbackedChanged} 个被改动的文件未备份（超出单文件或总字节上限），回滚时无法恢复这些文件`
        }
      }
      // 组装返回数据：附带沙箱风险提示，确保宿主机降级可见
      const resultData = {
        script: displayPath,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
        cancelled: result.cancelled,
        truncated: result.truncated,
        cwd: cwdResult.relativeCwd,
        backend: sandboxDecision.backend,
        sandboxRisk: sandboxDecision.risk,
        sandboxWarning: sandboxDecision.warning,
        // 阶段 20A：本次命令的工作区改动与回滚凭据
        changes: changesSummary,
        snapshotId,
        rollbackWarning
      }
      // 用户取消优先于其他错误，直接返回可读原因
      if (result.cancelled) return fail('Python 执行已取消', resultData)
      // 超时按失败返回
      if (result.timedOut) return fail(`Python 执行超时（${timeoutMs} 毫秒）`, resultData)
      // 非零退出码按失败返回
      if (result.exitCode !== 0) return fail(`Python 退出码 ${result.exitCode}`, resultData)
      // 成功返回
      return { ok: true, data: resultData }
    }
  }

  // 阶段 20A：workspace_rollback，把一次 bash_tool / run_python_script 造成的工作区改动回滚到执行前状态
  const workspaceRollbackTool: ToolDefinition = {
    name: 'workspace_rollback',
    description:
      '回滚一次 bash_tool 或 run_python_script 命令造成的工作区文件改动，恢复到该命令执行前的状态。snapshot_id 来自对应命令返回结果里的 snapshotId 字段；只能回滚本次运行期间登记且备份有效的快照；回滚会覆盖该命令之后对同一文件的后续改动。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        snapshot_id: {
          type: 'string',
          description: '要回滚的命令快照 ID（来自命令返回结果里的 snapshotId 字段）'
        }
      },
      required: ['snapshot_id'],
      additionalProperties: false
    },
    // 回滚是本地文件操作，30 秒超时足够
    timeoutMs: 30_000,
    execute: async (args: unknown) => {
      // 读取参数对象
      const data = asObject(args)
      // 取快照 ID
      const snapshotId = asTrimmedString(data.snapshot_id)
      // 空 ID 拒绝
      if (!snapshotId) return fail('缺少 snapshot_id 参数')
      // 查询快照登记记录
      const record = getCommandSnapshot(snapshotId)
      // 不存在说明已过期或已被回滚
      if (!record) return fail('快照不存在或已过期（只能回滚本次运行期间登记且未回滚的命令）')
      // 校验快照属于当前会话工作区，防止跨工作区回滚
      if (record.snapshot.workspaceRoot !== sandbox.root) {
        return fail('快照不属于当前会话工作区')
      }
      // 执行回滚：恢复被改文件、删除新增文件
      const { restored, failed } = await restoreWorkspaceFiles(
        sandbox.root,
        record.backup.backupDir,
        record.changes
      )
      // 注销快照并清理备份目录（快照只能回滚一次）
      await unregisterCommandSnapshot(snapshotId)
      // 返回回滚结果
      return {
        ok: true,
        data: {
          restored,
          failed,
          restoredTotal: restored.length,
          failedTotal: failed.length,
          tool: record.toolName,
          changes: record.changes
        }
      }
    }
  }

  // 阶段 19A：创建检索与网页抓取工具并追加到本地工具列表
  const searchTools = createSearchTools({ sandbox, webFetchDeps: options.webFetchDeps })
  // 阶段 19C：按开关组装后台命令工具（无人值守入口可关闭，避免遗留常驻进程）
  const backgroundTools = backgroundShellEnabled
    ? [bashBackgroundStartTool, bashBackgroundOutputTool, bashBackgroundKillTool]
    : []
  // 阶段 19C：本地图片查看工具
  const imageTools = createImageTools({ sandbox })
  // 按固定顺序返回全部本地工具
  return [
    fileReadTool,
    fileWriteTool,
    fileEditTool,
    applyPatchTool,
    bashTool,
    ...backgroundTools,
    runPythonTool,
    // 阶段 20A：命令改动回滚工具
    workspaceRollbackTool,
    ...imageTools,
    ...searchTools
  ]
}

/** 本地工具名常量（权限门控、提示词与测试引用，避免多处硬编码字符串）。 */
export const LOCAL_TOOL_NAMES = [
  'file_read',
  'file_write',
  'file_edit',
  'apply_patch',
  'bash_tool',
  'bash_background_start',
  'bash_background_output',
  'bash_background_kill',
  'run_python_script',
  'image_view',
  'file_glob',
  'file_grep',
  'web_fetch',
  'load_skill'
] as const

/** 兼容旧导出：占位空数组已由 createLocalTools 取代，保留避免旧引用编译失败。 */
export const localTools: ToolDefinition[] = []