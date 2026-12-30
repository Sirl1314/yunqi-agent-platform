/**
 * Skill 脚本执行器：固定 Skill 目录为工作目录，环境变量白名单，60 秒默认超时，
 * stdout/stderr 限制回传大小，不经过 shell 直接 spawn，避免命令注入。
 */
import { spawn } from 'node:child_process'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'
import { killProcessTree } from '../security/process-tree'

/** 脚本执行结果。 */
export interface ScriptResult {
  /** 退出码，超时被杀时为 -1。 */
  exitCode: number
  /** 标准输出（已截断）。 */
  stdout: string
  /** 标准错误（已截断）。 */
  stderr: string
  /** 是否超时。 */
  timedOut: boolean
  /** 阶段 16A：是否因用户取消而终止。 */
  cancelled: boolean
  /** 输出是否被截断。 */
  truncated: boolean
}

/** 单路输出最大保留 64KB。 */
const MAX_OUTPUT_BYTES = 64 * 1024
/** 默认超时（阶段 16A：改为集中配置）。 */
const DEFAULT_TIMEOUT_MS = AGENT_RUNTIME_LIMITS.skillScriptTimeoutMs

/** 允许透传给脚本的环境变量（Windows 与 Linux 常见项）。 */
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
  'PYTHONIOENCODING',
  'PYTHONUTF8'
]

/** 组装白名单环境变量。 */
function buildEnv(cwd: string): NodeJS.ProcessEnv {
  // 结果环境对象
  const env: NodeJS.ProcessEnv = {}
  // 只复制白名单变量
  for (const key of ENV_ALLOWLIST) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  // 注入 Skill 目录变量
  env.SKILL_DIR = cwd
  // Python 输出不缓冲
  env.PYTHONUNBUFFERED = '1'
  // Python 使用 UTF-8
  env.PYTHONIOENCODING = 'utf-8'
  // 返回环境
  return env
}

/** 执行 Skill 脚本，带超时、环境变量白名单与输出截断。 */
export function runSkillScript(
  command: string,
  args: string[],
  cwd: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<ScriptResult> {
  // 超时时间
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  // 阶段 16A：进入前已取消则不启动子进程
  if (options.signal?.aborted) {
    return Promise.resolve({ exitCode: -1, stdout: '', stderr: '', timedOut: false, cancelled: true, truncated: false })
  }
  // 返回 Promise
  return new Promise((resolve) => {
    // 输出缓冲
    let stdout = ''
    let stderr = ''
    // 是否被截断
    let truncated = false
    // 是否已超时
    let timedOut = false
    // 阶段 16A：是否因取消而终止
    let cancelled = false
    // 是否已结束，避免 close 与 error 重复 resolve
    let settled = false
    // 启动子进程，不走 shell
    const child = spawn(command, args, {
      cwd,
      shell: false,
      env: buildEnv(cwd)
    })
    // 追加输出并限制总大小
    const append = (current: string, chunk: Buffer): string => {
      // 还有剩余空间则追加
      if (current.length < MAX_OUTPUT_BYTES) {
        const next = current + chunk.toString('utf8')
        if (next.length > MAX_OUTPUT_BYTES) {
          truncated = true
          return next.slice(0, MAX_OUTPUT_BYTES)
        }
        return next
      }
      // 超出上限只标记截断
      truncated = true
      return current
    }
    // 收集 stdout
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = append(stdout, chunk)
    })
    // 收集 stderr
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = append(stderr, chunk)
    })
    // 超时定时器
    const timer = setTimeout(() => {
      // 标记超时
      timedOut = true
      // 终止整棵进程树，避免脚本再派生子进程残留
      killProcessTree(child)
    }, timeoutMs)
    // 阶段 16A：取消监听器
    const onAbort = (): void => {
      // 标记取消
      cancelled = true
      // 终止整棵进程树
      killProcessTree(child)
    }
    // 绑定外部取消信号
    options.signal?.addEventListener('abort', onAbort, { once: true })
    // 启动失败
    child.on('error', (error) => {
      // 已结束则忽略
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolve({ exitCode: -1, stdout, stderr: `${stderr}${error.message}`, timedOut, cancelled, truncated })
    })
    // 进程结束
    child.on('close', (code) => {
      // 已结束则忽略
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolve({ exitCode: timedOut || cancelled ? -1 : (code ?? -1), stdout, stderr, timedOut, cancelled, truncated })
    })
  })
}