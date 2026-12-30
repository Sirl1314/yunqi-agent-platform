import { app, ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'
// 阶段 22：运行中用户引导（排队、校验、拒绝文案）纯逻辑与共享类型
import { SteeringQueue, describeSteeringReject } from '../agent/steering'
import type { ChatSteerPayload } from '@shared/models'
import type { AgentMode, AgentRunStatusKind, ChatAgentEvent, ChatAttachmentView, ChatStreamPayload, PermissionMode } from '@shared/models'
import { estimateTokenCost, parseGatewayProfileId, resolveModelTokenPricing } from '@shared/models'
// 会话标题长度统一约定：新建会话截取上限与顶栏展示共用同一份常量
import { CONVERSATION_TITLE_MAX_CHARS } from '@shared/conversation-title'
import { readSession } from '../auth/session-store'
import type { Session } from '../auth/session-store'
// 阶段 21H：resolveProfileSecret 支持网关目录虚拟 ID
import { getModelProfileSecret, listModelProfiles, resolveProfileSecret, setDefaultModel } from '../models/store'
// 阶段 21H：云端网关模型目录合并列表（Agent 系统工具的模型清单与输入区选择器同源）
import { listMergedProfilesFresh } from '../models/gateway-catalog'
// 模型连接配置类型：用于构建主模型与备用模型列表
import type { ModelClientConfig } from '../models/factory'
import { AiSdkRuntime } from '../agent/ai-sdk-runtime'
import type { AgentMessage, TokenUsage } from '../agent/runtime'
import { ToolRegistry } from '../agent/tool-registry'
import type { ToolDefinition } from '../agent/tool-registry'
import { DefaultPermissionGate } from '../agent/permission-gate'
import type { PermissionResponse } from '../agent/permission-gate'
// 附件落盘与模型上下文说明（阶段 5F 修订：发送前复制到当前会话工作区 uploads，并把图片读成视觉输入）
import {
  buildAttachmentContext,
  extractAttachmentDocuments,
  loadImageAttachments,
  materializeAttachments
} from '../agent/attachments'
import { loadMcpTools } from '../agent/tools/mcp-tools'
import { createLocalTools } from '../agent/tools/local-tools'
// 阶段 14B：会话级文件修改历史，用于 diff 审查与一键回滚
import { FileHistoryStore } from '../agent/file-history'
// Node 路径拼接：按租户/用户/会话目录存放文件历史
import { join } from 'node:path'
// 阶段 14A：内置文档解析工具（PDF/Office/纯文本）
import { createDocumentTools } from '../agent/tools/document-tools'
// 阶段 12：主流模型预设联网搜索内置工具
import { createWebSearchTools } from '../agent/tools/web-search-tool'
// 阶段 14C：内置无头浏览器工具（打开网页、点击、输入、读取页面）
import { createBrowserTools } from '../agent/tools/browser-tools'
// 阶段 23：浏览器驱动改为按会话共享，Agent 工具与右侧浏览器面板操作同一组标签页
import { browserWorkspaceManager } from '../agent/browser/browser-workspace'
// 工作区服务与沙盒（阶段 5F）：会话绑定工作区、本地文件/命令工具越界授权
import { ensureConversationWorkspace } from '../agent/workspace/service'
import { WorkspaceSandbox } from '../agent/workspace/sandbox'
import { buildSkillSummaries, createSkillTools } from '../agent/tools/skill-tools'
import { buildInvokedSkillsPrompt } from '../agent/skills/invoke'
// 内置 Todo/Plan 工具（会话级持久化待办，仅复杂任务按需创建）
import { createTodoTools } from '../agent/tools/todo-tools'
// 每步模型调用前组装当前会话未完成待办上下文，并提供语义收敛检查
import { buildTodoPromptContext, createTodoService, hasUnfinishedTodos } from '../agent/todo/service'
// 阶段 15C：集中维护的子 Agent 轮次与权限等待超时
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
// 每步模型调用前组装北京时间与当前会话未完成待办上下文
import { buildCurrentTimePrompt, buildSystemPrompt } from '../agent/prompt-builder'
// 模型上下文窗口自动识别、历史预算与压缩策略（阶段 13 补强八：用户可设置预算与压缩方式）
import {
  CONTEXT_COMPACTION_TRIGGER_RATIO,
  formatMessageTokenBudget,
  normalizeContextCompressionMode,
  resolveContextWindow,
  resolveMessageTokenBudget
} from '../../shared/model-context'
// 阶段 7/13：上下文预算压缩、项目规则与长期记忆
import {
  buildCompactionPrompt,
  compactMessages,
  estimateTextTokens
} from '../agent/context-budget'
// 阶段 13 补强八：智能摘要调用当前模型压缩早期对话，失败回退本地摘要
import { generateConversationSummary } from '../agent/context-summary'
import { buildProjectRulesPrompt, loadProjectRules } from '../agent/project-rules'
import { buildMemoriesPrompt, recallMemoriesForPrompt, recordConversationMemoryRefs } from '../local-db/repositories'
// 阶段 14C：长期记忆自动维护（会话结束后提炼稳定偏好并按需更新）
import {
  generateMemoryMaintenance,
  maintainMemories,
  shouldTriggerMemoryMaintenance
} from '../agent/memory-maintenance'
// 阶段 7：工作模式过滤、长期记忆工具、只读子 Agent 与生命周期钩子
import { AGENT_MODE_GUIDES, createModeRegistry, normalizeAgentMode } from '../agent/agent-mode'
// 阶段 29：用户输入策略防火墙（解析禁令、模式降级、注册表过滤）
import { effectiveModeForPolicy, parseInputPolicy, policyViolation } from '../agent/input-policy'
import { createMemoryTools } from '../agent/tools/memory-tools'
import { createSubagentTool, createSubagentParallelTool } from '../agent/tools/subagent-tool'
// 阶段 20B：后台子 Agent 派发/状态工具与后台任务管理器（对齐 Claude Code background subagents）
import {
  createSubagentBackgroundStatusTool,
  createSubagentBackgroundTool
} from '../agent/tools/subagent-tool'
import { dispatchBackgroundSubagent } from '../agent/subagent-background'
// 阶段 20B：子 Agent 会话运行记录仓储（历史继续与后台任务状态）
import {
  consumeBackgroundResults,
  createSubagentRun,
  getSubagentRun,
  listSubagentRuns,
  updateSubagentRun
} from '../local-db/repositories/subagent-runs'
// 平台自管理内置工具：主对话直接管理定时任务、智能体、权限规则、Skill、MCP、项目与默认模型
import { createSystemTools } from '../agent/tools/system-tools'
// 定时任务调度服务：主对话创建/修改任务后唤醒调度器，并支持立即运行
import { startScheduledTaskNow, wakeScheduler } from '../agent/scheduler/service'
// 阶段 16C：生命周期 Hooks 加载、执行与安全派发
import { HookManager, runLifecycleHooksSafe } from '../agent/hooks'
import { createLifecycleHookExecutor, loadLifecycleHookDefinitions } from '../agent/hook-engine'
// 默认智能体系统提示词（阶段 8 抽成共享常量，后台定时任务与交互对话共用）
// 阶段 21S：按模型能力档位构建默认提示词，云端完整版 / 本地小模型精简版
import { buildDefaultAgentPromptForTools, PERMISSION_MODE_GUIDES } from '../agent/default-prompt'
// 阶段 63：通用智能体配置、三档工具权限过滤与风险徽标
import {
  ADMIN_TOOL_NAMES,
  filterMcpToolsByAccess,
  hasTenantAdminAccess,
  isBuiltinToolEnabled,
  withToolAccessBadge,
  type GeneralAgentConfig
} from '../../shared/general-agent-config'
// 阶段 21S：解析当前模型的提示词档位
import { resolvePromptModelTier } from '../agent/prompt-registry'
// 阶段 21S：子 Agent 提示词改为单一事实来源，交互对话与定时任务共用
import { SUBAGENT_SYSTEM_PROMPT, SUBAGENT_WRITE_NOTICE } from '../agent/subagent-prompts'
// 阶段 16D：写子 Agent 隔离目录、diff 计算与合并审批
import {
  cleanupSubagentWorktree,
  computeSubagentWorkspaceDiff,
  createSubagentIsolatedWorkspace,
  hasSubagentWorkspaceChanges,
  mergeSubagentWorkspace
} from '../agent/subagent-workspace'
// 阶段 16D：子 Agent 权限继承与工具白名单/提示词共享逻辑
import {
  buildSubagentDefinitionsPrompt,
  isSubagentMcpToolKey,
  resolveEffectiveSubagentPermissionMode
} from '../../shared/subagent-config'
import { mcpManager } from '../mcp/manager'
// 阶段 25：官方市场订阅按任务完成计次（任务上下文、预占与收尾结算）
import {
  createTaskUsageSession,
  runWithTaskUsageSession,
  settleTaskUsageSession
} from '../market/subscription-usage'
import { openDatabase } from '../local-db/client'
import {
  addMessage,
  addPermissionRule,
  addToolCall,
  addUsageLog,
  createConversation,
  deleteConversation,
  getConversation,
  // 会话历史压缩摘要缓存（阶段 13 补强八）
  getConversationSummary,
  saveConversationSummary,
  // 自定义智能体配置按账号读取与绑定
  getAgentConfig,
  // 阶段 16D：自定义子 Agent 定义按账号隔离读取
  findSubagentConfig,
  listSubagentConfigs,
  listMcpConfigs,
  listMemories,
  listPermissionRules,
  saveAgentRun,
  // 阶段 38：重新生成回答时校验并清理被替换的旧助手消息
  getMessage,
  deleteMessage,
  listMessages,
  // 阶段 14C：检查点续跑相关读写
  clearAgentCheckpoint,
  // 会话首次绑定自定义智能体
  setConversationAgent,
  // 阶段 33：退出自动匹配专家 / 写路由与纠错审计 / 读取路由设置 / 清理残留委派
  clearConversationAgent,
  insertRouteDecision,
  getGeneralAgentConfig,
  getMultiAgentSettings,
  markInterruptedDelegations,
  getAgentCheckpoint,
  listAgentCheckpoints,
  saveAgentCheckpoint,
  // 阶段 21K：检查点历史版本读取（恢复点选择 + 指定版本续跑）
  getAgentCheckpointVersion,
  listAgentCheckpointVersions,
  touchConversationModel,
  // 阶段 18B：Trace / Span 本地持久化
  saveAgentTrace
} from '../local-db/repositories'
// 阶段 18B：本地 Trace 采集器（OpenTelemetry 语义）
import { TraceRecorder } from '../agent/tracing'
// 阶段 20G：OTLP HTTP 导出（端点未配置时 no-op，失败不影响对话）
import { publishTraceToOtlpHttp } from '../agent/otlp-exporter'
// 阶段 40：线上质量评估纯函数与本地仓储（确定性规则，不调用模型）
import { evaluateAgentRunQuality } from '../../shared/agent-quality'
import { saveAgentQualityEvaluation } from '../local-db/repositories/agent-quality'
// 云端网关模型使用当前登录账号的动态 access token，避免把会过期的令牌写进本地配置
import { CLOUD_BASE_URL, ensureValidSession } from './auth'
// 阶段 62：知识库内置工具复用当前登录会话客户端调用云端知识检索 API
import { createSessionCloudClient } from '../cloud-client/session-client'
import { createKnowledgeTools } from '../agent/tools/knowledge-tools'
// 阶段 27 修复：官方智能体对话前同步云端最新运行配置；阶段 64 增加批量同步官方副本（含缺失新增）
import { syncAllOfficialAgentCopies, syncOfficialAgentRuntime } from '../official-agents/sync'
// 阶段 64：官方智能体副本批量同步节流（同一账号 5 分钟内只同步一次，避免每轮对话都打云端）
const OFFICIAL_COPIES_SYNC_TTL_MS = 5 * 60_000
// 按 tenantId:userId 记录上次批量同步成功时间戳
const officialCopiesSyncState = new Map<string, number>()
// 阶段 33：主对话多智能体路由与专家协作编排
import { preflightTurn, buildLeadSpecialistPrompt, buildExpertSystemPrompt } from '../agent/orchestration/orchestrator'
import { listSpecialistEntries, listRoutableCards } from '../agent/orchestration/specialist-registry'
import type { RouteDecision, SpecialistEntry, SpecialistCard } from '../agent/orchestration/types'
import { DelegationRuntime } from '../agent/orchestration/delegation-runtime'
import { createSpecialistTools } from '../agent/tools/specialist-tools'
// 阶段 33：本地语义 embedding（可为空降级为词法召回）
import { MemoryEmbeddingService } from '../local-db/memory-embedding'
// 阶段 33：路由设置阈值类型
import type { MultiAgentSettings } from '../../shared/multi-agent-config'

/**
 * 阶段 20B：子 Agent 运行记录持久化辅助函数：
 * - 指定 runId 且记录存在时更新（resume 与后台任务首跑都走这里，保留原 run_mode）；
 * - 否则新建记录（前台首次运行），并返回记录 ID 作为子 Agent 会话 ID。
 */
function persistSubagentRun(input: {
  // 本地库连接
  db: import('node:sqlite').DatabaseSync
  // 租户 + 用户 + 会话作用域
  scope: { tenantId: string; userId: string; conversationId: string }
  // 既有记录 ID（可为空）
  runId: string
  // 子 Agent 定义名
  agent: string
  // 运行模式（首次新建时使用）
  runMode: 'foreground' | 'background'
  // 任务摘要
  task: string
  // 终态
  status: 'completed' | 'failed'
  // 结论或错误
  result: string
  // 完整消息历史（含本轮，仓储内会做有界裁剪）
  messages: unknown[]
  // 工具调用次数
  toolCount: number
}): string {
  // 有既有记录则更新
  if (input.runId && getSubagentRun(input.db, input.scope, input.runId)) {
    updateSubagentRun(input.db, input.scope, input.runId, {
      status: input.status,
      result: input.result,
      messages: input.messages,
      toolCount: input.toolCount,
      taskSummary: input.task
    })
    return input.runId
  }
  // 新建记录
  const record = createSubagentRun(input.db, input.scope, {
    agent: input.agent,
    runMode: input.runMode,
    taskSummary: input.task
  })
  // 写入终态
  updateSubagentRun(input.db, input.scope, record.id, {
    status: input.status,
    result: input.result,
    messages: input.messages,
    toolCount: input.toolCount
  })
  return record.id
}

/** 按字符数粗估 token 数（约 4 字符 1 token），上游没返回真实用量时兜底。 */
function estimateTokens(text: string): number {
  // 空文本记 0
  if (!text) return 0
  // 向上取整，至少 1
  return Math.max(1, Math.ceil(text.length / 4))
}

/** 估算渲染层提交的历史消息 token：正文按共享估算器，图片附件按每张 1200 token 计算。 */
function estimatePayloadHistoryTokens(
  turns: Array<{ content: string; attachments?: Array<{ kind?: string }> }>
): number {
  // 累计估算值
  let total = 0
  // 逐条消息累加
  for (const turn of turns) {
    // 正文 token + 角色封装开销
    total += estimateTextTokens(turn.content || '') + 8
    // 图片附件按固定视觉开销估算
    const imageCount = Array.isArray(turn.attachments)
      ? turn.attachments.filter((item) => item.kind === 'image').length
      : 0
    // 累加图片 token
    total += imageCount * 1200
  }
  // 返回总估算值
  return total
}

/** 进行中的流式对话登记项：取消控制器、发起者以及阶段 22 的运行中引导队列。 */
interface ActiveStreamEntry {
  /** 发起者用户 ID，用于越权防护（中断/引导只能操作自己的流） */
  userId: string
  /** 取消控制器 */
  controller: AbortController
  /** 阶段 21P：是否用户主动点停止（仅该场景清理检查点） */
  userCancelled?: boolean
  /** 阶段 22：运行中用户引导等待注入队列 */
  steering: SteeringQueue
  /** 阶段 22：是否仍接受新的引导消息（运行收尾后置 false，拒绝并让渲染层回退为下一轮） */
  acceptingSteering: boolean
}

/** 进行中的流式对话的取消控制器，按对话 ID 索引，并记录发起者用户 ID 用于越权防护。 */
const activeStreams = new Map<string, ActiveStreamEntry>()

/** 等待用户确认的权限请求：callId -> 请求方信息与决议函数。 */
interface PendingPermission {
  // 发起者用户 ID
  userId: string
  // 发起者租户 ID
  tenantId: string
  // 所属对话 ID
  conversationId: string
  // 用户选择后调用（允许一次 / 始终允许 / 拒绝）
  resolve: (response: PermissionResponse) => void
}

/** 全局待确认权限表。 */
const pendingPermissions = new Map<string, PendingPermission>()

/** 阶段 30：当前是否有进行中的流式对话，供更新器判断能否立即重启安装。 */
export function hasActiveAgentStreams(): boolean {
  // 活跃流数量大于 0 即视为有任务在运行
  return activeStreams.size > 0
}

/** 把某个对话下所有未决权限请求统统拒绝，避免循环卡死或旧请求误放行。 */
function denyPendingPermissions(conversationId: string, userId: string): void {
  // 遍历快照
  for (const [callId, item] of [...pendingPermissions.entries()]) {
    // 只处理同一对话同一用户的请求
    if (item.conversationId === conversationId && item.userId === userId) {
      // 先删除再决议，防止重复处理
      pendingPermissions.delete(callId)
      // 按拒绝处理
      item.resolve('deny')
    }
  }
}

/** 注册 Agent 相关 IPC：会话列表、流式对话、中断、权限确认。 */
export function registerAgentIpc(): void {
  // 会话列表暂空，阶段 4 B2 已迁到 localdb:* 接口
  ipcMain.handle('agent:list', () => [])
  // 保存会话暂空
  ipcMain.handle('agent:save', () => ({ ok: true }))
  // 阶段 14C：查询当前会话是否存在可继续执行的主循环检查点
  ipcMain.handle('agent:checkpoint', (_event, payload: { conversationId?: string }) => {
    // 未登录不返回任何检查点信息
    const active = readSession()
    // 未登录返回空结果
    if (!active) return { ok: false, exists: false }
    // 校验会话 ID
    const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : ''
    // 无会话 ID 视为不存在
    if (!conversationId) return { ok: true, exists: false }
    // 打开当前租户库
    const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: active.tenantId })
    // 强制先校验会话归属
    const conversation = getConversation(db, active.tenantId, active.userId, conversationId)
    // 不属于当前用户返回不存在
    if (!conversation) return { ok: false, exists: false }
    // 读取检查点元信息（不下发完整消息）
    const checkpoint = getAgentCheckpoint(db, { tenantId: active.tenantId, userId: active.userId }, conversationId)
    // 阶段 50：该会话正在本进程后台运行时绝不返回可续跑检查点，避免切页返回误弹「继续执行」
    const live = activeStreams.get(conversationId)
    // 仅当前用户自己的未取消活跃流算运行中
    if (live && live.userId === active.userId && !live.controller.signal.aborted) {
      // 按无检查点返回，界面继续展示实时流式消息
      return { ok: true, exists: false, step: 0, updatedAt: '', versions: [] }
    }
    // 阶段 21K：同时下发历史版本摘要列表（只含版本 ID/步数/时间，不含消息正文），仅在有检查点时查询
    const versions = checkpoint
      ? listAgentCheckpointVersions(db, { tenantId: active.tenantId, userId: active.userId }, conversationId)
      : []
    // 返回是否存在、完成步数与可选的恢复点版本
    return {
      ok: true,
      exists: Boolean(checkpoint),
      step: checkpoint?.step ?? 0,
      updatedAt: checkpoint?.updatedAt ?? '',
      versions
    }
  })
  // 阶段 17C：列出当前账号全部未完成检查点，供应用重启后检测可恢复任务
  ipcMain.handle('agent:checkpoints', () => {
    // 未登录不返回任何数据
    const active = readSession()
    // 未登录直接返回空列表
    if (!active) return { ok: false, message: '请先登录', checkpoints: [] }
    try {
      // 打开当前租户库
      const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: active.tenantId })
      // 查询当前账号检查点（联表会话标题并按更新时间倒序）
      const allCheckpoints = listAgentCheckpoints(db, { tenantId: active.tenantId, userId: active.userId }, 20)
      // 阶段 21P：过滤掉当前进程正在后台运行的任务，运行中的任务不是「未完成任务」，绝不提示用户续跑
      const checkpoints = allCheckpoints.filter((item) => {
        // 取该会话在内存中的活跃流登记
        const live = activeStreams.get(item.conversationId)
        // 只有当前用户自己的活跃流算运行中（避免跨账号干扰）
        return !(live && live.userId === active.userId)
      })
      // 返回摘要列表
      return { ok: true, checkpoints }
    } catch (err) {
      // 数据库异常转可读提示
      return { ok: false, message: err instanceof Error ? err.message : '读取待恢复任务失败', checkpoints: [] }
    }
  })
  // 阶段 20B：列出指定会话的后台子 Agent 任务（供会话内状态条展示）
  ipcMain.handle('agent:subagent-backgrounds', (_event, payload: { conversationId?: string }) => {
    // 未登录不返回任何数据
    const active = readSession()
    // 未登录直接返回空列表
    if (!active) return { ok: false, message: '请先登录', runs: [] }
    // 会话 ID 去空白
    const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : ''
    // 无会话 ID 返回空
    if (!conversationId) return { ok: true, runs: [] }
    try {
      // 打开当前租户库
      const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: active.tenantId })
      // 校验会话归属，禁止跨账号读取
      const conversation = getConversation(db, active.tenantId, active.userId, conversationId)
      // 非本账号会话拒绝
      if (!conversation) return { ok: false, message: '会话不存在或无权访问', runs: [] }
      // 查询本会话后台任务（按创建时间倒序）
      const runs = listSubagentRuns(db, { tenantId: active.tenantId, userId: active.userId, conversationId }, { limit: 30 })
        .filter((item) => item.runMode === 'background')
        .map((item) => ({
          runId: item.id,
          agent: item.agent,
          task: item.taskSummary,
          status: item.status,
          result: item.status === 'completed' || item.status === 'failed' ? item.result : '',
          createdAt: item.createdAt
        }))
      // 返回列表
      return { ok: true, runs }
    } catch (err) {
      // 数据库异常转可读提示
      return { ok: false, message: err instanceof Error ? err.message : '读取后台子 Agent 状态失败', runs: [] }
    }
  })

  // 阶段 17D：查询当前会话工作区加载的项目规则来源（与运行时调用同一加载函数）
  ipcMain.handle('agent:rules', (_event, payload: { conversationId?: string }) => {
    // 校验登录态
    const active = readSession()
    // 未登录拒绝
    if (!active) return { ok: false, message: '请先登录', sources: [] }
    // 会话 ID 去空白
    const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : ''
    // 缺少会话 ID 拒绝
    if (!conversationId) return { ok: true, sources: [] }
    try {
      // 打开当前租户库
      const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: active.tenantId })
      // 校验会话归属，禁止跨账号读取
      const conversation = getConversation(db, active.tenantId, active.userId, conversationId)
      // 不属于当前用户拒绝
      if (!conversation) return { ok: false, message: '会话不存在或无权访问', sources: [] }
      // 解析当前会话工作区根目录
      const root = ensureConversationWorkspace(db, app.getPath('userData'), {
        tenantId: active.tenantId,
        userId: active.userId,
        conversationId
      })
      // 复用运行时同一加载函数，返回规则来源与截断状态
      const rules = loadProjectRules(root)
      // 只回传来源元信息，避免把完整规则正文重复下发渲染层
      return {
        ok: true,
        sources: rules.sources.map((item) => ({
          relativePath: item.relativePath,
          scope: item.scope,
          truncated: item.truncated
        })),
        truncated: rules.truncated,
        reason: rules.reason
      }
    } catch (err) {
      // 异常返回可读提示
      return { ok: false, message: err instanceof Error ? err.message : '读取项目规则失败', sources: [] }
    }
  })

  // 阶段 14C：用户主动放弃续跑，清除检查点
  ipcMain.handle('agent:clearCheckpoint', (_event, payload: { conversationId?: string }) => {
    // 校验登录
    const active = readSession()
    // 未登录拒绝
    if (!active) return { ok: false, message: '请先登录' }
    // 读取会话 ID
    const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : ''
    // 无 ID 拒绝
    if (!conversationId) return { ok: false, message: '缺少会话 ID' }
    // 打开当前租户库
    const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: active.tenantId })
    // 校验会话归属
    const conversation = getConversation(db, active.tenantId, active.userId, conversationId)
    // 无权操作
    if (!conversation) return { ok: false, message: '会话不存在或无权访问' }
    // 清除检查点
    clearAgentCheckpoint(db, { tenantId: active.tenantId, userId: active.userId }, conversationId)
    // 返回成功
    return { ok: true }
  })

  // 发起一次流式对话
  ipcMain.handle('agent:stream', async (event, payload: ChatStreamPayload) => {
    // 读当前本地会话；未登录不能用本机保存的任何模型 Key 发起对话
    const session = readSession()
    // 没登录直接拒绝，避免借用其他账号的模型额度
    if (!session) return { ok: false, message: '请先登录后再发起对话' }
    // 打开（或复用）当前租户本地库，用于持久化会话与消息
    const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
    // 当前账号作用域（租户 + 用户）
    const sessionScope = { tenantId: session.tenantId, userId: session.userId }
    // 请求携带的自定义智能体 ID（新对话首次绑定使用）
    const requestedAgentId = typeof payload?.agentId === 'string' ? payload.agentId.trim() : ''
    // 请求指定的智能体必须存在且属于当前账号
    const requestedAgent = requestedAgentId ? getAgentConfig(db, sessionScope, requestedAgentId) : null
    // 指定了不存在的智能体直接拒绝，避免静默退回默认智能体
    if (requestedAgentId && !requestedAgent) {
      return { ok: false, message: '智能体不存在或无权访问' }
    }
    // 已有会话先校验归属，并读取会话已绑定的智能体
    let existingConversation: ReturnType<typeof getConversation> = null
    if (payload.conversationId) {
      // 校验会话存在且属于当前账号，防止往别人的会话里追加消息
      existingConversation = getConversation(db, session.tenantId, session.userId, payload.conversationId)
      // 不存在或越权直接拒绝
      if (!existingConversation) return { ok: false, message: '会话不存在或无权访问' }
    }
    // 阶段 33：读取当前账号路由设置（共享默认值 + 用户覆盖，单一事实来源）
    const multiAgentSettings: MultiAgentSettings = getMultiAgentSettings(db, sessionScope)
    // 阶段 63：读取当前账号通用智能体配置（提示词/模型/工具白名单/管理工具包，单一事实来源）
    const generalAgentConfig: GeneralAgentConfig = getGeneralAgentConfig(db, sessionScope)
    // 阶段 63：以云端下发权限点判断当前账号是否租户管理员（管理工具包仅管理员可开启）
    const isTenantAdmin = hasTenantAdminAccess(session.permissions, session.role)
    // 阶段 64：对话前按节流刷新官方智能体本机副本，让云端维护的专家简介/路由说明及时进入主模型专家目录
    try {
      // 当前账号同步节流键
      const officialSyncKey = `${session.tenantId}:${session.userId}`
      // 上次同步时间
      const lastOfficialSync = officialCopiesSyncState.get(officialSyncKey) ?? 0
      // 超过 TTL 才同步
      if (Date.now() - lastOfficialSync > OFFICIAL_COPIES_SYNC_TTL_MS) {
        // 拉取云端官方智能体列表并刷新/补齐本机副本（失败不阻断本轮对话）
        await syncAllOfficialAgentCopies(db, sessionScope)
        // 记录同步时间
        officialCopiesSyncState.set(officialSyncKey, Date.now())
      }
    } catch {
      // 云端不可达时继续使用本机已有官方副本
    }
    // 阶段 33：读取统一专家注册表（本地/官方/子智能体，带自动失效缓存）
    let specialistEntries: SpecialistEntry[] = []
    try {
      // 查询异常时按空注册表处理，不阻断普通对话
      specialistEntries = listSpecialistEntries(db, sessionScope)
    } catch {
      specialistEntries = []
    }
    // 阶段 33：本轮用户输入预览（路由决策早于消息落库，直接取最后一条用户消息）
    const previewLastUser = [...(payload.messages ?? [])].reverse().find((item) => item.role === 'user')
    // 预览文本
    const previewInputText = typeof previewLastUser?.content === 'string' ? previewLastUser.content : ''
    // 阶段 33：回合预处理——显式绑定/手动绑定/自动绑定永远优先，其余进入三级路由
    const preflight = preflightTurn({
      requestedAgentId,
      conversation: existingConversation,
      settings: multiAgentSettings
    })
        // 本回合路由模式快照（写入审计）
    const routeModeSnapshot = multiAgentSettings.mode
    // 新会话创建时写入的绑定来源
    let pendingBindingSource: '' | 'manual' | 'auto' = requestedAgent ? 'manual' : ''
    // 新会话创建时写入的自动匹配原因
    let pendingBindingReason = ''
    // 在 start 事件之后推送给渲染层的预事件（route / handoff）
    const pendingPreEvents: ChatAgentEvent[] = []
    // 本会话生效的自定义智能体
    let agentConfig: ReturnType<typeof getAgentConfig> = null
    // 阶段 33：记录本轮绑定是否属于自动匹配（官方同步失败时可自动解绑回退，手动绑定则阻断）
    let turnBindingIsAuto = false
    // 阶段 33：标记本轮是否已因自动绑定失效写入纠错审计，避免再补写一条重复的 general 记录
    let routeAuditCorrectionRecorded = false
    // 预处理分支：显式/手动绑定
    if (preflight.kind === 'explicit') {
      // 本轮显式请求携带智能体：以请求为准并持久化为 manual，自动路由永不覆盖
      if (requestedAgent) {
        agentConfig = requestedAgent
        pendingBindingSource = 'manual'
        // 已有会话立即更新绑定与来源
        if (existingConversation) {
          setConversationAgent(db, session.tenantId, session.userId, existingConversation.id, requestedAgent.id, { source: 'manual' })
        }
      } else {
        // 已有会话绑定的智能体：删除后回退默认通用助手
        agentConfig = getAgentConfig(db, sessionScope, preflight.agentId)
        if (!agentConfig && existingConversation) {
          clearConversationAgent(db, session.tenantId, session.userId, existingConversation.id)
        }
      }
    } else if (preflight.kind === 'auto_bound') {
      // 自动绑定会话：默认继续由该专家接管，每轮重新校验专家仍存在且未关闭路由
      agentConfig = getAgentConfig(db, sessionScope, preflight.agentId)
      if (!agentConfig || agentConfig.routingEnabled === false) {
        // 专家被删除或关闭自动路由：自动解绑回 Lead 并写纠错/降级审计
        const reason = agentConfig ? `专家「${agentConfig.name}」已关闭自动路由，已切回通用助手` : '自动匹配的专家已不存在，已切回通用助手'
        if (existingConversation) {
          clearConversationAgent(db, session.tenantId, session.userId, existingConversation.id)
          insertRouteDecision(db, sessionScope, {
            conversationId: existingConversation.id,
            // 用户消息尚未落库，本轮审计先关联会话
            messageId: '',
            decision: 'correction',
            agentId: preflight.agentId,
            mode: routeModeSnapshot,
            reason,
            routerKind: 'fallback'
          })
          // 标记已写纠错审计，后续无新路由决策时不再重复写 general 记录
          routeAuditCorrectionRecorded = true
        }
        // 阶段 63：自动绑定的专家失效后回到通用助手，由主模型重新看专家目录自主决定是否委派
        agentConfig = null
      } else {
        // 继续沿用自动绑定
        pendingBindingSource = 'auto'
        pendingBindingReason = preflight.reason
        // 标记为自动匹配，供官方同步失败时自动解绑回退
        turnBindingIsAuto = true
      }
    } else if (preflight.kind === 'manual_general') {
      // 手动模式或功能关闭：保持通用助手
      agentConfig = null
      pendingPreEvents.push({ type: 'route', decision: 'explicit', reason: preflight.reason, mode: routeModeSnapshot, routerKind: 'explicit' })
    }
    // 阶段 27 修复：官方智能体只读副本每次发消息前按云端最新版本同步，平台编辑重新发布后旧会话也立即生效
    if (agentConfig?.source === 'official' && agentConfig.cloudAgentId) {
      // 从云端拉最新运行配置并覆盖本机只读副本（订阅/下架校验失败会返回原因）
      const synced = await syncOfficialAgentRuntime(db, sessionScope, agentConfig.cloudAgentId)
      if (!synced.ok) {
        // 阶段 33：自动匹配的官方专家失效时自动解绑回通用助手，不阻断用户继续对话
        if (turnBindingIsAuto) {
          // 可读的降级原因
          const autoRejectReason = `自动匹配的官方专家已不可用，已切回通用助手：${synced.message}`
          // 已有会话立即清理持久化绑定并写纠错审计
          if (existingConversation) {
            clearConversationAgent(db, session.tenantId, session.userId, existingConversation.id)
            // 写自动解绑降级审计
            insertRouteDecision(db, sessionScope, {
              conversationId: existingConversation.id,
              // 用户消息尚未落库，本轮审计先关联会话
              messageId: '',
              decision: 'correction',
              agentId: agentConfig.id,
              mode: routeModeSnapshot,
              reason: autoRejectReason,
              routerKind: 'fallback'
            })
            // 标记已写纠错审计，后续不再重复写 general 记录
            routeAuditCorrectionRecorded = true
          }
          // 推送可读降级事件
          pendingPreEvents.push({
            type: 'route',
            decision: 'correction',
            reason: autoRejectReason,
            mode: routeModeSnapshot,
            routerKind: 'fallback'
          })
          // 清空本回合专家配置与新会话绑定信息
          agentConfig = null
          pendingBindingSource = ''
          pendingBindingReason = ''
          turnBindingIsAuto = false
        } else {
          // 手动绑定/显式选择的官方专家：校验失败直接阻断并提示原因
          return { ok: false, message: synced.message }
        }
      } else if (synced.local) {
        // 同步成功时替换为最新本机只读配置（提示词/温度/绑定模型/名称全部跟随最新版本）
        agentConfig = synced.local
      }
    }
    // 阶段 63：最终判定本轮是否通用助手（官方自动绑定失效后 agentConfig 可能已置空，必须在此之后计算）
    const isGeneralLead = !agentConfig
    // 阶段 14C：判断本次是否为断点续跑，并读取当前会话检查点
    const resumeFromCheckpoint = payload?.resumeFromCheckpoint === true
    // 阶段 21K：解析用户指定的历史恢复点版本 ID（未传或非法时回退到最新检查点）
    const resumeCheckpointId =
      typeof payload?.resumeCheckpointId === 'number' && Number.isFinite(payload.resumeCheckpointId) && payload.resumeCheckpointId > 0
        ? Math.floor(payload.resumeCheckpointId)
        : 0
    // 仅已有会话允许续跑；指定版本时读该历史版本，否则读最新检查点
    const checkpoint =
      resumeFromCheckpoint && existingConversation
        ? resumeCheckpointId > 0
          ? // 按版本 ID 读取历史检查点（内部强制校验会话与租户/用户归属）
            getAgentCheckpointVersion(db, sessionScope, existingConversation.id, resumeCheckpointId)
          : getAgentCheckpoint(db, sessionScope, existingConversation.id)
        : null
    // 请求续跑但没有对应检查点时直接拒绝，避免空跑
    if (resumeFromCheckpoint && !checkpoint) {
      return {
        ok: false,
        message: resumeCheckpointId > 0 ? '所选历史恢复点不存在或已过期，请重新选择恢复点' : '没有可继续执行的任务检查点，请直接发送新消息'
      }
    }
    // 阶段 38：重新生成回答——渲染层传入要被替换的旧助手消息 ID；主进程校验归属并清理旧回答后，以同一份历史重新调用模型
    const regenerateMessageId = typeof payload?.regenerateMessageId === 'string' ? payload.regenerateMessageId.trim() : ''
    // 被替换回答之前那条用户消息的附件列表（重新生成时沿用原附件上下文，保证图片/文档视觉输入不丢失）
    let regenerateUserAttachments: ChatAttachmentView[] | null = null
    // 只有传了旧消息 ID 才走重新生成校验
    if (regenerateMessageId) {
      // 重新生成必须基于已落库会话
      if (!existingConversation) return { ok: false, message: '只能对已有会话重新生成回答' }
      // 与断点续跑互斥，避免同一轮出现两种恢复语义
      if (resumeFromCheckpoint) return { ok: false, message: '重新生成不能与断点续跑同时执行' }
      try {
        // 按租户 + 用户 + 会话校验目标消息归属
        const targetMessage = getMessage(db, session.tenantId, session.userId, existingConversation.id, regenerateMessageId)
        // 消息不存在（可能已被替换或删除）时拒绝
        if (!targetMessage) return { ok: false, message: '要重新生成的消息不存在或已被替换，请刷新会话后重试' }
        // 只允许重新生成助手回答
        if (targetMessage.role !== 'assistant') return { ok: false, message: '只能重新生成助手回答' }
        // 读取会话全部消息，定位被替换回答之前的最后一条用户消息
        const allMessages = listMessages(db, session.tenantId, session.userId, existingConversation.id) ?? []
        // 找到目标回答下标
        const targetIndex = allMessages.findIndex((item) => item.id === regenerateMessageId)
        // 从目标回答往前找最近一条用户消息
        for (let cursor = targetIndex - 1; cursor >= 0; cursor -= 1) {
          // 命中用户消息就继承其附件并结束查找
          if (allMessages[cursor].role === 'user') {
            // 复用历史附件视图（已落盘在工作区 uploads 下）
            regenerateUserAttachments = allMessages[cursor].attachments ?? []
            // 找到即停止
            break
          }
        }
      } catch (err) {
        // 校验异常转可读提示
        return { ok: false, message: err instanceof Error ? err.message : '校验重新生成消息失败' }
      }
    }
    // 阶段 63：通用助手配置了绑定模型时优先用通用助手绑定模型；绑定智能体仍用智能体模型；否则用输入区当前模型
    const effectiveProfileId =
      agentConfig?.profileId?.trim() || (isGeneralLead ? generalAgentConfig.profileId.trim() : '') || payload?.profileId || ''
    // 没有任何可用模型时提示先选模型
    if (!effectiveProfileId) {
      // 提示先选模型
      return { ok: false, message: '请先选择模型' }
    }
    // 阶段 21H：网关目录虚拟 ID（gateway:scope:modelId）不落本地盘，运行时用登录令牌鉴权
    const isGatewayCatalog = Boolean(parseGatewayProfileId(effectiveProfileId))
    // 目录模型需要先确保登录会话有效，拿到动态令牌
    let gatewaySession: Session | null = null
    // 目录模型先取有效会话；本地模型保持原有懒加载逻辑
    if (isGatewayCatalog) {
      // 确保会话有效，过期自动刷新
      gatewaySession = await ensureValidSession()
      // 拿不到有效会话时不发起对话
      if (!gatewaySession) {
        // 返回可读原因
        return { ok: false, message: '登录状态已失效，请重新登录后再使用云栖云端网关模型' }
      }
    }
    // 只在当前登录账号自己的模型配置里取配置和明文 Key；目录模型用令牌构造内存配置
    const secret = isGatewayCatalog
      ? resolveProfileSecret(sessionScope, effectiveProfileId, gatewaySession!.accessToken)
      : getModelProfileSecret(sessionScope, effectiveProfileId)
    // 配置不存在直接返回错误
    if (!secret) {
      return { ok: false, message: '模型配置不存在，请到设置里重新添加' }
    }
    // 阶段 13 补强八：计算当前模型窗口、用户设置的历史预算与压缩方式，主对话后续统一复用
    const contextWindow = resolveContextWindow(
      secret.profile.modelId,
      secret.profile.baseUrl,
      secret.profile.contextWindowOverride ?? secret.profile.contextWindow
    )
    // 历史预算：用户显式设置优先，否则按模型窗口自动推导；超出模型安全上限会自动下调
    const messageBudget = resolveMessageTokenBudget(contextWindow, secret.profile.contextBudget ?? null)
    // 压缩方式：旧配置缺省为智能摘要
    const compressionMode = normalizeContextCompressionMode(secret.profile.contextCompressionMode)
    // 关闭自动压缩时，在保存新消息前先估算是否会超过预算，超限直接返回可读提示，不静默丢历史
    if (compressionMode === 'off') {
      // 估算本次提交的历史消息 token
      const estimatedHistoryTokens = estimatePayloadHistoryTokens(payload.messages ?? [])
      // 超过预算时拒绝发起本轮模型调用
      if (estimatedHistoryTokens > messageBudget) {
        // 给出可操作的解决方式
        return {
          ok: false,
          message: `当前对话历史约 ${formatMessageTokenBudget(estimatedHistoryTokens)}，已超过设置的 ${formatMessageTokenBudget(messageBudget)} 历史预算。自动压缩已关闭，请新建对话、在模型设置里调大历史预算，或把压缩方式改为自动摘要。`
        }
      }
    }
    // 说明：个人直连模型使用用户自己的 API Key 与上游余额，不再用平台试用 token 账本拦截
    // （平台 token 账本仅用于云端网关计量，与中转站/官方账户余额不是同一数据源）
    // 运行时模型地址、协议与密钥：云端网关每次请求前取有效登录令牌，其余模型直接用本地配置
    let runtimeProvider = secret.profile.provider
    // 默认使用用户填写的 API 根地址
    let runtimeBaseUrl = secret.profile.baseUrl
    // 默认使用本地解密后的 API Key
    let runtimeApiKey = secret.apiKey
    // 云端网关分支：先确保登录会话有效再开始落库与调用，失败时不产生任何会话数据
    if (secret.profile.provider === 'cloud-gateway') {
      // 目录虚拟模型前面已经取过会话，这里复用；本地手动配置的网关模型这里才取
      if (!isGatewayCatalog) {
        // 确保登录会话有效，过期会自动刷新
        gatewaySession = await ensureValidSession()
      }
      // 没有有效会话就不发起对话
      if (!gatewaySession) {
        // 返回可读原因
        return { ok: false, message: '登录状态已失效，请重新登录后再使用云栖云端网关' }
      }
      // 云端网关统一走 OpenAI 兼容协议
      runtimeProvider = 'cloud-gateway'
      // 网关地址从桌面端统一配置读取，不依赖用户填写的地址
      runtimeBaseUrl = `${CLOUD_BASE_URL}/llm/v1`
      // API Key 使用当前登录账号的动态 access token
      runtimeApiKey = gatewaySession.accessToken
    }
    // 取本次发送的最后一条用户消息作为落库内容
    const lastUser = [...(payload.messages ?? [])].reverse().find((item) => item.role === 'user')
    // 最后一条用户消息正文
    const inputText = lastUser?.content ?? ''
    // 阶段 29：从本轮用户输入解析执行策略（禁止工具/禁搜/忽略记忆/只读方案/输出契约）
    const inputPolicy = parseInputPolicy(inputText)
    // 归一化本轮权限模式：只接受三种合法值，缺省或非法值按“按需确认”处理
    const permissionMode: PermissionMode =
      payload.permissionMode === 'always_ask' || payload.permissionMode === 'allow_all'
        ? payload.permissionMode
        : 'on_demand'
    // 阶段 7：归一化本轮 Agent 工作模式（执行 / 规划 / 问答），缺省为执行模式；阶段 29：用户禁止工具时自动降级为问答
    let agentMode: AgentMode = effectiveModeForPolicy(normalizeAgentMode(payload.mode), inputPolicy)
    // 阶段 8：权限模式说明改为共享常量，保证交互对话与后台任务一致
    // 渲染层传入的本轮附件列表（最长 10 个，主进程还会再校验）
    const requestedAttachments = Array.isArray(payload.attachments) ? payload.attachments : []
    // 确定本次对话 ID：续聊用已有会话，新对话当场创建
    let conversationId = ''
    // 标记是否本次新建会话，附件保存失败时用于回滚空会话
    let createdConversation = false
    try {
      if (existingConversation) {
        // 使用已有会话 ID
        conversationId = existingConversation.id
        // 记录本会话最近使用的模型与配置
        touchConversationModel(
          db,
          session.tenantId,
          session.userId,
          conversationId,
          secret.profile.modelId,
          secret.profile.id
        )
      } else {
        // 新对话：标题取首条用户消息前 CONVERSATION_TITLE_MAX_CHARS 字；纯附件消息用首个附件名兜底；带 projectId 时建为项目下会话
        const fallbackTitle = requestedAttachments[0]?.name?.trim().slice(0, CONVERSATION_TITLE_MAX_CHARS) || ''
        const created = createConversation(db, {
          tenantId: session.tenantId,
          userId: session.userId,
          // 截取首条用户消息前 N 字作为初始标题，上限统一由共享常量控制
          title: inputText.trim().slice(0, CONVERSATION_TITLE_MAX_CHARS) || fallbackTitle,
          model: secret.profile.modelId,
          profileId: secret.profile.id,
          projectId: payload.projectId,
          // 新对话首次绑定自定义智能体（默认智能体传空串）
          agentId: agentConfig?.id,
          // 阶段 33：绑定来源（manual 显式选择 / auto 自动匹配 / 空串未绑定）
          agentBindingSource: agentConfig ? (pendingBindingSource || (requestedAgent ? 'manual' : 'auto')) : '',
          // 阶段 33：自动匹配原因（仅 auto 时保存）
          agentBindingReason: pendingBindingReason
        })
        // 记录新会话 ID
        conversationId = created.id
        // 标记本次为新建会话
        createdConversation = true
      }
    } catch (err) {
      // 本地库异常转成可读提示，不发起模型调用
      return { ok: false, message: err instanceof Error ? err.message : '保存会话失败' }
    }
    // 阶段 5F：确保当前会话绑定的工作区根目录存在并拿到绝对路径；失败时不发起模型调用
    const workspaceScope = { tenantId: session.tenantId, userId: session.userId, conversationId }
    // 工作区根目录绝对路径
    let workspaceRoot = ''
    try {
      // 未绑定目录时自动创建默认会话工作区并写回数据库；项目会话返回项目工作目录
      workspaceRoot = ensureConversationWorkspace(db, app.getPath('userData'), workspaceScope)
    } catch (err) {
      // 工作区初始化失败转成可读提示
      return { ok: false, message: err instanceof Error ? err.message : '初始化会话工作区失败' }
    }
    // 把本轮上传的附件复制进当前会话工作区 uploads 目录（项目会话即项目目录）
    const materialized = materializeAttachments(workspaceRoot, requestedAttachments)
    // 附件保存失败：回滚刚创建的空会话并返回可读原因，不发起模型调用
    if (!materialized.ok) {
      // 仅清理本次新建的会话，已有会话保持原样
      if (createdConversation) {
        try {
          deleteConversation(db, session.tenantId, session.userId, conversationId)
        } catch {
          // 清理空会话失败不影响错误提示
        }
      }
      // 返回附件错误
      return { ok: false, message: materialized.message }
    }
    // 已成功落盘的附件列表；阶段 38：重新生成沿用原用户消息已有附件，旧回答清理后以相同附件上下文重新回答
    const savedAttachments = regenerateMessageId ? (regenerateUserAttachments ?? []) : materialized.attachments
    // 阶段 33：本轮用户消息 ID（用于路由审计关联）
    let savedUserMessageId = ''
    // 阶段 38：重新生成回答——所有前置校验与工作区准备完成后，再删除被替换的旧助手消息
    if (regenerateMessageId && existingConversation) {
      try {
        // 按租户 + 用户 + 会话删除旧回答，避免刷新后出现重复回答
        const removed = deleteMessage(db, session.tenantId, session.userId, existingConversation.id, regenerateMessageId)
        // 删除失败说明消息在此期间被改动了，直接返回提示让用户刷新
        if (!removed) return { ok: false, message: '要重新生成的消息不存在或已被替换，请刷新会话后重试' }
      } catch (err) {
        // 清理异常转可读提示
        return { ok: false, message: err instanceof Error ? err.message : '清理旧回答失败' }
      }
    }
    // 落库本次用户消息（追加写，刷新后仍在）；断点续跑与重新生成都不重复落库用户消息
    if (!checkpoint && !regenerateMessageId && (inputText || savedAttachments.length > 0)) {
      try {
        // 保存用户消息并拿到消息 ID
        const savedUserMessage = addMessage(db, {
          conversationId,
          tenantId: session.tenantId,
          userId: session.userId,
          role: 'user',
          content: inputText,
          // 附件信息落 attachments_json，界面刷新后可用附件展示
          attachments: savedAttachments
        })
        // 记录消息 ID 供路由审计关联
        savedUserMessageId = savedUserMessage.id
      } catch (err) {
        // 消息落库失败转可读提示，不发起模型调用
        return { ok: false, message: err instanceof Error ? err.message : '保存消息失败' }
      }
    }
    // 阶段 33：清理该会话上次崩溃/强杀残留的 running 委派记录，避免时间线一直转圈
    try {
      markInterruptedDelegations(db, sessionScope, conversationId)
    } catch {
      // 清理失败不影响本轮对话
    }
    // 阶段 33：把本轮路由决策写入审计（显式/自动绑定/自动路由/自动关闭都留痕）
    try {
      if (preflight.kind === 'explicit' || (preflight.kind === 'auto_bound' && agentConfig)) {
        // 显式/手动绑定或继续自动绑定：记录 explicit 决策，便于审计与评测区分
        insertRouteDecision(db, sessionScope, {
          conversationId,
          messageId: savedUserMessageId,
          decision: 'explicit',
          agentId: agentConfig?.id ?? preflight.agentId,
          mode: routeModeSnapshot,
          confidence: 1,
          margin: 1,
          reason: preflight.kind === 'auto_bound' ? `继续由自动匹配专家「${agentConfig?.name ?? ''}」接管` : preflight.reason,
          routerKind: 'explicit',
          candidates: []
        })
      } else if (preflight.kind === 'manual_general' && !routeAuditCorrectionRecorded) {
        // 手动模式/路由关闭：记录 general explicit 决策；阶段 63 模型主导模式下不逐轮写无意义 general 记录，真实委派/交接由工具调用写 tool_delegate/tool_handoff
        insertRouteDecision(db, sessionScope, {
          conversationId,
          messageId: savedUserMessageId,
          decision: 'general',
          mode: routeModeSnapshot,
          confidence: 0,
          margin: 0,
          reason: preflight.reason,
          routerKind: 'explicit',
          candidates: []
        })
      }
    } catch {
      // 路由审计写入失败不影响主对话
    }
    // 创建当前会话的工作区沙盒（路径越界判断、授权表与审计）
    const sandbox = new WorkspaceSandbox({ db, scope: workspaceScope, root: workspaceRoot })
    // 组装 AI SDK 需要的模型配置
    const modelConfig = {
      // 配置 ID
      id: secret.profile.id,
      // 接口协议
      provider: runtimeProvider,
      // API 根地址
      baseUrl: runtimeBaseUrl,
      // 明文 Key（云端网关为当前登录令牌）
      apiKey: runtimeApiKey,
      // 真实模型 ID
      modelId: secret.profile.modelId,
      // 厂商真实推理档位
      reasoningLevels: secret.profile.reasoningLevels
    }
    // 阶段 14B：从当前账号其他支持工具的模型里挑选最多 2 个作为故障备用模型
    const fallbackModelConfigs: ModelClientConfig[] = []
    try {
      // 遍历当前账号模型配置（已按租户 + 用户隔离）
      for (const profile of listModelProfiles(sessionScope)) {
        // 跳过当前主模型、已超过 2 个备用上限、或明确不支持工具调用的模型
        if (profile.id === secret.profile.id || fallbackModelConfigs.length >= 2 || !profile.supportsTools) continue
        // 取备用模型明文配置
        const fallbackSecret = getModelProfileSecret(sessionScope, profile.id)
        // 配置缺失直接跳过
        if (!fallbackSecret) continue
        // 判断是否为云端网关模型
        const isGateway = fallbackSecret.profile.provider === 'cloud-gateway'
        // 非云端网关且没有 API Key 时跳过（本地 Ollama 允许空 Key）
        if (!isGateway && !fallbackSecret.apiKey && !/^https?:\/\/(localhost|127\.0\.0\.1)/i.test(fallbackSecret.profile.baseUrl)) continue
        // 加入备用模型配置
        fallbackModelConfigs.push({
          id: fallbackSecret.profile.id,
          provider: isGateway ? 'cloud-gateway' : fallbackSecret.profile.provider,
          baseUrl: isGateway ? runtimeBaseUrl : fallbackSecret.profile.baseUrl,
          apiKey: isGateway ? runtimeApiKey : fallbackSecret.apiKey,
          modelId: fallbackSecret.profile.modelId,
          reasoningLevels: fallbackSecret.profile.reasoningLevels
        })
      }
    } catch {
      // 备用模型读取失败不影响主模型运行
    }
    // 阶段 17C：计划审批与任务级重规划——在创建流之前完成确定性状态切换与模式强制
    if (existingConversation && (payload.approvePlan === true || payload.replan === true)) {
      // 当前会话待办作用域
      const todoService = createTodoService(db, { tenantId: session.tenantId, userId: session.userId, conversationId })
      // 批准计划：把待办阶段从 plan 切到 execute 并强制执行模式，保留清单驱动完成度校验
      if (payload.approvePlan === true) {
        // 切换阶段（没有待办、已完成或处于错误状态时返回可读错误）
        const phaseResult = todoService.setPhase('execute')
        // 切换失败直接拒绝，不发起模型调用
        if (!phaseResult.ok) return { ok: false, message: phaseResult.error }
        // 强制以执行模式运行，避免界面仍停留在规划模式导致只读工具集
        agentMode = 'craft'
      } else {
        // 重新规划：已有待办时切回 plan 阶段并强制规划模式，让模型只读调研并产出新计划
        const listed = todoService.list('all')
        // 有清单时切回规划阶段等待确认
        if (listed.ok && listed.data.counts.total > 0) todoService.setPhase('plan')
        // 强制规划模式
        agentMode = 'plan'
      }
    }
    // 阶段 7：建取消控制器并提前登记，供主循环与只读子 Agent 共用取消信号
    const controller = new AbortController()
    // 阶段 22：为本次运行创建引导队列（上限统一取集中配置，禁止在调用点写死）
    const steeringQueue = new SteeringQueue({
      // 待注入上限
      maxPending: AGENT_RUNTIME_LIMITS.steeringMaxPending,
      // 单条最大字符数
      maxChars: AGENT_RUNTIME_LIMITS.steeringMaxChars,
      // 本次运行最多接受条数
      maxPerRun: AGENT_RUNTIME_LIMITS.steeringMaxPerRun
    })
    // 阶段 22B：本次流登记项保存为独立对象引用，后续收尾/删除时按引用判断，避免强行引导后旧流收尾误删新流登记
    const streamEntry: ActiveStreamEntry = {
      // 发起者用户
      userId: session.userId,
      // 取消控制器
      controller,
      // 本轮引导队列
      steering: steeringQueue,
      // 新流默认接受引导
      acceptingSteering: true
    }
    // 登记到进行中列表，并记录发起者用户 ID，供中断与引导时做账号校验
    activeStreams.set(conversationId, streamEntry)
    // 只有模型支持推理才传强度，不支持时传 null，避免发无意义的 reasoning 参数
    const effort = secret.profile.supportsReasoning ? payload.effort : null
    // 当前账号作用域（租户 + 用户）
    const currentScope = { tenantId: session.tenantId, userId: session.userId }
    // 阶段 17B：当前会话绑定的项目 ID（已有会话以落库为准，新会话取请求参数）
    const conversationProjectId = String(existingConversation ? existingConversation.projectId : payload.projectId ?? '').trim()
    // 阶段 17B：长期记忆作用域 = 账号 + 当前项目，供提示词召回、工具读写与自动维护共用
    const memoryScope = { tenantId: session.tenantId, userId: session.userId, projectId: conversationProjectId }
    // 阶段 16C：加载当前账号的用户 Hook 与通过信任门控的插件 Hook，构造带审计回写的生命周期执行器
    const hooks = new HookManager(
      createLifecycleHookExecutor({
        definitions: loadLifecycleHookDefinitions(db, currentScope),
        workspaceRoot,
        conversationId,
        signal: controller.signal,
        onAudit: (record) => {
          try {
            // 把 Hook 执行结果写入工作区审计表，决策类型为 hook_audit
            sandbox.recordAudit({
              callId: record.callId ?? `${record.hookId}:${Date.now()}`,
              toolName: record.toolName ?? record.hookName,
              decision: 'hook_audit',
              targetPath: `hook:${record.event}:${record.hookName}`,
              detail: JSON.stringify(record)
            })
          } catch {
            // 审计落库失败不影响主流程
          }
        }
      })
    )
    // 当前会话 Todo 作用域（租户 + 用户 + 会话）
    const todoScope = { tenantId: session.tenantId, userId: session.userId, conversationId }
    // 阶段 14B：当前会话文件修改历史（只记录内置文本文件工具写入）
    const fileHistory = new FileHistoryStore(
      join(app.getPath('userData'), 'tenants', session.tenantId, 'users', session.userId, 'file-history'),
      conversationId
    )
    // 本地文件与命令工具集合（绑定工作区沙盒与会话文件历史）
    const localTools = createLocalTools({ sandbox, fileHistory })
    // 阶段 14A：内置文档解析工具（绑定同一工作区沙盒）
    const documentTools = createDocumentTools({ sandbox })
    // 阶段 12：当前模型命中主流联网预设时注册 web_search 工具
    const webSearchTools = createWebSearchTools({ modelConfig })
    // 阶段 62：企业知识库内置检索工具（直连云端知识 API，不依赖知识库 MCP 是否已安装）
    const knowledgeTools = createKnowledgeTools({
      // 每次调用前确保登录态有效并复用当前会话令牌
      search: async (payload) => {
        // 取当前有效登录会话
        const knowledgeSession = await ensureValidSession()
        // 未登录时抛出可读错误
        if (!knowledgeSession?.accessToken) throw new Error('登录状态已失效，请重新登录后再检索企业知识库')
        // 调云端知识检索 API
        return createSessionCloudClient().trainingSend('/knowledge/search', 'POST', payload)
      },
      // 按块 ID 获取原文/父条款/相邻条款
      fetchChunk: async (chunkId) => {
        // 取当前有效登录会话
        const knowledgeSession = await ensureValidSession()
        // 未登录时抛出可读错误
        if (!knowledgeSession?.accessToken) throw new Error('登录状态已失效，请重新登录后再检索企业知识库')
        // 调云端按块取数 API（路径参数编码防注入）
        return createSessionCloudClient().trainingGet(`/knowledge/chunks/${encodeURIComponent(chunkId)}`)
      },
      // 阶段 68：知识库目录（分页文档清单 + 分类计数）
      listCatalog: async (query) => {
        // 取当前有效登录会话
        const knowledgeSession = await ensureValidSession()
        // 未登录时抛出可读错误
        if (!knowledgeSession?.accessToken) throw new Error('登录状态已失效，请重新登录后再访问企业知识库')
        // 调云端目录 API（查询参数由 CloudClient 统一编码）
        return createSessionCloudClient().trainingGet('/knowledge/catalog', query)
      },
      // 阶段 68：文档章节目录（大纲）
      getOutline: async (documentId, query) => {
        // 取当前有效登录会话
        const knowledgeSession = await ensureValidSession()
        // 未登录时抛出可读错误
        if (!knowledgeSession?.accessToken) throw new Error('登录状态已失效，请重新登录后再访问企业知识库')
        // 调云端大纲 API（路径参数编码防注入）
        return createSessionCloudClient().trainingGet(
          `/knowledge/documents/${encodeURIComponent(documentId)}/outline`,
          query
        )
      }
    })
    // 阶段 23：当前会话共享浏览器驱动（侧栏 WebContentsView 可见、跨轮次保留标签），运行结束不关闭
    const browserDriver = browserWorkspaceManager.ensureSession({
      conversationId,
      tenantId: session.tenantId,
      userId: session.userId,
      root: sandbox.root
    }).driver
    // 注册浏览器工具，复用同一驱动实例
    const browserTools = createBrowserTools({ driver: browserDriver, sandbox })
    // 阶段 63：垂直专家集合：本地/官方智能体注册表中可委派的专家；自定义智能体与通用助手不属于垂直专家
    const verticalExpertIds = new Set(
      specialistEntries.filter((entry) => entry.card.source === 'official' || entry.card.source === 'local').map((entry) => entry.card.id)
    )
    // 当前会话是否垂直专家（仅垂直专家可使用专家专属业务工具）
    const isVerticalExpert = Boolean(agentConfig && verticalExpertIds.has(agentConfig.id))
    // 通用助手生效的 Skill 白名单：null=全部已启用，[]=禁用全部，非空数组=仅白名单
    const generalSkillWhitelist = generalAgentConfig.skills === null ? undefined : generalAgentConfig.skills
    // 通用助手是否显式禁用全部 Skill（空数组）
    const generalSkillsDisabled = isGeneralLead && generalAgentConfig.skills !== null && generalAgentConfig.skills.length === 0
    // Skill 工具集合（加载失败时按空集合处理）
    let skillTools: ToolDefinition[] = []
    try {
      // 阶段 63：通用助手按自身 Skill 白名单加载（空数组=禁用全部 Skill），绑定智能体沿用各自白名单
      skillTools = generalSkillsDisabled ? [] : createSkillTools(db, currentScope, isGeneralLead ? generalSkillWhitelist : agentConfig?.skills)
    } catch {
      // Skill 工具注册失败不影响普通对话
    }
    // 阶段 7：长期记忆工具集合（memory_save / memory_search / memory_forget；阶段 17B 绑定项目作用域与来源会话）
    const memoryTools = createMemoryTools(db, memoryScope, { conversationId })
    // MCP 工具集合（加载失败时按空集合处理）
    let mcpTools: ToolDefinition[] = []
    // 阶段 63：未按主对话权限裁剪的完整 MCP 工具集，供专家/自定义子 Agent 按各自白名单装配
    let rawMcpTools: ToolDefinition[] = []
    // 本轮实际加载到的可用 MCP 工具数量（提示词据此决定是否注入 MCP 规则）
    let hasMcpTools = false
    try {
      // 所有 MCP 配置按租户 + 用户隔离读取
      const configs = listMcpConfigs(db, currentScope)
      // 加载已启用 MCP 服务的工具，并传入当前会话工作区根目录以支持 MCP 图片落盘登记产物
      mcpTools = await loadMcpTools(mcpManager, configs, { workspaceRoot: sandbox.root })
      // 保留完整工具集供专家/子 Agent 注册表使用（专家专属业务工具不能因主对话过滤而丢失）
      rawMcpTools = [...mcpTools]
      // 阶段 63：按归属层级过滤——通用助手去掉专家专属业务工具（房产核价/估价报告）并按自身白名单过滤
      const accessFiltered = filterMcpToolsByAccess(
        mcpTools,
        configs.map((item) => ({ id: item.id, name: item.name, marketItemId: item.marketItemId })),
        {
          generalLead: isGeneralLead,
          expertAgent: isVerticalExpert,
          generalWhitelist: generalAgentConfig.mcpTools
        }
      )
      // 只保留允许的 MCP 工具
      mcpTools = accessFiltered.allowed
      // 绑定智能体（垂直专家/自定义智能体）配置了 MCP 工具白名单时继续按白名单过滤
      if (agentConfig && agentConfig.tools.length > 0) {
        // 白名单集合
        const allowedKeys = new Set(agentConfig.tools)
        // 按工具归属的 MCP 服务 ID 与原始工具名过滤
        mcpTools = mcpTools.filter((tool) => allowedKeys.has(`${tool.serverId ?? ''}:${tool.originalName ?? ''}`))
      }
      // 阶段 63：为 MCP 工具描述加 [只读]/[写入·需确认] 徽标，帮助模型区分风险
      mcpTools = mcpTools.map((tool) => withToolAccessBadge(tool))
      // 记录可用数量
      hasMcpTools = mcpTools.length > 0
    } catch {
      // MCP 加载失败不影响普通对话
    }
    // 阶段 63：通用助手内置工具组开关判定；绑定智能体不受通用助手开关影响
    const mountBuiltin = (toolName: string): boolean => !isGeneralLead || isBuiltinToolEnabled(generalAgentConfig, toolName)
    // 构建本轮主工具注册表
    const registry = new ToolRegistry()
    // 本地文件与命令工具（按通用助手文件/命令组开关过滤）
    for (const tool of localTools) if (mountBuiltin(tool.name)) registry.register(tool)
    // 阶段 14A：文档解析工具
    for (const tool of documentTools) if (mountBuiltin(tool.name)) registry.register(tool)
    // 阶段 14C：内置浏览器工具
    for (const tool of browserTools) if (mountBuiltin(tool.name)) registry.register(tool)
    // 阶段 11：联网搜索工具
    for (const tool of webSearchTools) if (mountBuiltin(tool.name)) registry.register(tool)
    // 阶段 62：企业知识库内置检索工具
    for (const tool of knowledgeTools) if (mountBuiltin(tool.name)) registry.register(tool)
    // 内置 Todo/Plan 工具（绑定当前会话作用域）
    for (const tool of createTodoTools(db, todoScope)) if (mountBuiltin(tool.name)) registry.register(tool)
    // Skill 运行时工具
    for (const tool of skillTools) if (mountBuiltin(tool.name)) registry.register(tool)
    // 长期记忆工具（阶段 29：用户要求忽略记忆时不注册，模型与执行层都不可见）
    if (!inputPolicy.memoryOff) {
      // 逐个注册记忆工具（受通用助手长期记忆组开关控制）
      for (const tool of memoryTools) if (mountBuiltin(tool.name)) registry.register(tool)
    }
    // 平台自管理工具：绑定当前账号作用域与当前会话模型，写操作由权限门控弹窗确认
    for (const systemTool of createSystemTools({
      // 当前租户本地库
      db,
      // 当前账号作用域
      scope: currentScope,
      // 用户数据目录（Skill 受管目录操作用）
      userDataDir: app.getPath('userData'),
      // 默认模型跟随当前会话使用的模型
      defaultProfileId: secret.profile.id,
      // 任务变更后唤醒调度器
      wakeScheduler: () => wakeScheduler(),
      // 立即运行指定任务
      startScheduledTaskNow: (taskId) => startScheduledTaskNow(db, currentScope, taskId),
      // 编辑或停用 MCP 时关闭旧连接
      closeMcpConnection: (id) => mcpManager.close(id),
      // 读取当前账号模型列表（阶段 21H：合并云端网关目录，官方/租户模型对 Agent 可见；修复：缓存过期时先刷新目录，避免云端模型被误判不存在）
      listModelProfiles: (scope) => listMergedProfilesFresh(scope),
      // 切换当前账号默认模型
      setDefaultModel: (scope, id) => setDefaultModel(scope, id)
    })) {
      // 阶段 63：平台配置管理工具（mcp_server_manage/model_profile_manage/skill_manage）仅通用助手 + 租户管理员 + 显式开启工具包时装配
      if (ADMIN_TOOL_NAMES.includes(systemTool.name)) {
        // 不满足管理员显式开启条件时跳过，模型完全看不到也用不了
        if (!isGeneralLead || !isTenantAdmin || !generalAgentConfig.adminToolsEnabled) continue
        // 带风险/归属徽标注册
        registry.register(withToolAccessBadge(systemTool))
        continue
      }
      // 个人日常工具与自定义智能体沿用原有装配，但通用助手按个人工具组开关过滤
      if (isGeneralLead && !mountBuiltin(systemTool.name)) continue
      // 带风险/归属徽标注册
      registry.register(withToolAccessBadge(systemTool))
    }
    // MCP 工具（已按归属/白名单过滤并带风险徽标）
    for (const tool of mcpTools) registry.register(tool)
    // 阶段 7：读取当前账号的细粒度权限规则（失败按空规则处理）
    let ruleRows: ReturnType<typeof listPermissionRules> = []
    try {
      // 按租户 + 用户读取
      ruleRows = listPermissionRules(db, currentScope)
    } catch {
      // 规则读取失败不影响对话
    }
    // 把共享规则行转成门控可用的精简结构
    const gateRules = ruleRows.map((rule) => ({
      toolName: rule.toolName,
      pattern: rule.pattern,
      decision: rule.decision
    }))
    // 阶段 16D：加载当前账号自定义子 Agent 定义，供系统提示词与运行器复用（失败按空列表处理）
    let subagentDefinitions: ReturnType<typeof listSubagentConfigs> = []
    try {
      // 按租户 + 用户读取
      subagentDefinitions = listSubagentConfigs(db, currentScope)
    } catch {
      // 读取失败不影响主对话
      subagentDefinitions = []
    }
    // 阶段 16D：交互式子 Agent 确认通道，直接向渲染层推送 permission_request 并复用 pendingPermissions 等待响应
    const requestInteractivePermission = (request: {
      callId: string
      toolName: string
      summary: string
      kind?: 'tool' | 'workspace' | 'subagent_merge'
      targetPath?: string
      allowAlways?: boolean
      diff?: { files: Array<{ path: string; kind: 'added' | 'modified' | 'deleted'; additions: number; deletions: number; binary?: boolean }>; patch: string; truncated: boolean }
      timeoutMs?: number
    }): Promise<PermissionResponse> =>
      new Promise<PermissionResponse>((resolve) => {
        // 已取消的对话直接拒绝，避免弹窗悬挂
        if (controller.signal.aborted) {
          resolve('deny')
          return
        }
        // 等待超时取调用方指定的集中配置，缺省用权限确认超时
        const timer = setTimeout(() => {
          pendingPermissions.delete(request.callId)
          resolve('deny')
        }, request.timeoutMs ?? AGENT_RUNTIME_LIMITS.permissionTimeoutMs)
        // 登记到全局待确认表，复用现有 agent:permissionResponse 响应通道
        pendingPermissions.set(request.callId, {
          userId: session.userId,
          tenantId: session.tenantId,
          conversationId,
          resolve: (response) => {
            clearTimeout(timer)
            resolve(response)
          }
        })
        // 直接推送权限请求事件给渲染层；窗口已销毁或发送失败时立即拒绝
        try {
          if (event.sender.isDestroyed()) throw new Error('窗口已关闭')
          event.sender.send('agent:event', {
            type: 'permission_request',
            // 阶段 21N：所有流式事件都带会话 ID，渲染层据此把请求路由到对应会话（后台会话切换后弹窗不会串台）
            conversationId,
            callId: request.callId,
            toolName: request.toolName,
            summary: request.summary,
            kind: request.kind ?? 'tool',
            targetPath: request.targetPath,
            allowAlways: request.allowAlways === true,
            ...(request.diff ? { diff: request.diff } : {})
          })
        } catch {
          clearTimeout(timer)
          pendingPermissions.delete(request.callId)
          resolve('deny')
        }
      })
    // 阶段 7：默认只读子 Agent 注册表工厂：仅文件读取、加载 Skill、只读 MCP 与记忆搜索
    const createSubagentRegistry = (): ToolRegistry => {
      // 子 Agent 独立注册表
      const subRegistry = new ToolRegistry()
      // 本地工具只保留文件读取与只读检索
      for (const tool of localTools) {
        // 阶段 19A：只读文件读取、glob 定位与 grep 内容检索放行，web_fetch 需要用户确认不下放默认子 Agent
        // 阶段 19C：放行只读图片查看，background 后台命令不下放默认子 Agent
        if (tool.name === 'file_read' || tool.name === 'file_glob' || tool.name === 'file_grep' || tool.name === 'image_view') subRegistry.register(tool)
      }
      // 阶段 11：只读子 Agent 允许联网搜索
      for (const tool of webSearchTools) {
        // 只读子 Agent 允许按需解析文档，与主 Agent 共用解析能力
        if (tool.name === 'document_parse') subRegistry.register(tool)
        if (tool.name === 'web_search') subRegistry.register(tool)
      }
      // Skill 工具只保留加载 Skill
      for (const tool of skillTools) {
        // 禁止运行 Skill 脚本
        if (tool.name === 'load_skill') subRegistry.register(tool)
      }
      // 记忆工具只保留搜索
      for (const tool of memoryTools) {
        // 禁止子 Agent 保存或删除记忆
        if (tool.name === 'memory_search') subRegistry.register(tool)
      }
      // 阶段 62：只读子 Agent 可检索企业知识库
      for (const tool of knowledgeTools) subRegistry.register(tool)
      // MCP 只保留声明只读且非破坏性的工具
      for (const tool of mcpTools) {
        // 只读注解才放行
        if (tool.source === 'mcp' && tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true) {
          subRegistry.register(tool)
        }
      }
      // 返回只读注册表
      return subRegistry
    }
    // 阶段 16D：按自定义定义的工具白名单与运行模式构建独立注册表；写子 Agent 的本地文件/命令/文档工具绑定隔离工作区沙盒
    const createCustomSubagentRegistry = (
      mode: 'readonly' | 'write',
      toolsWhitelist: string[],
      targetSandbox: WorkspaceSandbox,
      // 阶段 33：允许专家委派传入按专家 Skill 白名单构建的 Skill 工具集，未传沿用主 Agent 工具集
      skillSource: ToolDefinition[] = skillTools
    ): ToolRegistry => {
      // 子 Agent 独立注册表
      const subRegistry = new ToolRegistry()
      // 白名单集合
      const allowed = new Set(toolsWhitelist)
      // 本地工具来源：写子 Agent 绑定隔离沙盒重新创建且不开放后台命令，只读子 Agent 复用主工作区只读工具
      const localSource = mode === 'write' ? createLocalTools({ sandbox: targetSandbox, enableBackgroundShell: false }) : localTools
      // 逐个注册白名单内的本地工具
      for (const tool of localSource) {
        // 不在白名单跳过
        if (!allowed.has(tool.name)) continue
        // 只读模式只允许只读文件读取、检索与图片查看，禁止任何会修改工作区、执行命令、后台命令或访问外部网络的工具
        if (
          mode === 'readonly' &&
          tool.name !== 'file_read' &&
          tool.name !== 'file_glob' &&
          tool.name !== 'file_grep' &&
          tool.name !== 'image_view'
        ) {
          // 跳过不允许的工具
          continue
        }
        // 注册工具
        subRegistry.register(tool)
      }
      // 文档解析工具：写子 Agent 绑定隔离沙盒，只读子 Agent 复用主工作区解析器
      const documentSource = mode === 'write' ? createDocumentTools({ sandbox: targetSandbox }) : documentTools
      // 文档解析只读安全，白名单命中即可注册
      for (const tool of documentSource) {
        // 只处理 document_parse 且白名单命中
        if (tool.name === 'document_parse' && allowed.has(tool.name)) subRegistry.register(tool)
      }
      // 联网搜索工具按白名单注册
      if (allowed.has('web_search')) {
        // 找到并注册 web_search
        for (const tool of webSearchTools) if (tool.name === 'web_search') subRegistry.register(tool)
      }
      // 加载 Skill 工具按白名单注册（禁止运行 Skill 脚本）
      if (allowed.has('load_skill')) {
        // 找到并注册 load_skill；专家委派使用按专家 Skill 白名单构建的 skillSource
        for (const tool of skillSource) if (tool.name === 'load_skill') subRegistry.register(tool)
      }
      // 记忆搜索工具按白名单注册（禁止保存或删除记忆）
      if (allowed.has('memory_search')) {
        // 找到并注册 memory_search
        for (const tool of memoryTools) if (tool.name === 'memory_search') subRegistry.register(tool)
      }
      // 阶段 62：知识库检索工具只读安全，白名单命中即注册
      for (const tool of knowledgeTools) {
        // 按子 Agent 白名单暴露 knowledge_search / knowledge_fetch
        if (allowed.has(tool.name)) subRegistry.register(tool)
      }
      // MCP 工具仅当白名单显式包含 serverId:originalName 且声明只读非破坏性时注册（使用完整 MCP 工具集，专家专属工具按专家白名单可用）
      for (const tool of rawMcpTools) {
        // 拼接 MCP 工具键
        const key = `${tool.serverId ?? ''}:${tool.originalName ?? ''}`
        // 白名单必须显式包含该 MCP 工具键
        if (!isSubagentMcpToolKey(key) || !allowed.has(key)) continue
        // 仅放行只读非破坏性 MCP
        if (tool.source === 'mcp' && tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true) {
          subRegistry.register(tool)
        }
      }
      // 返回自定义子 Agent 注册表
      return subRegistry
    }
    // 阶段 7 / 15C / 16D / 20B / 33：子 Agent 运行器：支持默认只读、自定义定义、写子 Agent 隔离目录与合并审批、会话历史继续、专家委派隔离执行
    const runSubagent = async (input: {
      task: string
      context?: string
      signal?: AbortSignal
      agent?: string
      parallel?: boolean
      // 阶段 20B：子 Agent 会话 ID，携带历史继续（对齐 Claude Agent SDK resume）
      sessionId?: string
      // 阶段 33：专家委派目标 ID（来自统一专家注册表，复用隔离执行内核）
      specialistId?: string
      // 专家活动心跳回调：模型输出或工具调用时触发，用于重置无进展看门狗
      onProgress?: () => void
    }): Promise<{ ok: boolean; result?: string; error?: string; sessionId?: string; partialResult?: string; tokenUsage?: { promptTokens: number; completionTokens: number } }> => {
      // 子 Agent 启动时间，用于 SubagentStop Hook 统计耗时
      const subagentStartedAt = Date.now()
      // 阶段 33：标记本次是否为专家委派调用（专家使用独立提示词且不写入 subagent_runs）
      const isSpecialistRun = Boolean(input.specialistId)
      // 阶段 20B：会话历史继续——加载既有记录（无 sessionId 时为空；专家委派不复用子 Agent 历史）
      let resumeRecord: ReturnType<typeof getSubagentRun> = null
      // 本子 Agent 会话 ID：沿用 resume 记录 ID，首次运行新生成；专家委派不产生子 Agent 会话记录
      const subSessionId = isSpecialistRun ? '' : (input.sessionId || '').trim()
      if (subSessionId) {
        try {
          // 按租户 + 用户 + 会话加载，防跨账号/跨会话串数据
          resumeRecord = getSubagentRun(db, { tenantId: session.tenantId, userId: session.userId, conversationId }, subSessionId)
        } catch {
          // 查询异常按未找到处理
          resumeRecord = null
        }
        // 记录不存在明确报错，避免静默当成新任务
        if (!resumeRecord) return { ok: false, error: `未找到子 Agent 会话「${subSessionId}」，无法继续` }
        // 指定了不同子 Agent 定义时拒绝，避免历史与定义错配
        if (input.agent && resumeRecord.agent && input.agent !== resumeRecord.agent) {
          return { ok: false, error: `子 Agent 会话「${subSessionId}」属于「${resumeRecord.agent}」，与指定的「${input.agent}」不一致` }
        }
        // 沿用记录的子 Agent 定义（调用方未指定时）
        if (!input.agent && resumeRecord.agent) input = { ...input, agent: resumeRecord.agent }
      }
      // 按名称查找自定义定义（未指定则使用默认只读）
      let definition: ReturnType<typeof findSubagentConfig> = null
      // 阶段 33：专家条目（专家委派时保存，用于构造提示词/工具白名单）
      let specialistEntry: SpecialistEntry | null = null
      // 阶段 33：专家委派优先按统一注册表解析，并构造与自定义子 Agent 同构的定义
      if (input.specialistId) {
        // 从当前账号注册表查找专家（已按租户 + 用户隔离）
        specialistEntry = listSpecialistEntries(db, sessionScope).find((item) => item.card.id === input.specialistId) ?? null
        // 不存在/未就绪/manual 策略专家拒绝执行
        if (!specialistEntry || !specialistEntry.card.ready || specialistEntry.card.handoffPolicy === 'manual') {
          return { ok: false, error: `专家「${input.specialistId}」不存在、未就绪或不允许自动委派` }
        }
        // 安全只读工具基线（专家默认只读；阶段 62 增加企业知识库检索，阶段 68 增加目录/大纲）
        const safeBuiltinTools = [
          'file_read',
          'file_glob',
          'file_grep',
          'image_view',
          'document_parse',
          'web_search',
          'load_skill',
          'memory_search',
          'knowledge_search',
          'knowledge_fetch',
          'knowledge_catalog',
          'knowledge_outline'
        ]
        // MCP 工具白名单：专家显式配置时按白名单过滤，留空表示允许全部只读 MCP
        const allowedMcpKeys = specialistEntry.tools.filter((key) => isSubagentMcpToolKey(key))
        // 未配置 MCP 白名单时放行当前全部只读 MCP 工具
        const mcpWhitelist = specialistEntry.tools.length > 0
          ? allowedMcpKeys
          : mcpTools
              .filter((tool) => tool.source === 'mcp' && tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true)
              .map((tool) => `${tool.serverId ?? ''}:${tool.originalName ?? ''}`)
        // 专家独立 Skill 摘要（受专家 Skill 白名单约束）
        const specialistSkillSummaries = buildSkillSummaries(db, currentScope, specialistEntry.skills.length > 0 ? specialistEntry.skills : undefined)
        // 构造与 SubagentConfigView 同构的定义，复用现有隔离执行链路
        definition = {
          id: specialistEntry.card.id,
          name: specialistEntry.card.name,
          description: specialistEntry.card.summary,
          // 专家系统提示词：独立角色 + 只读边界 + 结构化报告 JSON 输出要求
          systemPrompt: buildExpertSystemPrompt({
            name: specialistEntry.card.name,
            systemPrompt: specialistEntry.systemPrompt,
            source: specialistEntry.card.source,
            skillSummaries: specialistSkillSummaries
          }),
          profileId: specialistEntry.profileId,
          // 专家默认只读；子智能体声明 write 时保留其隔离写模式
          mode: specialistEntry.mode === 'write' ? 'write' : 'readonly',
          permissionMode: 'on_demand',
          temperature: specialistEntry.temperature ?? 0.7,
          tools: [...new Set([...safeBuiltinTools, ...mcpWhitelist])],
          createdAt: '',
          updatedAt: ''
        }
      }
      if (input.agent && !definition) {
        try {
          // 按租户 + 用户查询
          definition = findSubagentConfig(db, currentScope, input.agent)
        } catch {
          // 查询异常按未找到处理
          definition = null
        }
        // 指定了名称但不存在时明确报错，避免静默回退默认只读导致行为不一致
        if (!definition) return { ok: false, error: `未找到自定义子 Agent「${input.agent}」，请检查名称或先在智能体页创建` }
      }
      // 运行模式：默认只读，自定义定义可声明 write
      const runMode = definition?.mode ?? 'readonly'
      // 传给 Hook 与审计的子 Agent 类型名
      const subagentType = definition?.name ?? 'readonly-researcher'
      // 子 Agent 使用的模型配置：自定义定义了 profileId 时按账号隔离读取，否则沿用主模型
      let subModelConfig: ModelClientConfig = modelConfig
      // 子 Agent 推理强度
      let subEffort = effort
      // 子 Agent 备用模型列表
      let subFallbackConfigs: ModelClientConfig[] = fallbackModelConfigs
      if (definition?.profileId) {
        // 阶段 21H：网关目录虚拟 ID 不落本地盘，需要登录令牌；先解析类型
        const isSubGateway = Boolean(parseGatewayProfileId(definition.profileId))
        // 目录模型先取有效会话
        let subGatewaySession: Session | null = null
        // 目录模型分支
        if (isSubGateway) {
          // 确保云端登录令牌有效
          subGatewaySession = await ensureValidSession()
          // 登录失效时拒绝启动
          if (!subGatewaySession) return { ok: false, error: '登录状态已失效，无法使用子 Agent 绑定的云端网关模型' }
        }
        // 只在当前登录账号自己的模型配置里取明文配置；目录模型用令牌构造内存配置
        const subSecret = isSubGateway
          ? resolveProfileSecret(sessionScope, definition.profileId, subGatewaySession!.accessToken)
          : getModelProfileSecret(sessionScope, definition.profileId)
        if (!subSecret) {
          return { ok: false, error: `自定义子 Agent「${definition.name}」绑定的模型不存在或无权访问` }
        }
        // 运行时地址与密钥：云端网关每次取有效登录令牌，其余用本地配置
        let subProvider = subSecret.profile.provider
        let subBaseUrl = subSecret.profile.baseUrl
        let subApiKey = subSecret.apiKey
        if (subSecret.profile.provider === 'cloud-gateway') {
          // 本地手动配置的网关模型这里才重新取会话，目录模型复用上面的令牌
          if (!isSubGateway) {
            // 确保云端登录令牌有效
            subGatewaySession = await ensureValidSession()
            // 登录失效时拒绝启动
            if (!subGatewaySession) return { ok: false, error: '登录状态已失效，无法使用子 Agent 绑定的云端网关模型' }
          }
          // 网关统一走 OpenAI 兼容协议
          subProvider = 'cloud-gateway'
          // 网关地址从统一配置读取
          subBaseUrl = `${CLOUD_BASE_URL}/llm/v1`
          // 使用当前登录账号动态 access token（两个分支都会先校验非空）
          subApiKey = subGatewaySession!.accessToken
        }
        // 组装子 Agent 模型配置
        subModelConfig = {
          id: subSecret.profile.id,
          provider: subProvider,
          baseUrl: subBaseUrl,
          apiKey: subApiKey,
          modelId: subSecret.profile.modelId,
          reasoningLevels: subSecret.profile.reasoningLevels
        }
        // 仅支持推理的模型传递默认推理强度
        subEffort = subSecret.profile.supportsReasoning ? subSecret.profile.defaultReasoningEffort : null
        // 自定义模型失败时优先回退到主模型，再保留原备用模型，且不重复同一配置
        subFallbackConfigs = [modelConfig, ...fallbackModelConfigs].filter(
          (item, index, list) => item.id !== subModelConfig.id && list.findIndex((candidate) => candidate.id === item.id) === index
        )
      }
      // 阶段 16C：子 Agent 启动前派发 SubagentStart Hook（支持阻断与上下文注入）
      const subagentStartOutcome = await runLifecycleHooksSafe(hooks, 'SubagentStart', {
        conversationId,
        workspaceRoot,
        subagentType,
        task: input.task.slice(0, 1000),
        step: 0
      })
      // 被 Hook 阻断时直接拒绝启动子 Agent
      if (subagentStartOutcome.blocked) {
        return { ok: false, error: `SubagentStart Hook 拦截：${subagentStartOutcome.reason || '策略禁止启动子 Agent'}` }
      }
      // 写子 Agent 隔离工作区信息（只读模式为 null）
      let isolatedWorkspace: ReturnType<typeof createSubagentIsolatedWorkspace> | null = null
      // 子 Agent 使用的沙盒：写模式指向隔离目录，只读模式沿用主会话沙盒
      let subSandbox: WorkspaceSandbox = sandbox
      if (runMode === 'write') {
        // 为本次写子 Agent 创建独立副本目录
        isolatedWorkspace = createSubagentIsolatedWorkspace({
          userDataDir: app.getPath('userData'),
          scope: { tenantId: session.tenantId, userId: session.userId },
          conversationId,
          baseRoot: workspaceRoot,
          subagentType
        })
        // 创建失败直接返回可读原因
        if (!isolatedWorkspace.ok || !isolatedWorkspace.workspaceRoot || !isolatedWorkspace.worktreeDir) {
          return { ok: false, error: isolatedWorkspace.error || '创建写子 Agent 隔离工作区失败' }
        }
        // 沙盒根目录切到隔离副本
        subSandbox = new WorkspaceSandbox({ db, scope: workspaceScope, root: isolatedWorkspace.workspaceRoot })
      }
      // 清理隔离目录的 finally 标记
      try {
        // 工具注册表：自定义定义按白名单与模式构建，默认定义沿用旧只读注册表；专家委派使用专家 Skill 白名单工具集
        const subRegistry = definition
          ? createCustomSubagentRegistry(
              runMode,
              definition.tools,
              subSandbox,
              specialistEntry
                ? createSkillTools(db, currentScope, specialistEntry.skills.length > 0 ? specialistEntry.skills : undefined)
                : undefined
            )
          : createSubagentRegistry()
        // 子 Agent 权限模式：默认只读固定按需确认；自定义定义继承父级且不能比父级更宽松
        const effectiveSubagentPermissionMode = resolveEffectiveSubagentPermissionMode(
          permissionMode,
          definition ? definition.permissionMode : 'on_demand'
        )
        // 权限门控沿用当前账号规则（拒绝规则始终继承，允许规则继续生效），沙盒按子 Agent 根目录隔离
        const subGate = new DefaultPermissionGate({
          sandbox: subSandbox,
          mode: effectiveSubagentPermissionMode,
          rules: gateRules,
          onRuleSave: (rule) => {
            try {
              // 「始终允许」规则保存到当前账号本地库
              addPermissionRule(db, currentScope, rule)
            } catch {
              // 规则落库失败不影响本次放行
            }
          }
        })
        // 交互式单子 Agent 提供确认通道；并行子任务不弹窗，需要确认时由主循环自动拒绝
        const subConfirmPermission = input.parallel
          ? undefined
          : (request: {
              callId: string
              toolName: string
              summary: string
              kind?: 'tool' | 'workspace'
              targetPath?: string
              allowAlways?: boolean
            }) => requestInteractivePermission(request)
        // 自定义子 Agent 系统提示词：在统一子 Agent 约束上叠加角色设定；阶段 33 专家使用独立提示词（含结构化报告要求）
        const customSubagentPrompt = specialistEntry
          ? definition!.systemPrompt
          : definition
            ? [
                `你是云栖的自定义子 Agent「${definition.name}」，只负责完成主 Agent 分配的独立子任务。`,
                runMode === 'write'
                  ? SUBAGENT_WRITE_NOTICE
                  : '你只能使用分配给你的只读工具（文件读取、文档解析、联网搜索、加载 Skill、只读 MCP、搜索记忆）；不能写文件、执行命令或修改数据。',
                definition.systemPrompt ? `【角色设定】\n${definition.systemPrompt}` : '',
                '不要向用户发问，不要创建待办计划，直接给出简洁、可核实的中文结论，并标明依据来源（文件名或工具名）。',
                '思考过程与最终回答必须使用简体中文。'
              ]
                .filter(Boolean)
                .join('\n')
            : SUBAGENT_SYSTEM_PROMPT
        // 创建子 Agent 执行器
        const subRuntime = new AiSdkRuntime(subModelConfig, subEffort, {
          // 子 Agent 支持主模型重试与备用模型切换
          fallbackModelConfigs: subFallbackConfigs,
          modelRetries: 2,
          registry: subRegistry,
          // 权限门控绑定子 Agent 沙盒与继承后的权限模式
          permissionGate: subGate,
          // 交互式单子 Agent 复用主进程确认通道；并行子任务不弹窗
          ...(subConfirmPermission ? { confirmPermission: subConfirmPermission } : {}),
          // 阶段 16C：子 Agent 内工具调用同样受 PreToolUse / PostToolUse / PreCompact Hook 约束
          hooks,
          workspaceRoot,
          // 子 Agent 结束不触发主 Agent Stop Hook，由外层 SubagentStop 统一负责
          disableStopHook: true,
          // 子 Agent 轮次上限取集中配置，避免递归失控与散落硬编码
          maxSteps: AGENT_RUNTIME_LIMITS.subagentMaxSteps,
          // 子 Agent 使用集中配置的模型流式空闲超时
          modelIdleTimeoutMs: AGENT_RUNTIME_LIMITS.modelIdleTimeoutMs,
          // 自定义子 Agent 可配置采样温度，默认沿用主运行时温度
          temperature: definition?.temperature,
          // 子 Agent 专用系统提示词
          systemPrompt: customSubagentPrompt
        })
        // 拼接子任务、可选背景、SubagentStart 注入上下文与隔离工作区说明
        // 阶段 33：专家委派只传子任务简报 + 背景 + Hook 注入上下文；专家系统提示词已含角色与报告要求
        const prompt = specialistEntry
          ? [input.task, input.context ? `补充背景：\n${input.context}` : '', ...subagentStartOutcome.contextNotes]
              .filter(Boolean)
              .join('\n\n')
          : [
              input.task,
              input.context ? `补充背景：\n${input.context}` : '',
              ...subagentStartOutcome.contextNotes,
              runMode === 'write'
                ? '当前写入操作发生在本次任务专属的隔离工作区副本中，请使用相对路径操作文件；完成后改动会提交用户审批再合并到主工作区。'
                : ''
            ]
              .filter(Boolean)
              .join('\n\n')
        // 阶段 20B：会话历史继续——历史消息 + 本轮任务消息（历史为纯文本对话，不重放工具细节）
        const resumeMessages: AgentMessage[] = (resumeRecord?.messages ?? []).filter(
          (item): item is AgentMessage =>
            typeof item === 'object' && item !== null && (item as { role?: unknown }).role === 'user' || (item as { role?: unknown }).role === 'assistant'
        )
        // 本轮子 Agent 完整消息数组
        const subagentMessages: AgentMessage[] = [...resumeMessages, { role: 'user', content: prompt }]
        // 累积子 Agent 文本
        let text = ''
        // 记录子 Agent 错误
        let error = ''
        // 记录工具调用次数（供落库统计与状态展示）
        let toolCount = 0
        // 阶段 20G：子 Agent 执行段 span ID（try 外声明，供 catch 路径收尾）
        let subTraceSpanId = ''
        // 阶段 33：记录子 Agent/专家本轮 token 用量（委派审计与时间线展示使用）
        let subPromptTokens = 0
        let subCompletionTokens = 0
        try {
          // 阶段 20G：子 Agent 执行段挂到主 Trace（并行子 Agent 各自独立 span，全链路可见）
          subTraceSpanId = traceRecorder
            ? traceRecorder.startSpan({
                name: 'subagent.run',
                kind: 'agent',
                attributes: { subagent: subagentType, mode: runMode, sessionId: subSessionId }
              })
            : ''
          // 上一次向委派运行时上报活动心跳的时间，节流避免每个 token 都重置定时器
          let lastProgressAt = 0
          // 专家活动心跳：累计文本、发起工具调用或产生进度事件时通知看门狗
          const notifyProgress = (): void => {
            // 当前时间
            const now = Date.now()
            // 每秒最多上报一次，既保持看门狗活跃又不产生高频定时器操作
            if (now - lastProgressAt < 1000) return
            // 记录本次上报时间
            lastProgressAt = now
            // 触发外层回调
            input.onProgress?.()
          }
          // 迭代子 Agent 事件流
          for await (const subEvent of subRuntime.run({
            // 沿用当前租户
            tenantId: session.tenantId,
            // 沿用当前用户
            userId: session.userId,
            // 子 Agent 使用独立运行标识，不写入当前会话消息
            conversationId: `${conversationId}:subagent`,
            // 标记为子 Agent
            agentId: 'subagent',
            // 携带历史继续或只传子任务单条消息（保持独立上下文）
            messages: subagentMessages,
            // 跟随主对话取消信号：优先使用工具执行契约传入的信号，缺省回退会话级控制器
            signal: input.signal ?? controller.signal
          })) {
            // 任何子 Agent 事件（文本增量/思考/工具调用/进度/完成）都代表专家仍在推进，刷新活动心跳
            notifyProgress()
            // 累积文本增量
            if (subEvent.type === 'token') text += subEvent.text
            // 记录错误事件
            else if (subEvent.type === 'error') error = subEvent.message
            // 统计工具调用次数
            else if (subEvent.type === 'tool_call') toolCount += 1
            // 阶段 33：读取模型返回的 token 用量（done 事件可选携带 usage）
            else if (subEvent.type === 'done') {
              const usage = (subEvent as { usage?: { promptTokens?: number; completionTokens?: number } }).usage
              if (usage) {
                subPromptTokens = Math.max(0, Math.round(Number(usage.promptTokens) || 0))
                subCompletionTokens = Math.max(0, Math.round(Number(usage.completionTokens) || 0))
              }
            }
          }
          // 阶段 20G：正常路径结束子 Agent span（记录工具次数，失败信息由 catch 路径补记）
          traceRecorder?.endSpan(subTraceSpanId, {
            status: error ? 'error' : 'ok',
            attributes: { toolCount, ...(error ? { error } : {}) }
          })
        } catch (err) {
          // 运行异常转错误信息
          error = err instanceof Error ? err.message : '子 Agent 执行异常'
          // 阶段 20G：异常路径同样结束 span（幂等，已结束时自动忽略）
          traceRecorder?.endSpan(subTraceSpanId, {
            status: 'error',
            attributes: { toolCount, error }
          })
        }
        // 去掉首尾空白
        const trimmed = text.trim()
        // 写子 Agent 收尾：计算隔离目录差异并请求用户审批合并
        let mergeNote = ''
        let mergeError = ''
        if (runMode === 'write' && isolatedWorkspace?.workspaceRoot && isolatedWorkspace.worktreeDir && !error && trimmed) {
          // 计算主工作区与隔离工作区的差异
          const diff = computeSubagentWorkspaceDiff(workspaceRoot, isolatedWorkspace.workspaceRoot)
          // 只有确实产生改动才进入合并审批
          if (hasSubagentWorkspaceChanges(diff)) {
            // 合并审批请求 ID
            const mergeCallId = `subagent-merge-${isolatedWorkspace.worktreeId}`
            // 请求用户确认是否合并；后台或窗口关闭等情况会按拒绝处理
            const mergeResponse = input.parallel
              ? 'deny'
              : await requestInteractivePermission({
                  callId: mergeCallId,
                  toolName: 'subagent_merge',
                  summary: `写子 Agent「${subagentType}」请求合并 ${diff.allFiles.length} 个文件改动（+${diff.totalAdditions} / -${diff.totalDeletions}）到主工作区`,
                  kind: 'subagent_merge',
                  allowAlways: false,
                  diff: { files: diff.files, patch: diff.patch, truncated: diff.truncated },
                  timeoutMs: AGENT_RUNTIME_LIMITS.subagentMergeTimeoutMs
                })
            // 仅「允许一次」视为同意合并（该弹窗不提供始终允许）
            const approved = mergeResponse === 'allow_once' || mergeResponse === 'always'
            if (approved) {
              // 执行合并：内含基线冲突检查、受保护路径检查与原子写入
              const merged = mergeSubagentWorkspace({
                baseRoot: workspaceRoot,
                isolatedRoot: isolatedWorkspace.workspaceRoot,
                baseManifest: isolatedWorkspace.baseManifest ?? {},
                diff
              })
              // 写合并审计
              try {
                sandbox.recordAudit({
                  callId: mergeCallId,
                  toolName: 'subagent_merge',
                  targetPath: isolatedWorkspace.worktreeId ?? 'subagent-worktree',
                  decision: 'subagent_merge',
                  detail: JSON.stringify({
                    subagentType,
                    approved: true,
                    ok: merged.ok,
                    files: diff.allFiles.map((item) => item.path),
                    error: merged.error,
                    conflicts: merged.conflicts
                  })
                })
              } catch {
                // 审计失败不影响合并结果返回
              }
              if (merged.ok) {
                // 合并成功，记录合并文件数
                mergeNote = `已将 ${merged.mergedCount ?? 0} 个文件改动合并到主工作区。`
              } else {
                // 合并失败（冲突/受保护路径/IO 异常），由调用方按失败返回并说明主工作区未修改
                mergeError = `写子 Agent 改动合并失败：${merged.error || '未知原因'}`
              }
            } else {
              // 用户拒绝或审批超时：丢弃隔离改动并写审计
              try {
                sandbox.recordAudit({
                  callId: mergeCallId,
                  toolName: 'subagent_merge',
                  targetPath: isolatedWorkspace.worktreeId ?? 'subagent-worktree',
                  decision: 'subagent_merge',
                  detail: JSON.stringify({
                    subagentType,
                    approved: false,
                    files: diff.allFiles.map((item) => item.path)
                  })
                })
              } catch {
                // 审计失败不影响拒绝结果
              }
              // 明确告知主 Agent 改动未进入主工作区
              mergeNote = '用户拒绝合并或审批超时，隔离工作区改动已丢弃，主工作区未修改。'
            }
          } else {
            // 没有改动也要说明，避免主 Agent 误以为已写入
            mergeNote = '隔离工作区没有产生任何文件改动。'
          }
        }
        // 汇总写给模型/用户的子 Agent 最终文本
        const finalText = [trimmed, mergeNote].filter(Boolean).join('\n\n')
        // 阶段 16C：派发 SubagentStop Hook 观察子 Agent 结果并允许注入补充反馈
        const subagentStopOutcome = await runLifecycleHooksSafe(hooks, 'SubagentStop', {
          conversationId,
          workspaceRoot,
          subagentType,
          task: input.task.slice(0, 1000),
          resultPreview: (error || mergeError || finalText).slice(0, 1000),
          durationMs: Date.now() - subagentStartedAt,
          status: error || mergeError || !trimmed ? 'error' : 'completed'
        })
        // 汇总 SubagentStop 注入的反馈
        const subagentStopNote = [
          ...(subagentStopOutcome.blocked
            ? [`【SubagentStop Hook 反馈】${subagentStopOutcome.reason || 'Hook 对子 Agent 结果提出异议'}`]
            : []),
          ...subagentStopOutcome.contextNotes
        ].join('\n')
        // 有错误、合并失败或无有效文本都按失败返回
        if (error || mergeError || !trimmed) {
          const failText = [error, mergeError || '子 Agent 没有返回有效结论'].filter(Boolean).join('\n\n')
          // 阶段 33：专家委派不写入子 Agent 会话表，只回传失败原因与用量
          if (specialistEntry) {
            return {
              ok: false,
              error: failText,
              // 超时/失败前已经输出的部分文本一并回传，避免长任务成果白费
              ...(trimmed ? { partialResult: trimmed } : {}),
              tokenUsage: { promptTokens: subPromptTokens, completionTokens: subCompletionTokens }
            }
          }
          // 阶段 20B：失败也落库（保留历史供排查与状态展示）
          persistSubagentRun({
            db,
            scope: { tenantId: session.tenantId, userId: session.userId, conversationId },
            runId: subSessionId,
            agent: subagentType,
            runMode: 'foreground',
            task: input.task,
            status: 'failed',
            result: failText,
            messages: [...subagentMessages, ...(trimmed ? [{ role: 'assistant', content: trimmed } as AgentMessage] : [])],
            toolCount
          })
          return {
            ok: false,
            error: failText,
            // 阶段 36 修复：失败子 Agent 同样回传 token 用量，避免失败调用漏计量
            tokenUsage: { promptTokens: subPromptTokens, completionTokens: subCompletionTokens }
          }
        }
        // 成功返回结论（附合并说明与 SubagentStop Hook 反馈）
        const answer = [finalText, subagentStopNote].filter(Boolean).join('\n\n')
        // 阶段 33：专家委派直接返回报告文本与用量，不创建子 Agent 会话记录
        if (specialistEntry) {
          return {
            ok: true,
            result: answer,
            tokenUsage: { promptTokens: subPromptTokens, completionTokens: subCompletionTokens }
          }
        }
        // 阶段 20B：成功落库（会话 ID 复用既有记录，首次运行新建），返回 sessionId 供后续继续
        const persistedSessionId = persistSubagentRun({
          db,
          scope: { tenantId: session.tenantId, userId: session.userId, conversationId },
          runId: subSessionId,
          agent: subagentType,
          runMode: 'foreground',
          task: input.task,
          status: 'completed',
          result: answer,
          messages: [...subagentMessages, { role: 'assistant', content: answer }],
          toolCount
        })
        // 阶段 36 修复：普通子 Agent 成功结果同样回传 token 用量，供主循环汇总计量
        return {
          ok: true,
          result: answer,
          sessionId: persistedSessionId,
          tokenUsage: { promptTokens: subPromptTokens, completionTokens: subCompletionTokens }
        }
      } finally {
        // 无论成功失败都清理隔离目录，避免磁盘残留
        cleanupSubagentWorktree(isolatedWorkspace?.worktreeDir)
      }
    }
    // 注册子 Agent 工具（规划/问答模式会被模式注册表过滤掉）；存在写子 Agent 定义时使用更长的写任务超时
    const hasWriteSubagent = subagentDefinitions.some((item) => item.mode === 'write')
    registry.register(
      createSubagentTool(runSubagent, {
        timeoutMs: hasWriteSubagent ? AGENT_RUNTIME_LIMITS.subagentWriteTimeoutMs : AGENT_RUNTIME_LIMITS.subagentTimeoutMs
      })
    )
    // 阶段 14B：注册并行只读子 Agent 工具，支持并发调研多个独立子问题
    registry.register(createSubagentParallelTool(runSubagent))
    // 阶段 20B：注册后台子 Agent 派发工具（对齐 Claude Code background subagents）
    registry.register(
      createSubagentBackgroundTool(async ({ task, context, agent }) => {
        // 后台执行函数复用 runSubagent，但固定 parallel 语义（不弹交互确认）并传入独立取消信号
        return dispatchBackgroundSubagent(
          db,
          {
            scope: { tenantId: session.tenantId, userId: session.userId, conversationId },
            task,
            context,
            agent,
            // 阶段 20G：把主 Trace 上下文传给后台任务，收尾落库时用 parent_trace_id 关联全链路
            parentTrace: traceRecorder ? { traceId: traceRecorder.traceId, spanId: traceRecorder.rootSpanId } : undefined
          },
          async (runInput) => {
            // 写子 Agent 需要合并审批，后台无交互通道，V1 拒绝后台化
            if (runInput.agent) {
              const backgroundDef = findSubagentConfig(db, currentScope, runInput.agent)
              if (backgroundDef && backgroundDef.mode === 'write') {
                return { ok: false, error: `写子 Agent「${runInput.agent}」不支持后台运行（改动需合并审批），请改用 subagent_run 前台执行` }
              }
            }
            // 复用前台运行器执行；sessionId 为后台任务记录 ID（新任务无历史）
            const outcome = await runSubagent({
              task: runInput.task,
              context: runInput.context,
              agent: runInput.agent,
              signal: runInput.signal,
              parallel: true,
              sessionId: runInput.sessionId
            })
            // 回读落库记录以携带消息历史与工具计数
            const record = getSubagentRun(db, { tenantId: session.tenantId, userId: session.userId, conversationId }, runInput.sessionId)
            return {
              ok: outcome.ok,
              result: outcome.result,
              error: outcome.error,
              messages: record?.messages ?? [],
              toolCount: record?.toolCount ?? 0
            }
          }
        )
      })
    )
    // 阶段 20B：注册后台子 Agent 状态查询工具
    registry.register(
      createSubagentBackgroundStatusTool(async ({ runIds = [] }) => {
        // 查询作用域
        const queryScope = { tenantId: session.tenantId, userId: session.userId, conversationId }
        // 指定 ID 时逐个查询；未指定返回本会话全部后台任务
        const records = runIds.length
          ? runIds.map((id) => getSubagentRun(db, queryScope, id)).filter((item): item is NonNullable<typeof item> => item !== null)
          : listSubagentRuns(db, queryScope, { limit: 20 }).filter((item) => item.runMode === 'background')
        // 映射状态视图（终态才返回结论）
        return records.map((record) => ({
          runId: record.id,
          agent: record.agent,
          task: record.taskSummary,
          status: record.status,
          result: record.status === 'completed' || record.status === 'failed' ? record.result : ''
        }))
      })
    )
    // 阶段 33：主对话 Lead 模式下注册多智能体路由/专家协作工具（专家会话内不注册）
    // 当前可自动召回的专家卡片（仅无绑定专家且开启自动路由时生效）
    const routableCards = !agentConfig && multiAgentSettings.enabled && multiAgentSettings.mode !== 'manual'
      ? listRoutableCards(specialistEntries)
      : []
    // Lead 模式且存在可委派专家时挂载专家工具
    if (!agentConfig && multiAgentSettings.enabled && multiAgentSettings.mode !== 'manual' && routableCards.length > 0) {
      // 委派运行时：单轮预算/深度/超时/审计统一由运行时管理
      const delegationRuntime = new DelegationRuntime({
        db,
        scope: sessionScope,
        conversationId,
        settings: multiAgentSettings,
        entries: specialistEntries,
        // 委派执行复用 runSubagent 隔离专家上下文与工具白名单，并透传活动心跳用于长任务看门狗
        runner: async (req) => {
          const outcome = await runSubagent({
            task: req.task,
            context: req.context,
            signal: req.signal,
            parallel: true,
            specialistId: req.agentId,
            onProgress: req.onProgress
          })
          return {
            ok: outcome.ok,
            result: outcome.result,
            error: outcome.error,
            ...(outcome.partialResult ? { partialResult: outcome.partialResult } : {}),
            tokenUsage: outcome.tokenUsage
          }
        },
        signal: controller.signal,
        // 阶段 63：主模型真正发起委派时写 tool_delegate 路由审计（替代预路由分类审计）
        onDelegation: ({ delegationId, agentId, agentName, task }) => {
          try {
            // 写入委派审计记录
            insertRouteDecision(db, sessionScope, {
              conversationId,
              messageId: currentMessageId || savedUserMessageId,
              decision: 'delegate',
              agentId,
              mode: routeModeSnapshot,
              confidence: 1,
              margin: 1,
              reason: `主模型自主委派专家「${agentName}」：${task}`,
              routerKind: 'tool_delegate',
              candidates: [],
              latencyMs: 0,
              promptTokens: 0,
              completionTokens: 0
            })
          } catch {
            // 审计失败不影响委派执行
          }
          // 保留 delegationId 便于日志排查（当前仅审计落库）
          void delegationId
        },
        // 事件同时写入本轮运行事件序列并推送给渲染层
        emit: (evt) => {
          try {
            runEvents.push(evt)
          } catch {
            // runEvents 尚未初始化时忽略
          }
          event.sender.send('agent:event', { ...evt, conversationId })
        }
      })
      // 注册专家委派/并行/主动接管/检索工具
      const specialistTools = createSpecialistTools({
        cards: routableCards,
        runtime: delegationRuntime,
        // 外层工具契约超时 = 单次委派最长时长 + 30 秒宽限，避免短超时提前砍断数小时长任务专家
        timeoutMs: multiAgentSettings.delegationMaxDurationMs + 30_000,
        // 主动接管工具：资格校验 + 持久化绑定 + 审计 + 事件
        requestHandoff: async (agentId, reason) => {
          // 智能模式下才允许对话中自动接管
          if (multiAgentSettings.mode !== 'smart') {
            return { ok: false, message: '当前路由模式不允许自动接管，只能委派或在下一轮切换' }
          }
          // 只允许 auto 策略专家接管
          const card = routableCards.find((item) => item.id === agentId)
          if (!card || card.handoffPolicy !== 'auto') {
            return { ok: false, message: '该专家当前设置为仅可委派，不能直接接管会话' }
          }
          // 校验本地配置仍存在且未关闭自动路由
          let handoffConfig = getAgentConfig(db, sessionScope, agentId)
          if (!handoffConfig || handoffConfig.routingEnabled === false) {
            return { ok: false, message: '该专家不存在或已关闭自动路由，无法接管' }
          }
          // 官方专家先做云端同步与订阅校验
          if (handoffConfig.source === 'official' && handoffConfig.cloudAgentId) {
            const synced = await syncOfficialAgentRuntime(db, sessionScope, handoffConfig.cloudAgentId)
            if (!synced.ok) return { ok: false, message: synced.message }
            if (synced.local) handoffConfig = synced.local
          }
          // 持久化自动绑定（下一轮由专家接管）
          setConversationAgent(db, session.tenantId, session.userId, conversationId, handoffConfig.id, {
            source: 'auto',
            reason
          })
          // 写路由审计
          try {
            insertRouteDecision(db, sessionScope, {
              conversationId,
              messageId: currentMessageId || savedUserMessageId,
              decision: 'handoff',
              agentId: handoffConfig.id,
              mode: routeModeSnapshot,
              confidence: 1,
              margin: 1,
              reason,
              routerKind: 'tool_handoff',
              candidates: []
            })
          } catch {
            // 审计失败不影响接管
          }
          // 通知渲染层条带切换为自动匹配
          const handoffEvent: ChatAgentEvent = {
            type: 'handoff',
            agentId: handoffConfig.id,
            agentName: handoffConfig.name,
            source: 'auto',
            reason
          }
          try {
            runEvents.push(handoffEvent)
          } catch {
            // 忽略
          }
          event.sender.send('agent:event', { ...handoffEvent, conversationId })
          return {
            ok: true,
            message: `已把当前会话切换给「${handoffConfig.name}」，下一轮消息由该专家接管；请向用户简要说明切换原因并总结当前进展。`
          }
        }
      })
      // 逐个注册到当前 Agent 工具注册表
      for (const tool of specialistTools) registry.register(tool)
    }
    // 阶段 29：按用户输入策略先过滤注册表，被禁工具不注入 schema；随后按工作模式过滤（ask 无工具 / plan 仅只读 / craft 全部）
    const policyRegistry = new ToolRegistry()
    // 逐个检查工具是否违反用户禁令
    for (const tool of registry.list()) {
      // policyViolation 返回 null 表示允许
      if (!policyViolation(tool.name, inputPolicy)) policyRegistry.register(tool)
    }
    // 阶段 7 + 29：先策略过滤再按工作模式过滤
    const modeRegistry = createModeRegistry(policyRegistry, agentMode)
    // 找到最后一条用户消息在数组中的下标（没有则为 -1）
    const lastUserIndex = (() => {
      // 从后往前找 user 消息
      for (let index = payload.messages.length - 1; index >= 0; index -= 1) {
        if (payload.messages[index].role === 'user') return index
      }
      return -1
    })()
    // 最后一条用户消息本轮实际落盘的图片先读成视觉输入（其余历史用户消息按各自附件读取）
    const lastUserImages =
      lastUserIndex >= 0 && payload.messages[lastUserIndex]?.role === 'user'
        ? loadImageAttachments(workspaceRoot, savedAttachments)
        : []
    // 记录最后一条用户消息实际作为视觉输入加载的图片名，用于附件说明区分“已视觉输入”与“仅落盘”
    const visualImageNames = new Set(lastUserImages.map((image) => image.name))
    // 阶段 14A：先由主进程预解析本轮上传的 PDF/Office 文档，避免模型临时写脚本解析
    const documentContext = await extractAttachmentDocuments(workspaceRoot, savedAttachments)
    // 当前轮附件说明：图片视觉输入 + 未解析附件路径 + 已解析文档正文
    const attachmentNote = buildAttachmentContext(savedAttachments, visualImageNames, documentContext.context)
    // 逐条映射为运行时消息：文本 + 可选的视觉图片
    const messages: AgentMessage[] = payload.messages.map((item, index) => {
      // 是否最后一条用户消息
      const isLastUser = index === lastUserIndex
      // 最后一条用户消息复用刚落盘的视觉图片；历史用户消息读取渲染层回传的已落库附件
      const images =
        item.role !== 'user'
          ? []
          : isLastUser
            ? lastUserImages
            : Array.isArray(item.attachments)
              ? loadImageAttachments(workspaceRoot, item.attachments)
              : []
      // 仅最后一条用户消息追加附件说明，其余消息保持原文
      const content = isLastUser && attachmentNote ? `${item.content}${attachmentNote}` : item.content
      // 有图片时附带视觉输入，否则保持普通文本消息
      return images.length > 0
        ? { role: item.role, content, images }
        : { role: item.role, content }
    })
    // 阶段 13 补强八：沿用前面解析出的模型窗口、历史预算与压缩方式，不再重复计算
    // 关闭自动压缩时已经提前校验不会超预算，这里原样透传全部历史
    // 智能摘要与快速裁剪都在历史达到预算 80% 时触发，给系统提示词、工具输出和回复留余量
    const compaction =
      compressionMode === 'off'
        ? { messages, summary: '', compacted: false, droppedCount: 0, droppedMessages: [], estimatedTokens: 0 }
        : compactMessages(messages, {
            maxTokens: Math.max(1000, Math.floor(messageBudget * CONTEXT_COMPACTION_TRIGGER_RATIO))
          })
    // 阶段 20B：后台子 Agent 完成结论一次性注入——在历史压缩前取出，作为系统消息拼进本轮上下文
    let backgroundResultsPrompt = ''
    try {
      // 取出本会话已完成且未消费的后台结论并标记已消费（每条截断到共享配置上限）
      const backgroundResults = consumeBackgroundResults(db, {
        tenantId: session.tenantId,
        userId: session.userId,
        conversationId
      })
      // 有结论时拼成系统消息
      if (backgroundResults.length > 0) {
        backgroundResultsPrompt = [
          '【后台子 Agent 已完成，结论如下】',
          ...backgroundResults.map((text, index) => `任务 ${index + 1}：${text}`),
          '请把上述结论结合当前对话回答用户；若用户没有追问相关话题，简要提及后台任务已完成即可。'
        ].join('\n')
      }
    } catch {
      // 注入失败不阻塞主对话
    }
    // 本轮真正传给模型的最近消息
    const runtimeMessages = compaction.messages
    // 摘要正文先使用本地提取式摘要，智能摘要成功后再替换
    let compactionSummary = compaction.summary
    // 智能摘要：按会话缓存旧摘要，只增量压缩新掉出的早期消息；失败或超时自动回退本地摘要
    if (compressionMode === 'smart' && compaction.compacted && compaction.droppedMessages.length > 0) {
      try {
        // 读取当前会话已缓存的摘要，未压缩过时为 null
        const cached = getConversationSummary(db, currentScope, conversationId)
        // 当前被裁剪掉的消息总数（从最早消息开始）
        const droppedCount = compaction.droppedMessages.length
        // 命中同一裁剪边界时直接复用缓存摘要，避免每轮重复调用模型
        if (cached && cached.summarizedCount === droppedCount && cached.summary.trim()) {
          compactionSummary = cached.summary.trim()
        } else {
          // 旧缓存仍然有效且被裁剪范围扩大时做增量合并
          const canExtend = Boolean(cached && cached.summarizedCount > 0 && cached.summarizedCount < droppedCount)
          // 之前已总结的旧摘要
          const previousSummary = canExtend && cached ? cached.summary : ''
          // 本次新增需要压缩的早期消息
          const newlyDropped =
            canExtend && cached ? compaction.droppedMessages.slice(cached.summarizedCount) : compaction.droppedMessages
          // 调用当前模型生成结构化摘要（内部带超时与取消信号）
          const generated = await generateConversationSummary(modelConfig, previousSummary, newlyDropped, controller.signal)
          // 成功时替换本地摘要并写回缓存
          if (generated) {
            compactionSummary = generated
            try {
              // 按会话保存摘要与已压缩消息数，下一轮可复用或增量更新
              saveConversationSummary(db, currentScope, conversationId, droppedCount, generated)
            } catch {
              // 缓存失败不影响本轮已生成的摘要使用
            }
          }
        }
      } catch {
        // 摘要缓存或生成异常时保持本地摘要，不阻塞对话
      }
    }
    // 早期对话摘要提示词段落（未压缩时为空串）
    const compactionPrompt = buildCompactionPrompt(compactionSummary)
    // 阶段 7：读取当前工作区根目录 AGENTS.md 作为项目规则（越界或不存在返回空）
    const projectRules = loadProjectRules(workspaceRoot)
    // 项目规则提示词段落
    const projectRulesPrompt = buildProjectRulesPrompt(projectRules)
    // 阶段 7：读取最近 20 条长期记忆并拼成系统提示词段落；阶段 17B 改为按当前问题语义召回 + 预算裁剪 + 访问强化
    let memoryPrompt = ''
    // 阶段 29：用户要求忽略长期记忆时不召回、不注入记忆段落
    if (!inputPolicy.memoryOff) {
      try {
        // 按账号 + 当前项目召回，自动去重项目覆盖账号级冲突，并只对实际注入项记使用
        const memoryItems = await recallMemoriesForPrompt(db, memoryScope, inputText, {
          limit: AGENT_RUNTIME_LIMITS.memoryPromptMaxItems,
          maxChars: AGENT_RUNTIME_LIMITS.memoryPromptMaxChars
        })
        // 拼成带长度上限的提示词段落
        memoryPrompt = buildMemoriesPrompt(memoryItems, AGENT_RUNTIME_LIMITS.memoryPromptMaxChars)
        // 阶段 32：记录本次会话提示词召回过的记忆引用，供对话摘要面板聚合
        try {
          // 按实际注入列表写入引用记录（同会话同记忆只保留首次引用）
          recordConversationMemoryRefs(
            db,
            memoryScope,
            conversationId,
            memoryItems.map((item) => item.id),
            'recall'
          )
        } catch {
          // 引用记录失败不影响已生成的记忆提示词
        }
      } catch {
        // 记忆读取失败不影响普通对话
        memoryPrompt = ''
      }
    }
    // 读取当前账号已启用 Skill 摘要，注入系统提示词；正文由 load_skill 按需读取
    let skillSummaries: string[] = []
    try {
      // 只包含当前用户已启用 Skill；阶段 63：通用助手按自身 Skill 白名单过滤（禁用全部时为空），绑定智能体按各自白名单过滤
      skillSummaries = generalSkillsDisabled ? [] : buildSkillSummaries(db, currentScope, isGeneralLead ? generalSkillWhitelist : agentConfig?.skills)
    } catch {
      // Skill 摘要读取失败按空列表处理
      skillSummaries = []
    }
    // 阶段 21I：用户消息里斜杠点名的技能直接预注入 SKILL.md 全文，省去 load_skill 往返
    let invokedSkillBlocks: string[] = []
    try {
      // 提取 /技能名 并加载命中技能正文；未点名、未启用或通用助手禁用全部 Skill 时返回空
      invokedSkillBlocks = generalSkillsDisabled ? [] : await buildInvokedSkillsPrompt(db, currentScope, inputText, isGeneralLead ? generalSkillWhitelist : agentConfig?.skills)
    } catch {
      // 预注入失败不阻塞对话，模型仍可走 load_skill 工具
      invokedSkillBlocks = []
    }
    // 自定义智能体提示词段落：名称 + 描述 + 用户配置的系统提示词；阶段 63：通用助手支持叠加自己的额外系统提示词
    const generalPromptBlock =
      isGeneralLead && generalAgentConfig.additionalSystemPrompt.trim()
        ? [`【通用助手自定义设定】`, generalAgentConfig.additionalSystemPrompt.trim()].join('\n')
        : ''
    // 自定义智能体提示词段落：名称 + 描述 + 用户配置的系统提示词
    const agentPromptBlock = agentConfig
      ? [
          `【当前智能体】${agentConfig.name}`,
          agentConfig.description ? `智能体描述：${agentConfig.description}` : '',
          agentConfig.systemPrompt
        ]
          .filter(Boolean)
          .join('\n')
      : generalPromptBlock
    // 阶段 33：Lead 专用专家协作准则与专家卡片清单（绑定专家或关闭/手动模式时不注入）
    const leadSpecialistBlock = isGeneralLead && multiAgentSettings.enabled && multiAgentSettings.mode !== 'manual' && routableCards.length > 0
      ? buildLeadSpecialistPrompt({
          cards: routableCards,
          // 阶段 63：模型主导模式不再有预路由决策
          decision: null,
          inlineCardLimit: multiAgentSettings.inlineCardLimit,
          mode: multiAgentSettings.mode,
          // 阶段 63：通用助手「专家优先」开关控制强制/建议语气，默认强制
          expertFirst: generalAgentConfig.expertFirst
        })
      : ''
    // 阶段 16D：自定义子 Agent 列表提示词，让模型知道可用的 agent 名称与只读/可写类型
    const subagentPromptBlock = buildSubagentDefinitionsPrompt(subagentDefinitions)
    // 阶段 21S：按当前模型能力选择提示词档位（本地 ≤8B 走 compact，云端走 full）
    const promptTier = resolvePromptModelTier({
      provider: runtimeProvider,
      modelId: secret.profile.modelId,
      baseUrl: runtimeBaseUrl
    })
    // 构造系统提示词（稳定前缀：核心规则+角色+工作区+项目规则；动态后缀由 buildSystemPrompt 分层追加）
    const systemPrompt = buildSystemPrompt({
      agentSystemPrompt: [
        // 阶段 63：按本轮实际暴露的工具动态拼装提示词，未装配的平台管理工具不再注入对应规则
        buildDefaultAgentPromptForTools(promptTier, {
          toolNames: modeRegistry.list().map((tool) => tool.name),
          hasMcpTools
        }),
        // 自定义智能体额外提示词紧跟默认提示词之后，确保角色设定优先级更高
        agentPromptBlock,
        // 阶段 33：Lead 的专家协作准则与可委派专家清单
        leadSpecialistBlock,
        // 自定义子 Agent 名称清单与调用说明
        subagentPromptBlock,
        `当前会话工作区根目录：${workspaceRoot}\n本地文件与命令工具默认在该目录内执行；当前权限模式：${PERMISSION_MODE_GUIDES[permissionMode]}。`,
        AGENT_MODE_GUIDES[agentMode],
        projectRulesPrompt
      ]
        .filter(Boolean)
        .join('\n\n'),
      skillSummaries,
      // 阶段 21I：斜杠点名技能的全文注入块
      invokedSkillBlocks,
      // 阶段 21S：动态内容移到稳定前缀之后，保证 prompt cache 前缀稳定
      memoryContext: memoryPrompt,
      // 阶段 20B：后台子 Agent 完成结论（无未消费结论时为空）
      backgroundContext: backgroundResultsPrompt,
      // 早期对话压缩摘要
      compactionContext: compactionPrompt,
      messages: runtimeMessages,
      // 首轮系统提示词不嵌待办，待办在所有步骤前通过 beforeStepContext 动态注入
      todoContext: ''
    })
    // 当前助手消息 ID，onToolCall 落库时带上（阶段 22：运行中引导注入后会滚动到续写分段的新 ID）
    let currentMessageId = ''
    // 本轮开始时间（毫秒）与 ISO 文本（整轮 Trace 耗时基准）
    let runStartedMs = Date.now()
    let runStartedIso = new Date(runStartedMs).toISOString()
    // 阶段 22：当前助手分段开始时间（每段 agent_runs 记录独立耗时，引导注入后重置）
    let segmentStartedMs = runStartedMs
    let segmentStartedIso = runStartedIso
    // 本轮结构化事件（不含 token 增量），用于落库还原执行链
    let runEvents: ChatAgentEvent[] = []
    // 本轮状态
    let runStatus: AgentRunStatusKind = 'running'
    // 本轮是否已写入终态，避免 finally 覆盖
    let runFinalized = false
    // 阶段 18B：本轮 Trace 采集器（start 事件拿到 messageId 后创建）
    let traceRecorder: TraceRecorder | null = null
    // 阶段 18B：工具调用 callId → tool span ID，用于补齐工具执行耗时与结果状态
    const traceToolSpans = new Map<string, string>()
    // 阶段 18B：权限请求 callId → permission span ID，用于统计等待用户确认耗时
    const tracePermissionSpans = new Map<string, string>()
    // 阶段 18B：把当前 Trace 快照写入本地库（异常不影响对话）；
    // 阶段 20G：exportToOtlp 为 true 时同时推送外部采集器（fire-and-forget）
    const persistTrace = (exportToOtlp = false): void => {
      // 没有采集器或还没有消息 ID 时跳过
      if (!traceRecorder || !currentMessageId) return
      try {
        // 取快照
        const snapshot = traceRecorder.snapshot()
        // 落库（仓储内部强制 tenant_id + user_id 隔离）
        saveAgentTrace(db, currentScope, snapshot)
        // 按需推送 OTLP（不 await，避免阻塞主循环）
        if (exportToOtlp) void publishTraceToOtlpHttp(snapshot)
      } catch {
        // Trace 落库失败不影响对话
      }
    }
    // 落库一轮运行记录
    const persistRun = (status: AgentRunStatusKind, durationMs: number): void => {
      // 没有消息 ID 不写
      if (!currentMessageId) return
      // 写入/更新 agent_runs
      try {
        saveAgentRun(db, currentScope, {
          messageId: currentMessageId,
          conversationId,
          status,
          // 阶段 22：每段助手消息用自己分段的开始时间与耗时，避免引导分段后复用整轮起始时间
          startedAt: segmentStartedIso,
          durationMs,
          events: runEvents
        })
      } catch {
        // 运行记录落库失败不影响对话
      }
    }
    // 阶段 7/16C：生命周期钩子管理器已在权限门控前创建，这里沿用同一实例
    // 阶段 7：权限门控注入细粒度规则；普通工具选「始终允许」时回调落库
    const permissionGate = new DefaultPermissionGate({
      sandbox,
      mode: permissionMode,
      rules: gateRules,
      onRuleSave: (rule) => {
        try {
          // 把规则写入当前账号本地库
          addPermissionRule(db, currentScope, rule)
        } catch {
          // 规则落库失败不影响本次放行
        }
      }
    })
    // 阶段 20G：Trace 采集器提前到执行器创建前初始化（消息 ID 待 start 事件补写），
    // 使模型请求与工具执行在首轮就能拿到 trace_id/span_id 做 W3C 传播
    traceRecorder = new TraceRecorder({
      tenantId: session.tenantId,
      userId: session.userId,
      conversationId,
      messageId: '',
      agentId: agentConfig?.id || 'default',
      modelId: secret.profile.modelId,
      startedAt: runStartedMs
    })
    // 本轮 Trace 上下文（供执行器注入模型请求头）
    const runTraceContext = { traceId: traceRecorder.traceId, spanId: traceRecorder.rootSpanId }
    // 创建执行器：注入按模式过滤后的工具注册表、权限门控、钩子、确认通道与审计回调
    const runtime = new AiSdkRuntime(modelConfig, effort, {
      // 阶段 20G：透传本轮 Trace 上下文，注入模型请求 traceparent 头
      traceContext: runTraceContext,
      // 阶段 22：主循环在安全边界调用它取走当前待注入的运行中用户引导（FIFO）
      takePendingSteering: () => steeringQueue.drain(),
      // 阶段 29：透传本轮用户输入策略，由主循环执行层硬拦截与输出契约校验
      inputPolicy,
      // 阶段 37：透传当前工作模式，主循环据此解析默认联网搜索预算
      agentMode,
      // 阶段 37：透传当前智能体配置声明的搜索次数上限（null 表示跟随工作模式默认）
      searchMaxCalls: agentConfig?.searchMaxCalls ?? null,
      // 阶段 15C：透传当前模型历史预算与压缩方式，让主循环在运行中按预算动态压缩历史
      contextTokenBudget: messageBudget,
      // 阶段 21V：透传模型原生窗口，供 full 模型按工具 schema 占比决定是否延迟加载；null 转为可选参数的 undefined
      modelContextWindowTokens: contextWindow ?? undefined,
      // 用户关闭自动压缩时主循环也不做运行中压缩
      compressionMode,
      // 阶段 15C：语义收敛检查回调，有未完成待办时不允许模型直接收尾成功
      hasUnfinishedTodos: () => hasUnfinishedTodos(db, todoScope),
      // 备用模型：主模型重试耗尽后自动切换
      fallbackModelConfigs,
      // 主模型请求失败自动重试 2 次（仅对网络/限流/5xx 等可重试错误生效）
      modelRetries: 2,
      // 按工作模式过滤后的工具表（ask 空表 / plan 只读 / craft 全部）
      registry: modeRegistry,
      // 权限门控（带细粒度规则与始终允许落库）
      permissionGate,
      // 生命周期钩子
      hooks,
      // 阶段 16C：把工作区根目录透传给生命周期 Hook，作为子进程 cwd 与载荷字段
      workspaceRoot,
      // 阶段 14C：透传断点续跑消息与步数，并保存每轮工具结束后的新检查点
      resumeMessages: checkpoint?.messages,
      // 续跑起始轮次
      resumeStep: checkpoint?.step,
      // 每轮工具完成后落库，供再次中断继续
      onCheckpoint: (state) => {
        // 保存到当前租户本地库
        saveAgentCheckpoint(db, sessionScope, {
          // 当前会话
          conversationId,
          // 运行标识复用助手消息 ID
          runId: currentMessageId || '',
          // 助手消息 ID
          messageId: currentMessageId || '',
          // 已完成步数
          step: state.step,
          // 下一轮完整消息
          messages: state.messages
        })
      },
      // 正常完成后清理检查点
      onCheckpointClear: () => clearAgentCheckpoint(db, sessionScope, conversationId),
      // 自定义智能体配置了采样温度时透传给模型
      // 阶段 63：通用助手可单独配置温度，未配置时沿用运行时默认值
      temperature: agentConfig?.temperature ?? (isGeneralLead ? generalAgentConfig.temperature ?? undefined : undefined),
      systemPrompt,
      // 每步模型调用前注入北京时间与当前会话未完成待办清单，避免模型猜日期或跨零点失效
      beforeStepContext: () =>
        buildSystemPrompt({
          agentSystemPrompt: '',
          skillSummaries: [],
          messages: [],
          timeContext: buildCurrentTimePrompt(),
          todoContext: buildTodoPromptContext(db, todoScope)
        }),
      confirmPermission: (request) =>
        new Promise<PermissionResponse>((resolve) => {
          // 权限确认等待超时取集中配置，避免对话永久挂起
          const timer = setTimeout(() => {
            pendingPermissions.delete(request.callId)
            resolve('deny')
          }, AGENT_RUNTIME_LIMITS.permissionTimeoutMs)
          // 登记待确认请求，等待渲染层响应
          pendingPermissions.set(request.callId, {
            userId: session.userId,
            tenantId: session.tenantId,
            conversationId,
            resolve: (response) => {
              clearTimeout(timer)
              resolve(response)
            }
          })
        }),
      onToolCall: (record) => {
        // 把每次工具调用写入本地审计表
        try {
          addToolCall(
            db,
            { tenantId: session.tenantId, userId: session.userId },
            {
              conversationId,
              messageId: currentMessageId,
              callId: record.callId,
              toolName: record.toolName,
              serverId: record.serverId,
              args: record.args,
              result: record.result,
              ok: record.ok,
              durationMs: record.durationMs
            }
          )
        } catch {
          // 审计落库失败不影响对话
        }
      },
      // 阶段 21V：把每步动态工具路由决策写入 Trace，便于对比候选数、激活数和 schema token
      onToolRoute: (route) => {
        // Trace 采集器未初始化时跳过
        if (!traceRecorder) return
        try {
          // 路由是主循环内的瞬时决策，用即时 tool span 记录，不伪造工具执行耗时
          traceRecorder.addInstantSpan({
            name: 'tool.route',
            kind: 'tool',
            attributes: {
              step: route.step, // 模型步数
              enabled: route.enabled, // 本步是否动态选择
              policyReason: route.policyReason, // 启动策略原因
              routeReason: route.routeReason, // 本步路由原因
              queryChars: route.queryChars, // 只记录问题长度，不记录原文
              candidateCount: route.candidateCount, // 候选工具总数
              activeCount: route.activeCount, // 实际注入工具数
              deferredCount: route.deferredCount, // 延迟工具数
              activeSchemaTokens: route.activeSchemaTokens, // 实际 schema token
              fullSchemaTokens: route.fullSchemaTokens, // 全量 schema token
              matchedGroups: route.matchedGroups.join(','), // 命中工具组
              forcedTools: route.forcedToolNames.join(','), // 强制保留工具
              pinnedTools: route.pinnedToolNames.join(','), // 显式/恢复 pin 工具
              historyTools: route.historyToolNames.join(','), // 历史消息仍引用工具
              recentTools: route.recentToolNames.join(','), // 近期轨迹工具
              topScores: JSON.stringify(route.topScores) // 少量相关性分数
            }
          })
        } catch {
          // Trace 写入失败不能影响 Agent 主循环
        }
      },
      // 阶段 18B：记录每次模型请求尝试的 Span（含重试与备用模型切换）
      onModelAttempt: (record) => {
        // 没有采集器时跳过
        if (!traceRecorder) return
        try {
          // 按真实开始/结束时间记一个子 span（默认挂到根 span）
          const spanId = traceRecorder.startSpan({
            name: 'model.generate',
            kind: 'model',
            startedAt: record.startedAt,
            attributes: {
              step: record.step,
              attempt: record.attempt,
              candidateIndex: record.candidateIndex,
              modelId: record.modelId
            }
          })
          // 结束 span 并写入状态与耗时
          traceRecorder.endSpan(spanId, {
            status: record.ok ? 'ok' : 'error',
            endedAt: record.startedAt + record.durationMs,
            attributes: { durationMs: record.durationMs },
            error: record.error
          })
        } catch {
          // Trace 采集异常不影响模型调用
        }
      },
      // 阶段 18B：记录上下文压缩 Span（微压缩/摘要压缩）
      onContextCompacted: (info) => {
        // 没有采集器时跳过
        if (!traceRecorder) return
        try {
          // 用结束时间反推开始时间，得到真实压缩耗时
          const durationMs = Math.max(0, info.durationMs ?? 0)
          const endedAt = Date.now()
          const spanId = traceRecorder.startSpan({
            name: info.stage === 'micro' ? 'context.micro_compact' : 'context.summarize',
            kind: 'compaction',
            startedAt: endedAt - durationMs,
            attributes: {
              reason: info.reason,
              stage: info.stage ?? 'summary',
              droppedCount: info.droppedCount,
              estimatedTokens: info.estimatedTokens
            }
          })
          // 立即结束 span
          traceRecorder.endSpan(spanId, { status: 'ok', endedAt })
        } catch {
          // Trace 采集异常不影响上下文压缩
        }
      }
    })
    // 阶段 25：一次用户请求对应一个计次任务，整轮（含运行中引导续写）共用同一个任务 ID
    const subscriptionTask = createTaskUsageSession(session.tenantId, session.userId)
    // 后台跑流式，把事件桥接给渲染层
    void (async () => {
      // 累积当前助手分段的正文，分段结束时整段落库（含出错提示，和界面展示一致）
      let assistantText = ''
      // 阶段 22：累积整轮运行的全部助手正文（跨引导分段），用于用量估算、Trace 与记忆维护
      let runAssistantText = ''
      // 是否已落库，避免 done 事件前落一次、finally 又落一次
      let assistantSaved = false
      // 调用开始时间，用于统计耗时与用量上报
      const startedAt = Date.now()
      // 是否正常收到 done 事件
      let finished = false
      // AI SDK 返回的真实 token 用量（可能缺失）
      let finalUsage: TokenUsage | undefined
      // 幂等落库助手消息：结束事件发出前调用，保证渲染层刷新列表时能读到最新条数
      const persistAssistant = (): void => {
        // 已落库或没有内容就跳过
        if (assistantSaved || !assistantText) return
        // 标记已落库
        assistantSaved = true
        try {
          // 写入助手消息并刷新会话计数/更新时间（使用运行时 messageId 与 agent_runs 对齐）
          addMessage(db, {
            id: currentMessageId || undefined,
            conversationId,
            tenantId: session.tenantId,
            userId: session.userId,
            role: 'assistant',
            content: assistantText
          })
        } catch {
          // 落库失败不影响已推送给界面的内容
        }
      }
      try {
        // 阶段 25：绑定任务计次上下文，让 MCP / Skill 工具执行时能拿到当前 taskId
        await runWithTaskUsageSession(subscriptionTask, async () => {
        // 迭代执行器产出的事件
        for await (const agentEvent of runtime.run({
          // 使用当前登录会话的真实租户 ID，不再写死 demo
          tenantId: session.tenantId,
          // 使用当前登录会话的真实用户 ID
          userId: session.userId,
          // 对话 ID（新对话也已落库）
          conversationId,
          // 当前会话绑定的自定义智能体；未绑定时沿用默认智能体
          agentId: agentConfig?.id || 'default',
          // 压缩后的最近历史消息（超预算的早期内容已转入系统提示词摘要）
          messages: runtimeMessages,
          // 取消信号
          signal: controller.signal
        })) {
          // 记录助手消息 ID，供工具调用审计与运行记录关联
          if (agentEvent.type === 'start') {
            currentMessageId = agentEvent.messageId
            // 以事件携带的开始时间为准，保证主进程与渲染层计时一致
            if (agentEvent.startedAt) {
              runStartedIso = agentEvent.startedAt
              runStartedMs = Date.parse(agentEvent.startedAt) || Date.now()
            }
            // 阶段 22：首段分段的开始时间与整轮开始时间对齐
            segmentStartedMs = runStartedMs
            segmentStartedIso = runStartedIso
            runEvents.push(agentEvent)
            // 阶段 20G：采集器已提前创建，这里补写 start 事件携带的消息 ID
            traceRecorder?.setMessageId(currentMessageId)
            // 写入初始 running 状态，异常退出也能在列表看到
            persistTrace()
            persistRun('running', 0)
          } else if (agentEvent.type === 'token') {
            // token 事件累积当前分段正文（用于分段落库）
            assistantText += agentEvent.text
            // 阶段 22：同时累积整轮正文（用于整轮用量统计与记忆维护）
            runAssistantText += agentEvent.text
          } else if (agentEvent.type === 'steer_injected') {
            // 阶段 22：运行中用户引导已在主循环安全边界注入，按“分段持久化 + 通知渲染层分段渲染”处理：
            // 1) 收尾上一段助手消息（落库正文与运行记录，状态 completed）
            persistAssistant()
            persistRun('completed', Math.max(0, Date.now() - segmentStartedMs))
            // 2) 把引导文本作为普通用户消息落库，刷新后历史顺序与实时一致
            try {
              addMessage(db, {
                conversationId,
                tenantId: session.tenantId,
                userId: session.userId,
                role: 'user',
                content: agentEvent.text
              })
            } catch {
              // 引导消息落库失败不影响模型继续处理
            }
            // 3) 为续写段生成新的助手消息 ID 与分段开始时间
            const nextMessageId = randomUUID()
            const nextStartedMs = Date.now()
            const nextStartedIso = new Date(nextStartedMs).toISOString()
            // 滚动到续写分段
            currentMessageId = nextMessageId
            segmentStartedMs = nextStartedMs
            segmentStartedIso = nextStartedIso
            // 重置分段正文与落库标记（上一段已落库）
            assistantText = ''
            assistantSaved = false
            // 新分段重新进入 running 状态
            runStatus = 'running'
            // 4) 新分段构造 start 事件并写入 running 运行记录
            const segmentStartEvent: ChatAgentEvent = {
              type: 'start',
              messageId: nextMessageId,
              conversationId,
              startedAt: nextStartedIso
            }
            runEvents = [segmentStartEvent]
            persistRun('running', 0)
            // 5) 构造带续写段助手消息 ID 的增强事件，供渲染层拆分当前助手气泡
            const steerEvent: ChatAgentEvent = {
              ...agentEvent,
              assistantMessageId: nextMessageId,
              startedAt: nextStartedIso
            }
            runEvents.push(steerEvent)
            persistRun('running', 0)
            // 推送给渲染层并跳过后面的通用转发
            event.sender.send('agent:event', { ...steerEvent, conversationId })
            continue
          } else {
            // 阶段 34：终态事件在落库与推送前补齐展示元信息，保证实时消息与刷新后的历史消息读同一份数据
            if (agentEvent.type === 'done') {
              // 真实 usage 优先；流式未返回 usage 时按与用量日志一致的估算口径补齐（输入按本轮输入文本，输出按整轮助手正文）
              const promptTokens = Math.max(0, Math.round(agentEvent.usage?.promptTokens ?? estimateTokens(inputText)))
              // 输出 token 估算口径与 finally 中的用量记账保持一致
              const completionTokens = Math.max(0, Math.round(agentEvent.usage?.completionTokens ?? estimateTokens(runAssistantText)))
              // 阶段 35：上游返回的真实费用（美元）若存在则保留，用于聊天页显示“花了多少钱”
              const costUsd =
                typeof agentEvent.usage?.costUsd === 'number' && Number.isFinite(agentEvent.usage.costUsd) && agentEvent.usage.costUsd > 0
                  ? agentEvent.usage.costUsd
                  : undefined
              // 就地写回终态事件：runEvents 已持有同一引用，后续 persistRun 与推送都会带上
              agentEvent.usage = {
                promptTokens,
                completionTokens,
                totalTokens: promptTokens + completionTokens,
                // 有真实费用才带，没有时聊天页降级展示输入 / 输出 = 合计 token
                ...(costUsd !== undefined ? { costUsd } : {})
              }
              // 阶段 35：计费来源：cloud-gateway 为云栖官方云端网关（按平台 Token 额度扣减），其余为自有 Key / 本地模型
              agentEvent.billing = {
                source: secret.profile.provider === 'cloud-gateway' ? 'cloud-gateway' : 'byok',
                // 拿到真实费用时带出金额与币种（上游费用接口以美元计价）
                ...(costUsd !== undefined ? { cost: { amount: costUsd, currency: 'USD' } } : {})
              }
              // 阶段 41：官方云端网关以接口返回的真实费用为准；自有 Key / 中转站只返回 token，
              // 若用户为该模型配置了输入/输出单价，则按本轮 token 估算参考费用，仅供聊天悬停展示，不参与扣费
              if (agentEvent.billing.source === 'byok' && !agentEvent.billing.cost) {
                // 解析当前模型的单价配置
                const pricing = resolveModelTokenPricing(secret.profile)
                // 有可用单价才估算
                if (pricing) {
                  // 按输入 / 输出 token 折算
                  const estimated = estimateTokenCost(promptTokens, completionTokens, pricing)
                  // 算出结果才写入终态事件
                  if (estimated) agentEvent.billing.estimated = estimated
                }
              }
              // 模型名：优先真实模型 ID，缺失时回退配置展示名
              agentEvent.modelName = secret.profile.modelId || secret.profile.name
              // 完成时间：当前时刻 ISO，供消息底部展示“什么时候回答完”
              agentEvent.finishedAt = new Date().toISOString()
            } else if (agentEvent.type === 'error') {
              // 错误事件同样补齐模型名与结束时间，失败消息底部也能显示完成时刻
              agentEvent.modelName = secret.profile.modelId || secret.profile.name
              // 记录错误发生的时刻
              agentEvent.finishedAt = new Date().toISOString()
            }
            // 结构化事件（进度/推理/工具/权限/结束/错误）进入运行记录
            runEvents.push(agentEvent)
            // 结束事件：确定终态与总耗时
            if (agentEvent.type === 'done') {
              const duration = agentEvent.durationMs ?? Date.now() - runStartedMs
              runStatus = agentEvent.aborted ? 'aborted' : 'completed'
              runFinalized = true
              // 阶段 22：进入终态后立即关闭引导入口，后续引导请求由渲染层回退为下一轮普通发送
              streamEntry.acceptingSteering = false
              // 阶段 18B：结束 Trace 根 span（整轮耗时）
              traceRecorder?.finish(runStatus, {
                endedAt: Date.now(),
                attributes: { durationMs: duration }
              })
              // 阶段 22：当前分段的运行记录使用分段耗时；未发生引导分段时与整轮耗时基本一致
              persistRun(runStatus, Math.max(0, Date.now() - segmentStartedMs))
            } else if (agentEvent.type === 'error') {
              runStatus = 'error'
              runFinalized = true
              // 阶段 22：进入终态后立即关闭引导入口，后续引导请求由渲染层回退为下一轮普通发送
              streamEntry.acceptingSteering = false
              // 阶段 18B：记录错误 Trace
              traceRecorder?.finish('error', { endedAt: Date.now(), error: agentEvent.message })
              // 阶段 22：错误归属当前分段，耗时按分段计算
              persistRun('error', Math.max(0, Date.now() - segmentStartedMs))
              // 和界面展示保持同一格式，刷新后内容一致；已有正文就换行分隔
              assistantText += assistantText
                ? `\n\n[调用失败] ${agentEvent.message}`
                : `[调用失败] ${agentEvent.message}`
              // 阶段 22：整轮正文同样拼上错误提示，供用量估算与保存前统计使用
              runAssistantText += runAssistantText
                ? `\n\n[调用失败] ${agentEvent.message}`
                : `[调用失败] ${agentEvent.message}`
              // 错误也是终态，发出前先落库
              persistAssistant()
            } else if (
              agentEvent.type === 'progress' ||
              agentEvent.type === 'plan' ||
              agentEvent.type === 'tool_call' ||
              agentEvent.type === 'tool_result' ||
              agentEvent.type === 'permission_request'
            ) {
              // 阶段 18B：工具调用开始 → 开启 tool span（覆盖执行与权限等待全过程）
              if (traceRecorder && agentEvent.type === 'tool_call') {
                const spanId = traceRecorder.startSpan({
                  name: `tool.${agentEvent.toolName}`,
                  kind: 'tool',
                  attributes: {
                    callId: agentEvent.callId,
                    toolName: agentEvent.toolName,
                    args: agentEvent.args
                  }
                })
                // 记录 callId 对应 span
                if (spanId) traceToolSpans.set(agentEvent.callId, spanId)
              }
              // 阶段 18B：权限请求 → 开启 permission span，等待用户确认
              if (traceRecorder && agentEvent.type === 'permission_request') {
                const spanId = traceRecorder.startSpan({
                  name: `permission.${agentEvent.toolName}`,
                  kind: 'permission',
                  // 权限等待属于对应工具调用耗时的一部分，挂在 tool span 下便于看真实瓶颈
                  parentSpanId: traceToolSpans.get(agentEvent.callId),
                  attributes: {
                    callId: agentEvent.callId,
                    toolName: agentEvent.toolName,
                    permissionKind: agentEvent.kind ?? 'tool',
                    hasTargetPath: Boolean(agentEvent.targetPath)
                  }
                })
                // 记录 callId 对应 span
                if (spanId) tracePermissionSpans.set(agentEvent.callId, spanId)
              }
              // 阶段 18B：工具结束 → 结束 tool span 与 permission span
              if (traceRecorder && agentEvent.type === 'tool_result') {
                const toolSpanId = traceToolSpans.get(agentEvent.callId)
                if (toolSpanId) {
                  traceRecorder.endSpan(toolSpanId, {
                    status: agentEvent.ok ? 'ok' : 'error',
                    attributes: {
                      ok: agentEvent.ok,
                      durationMs: agentEvent.durationMs ?? 0
                    },
                    error: agentEvent.ok ? undefined : `工具执行失败：${agentEvent.toolName}`
                  })
                  traceToolSpans.delete(agentEvent.callId)
                }
                const permissionSpanId = tracePermissionSpans.get(agentEvent.callId)
                if (permissionSpanId) {
                  traceRecorder.endSpan(permissionSpanId, {
                    status: agentEvent.ok ? 'ok' : 'error'
                  })
                  tracePermissionSpans.delete(agentEvent.callId)
                }
              }
              // 结构性节点即时落库，推理增量不单独刷盘（随下一节点或 finally 保存）
              persistRun(runStatus, 0)
            }
          }
          if (agentEvent.type === 'done') {
            // 正常结束：先落库再通知界面，渲染层收到 done 刷新列表即可看到最新条数
            persistAssistant()
            // 记录正常结束与 token 用量（有真实值用真实值，没有就在 finally 里估算）
            finished = true
            finalUsage = agentEvent.usage
          }
          // 把事件原样推给渲染层；阶段 21N 起所有事件统一带上 conversationId，支持多会话后台并行生成与按会话路由
          event.sender.send('agent:event', { ...agentEvent, conversationId })
          // 阶段 33：start 之后补发本轮路由/自动接管预事件，确保渲染层已拿到 conversationId
          if (agentEvent.type === 'start' && pendingPreEvents.length > 0) {
            for (const preEvent of pendingPreEvents.splice(0)) {
              runEvents.push(preEvent)
              event.sender.send('agent:event', { ...preEvent, conversationId })
            }
          }
        }
        })
      } finally {
        // 阶段 22：运行收尾立即关闭引导队列并丢弃未注入条目，阻止收尾竞态期间的引导被静默吞掉
        // 阶段 22B：只操作本次流自己的登记项，避免强行引导后旧流收尾误改新流的队列状态
        streamEntry.acceptingSteering = false
        // 关闭队列并清空尚未注入的引导
        streamEntry.steering.close()
        // 阶段 25：任务完成才提交扣次，失败/取消释放预占（未使用官方条目时无需请求云端）
        await settleTaskUsageSession(subscriptionTask, finished && !controller.signal.aborted)
        // 阶段 14C / 修复：长期记忆自动维护——显式长期偏好类要求立即触发，普通对话按用户轮次固定间隔自动抽取（对齐 Mem0 自动提取）；仅正常完成且未禁用记忆时执行
        const memoryUserTurnCount = Array.isArray(payload.messages)
          ? payload.messages.filter((item) => item.role === 'user').length
          : 0
        // 判断本轮是否需要维护长期记忆
        if (
          finished &&
          !controller.signal.aborted &&
          runAssistantText &&
          !inputPolicy.memoryOff &&
          shouldTriggerMemoryMaintenance(inputText, { userTurnCount: memoryUserTurnCount })
        ) {
          // 捕获本轮文本，避免后台任务引用后续变化的状态
          const userTurn = inputText
          // 捕获助手回复（阶段 22：使用跨引导分段的整轮正文）
          const assistantTurn = runAssistantText
          // 捕获轮次供后台维护再次判定
          const turnCountSnapshot = memoryUserTurnCount
          // 延迟到事件循环下一轮执行，不阻塞 done 事件与落库
          setTimeout(() => {
            // 后台执行维护，失败静默不影响主对话
            void maintainMemories({
              // 当前用户本地库
              db,
              // 阶段 17B：自动维护绑定当前会话项目作用域与来源会话
              scope: memoryScope,
              // 用户本轮输入
              userText: userTurn,
              // 助手本轮回复
              assistantText: assistantTurn,
              // 记录记忆来源会话
              conversationId,
              // 修复：传入用户消息轮次，使非关键词轮也能按配置间隔自动抽取
              userTurnCount: turnCountSnapshot,
              // 复用当前模型配置做轻量提炼
              generate: (prompt) => generateMemoryMaintenance(modelConfig, prompt)
            }).catch(() => undefined)
          }, 0)
        }
        // 阶段 23：浏览器按会话共享并展示在右侧工作台，本轮运行结束后不关闭标签页（退出登录/删除会话/应用退出时统一清理）
        // 拒绝该对话剩余未决权限请求，避免悬挂
        denyPendingPermissions(conversationId, session.userId)
        // 异常或中断导致没有终态事件时，兜底写一条 aborted 运行记录
        if (!runFinalized && currentMessageId) {
          // 阶段 18B：兜底结束 Trace（按中断状态）
          traceRecorder?.finish(controller.signal.aborted ? 'aborted' : 'error', {
            endedAt: Date.now(),
            error: controller.signal.aborted ? '用户取消' : '运行异常终止'
          })
          persistRun('aborted', Math.max(0, Date.now() - segmentStartedMs))
        }
        // 阶段 18B：在 Trace 落库前补充 Token 成本维度与计费来源，便于按 Trace 归因成本
        if (traceRecorder && currentMessageId) {
          // 输入 token：优先真实 usage，完成态缺失时按文本估算，未完成记 0
          const tracePromptTokens = finalUsage?.promptTokens ?? (finished ? estimateTokens(inputText) : 0)
          // 输出 token（阶段 22：按整轮全部助手正文估算，避免分段重置后少算）
          const traceCompletionTokens = finalUsage?.completionTokens ?? (finished ? estimateTokens(runAssistantText) : 0)
          // 计费来源与用量日志保持单一事实来源
          const traceBilling = secret.profile.provider === 'cloud-gateway' ? 'cloud-gateway' : 'byok'
          // 写入根 span 属性
          traceRecorder.setRootAttributes({
            promptTokens: tracePromptTokens,
            completionTokens: traceCompletionTokens,
            totalTokens: tracePromptTokens + traceCompletionTokens,
            billing: traceBilling,
            conversationId
          })
        }
        // 阶段 18B：最终 Trace 快照落库（含全部 span 与终态），并推送外部采集器
        persistTrace(true)
        // 兜底落库：中途异常或中断没有触发终态事件时也保存已生成部分
        persistAssistant()
        // 阶段 40：把本轮运行转换为确定性质量评估并落库，供线上质量诊断与失败归因使用
        if (currentMessageId) {
          try {
            // 收敛终态：completed / error / aborted 三选一（runStatus 由异步回调改写，这里按字符串读避免类型收窄）
            const rawRunStatus = String(runStatus)
            const finalRunStatus =
              rawRunStatus === 'completed'
                ? 'completed'
                : rawRunStatus === 'error'
                  ? 'error'
                  : controller.signal.aborted || rawRunStatus === 'aborted'
                    ? 'aborted'
                    : 'error'
            // 用本轮事件、状态与分段耗时做确定性评估（不调用模型）
            const qualityEvaluation = evaluateAgentRunQuality({
              status: finalRunStatus,
              durationMs: Math.max(0, Date.now() - segmentStartedMs),
              events: runEvents,
              // 阶段 42 补强：事件流没有 token 增量事件，传入落库正文避免把正常回答误判为空回答
              assistantText: runAssistantText
            })
            // 写入当前账号本地库（内部按 tenant_id + user_id 隔离）
            saveAgentQualityEvaluation(
              db,
              { tenantId: session.tenantId, userId: session.userId },
              {
                messageId: currentMessageId,
                conversationId,
                traceId: traceRecorder?.traceId ?? '',
                evaluation: qualityEvaluation
              }
            )
          } catch {
            // 质量评估失败不影响对话结果
          }
        }
        // 正常结束才记用量：有真实 usage 用真实值，缺失按文本长度估算
        if (finished) {
          try {
            // 输入 token
            const promptTokens = finalUsage?.promptTokens ?? estimateTokens(inputText)
            // 输出 token（阶段 22：按整轮全部助手正文估算）
            const completionTokens = finalUsage?.completionTokens ?? estimateTokens(runAssistantText)
            // 写入本地用量日志（离线也可用）；区分云端网关计费与 BYOK 自有 Key，平台试用 Token 账本只统计云端网关调用
            addUsageLog(db, {
              tenantId: session.tenantId,
              userId: session.userId,
              conversationId,
              model: secret.profile.modelId,
              promptTokens,
              completionTokens,
              latencyMs: Date.now() - startedAt,
              meta: {
                profileId: secret.profile.id,
                // 计费来源：cloud-gateway 由云端直接扣平台试用 Token 账本；byok 由用户自己的模型服务商账户计费
                billing: secret.profile.provider === 'cloud-gateway' ? 'cloud-gateway' : 'byok'
              },
              // 所有记录都标记已归档：云端网关已由云端计量，BYOK 直连只保留本地统计，均不再补报云端扣平台额度
              reported: true
            })
          } catch {
            // 用量记账失败不影响对话结果
          }
        }
        // 阶段 21P：仅当是用户主动点停止或强行引导中断（userCancelled）才清理检查点；应用退出/崩溃中断仍保留进度供下次恢复
        if (controller.signal.aborted && streamEntry.userCancelled) {
          try {
            // 清除最新检查点与历史版本，侧栏可恢复标记随刷新消失
            clearAgentCheckpoint(db, sessionScope, conversationId)
          } catch {
            // 清理失败不影响流收尾
          }
        }
        // 阶段 22B：仅当登记项仍是本次流时才删除，避免旧流收尾把强行引导后刚登记的新流删掉
        if (activeStreams.get(conversationId) === streamEntry) {
          // 结束清理本次流的登记
          activeStreams.delete(conversationId)
        }
      }
    })()
    // 立即返回，流在后台推送；同时回传本次落盘的附件（含工作区相对路径），供渲染层更新当前消息
    return { ok: true, conversationId, attachments: savedAttachments }
  })

  // 中断对话
  ipcMain.handle('agent:abort', (_event, conversationId: string) => {
    // 读当前本地会话；未登录不允许中断任何流
    const session = readSession()
    // 没登录直接拒绝
    if (!session) return { ok: false, message: '请先登录后再中断对话' }
    // 找到对应对话的登记项
    const entry = activeStreams.get(conversationId)
    // 只允许中断自己账号发起的流，防止 A 账号中断 B 账号的对话
    if (entry && entry.userId === session.userId) {
      // 阶段 21P：标记本次中断是用户主动取消，流收尾时会清理检查点，不再提示继续
      entry.userCancelled = true
      // 阶段 22：停止时关闭引导入口并丢弃尚未注入的引导，尊重用户“停止”意图
      entry.acceptingSteering = false
      entry.steering.close()
      // 匹配到本人就触发取消
      entry.controller.abort()
      // 同时拒绝该对话待确认的权限请求
      denyPendingPermissions(conversationId, session.userId)
    }
    // 返回成功（找不到或非本人时静默忽略，不暴露是否存在该对话）
    return { ok: true }
  })

  // 阶段 22B：强行引导——立即中断当前运行（保留半截回复与进度），由渲染层随即把新指令作为下一轮发出
  ipcMain.handle('agent:interruptSteer', (_event, conversationId: string) => {
    // 读当前登录会话；未登录不允许中断任何流
    const session = readSession()
    // 未登录直接拒绝
    if (!session) return { ok: false, interrupted: false, message: '请先登录后再操作' }
    // 归一化会话 ID
    const id = typeof conversationId === 'string' ? conversationId.trim() : ''
    // 缺少会话 ID 直接拒绝
    if (!id) return { ok: false, interrupted: false, message: '缺少会话 ID' }
    // 找到对应会话的活跃流登记
    const entry = activeStreams.get(id)
    // 无活跃流 / 非本人发起 / 已被取消：返回 NO_ACTIVE_RUN，由渲染层把引导文本直接作为下一轮发送
    if (!entry || entry.userId !== session.userId || entry.controller.signal.aborted) {
      return { ok: false, interrupted: false, code: 'NO_ACTIVE_RUN', message: '当前任务已结束' }
    }
    // 按用户主动中断处理：流收尾时清理旧检查点（新的一轮会建立自己的检查点）
    entry.userCancelled = true
    // 关闭软引导入口并丢弃尚未注入的软引导（渲染层已把待注入文本合并进本轮强行引导消息）
    entry.acceptingSteering = false
    entry.steering.close()
    // 触发取消信号：立即中止当前模型流式输出与正在执行的可取消工具
    entry.controller.abort()
    // 拒绝该对话待确认的权限请求，避免强行引导后仍卡在权限弹窗
    denyPendingPermissions(id, session.userId)
    // 返回已发出中断
    return { ok: true, interrupted: true }
  })

  // 阶段 22：运行中用户引导——把兼容当前活跃 turn 的新消息放入引导队列，由主循环在安全边界注入
  ipcMain.handle('agent:steer', (_event, payload: ChatSteerPayload) => {
    // 读当前登录会话；未登录不允许写入任何引导
    const session = readSession()
    // 未登录直接拒绝
    if (!session) return { ok: false, accepted: false, message: '请先登录后再发送引导消息' }
    // 归一化会话 ID
    const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : ''
    // 缺少会话 ID 直接拒绝
    if (!conversationId) return { ok: false, accepted: false, message: '缺少会话 ID' }
    // 取当前会话活跃流登记
    const entry = activeStreams.get(conversationId)
    // 无活跃流 / 非本人发起 / 已收尾关闭引导 / 已被取消：返回 NO_ACTIVE_RUN，由渲染层回退为下一轮普通发送
    if (!entry || entry.userId !== session.userId || !entry.acceptingSteering || entry.controller.signal.aborted) {
      return { ok: false, accepted: false, code: 'NO_ACTIVE_RUN', message: '当前任务即将结束，将作为新消息发送' }
    }
    // 校验会话归属，防止凭活跃会话 ID 向非本人/非本租户会话写入
    try {
      // 打开当前租户库
      const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
      // 强校验会话归属
      const owned = getConversation(db, session.tenantId, session.userId, conversationId)
      // 不属于当前用户直接拒绝
      if (!owned) return { ok: false, accepted: false, code: 'NOT_FOUND', message: '会话不存在或无权访问' }
    } catch {
      // 数据库异常返回可读错误
      return { ok: false, accepted: false, code: 'DB_ERROR', message: '校验会话失败，请重试' }
    }
    // 引导消息 ID：优先使用渲染层生成的 ID（用于 steer_injected 精确匹配），缺失或非法时主进程兜底生成
    const rawSteerId = typeof payload?.steerId === 'string' ? payload.steerId.trim() : ''
    // 限制 ID 长度，防止异常输入
    const steerId = rawSteerId && rawSteerId.length <= 64 ? rawSteerId : randomUUID()
    // 尝试入队（文本归一化、长度、队列上限、单轮上限都在队列内统一校验）
    const enqueued = entry.steering.enqueue({ id: steerId, text: payload?.text, createdAt: Date.now() })
    // 入队失败返回对应原因码与可读文案
    if (!enqueued.ok) {
      return {
        ok: false,
        accepted: false,
        code: enqueued.reason,
        message: describeSteeringReject(enqueued.reason)
      }
    }
    // 入队成功：返回引导 ID 与当前待注入数量
    return { ok: true, accepted: true, steerId, pendingCount: entry.steering.pendingCount() }
  })

  // 渲染层回传权限确认结果：允许一次 / 始终允许 / 拒绝（兼容旧 allow 布尔参数）
  ipcMain.handle(
    'agent:permissionResponse',
    (
      _event,
      payload: { callId?: string; allow?: boolean; decision?: PermissionResponse }
    ) => {
      // 读当前登录会话
      const session = readSession()
      // 未登录拒绝
      if (!session) return { ok: false, message: '请先登录后再操作' }
      // 取请求 ID
      const callId = typeof payload?.callId === 'string' ? payload.callId : ''
      // 查找待确认请求
      const pending = pendingPermissions.get(callId)
      // 已超时或不存在
      if (!pending) return { ok: false, message: '权限请求已超时或不存在' }
      // 只允许同一租户同一用户处理自己的请求
      if (pending.userId !== session.userId || pending.tenantId !== session.tenantId) {
        return { ok: false, message: '无权处理该权限请求' }
      }
      // 归一化用户结论：新字段 decision 优先，旧字段 allow 兼容；非法值一律按拒绝
      let response: PermissionResponse = 'deny'
      // 先看新协议的三态结论
      if (payload?.decision === 'allow_once' || payload?.decision === 'always') {
        // 采纳允许一次 / 始终允许
        response = payload.decision
      } else if (payload?.decision === 'deny') {
        // 明确拒绝
        response = 'deny'
      } else if (payload?.allow === true) {
        // 兼容旧渲染层只传布尔允许
        response = 'allow_once'
      }
      // 先移除再决议
      pendingPermissions.delete(callId)
      // 调用决议函数
      pending.resolve(response)
      // 返回成功
      return { ok: true }
    }
  )
}
