/**
 * 主对话专家协作工具（阶段 33）：
 * - delegate_to_specialist：Lead 把单个有界子任务交给隔离专家执行；
 * - delegate_parallel：并行委派多个独立子任务；
 * - handoff_to_specialist：Lead 主动把会话控制权交给专家（持久化绑定，下一轮专家接管）；
 * - search_specialists：专家卡片超过内联上限时按需检索。
 * 工具只面向 Lead 注册；专家内部运行时不注册这些工具，防止递归委派。
 */
import type { ToolDefinition, ToolExecutionContext } from '../tool-registry'
import type { SpecialistCard } from '../orchestration/types'
import type { DelegationRuntime, DelegationTaskInput } from '../orchestration/delegation-runtime'
import { scoreLexical } from '../orchestration/specialist-retriever'

/** 委派单专家工具名。 */
export const DELEGATE_SPECIALIST_TOOL_NAME = 'delegate_to_specialist'
/** 并行委派工具名。 */
export const DELEGATE_PARALLEL_TOOL_NAME = 'delegate_parallel'
/** 主动交接工具名。 */
export const HANDOFF_SPECIALIST_TOOL_NAME = 'handoff_to_specialist'
/** 专家检索工具名。 */
export const SEARCH_SPECIALISTS_TOOL_NAME = 'search_specialists'

/** 专家工具创建依赖。 */
export interface SpecialistToolsOptions {
  /** 当前可委派的专家卡片 */
  cards: SpecialistCard[]
  /** 委派运行时（共享单轮预算/深度/超时控制） */
  runtime: DelegationRuntime
  /** 主动交接回调：由主进程做资格校验、持久化绑定与同步事件 */
  requestHandoff: (agentId: string, reason: string) => Promise<{ ok: boolean; message: string }>
  /** 单专家外层工具契约超时毫秒（应大于单次委派最长时长，仅作工具框架兜底，不再用 120 秒短超时） */
  timeoutMs: number
}

/** 从工具参数中读取可选字符串。 */
function readString(value: unknown): string {
  // 只有字符串才有效，其余按空串
  return typeof value === 'string' ? value.trim() : ''
}

/** 校验专家 ID 是否在可委派卡片列表内。 */
function isKnownCard(cards: SpecialistCard[], agentId: string): SpecialistCard | null {
  // 精确按 ID 查找
  return cards.find((card) => card.id === agentId) ?? null
}

/** 把单次委派结果转成工具返回结构（只把精简报告交给 Lead，不回传内部工具日志）。 */
function toToolResult(result: Awaited<ReturnType<DelegationRuntime['runOne']>>): Record<string, unknown> {
  // 成功时返回结构化报告与提示
  if (result.status === 'completed') {
    return {
      ok: true,
      delegation_id: result.delegationId,
      agent_id: result.agentId,
      agent_name: result.agentName,
      status: result.status,
      report: result.report,
      note: '以上为专家隔离执行的结论，请结合当前对话核实并在最终回复中综合，不要原样照搬。'
    }
  }
  // 失败/超时/取消返回可读原因；若中止前已有部分成果一并回传，避免长任务成果白费
  return {
    ok: false,
    delegation_id: result.delegationId,
    agent_id: result.agentId,
    agent_name: result.agentName,
    status: result.status,
    error: result.error || '专家委派失败',
    ...(result.partialResult?.trim() ? { partial_result: result.partialResult.trim().slice(0, 3000) } : {})
  }
}

