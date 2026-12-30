/**
 * 单回合多智能体编排器（阶段 33）：
 * 负责回合预处理（显式绑定永远优先）、调用三级路由、生成 Lead 的专家协作提示词与专家委派提示词；
 * 与 Electron / 模型 SDK 解耦，便于离线单测；IPC 层只负责把决策落地为会话绑定与运行时调用。
 */
import type { MultiAgentSettings } from '../../../shared/multi-agent-config'
import type { ConversationView } from '@shared/models'
import type { RouteDecision, SpecialistCard, SpecialistEntry } from './types'
import { renderSpecialistCardForPrompt } from './specialist-registry'
import type { RouteTurnInput } from './intent-router'

/** 回合预处理结果。 */
export type TurnPreflight =
  // 显式指定或手动绑定的专家：跳过自动路由
  | { kind: 'explicit'; agentId: string; reason: string }
  // 已自动绑定的专家：继续由该专家接管，不重复路由
  | { kind: 'auto_bound'; agentId: string; reason: string }
  // 自动路由关闭或手动模式：保持通用助手
  | { kind: 'manual_general'; reason: string }
  // 需要自动路由
  | { kind: 'route'; reason: string }

/** 回合预处理输入。 */
export interface PreflightInput {
  /** 本轮请求显式携带的智能体 ID（来自智能体页/切换器/@点名） */
  requestedAgentId: string
  /** 已有会话（新会话传 null） */
  conversation: Pick<ConversationView, 'agentId' | 'agentBindingSource' | 'agentBindingReason'> | null
  /** 当前账号路由设置 */
  settings: MultiAgentSettings
}

/** 判断显式/手动绑定/自动绑定/自动路由四种预处理分支。 */
export function preflightTurn(input: PreflightInput): TurnPreflight {
  // 本轮显式携带智能体：永远优先，标记手动绑定
  if (input.requestedAgentId.trim()) {
    return { kind: 'explicit', agentId: input.requestedAgentId.trim(), reason: '用户显式选择智能体' }
  }
  // 已有会话绑定了智能体
  const boundAgentId = input.conversation?.agentId?.trim() ?? ''
  // 会话已有绑定才继续判断来源
  if (boundAgentId) {
    // 自动匹配会话：继续由该专家接管（每轮会重新校验专家仍可用）
    if (input.conversation?.agentBindingSource === 'auto') {
      return {
        kind: 'auto_bound',
        agentId: boundAgentId,
        reason: input.conversation.agentBindingReason || '已自动匹配专家，继续由该专家处理'
      }
    }
    // 手动绑定或历史未标记来源的绑定：按显式绑定处理，永不自动覆盖
    return { kind: 'explicit', agentId: boundAgentId, reason: '会话已手动绑定智能体' }
  }
  // 功能关闭或手动模式：保持通用助手
  if (!input.settings.enabled || input.settings.mode === 'manual') {
    return { kind: 'manual_general', reason: input.settings.enabled ? '已切换为手动选择模式' : '智能体自动路由已关闭' }
  }
  // 阶段 63：其他情况保持通用助手，由主模型查看专家目录自主决定是否委派（不再预路由）
  return { kind: 'route', reason: '由通用助手查看专家目录后自主决定是否委派' }
}

/** 编排器运行结果：路由决策 + 召回卡片（用于提示词与委派工具）。 */
export interface OrchestrateTurnResult {
  // 最终路由决策
  decision: RouteDecision
  // 本轮可委派专家卡片
  cards: SpecialistCard[]
  // 完整专家条目（供委派运行时解析执行配置）
  entries: SpecialistEntry[]
}

/**
 * 阶段 63 主流化重构：取消召回闸门、独立路由分类器与置信度阈值。
 * 采用 OpenAI Agents SDK / Claude Code subagents / Anthropic Agent Skills 的模型主导模式：
 * 全部可路由专家目录直接内联到通用助手系统提示词，委派/交接工具作为常驻普通工具暴露给主模型，
 * 由主模型结合用户原始表述自主判断是否调用；这里只做“列出全部可委派专家 + 统一上下文”的准备工作，
 * 不再用 embedding/词法召回过滤候选，也不在模型调用前做任何自动接管绑定。
 */
export async function orchestrateTurn(
  input: RouteTurnInput,
  entries: SpecialistEntry[]
): Promise<OrchestrateTurnResult> {
  // 只把就绪且允许自动委派的卡片交给主模型；manual 策略专家只能手动选择
  const cards = entries.filter((entry) => entry.card.ready && entry.card.handoffPolicy !== 'manual').map((entry) => entry.card)
  // 构造模型主导的占位决策：仅用于兼容调用方类型，不写入逐轮路由审计
  const decision: RouteDecision = {
    decision: 'general',
    agentId: '',
    agentName: '',
    confidence: 1,
    margin: 0,
    reason: input.mode === 'manual' ? '手动选择模式，由通用助手直接处理' : '由通用助手查看专家目录后自主决定是否委派专家',
    routerKind: 'model_led',
    candidates: [],
    latencyMs: 0,
    promptTokens: 0,
    completionTokens: 0
  }
  // 返回决策与全部可委派卡片
  return { decision, cards, entries }
}

