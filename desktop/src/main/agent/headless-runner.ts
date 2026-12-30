/**
 * 阶段 18C：Headless CLI 运行器（不依赖 Electron，可被独立脚本编译执行）。
 * 复用正式 Harness：AiSdkRuntime + ToolRegistry + WorkspaceSandbox + 权限门控；
 * 输出支持 text / json / stream-json，事件语义与 App Server 协议共用 AgentEventItemMapper。
 * 无人值守默认只读（file_read / file_glob / file_grep / image_view / document_parse），显式 --allow-write 才开放工作区内写文件；不开放后台命令以免遗留进程；
 * 不开放 shell / Python / MCP 工具，避免命令行入口绕过桌面端确认流程。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  AGENT_PROTOCOL_VERSION,
  AgentEventItemMapper,
  HEADLESS_ENV_KEYS,
  HEADLESS_READ_ONLY_TOOLS,
  HEADLESS_WRITE_TOOLS,
  getHeadlessHelpText,
  parseHeadlessCliArgs,
  toHeadlessStreamEvent,
  type HeadlessCliOptions,
  type HeadlessInitEvent,
  type HeadlessResultObject,
  type HeadlessTokenUsage
} from '../../shared/agent-protocol'
import { REAL_EVAL_ENV_KEYS } from '../../shared/agent-real-eval'
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
import { DEFAULT_CONTEXT_COMPRESSION_MODE, resolveContextWindow, resolveMessageTokenBudget } from '../../shared/model-context'
import type { ChatAgentEvent } from '../../shared/models'
import { SCHEMA_SQL } from '../local-db/schema'
import { parseRealEvalModelConfigFromEnv } from './real-eval-cli-config'
import { AiSdkRuntime } from './ai-sdk-runtime'
import { DefaultPermissionGate } from './permission-gate'
import { ToolRegistry } from './tool-registry'
import { createDocumentTools } from './tools/document-tools'
import { createLocalTools } from './tools/local-tools'
import { WorkspaceSandbox } from './workspace/sandbox'

/** Headless 运行的输出与取消接口（便于测试注入）。 */
export interface HeadlessIo {
  /** 写入标准输出一行或文本片段。 */
  stdout: (text: string) => void
  /** 写入标准错误一行。 */
  stderr: (text: string) => void
  /** 外部取消信号。 */
  signal?: AbortSignal
}

/** Headless 可注入运行时（真实实现为 AiSdkRuntime，测试可替换）。 */
export interface HeadlessRuntimeLike {
  /** 返回事件流。 */
  run: (context: {
    tenantId: string
    userId: string
    conversationId: string
    agentId: string
    messages: Array<{ role: 'user'; content: string }>
    signal?: AbortSignal
  }) => AsyncIterable<ChatAgentEvent>
}

/** Headless 运行结果（供调用方判断退出码）。 */
export interface HeadlessRunOutcome {
  /** 退出码：0 成功，1 失败/取消。 */
  exitCode: number
  /** 最终结果对象。 */
  result: HeadlessResultObject
}

/** 将 YUNQI_AGENT_* 环境变量映射为既有模型配置解析器的 FANG_EVAL_* 键，YUNQI 优先并兼容旧键。 */
function mapHeadlessEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  // 返回映射后的环境视图
  return {
    ...env,
    [REAL_EVAL_ENV_KEYS.provider]: env[HEADLESS_ENV_KEYS.provider] ?? env[REAL_EVAL_ENV_KEYS.provider],
    [REAL_EVAL_ENV_KEYS.baseUrl]: env[HEADLESS_ENV_KEYS.baseUrl] ?? env[REAL_EVAL_ENV_KEYS.baseUrl],
    [REAL_EVAL_ENV_KEYS.modelId]: env[HEADLESS_ENV_KEYS.modelId] ?? env[REAL_EVAL_ENV_KEYS.modelId],
    [REAL_EVAL_ENV_KEYS.apiKey]: env[HEADLESS_ENV_KEYS.apiKey] ?? env[REAL_EVAL_ENV_KEYS.apiKey],
    [REAL_EVAL_ENV_KEYS.effort]: env[HEADLESS_ENV_KEYS.effort] ?? env[REAL_EVAL_ENV_KEYS.effort]
  }
}

/** 校验并规范化工作区目录（必须已存在且是目录）。 */
export function resolveHeadlessWorkspace(cwd: string): string {
  // 转绝对路径
  const resolved = resolve(cwd)
  // 不存在则报错
  if (!existsSync(resolved)) throw new Error(`工作区目录不存在：${resolved}`)
  // 非目录则报错
  if (!statSync(resolved).isDirectory()) throw new Error(`工作区路径不是目录：${resolved}`)
  // 返回绝对路径
  return resolved
}

/** 计算当前权限档位下允许的工具名列表。 */
export function resolveHeadlessTools(mode: HeadlessCliOptions['permissionMode']): string[] {
  // 写模式返回读写白名单，只读模式返回只读白名单
  return mode === 'workspace-write' ? [...HEADLESS_WRITE_TOOLS] : [...HEADLESS_READ_ONLY_TOOLS]
}

