/**
 * 阶段 18C：轻量 App Server（JSON-RPC 2.0 / NDJSON）核心。
 * 参考 Codex App Server 的 Thread / Turn / Item 原语：
 * - 客户端通过 initialize 握手，thread/start 建线程，turn/start 发起一轮任务，turn/interrupt 中断；
 * - 服务端把运行时事件映射为 turn/started、item/started、item/delta、item/completed、turn/completed 通知；
 * - 传输层只依赖 Node Readable/Writable，不绑定 Electron，便于 CLI、IDE、SDK 复用与单元测试。
 * 当前为进程内协议核心与适配层，真实桌面登录会话/模型凭证由宿主注入 turnRunner 与插件列表。
 */
import { randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import {
  AGENT_PROTOCOL_SERVER_NAME,
  AGENT_PROTOCOL_VERSION,
  AgentEventItemMapper,
  JSON_RPC_ERROR_CODES,
  type JsonRpcErrorResponse,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type ProtocolNotification
} from '../../shared/agent-protocol'
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
import type { ChatAgentEvent } from '../../shared/models'

/** 线程状态（进程内）。 */
export interface AppServerThread {
  /** 线程 ID。 */
  id: string
  /** 工作区目录。 */
  cwd: string
  /** 智能体 ID。 */
  agentId: string
  /** 模型 ID（可选，由宿主决定实际模型）。 */
  model: string
  /** 创建时间 ISO。 */
  createdAt: string
}

/** 活动回合状态。 */
interface ActiveTurn {
  /** 回合 ID。 */
  id: string
  /** 所属线程 ID。 */
  threadId: string
  /** 取消控制器。 */
  controller: AbortController
  /** 开始时间毫秒。 */
  startedAt: number
}

/** 宿主注入的回合执行器：返回与桌面主循环一致的 ChatAgentEvent 流。 */
export type AppServerTurnRunner = (input: {
  /** 线程信息。 */
  thread: AppServerThread
  /** 回合 ID。 */
  turnId: string
  /** 用户输入文本。 */
  text: string
  /** 取消信号。 */
  signal: AbortSignal
}) => AsyncIterable<ChatAgentEvent>

/** 宿主注入的插件列表条目（只暴露必要元信息）。 */
export interface AppServerPluginInfo {
  /** 插件/技能 ID。 */
  id: string
  /** 名称。 */
  name: string
  /** 类型。 */
  kind: 'mcp' | 'skill'
  /** 版本。 */
  version: string
  /** 信任等级。 */
  trustLevel: string
  /** 是否启用。 */
  enabled: boolean
  /** 签名状态（阶段 18C 插件审核）：verified / unverified / invalid / tampered / unknown。 */
  signatureStatus?: string
}

/** App Server 处理器集合。 */
export interface AppServerHandlers {
  /** 执行一轮任务（必须支持 signal 取消）。 */
  runTurn: AppServerTurnRunner
  /** 列出当前账号插件（可选；未提供返回空数组）。 */
  listPlugins?: () => Promise<AppServerPluginInfo[]>
}

/** 通知输出回调。 */
export type AppServerEmit = (notification: JsonRpcNotification) => void

/** 构造错误响应。 */
function errorResponse(id: JsonRpcRequest['id'], code: number, message: string, data?: unknown): JsonRpcErrorResponse {
  // 返回标准错误结构
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data !== undefined ? { data } : {}) }
  }
}

/** 从 params 读取字符串字段。 */
function readString(params: Record<string, unknown> | undefined, key: string): string {
  // 非字符串返回空串
  return typeof params?.[key] === 'string' ? (params[key] as string).trim() : ''
}

/** 把 turn/start 的 input 归一化为文本：支持字符串、{text} 或 [{type:'text',text}]。 */
export function normalizeTurnInput(input: unknown): string {
  // 直接字符串
  if (typeof input === 'string') return input.trim()
  // 数组形式
  if (Array.isArray(input)) {
    // 拼接所有文本块
    return input
      .map((item) => {
        // 字符串块直接返回
        if (typeof item === 'string') return item
        // 对象块读取 text
        if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
          return String((item as { text: string }).text)
        }
        // 其他忽略
        return ''
      })
      .join('\n')
      .trim()
  }
  // 单个对象读取 text
  if (input && typeof input === 'object' && typeof (input as { text?: unknown }).text === 'string') {
    return String((input as { text: string }).text).trim()
  }
  // 其他返回空串
  return ''
}

/** JSON-RPC App Server 核心（不直接绑定传输通道）。 */
export class AgentAppServer {
  /** 线程表。 */
  private readonly threads = new Map<string, AppServerThread>()
  /** 线程 → 活动回合。 */
  private readonly activeTurns = new Map<string, ActiveTurn>()
  /** 通知输出回调，由传输层注入。 */
  private emit: AppServerEmit = () => undefined
  /** 是否已 initialize。 */
  private initialized = false

