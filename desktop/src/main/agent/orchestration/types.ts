/**
 * 主对话多智能体编排领域契约（阶段 33）：
 * 专家卡片、路由决策、委派请求与报告统一在这里定义，注册表、路由、工具、IPC 与测试共用同一份类型。
 */
import type { MultiAgentMode } from '../../../shared/multi-agent-config'
import type { RouteCandidateSummary } from '../../../shared/models'

/** 专家卡片来源：本地智能体 / 官方只读副本 / 自定义子智能体。 */
export type SpecialistSource = 'local' | 'official' | 'subagent'

/** 专家接管策略：auto 可自动接管 / delegate_only 仅允许委派 / manual 仅手动选择。 */
export type SpecialistHandoffPolicy = 'auto' | 'delegate_only' | 'manual'

/** 专家卡片：路由召回、系统提示词与委派工具只读取这张短卡片，不暴露完整系统提示词。 */
export interface SpecialistCard {
  /** 专家唯一 ID（子智能体使用 subagent:<id> 前缀避免与 agent_configs 冲突） */
  id: string
  /** 来源类型 */
  source: SpecialistSource
  /** 展示名称 */
  name: string
  /** 用户可能提到的别名（不含名称本身） */
  aliases: string[]
  /** 业务域（估价 / 报告 / 客户 / 房源 / 合同 等） */
  domain: string
  /** 一句话能力摘要（≤ 120 字） */
  summary: string
  /** 适用场景列表 */
  whenToUse: string[]
  /** 不适用反例列表 */
  whenNotToUse: string[]
  /** 典型用户说法 */
  examples: string[]
  /** 反例边界文本（用于降低误触发） */
  negativeExamples: string[]
  /** 能力清单：工具 / 技能 / MCP */
  capabilities: { tools: string[]; skills: string[]; mcp: string[] }
  /** 官方要求订阅与能力就绪；本地智能体默认为 true */
  ready: boolean
  /** 接管策略 */
  handoffPolicy: SpecialistHandoffPolicy
  /** 同分排序优先级（越大越优先） */
  priority: number
  /** 绑定模型配置 ID（空串跟随当前模型） */
  modelProfileId: string
}

/** 注册表完整条目：卡片 + 执行专家所需的内部配置（不进入提示词）。 */
export interface SpecialistEntry {
  /** 提示词与路由使用的短卡片 */
  card: SpecialistCard
  /** 专家系统提示词 */
  systemPrompt: string
  /** 专家绑定模型配置 ID */
  profileId: string
  /** 专家采样温度（未配置为 undefined） */
  temperature?: number
  /** MCP 工具白名单 */
  tools: string[]
  /** Skill 白名单 */
  skills: string[]
  /** 执行模式：专家默认只读执行，写操作仍由主对话权限门控审批 */
  mode: 'readonly' | 'write'
}

/** 路由决策种类。 */
export type RouteDecisionKind = 'explicit' | 'general' | 'handoff' | 'delegate' | 'fallback' | 'correction'

/** 路由决策来源（阶段 63：新增模型自主委派/交接与模型主导模式）。 */
export type RouterKind = 'explicit' | 'lexical' | 'llm' | 'fallback' | 'user_correction' | 'model_led' | 'tool_delegate' | 'tool_handoff'

/** 路由阶段产出的最终决策。 */
export interface RouteDecision {
  /** 决策种类 */
  decision: RouteDecisionKind
  /** 命中的专家本地 ID（general/fallback 可为空） */
  agentId: string
  /** 命中的专家名称 */
  agentName: string
  /** 置信度 0~1 */
  confidence: number
  /** 第一候选与第二候选分差 0~1 */
  margin: number
  /** 可读中文原因（给用户与审计） */
  reason: string
  /** 决策来源 */
  routerKind: RouterKind
  /** 候选快照 */
  candidates: RouteCandidateSummary[]
  /** 路由阶段耗时（毫秒） */
  latencyMs: number
  /** 路由分类 token 用量 */
  promptTokens: number
  /** 路由分类输出 token */
  completionTokens: number
  /** 委派子任务计划（decision=delegate 时可选） */
  subTasks?: Array<{ agentId: string; task: string }>
}

/** 结构化 LLM 路由分类输出（严格 schema）。 */
export interface ClassifierOutput {
  /** 分类结果 */
  route: 'general' | 'handoff' | 'delegate'
  /** 主专家 ID（general 时可为 null） */
  agentId: string | null
  /** 置信度 0~1 */
  confidence: number
  /** 一句中文原因 */
  reason: string
  /** 委派子任务列表（delegate 时可选） */
  subTasks?: Array<{ agentId: string; task: string }>
}

/** 专家返回给 Lead 的结构化报告（写入 agent_delegations.report_json）。 */
export interface ExpertReport {
  /** 给 Lead 的精简结论 */
  summary: string
  /** 依据/文件/工具来源 */
  evidence?: string[]
  /** 产物文件引用 */
  artifacts?: Array<{ path: string; kind: string }>
  /** 专家自评置信度 0~1 */
  confidence?: number
  /** 专家发现缺少关键信息，需要 Lead 向用户追问 */
  needsUserInput?: boolean
}

/** 一次专家委派请求。 */
export interface DelegationRequest {
  /** 目标专家 ID */
  agentId: string
  /** 交给专家执行的明确子任务 */
  task: string
  /** 可选补充背景 */
  context?: string
}

/** 专家运行器返回值（由主进程注入隔离执行实现）。 */
export interface SpecialistRunnerResult {
  /** 是否成功 */
  ok: boolean
  /** 专家最终中文结论（成功时返回） */
  result?: string
  /** 失败原因 */
  error?: string
  /** 失败或中止前专家已经产出的部分结论（用于超时/取消时保留中间成果） */
  partialResult?: string
  /** token 用量 */
  tokenUsage?: { promptTokens?: number; completionTokens?: number }
}

/** 专家运行器签名。 */
export type SpecialistRunner = (input: {
  /** 目标专家 ID */
  agentId: string
  /** 子任务说明 */
  task: string
  /** 可选背景 */
  context?: string
  /** 取消信号 */
  signal?: AbortSignal
  /** 专家活动心跳：每次模型输出/工具调用/阶段进展时调用，用于长任务无进展看门狗重置计时 */
  onProgress?: () => void
}) => Promise<SpecialistRunnerResult>

/** 路由设置与模式的运行时快照。 */
export interface OrchestrationModeInfo {
  /** 当前运行模式 */
  mode: MultiAgentMode
  /** 功能总开关 */
  enabled: boolean
}