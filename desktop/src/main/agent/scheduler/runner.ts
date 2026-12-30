/**
 * 定时 / 后台任务无界面执行器（阶段 8）：
 * - 复用与交互对话相同的工具、工作区沙盒、模式过滤、记忆、项目规则与权限门控；
 * - 没有渲染层可确认权限时，需要确认的工具调用一律按拒绝处理（allow_all 模式除外）；
 * - 每次运行创建一条普通或项目会话，保留完整消息与执行记录，方便用户回到聊天页查看。
 */
import { app } from 'electron'
import type { DatabaseSync } from 'node:sqlite'
import type { ChatAgentEvent, PermissionMode, ReasoningEffort } from '@shared/models'
// 阶段 21H：网关目录虚拟 ID 解析 + 统一运行时配置解析
import { parseGatewayProfileId } from '@shared/models'
import { getModelProfileSecret, resolveProfileSecret } from '../../models/store'
import { AiSdkRuntime } from '../ai-sdk-runtime'
import type { AgentMessage, TokenUsage } from '../runtime'
import { ToolRegistry } from '../tool-registry'
import type { ToolDefinition } from '../tool-registry'
import { DefaultPermissionGate } from '../permission-gate'
import type { PermissionResponse } from '../permission-gate'
import { loadMcpTools } from '../tools/mcp-tools'
import { createLocalTools } from '../tools/local-tools'
// 阶段 12：主流模型预设联网搜索内置工具
import { createWebSearchTools } from '../tools/web-search-tool'
import { ensureConversationWorkspace } from '../workspace/service'
import { WorkspaceSandbox } from '../workspace/sandbox'
import { buildSkillSummaries, createSkillTools } from '../tools/skill-tools'
// 阶段 21I：斜杠点名技能全文预注入
import { buildInvokedSkillsPrompt } from '../skills/invoke'
import { createTodoTools } from '../tools/todo-tools'
import { buildTodoPromptContext, hasUnfinishedTodos } from '../todo/service'
// 阶段 15C：集中维护的后台任务轮次与超时配置
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'
import { buildCurrentTimePrompt, buildSystemPrompt } from '../prompt-builder'
import { buildProjectRulesPrompt, loadProjectRules } from '../project-rules'
import { buildMemoriesPrompt, recallMemoriesForPrompt } from '../../local-db/repositories'
import { AGENT_MODE_GUIDES, createModeRegistry, normalizeAgentMode } from '../agent-mode'
// 阶段 21S：按模型能力档位构建默认提示词
import { buildDefaultAgentPrompt, PERMISSION_MODE_GUIDES } from '../default-prompt'
// 阶段 21S：解析模型提示词档位
import { resolvePromptModelTier } from '../prompt-registry'
// 阶段 21S：子 Agent 提示词统一从单一事实来源导入，删除定时任务里的重复副本
import { SUBAGENT_SYSTEM_PROMPT } from '../subagent-prompts'
import { createMemoryTools } from '../tools/memory-tools'
import { createSubagentTool } from '../tools/subagent-tool'
// 阶段 20G：定时任务全程 Trace 采集与 OTLP 导出（全链路可观测）
import { TraceRecorder } from '../tracing'
import { publishTraceToOtlpHttp } from '../otlp-exporter'
import { saveAgentTrace } from '../../local-db/repositories/traces'
// 阶段 16C：后台任务同样加载并执行生命周期 Hooks，与交互对话保持同一套策略
import { HookManager, runLifecycleHooksSafe } from '../hooks'
import { createLifecycleHookExecutor, loadLifecycleHookDefinitions } from '../hook-engine'
import { mcpManager } from '../../mcp/manager'
import {
  addMessage,
  addPermissionRule,
  addToolCall,
  addUsageLog,
  createConversation,
  listMcpConfigs,
  listPermissionRules,
  saveAgentRun,
  setScheduledTaskRunningConversation
} from '../../local-db/repositories'
import type { ScheduledTaskRecord } from '../../local-db/repositories'
import { CLOUD_BASE_URL, ensureValidSession } from '../../ipc/auth'

