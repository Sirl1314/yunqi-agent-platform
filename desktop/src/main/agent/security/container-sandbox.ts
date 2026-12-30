/**
 * 容器级命令沙箱（阶段 10；阶段 39 增加系统原生沙箱回退）：
 * - 当本机存在 Docker 且镜像可用时，把 bash_tool / run_python_script / Skill 脚本放进一次性容器执行；
 * - 容器使用 --network none、--read-only、--cap-drop ALL、no-new-privileges、内存/CPU/PID 限额；
 * - 只把当前工作区目录挂载到 /workspace（读写），其他宿主机路径不可见；
 * - 阶段 39：容器不可用时先尝试系统原生沙箱（macOS Seatbelt / Linux bubblewrap / Windows 低完整性助手），
 *   仍不可用或原生助手缺失才由调用方回退到应用层命令策略（policy）。
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { relative, resolve } from 'node:path'
import { pathInsideRoot } from './command-policy'
import { killProcessTree } from './process-tree'
import { SANDBOX_DEFAULTS, SANDBOX_ENV, readSandboxEnv } from './sandbox-config'
// 阶段 39：系统原生沙箱（macOS Seatbelt / Linux bubblewrap），容器不可用时优先尝试
import { isNativeSandboxAvailable, type NativeSandboxKind } from './native-sandbox'

/** 沙箱后端类型：container 容器 / native 系统原生沙箱 / policy 宿主机应用层策略。 */
export type SandboxBackendKind = 'container' | 'native' | 'policy'

/** 沙箱降级风险类型：用于权限门控决定是否需要显式二次确认。 */
export type SandboxRiskKind = 'safe' | 'explicit-policy' | 'outside-workspace' | 'container-unavailable'

/** 沙箱后端解析结果。 */
export interface SandboxBackendDecision {
  /** 最终使用的后端。 */
  backend: SandboxBackendKind
  /** 不可用时的原因（用于日志与结果提示）。 */
  reason?: string
  /** 使用的容器镜像。 */
  image?: string
  /** 阶段 39：使用原生沙箱时的具体类型（seatbelt / bubblewrap）。 */
  nativeKind?: NativeSandboxKind
  /** 阶段 16B：降级风险类型，container-unavailable 必须经用户二次确认。 */
  risk: SandboxRiskKind
  /** 阶段 16B：面向用户与模型的明确风险提示。 */
  warning?: string
}

/** 容器执行参数。 */
export interface ContainerRunOptions {
  /** 容器内要执行的命令（如 sh、python3）。 */
  command: string
  /** 传递给命令的参数列表。 */
  args: string[]
  /** 宿主机当前工作目录（必须在工作区内）。 */
  cwd: string
  /** 宿主机工作区根目录。 */
  workspaceRoot: string
  /** 超时时间（毫秒）。 */
  timeoutMs: number
  /** 工作区是否只读挂载（Skill 脚本使用，防止篡改 Skill 包）。 */
  readOnlyWorkspace?: boolean
  /** 阶段 16A：取消信号，用户停止时立即终止容器 CLI 并强制清理容器。 */
  signal?: AbortSignal
}

/** 容器执行结果（与本地 runProcess 返回结构一致）。 */
export interface ContainerProcessResult {
  /** 退出码，超时或启动失败为 -1。 */
  exitCode: number
  /** 标准输出（截断后）。 */
  stdout: string
  /** 标准错误（截断后）。 */
  stderr: string
  /** 是否超时。 */
  timedOut: boolean
  /** 阶段 16A：是否因用户取消而终止。 */
  cancelled: boolean
  /** 输出是否被截断。 */
  truncated: boolean
}

/** 单路输出最大保留字符数。 */
const MAX_CONTAINER_OUTPUT_CHARS = 64 * 1024

// 运行时可用性缓存：null 表示尚未检测
let runtimeCache: { checkedRuntime: string; checkedImage: string; available: boolean; reason?: string } | null = null

/** 读取容器运行时命令，默认 docker，可通过环境变量覆盖。 */
export function getContainerRuntime(): string {
  // 阶段 16B：环境变量名与默认值统一从 sandbox-config 读取
  return readSandboxEnv(SANDBOX_ENV.runtime, SANDBOX_DEFAULTS.runtime)
}

/** 读取容器镜像名，默认 python:3.12-alpine，可通过环境变量覆盖。 */
export function getContainerImage(): string {
  // 阶段 16B：环境变量名与默认值统一从 sandbox-config 读取
  return readSandboxEnv(SANDBOX_ENV.image, SANDBOX_DEFAULTS.image)
}