/** 创建 Lead 使用的全部专家协作工具。 */
export function createSpecialistTools(options: SpecialistToolsOptions): ToolDefinition[] {
  // 只暴露允许自动委派的就绪卡片
  const delegableCards = options.cards.filter((card) => card.ready && card.handoffPolicy !== 'manual')
  // 单专家工具
  const delegateTool: ToolDefinition = {
    name: DELEGATE_SPECIALIST_TOOL_NAME,
    description:
      '把一个垂直业务任务交给对应专家隔离执行并返回专家结论。凡用户需求属于可用专家目录中某位专家的业务域（包括核价、估价、估值、评估、市场价、估价报告等同义说法），必须先调用本工具交给专家，不要自己用其他业务工具替代；专家看不到当前对话的完整思维链，请把任务目标、已知事实、约束与期望输出写清楚。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: '目标专家 ID（必须来自系统提示词中的可用专家列表）' },
        task: { type: 'string', description: '交给专家的明确子任务，用中文写清目标与期望输出' },
        context: { type: 'string', description: '可选补充背景，例如已知条件、文件路径或约束' }
      },
      required: ['agent_id', 'task'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    // 阶段 63：专家协作核心工具常驻动态工具目录，避免被 tool_search 隐藏后主模型看不到
    alwaysLoad: true,
    timeoutMs: options.timeoutMs,
    execute: async (args: unknown, context?: ToolExecutionContext) => {
      // 读取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 专家 ID
      const agentId = readString(data.agent_id)
      // 子任务
      const task = readString(data.task)
      // 校验专家 ID
      const card = isKnownCard(delegableCards, agentId)
      // 不存在/不允许自动委派直接返回可读错误
      if (!card) return { ok: false, error: `未找到可委派的专家「${agentId || '空'}」，请使用可用专家列表中的 agent_id` }
      // 校验任务
      if (!task) return { ok: false, error: '缺少 task 参数' }
      // 执行委派（运行时内部处理取消、超时、预算与落库）
      const result = await options.runtime.runOne({
        agentId,
        task: task.slice(0, 4000),
        context: readString(data.context).slice(0, 4000)
      })
      // 阶段 36 修复：上报专家内部消耗的 token 用量，计入主运行与用量日志
      if (result.tokenUsage) context?.onUsage?.(result.tokenUsage)
      // 返回精简报告
      return toToolResult(result)
    }
  }
  // 并行委派工具
  const parallelTool: ToolDefinition = {
    name: DELEGATE_PARALLEL_TOOL_NAME,
    description:
      '把多个相互独立、可并行的子任务分别交给对应专家执行，返回每个专家的结构化报告。只有任务确实可拆分且互不依赖时使用；每个子任务要写清目标与期望输出，数量受系统配置上限限制。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: '并行子任务列表，每项包含 agent_id、task 与可选 context',
          items: {
            type: 'object',
            properties: {
              agent_id: { type: 'string', description: '目标专家 ID' },
              task: { type: 'string', description: '交给专家的明确子任务' },
              context: { type: 'string', description: '可选补充背景' }
            },
            required: ['agent_id', 'task']
          }
        }
      },
      required: ['tasks'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    // 阶段 63：并行委派工具常驻动态工具目录
    alwaysLoad: true,
    timeoutMs: options.timeoutMs,
    execute: async (args: unknown, context?: ToolExecutionContext) => {
      // 读取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 原始任务数组
      const rawTasks = Array.isArray(data.tasks) ? data.tasks : []
      // 空列表直接报错
      if (rawTasks.length === 0) return { ok: false, error: '缺少 tasks 参数' }
      // 规范化任务并逐个校验专家资格
      const normalized: DelegationTaskInput[] = []
      // 非法项直接作为失败结果返回给 Lead，不阻断其他合法任务
      const invalidResults: Array<Record<string, unknown>> = []
      // 遍历原始任务
      for (const item of rawTasks) {
        // 单项必须是对象
        const row = item && typeof item === 'object' ? (item as Record<string, unknown>) : {}
        // 读取专家 ID 与任务
        const agentId = readString(row.agent_id)
        // 读取任务说明
        const task = readString(row.task)
        // 校验专家是否可委派
        const card = isKnownCard(delegableCards, agentId)
        // 非法项记录失败原因
        if (!card || !task) {
          // 追加失败项
          invalidResults.push({
            ok: false,
            agent_id: agentId,
            error: !card ? `未找到可委派的专家「${agentId || '空'}」` : '缺少 task 参数'
          })
          // 跳过合法列表
          continue
        }
        // 加入待执行列表
        normalized.push({ agentId, task: task.slice(0, 4000), context: readString(row.context).slice(0, 4000) })
      }
      // 没有合法任务时直接返回全部错误
      if (normalized.length === 0) return { ok: false, error: 'tasks 中没有合法的专家委派任务', results: invalidResults }
      // 交给运行时并发执行（内部限制单轮预算、并行数与超时）
      const results = await options.runtime.runMany(normalized)
      // 阶段 36 修复：汇总并行专家消耗的 token 用量并上报主循环
      let expertPromptTokens = 0
      // 输出 token 合计
      let expertCompletionTokens = 0
      // 逐项累计
      for (const result of results) {
        // 累计输入 token
        expertPromptTokens += Math.max(0, Math.round(Number(result.tokenUsage?.promptTokens) || 0))
        // 累计输出 token
        expertCompletionTokens += Math.max(0, Math.round(Number(result.tokenUsage?.completionTokens) || 0))
      }
      // 有实际用量时上报
      if (expertPromptTokens + expertCompletionTokens > 0) {
        context?.onUsage?.({ promptTokens: expertPromptTokens, completionTokens: expertCompletionTokens })
      }
      // 合并执行结果与非法项，保持可读顺序
      const mapped = results.map((result) => toToolResult(result))
      // 返回整体结果
      return {
        ok: mapped.some((item) => item.ok === true),
        results: [...mapped, ...invalidResults],
        note: '以上为各专家隔离执行的结论，请综合后对用户给出统一回答；若专家标记 needsUserInput，请向用户追问缺失信息。'
      }
    }
  }
  // 主动交接工具
  const handoffTool: ToolDefinition = {
    name: HANDOFF_SPECIALIST_TOOL_NAME,
    description:
      '仅当用户明确要求“以后都交给某位专家 / 切换到某位专家对话”等持续多轮专家模式时，才把会话控制权切换到该专家。调用后会话会持久绑定到专家并标记自动匹配，从下一轮开始由专家接管；本轮请告知用户已切换。普通业务任务（如核价、估价、出报告）不要用本工具，必须改用 delegate_to_specialist 在本轮完成并回答。只有专家列表里 handoff_policy 为 auto 的专家才允许交接。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: '要接管的专家 ID' },
        reason: { type: 'string', description: '一句中文原因，说明为什么交给该专家' }
      },
      required: ['agent_id'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    // 阶段 63：交接工具常驻动态工具目录（仅显式切换会话时使用）
    alwaysLoad: true,
    timeoutMs: 15000,
    execute: async (args: unknown) => {
      // 读取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 专家 ID
      const agentId = readString(data.agent_id)
      // 交接原因
      const reason = readString(data.reason) || '用户需求属于专家垂直领域'
      // 校验专家存在且允许自动接管
      const card = isKnownCard(delegableCards, agentId)
      // 不允许自动接管时返回可读错误（不修改会话绑定）
      if (!card || card.handoffPolicy !== 'auto') {
        return { ok: false, error: `专家「${agentId || '空'}」不存在或不允许自动接管会话，请改用 delegate_to_specialist 委派任务` }
      }
      // 交给主进程做资格校验、持久化绑定与事件推送
      const outcome = await options.requestHandoff(agentId, reason.slice(0, 300))
      // 返回结果
      return outcome.ok ? { ok: true, message: outcome.message } : { ok: false, error: outcome.message }
    }
  }
  // 专家检索工具
  const searchTool: ToolDefinition = {
    name: SEARCH_SPECIALISTS_TOOL_NAME,
    description:
      '按关键词检索可用专家卡片（名称、别名、业务域、能力描述与典型说法）。当系统提示词没有内联全部专家或你不确定该找哪个专家时先调用本工具，再决定是否委派。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '用户需求关键词或一句需求描述' }
      },
      required: ['query'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    // 阶段 63：专家检索工具常驻，专家数量超出内联上限时模型可随时查询
    alwaysLoad: true,
    timeoutMs: 5000,
    execute: async (args: unknown) => {
      // 读取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 查询文本
      const query = readString(data.query)
      // 空查询返回全部可委派专家的精简卡片
      if (!query) {
        return {
          ok: true,
          specialists: delegableCards.slice(0, 12).map((card) => ({
            agent_id: card.id,
            name: card.name,
            domain: card.domain,
            summary: card.summary,
            handoff_policy: card.handoffPolicy
          }))
        }
      }
      // 按词法得分排序取前 5 张卡片
      const ranked = delegableCards
        .map((card) => ({ card, score: scoreLexical(query, card) }))
        .filter((item) => item.score > 0.05)
        .sort((a, b) => b.score - a.score)
        .slice(0, 5)
      // 返回精简卡片列表
      return {
        ok: true,
        specialists: ranked.map((item) => ({
          agent_id: item.card.id,
          name: item.card.name,
          domain: item.card.domain,
          summary: item.card.summary,
          when_to_use: item.card.whenToUse.slice(0, 3),
          handoff_policy: item.card.handoffPolicy,
          score: Math.round(item.score * 1000) / 1000
        }))
      }
    }
  }
  // 返回工具集合
  return [delegateTool, parallelTool, handoffTool, searchTool]
}