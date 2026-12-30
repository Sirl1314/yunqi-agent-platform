/**
 * 三级意图路由（阶段 33）：
 * Stage1 零 Token 候选召回（specialist-retriever）；
 * Stage2 低成本路由模型严格 JSON 分类（超时/重试/解析校验，失败自动降级）；
 * Stage3 PolicyGate 确定性守卫（候选集校验、置信度阈值、候选分差、模式与接管策略）。
 * 任何分类器异常都不会阻塞主对话：降级为 general 或仅基于强词法召回的 delegate（绝不降级 handoff）。
 */
import type { MultiAgentMode, MultiAgentSettings } from '../../../shared/multi-agent-config'
import type { ClassifierOutput, RouteDecision, SpecialistCard } from './types'
import { renderSpecialistCardForPrompt } from './specialist-registry'
import { recallSpecialists, toCandidateSummaries, type EmbedTextsFn, type RetrievalHit } from './specialist-retriever'

/** 路由分类器请求。 */
export interface RouteClassifierRequest {
  // 分类系统提示词（严格 JSON 约束）
  system: string
  // 分类用户输入（候选卡片 + 当前消息 + 极简上下文）
  prompt: string
  // 本次尝试的取消信号（含超时）
  abortSignal: AbortSignal
}

/** 路由分类器响应。 */
export interface RouteClassifierResponse {
  // 模型原始文本（期望严格 JSON）
  text: string
  // 输入 token
  promptTokens?: number
  // 输出 token
  completionTokens?: number
}

/** 路由分类器签名：主进程注入 AI SDK 实现，单测注入 mock。 */
export type RouteClassifier = (request: RouteClassifierRequest) => Promise<RouteClassifierResponse>

/** 路由系统提示词：只做分类，不允许执行工具或回答业务问题。 */
export const ROUTE_CLASSIFIER_SYSTEM_PROMPT = [
  '你是主对话的意图路由器，只输出一个严格 JSON 对象，不要输出 Markdown 代码块或任何解释文字。',
  '任务：判断用户这一轮更适合 general（通用助手直接回答）、handoff（单一垂直领域明确业务，由专家接管会话）还是 delegate（复合任务/子任务，由通用助手把子任务委派给专家）。',
  '只能使用候选列表里出现的 agentId；不要编造 ID。',
  '闲聊、通用知识、问候、对上一轮回答的简单追问、无法明确归类的需求，一律返回 general。',
  '输出 JSON schema：',
  '{"route":"general|handoff|delegate","agentId":"候选中的 agentId 或 null","confidence":0.0,"reason":"一句中文说明","subTasks":[{"agentId":"候选 ID","task":"子任务说明"}]}',
  '规则：confidence 为 0~1；只有候选 handoff_policy 为 auto 时才可返回 handoff；delegate 时 subTasks 最多 4 条，每条必须对应候选。'
].join('\n')

