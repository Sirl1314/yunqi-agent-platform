/**
 * 后台命令会话管理器（阶段 19C；阶段 31 支持容器沙箱后端；阶段 39 支持系统原生沙箱后端）：
 * - 为长时构建、测试、开发服务器等命令提供非阻塞后台执行会话，支持启动、轮询输出、取消/停止；
 * - 宿主机后端：按系统 shell 启动子进程；容器后端：为每个后台会话启动一个独立隔离容器（docker run --rm），
 *   沿用一次性容器相同的安全边界（无网络、只读根文件系统、cap-drop ALL、资源与进程数限额、只挂载工作区），
 *   容器 CLI 子进程的生命周期就是会话生命周期，停止/超时/应用退出时同时杀进程树与 docker kill 容器；
 * - 原生沙箱后端（macOS Seatbelt / Linux bubblewrap）：复用一次性的包装命令，无网络、只允许写工作区与临时目录；
 * - 进程输出按绝对字符偏移保存在受上限约束的内存缓冲中，超出上限丢弃最早部分并记录 droppedChars；
 * - 会话按工作区根目录隔离查询，限制同时保留会话数与单会话最长运行时间，避免孤儿进程/容器无限常驻；
 * - 应用退出时由主进程调用 disposeAll() 统一终止全部受管进程树与容器。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
// 宿主机工作区绝对路径解析，容器后端组装挂载参数时使用
import { resolve } from 'node:path'
// 流式 UTF-8 解码器：避免多字节字符被 chunk 边界截断
import { StringDecoder } from 'node:string_decoder'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'
import { killProcessTree } from '../security/process-tree'
// 阶段 31：容器后端复用一次性容器沙箱的安全参数组装与路径映射，避免两套安全边界漂移
import {
  buildContainerRunArgs,
  getContainerImage,
  getContainerRuntime,
  toContainerPath
} from '../security/container-sandbox'
// 阶段 39：原生沙箱启动计划（macOS Seatbelt / Linux bubblewrap）
import { buildNativeRunPlan, buildNativeShellInvocation } from '../security/native-sandbox'

/** 后台命令会话状态。 */
export type BackgroundShellStatus = 'running' | 'exited' | 'killed' | 'timed_out' | 'failed'

/** 阶段 31 / 39：后台命令会话执行后端（宿主机 shell、隔离容器或系统原生沙箱）。 */
export type BackgroundShellBackend = 'host' | 'container' | 'native'

/** 阶段 31：后台会话管理器的可注入依赖（测试用假容器运行时替换真实 docker）。 */
export interface BackgroundShellManagerOptions {
  /** 容器后端启动函数：传入容器运行时与 docker run 参数，返回被管理的子进程；默认使用 child_process.spawn */
  spawnContainer?: (runtime: string, args: string[]) => ChildProcess
  /** 容器后端强制终止函数：按容器名执行 docker kill；默认同步调用 docker kill */
  killContainer?: (runtime: string, containerName: string) => void
}

/** 启动后台命令的输入参数（命令安全策略与路径校验由调用方工具预先完成）。 */
export interface StartBackgroundShellInput {
  /** 已通过命令安全策略的完整命令字符串 */
  command: string
  /** 已授权的工作目录绝对路径 */
  cwd: string
  /** 相对工作区的展示路径 */
  relativeCwd: string
  /** 所属工作区根目录，用于跨工作区隔离查询 */
  workspaceRoot: string
  /** 子进程环境变量白名单（仅宿主机后端使用） */
  env: NodeJS.ProcessEnv
  /** 本会话最长运行毫秒数（超时会终止进程树或容器并标记 timed_out） */
  timeoutMs: number
  /** 阶段 31：执行后端，默认宿主机；容器后端为每个会话启动独立隔离容器 */
  backend?: BackgroundShellBackend
}

/** 后台会话输出缓冲分片，记录在全局字符流中的绝对区间。 */
interface OutputChunk {
  /** 片段起始绝对字符偏移（含） */
  start: number
  /** 片段结束绝对字符偏移（不含） */
  end: number
  /** 片段文本 */
  text: string
}