/** 后台任务补充提示词：避免模型创建计划后等待不存在的用户确认。 */
const BACKGROUND_TASK_GUIDE =
  '这是一次后台定时任务自动执行，没有用户在旁等待确认。不要创建 Todo/Plan 后等待确认，直接完成用户目标并给出简洁中文结果；遇到需要确认的权限调用会被自动拒绝，请如实说明失败原因。'

/** 单次后台任务执行结果。 */
export interface ScheduledTaskExecutionOutcome {
  // 是否成功
  ok: boolean
  // 创建的会话 ID
  conversationId: string
  // 助手最终回复
  result: string
  // 错误信息
  error: string
  // 耗时毫秒
  durationMs: number
}

/** 按字符粗估 token 数，上游未返回真实用量时兜底。 */
function estimateTokens(text: string): number {
  // 空文本记 0
  if (!text) return 0
  // 约 4 字符 1 token
  return Math.max(1, Math.ceil(text.length / 4))
}

/** 等待模型返回确认时默认拒绝：后台任务无人值守，不能阻塞等待。 */
function denyPermission(): Promise<PermissionResponse> {
  // 明确按拒绝返回
  return Promise.resolve('deny')
}

/** 在后台执行一次定时任务，返回执行结果并在本地库保留会话与执行链。 */
export async function executeScheduledTask(
  db: DatabaseSync,
  task: ScheduledTaskRecord
): Promise<ScheduledTaskExecutionOutcome> {
  // 开始时间
  const startedMs = Date.now()
  // 开始时间 ISO
  const startedIso = new Date(startedMs).toISOString()
  // 当前账号作用域
  const scope = { tenantId: task.tenantId, userId: task.userId }
  // 阶段 17B：后台任务长期记忆作用域，绑定任务所属项目（无项目则为账号级）
  const memoryScope = { ...scope, projectId: String(task.projectId ?? '').trim() }
  // 本轮是否创建了会话
  let conversationId = ''
  // 助手回复正文
  let assistantText = ''
  // 助手消息 ID
  let assistantMessageId = ''
  // 运行事件
  const runEvents: ChatAgentEvent[] = []
  // 是否已写终态记录
  let finalized = false
  // 阶段 20G：定时任务 Trace 采集器（会话创建后初始化，messageId 用稳定合成键）
  let traceRecorder: TraceRecorder | null = null
  // 阶段 20G：运行错误文本（finally 收尾 Trace 用，try 内同步写入）
  let runErrorText = ''
  // 取消控制器与超时定时器
  const controller = new AbortController()
  // 后台任务单次最长 5 分钟，避免卡死调度线程
  const timeout = setTimeout(() => controller.abort(), 5 * 60 * 1000)
  try {
    // 阶段 21H：先判断是否为网关目录虚拟 ID（不落本地盘）
    const isGatewayCatalog = Boolean(parseGatewayProfileId(task.profileId))
    // 目录模型需要先确保登录会话有效且属于任务所属账号
    let gatewaySession: Awaited<ReturnType<typeof ensureValidSession>> | null = null
    // 目录模型分支：任务运行时提前校验会话归属
    if (isGatewayCatalog) {
      // 确保登录会话有效
      gatewaySession = await ensureValidSession()
      // 没登录或账号不匹配时禁止借用令牌
      if (!gatewaySession || gatewaySession.tenantId !== task.tenantId || gatewaySession.userId !== task.userId) {
        throw new Error('后台任务使用云端网关模型需要对应账号处于登录状态')
      }
    }
    // 读取模型配置与密钥：目录模型用登录令牌构造内存配置，本地模型读自己的存储
    const secret = isGatewayCatalog
      ? resolveProfileSecret(scope, task.profileId, gatewaySession!.accessToken)
      : getModelProfileSecret(scope, task.profileId)
    // 配置不存在直接失败
    if (!secret) throw new Error('模型配置不存在或已删除，请重新选择模型')
    // 运行时模型协议、地址与密钥
    let runtimeProvider = secret.profile.provider
    // 默认模型地址
    let runtimeBaseUrl = secret.profile.baseUrl
    // 默认模型密钥
    let runtimeApiKey = secret.apiKey
    // 云端网关模型需要当前登录会话有效且属于任务所属账号
    if (secret.profile.provider === 'cloud-gateway') {
      // 本地手动配置的网关模型这里才重新取会话，目录模型复用上面的令牌
      if (!isGatewayCatalog) {
        // 确保登录会话有效
        gatewaySession = await ensureValidSession()
        // 没登录或账号不匹配时禁止借用令牌
        if (!gatewaySession || gatewaySession.tenantId !== task.tenantId || gatewaySession.userId !== task.userId) {
          throw new Error('后台任务使用云端网关模型需要对应账号处于登录状态')
        }
      }
      // 统一走云端网关协议
      runtimeProvider = 'cloud-gateway'
      // 使用云端网关地址
      runtimeBaseUrl = `${CLOUD_BASE_URL}/llm/v1`
      // 使用动态登录令牌（两个分支都会先校验非空）
      runtimeApiKey = gatewaySession!.accessToken
    }
    // 创建一条新会话，标题带「定时」前缀方便在侧栏识别
    const created = createConversation(db, {
      tenantId: task.tenantId,
      userId: task.userId,
      title: `定时·${task.name}`.slice(0, 60),
      model: secret.profile.modelId,
      profileId: secret.profile.id,
      projectId: task.projectId || undefined
    })
    // 记录会话 ID
    conversationId = created.id
    // 阶段 20G：会话创建后初始化 Trace 采集器（根 span 覆盖整个定时任务运行）
    traceRecorder = new TraceRecorder({
      tenantId: task.tenantId,
      userId: task.userId,
      conversationId,
      messageId: `scheduled-${task.id}`,
      agentId: 'scheduler',
      modelId: secret.profile.modelId,
      startedAt: startedMs
    })
    // 根属性补充定时任务标识
    traceRecorder.setRootAttributes({ scheduledTaskId: task.id, scheduledTaskName: task.name })
    // 立刻记下运行中会话与开始时间，进程被强杀后下次启动可定位孤儿会话并补中断说明
    setScheduledTaskRunningConversation(db, task, conversationId, startedIso)
    // 写入本轮用户提示词，保证会话完整可回放
    addMessage(db, {
      conversationId,
      tenantId: task.tenantId,
      userId: task.userId,
      role: 'user',
      content: task.prompt
    })
    // 会话工作区作用域
    const workspaceScope = { ...scope, conversationId }
    // 解析或创建会话工作区根目录
    const workspaceRoot = ensureConversationWorkspace(db, app.getPath('userData'), workspaceScope)
    // 创建沙盒
    const sandbox = new WorkspaceSandbox({ db, scope: workspaceScope, root: workspaceRoot })
    // 阶段 16C：后台任务共用账号级 Hook 配置，并记录 Hook 审计
    const hooks = new HookManager(
      createLifecycleHookExecutor({
        definitions: loadLifecycleHookDefinitions(db, scope),
        workspaceRoot,
        conversationId,
        signal: controller.signal,
        onAudit: (record) => {
          try {
            // 写入工作区审计表，决策类型为 hook_audit
            sandbox.recordAudit({
              callId: record.callId ?? `${record.hookId}:${Date.now()}`,
              toolName: record.toolName ?? record.hookName,
              decision: 'hook_audit',
              targetPath: `hook:${record.event}:${record.hookName}`,
              detail: JSON.stringify(record)
            })
          } catch {
            // 审计写入失败不影响后台任务执行
          }
        }
      })
    )
    // 本地文件与命令工具
    // 阶段 19C：定时任务不启用后台命令工具，避免无人值守任务遗留常驻进程
    const localTools = createLocalTools({ sandbox, enableBackgroundShell: false })
    // 阶段 11：联网搜索工具，等模型配置组装后填充
    let webSearchTools: ToolDefinition[] = []
    // Skill 工具集合（失败按空集合）
    let skillTools: ToolDefinition[] = []
    try {
      // 创建 Skill 工具
      skillTools = createSkillTools(db, scope)
    } catch {
      // Skill 注册失败不影响后台任务
    }
    // 长期记忆工具（阶段 17B 绑定项目作用域与后台任务会话来源）
    const memoryTools = createMemoryTools(db, memoryScope, { conversationId })
    // MCP 工具集合（失败按空集合）
    let mcpTools: ToolDefinition[] = []
    try {
      // 读取当前账号所有 MCP 配置
      const configs = listMcpConfigs(db, scope)
      // 加载已启用 MCP 的工具，并传入当前任务工作区根目录以支持 MCP 图片落盘登记产物
      mcpTools = await loadMcpTools(mcpManager, configs, { workspaceRoot: sandbox.root })
    } catch {
      // MCP 加载失败不影响后台任务
    }
    // 会话级 Todo 作用域
    const todoScope = { ...scope, conversationId }
    // 主工具注册表
    const registry = new ToolRegistry()
    // 注册本地工具
    for (const tool of localTools) registry.register(tool)
    // 注册 Todo/Plan 工具
    for (const tool of createTodoTools(db, todoScope)) registry.register(tool)
    // 注册 Skill 工具
    for (const tool of skillTools) registry.register(tool)
    // 注册记忆工具
    for (const tool of memoryTools) registry.register(tool)
    // 注册 MCP 工具
    for (const tool of mcpTools) registry.register(tool)
    // 读取当前账号权限规则
    let ruleRows: ReturnType<typeof listPermissionRules> = []
    try {
      // 按账号读取规则
      ruleRows = listPermissionRules(db, scope)
    } catch {
      // 规则读取失败按空规则
    }
    // 精简规则供门控使用
    const gateRules = ruleRows.map((rule) => ({
      toolName: rule.toolName,
      pattern: rule.pattern,
      decision: rule.decision
    }))
    // 后台只读子 Agent 注册表：只读文件、加载 Skill、搜索记忆与只读 MCP
    const createSubagentRegistry = (): ToolRegistry => {
      // 创建独立注册表
      const subRegistry = new ToolRegistry()
      // 阶段 19A：只放行只读文件与工作区检索工具（web_fetch 需交互确认，不下放后台子 Agent）
      for (const tool of localTools) {
        // 只读读取、glob 与 grep 放行
        // 阶段 19C：后台只读子 Agent 同步放行只读图片查看
        if (tool.name === 'file_read' || tool.name === 'file_glob' || tool.name === 'file_grep' || tool.name === 'image_view') subRegistry.register(tool)
      }
      // 阶段 11：只读子 Agent 允许联网搜索
      for (const tool of webSearchTools) if (tool.name === 'web_search') subRegistry.register(tool)
      // 只放行 load_skill
      for (const tool of skillTools) if (tool.name === 'load_skill') subRegistry.register(tool)
      // 只放行 memory_search
      for (const tool of memoryTools) if (tool.name === 'memory_search') subRegistry.register(tool)
      // 只放行只读 MCP
      for (const tool of mcpTools) {
        // 只读且非破坏性才放行
        if (tool.source === 'mcp' && tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true) {
          subRegistry.register(tool)
        }
      }
      // 返回只读注册表
      return subRegistry
    }
    // 模型配置（主 Agent 与子 Agent 共用）
    const modelConfig = {
      id: secret.profile.id,
      provider: runtimeProvider,
      baseUrl: runtimeBaseUrl,
      apiKey: runtimeApiKey,
      modelId: secret.profile.modelId,
      reasoningLevels: secret.profile.reasoningLevels
    }
    // 阶段 11：按模型能力创建联网搜索工具并注册进主注册表
    webSearchTools = createWebSearchTools({ modelConfig })
    // 逐个注册联网搜索工具
    for (const tool of webSearchTools) registry.register(tool)
    // 推理强度：仅支持推理的模型才传
    const effort: ReasoningEffort | null = secret.profile.supportsReasoning
      ? secret.profile.defaultReasoningEffort
      : null
    // 子 Agent 执行器
    const runSubagent = async (input: { task: string; context?: string }): Promise<{ ok: boolean; result?: string; error?: string }> => {
      // 阶段 16C：子 Agent 启动前派发 SubagentStart Hook，支持策略阻断与上下文注入
      const subagentStartedAt = Date.now()
      const subagentStartOutcome = await runLifecycleHooksSafe(hooks, 'SubagentStart', {
        conversationId,
        workspaceRoot,
        subagentType: 'readonly-researcher',
        task: input.task.slice(0, 1000),
        step: 0
      })
      // Hook 阻断时拒绝启动
      if (subagentStartOutcome.blocked) {
        return { ok: false, error: `SubagentStart Hook 拦截：${subagentStartOutcome.reason || '策略禁止启动子 Agent'}` }
      }
      // 创建只读运行时
      const subRuntime = new AiSdkRuntime(modelConfig, effort, {
        registry: createSubagentRegistry(),
        permissionGate: new DefaultPermissionGate({ sandbox, mode: 'on_demand', rules: gateRules }),
        // 子 Agent 内工具调用同样受生命周期 Hook 约束
        hooks,
        workspaceRoot,
        // 子 Agent 不触发主 Stop Hook，改由 SubagentStop 负责
        disableStopHook: true,
        // 阶段 15C：后台任务轮次与模型空闲超时统一取集中配置
        maxSteps: AGENT_RUNTIME_LIMITS.backgroundTaskMaxSteps,
        modelIdleTimeoutMs: AGENT_RUNTIME_LIMITS.modelIdleTimeoutMs,
        // 阶段 15C：有未完成待办时不允许直接收尾成功
        hasUnfinishedTodos: () => hasUnfinishedTodos(db, todoScope),
        systemPrompt: SUBAGENT_SYSTEM_PROMPT
      })
      // 拼接子任务、背景与 SubagentStart Hook 注入的上下文
      const prompt = [
        input.task,
        input.context ? `补充背景：\n${input.context}` : '',
        ...subagentStartOutcome.contextNotes
      ]
        .filter(Boolean)
        .join('\n\n')
      // 子 Agent 文本
      let text = ''
      // 子 Agent 错误
      let error = ''
      try {
        // 迭代子 Agent 事件流
        for await (const event of subRuntime.run({
          tenantId: task.tenantId,
          userId: task.userId,
          conversationId: `${conversationId}:subagent`,
          agentId: 'subagent',
          messages: [{ role: 'user', content: prompt }],
          signal: controller.signal
        })) {
          // 累积文本
          if (event.type === 'token') text += event.text
          // 记录错误
          else if (event.type === 'error') error = event.message
        }
      } catch (err) {
        // 转错误信息
        error = err instanceof Error ? err.message : '子 Agent 执行异常'
      }
      // 去空白
      const trimmed = text.trim()
      // 阶段 16C：派发 SubagentStop Hook 观察结果并注入反馈
      const subagentStopOutcome = await runLifecycleHooksSafe(hooks, 'SubagentStop', {
        conversationId,
        workspaceRoot,
        subagentType: 'readonly-researcher',
        task: input.task.slice(0, 1000),
        resultPreview: (error || trimmed).slice(0, 1000),
        durationMs: Date.now() - subagentStartedAt,
        status: error || !trimmed ? 'error' : 'completed'
      })
      // 汇总反馈说明
      const subagentStopNote = [
        ...(subagentStopOutcome.blocked
          ? [`【SubagentStop Hook 反馈】${subagentStopOutcome.reason || 'Hook 对子 Agent 结果提出异议'}`]
          : []),
        ...subagentStopOutcome.contextNotes
      ].join('\n')
      // 失败返回
      if (error || !trimmed) {
        return { ok: false, error: [error || '子 Agent 没有返回有效结论', subagentStopNote].filter(Boolean).join('\n') }
      }
      // 成功返回（附 SubagentStop Hook 反馈）
      return { ok: true, result: subagentStopNote ? `${trimmed}\n\n${subagentStopNote}` : trimmed }
    }
    // 注册子 Agent 工具
    registry.register(createSubagentTool(runSubagent))
    // 归一化工作模式并按模式过滤工具
    const agentMode = normalizeAgentMode(task.mode)
    // 模式过滤后的注册表
    const modeRegistry = createModeRegistry(registry, agentMode)
    // 归一化权限模式
    const permissionMode: PermissionMode = task.permissionMode
    // 权限门控：普通工具始终允许时也持久化规则，后台无人确认时默认拒绝
    const permissionGate = new DefaultPermissionGate({
      sandbox,
      mode: permissionMode,
      rules: gateRules,
      onRuleSave: (rule) => {
        try {
          // 写入规则
          addPermissionRule(db, scope, rule)
        } catch {
          // 规则落盘失败不影响本次执行
        }
      }
    })
    // 项目规则
    const projectRulesPrompt = buildProjectRulesPrompt(loadProjectRules(workspaceRoot))
    // 长期记忆提示词（阶段 17B：按任务提示词语义召回 + 预算裁剪）
    let memoryPrompt = ''
    try {
      // 按账号 + 任务所属项目召回记忆
      const memoryItems = await recallMemoriesForPrompt(db, memoryScope, task.prompt, {
        limit: AGENT_RUNTIME_LIMITS.memoryPromptMaxItems,
        maxChars: AGENT_RUNTIME_LIMITS.memoryPromptMaxChars
      })
      // 拼成提示词段落
      memoryPrompt = buildMemoriesPrompt(memoryItems, AGENT_RUNTIME_LIMITS.memoryPromptMaxChars)
    } catch {
      // 记忆读取失败按空
      memoryPrompt = ''
    }
    // Skill 摘要
    let skillSummaries: string[] = []
    try {
      // 汇总已启用 Skill
      skillSummaries = buildSkillSummaries(db, scope)
    } catch {
      // 失败按空列表
      skillSummaries = []
    }
    // 阶段 21I：定时任务提示词里斜杠点名的技能同样预注入全文
    let invokedSkillBlocks: string[] = []
    try {
      // 提取 /技能名 并加载命中技能正文
      invokedSkillBlocks = await buildInvokedSkillsPrompt(db, scope, task.prompt)
    } catch {
      // 预注入失败不阻塞任务
      invokedSkillBlocks = []
    }
    // 阶段 21S：按定时任务所选模型能力选择提示词档位
    const promptTier = resolvePromptModelTier({
      provider: runtimeProvider,
      modelId: secret.profile.modelId,
      baseUrl: runtimeBaseUrl
    })
    // 构造系统提示词：稳定前缀 + 动态记忆分层
    const systemPrompt = buildSystemPrompt({
      agentSystemPrompt: [
        // 按模型档位构建默认提示词
        buildDefaultAgentPrompt(promptTier),
        BACKGROUND_TASK_GUIDE,
        `当前会话工作区根目录：${workspaceRoot}\n本地文件与命令工具默认在该目录内执行；当前权限模式：${PERMISSION_MODE_GUIDES[permissionMode]}。`,
        AGENT_MODE_GUIDES[agentMode],
        projectRulesPrompt
      ]
        .filter(Boolean)
        .join('\n\n'),
      skillSummaries,
      // 阶段 21I：斜杠点名技能的全文注入块
      invokedSkillBlocks,
      // 阶段 21S：长期记忆作为动态上下文追加在稳定前缀之后
      memoryContext: memoryPrompt,
      messages: [],
      todoContext: ''
    })
    // 构造运行时消息
    const messages: AgentMessage[] = [{ role: 'user', content: task.prompt }]
    // 创建执行器
    const runtime = new AiSdkRuntime(modelConfig, effort, {
      registry: modeRegistry,
      permissionGate,
      // 阶段 16C：后台任务使用与交互对话相同的生命周期 Hook 策略
      hooks,
      workspaceRoot,
      systemPrompt,
      // 阶段 20G：透传 Trace 上下文，模型请求带 traceparent 头（W3C 传播）
      traceContext: traceRecorder ? { traceId: traceRecorder.traceId, spanId: traceRecorder.rootSpanId } : undefined,
      // 阶段 20G：单次模型尝试回调 → 记录 model.generate span（真实起止与耗时）
      onModelAttempt: (record) => {
        // 采集器未初始化时跳过
        if (!traceRecorder) return
        // 记录开始与结束（结束时间由开始时间加耗时推算）
        const spanId = traceRecorder.startSpan({
          name: 'model.generate',
          kind: 'model',
          startedAt: record.startedAt,
          attributes: { step: record.step, attempt: record.attempt, modelId: record.modelId, candidateIndex: record.candidateIndex }
        })
        traceRecorder.endSpan(spanId, {
          status: record.ok ? 'ok' : 'error',
          endedAt: record.startedAt + record.durationMs,
          error: record.error
        })
      },
      // 每步注入北京时间与当前会话待办上下文，定时任务跨零点执行也能拿到最新日期
      beforeStepContext: () =>
        buildSystemPrompt({
          agentSystemPrompt: '',
          skillSummaries: [],
          messages: [],
          timeContext: buildCurrentTimePrompt(),
          todoContext: buildTodoPromptContext(db, todoScope)
        }),
      // 后台无人值守，确认请求一律拒绝
      confirmPermission: denyPermission,
      onToolCall: (record) => {
        // 阶段 20G：工具调用完成 → 记录 tool span（真实耗时与结果状态）
        if (traceRecorder) {
          const spanId = traceRecorder.startSpan({
            name: `tool.${record.toolName}`,
            kind: 'tool',
            startedAt: Date.now() - Math.max(0, record.durationMs),
            attributes: { callId: record.callId, toolName: record.toolName, serverId: record.serverId }
          })
          traceRecorder.endSpan(spanId, {
            status: record.ok ? 'ok' : 'error',
            endedAt: Date.now(),
            error: record.ok ? undefined : String(record.result ?? '工具调用失败')
          })
        }
        // 写工具调用审计
        try {
          addToolCall(db, scope, {
            conversationId,
            messageId: assistantMessageId,
            callId: record.callId,
            toolName: record.toolName,
            serverId: record.serverId,
            args: record.args,
            result: record.result,
            ok: record.ok,
            durationMs: record.durationMs
          })
        } catch {
          // 审计失败不影响执行
        }
      }
    })
    // 记录真实 token 用量
    let finalUsage: TokenUsage | undefined
    // 是否收到错误事件
    let runtimeError = ''
    // 逐事件迭代执行
    for await (const event of runtime.run({
      tenantId: task.tenantId,
      userId: task.userId,
      conversationId,
      agentId: 'scheduler',
      messages,
      signal: controller.signal
    })) {
      // 记录助手消息 ID
      if (event.type === 'start') {
        assistantMessageId = event.messageId
        runEvents.push(event)
        try {
          // 写入运行中记录
          saveAgentRun(db, scope, {
            messageId: assistantMessageId,
            conversationId,
            status: 'running',
            startedAt: event.startedAt ?? startedIso,
            durationMs: 0,
            events: runEvents
          })
        } catch {
          // 运行记录失败不影响执行
        }
      } else if (event.type === 'token') {
        // 累积正文
        assistantText += event.text
      } else {
        // 结构化事件进入执行链
        runEvents.push(event)
        // 结束事件取用量
        if (event.type === 'done') finalUsage = event.usage
        // 错误事件记录消息（同步到外层供 Trace 收尾）
        else if (event.type === 'error') {
          runtimeError = event.message
          runErrorText = event.message
        }
        // 有助手消息时刷新运行记录
        if (assistantMessageId && event.type !== 'done' && event.type !== 'error') {
          try {
            // 增量保存当前事件
            saveAgentRun(db, scope, {
              messageId: assistantMessageId,
              conversationId,
              status: 'running',
              startedAt: startedIso,
              durationMs: Date.now() - startedMs,
              events: runEvents
            })
          } catch {
            // 保存失败不影响执行
          }
        }
      }
    }
    // 结束时间
    const finishedMs = Date.now()
    // 耗时
    const durationMs = finishedMs - startedMs
    // 错误时把错误附到正文末尾，和交互对话保持一致
    if (runtimeError) {
      assistantText += assistantText ? `\n\n[调用失败] ${runtimeError}` : `[调用失败] ${runtimeError}`
    }
    // 有内容或已有消息 ID 时写入助手消息，避免刷新后看不到结果
    if (assistantText || assistantMessageId) {
      try {
        addMessage(db, {
          id: assistantMessageId || undefined,
          conversationId,
          tenantId: task.tenantId,
          userId: task.userId,
          role: 'assistant',
          content: assistantText || '[后台任务未返回内容]'
        })
      } catch {
        // 消息落库失败不影响返回结果
      }
    }
    // 写最终运行记录
    if (assistantMessageId) {
      try {
        saveAgentRun(db, scope, {
          messageId: assistantMessageId,
          conversationId,
          status: runtimeError ? 'error' : 'completed',
          startedAt: startedIso,
          durationMs,
          events: runEvents
        })
        finalized = true
      } catch {
        // 运行记录失败不影响结果
      }
    }
    // 记录 token 用量（成功或部分成功都记账，云端网关由云端计量）
    if (!runtimeError) {
      try {
        const promptTokens = finalUsage?.promptTokens ?? estimateTokens(task.prompt)
        const completionTokens = finalUsage?.completionTokens ?? estimateTokens(assistantText)
        addUsageLog(db, {
          tenantId: task.tenantId,
          userId: task.userId,
          conversationId,
          model: secret.profile.modelId,
          promptTokens,
          completionTokens,
          latencyMs: durationMs,
          meta: {
            profileId: secret.profile.id,
            scheduledTaskId: task.id,
            // 计费来源：云端网关走平台试用 Token 账本，BYOK 自有 Key 仅本地统计，不补报云端
            billing: secret.profile.provider === 'cloud-gateway' ? 'cloud-gateway' : 'byok'
          },
          // 云端网关已由云端计量，BYOK 不上报云端，全部标记已归档避免遗留 pending 误扣平台额度
          reported: true
        })
      } catch {
        // 用量记账失败不影响任务结果
      }
    }
    // 有错误按失败返回
    if (runtimeError) {
      return { ok: false, conversationId, result: assistantText, error: runtimeError, durationMs }
    }
    // 成功返回最终文本
    return { ok: true, conversationId, result: assistantText.trim(), error: '', durationMs }
  } catch (err) {
    // 捕获异常并尽量写入运行终态
    const finishedIso = new Date().toISOString()
    const durationMs = Date.now() - startedMs
    const message = err instanceof Error ? err.message : '后台任务执行失败'
    // 已创建会话且有助手内容时补写消息，避免会话空悬
    if (conversationId && !assistantText && !finalized) {
      try {
        // 写入失败说明作为助手消息
        addMessage(db, {
          conversationId,
          tenantId: task.tenantId,
          userId: task.userId,
          role: 'assistant',
          content: `[调用失败] ${message}`
        })
      } catch {
        // 忽略补写失败
      }
    }
    // 有助手消息时写终态运行记录
    if (assistantMessageId && !finalized) {
      try {
        saveAgentRun(db, scope, {
          messageId: assistantMessageId,
          conversationId,
          status: controller.signal.aborted ? 'aborted' : 'error',
          startedAt: startedIso,
          durationMs,
          events: runEvents
        })
      } catch {
        // 忽略运行记录写入失败
      }
    }
    // 返回可读失败结果
    return { ok: false, conversationId, result: assistantText, error: message, durationMs }
  } finally {
    // 阶段 20G：定时任务 Trace 收尾落库 + 推送 OTLP（异常不影响任务结果）
    try {
      if (traceRecorder) {
        // 终态：错误/中止按 error，正常完成按 completed
        const traceStatus = runErrorText || controller.signal.aborted ? 'error' : 'completed'
        traceRecorder.finish(traceStatus, {
          endedAt: Date.now(),
          error: runErrorText || (controller.signal.aborted ? '后台任务已中止' : undefined)
        })
        const snapshot = traceRecorder.snapshot()
        // 落库（合成 messageId 键，重复执行替换旧记录）
        saveAgentTrace(db, scope, snapshot)
        // 不 await，避免拖慢调度收尾
        void publishTraceToOtlpHttp(snapshot)
      }
    } catch {
      // Trace 失败不影响任务终态
    }
    // 清理超时定时器
    clearTimeout(timeout)
  }
}