/** 构造分类器用户输入：只放候选短卡片、当前消息与极简上下文，不带系统提示词与密钥。 */
export function buildRouteClassifierPrompt(input: {
  // 用户当前消息
  message: string
  // 最近一轮可见对话摘要（可选）
  historySummary?: string
  // TopK 候选卡片
  candidates: SpecialistCard[]
}): string {
  // 逐张渲染候选卡片
  const cardsText = input.candidates.map(renderSpecialistCardForPrompt).join('\n')
  // 截断当前消息，避免路由输入过长
  const message = input.message.trim().slice(0, 2000)
  // 截断上下文摘要
  const history = (input.historySummary ?? '').trim().slice(0, 800)
  // 拼装输入
  return [
    '【候选专家】',
    cardsText || '（无）',
    history ? `【最近对话摘要】\n${history}` : '',
    `【用户当前消息】\n${message}`,
    '请按 schema 输出严格 JSON：'
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** 从模型输出中提取 JSON 对象文本（兼容 ```json 包裹与前后闲话）。 */
function extractJsonText(raw: string): string {
  // 去掉首尾空白
  const trimmed = raw.trim()
  // 去掉 Markdown 代码围栏
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  // 找到第一个左花括号
  const start = unfenced.indexOf('{')
  // 找到最后一个右花括号
  const end = unfenced.lastIndexOf('}')
  // 找不到完整对象直接返回原文本（交由 JSON.parse 抛错）
  if (start < 0 || end <= start) return unfenced
  // 截取对象子串
  return unfenced.slice(start, end + 1)
}

/** 校验并归一化分类器输出；不符合 schema 直接抛错触发重试/降级。 */
export function parseClassifierOutput(rawText: string): ClassifierOutput {
  // 提取 JSON 文本
  const jsonText = extractJsonText(rawText)
  // 解析 JSON
  const parsed = JSON.parse(jsonText) as unknown
  // 必须是对象
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('路由输出不是 JSON 对象')
  // 转成字段字典
  const data = parsed as Record<string, unknown>
  // route 必须是三个合法值之一
  if (data.route !== 'general' && data.route !== 'handoff' && data.route !== 'delegate') throw new Error('route 字段非法')
  // confidence 必须是 0~1 数字
  const confidence = Number(data.confidence)
  // 非数字或越界都判非法
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error('confidence 字段非法')
  // reason 必须是字符串
  if (typeof data.reason !== 'string') throw new Error('reason 字段非法')
  // agentId：允许 null 或字符串，其余非法
  let agentId: string | null = null
  if (data.agentId !== null && data.agentId !== undefined) {
    // 非字符串直接判非法
    if (typeof data.agentId !== 'string') throw new Error('agentId 字段非法')
    // 去掉空白
    agentId = data.agentId.trim() || null
  }
  // 子任务列表可选；存在时严格校验结构与数量
  let subTasks: Array<{ agentId: string; task: string }> | undefined
  if (data.subTasks !== undefined) {
    // 必须是数组
    if (!Array.isArray(data.subTasks)) throw new Error('subTasks 字段非法')
    // 逐项校验 agentId 与 task 都是非空字符串
    subTasks = data.subTasks.slice(0, 8).map((item) => {
      // 单项必须是对象
      if (!item || typeof item !== 'object') throw new Error('subTasks 项非法')
      // 读取字段
      const row = item as Record<string, unknown>
      // agentId 非空字符串
      if (typeof row.agentId !== 'string' || !row.agentId.trim()) throw new Error('subTasks.agentId 非法')
      // task 非空字符串
      if (typeof row.task !== 'string' || !row.task.trim()) throw new Error('subTasks.task 非法')
      // 返回清洗后的子任务
      return { agentId: row.agentId.trim(), task: row.task.trim().slice(0, 1000) }
    })
  }
  // 返回严格校验后的输出
  return {
    route: data.route,
    agentId,
    confidence,
    reason: data.reason.trim().slice(0, 200) || '路由模型未给出原因',
    ...(subTasks && subTasks.length > 0 ? { subTasks } : {})
  }
}

/** 组装最终路由决策（统一补齐候选快照与耗时字段）。 */
function buildDecision(params: {
  // 决策种类
  decision: RouteDecision['decision']
  // 命中卡片（可空）
  card?: SpecialistCard | null
  // 置信度
  confidence: number
  // 候选分差
  margin: number
  // 可读原因
  reason: string
  // 决策来源
  routerKind: RouteDecision['routerKind']
  // 召回结果
  hits: RetrievalHit[]
  // 耗时
  latencyMs: number
  // 输入 token
  promptTokens: number
  // 输出 token
  completionTokens: number
  // 子任务计划
  subTasks?: Array<{ agentId: string; task: string }>
}): RouteDecision {
  // 统一构造决策对象
  return {
    decision: params.decision,
    agentId: params.card?.id ?? '',
    agentName: params.card?.name ?? '',
    confidence: Math.round(Math.max(0, Math.min(1, params.confidence)) * 1000) / 1000,
    margin: Math.round(Math.max(0, Math.min(1, params.margin)) * 1000) / 1000,
    reason: params.reason,
    routerKind: params.routerKind,
    candidates: toCandidateSummaries(params.hits),
    latencyMs: Math.max(0, Math.round(params.latencyMs)),
    promptTokens: Math.max(0, Math.round(params.promptTokens)),
    completionTokens: Math.max(0, Math.round(params.completionTokens)),
    ...(params.subTasks && params.subTasks.length > 0 ? { subTasks: params.subTasks } : {})
  }
}

/** 强词法/语义直通判断：高分且与第二名拉开差距时无需调用路由模型。 */
export function tryDirectDecision(
  hits: RetrievalHit[],
  margin: number,
  settings: MultiAgentSettings,
  mode: MultiAgentMode
): RouteDecision | null {
  // 没有候选或手动模式不直通
  if (hits.length === 0 || mode === 'manual') return null
  // 第一候选
  const top = hits[0]
  // 必须词法强匹配且候选分差达到阈值；语义分数只辅助排序，不单独直通
  const strong = top.lexicalScore >= settings.strongMatchThreshold && margin >= settings.minMargin
  // 不满足条件交给 Stage2 分类器
  if (!strong) return null
  // 智能模式且专家允许自动接管才 handoff
  if (mode === 'smart' && top.card.handoffPolicy === 'auto') {
    // 直接返回自动接管决策
    return buildDecision({
      decision: 'handoff',
      card: top.card,
      confidence: top.lexicalScore,
      margin,
      reason: `用户需求明确匹配「${top.card.name}」，已自动切换专家`,
      routerKind: 'lexical',
      hits,
      latencyMs: 0,
      promptTokens: 0,
      completionTokens: 0
    })
  }
  // 仅委派模式、官方 delegate_only 专家或非 auto 专家走委派决策
  if (top.card.handoffPolicy !== 'manual') {
    // 返回委派决策（由 Lead 保持回复权）
    return buildDecision({
      decision: 'delegate',
      card: top.card,
      confidence: top.lexicalScore,
      margin,
      reason: `用户需求匹配「${top.card.name}」，将由通用助手委派专家处理`,
      routerKind: 'lexical',
      hits,
      latencyMs: 0,
      promptTokens: 0,
      completionTokens: 0
    })
  }
  // 其他情况返回 null 交给后续流程
  return null
}

/** PolicyGate 输入。 */
export interface PolicyGateInput {
  // 分类器输出（null 表示调用失败/超时/未提供）
  classifierOutput: ClassifierOutput | null
  // 召回结果
  hits: RetrievalHit[]
  // 候选分差
  margin: number
  // 共享配置
  settings: MultiAgentSettings
  // 当前模式
  mode: MultiAgentMode
  // 分类器失败原因（可选）
  classifierError?: string
  // 耗时
  latencyMs?: number
  // token 用量
  promptTokens?: number
  completionTokens?: number
}

/** Stage3 确定性 PolicyGate：所有模型输出必须在这里通过候选/阈值/模式/策略校验。 */
export function applyPolicyGate(input: PolicyGateInput): RouteDecision {
  // 基础参数
  const { hits, margin, settings, mode, classifierOutput } = input
  // 公共耗时与 token
  const latencyMs = input.latencyMs ?? 0
  // 输入 token
  const promptTokens = input.promptTokens ?? 0
  // 输出 token
  const completionTokens = input.completionTokens ?? 0
  // 候选 ID 集合（防止模型幻觉/越权）
  const candidateMap = new Map(hits.map((hit) => [hit.card.id, hit]))
  // 分类器输出为空：执行保守降级（只用检索强匹配，且绝不 handoff）
  if (!classifierOutput) {
    // 最高候选
    const top = hits[0]
    // 无候选直接 general
    if (!top || mode === 'manual') {
      // 返回通用决策
      return buildDecision({
        decision: 'general',
        confidence: 0,
        margin,
        reason: input.classifierError ? `路由模型不可用（${input.classifierError}），保持通用助手` : '没有匹配的专家，由通用助手处理',
        routerKind: 'fallback',
        hits,
        latencyMs,
        promptTokens,
        completionTokens
      })
    }
    // 词法强匹配且分差达标，且模式/策略允许委派 → 保守 delegate
    if (
      top.lexicalScore >= settings.strongMatchThreshold &&
      margin >= settings.minMargin &&
      top.card.handoffPolicy !== 'manual'
    ) {
      // 返回降级委派决策
      return buildDecision({
        decision: 'delegate',
        card: top.card,
        confidence: top.lexicalScore,
        margin,
        reason: input.classifierError
          ? `路由模型不可用（${input.classifierError}），按高分召回保守委派给「${top.card.name}」`
          : `按高分召回由通用助手委派给「${top.card.name}」`,
        routerKind: 'fallback',
        hits,
        latencyMs,
        promptTokens,
        completionTokens
      })
    }
    // 不满足强匹配阈值则保持通用助手
    return buildDecision({
      decision: 'general',
      confidence: 0,
      margin,
      reason: input.classifierError ? `路由模型不可用（${input.classifierError}），保持通用助手` : '没有足够明确的专家匹配，保持通用助手',
      routerKind: 'fallback',
      hits,
      latencyMs,
      promptTokens,
      completionTokens
    })
  }
  // 分类器输出存在：按 route 分支校验
  const output = classifierOutput
  // 读取主候选专家
  const primary = output.agentId ? candidateMap.get(output.agentId) ?? null : null
  // 分类器返回 general：尊重通用答案（若模型无明确归域不乱绑定）
  if (output.route === 'general') {
    // 返回通用决策
    return buildDecision({
      decision: 'general',
      confidence: output.confidence,
      margin,
      reason: output.reason || '由通用助手处理',
      routerKind: 'llm',
      hits,
      latencyMs,
      promptTokens,
      completionTokens
    })
  }
  // handoff 分支校验
  if (output.route === 'handoff') {
    // 候选必须存在
    const validCandidate = Boolean(primary && primary.card.ready)
    // 模式必须允许自动接管
    const modeOk = mode === 'smart'
    // 专家必须允许自动接管
    const policyOk = primary?.card.handoffPolicy === 'auto'
    // 置信度与候选分差达标（只有一个候选时分差视为 1）
    const thresholdOk = output.confidence >= settings.handoffConfidence && (hits.length <= 1 || margin >= settings.minMargin)
    // 全部满足才允许 handoff
    if (validCandidate && modeOk && policyOk && thresholdOk && primary) {
      // 返回自动接管决策
      return buildDecision({
        decision: 'handoff',
        card: primary.card,
        confidence: output.confidence,
        margin: hits.length <= 1 ? 1 : margin,
        reason: output.reason || `已自动切换到「${primary.card.name}」`,
        routerKind: 'llm',
        hits,
        latencyMs,
        promptTokens,
        completionTokens
      })
    }
    // 不满足 handoff 条件时，若置信度仍达委派阈值且专家允许委派，则降级 delegate
    if (primary && primary.card.handoffPolicy !== 'manual' && mode !== 'manual' && output.confidence >= settings.delegateConfidence) {
      // 返回降级委派
      return buildDecision({
        decision: 'delegate',
        card: primary.card,
        confidence: output.confidence,
        margin,
        reason: `自动接管条件未满足，已降级为委派「${primary.card.name}」：${output.reason}`,
        routerKind: 'llm',
        hits,
        latencyMs,
        promptTokens,
        completionTokens
      })
    }
    // 否则兜底 general
    return buildDecision({
      decision: 'general',
      confidence: output.confidence,
      margin,
      reason: `自动接管条件未满足，保持通用助手：${output.reason}`,
      routerKind: 'llm',
      hits,
      latencyMs,
      promptTokens,
      completionTokens
    })
  }
  // delegate 分支校验
  // 主候选：优先 agentId，其次首个合法子任务
  const rawSubTasks = output.subTasks ?? []
  // 过滤子任务，只保留候选集内且未禁用的专家
  const validSubTasks = rawSubTasks
    .filter((task) => candidateMap.has(task.agentId) && candidateMap.get(task.agentId)!.card.handoffPolicy !== 'manual')
    .slice(0, settings.maxDelegationsPerTurn)
  // 若主 agentId 合法直接用；否则用第一个合法子任务专家
  const delegateAgent = primary && primary.card.handoffPolicy !== 'manual' ? primary : validSubTasks.length > 0 ? candidateMap.get(validSubTasks[0].agentId)! : null
  // 模式与阈值校验
  const allowed = mode !== 'manual' && Boolean(delegateAgent) && output.confidence >= settings.delegateConfidence
  // 不满足条件保持 general（Lead 仍可自行决定是否调用专家工具）
  if (!allowed || !delegateAgent) {
    // 返回通用决策
    return buildDecision({
      decision: 'general',
      confidence: output.confidence,
      margin,
      reason: `委派条件未满足，保持通用助手：${output.reason}`,
      routerKind: 'llm',
      hits,
      latencyMs,
      promptTokens,
      completionTokens
    })
  }
  // 返回委派决策（可携带合法子任务计划）
  return buildDecision({
    decision: 'delegate',
    card: delegateAgent.card,
    confidence: output.confidence,
    margin,
    reason: output.reason || `将由通用助手委派「${delegateAgent.card.name}」处理`,
    routerKind: 'llm',
    hits,
    latencyMs,
    promptTokens,
    completionTokens,
    subTasks: validSubTasks
  })
}

/** 调用分类器：超时 + 重试 + 严格校验；全部失败返回 error 供降级。 */
async function callClassifierWithRetry(params: {
  // 分类器实现（可为空）
  classifier?: RouteClassifier | null
  // 系统提示词
  system: string
  // 用户输入
  prompt: string
  // 超时毫秒
  timeoutMs: number
  // 最大重试次数
  maxRetries: number
  // 外层取消信号
  signal?: AbortSignal
}): Promise<{
  output: ClassifierOutput | null
  error: string
  latencyMs: number
  promptTokens: number
  completionTokens: number
  timedOut: boolean
}> {
  // 没有分类器直接返回不可用
  if (!params.classifier) return { output: null, error: '未配置路由模型', latencyMs: 0, promptTokens: 0, completionTokens: 0, timedOut: false }
  // 开始时间
  const startedAt = Date.now()
  // 累计 token
  let promptTokens = 0
  let completionTokens = 0
  // 最后一次错误
  let lastError = '路由分类失败'
  // 是否发生超时
  let timedOut = false
  // 总尝试次数 = 1 + 重试
  const attempts = 1 + Math.max(0, params.maxRetries)
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    // 外层已取消就不再重试
    if (params.signal?.aborted) {
      // 记录取消原因
      lastError = '已取消'
      break
    }
    // 单次尝试取消控制器
    const controller = new AbortController()
    // 超时定时器
    const timer = setTimeout(() => {
      // 超时后中止本次请求
      controller.abort()
      // 标记超时
      timedOut = true
    }, Math.max(200, params.timeoutMs))
    // 外层取消同步到本次尝试
    const onOuterAbort = (): void => controller.abort()
    // 绑定外层取消监听
    params.signal?.addEventListener('abort', onOuterAbort, { once: true })
    try {
      // 发起一次分类请求
      const response = await params.classifier({
        system: params.system,
        prompt: params.prompt,
        abortSignal: controller.signal
      })
      // 累计 token 用量
      promptTokens += Math.max(0, Math.round(response.promptTokens ?? 0))
      // 累计输出 token
      completionTokens += Math.max(0, Math.round(response.completionTokens ?? 0))
      // 严格解析与校验 schema，不合法抛错进入重试
      const output = parseClassifierOutput(String(response.text ?? ''))
      // 成功返回
      return {
        output,
        error: '',
        latencyMs: Date.now() - startedAt,
        promptTokens,
        completionTokens,
        timedOut: false
      }
    } catch (error) {
      // 分类失败记录原因，下一轮重试
      lastError = timedOut ? `超时（${params.timeoutMs}ms）` : error instanceof Error ? error.message : '路由分类异常'
    } finally {
      // 清理定时器
      clearTimeout(timer)
      // 解绑外层取消监听
      params.signal?.removeEventListener('abort', onOuterAbort)
    }
  }
  // 全部尝试失败
  return {
    output: null,
    error: lastError,
    latencyMs: Date.now() - startedAt,
    promptTokens,
    completionTokens,
    timedOut
  }
}

/** 路由阶段输入。 */
export interface RouteTurnInput {
  // 用户当前消息
  message: string
  // 最近对话摘要（可选）
  historySummary?: string
  // 可路由专家卡片（已过滤 ready 与 manual）
  cards: SpecialistCard[]
  // 共享路由设置
  settings: MultiAgentSettings
  // 当前模式
  mode: MultiAgentMode
  // 分类器（可为空，为空时只用召回直通/降级）
  classifier?: RouteClassifier | null
  // 语义向量函数（可选）
  embedTexts?: EmbedTextsFn
  // 取消信号
  signal?: AbortSignal
}

/** 执行完整三级路由并返回最终决策。 */
export async function routeTurn(input: RouteTurnInput): Promise<RouteDecision> {
  // 手动模式直接返回 general（不调用召回与模型）
  if (input.mode === 'manual' || input.cards.length === 0) {
    // 返回空候选通用决策
    return buildDecision({
      decision: 'general',
      confidence: 0,
      margin: 0,
      reason: input.mode === 'manual' ? '已关闭自动路由，由当前智能体处理' : '没有可用的垂直专家，由通用助手处理',
      routerKind: 'explicit',
      hits: [],
      latencyMs: 0,
      promptTokens: 0,
      completionTokens: 0
    })
  }
  // Stage1：候选召回
  const recall = await recallSpecialists(input.message, input.cards, {
    settings: input.settings,
    embedTexts: input.embedTexts,
    signal: input.signal
  })
  // 召回为空：保持通用助手
  if (recall.hits.length === 0) {
    // 返回通用决策
    return buildDecision({
      decision: 'general',
      confidence: 0,
      margin: 0,
      reason: '没有匹配当前需求的专家，由通用助手处理',
      routerKind: 'lexical',
      hits: [],
      latencyMs: 0,
      promptTokens: 0,
      completionTokens: 0
    })
  }
  // 强匹配直通：不调用路由模型
  const direct = tryDirectDecision(recall.hits, recall.margin, input.settings, input.mode)
  // 命中直通直接返回
  if (direct) return direct
  // Stage2：按需调用结构化分类器（只有传入 classifier 时才调用）
  const prompt = buildRouteClassifierPrompt({
    message: input.message,
    historySummary: input.historySummary,
    candidates: recall.hits.map((hit) => hit.card)
  })
  // 调用分类器（带超时/重试/严格校验）
  const classified = await callClassifierWithRetry({
    classifier: input.classifier,
    system: ROUTE_CLASSIFIER_SYSTEM_PROMPT,
    prompt,
    timeoutMs: input.settings.routerTimeoutMs,
    maxRetries: input.settings.routerMaxRetries,
    signal: input.signal
  })
  // Stage3：PolicyGate 确定性守卫
  return applyPolicyGate({
    classifierOutput: classified.output,
    hits: recall.hits,
    margin: recall.margin,
    settings: input.settings,
    mode: input.mode,
    classifierError: classified.error || undefined,
    latencyMs: classified.latencyMs,
    promptTokens: classified.promptTokens,
    completionTokens: classified.completionTokens
  })
}