/** 读取后端模式：policy 强制走宿主机策略；native 强制原生沙箱；其余（默认 container）按容器→原生→策略顺序回退。 */
export function getSandboxBackendMode(): 'policy' | 'native' | 'container' {
  // 读取集中配置的后端模式并转小写
  const mode = readSandboxEnv(SANDBOX_ENV.backend, SANDBOX_DEFAULTS.backend).toLowerCase()
  // 显式 policy 时强制回退宿主机策略
  if (mode === 'policy') return 'policy'
  // 阶段 39：显式 native 时只使用系统原生沙箱
  if (mode === 'native') return 'native'
  // 默认优先容器沙箱
  return 'container'
}

/**
 * 检测容器运行时与镜像是否可用（带缓存，只检测一次）。
 * 使用 spawnSync 短超时，避免 Docker 未启动时卡住主进程。
 */
export function isContainerSandboxAvailable(): { available: boolean; reason?: string } {
  // 读取当前配置
  const runtime = getContainerRuntime()
  // 读取当前镜像
  const image = getContainerImage()
  // 命中缓存直接返回
  if (runtimeCache && runtimeCache.checkedRuntime === runtime && runtimeCache.checkedImage === image) {
    return { available: runtimeCache.available, reason: runtimeCache.reason }
  }
  // 先检查镜像是否存在，不存在时不会自动联网拉取
  try {
    // 同步执行 docker image inspect，超时 3 秒
    const result = spawnSync(runtime, ['image', 'inspect', image], {
      timeout: 3000,
      windowsHide: true,
      encoding: 'utf8'
    })
    // 退出码 0 表示镜像存在
    if (result.status === 0) {
      // 写入缓存并返回可用
      runtimeCache = { checkedRuntime: runtime, checkedImage: image, available: true }
      return { available: true }
    }
    // 镜像不存在或运行时不可用
    const reason = `容器镜像 ${image} 不可用（请先执行 docker pull ${image}）`
    // 写入缓存
    runtimeCache = { checkedRuntime: runtime, checkedImage: image, available: false, reason }
    return { available: false, reason }
  } catch (error) {
    // 运行时未安装或启动异常
    const reason = `容器运行时 ${runtime} 不可用：${error instanceof Error ? error.message : String(error)}`
    // 写入缓存
    runtimeCache = { checkedRuntime: runtime, checkedImage: image, available: false, reason }
    return { available: false, reason }
  }
}

/** 测试或环境变化时清空可用性缓存。 */
export function resetContainerSandboxCache(): void {
  // 清空缓存
  runtimeCache = null
}

/**
 * 阶段 39：后端选择的纯函数决策逻辑（供 resolveSandboxBackend 与离线单测共用）。
 * 规则：显式 policy 优先；工作区外 cwd 回退策略；显式 native 只用原生沙箱；
 * 默认顺序为容器（Docker）→ 系统原生沙箱（Seatbelt / bubblewrap）→ 宿主机应用层策略。
 */
export function selectSandboxBackendDecision(input: {
  /** 配置的后端模式。 */
  mode: 'container' | 'native' | 'policy'
  /** 当前 cwd 是否位于工作区内。 */
  cwdInsideWorkspace: boolean
  /** 容器沙箱可用性。 */
  container: { available: boolean; reason?: string }
  /** 原生沙箱可用性。 */
  native: { available: boolean; kind?: NativeSandboxKind; reason?: string }
  /** 容器镜像名（容器可用时回填）。 */
  image?: string
}): SandboxBackendDecision {
  // 强制策略模式：用户显式选择，返回明确提示但不触发降级二次确认
  if (input.mode === 'policy') {
    return {
      backend: 'policy',
      reason: '已通过 FANG_SANDBOX_BACKEND=policy 强制策略模式',
      risk: 'explicit-policy',
      warning: '当前已显式切换为宿主机策略模式，未启用容器文件系统与网络隔离，请仅在可信任务中执行命令'
    }
  }
  // 工作区外 cwd 无法通过单目录挂载/沙箱边界表达，回退策略后端并提示隔离边界变化
  if (!input.cwdInsideWorkspace) {
    return {
      backend: 'policy',
      reason: '当前目录在工作区外，回退应用层策略',
      risk: 'outside-workspace',
      warning: '当前执行目录位于工作区外，无法使用沙箱单目录挂载，已回退宿主机应用层策略，隔离强度降低'
    }
  }
  // 阶段 39：显式 native 模式只使用原生沙箱，不可用时按显式策略模式处理（不触发容器降级确认）
  if (input.mode === 'native') {
    // 原生沙箱可用时直接返回 native
    if (input.native.available && input.native.kind) {
      return { backend: 'native', nativeKind: input.native.kind, risk: 'safe', reason: `已强制使用系统原生沙箱（${input.native.kind}）` }
    }
    // 强制 native 但不可用：回退策略并说明原因
    return {
      backend: 'policy',
      reason: input.native.reason ?? '系统原生沙箱不可用',
      risk: 'explicit-policy',
      warning: `已通过 FANG_SANDBOX_BACKEND=native 强制原生沙箱，但当前不可用（${input.native.reason ?? '未知原因'}），已回退宿主机应用层策略，隔离强度降低`
    }
  }
  // 默认模式：优先容器沙箱
  if (input.container.available) {
    return { backend: 'container', image: input.image, risk: 'safe' }
  }
  // 阶段 39：容器不可用时尝试系统原生沙箱（macOS Seatbelt / Linux bubblewrap）
  if (input.native.available && input.native.kind) {
    return {
      backend: 'native',
      nativeKind: input.native.kind,
      risk: 'safe',
      reason: `容器沙箱不可用（${input.container.reason ?? '未知原因'}），已改用系统原生沙箱（${input.native.kind}）`
    }
  }
  // 容器与原生沙箱都不可用时返回明确风险提示，由权限门控强制二次确认，不静默降级
  return {
    backend: 'policy',
    reason: input.container.reason,
    risk: 'container-unavailable',
    warning: `容器沙箱不可用（${input.container.reason ?? '未知原因'}），继续执行将降级到宿主机应用层策略，隔离强度降低，请确认是否允许`
  }
}