  /** 构造服务。 */
  constructor(private readonly handlers: AppServerHandlers) {}

  /** 设置通知输出回调。 */
  setEmitter(emit: AppServerEmit): void {
    // 保存回调
    this.emit = emit
  }

  /** 处理一条已解析的 JSON-RPC 消息，返回响应或 null（通知无响应）。 */
  async handleRequest(request: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    // 取得请求 ID（通知没有 id）
    const hasId = Object.prototype.hasOwnProperty.call(request, 'id')
    const id = request.id ?? null
    // 方法必须是非空字符串
    if (typeof request.method !== 'string' || !request.method.trim()) {
      return hasId ? errorResponse(id, JSON_RPC_ERROR_CODES.invalidRequest, '缺少 method') : null
    }
    try {
      // 分发方法
      const result = await this.dispatch(request.method, request.params ?? {})
      // 通知不回响应
      if (!hasId) return null
      // 成功响应
      return { jsonrpc: '2.0', id, result }
    } catch (error) {
      // 业务异常统一转 JSON-RPC 错误
      const message = error instanceof Error ? error.message : String(error)
      if (!hasId) return null
      // 区分参数错误与方法不存在
      const code =
        message.startsWith('METHOD_NOT_FOUND:')
          ? JSON_RPC_ERROR_CODES.methodNotFound
          : message.startsWith('INVALID_PARAMS:')
            ? JSON_RPC_ERROR_CODES.invalidParams
            : JSON_RPC_ERROR_CODES.internalError
      // 去掉内部前缀
      const clean = message.replace(/^(METHOD_NOT_FOUND|INVALID_PARAMS):\s*/, '')
      // 返回错误
      return errorResponse(id, code, clean)
    }
  }

  /** 按方法名分发。 */
  private async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === 'initialize') {
      // 握手：记录客户端信息（仅用于能力协商）
      this.initialized = true
      return {
        serverInfo: { name: AGENT_PROTOCOL_SERVER_NAME, version: AGENT_PROTOCOL_VERSION },
        protocolVersion: AGENT_PROTOCOL_VERSION,
        capabilities: { threads: true, turns: true, interrupt: true, plugins: true }
      }
    }
    if (method === 'thread/start') {
      // 创建线程
      const thread: AppServerThread = {
        id: `thread-${randomUUID()}`,
        cwd: readString(params, 'cwd') || process.cwd(),
        agentId: readString(params, 'agentId') || 'default',
        model: readString(params, 'model'),
        createdAt: new Date().toISOString()
      }
      // 保存并返回
      this.threads.set(thread.id, thread)
      return { thread }
    }
    if (method === 'turn/start') {
      // 校验线程存在
      const threadId = readString(params, 'threadId')
      const thread = this.threads.get(threadId)
      if (!thread) throw new Error('INVALID_PARAMS: 线程不存在，请先调用 thread/start')
      // 已存在活动回合时拒绝并发
      if (this.activeTurns.has(threadId)) throw new Error('INVALID_PARAMS: 该线程已有运行中的回合，请先等待完成或 interrupt')
      // 归一化用户输入
      const text = normalizeTurnInput(params?.input)
      if (!text) throw new Error('INVALID_PARAMS: input 不能为空')
      // 创建回合与取消控制器
      const turnId = `turn-${randomUUID()}`
      const active: ActiveTurn = { id: turnId, threadId, controller: new AbortController(), startedAt: Date.now() }
      // 登记活动回合
      this.activeTurns.set(threadId, active)
      // 异步执行回合，不阻塞 turn/start 响应
      queueMicrotask(() => {
        // 启动后台流，不向调用方抛异步异常
        void this.runTurnLoop(thread, active, text).catch(() => undefined)
      })
      // 返回初始回合
      return { turn: { id: turnId, threadId, status: 'inProgress', startedAt: new Date(active.startedAt).toISOString() } }
    }
    if (method === 'turn/interrupt') {
      // 找线程与回合
      const threadId = readString(params, 'threadId')
      const turnId = readString(params, 'turnId')
      const active = this.activeTurns.get(threadId)
      // 没有活动回合或 turnId 不匹配时按参数错误返回
      if (!active || (turnId && active.id !== turnId)) throw new Error('INVALID_PARAMS: 没有匹配的活动回合')
      // 触发取消
      active.controller.abort()
      // 返回空成功
      return {}
    }
    if (method === 'plugin/list') {
      // 列出插件
      const plugins = this.handlers.listPlugins ? await this.handlers.listPlugins() : []
      // 返回列表
      return { plugins }
    }
    // 未支持的方法
    throw new Error(`METHOD_NOT_FOUND: 未知方法 ${method}`)
  }

  /** 执行回合事件流并把事件映射成协议通知。 */
  private async runTurnLoop(thread: AppServerThread, active: ActiveTurn, text: string): Promise<void> {
    // 创建事件映射器
    const mapper = new AgentEventItemMapper(thread.id, active.id)
    // 发送回合开始与用户消息完成项
    this.sendNotifications(mapper.start(text))
    try {
      // 调用宿主执行器
      const stream = this.handlers.runTurn({ thread, turnId: active.id, text, signal: active.controller.signal })
      // 逐事件消费
      for await (const event of stream) {
        // 映射并发送通知
        this.sendNotifications(mapper.push(event))
      }
    } catch (error) {
      // 执行器异常转换为 error 事件，保证客户端收到终态
      const message = error instanceof Error ? error.message : String(error)
      this.sendNotifications(
        mapper.push({
          type: 'error',
          code: 'APP_SERVER_RUN_FAILED',
          message,
          durationMs: Date.now() - active.startedAt
        })
      )
    } finally {
      // 清理活动回合
      this.activeTurns.delete(active.threadId)
    }
  }

  /** 把协议通知补上 jsonrpc 字段后交给传输层。 */
  private sendNotifications(notifications: ProtocolNotification[]): void {
    // 逐条发送
    for (const notification of notifications) {
      // 发出标准 JSON-RPC 通知
      this.emit({ jsonrpc: '2.0', method: notification.method, params: notification.params })
    }
  }

  /** 取消所有活动回合（宿主退出时调用）。 */
  abortAll(): void {
    // 逐个中止
    for (const active of this.activeTurns.values()) active.controller.abort()
  }
}

