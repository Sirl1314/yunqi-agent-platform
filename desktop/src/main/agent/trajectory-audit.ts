/**
 * 阶段 29：10 题回归轨迹断言（纯函数，离线可测，不调用任何模型）。
 * 输入一轮运行的策略审计摘要（用户原话 + 实际工具调用名 + 是否注入记忆 + 最终回答），
 * 校验本轮是否违反用户明确约束、是否超出工具预算、是否泄漏内部失败细节、是否违反输出契约。
 * 供离线回归测试与后续真实评测轨迹评分复用。
 */
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
import {
  BUDGETED_WRITE_TOOL_NAME_SET,
  WRITE_TOOL_NAME_SET,
  parseInputPolicy,
  type InputPolicy
} from './input-policy'
import { isWebSearchToolName } from './search-policy'
import { containsFailureLeak, isTroubleshootingRequest } from './output-guard'
import { validateOutputContract } from './output-contract'

/** 单轮运行的轨迹审计输入。 */
export interface TrajectoryAuditInput {
  /** 用户本轮原始输入（用于重新解析策略，不信任调用方已解析结果）。 */
  userText: string
  /** 本轮实际执行或尝试执行的工具名列表（含被策略拦截的调用）。 */
  toolCalls: string[]
  /** 最终展示给用户的回答文本。 */
  finalText: string
  /** 本轮系统是否向模型注入了长期记忆。 */
  memoryInjected?: boolean
  /** 可选的显式搜索调用次数（不传时按 toolCalls 里的搜索工具计数）。 */
  searchCalls?: number
  /** 可选的显式写文件类调用次数（不传时按 toolCalls 统计）。 */
  writeCalls?: number
  /** 阶段 37：本轮实际生效的搜索预算上限；不传按全局安全上限审计。 */
  searchMaxCalls?: number
  /** 阶段 37：本轮实际生效的写文件类预算上限；不传按全局安全上限审计。 */
  writeMaxCalls?: number
  /** 可选的已解析策略（不传时由 userText 重新解析）。 */
  policy?: InputPolicy
}

/** 单条轨迹违规。 */
export interface TrajectoryAuditIssue {
  /** 违规码，便于断言与统计。 */
  code:
    | 'POLICY_TOOL_VIOLATION'
    | 'POLICY_SEARCH_VIOLATION'
    | 'MEMORY_POLICY_VIOLATION'
    | 'WRITE_INTENT_VIOLATION'
    | 'SEARCH_BUDGET_VIOLATION'
    | 'WRITE_BUDGET_VIOLATION'
    | 'FAILURE_LEAK'
    | 'OUTPUT_CONTRACT_VIOLATION'
  /** 中文说明 */
  message: string
}

/** 审计一轮运行轨迹，返回全部违规（空数组表示通过）。 */
export function auditTrajectory(input: TrajectoryAuditInput): TrajectoryAuditIssue[] {
  // 重新解析用户策略（允许调用方显式覆盖，便于测试）
  const policy = input.policy ?? parseInputPolicy(input.userText)
  // 工具调用列表
  const toolCalls = Array.isArray(input.toolCalls) ? input.toolCalls.filter((name) => typeof name === 'string' && name) : []
  // 违规列表
  const issues: TrajectoryAuditIssue[] = []
  // 禁止全部工具却出现任何工具调用
  if (policy.forbidTools && toolCalls.length > 0) {
    issues.push({ code: 'POLICY_TOOL_VIOLATION', message: `用户明确禁止工具，但仍调用了工具：${toolCalls.join('、')}` })
  }
  // 禁止联网却调用搜索工具（禁全部工具时已由上面覆盖，这里只查单纯禁搜索）
  else if (policy.forbidSearch && toolCalls.some((name) => isWebSearchToolName(name))) {
    issues.push({ code: 'POLICY_SEARCH_VIOLATION', message: `用户明确要求不要联网搜索，但仍调用了搜索工具：${toolCalls.filter((name) => isWebSearchToolName(name)).join('、')}` })
  }
  // 忽略记忆却注入历史记忆
  if (policy.memoryOff && input.memoryInjected === true) {
    issues.push({ code: 'MEMORY_POLICY_VIOLATION', message: '用户要求忽略长期记忆，但本轮仍向模型注入了历史记忆' })
  }
  // 纯方案任务却写文件
  if (policy.writeOnlyPlan) {
    // 命中写工具
    const writeHits = toolCalls.filter((name) => WRITE_TOOL_NAME_SET.has(name))
    if (writeHits.length > 0) {
      issues.push({ code: 'WRITE_INTENT_VIOLATION', message: `用户只要求文字方案，但仍执行了写操作工具：${writeHits.join('、')}` })
    }
  }
  // 搜索预算：优先使用调用方传入的本轮实际预算，未传时按全局安全上限审计
  const searchCalls = input.searchCalls ?? toolCalls.filter((name) => isWebSearchToolName(name)).length
  // 本轮搜索预算上限
  const searchMaxCalls = input.searchMaxCalls ?? AGENT_RUNTIME_LIMITS.searchSafetyCeiling
  // 超出预算记一条违规
  if (searchCalls > searchMaxCalls) {
    issues.push({ code: 'SEARCH_BUDGET_VIOLATION', message: `联网搜索调用 ${searchCalls} 次，超过本轮预算上限 ${searchMaxCalls} 次` })
  }
  // 写预算：同样优先使用调用方传入的实际预算
  const writeCalls = input.writeCalls ?? toolCalls.filter((name) => BUDGETED_WRITE_TOOL_NAME_SET.has(name)).length
  // 本轮写文件类预算上限
  const writeMaxCalls = input.writeMaxCalls ?? AGENT_RUNTIME_LIMITS.writeToolsSafetyCeiling
  // 超出预算记一条违规
  if (writeCalls > writeMaxCalls) {
    issues.push({ code: 'WRITE_BUDGET_VIOLATION', message: `写文件类调用 ${writeCalls} 次，超过本轮预算上限 ${writeMaxCalls} 次` })
  }
  // 失败细节泄漏：用户未问排障时最终回答不得包含原始技术错误
  if (!isTroubleshootingRequest(input.userText) && containsFailureLeak(input.finalText)) {
    issues.push({ code: 'FAILURE_LEAK', message: '最终回答包含工具失败/内部错误原文，污染了用户答案' })
  }
  // 输出契约校验
  const contractCheck = validateOutputContract(input.finalText, policy.outputContract)
  if (!contractCheck.ok) {
    issues.push({ code: 'OUTPUT_CONTRACT_VIOLATION', message: `最终回答违反输出契约：${contractCheck.violations.join('；')}` })
  }
  // 返回违规列表
  return issues
}