/**
 * 判断本次执行应使用容器、原生沙箱还是宿主机策略。
 * cwd 必须位于工作区根目录内才使用沙箱，授权到工作区外的 cwd 回退策略后端。
 */
export function resolveSandboxBackend(options: { workspaceRoot: string; cwd: string }): SandboxBackendDecision {
  // 读取当前配置的后端模式
  const mode = getSandboxBackendMode()
  // 显式策略模式直接返回，不探测任何沙箱
  if (mode === 'policy') {
    return selectSandboxBackendDecision({
      mode,
      cwdInsideWorkspace: true,
      container: { available: false },
      native: { available: false }
    })
  }
  // 判断 cwd 是否位于工作区内
  const cwdInsideWorkspace = pathInsideRoot(options.workspaceRoot, options.cwd)
  // 工作区外无需探测沙箱，直接返回策略回退结论
  if (!cwdInsideWorkspace) {
    return selectSandboxBackendDecision({
      mode,
      cwdInsideWorkspace,
      container: { available: false },
      native: { available: false }
    })
  }
  // 显式 native 模式只探测原生沙箱
  if (mode === 'native') {
    return selectSandboxBackendDecision({
      mode,
      cwdInsideWorkspace,
      container: { available: false },
      native: isNativeSandboxAvailable()
    })
  }
  // 默认模式：先探测容器
  const availability = isContainerSandboxAvailable()
  // 容器不可用时再探测原生沙箱
  const nativeAvailability = availability.available ? { available: false } : isNativeSandboxAvailable()
  // 交给纯函数决策
  return selectSandboxBackendDecision({
    mode,
    cwdInsideWorkspace,
    container: availability,
    native: nativeAvailability,
    image: getContainerImage()
  })
}

/**
 * 阶段 16B / 39：返回命令类工具在宿主机执行前的沙箱降级风险提示。
 * 容器或系统原生沙箱任一可用都无需确认；仅当两者都不可用（或显式 policy 模式）时才按原逻辑处理。
 */
export function getHostFallbackRisk(): { requiresConfirmation: boolean; warning?: string } {
  // 读取当前后端模式
  const mode = getSandboxBackendMode()
  // 显式策略模式或显式原生模式视为已知选择，不触发容器不可用确认（原生不可用时已由后端决策给出说明）
  if (mode === 'policy' || mode === 'native') return { requiresConfirmation: false }
  // 检测容器运行时与镜像可用性（内部带缓存）
  const availability = isContainerSandboxAvailable()
  // 容器可用时无需降级确认
  if (availability.available) return { requiresConfirmation: false }
  // 阶段 39：容器不可用时检查系统原生沙箱是否可用
  const nativeAvailability = isNativeSandboxAvailable()
  // 原生沙箱可用时命令仍在沙箱内执行，无需二次确认
  if (nativeAvailability.available) return { requiresConfirmation: false }
  // 容器与原生沙箱都不可用时返回明确风险与确认标记
  return {
    requiresConfirmation: true,
    warning: `容器沙箱不可用（${availability.reason}），系统原生沙箱也不可用（${nativeAvailability.reason ?? '未知原因'}）。继续执行将在宿主机运行并降级为应用层策略，文件与网络隔离强度明显降低，请确认是否允许本次执行`
  }
}