/** 单个后台会话内部状态。 */
interface BackgroundShellSession {
  /** 会话 ID（随机 UUID） */
  id: string
  /** 原始命令 */
  command: string
  /** 工作目录绝对路径 */
  cwd: string
  /** 工作目录相对路径 */
  relativeCwd: string
  /** 所属工作区根目录 */
  workspaceRoot: string
  /** 启动时刻毫秒时间戳 */
  startedAt: number
  /** 最长运行毫秒数 */
  timeoutMs: number
  /** 阶段 31：执行后端（host 宿主机 / container 隔离容器） */
  backend: BackgroundShellBackend
  /** 阶段 31：容器后端对应的容器名（宿主机后端为 undefined） */
  containerName?: string
  /** 阶段 31：容器后端使用的容器运行时命令（宿主机后端为 undefined） */
  runtime?: string
  /** 子进程句柄 */
  child: ChildProcess
  /** 当前状态 */
  status: BackgroundShellStatus
  /** 退出码（未退出或信号终止时为 null/-1） */
  exitCode: number | null
  /** 退出信号 */
  signal: NodeJS.Signals | null
  /** 运行失败/启动错误说明 */
  errorMessage?: string
  /** 输出分片列表（按时间顺序，绝对偏移连续） */
  chunks: OutputChunk[]
  /** 已产生的总字符数（即下一个字符的绝对偏移） */
  totalChars: number
  /** 当前缓冲中仍保留的最早绝对偏移 */
  earliestChar: number
  /** 因缓冲上限被丢弃的累计字符数 */
  droppedChars: number
  /** 会话超时定时器 */
  timer: NodeJS.Timeout | null
  /** 等待新输出或状态变化的回调集合 */
  waiters: Set<() => void>
  /** 是否已结算结束状态 */
  finished: boolean
}

/** 轮询输出时可选参数。 */
export interface PollBackgroundShellOptions {
  /** 从哪个绝对字符偏移开始读取；未传时返回当前缓冲的最新尾部窗口 */
  offset?: number
  /** 等待新输出或进程结束的最长毫秒数 */
  waitMs: number
  /** 单次返回最大字符数 */
  maxChars: number
  /** 外层取消信号：取消只结束本次等待，不终止后台进程 */
  signal?: AbortSignal
}

/** 轮询输出结果。 */
export interface BackgroundShellPollResult {
  /** 会话 ID */
  sessionId: string
  /** 原始命令（过长截断展示） */
  command: string
  /** 工作目录相对路径 */
  cwd: string
  /** 当前状态 */
  status: BackgroundShellStatus
  /** 是否仍在运行 */
  running: boolean
  /** 退出码（未退出为 null） */
  exitCode: number | null
  /** 退出信号 */
  signal: string | null
  /** 是否因超时被终止 */
  timedOut: boolean
  /** 是否被主动停止 */
  killed: boolean
  /** 启动时刻 ISO 字符串 */
  startedAt: string
  /** 已运行毫秒数 */
  durationMs: number
  /** 本次返回的输出文本 */
  output: string
  /** 下一次读取应传入的绝对字符偏移 */
  nextOffset: number
  /** 在 nextOffset 之后是否还有未返回的输出 */
  hasMore: boolean
  /** 因缓冲上限或请求偏移过早而无法返回的字符数 */
  droppedChars: number
  /** 是否达到单次返回字符上限 */
  truncated: boolean
  /** 启动/运行错误说明 */
  error?: string
}

/** 停止会话结果。 */
export interface KillBackgroundShellResult {
  /** 会话 ID */
  sessionId: string
  /** 停止后的状态 */
  status: BackgroundShellStatus
  /** 是否本次真正终止了运行中的进程 */
  killed: boolean
  /** 退出码（可为 null） */
  exitCode: number | null
  /** 退出信号（可为 null） */
  signal: string | null
}

/** 后台会话列表项（用于容量错误提示、对话摘要面板与诊断）。 */
export interface BackgroundShellSessionSummary {
  /** 会话 ID */
  sessionId: string
  /** 当前状态 */
  status: BackgroundShellStatus
  /** 截断后的命令文本 */
  command: string
  /** 启动时刻 */
  startedAt: string
  /** 阶段 32：相对工作区的工作目录 */
  relativeCwd: string
  /** 阶段 32：执行后端（host 宿主机 / container 隔离容器） */
  backend: BackgroundShellBackend
  /** 阶段 32：退出码（运行中或未知为 null） */
  exitCode: number | null
}

