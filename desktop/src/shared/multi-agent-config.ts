/**
 * 主对话多智能体路由与专家协作共享配置（阶段 33）。
 * 所有阈值、超时、并发与开关集中在这里，主进程调度、设置页与离线测试共用同一份默认值，
 * 禁止在业务代码里散落魔法数字；用户可在设置页覆盖并持久化到本地库。
 */

// 引用集中运行时上限，专家最长时长与主任务硬保护上限保持同一事实来源
import { AGENT_RUNTIME_LIMITS } from './agent-runtime-limits'

/** 路由运行模式：smart=自动接管+委派 / delegate_only=仅委派不接管 / manual=全部手动。 */
export type MultiAgentMode = 'smart' | 'delegate_only' | 'manual'

/** 路由设置结构（可被用户设置覆盖的子集）。 */
export interface MultiAgentSettings {
  /** 多智能体路由总开关 */
  enabled: boolean
  /** 运行模式 */
  mode: MultiAgentMode
  /** 路由分类模型配置 ID；空串表示回退当前对话模型 */
  routerModelProfileId: string
  /** 路由分类单次模型调用超时（毫秒） */
  routerTimeoutMs: number
  /** 路由分类失败后的最多重试次数 */
  routerMaxRetries: number
  /** 候选召回 TopK */
  candidateTopK: number
  /** 系统提示词内联专家卡片上限，超出改用 search_specialists 工具 */
  inlineCardLimit: number
  /** 自动接管所需最低置信度 */
  handoffConfidence: number
  /** 自动委派所需最低置信度 */
  delegateConfidence: number
  /** 第一候选与第二候选最小分差，避免歧义误路由 */
  minMargin: number
  /** 单轮最多委派次数 */
  maxDelegationsPerTurn: number
  /** 并行委派最大并发数 */
  maxParallelDelegations: number
  /** 最大委派深度（1 表示专家内部不可再委派） */
  maxDelegationDepth: number
  /** 单次委派无进展看门狗超时（毫秒）：专家持续产生模型输出或工具调用就重置，不再按整段总时长 120 秒硬切 */
  delegationIdleTimeoutMs: number
  /** 单次委派最长总时长（毫秒）：支持数小时复杂房产分析任务，达到后才强制终止并保留检查点 */
  delegationMaxDurationMs: number
  /** 是否启用本地向量语义召回（失败自动降级词法召回） */
  embeddingRecallEnabled: boolean
  /** 是否启用词法召回 */
  lexicalRecallEnabled: boolean
  /** 词法/语义强匹配直通阈值（无需调用路由模型即可判定） */
  strongMatchThreshold: number
}

/** 默认配置：所有运行路径与测试必须从这里取默认值。 */
export const MULTI_AGENT_DEFAULTS: MultiAgentSettings = {
  // 默认开启自动路由
  enabled: true,
  // 默认智能接管 + 委派
  mode: 'smart',
  // 默认复用当前模型作路由分类
  routerModelProfileId: '',
  // 阶段 36 修复：路由分类复用当前对话模型时，慢推理模型单次响应常超过 2.5 秒，原 2500ms 会让路由始终超时降级；提高到 15 秒
  routerTimeoutMs: 15000,
  // 路由模型重试 1 次
  routerMaxRetries: 1,
  // 召回 Top5
  candidateTopK: 5,
  // 内联最多 8 张专家卡片
  inlineCardLimit: 8,
  // 自动接管置信度阈值
  handoffConfidence: 0.82,
  // 自动委派置信度阈值
  delegateConfidence: 0.6,
  // 最小候选分差
  minMargin: 0.15,
  // 单轮最多委派 4 次
  maxDelegationsPerTurn: 4,
  // 并行委派最多 3 路
  maxParallelDelegations: 3,
  // 委派深度 1（专家内不再委派）
  maxDelegationDepth: 1,
  // 专家连续 5 分钟没有任何模型输出或工具调用才判定卡死，避免长分析任务被短超时误杀
  delegationIdleTimeoutMs: 5 * 60_000,
  // 单次委派最长时长与主任务硬保护上限一致（默认 8 小时），支持 3 小时以上长任务
  delegationMaxDurationMs: AGENT_RUNTIME_LIMITS.hardTotalTimeoutMs,
  // 默认开启 embedding 召回（运行环境不支持时自动跳过）
  embeddingRecallEnabled: true,
  // 默认开启词法召回
  lexicalRecallEnabled: true,
  // 高分强匹配直通阈值
  strongMatchThreshold: 0.9
}