/** 把宿主机工作区内路径转换成容器内 /workspace 路径。 */
export function toContainerPath(workspaceRoot: string, hostPath: string): string {
  // 计算相对路径
  const rel = relative(resolve(workspaceRoot), resolve(hostPath))
  // 越界路径抛错
  if (rel.startsWith('..')) throw new Error('路径超出容器挂载的工作区范围')
  // 统一为正斜杠
  const posix = rel.split(/[\\/]+/).filter(Boolean).join('/')
  // 工作区根目录映射到 /workspace
  return posix ? `/workspace/${posix}` : '/workspace'
}

/** 收集容器子进程输出并做字符截断。 */
function createOutputCollector(): {
  append: (target: 'stdout' | 'stderr', chunk: Buffer) => void
  finish: () => { stdout: string; stderr: string; truncated: boolean }
} {
  // 输出字符串缓存
  let stdout = ''
  // 错误字符串缓存
  let stderr = ''
  // 截断标记
  let truncated = false
  // 返回收集器方法
  return {
    // 追加输出片段
    append(target, chunk) {
      // 转成 UTF-8 文本
      const text = chunk.toString('utf8')
      // 按目标缓冲追加并限制长度
      if (target === 'stdout') {
        // 还有空间则追加
        if (stdout.length < MAX_CONTAINER_OUTPUT_CHARS) {
          // 拼接并截断
          stdout = (stdout + text).slice(0, MAX_CONTAINER_OUTPUT_CHARS)
          // 超出上限标记截断
          if (stdout.length >= MAX_CONTAINER_OUTPUT_CHARS) truncated = true
        } else {
          // 已满标记截断
          truncated = true
        }
      } else if (stderr.length < MAX_CONTAINER_OUTPUT_CHARS) {
        // 错误输出拼接并截断
        stderr = (stderr + text).slice(0, MAX_CONTAINER_OUTPUT_CHARS)
        // 超出上限标记截断
        if (stderr.length >= MAX_CONTAINER_OUTPUT_CHARS) truncated = true
      } else {
        // 错误输出已满也标记截断
        truncated = true
      }
    },
    // 返回最终结果
    finish() {
      // 返回输出与截断状态
      return { stdout, stderr, truncated }
    }
  }
}

/**
 * 阶段 20C：组装 docker run 参数（纯函数，集中维护安全边界，供执行与单测共用）。
 * 安全边界：只读根文件系统 + 禁网 + 丢全部 capabilities + 禁止提权 + 资源限额；
 * 只把工作区 bind mount 到 /workspace（可只读），其余宿主机路径不可见；
 * /tmp 使用 noexec tmpfs，/dev/shm 显式限额，--init 收僵尸进程。
 */
export function buildContainerRunArgs(input: {
  // 容器名（超时清理用）
  containerName: string
  // 容器内工作目录
  containerCwd: string
  // 宿主机工作区绝对路径
  hostWorkspace: string
  // 工作区是否只读挂载
  readOnlyWorkspace: boolean
  // 镜像名
  image: string
  // 容器内命令与参数
  command: string
  args: string[]
}): string[] {
  // 返回组装好的 docker run 参数
  return [
    'run',
    '--rm',
    '--name',
    input.containerName,
    // 完全禁用容器网络
    '--network',
    'none',
    // 内存上限
    '--memory',
    readSandboxEnv(SANDBOX_ENV.containerMemory, SANDBOX_DEFAULTS.containerMemory),
    // CPU 上限
    '--cpus',
    readSandboxEnv(SANDBOX_ENV.containerCpus, SANDBOX_DEFAULTS.containerCpus),
    // 进程数上限，防止 fork 炸弹
    '--pids-limit',
    readSandboxEnv(SANDBOX_ENV.containerPidsLimit, SANDBOX_DEFAULTS.containerPidsLimit),
    // 根文件系统只读（容器层写隔离：非挂载区改动退出即丢，只读根进一步杜绝持久化）
    '--read-only',
    // /tmp 可写但不可执行
    '--tmpfs',
    `/tmp:rw,noexec,nosuid,size=${readSandboxEnv(SANDBOX_ENV.containerTmpfsSize, SANDBOX_DEFAULTS.containerTmpfsSize)}`,
    // /dev/shm 显式限额，避免默认 64m 之外的镜像差异
    '--shm-size',
    readSandboxEnv(SANDBOX_ENV.containerShmSize, SANDBOX_DEFAULTS.containerShmSize),
    // 丢弃全部 capabilities
    '--cap-drop',
    'ALL',
    // 禁止提权
    '--security-opt',
    'no-new-privileges',
    // 强制停止前的宽限秒数
    '--stop-timeout',
    readSandboxEnv(SANDBOX_ENV.containerStopTimeout, SANDBOX_DEFAULTS.containerStopTimeout),
    // tini 收容孤儿进程，避免容器退出残留
    '--init',
    // 只挂载工作区到 /workspace
    '--mount',
    `type=bind,source=${input.hostWorkspace},target=/workspace${input.readOnlyWorkspace ? ',readonly' : ''}`,
    // 容器内工作目录
    '-w',
    input.containerCwd,
    // 注入无害环境变量，不传宿主机敏感环境
    '-e',
    'HOME=/tmp',
    '-e',
    'WORKSPACE_ROOT=/workspace',
    '-e',
    'PYTHONUNBUFFERED=1',
    '-e',
    'PYTHONIOENCODING=utf-8',
    // 禁止运行时联网拉取镜像
    '--pull',
    'never',
    // 镜像名
    input.image,
    // 容器内命令与参数
    input.command,
    ...input.args
  ]
}