/** 启动后台会话结果。 */
export type StartBackgroundShellResult =
  | { ok: true; session: BackgroundShellSession }
  | { ok: false; error: string }

/** 把命令截断到安全展示长度。 */
function truncateCommand(command: string): string {
  // 超过 300 字符截断并加省略号
  return command.length > 300 ? `${command.slice(0, 300)}…` : command
}

/**
 * 后台命令会话管理器。
 * 默认导出全局单例供交互式主 Agent 共用；测试可自行 new 独立实例避免互相影响。
 */
export class BackgroundShellManager {
  /** 全部会话表（按创建顺序保留） */
  private readonly sessions = new Map<string, BackgroundShellSession>()
  /** 阶段 31：容器后端启动依赖（默认走真实 docker run，测试可注入假进程） */
  private readonly spawnContainer: (runtime: string, args: string[]) => ChildProcess
  /** 阶段 31：容器后端强制终止依赖（默认同步执行 docker kill，测试可注入记录函数） */
  private readonly killContainer: (runtime: string, containerName: string) => void

  /** 阶段 31：创建管理器，可选注入容器运行时依赖便于离线单测。 */
  constructor(options: BackgroundShellManagerOptions = {}) {
    // 保存容器启动函数；未注入时默认以隐藏窗口方式启动容器 CLI 子进程（与一次性容器一致）
    this.spawnContainer = options.spawnContainer ?? ((runtime, args) => spawn(runtime, args, { windowsHide: true }))
    // 保存容器终止函数；未注入时默认同步执行 docker kill 并吞掉异常（与一次性容器清理逻辑一致）
    this.killContainer =
      options.killContainer ??
      ((runtime, containerName) => {
        // 容器可能已经退出，失败时静默忽略
        try {
          // 同步清理，最多等待 3 秒，与一次容器超时清理保持一致
          spawnSync(runtime, ['kill', containerName], { timeout: 3000, windowsHide: true })
        } catch {
          // 清理失败不覆盖原始超时/停止原因
        }
      })
  }

  /** 阶段 31：终止一个会话对应的后端资源（容器后端同时杀 docker CLI 进程树与容器实例）。 */
  private terminateSession(session: BackgroundShellSession): void {
    // 先终止本地子进程树，释放 stdout/stderr 与退出监听
    killProcessTree(session.child)
    // 容器后端还需要显式杀容器，避免仅杀 CLI 子进程导致容器常驻孤儿
    if (session.backend === 'container' && session.containerName && session.runtime) {
      // 调用可注入的容器终止函数（默认 docker kill）
      this.killContainer(session.runtime, session.containerName)
    }
  }

  /** 阶段 31：组装容器后端的 docker run 与容器内工作目录参数（纯计算，抛错由调用方转可读错误）。 */
  private buildContainerSessionArgs(input: StartBackgroundShellInput, containerName: string): string[] {
    // 把宿主机 cwd 映射为容器内 /workspace 下的工作目录
    const containerCwd = toContainerPath(input.workspaceRoot, input.cwd)
    // 复用一次性容器安全参数：--rm、无网络、只读根文件系统、cap-drop ALL、资源限额、只挂载工作区
    return buildContainerRunArgs({
      // 容器名，停止/超时时用于 docker kill
      containerName,
      // 容器内工作目录
      containerCwd,
      // 宿主机工作区绝对路径，作为 bind mount 源
      hostWorkspace: resolve(input.workspaceRoot),
      // 后台命令允许写入工作区（与前台 bash_tool 一致）
      readOnlyWorkspace: false,
      // 容器镜像取自集中配置
      image: getContainerImage(),
      // 容器内使用 sh 执行整条命令字符串（与前台容器执行一致）
      command: 'sh',
      // -lc 让命令以登录 shell 语义在容器内执行
      args: ['-lc', input.command]
    })
  }