/** 把单行文本解析为 JSON-RPC 请求；解析失败返回 null。 */
export function parseJsonRpcLine(line: string): { request?: JsonRpcRequest; error?: JsonRpcResponse } {
  // 空行忽略
  if (!line.trim()) return {}
  // 超长行拒绝
  if (line.length > AGENT_RUNTIME_LIMITS.appServerMaxLineChars) {
    // 返回解析错误
    return { error: errorResponse(null, JSON_RPC_ERROR_CODES.invalidRequest, '请求行超过最大长度限制') }
  }
  try {
    // 解析 JSON
    const parsed = JSON.parse(line) as unknown
    // 必须是对象且 jsonrpc=2.0
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: errorResponse(null, JSON_RPC_ERROR_CODES.invalidRequest, '请求必须是 JSON 对象') }
    }
    const obj = parsed as Record<string, unknown>
    if (obj.jsonrpc !== '2.0') {
      return { error: errorResponse((obj.id as JsonRpcRequest['id']) ?? null, JSON_RPC_ERROR_CODES.invalidRequest, 'jsonrpc 必须为 "2.0"') }
    }
    // 返回请求
    return { request: obj as unknown as JsonRpcRequest }
  } catch {
    // JSON 语法错误
    return { error: errorResponse(null, JSON_RPC_ERROR_CODES.parseError, 'JSON 解析失败') }
  }
}

/**
 * 把 App Server 挂到新行分隔（NDJSON）的 Readable/Writable 传输上。
 * 返回关闭函数（停止监听），用于进程退出或测试清理。
 */
export function attachJsonlTransport(
  server: AgentAppServer,
  readable: Readable,
  writable: Writable
): () => void {
  // 发送通知和响应
  const writeJson = (message: unknown): void => {
    // 写出单行 JSON
    writable.write(`${JSON.stringify(message)}\n`)
  }
  // 注入通知发送回调
  server.setEmitter((notification) => writeJson(notification))
  // 行缓冲
  let buffer = ''
  // 逐块读取
  const onData = (chunk: Buffer | string): void => {
    // 追加到缓冲
    buffer += chunk.toString()
    // 循环处理完整行
    let newlineIndex = buffer.indexOf('\n')
    while (newlineIndex >= 0) {
      // 取出一行（去掉可能的 \r）
      const line = buffer.slice(0, newlineIndex).replace(/\r$/, '')
      // 剩余缓冲
      buffer = buffer.slice(newlineIndex + 1)
      // 异步处理单行
      void handleLine(line)
      // 继续找下一个换行
      newlineIndex = buffer.indexOf('\n')
    }
  }
  // 处理单行请求
  const handleLine = async (line: string): Promise<void> => {
    // 解析
    const parsed = parseJsonRpcLine(line)
    // 解析错误直接写回
    if (parsed.error) {
      writeJson(parsed.error)
      return
    }
    // 空行跳过
    if (!parsed.request) return
    // 业务处理
    const response = await server.handleRequest(parsed.request)
    // 有响应就写回
    if (response) writeJson(response)
  }
  // 监听数据
  readable.on('data', onData)
  // 返回清理函数
  return () => {
    // 取消监听
    readable.off('data', onData)
    // 中止活动回合
    server.abortAll()
  }
}