/** 使用 CLI 选项与环境变量构造正式 Headless 运行时。 */
export function createHeadlessRuntime(options: HeadlessCliOptions, env: Record<string, string | undefined>): {
  runtime: HeadlessRuntimeLike
  modelId: string
} {
  // 解析模型配置
  const model = parseRealEvalModelConfigFromEnv(mapHeadlessEnv(env))
  // 规范化工作区（未指定 cwd 时默认当前目录）
  const workspaceRoot = resolveHeadlessWorkspace(options.cwd || process.cwd())
  // 允许的工具白名单
  const allowedTools = resolveHeadlessTools(options.permissionMode)
  // 内存数据库承载工作区审计
  const db = new DatabaseSync(':memory:')
  // 初始化 schema
  db.exec(SCHEMA_SQL)
  // 创建沙盒，所有文件路径仍限制在工作区内
  const sandbox = new WorkspaceSandbox({
    db,
    scope: { tenantId: 'headless', userId: 'headless', conversationId: options.sessionId ?? 'headless' },
    root: workspaceRoot
  })
  // 工具注册表
  const registry = new ToolRegistry()
  // 注册白名单内本地文件工具（阶段 19C：无人值守不创建后台命令工具）
  for (const tool of createLocalTools({ sandbox, enableBackgroundShell: false })) {
    // 命中白名单才注册
    if (allowedTools.includes(tool.name)) registry.register(tool)
  }
  // 注册白名单内文档解析工具
  for (const tool of createDocumentTools({ sandbox })) {
    // 命中白名单才注册
    if (allowedTools.includes(tool.name)) registry.register(tool)
  }
  // 无人值守权限门控：路径越界仍由沙盒拒绝
  const permissionGate = new DefaultPermissionGate({ sandbox, mode: 'allow_all', rules: [] })
  // 解析上下文窗口
  const contextWindow = resolveContextWindow(model.clientConfig.modelId, model.clientConfig.baseUrl, null)
  // 按模型窗口计算历史预算
  const contextTokenBudget = resolveMessageTokenBudget(contextWindow, null)
  // 创建正式执行器
  const runtime = new AiSdkRuntime(model.clientConfig, model.effort, {
    registry,
    permissionGate,
    maxSteps: options.maxSteps ?? AGENT_RUNTIME_LIMITS.maxSteps,
    modelIdleTimeoutMs: AGENT_RUNTIME_LIMITS.modelIdleTimeoutMs,
    contextTokenBudget,
    compressionMode: DEFAULT_CONTEXT_COMPRESSION_MODE,
    softTotalTimeoutMs: AGENT_RUNTIME_LIMITS.softTotalTimeoutMs,
    hardTotalTimeoutMs: AGENT_RUNTIME_LIMITS.hardTotalTimeoutMs,
    allowedTools,
    systemPrompt: HEADLESS_SYSTEM_PROMPT,
    workspaceRoot
  })
  // 返回运行时与模型 ID
  return { runtime, modelId: model.clientConfig.modelId }
}

/** Headless 无人值守系统提示词（不向用户发问，说明当前权限边界）。 */
export const HEADLESS_SYSTEM_PROMPT = [
  '你是云栖桌面 Agent 的 Headless 命令行入口，在无界面环境中执行用户任务。',
  '不要向用户提问或等待确认；信息不足时基于当前工作区内容做合理假设并在最终回答中说明。',
  '文件读写必须限制在当前工作区目录内；只使用已提供的工具，禁止访问工作区外路径或尝试绕过沙盒。',
  '最终回答使用简体中文，直接给出结果、产物路径与必要的限制说明。'
].join('\n')