  /** 向会话输出缓冲追加文本并维持最大字符上限。 */
  private appendOutput(session: BackgroundShellSession, text: string): void {
    // 空文本不追加
    if (!text) return
    // 记录追加前的总偏移
    const start = session.totalChars
    // 计算结束偏移
    const end = start + text.length
    // 追加分片
    session.chunks.push({ start, end, text })
    // 更新总字符数
    session.totalChars = end
    // 初始最早偏移为 0
    if (session.earliestChar === 0 && start === 0) session.earliestChar = 0
    // 超出缓冲上限时从最早分片裁剪
    while (session.chunks.length > 0 && session.totalChars - session.chunks[0].start > AGENT_RUNTIME_LIMITS.backgroundShellMaxBufferChars) {
      // 取最早分片
      const first = session.chunks[0]
      // 需要裁掉的字符数 = (剩余总量 - 上限)
      const overflow = session.totalChars - first.start - AGENT_RUNTIME_LIMITS.backgroundShellMaxBufferChars
      // 若整片都可裁掉
      if (overflow >= first.text.length) {
        // 丢弃整片
        session.chunks.shift()
        // 累计丢弃字符数
        session.droppedChars += first.text.length
        // 更新最早偏移
        session.earliestChar = first.end
        // 继续检查下一个分片
        continue
      }
      // 部分裁剪首片
      first.text = first.text.slice(overflow)
      // 更新首片起始偏移
      first.start += overflow
      // 累计丢弃字符数
      session.droppedChars += overflow
      // 更新最早偏移
      session.earliestChar = first.start
      // 已满足上限
      break
    }
    // 若缓冲为空（理论上不会）同步最早偏移
    if (session.chunks.length === 0) session.earliestChar = session.totalChars
    // 唤醒所有等待输出的轮询调用
    this.notify(session)
  }

  /** 唤醒当前会话的全部等待者。 */
  private notify(session: BackgroundShellSession): void {
    // 逐个调用并清空
    for (const waiter of [...session.waiters]) {
      // 调用等待回调
      try {
        // 触发 Promise resolve
        waiter()
      } catch {
        // 单个等待者异常不影响其他等待者
      }
    }
    // 清空等待集合
    session.waiters.clear()
  }

  /** 结算会话结束状态，清理定时器并唤醒等待者。 */
  private finish(
    session: BackgroundShellSession,
    status: BackgroundShellStatus,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    errorMessage?: string
  ): void {
    // 只结算一次
    if (session.finished) return
    // 标记已结束
    session.finished = true
    // 写入最终状态
    session.status = status
    // 写入退出码
    session.exitCode = exitCode
    // 写入退出信号
    session.signal = signal
    // 记录错误说明
    if (errorMessage) session.errorMessage = errorMessage
    // 清理最长运行定时器
    if (session.timer) {
      // 移除定时器
      clearTimeout(session.timer)
      // 置空引用
      session.timer = null
    }
    // 唤醒轮询等待者
    this.notify(session)
  }