/** 数值收敛到指定区间，非法值回退默认值。 */
function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  // 转成数字
  const num = Number(value)
  // 非有限数字直接回退默认值
  if (!Number.isFinite(num)) return fallback
  // 夹在合法区间内
  return Math.min(max, Math.max(min, num))
}

/** 归一化路由模式，非法值回退 smart。 */
function normalizeMode(value: unknown): MultiAgentMode {
  // 只接受三种合法枚举
  if (value === 'smart' || value === 'delegate_only' || value === 'manual') return value
  // 其他情况回退默认
  return MULTI_AGENT_DEFAULTS.mode
}

/** 把任意来源（数据库 JSON / IPC 入参）归一化为完整合法的路由设置。 */
export function normalizeMultiAgentSettings(raw: unknown): MultiAgentSettings {
  // 只接受对象，其余按空对象处理
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  // 逐字段收敛，禁止出现 NaN、越界阈值或未知枚举
  return {
    // 总开关：仅明确 false 才关闭
    enabled: source.enabled !== false,
    // 运行模式
    mode: normalizeMode(source.mode),
    // 路由模型 ID 限制长度
    routerModelProfileId: typeof source.routerModelProfileId === 'string' ? source.routerModelProfileId.trim().slice(0, 120) : '',
    // 超时 500ms ~ 30s
    routerTimeoutMs: Math.round(clampNumber(source.routerTimeoutMs, MULTI_AGENT_DEFAULTS.routerTimeoutMs, 500, 30000)),
    // 重试 0 ~ 3 次
    routerMaxRetries: Math.round(clampNumber(source.routerMaxRetries, MULTI_AGENT_DEFAULTS.routerMaxRetries, 0, 3)),
    // TopK 1 ~ 20
    candidateTopK: Math.round(clampNumber(source.candidateTopK, MULTI_AGENT_DEFAULTS.candidateTopK, 1, 20)),
    // 内联卡片 1 ~ 30
    inlineCardLimit: Math.round(clampNumber(source.inlineCardLimit, MULTI_AGENT_DEFAULTS.inlineCardLimit, 1, 30)),
    // 接管置信度 0 ~ 1
    handoffConfidence: clampNumber(source.handoffConfidence, MULTI_AGENT_DEFAULTS.handoffConfidence, 0, 1),
    // 委派置信度 0 ~ 1
    delegateConfidence: clampNumber(source.delegateConfidence, MULTI_AGENT_DEFAULTS.delegateConfidence, 0, 1),
    // 最小分差 0 ~ 1
    minMargin: clampNumber(source.minMargin, MULTI_AGENT_DEFAULTS.minMargin, 0, 1),
    // 单轮委派 1 ~ 12 次
    maxDelegationsPerTurn: Math.round(clampNumber(source.maxDelegationsPerTurn, MULTI_AGENT_DEFAULTS.maxDelegationsPerTurn, 1, 12)),
    // 并行数 1 ~ 6
    maxParallelDelegations: Math.round(clampNumber(source.maxParallelDelegations, MULTI_AGENT_DEFAULTS.maxParallelDelegations, 1, 6)),
    // 深度 1 ~ 3
    maxDelegationDepth: Math.round(clampNumber(source.maxDelegationDepth, MULTI_AGENT_DEFAULTS.maxDelegationDepth, 1, 3)),
    // 专家无进展超时 30s ~ 30min；旧配置的 delegationTimeoutMs 忽略，避免历史保存的 120 秒继续误切长任务
    delegationIdleTimeoutMs: Math.round(
      clampNumber(source.delegationIdleTimeoutMs, MULTI_AGENT_DEFAULTS.delegationIdleTimeoutMs, 30_000, 30 * 60_000)
    ),
    // 专家最长时长 5min ~ 12h
    delegationMaxDurationMs: Math.round(
      clampNumber(source.delegationMaxDurationMs, MULTI_AGENT_DEFAULTS.delegationMaxDurationMs, 5 * 60_000, 12 * 60 * 60_000)
    ),
    // 语义召回开关：仅明确 false 才关闭
    embeddingRecallEnabled: source.embeddingRecallEnabled !== false,
    // 词法召回开关：仅明确 false 才关闭
    lexicalRecallEnabled: source.lexicalRecallEnabled !== false,
    // 强匹配阈值 0 ~ 1
    strongMatchThreshold: clampNumber(source.strongMatchThreshold, MULTI_AGENT_DEFAULTS.strongMatchThreshold, 0, 1)
  }
}