/**
 * 在一次性隔离容器内执行命令。
 * 容器只挂载工作区到 /workspace，禁止网络、只读根文件系统、丢弃全部 Linux capabilities。
 */
export function runInContainer(options: ContainerRunOptions): Promise<ContainerProcessResult> {
  // 阶段 16A：进入前已取消则不再探测或启动容器
  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: -1,
      stdout: '',
      stderr: '',
      timedOut: false,
      cancelled: true,
      truncated: false
    })
  }
  // 读取运行时
  const runtime = getContainerRuntime()
  // 读取镜像
  const image = getContainerImage()
  // 生成本次容器名，超时时用于强制清理
  const containerName = `fang-sbx-${randomBytes(4).toString('hex')}`
  // 容器内工作目录
  const containerCwd = toContainerPath(options.workspaceRoot, options.cwd)
  // 宿主机工作区绝对路径
  const hostWorkspace = resolve(options.workspaceRoot)
  // 阶段 20C：组装 docker run 参数（集中维护安全边界）
  const args = buildContainerRunArgs({
    containerName,
    containerCwd,
    hostWorkspace,
    readOnlyWorkspace: Boolean(options.readOnlyWorkspace),
    image,
    command: options.command,
    args: options.args
  })
  // 返回 Promise
  return new Promise((resolvePromise) => {
    // 创建输出收集器
    const collector = createOutputCollector()
    // 是否超时
    let timedOut = false
    // 阶段 16A：是否因用户取消而终止
    let cancelled = false
    // 是否已结算
    let settled = false
    // 启动 docker run 子进程
    const child = spawn(runtime, args, { windowsHide: true })
    // 收集 stdout
    child.stdout?.on('data', (chunk: Buffer) => collector.append('stdout', chunk))
    // 收集 stderr
    child.stderr?.on('data', (chunk: Buffer) => collector.append('stderr', chunk))
    // 强制终止容器 CLI 与容器实例的统一清理逻辑
    const terminateContainer = (): void => {
      // 先终止 docker CLI 进程树，释放父进程等待
      killProcessTree(child)
      // 再强制杀掉容器，避免后台残留
      try {
        // 同步清理，最多等 3 秒
        spawnSync(runtime, ['kill', containerName], { timeout: 3000, windowsHide: true })
      } catch {
        // 容器可能已退出，忽略清理失败
      }
    }
    // 超时定时器
    const timer = setTimeout(() => {
      // 标记超时
      timedOut = true
      // 终止 docker CLI 与容器
      terminateContainer()
    }, Math.max(1000, options.timeoutMs))
    // 阶段 16A：取消监听器，用户停止时立即清理容器
    const onAbort = (): void => {
      // 标记取消而非超时
      cancelled = true
      // 终止 docker CLI 与容器
      terminateContainer()
    }
    // 绑定外部取消信号
    options.signal?.addEventListener('abort', onAbort, { once: true })
    // 启动失败
    child.on('error', (error) => {
      // 已结算则忽略
      if (settled) return
      // 标记结算并清理定时器与取消监听
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      // 返回失败结果
      const output = collector.finish()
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
      // 标记结算并清理定时器与取消监听
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      // 收集输出
      const output = collector.finish()
      // 返回结果，取消或超时统一退出码 -1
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