  /** 启动一个受管后台命令会话。 */
  start(input: StartBackgroundShellInput): StartBackgroundShellResult {
    // 先清理已结束的旧会话，为容量腾出空间（保留最近结束的 1 条便于查询结果）
    this.pruneFinishedSessions()
    // 超过会话上限拒绝，避免进程数量失控
    if (this.sessions.size >= AGENT_RUNTIME_LIMITS.backgroundShellMaxSessions) {
      // 汇总当前会话便于模型决定停止谁
      const active = [...this.sessions.values()].map((item) => `${item.id}(${item.status})`)
      // 返回可读错误
      return {
        ok: false,
        error: `后台命令会话已达上限 ${AGENT_RUNTIME_LIMITS.backgroundShellMaxSessions}，请先用 bash_background_kill 停止旧会话：${active.join('、')}`
      }
    }
    // 生成随机会话 ID
    const id = randomUUID()
    // 启动时刻
    const startedAt = Date.now()
    // 阶段 31 / 39：确定本次会话执行后端（默认宿主机，显式传 container / native 才走隔离后端）
    const backend: BackgroundShellBackend =
      input.backend === 'container' ? 'container' : input.backend === 'native' ? 'native' : 'host'
    // 容器后端运行容器名与运行时先占位
    let containerName: string | undefined
    // 容器后端运行时命令先占位
    let runtime: string | undefined
    // 子进程句柄先占位
    let child: ChildProcess
    try {
      if (backend === 'container') {
        // 容器后端：读取集中配置的容器运行时（默认 docker）
        runtime = getContainerRuntime()
        // 生成全局唯一容器名，前缀与一次性容器区分，便于排查残留
        containerName = `fang-bg-${randomBytes(4).toString('hex')}`
        // 组装 docker run 参数（复用一次性容器安全边界，仅生命周期改为随会话常驻）
        const args = this.buildContainerSessionArgs(input, containerName)
        // 启动长时 docker run 子进程，容器退出时子进程 close 事件即会话退出
        child = this.spawnContainer(runtime, args)
      } else if (backend === 'native') {
        // 阶段 39 修订：按平台构建 shell 调用（Windows cmd.exe / Unix sh -lc），与前台 bash_tool 一致
        const nativeShell = buildNativeShellInvocation(input.command)
        // 阶段 39：原生沙箱后端，复用一次性原生启动计划（无网络、只允许写工作区与临时目录）
        const plan = buildNativeRunPlan({
          // 平台对应的 shell 可执行文件
          command: nativeShell.command,
          // 平台对应的 shell 参数
          args: nativeShell.args,
          // 已授权的工作目录
          cwd: input.cwd,
          // 所属工作区根目录，沙箱只放行该目录写入
          workspaceRoot: input.workspaceRoot,
          // 透传白名单环境变量，原生沙箱会覆盖 HOME/TMP 到临时目录
          env: input.env
        })
        // 当前平台不支持原生沙箱时抛出可读错误
        if (!plan) throw new Error('当前平台没有可用的原生沙箱后端')
        // 启动原生沙箱包装进程，其退出即会话退出
        child = spawn(plan.command, plan.args, {
          // 工作目录固定为已授权目录
          cwd: input.cwd,
          // 使用原生沙箱环境（含 HOME/TMP 覆盖）
          env: plan.env ?? input.env,
          // Windows 隐藏控制台窗口
          windowsHide: true
        })
      } else {
        // 宿主机后端：通过系统 shell 启动命令（与 bash_tool 一致，Windows 走 cmd，Unix 走 /bin/sh）
        child = spawn(input.command, [], {
          // 工作目录固定为已授权目录
          cwd: input.cwd,
          // 命令字符串交由系统 shell 解析
          shell: true,
          // 仅透传白名单环境变量
          env: input.env,
          // Windows 隐藏控制台窗口
          windowsHide: true
        })
      }
    } catch (error) {
      // 同步启动失败返回可读错误（区分容器与宿主机后端便于排查）
      const scene = backend === 'container' ? '启动后台命令容器失败' : '启动后台命令失败'
      // 返回错误结果
      return { ok: false, error: `${scene}：${error instanceof Error ? error.message : '未知错误'}` }
    }
    // 组装会话对象
    const session: BackgroundShellSession = {
      id,
      command: input.command,
      cwd: input.cwd,
      relativeCwd: input.relativeCwd,
      workspaceRoot: input.workspaceRoot,
      startedAt,
      timeoutMs: input.timeoutMs,
      // 记录执行后端，停止/超时/退出清理时按后端选择终止方式
      backend,
      // 容器名（宿主机后端为 undefined）
      containerName,
      // 容器运行时（宿主机后端为 undefined）
      runtime,
      child,
      status: 'running',
      exitCode: null,
      signal: null,
      chunks: [],
      totalChars: 0,
      earliestChar: 0,
      droppedChars: 0,
      timer: null,
      waiters: new Set(),
      finished: false
    }
    // 写入会话表
    this.sessions.set(id, session)
    // 标准输出流式解码器
    const stdoutDecoder = new StringDecoder('utf8')
    // 标准错误流式解码器
    const stderrDecoder = new StringDecoder('utf8')
    // 收集标准输出
    child.stdout?.on('data', (chunk: Buffer) => {
      // 流式解码并按 UTF-8 文本追加到统一输出流
      this.appendOutput(session, stdoutDecoder.write(chunk))
    })
    // 收集标准错误
    child.stderr?.on('data', (chunk: Buffer) => {
      // 流式解码并按 UTF-8 文本追加到统一输出流
      this.appendOutput(session, stderrDecoder.write(chunk))
    })
    // 启动失败（如 shell 不存在）
    child.on('error', (error) => {
      // 写入错误信息文本并结算为 failed
      this.appendOutput(session, `\n[后台命令启动错误] ${error.message}\n`)
      // 结算状态
      this.finish(session, 'failed', -1, null, error.message)
    })
    // 进程退出
    child.on('close', (code, closeSignal) => {
      // 冲刷两个解码器尾部残留字节，避免末尾多字节字符丢失
      const tail = stdoutDecoder.end() + stderrDecoder.end()
      // 尾部非空则追加
      if (tail) this.appendOutput(session, tail)
      // 已由超时/主动停止结算时仍补充真实退出信号与退出码
      if (session.finished) {
        // 仅补全退出码/信号
        if (session.exitCode === null) session.exitCode = code ?? -1
        // 补充信号
        session.signal = closeSignal ?? session.signal
        // 返回
        return
      }
      // 保留超时/主动停止状态，其余退出统一标记 exited，由 exitCode 区分成功与失败
      const finalStatus: BackgroundShellStatus =
        session.status === 'killed' || session.status === 'timed_out' ? session.status : 'exited'
      // 结算最终状态
      this.finish(session, finalStatus, code ?? -1, closeSignal ?? null)
    })
    // 设置最长运行定时器
    session.timer = setTimeout(() => {
      // 仅运行中才超时终止
      if (session.finished) return
      // 阶段 31 / 39：按后端生成超时提示文案
      const targetScene = session.backend === 'container' ? '隔离容器' : session.backend === 'native' ? '原生沙箱进程树' : '进程树'
      // 先标记超时状态，再终止后端资源
      session.status = 'timed_out'
      // 记录超时说明
      session.errorMessage = `后台命令运行超过最长时限 ${input.timeoutMs} 毫秒，已终止${targetScene}`
      // 追加提示日志
      this.appendOutput(session, `\n[后台命令超时] 已运行 ${input.timeoutMs} 毫秒，正在终止${targetScene}\n`)
      // 按后端终止进程树（容器后端同时 docker kill 容器）
      this.terminateSession(session)
      // 结算状态
      this.finish(session, 'timed_out', -1, null, session.errorMessage)
    }, Math.max(1000, input.timeoutMs))
    // 返回会话
    return { ok: true, session }
  }