/** 构造 Lead（通用助手）系统提示词中的专家协作区块。 */
export function buildLeadSpecialistPrompt(params: {
  // 可委派专家卡片（阶段 63 起传入全部可委派专家，由主模型自主判断）
  cards: SpecialistCard[]
  // 兼容旧调用的路由决策（阶段 63 起不再依赖预路由结果）
  decision?: RouteDecision | null
  // 内联卡片上限（专家超过上限时提示模型可用 search_specialists）
  inlineCardLimit: number
  // 当前模式：smart/delegate_only/manual
  mode: string
  // 是否启用专家优先（命中专家业务域必须交给专家执行）
  expertFirst?: boolean
}): string {
  // 过滤掉 manual 卡片，它们既不能自动接管也不能自动委派
  const cards = params.cards.filter((card) => card.ready && card.handoffPolicy !== 'manual')
  // 没有专家时不注入任何区块，避免污染通用提示词
  if (cards.length === 0) return ''
  // 需要内联的卡片：按优先级取前 N 张（默认 8 张，当前 4~5 位专家全部内联）
  const inlineCards = [...cards].sort((a, b) => b.priority - a.priority).slice(0, Math.max(1, params.inlineCardLimit))
  // 是否存在未内联的专家
  const hasMore = cards.length > inlineCards.length
  // 渲染内联卡片
  const cardsText = inlineCards.map(renderSpecialistCardForPrompt).join('\n')
  // 默认开启专家优先，仅显式 false 时退回建议语气
  const expertFirst = params.expertFirst !== false
  // 拼装协作准则：专家优先规则放在最前，明确由主模型自己看目录自主决策
  return [
    '【可用专家（隔离上下文，仅返回结论；agent_id 必须从下列目录原样选择）】',
    cardsText,
    hasMore ? `还有 ${cards.length - inlineCards.length} 位专家未内联，需要更多候选时先调用 search_specialists 检索。` : '',
    '【专家协作准则（最高优先级）】',
    expertFirst
      ? '1. 专家优先（强制）：先阅读上面的专家目录。只要用户这一轮的需求属于某位专家的业务域（包括同义说法，例如“核价、估价、估值、评估、算市场价、出估价报告”等），即使你自己也能用通用工具、联网搜索或读文件完成，也必须先调用 delegate_to_specialist 交给对应专家执行，再基于专家返回的报告综合回答；严禁自己用零散业务工具替代专家完成专业业务。'
      : '1. 建议优先：阅读上面的专家目录，如果用户需求明显属于某位专家的业务域，优先考虑调用 delegate_to_specialist 交给专家执行。',
    '2. 单一业务任务默认在本轮用 delegate_to_specialist 当场完成并直接回答用户；多个相互独立的子任务用 delegate_parallel 并行委派。只有用户明确要求“以后都交给 XX 专家 / 切换到 XX 专家对话”时，才调用 handoff_to_specialist 切换会话绑定。',
    '3. 闲聊、通用知识、对上一轮回答的简单追问、用户已提供材料里的直接问答、与专家业务域无关的请求，直接回答，不要调用专家。',
    '4. 你没有专家的专属业务工具（如房产核价、估价报告等），这些工具只装配给对应专家；不要编造替代方案或声称自己已经完成专业核价/估价。',
    '5. 专家只看到你写的子任务说明与背景：写清目标、已知事实、约束与期望输出，不要把整段对话或思维链直接塞给专家。',
    '6. 必须综合专家报告后用自己的口吻给出统一回答，不要原样照搬；专家报告标记 needsUserInput 时请向用户追问缺失信息。',
    '7. 专家不可用或执行失败时如实说明原因，不要编造专家结论。'
  ]
    .filter(Boolean)
    .join('\n')
}

/** 构造隔离专家系统提示词：只含专家角色与报告格式要求，不注入 Lead 的专家协作准则。 */
export function buildExpertSystemPrompt(params: {
  // 专家名称
  name: string
  // 专家原始系统提示词
  systemPrompt: string
  // 专家来源（用于提示只读边界）
  source: string
  // 可用 Skill 摘要（可选）
  skillSummaries?: string[]
}): string {
  // 拼装专家角色、只读边界与结构化报告输出要求
  return [
    `你是云栖的垂直专家「${params.name}」，只负责完成主助手分配的独立子任务，直接给出可核实的中文结论。`,
    params.source === 'subagent'
      ? '你由自定义子智能体定义驱动，遵循其只读/可写边界与权限门控，不绕过任何审批。'
      : '你默认以只读方式执行：可以读取文件、解析文档、联网搜索、加载允许的 Skill、调用只读 MCP 与搜索记忆；写入或修改数据必须由主助手在用户审批下完成。',
    params.systemPrompt ? `【专家角色设定】\n${params.systemPrompt}` : '',
    params.skillSummaries && params.skillSummaries.length > 0 ? `【可用 Skill】\n${params.skillSummaries.join('\n')}` : '',
    '不要向用户发问（把需要用户补充的信息写进报告 needsUserInput），不要创建待办计划，不要调用专家委派工具。',
    '最终输出必须是一个严格 JSON 对象（不要 Markdown 代码块），格式：',
    '{"summary":"给主助手的精简结论","evidence":["依据或工具来源"],"artifacts":[{"path":"产物路径","kind":"文件类型"}],"confidence":0.8,"needsUserInput":false}',
    '思考过程与最终回答必须使用简体中文。'
  ]
    .filter(Boolean)
    .join('\n')
}

/** 把路由决策转成 ChatAgentEvent 的 route 事件负载。 */
export function toRouteEvent(decision: RouteDecision): {
  type: 'route'
  decision: RouteDecision['decision']
  agentId?: string
  agentName?: string
  confidence?: number
  reason?: string
  mode?: string
  routerKind?: string
} {
  // 只暴露可读字段，不暴露内部候选 JSON 与系统提示词
  return {
    type: 'route',
    decision: decision.decision,
    ...(decision.agentId ? { agentId: decision.agentId } : {}),
    ...(decision.agentName ? { agentName: decision.agentName } : {}),
    confidence: decision.confidence,
    reason: decision.reason,
    routerKind: decision.routerKind
  }
}