/** 从事件流中提取最终结果对象，并按输出格式写出事件。 */
export async function runHeadlessEvents(
  options: HeadlessCliOptions,
  events: AsyncIterable<ChatAgentEvent>,
  io: HeadlessIo,
  meta: { modelId: string; sessionId: string; startedAt?: number }
): Promise<HeadlessRunOutcome> {
  // 开始时间
  const startedAt = meta.startedAt ?? Date.now()
  // 允许的工具清单
  const tools = resolveHeadlessTools(options.permissionMode)
  // 回合 ID 使用本次运行唯一标识
  const turnId = `turn-${randomUUID().slice(0, 8)}`
  // 事件映射器
  const mapper = new AgentEventItemMapper('main', turnId)
  // stream-json 首行 init 事件
  if (options.outputFormat === 'stream-json') {
    // 组装 init 事件
    const init: HeadlessInitEvent = {
      type: 'system',
      subtype: 'init',
      session_id: meta.sessionId,
      model: meta.modelId,
      tools,
      permission_mode: options.permissionMode,
      protocol_version: AGENT_PROTOCOL_VERSION
    }
    // 写出 JSON 行
    io.stdout(`${JSON.stringify(init)}\n`)
    // 写出 turn/started 与 userMessage
    for (const notification of mapper.start(options.prompt)) {
      io.stdout(`${JSON.stringify(toHeadlessStreamEvent(notification))}\n`)
    }
  }
  // 累积最终文本
  let finalText = ''
  // Token 用量
  let usage: HeadlessTokenUsage | null = null
  // 错误消息
  let errorMessage = ''
  // 是否取消
  let aborted = false
  // 是否收到 done
  let doneReceived = false
  // 消费事件流
  for await (const event of events) {
    // 文本增量累积，并在 text 模式下实时输出
    if (event.type === 'token') {
      // 累积
      finalText += event.text
      // text 模式直接流式打印
      if (options.outputFormat === 'text') io.stdout(event.text)
    } else if (event.type === 'done') {
      // 标记完成
      doneReceived = true
      // 记录取消状态
      aborted = event.aborted === true
      // 记录真实用量
      const rawUsage = (event as { usage?: HeadlessTokenUsage }).usage
      if (rawUsage) usage = rawUsage
    } else if (event.type === 'error') {
      // 记录错误消息
      errorMessage = event.message
    }
    // stream-json 模式下把每条事件映射为协议通知并写出
    if (options.outputFormat === 'stream-json') {
      for (const notification of mapper.push(event)) {
        io.stdout(`${JSON.stringify(toHeadlessStreamEvent(notification))}\n`)
      }
    }
  }
  // 计算最终子类型与是否错误
  const subtype: HeadlessResultObject['subtype'] = aborted
    ? 'interrupted'
    : errorMessage
      ? errorMessage.includes('MAX_STEPS') || errorMessage.includes('最大步数')
        ? 'error_max_turns'
        : 'error_during_execution'
      : 'success'
  // 是否错误结果
  const isError = subtype !== 'success'
  // 组装结果对象
  const result: HeadlessResultObject = {
    type: 'result',
    subtype,
    is_error: isError,
    result: finalText,
    session_id: meta.sessionId,
    duration_ms: Math.max(0, Date.now() - startedAt),
    usage,
    model: meta.modelId,
    permission_mode: options.permissionMode,
    tools,
    ...(errorMessage ? { error: errorMessage } : {})
  }
  // 按格式写出最终结果
  if (options.outputFormat === 'json') {
    // 单对象 JSON
    io.stdout(`${JSON.stringify(result)}\n`)
  } else if (options.outputFormat === 'stream-json') {
    // 末行 result 事件
    io.stdout(`${JSON.stringify(result)}\n`)
  } else {
    // text 模式补换行；错误写 stderr
    if (finalText && !finalText.endsWith('\n')) io.stdout('\n')
    if (errorMessage) io.stderr(`[调用失败] ${errorMessage}\n`)
    if (aborted) io.stderr('[已取消]\n')
  }
  // 未收到 done 且无错误时按异常处理，避免静默成功
  if (!doneReceived && !errorMessage && !aborted) {
    // 补充错误结果（仅影响退出码与 stderr）
    io.stderr('[调用失败] 事件流未返回终态\n')
    // 返回失败退出码
    return { exitCode: 1, result: { ...result, is_error: true, subtype: 'error_during_execution' } }
  }
  // 返回结果与退出码
  return { exitCode: isError ? 1 : 0, result }
}

/** Headless CLI 主入口：解析参数、构造运行时并执行一轮任务。 */
export async function runHeadlessCli(
  argv: string[],
  env: Record<string, string | undefined>,
  io: HeadlessIo
): Promise<number> {
  let options: HeadlessCliOptions
  try {
    // 解析参数
    options = parseHeadlessCliArgs(argv)
  } catch (error) {
    // 参数错误写 stderr 并给退出码 2
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
  // 显示帮助
  if (options.help) {
    // 写帮助文本
    io.stdout(`${getHeadlessHelpText()}\n`)
    return 0
  }
  // 缺少提示词
  if (!options.prompt) {
    // 提示用法并以参数错误退出
    io.stderr('缺少任务提示词。使用 --help 查看用法。\n')
    return 2
  }
  try {
    // 规范化工作区与创建运行时
    const { runtime, modelId } = createHeadlessRuntime(options, env)
    // 会话 ID
    const sessionId = options.sessionId ?? `headless-${randomUUID()}`
    // 运行并获取事件流
    const events = runtime.run({
      tenantId: 'headless',
      userId: 'headless',
      conversationId: sessionId,
      agentId: 'headless',
      messages: [{ role: 'user', content: options.prompt }],
      signal: io.signal
    })
    // 消费事件流并输出
    const outcome = await runHeadlessEvents(options, events, io, { modelId, sessionId })
    // 返回退出码
    return outcome.exitCode
  } catch (error) {
    // 初始化或运行异常写 stderr
    io.stderr(`[调用失败] ${error instanceof Error ? error.message : String(error)}\n`)
    // 返回失败退出码
    return 1
  }
}