  /** 清理已结束的旧会话：最多保留最近结束的 1 条查询用，其余移除记录。 */
  private pruneFinishedSessions(): void {
    // 已结束会话列表（Map 顺序即创建顺序）
    const finished = [...this.sessions.values()].filter((item) => item.finished)
    // 至少保留最近结束的 1 条
    if (finished.length <= 1) return
    // 需要删除的旧结束会话
    for (const item of finished.slice(0, finished.length - 1)) {
      // 从表里删除
      this.sessions.delete(item.id)
    }
  }

  /** 按会话 ID 与工作区根目录查找会话（跨工作区不可见）。 */
  get(sessionId: string, workspaceRoot: string): BackgroundShellSession | undefined {
    // 查找会话
    const session = this.sessions.get(sessionId)
    // 不存在或不属于当前工作区返回 undefined
    if (!session || session.workspaceRoot !== workspaceRoot) return undefined
    // 返回会话
    return session
  }

  /** 列出当前工作区的后台会话摘要。 */
  list(workspaceRoot: string): BackgroundShellSessionSummary[] {
    // 过滤工作区并转换为摘要（最新启动排前面，方便面板展示）
    return [...this.sessions.values()]
      .filter((item) => item.workspaceRoot === workspaceRoot)
      .sort((left, right) => right.startedAt - left.startedAt)
      .map((item) => ({
        sessionId: item.id,
        status: item.status,
        command: truncateCommand(item.command),
        startedAt: new Date(item.startedAt).toISOString(),
        // 阶段 32：补充面板展示字段
        relativeCwd: item.relativeCwd,
        backend: item.backend,
        exitCode: item.exitCode
      }))
  }

