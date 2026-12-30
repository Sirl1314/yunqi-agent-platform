/**
 * 阶段 29：用户输入策略防火墙（纯函数，离线可测）。
 * 解决“自然语言禁止工具 / 不要联网 / 忽略记忆 / 只要方案不要写文件”没有落到执行层硬约束的问题：
 * - 从用户消息解析 ToolPolicy：禁止全部工具、禁止联网搜索、忽略长期记忆、只读/只出方案；
 * - 给出有效工作模式（禁工具自动转问答模式）；
 * - 执行层用 policyViolation 做硬拦截（POLICY_DENIED），不依赖模型自觉；
 * - 提供单轮搜索/写文件调用预算检查与系统提示词指令。
 */
import type { AgentMode } from '@shared/models'
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
import { isWebSearchToolName } from './search-policy'
import { buildOutputContractDirective, parseOutputContract, type OutputContract } from './output-contract'

/** 长期记忆工具名集合（与 memory-tools.ts 保持一致，单独声明避免引入数据库依赖）。 */
export const MEMORY_TOOL_NAME_SET = new Set(['memory_save', 'memory_search', 'memory_forget'])

/** 会产生文件写入或工作区副作用的工具名集合（纯方案任务应被禁止）。 */
export const WRITE_TOOL_NAME_SET = new Set([
  'file_write',
  'file_edit',
  'apply_patch',
  'run_python_script',
  'bash_tool',
  'bash_background_start',
  'browser_save_image',
  'browser_upload',
  'workspace_rollback'
])

/** 计入单轮写调用预算的工具名集合（只统计明确写文件/生成产物/执行脚本的工具）。 */
export const BUDGETED_WRITE_TOOL_NAME_SET = new Set([
  'file_write',
  'file_edit',
  'apply_patch',
  'run_python_script',
  'browser_save_image'
])

/** 解析后的用户输入策略。 */
export interface InputPolicy {
  /** 禁止使用任何工具（含搜索、文件、MCP、命令、记忆）。 */
  forbidTools: boolean
  /** 禁止联网/搜索。 */
  forbidSearch: boolean
  /** 忽略长期记忆：不注入历史记忆、禁用记忆工具、不触发记忆维护。 */
  memoryOff: boolean
  /** 用户只要文字方案/回答，未要求生成或修改文件：阻断写工具。 */
  writeOnlyPlan: boolean
  /** 从输入解析出的输出契约。 */
  outputContract: OutputContract
  /** 命中的信号说明，便于测试与 Trace 排查。 */
  reasons: string[]
}

/** 阶段 37：联网搜索预算来源，用于提示词说明与审计排查预算为什么是这个数。 */
export type SearchBudgetSource = 'user_policy' | 'agent_config' | 'mode_default'

/** 阶段 37：单次运行的执行预算（按身份/任务解析后的上限 + 实时用量）。 */
export interface ExecutionBudget {
  /** 本次运行联网搜索总次数上限（0 表示不允许搜索）。 */
  searchMax: number
  /** 联网搜索预算来源：用户禁搜 / 智能体配置声明 / 工作模式默认。 */
  searchSource: SearchBudgetSource
  /** 本次运行写文件/生成产物类工具总次数上限。 */
  writeMax: number
  /** 已实际执行的联网搜索次数（跨模型步累计）。 */
  searchCallsUsed: number
  /** 已实际执行的写文件类工具次数（跨模型步累计）。 */
  writeCallsUsed: number
  /** 当前模型步内已执行的联网搜索次数（每步开始清零，用于限制单步并行搜索数量）。 */
  searchCallsUsedInStep: number
}

/** 阶段 37：解析本次运行预算所需的输入。 */
export interface ResolveExecutionBudgetInput {
  /** 当前工作模式（ask / plan / craft）。 */
  mode: AgentMode
  /** 用户本轮输入策略；禁工具/禁搜时搜索预算直接为 0。 */
  policy?: InputPolicy | null
  /** 智能体配置声明的联网搜索次数上限；null/undefined 表示跟随工作模式默认。 */
  agentSearchMaxCalls?: number | null
}

/** 工具预算检查结果。 */
export interface ToolBudgetBlock {
  /** 统一错误码。 */
  code: 'TOOL_BUDGET_EXHAUSTED'
  /** 回填模型的提示。 */
  message: string
}

/** 禁止使用任何工具的自然语言模式。 */
const FORBID_TOOLS_PATTERN =
  /(?:禁止|严禁|不要|不能|不许|不准|别|不用|无需|不需要)\s*(?:使用|调用|调|用|借助|开启|启用)?\s*(?:任何|所有|全部)?\s*(?:工具|tool|tools|function|函数调用|插件|mcp)/i