  /** 读取指定区间的输出并计算游标与截断标记。 */
  private readChunkRange(
    session: BackgroundShellSession,
    offset: number,
    maxChars: number
  ): { output: string; nextOffset: number; hasMore: boolean; droppedChars: number; truncated: boolean } {
    // 请求偏移低于当前缓冲最早偏移时，从最早可用位置开始并记录丢字
    const requestedDropped = offset < session.earliestChar ? session.earliestChar - offset : 0
    // 实际读取起点
    const start = Math.max(offset, session.earliestChar)
    // 结果文本
    let output = ''
    // 从分片中找到覆盖 start 的位置开始拼接
    for (const chunk of session.chunks) {
      // 跳过早于起点的分片
      if (chunk.end <= start) continue
      // 当前可截取的起始下标
      const localStart = Math.max(0, start - chunk.start)
      // 剩余可返回字符数
      const remaining = maxChars - output.length
      // 已达上限退出
      if (remaining <= 0) break
      // 截取当前分片可用部分
      const piece = chunk.text.slice(localStart, localStart + remaining)
      // 追加到结果
      output += piece
      // 到达单次上限退出
      if (output.length >= maxChars) break
    }
    // 下一个游标
    const nextOffset = start + output.length
    // 是否还有未返回输出
    const hasMore = nextOffset < session.totalChars
    // 是否被单次上限截断
    const truncated = hasMore
    // 丢弃字符数 = 缓冲已丢弃 + 本次请求偏移过早丢弃
    return { output, nextOffset, hasMore, droppedChars: session.droppedChars + requestedDropped, truncated }
  }

  /** 把内部会话状态转为对模型可见的轮询结果。 */
  private toPollResult(
    session: BackgroundShellSession,
    range: { output: string; nextOffset: number; hasMore: boolean; droppedChars: number; truncated: boolean }
  ): BackgroundShellPollResult {
    // 返回结构化结果
    return {
      sessionId: session.id,
      command: truncateCommand(session.command),
      cwd: session.relativeCwd,
      status: session.status,
      running: session.status === 'running' && !session.finished,
      exitCode: session.exitCode,
      signal: session.signal ?? null,
      timedOut: session.status === 'timed_out',
      killed: session.status === 'killed',
      startedAt: new Date(session.startedAt).toISOString(),
      durationMs: Math.max(0, Date.now() - session.startedAt),
      output: range.output,
      nextOffset: range.nextOffset,
      hasMore: range.hasMore,
      droppedChars: range.droppedChars,
      truncated: range.truncated,
      ...(session.errorMessage ? { error: session.errorMessage } : {})
    }
  }

  /** 轮询后台会话输出；运行中且无新内容时最多等待 waitMs 毫秒。 */
  async poll(
    sessionId: string,
    workspaceRoot: string,
    options: PollBackgroundShellOptions
  ): Promise<BackgroundShellPollResult | null> {
    // 校验归属
    const session = this.get(sessionId, workspaceRoot)
    // 不存在返回 null
    if (!session) return null
    // 限制单次返回字符数
    const maxChars = Math.min(
      AGENT_RUNTIME_LIMITS.backgroundShellOutputMaxChars,
      Math.max(100, Math.trunc(options.maxChars))
    )
    // 计算初始读取起点：未传 offset 时从缓冲尾部最近 maxChars 字符开始
    const initialOffset =
      typeof options.offset === 'number' && Number.isFinite(options.offset)
        ? Math.max(0, Math.trunc(options.offset))
        : Math.max(session.earliestChar, session.totalChars - maxChars)
    // 初始读取
    let range = this.readChunkRange(session, initialOffset, maxChars)
    // 如果已有输出、进程已结束、不等待、已取消或已达到本次返回上限，直接返回
    const hasAvailableOutput = session.totalChars > initialOffset
    if (hasAvailableOutput || session.finished || options.waitMs <= 0 || options.signal?.aborted) {
      // 返回当前结果
      return this.toPollResult(session, range)
    }
    // 等待新输出或进程结束（受 waitMs 与取消信号约束）
    await new Promise<void>((resolvePromise) => {
      // 等待是否已结算
      let settled = false
      // 统一结算清理
      const done = (): void => {
        // 防止重复结算
        if (settled) return
        // 标记结算
        settled = true
        // 清理定时器
        clearTimeout(timer)
        // 清理取消监听
        options.signal?.removeEventListener('abort', onAbort)
        // 从等待集合移除
        session.waiters.delete(onUpdate)
        // 结束 Promise
        resolvePromise()
      }
      // 数据/状态变化回调
      const onUpdate = (): void => done()
      // 取消回调
      const onAbort = (): void => done()
      // 超时定时器
      const timer = setTimeout(done, Math.min(AGENT_RUNTIME_LIMITS.backgroundShellWaitMaxMs, Math.max(0, options.waitMs)))
      // 注册等待回调
      session.waiters.add(onUpdate)
      // 注册取消监听
      options.signal?.addEventListener('abort', onAbort, { once: true })
    })
    // 等待结束后始终按初始偏移读取：有新增输出则返回增量，没有则返回空串与当前状态
    range = this.readChunkRange(session, initialOffset, maxChars)
    // 返回结果
    return this.toPollResult(session, range)
  }

  /** 停止指定后台会话：终止进程树并等待宽限时间，返回最终状态。 */
  async kill(sessionId: string, workspaceRoot: string): Promise<KillBackgroundShellResult | null> {
    // 校验归属
    const session = this.get(sessionId, workspaceRoot)
    // 不存在返回 null
    if (!session) return null
    // 已结束直接返回当前状态
    if (session.finished) {
      // 返回非本次终止结果
      return {
        sessionId: session.id,
        status: session.status,
        killed: false,
        exitCode: session.exitCode,
        signal: session.signal ?? null
      }
    }
    // 先标记为主动停止，防止 close 覆盖为 exited
    session.status = 'killed'
    // 阶段 31 / 39：按后端生成停止日志文案
    const stopScene = session.backend === 'container' ? '隔离容器' : session.backend === 'native' ? '原生沙箱进程树' : '进程树'
    // 追加停止日志
    this.appendOutput(session, `\n[后台命令] 收到停止请求，正在终止${stopScene}\n`)
    // 按后端终止资源（容器后端同时 docker kill 容器）
    this.terminateSession(session)
    // 等待 close 或宽限超时
    await new Promise<void>((resolvePromise) => {
      // 是否已结算
      let settled = false
      // 统一结算清理
      const done = (): void => {
        // 防止重复结算
        if (settled) return
        // 标记结算
        settled = true
        // 清理定时器
        clearTimeout(timer)
        // 从等待集合移除
        session.waiters.delete(onUpdate)
        // 结束 Promise
        resolvePromise()
      }
      // 状态变化回调
      const onUpdate = (): void => done()
      // 宽限定时器
      const timer = setTimeout(done, AGENT_RUNTIME_LIMITS.backgroundShellKillGraceMs)
      // 注册等待
      session.waiters.add(onUpdate)
    })
    // 宽限结束仍未结算时补充最终状态
    if (!session.finished) {
      // 结算为 killed
      this.finish(session, 'killed', session.exitCode ?? -1, null)
    }
    // 返回最终结果
    return {
      sessionId: session.id,
      status: session.status,
      killed: true,
      exitCode: session.exitCode,
      signal: session.signal ?? null
    }
  }

  /** 终止全部受管后台进程树（应用退出时调用）。 */
  disposeAll(): void {
    // 遍历全部会话
    for (const session of this.sessions.values()) {
      // 仅处理运行中的进程
      if (session.finished) continue
      // 标记主动停止
      session.status = 'killed'
      // 按后端终止进程树与容器（容器后端同时 docker kill）
      this.terminateSession(session)
      // 清理定时器并结算
      this.finish(session, 'killed', -1, null)
    }
    // 清空会话表
    this.sessions.clear()
  }
}

/** 全局后台会话管理器单例：交互式主 Agent 的本地工具默认共享同一实例。 */
export const backgroundShellManager = new BackgroundShellManager()