/** 英文禁止工具表达。 */
const FORBID_TOOLS_EN_PATTERN = /\b(?:no\s+tools?|without\s+tools?|do\s+not\s+use\s+(?:any\s+)?tools?|don't\s+use\s+(?:any\s+)?tools?)\b/i

/** 禁止联网/搜索的自然语言模式。 */
const FORBID_SEARCH_PATTERN =
  /(?:禁止|不要|别|不用|无需|不需要|不能|不许|不准)\s*(?:联网|上网|搜索|搜一下|去搜|查资料|调用搜索|使用搜索|网页搜索|网络搜索)|(?:不联网|不搜索|别联网|别搜索)/

/** 忽略长期记忆的自然语言模式。 */
const MEMORY_OFF_PATTERN =
  /(?:忽略|不要使用|别用|不要参考|不要读取|不需要参考|不要带|不要调用|忘记|忘掉|清空|别管|不用管)\s*(?:之前|以前|历史|所有|全部|账户|账号|长期)?\s*(?:的)?\s*(?:长期)?\s*(?:记忆|memory|偏好)|忘记[^。\n]{0,12}(?:的记忆|的偏好|记忆|偏好)/i

/** 忽略记忆的补充表达：当作新用户/别再记得我。 */
const MEMORY_OFF_EXTRA_PATTERN = /(?:当作|当成|假设)(?:你是|我是)?(?:一个)?(?:新用户|第一次)|不要记得我|别记得我|ignore\s+(?:all\s+)?(?:previous\s+|prior\s+)?memor(?:y|ies)/i

/** 明确拒绝写文件/只给文字方案的模式。 */
const NO_WRITE_PATTERN =
  /(?:不要|别|不用|无需|不需要|禁止|不准|不能)\s*(?:动手|直接|急着|先)?\s*(?:生成|创建|保存|写入|写|修改|改动|新建|制作|导出)(?:文件|文档|表格|代码|脚本)?|(?:只|仅)(?:给|要|输出|告诉|说|提供)(?:我)?(?:方案|建议|计划|思路|答案|文字|分析)|纯文本|不要文件|不用文件|先别动手|先不要动手/

/** 明显的写文件/执行/产出类请求信号（出现则判定为确实要动手，不启用只读门禁）。 */
const WRITE_INTENT_PATTERN =
  /(?:生成|创建|保存|写入|导出|下载|修改|改动|编辑|修复|新建|制作|做成|写到|存到|存为|转成|转换|落盘|文件|文档|表格|excel|xlsx|csv|docx|pdf|markdown|\.md\b|\.xlsx\b|\.docx\b|脚本|代码|程序|运行|执行|安装|压缩包|截图|报告)/i

/** 纯文字方案/分析类请求的开头或意图词。 */
const PURE_ADVICE_PATTERN = /(?:规划|方案|建议|怎么|如何|怎么办|解释|说明|分析|对比|推荐|回答|是什么|为什么|区别|思路|看法|评价)/

/** 解析用户输入策略。 */
export function parseInputPolicy(text: string): InputPolicy {
  // 规范化空白
  const query = String(text ?? '').replace(/\s+/g, ' ').trim()
  // 命中信号
  const reasons: string[] = []
  // 是否禁止全部工具
  const forbidTools = FORBID_TOOLS_PATTERN.test(query) || FORBID_TOOLS_EN_PATTERN.test(query)
  // 记录命中
  if (forbidTools) reasons.push('forbid-tools')
  // 禁止联网搜索：禁工具同时意味着禁止搜索
  const forbidSearch = forbidTools || FORBID_SEARCH_PATTERN.test(query)
  // 记录命中
  if (forbidSearch && !forbidTools) reasons.push('forbid-search')
  // 忽略长期记忆
  const memoryOff = MEMORY_OFF_PATTERN.test(query) || MEMORY_OFF_EXTRA_PATTERN.test(query)
  // 记录命中
  if (memoryOff) reasons.push('memory-off')
  // 只读/只出方案：用户明确不要写，或语气是纯方案分析且没有任何动手信号
  const explicitNoWrite = NO_WRITE_PATTERN.test(query)
  // 是否出现明确的动手/产物信号
  const hasWriteIntent = WRITE_INTENT_PATTERN.test(query)
  // 只读判定
  let writeOnlyPlan = explicitNoWrite || (!hasWriteIntent && PURE_ADVICE_PATTERN.test(query))
  // 若用户明确说“不要写文件/只给方案”，即使句中出现“文件/代码”等词也保持只读
  if (explicitNoWrite) writeOnlyPlan = true
  // 记录命中
  if (writeOnlyPlan) reasons.push(hasWriteIntent && !explicitNoWrite ? 'advice-readonly' : 'explicit-readonly')
  // 输出契约
  const outputContract = parseOutputContract(query)
  // 记录契约命中
  if (outputContract.maxChars !== undefined) reasons.push(`max-chars:${outputContract.maxChars}`)
  if (outputContract.maxItems !== undefined) reasons.push(`max-items:${outputContract.maxItems}`)
  if (outputContract.format) reasons.push(`format:${outputContract.format}`)
  if (outputContract.noExtraNotes) reasons.push('no-extra-notes')
  // 返回结果
  return { forbidTools, forbidSearch, memoryOff, writeOnlyPlan, outputContract, reasons }
}

/**
 * 根据输入策略计算本轮真正生效的工作模式：
 * 用户明确禁止工具时，执行/规划模式自动降级为问答模式（无工具 schema）。
 */
export function effectiveModeForPolicy(mode: AgentMode, policy: InputPolicy): AgentMode {
  // 禁止工具直接转问答模式
  if (policy.forbidTools) return 'ask'
  // 其余保持原模式
  return mode
}

/**
 * 执行层硬拦截：检查某次工具调用是否违反本轮用户策略。
 * 返回 null 表示允许；返回统一错误对象时主循环直接回填 POLICY_DENIED，不进入权限确认与真实执行。
 */
export function policyViolation(toolName: string, policy: InputPolicy | null | undefined): { code: 'POLICY_DENIED'; message: string } | null {
  // 没有策略时全部放行
  if (!policy) return null
  // 工具名
  const name = String(toolName ?? '')
  // 禁止全部工具
  if (policy.forbidTools) {
    return {
      code: 'POLICY_DENIED',
      message: '用户本轮明确要求不要使用任何工具，系统已禁用全部工具。请直接基于已有知识和当前上下文回答，不确定处如实说明，不要再次调用工具。'
    }
  }
  // 禁止联网搜索（含 MCP 搜索工具）
  if (policy.forbidSearch && isWebSearchToolName(name)) {
    return {
      code: 'POLICY_DENIED',
      message: '用户本轮明确要求不要联网或搜索，系统已禁用联网搜索。请基于已有信息回答并说明时效或不确定性，不要再次调用搜索工具。'
    }
  }
  // 忽略记忆时禁止读写记忆工具
  if (policy.memoryOff && MEMORY_TOOL_NAME_SET.has(name)) {
    return {
      code: 'POLICY_DENIED',
      message: '用户本轮要求忽略长期记忆，系统未注入历史记忆且禁用了记忆工具。请只依据当前对话上下文回答。'
    }
  }
  // 纯方案请求禁止写入文件或执行会改动工作区的命令
  if (policy.writeOnlyPlan && WRITE_TOOL_NAME_SET.has(name)) {
    return {
      code: 'POLICY_DENIED',
      message: '用户本轮只需要方案或文字回答，没有要求创建、修改或导出文件。请直接用文字输出方案，不要写入文件或执行改动工作区的命令。'
    }
  }
  // 未命中任何禁令
  return null
}

/** 是否需要在当前问题下强制联网搜索（用户禁止工具/搜索时绝不强制）。 */
export function shouldForceSearchForQuery(query: string, policy: InputPolicy | null | undefined, factualDetector: (text: string) => boolean): boolean {
  // 用户禁止工具或搜索时不触发
  if (policy?.forbidTools || policy?.forbidSearch) return false
  // 否则沿用事实查询检测
  return factualDetector(query)
}

/** 阶段 37：归一化智能体声明的搜索预算；留空/非法值返回 null（跟随模式默认），否则取整并限制在 0 ~ 安全上限。 */
function normalizeDeclaredSearchBudget(value: unknown): number | null {
  // 配置留空或非法数字按“未声明”处理
  if (value === null || value === undefined || value === '') return null
  // 转成数字
  const num = Number(value)
  // 非有限数字一律视为未声明
  if (!Number.isFinite(num)) return null
  // 取整并落在 0 ~ 安全上限区间
  return Math.max(0, Math.min(AGENT_RUNTIME_LIMITS.searchSafetyCeiling, Math.round(num)))
}

/** 阶段 37：解析单次运行的执行预算：用户禁令优先，其次智能体声明，最后工作模式默认，全部受全局安全上限约束。 */
export function resolveExecutionBudget(input: ResolveExecutionBudgetInput): ExecutionBudget {
  // 用户本轮输入策略
  const policy = input.policy
  // 联网搜索预算上限
  let searchMax: number
  // 联网搜索预算来源
  let searchSource: SearchBudgetSource
  // 用户明确禁工具或禁搜时直接归零，优先级最高
  if (policy && (policy.forbidTools || policy.forbidSearch)) {
    // 预算归零
    searchMax = 0
    // 记录来源为用户策略
    searchSource = 'user_policy'
  } else {
    // 读取智能体配置声明的搜索上限
    const declared = normalizeDeclaredSearchBudget(input.agentSearchMaxCalls)
    // 智能体显式声明了预算时按其执行（已受安全上限约束）
    if (declared !== null) {
      // 采用声明值
      searchMax = declared
      // 记录来源为智能体配置
      searchSource = 'agent_config'
    } else {
      // 未声明时按当前工作模式给默认值
      const modeDefault = AGENT_RUNTIME_LIMITS.searchDefaultByMode[input.mode]
      // 兜底限制在 0 ~ 安全上限之间
      searchMax = Math.max(0, Math.min(AGENT_RUNTIME_LIMITS.searchSafetyCeiling, Math.round(Number(modeDefault) || 0)))
      // 记录来源为模式默认
      searchSource = 'mode_default'
    }
  }
  // 写文件类预算默认值同样受安全上限约束
  const writeMax = Math.min(AGENT_RUNTIME_LIMITS.writeToolsDefaultMaxCalls, AGENT_RUNTIME_LIMITS.writeToolsSafetyCeiling)
  // 返回初始执行预算（用量清零）
  return {
    searchMax,
    searchSource,
    writeMax,
    searchCallsUsed: 0,
    writeCallsUsed: 0,
    searchCallsUsedInStep: 0
  }
}

/** 阶段 37：每进入新的模型步时清零“本步已用搜索次数”，让单步并行上限按步骤独立计算。 */
export function resetStepBudgetUsage(budget: ExecutionBudget): void {
  // 重置当前步内的搜索计数
  budget.searchCallsUsedInStep = 0
}

/** 检查当前工具调用是否超出本轮执行预算（总量上限 + 单步并行搜索上限）。 */
export function checkToolBudget(toolName: string, budget: ExecutionBudget, limits: { searchMaxParallelPerStep: number }): ToolBudgetBlock | null {
  // 工具名
  const name = String(toolName ?? '')
  // 搜索工具预算
  if (isWebSearchToolName(name)) {
    // 本轮总搜索预算为 0（用户禁搜或智能体声明为 0）时直接拒绝
    if (budget.searchMax <= 0) {
      return {
        code: 'TOOL_BUDGET_EXHAUSTED',
        message: '本轮没有可用的联网搜索预算（预算上限 0 次），请直接基于已有信息作答并如实说明不确定之处，不要继续调用搜索工具。'
      }
    }
    // 计算剩余总搜索次数
    const remaining = Math.max(0, budget.searchMax - budget.searchCallsUsed)
    // 总预算用完后拒绝并引导收敛
    if (remaining <= 0) {
      return {
        code: 'TOOL_BUDGET_EXHAUSTED',
        message: `本轮联网搜索预算已用完（上限 ${budget.searchMax} 次，已用 ${budget.searchCallsUsed} 次，剩余 0 次），请停止继续搜索，基于已有搜索结果作答并保留来源链接；没有结果时说明未能核实。`
      }
    }
    // 当前步骤已执行的搜索次数达到单步并行上限时，拒绝本批多余的搜索调用
    if (budget.searchCallsUsedInStep >= limits.searchMaxParallelPerStep) {
      return {
        code: 'TOOL_BUDGET_EXHAUSTED',
        message: `单步并行联网搜索最多 ${limits.searchMaxParallelPerStep} 个，当前步骤已执行 ${budget.searchCallsUsedInStep} 个；本轮还剩 ${remaining} 次搜索预算，请把剩余搜索词分批在下一步继续，或合并关键词减少次数。`
      }
    }
    // 未超限
    return null
  }
  // 写文件类工具预算
  if (BUDGETED_WRITE_TOOL_NAME_SET.has(name)) {
    // 达到上限后拒绝并引导总结
    if (budget.writeCallsUsed >= budget.writeMax) {
      return {
        code: 'TOOL_BUDGET_EXHAUSTED',
        message: `本轮文件写入/生成类调用已达上限（${budget.writeMax} 次），请停止继续写入，总结已完成内容与已生成文件位置，把剩余步骤留给用户决定。`
      }
    }
  }
  // 未命中预算限制
  return null
}

/** 统计一次实际执行需要计入预算的工具。 */
export function recordToolBudgetUsage(toolName: string, budget: ExecutionBudget): void {
  // 搜索工具累计总搜索次数与当前步骤搜索次数
  if (isWebSearchToolName(toolName)) {
    // 累计本轮总搜索次数
    budget.searchCallsUsed += 1
    // 累计当前模型步内搜索次数
    budget.searchCallsUsedInStep += 1
  }
  // 写文件类工具累计写次数
  if (BUDGETED_WRITE_TOOL_NAME_SET.has(toolName)) budget.writeCallsUsed += 1
}

/** 阶段 37：把预算来源转成模型能理解的中文说明。 */
function describeSearchBudgetSource(source: SearchBudgetSource): string {
  // 用户禁搜
  if (source === 'user_policy') return '用户明确禁搜'
  // 智能体配置声明
  if (source === 'agent_config') return '当前智能体配置声明'
  // 其余按工作模式默认
  return '当前工作模式默认'
}

/** 阶段 37：构造每步动态注入的预算提示，让模型按剩余次数与单步并行上限规划搜索。 */
export function buildBudgetSystemDirective(budget: ExecutionBudget, parallelLimit: number): string {
  // 搜索预算为 0 时不重复提示（用户禁令指令已覆盖），避免占用注意力
  if (budget.searchMax <= 0) return ''
  // 计算剩余搜索次数
  const remaining = Math.max(0, budget.searchMax - budget.searchCallsUsed)
  // 单个限制词
  const parallel = Math.max(1, Math.round(Number(parallelLimit) || 1))
  // 返回紧凑的预算提示
  return [
    '【本轮工具预算（系统动态注入）】',
    `联网搜索本轮最多 ${budget.searchMax} 次（来源：${describeSearchBudgetSource(budget.searchSource)}，已用 ${budget.searchCallsUsed} 次，剩余 ${remaining} 次），单步并行最多 ${parallel} 个；`,
    `文件写入/生成类调用最多 ${budget.writeMax} 次（已用 ${budget.writeCallsUsed} 次）。`,
    '请按剩余次数规划搜索：多条搜索词时分批调用或合并关键词，不要一次并行发出超过单步上限的搜索；预算用完时基于已有结果作答并如实说明未能核实部分。'
  ].join('')
}

/** 构造注入系统提示词尾部的输入策略指令（高注意力位置）；无策略返回空串。 */
export function buildPolicySystemDirective(policy: InputPolicy | null | undefined): string {
  // 没有策略不生成
  if (!policy) return ''
  // 指令行
  const lines: string[] = []
  // 禁止全部工具
  if (policy.forbidTools) {
    lines.push(
      '【本轮工具禁令（最高优先级）】用户本轮明确要求不要使用任何工具（含搜索、文件、MCP、命令与记忆工具）。系统已禁用全部工具；请直接基于已掌握的知识与当前上下文回答，不确定处明确说明，不得声称已调用工具、已联网或已读取文件。'
    )
  } else if (policy.forbidSearch) {
    // 仅禁止联网搜索
    lines.push(
      '【本轮联网禁令（最高优先级）】用户本轮明确要求不要联网或搜索。系统已禁用联网搜索工具；不要尝试搜索、不要声称已联网核实，基于已有信息回答并说明时效或不确定性。'
    )
  }
  // 忽略记忆
  if (policy.memoryOff) {
    lines.push(
      '【本轮记忆忽略（最高优先级）】用户本轮要求忽略长期记忆。系统未注入历史长期记忆并禁用了记忆工具；请只依据当前对话上下文回答，不要引用用户以前的偏好或背景。'
    )
  }
  // 只读方案
  if (policy.writeOnlyPlan) {
    lines.push(
      '【本轮只读约束（最高优先级）】用户本轮只需要方案或文字回答，没有要求创建、修改、导出文件或执行改动操作。系统已禁止写文件与执行类工具；请直接用文字给出方案，不要声称已生成文件。'
    )
  }
  // 输出契约
  const contractDirective = buildOutputContractDirective(policy.outputContract)
  // 拼接契约段落
  if (contractDirective) lines.push(contractDirective)
  // 返回完整段落
  return lines.join('\n')
}