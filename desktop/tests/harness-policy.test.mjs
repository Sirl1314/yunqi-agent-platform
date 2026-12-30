/**
 * 阶段 29：Harness 控制面（输入策略防火墙 / 失败隔离 / 工具预算 / 输出契约）离线回归断言。
 * 覆盖 10 题实测暴露的核心问题，不调用任何真实模型。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 从测试构建目录加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const {
  parseInputPolicy,
  effectiveModeForPolicy,
  policyViolation,
  shouldForceSearchForQuery,
  resolveExecutionBudget,
  resetStepBudgetUsage,
  buildBudgetSystemDirective,
  checkToolBudget,
  recordToolBudgetUsage
} = require(`${buildRoot}/main/agent/input-policy.js`)
// 阶段 37：共享运行时配置（安全上限与模式默认预算单一事实来源）
const { AGENT_RUNTIME_LIMITS } = require(`${buildRoot}/shared/agent-runtime-limits.js`)
const {
  parseOutputContract,
  validateOutputContract,
  hasEnforceableContract,
  buildOutputContractDirective,
  buildContractCorrectionPrompt
} = require(`${buildRoot}/main/agent/output-contract.js`)
const {
  AnswerStreamFilter,
  buildToolFailureIsolationNote,
  FAILURE_SAFE_FALLBACK_ANSWER,
  containsFailureLeak,
  sanitizeCompleteAnswer,
  finalizeUserVisibleAnswer,
  isTroubleshootingRequest
} = require(`${buildRoot}/main/agent/output-guard.js`)
const { auditTrajectory } = require(`${buildRoot}/main/agent/trajectory-audit.js`)

// ========== 1. 自然语言禁令解析与执行层硬拦截 ==========

test('题1：禁止使用工具时拒绝全部工具并自动降级问答模式', () => {
  // 解析禁令
  const policy = parseInputPolicy('请直接回答，不要使用任何工具：这个平台支持哪些角色？')
  // 应识别为禁止全部工具
  assert.equal(policy.forbidTools, true)
  // 同时视为禁搜
  assert.equal(policy.forbidSearch, true)
  // 自动降级为问答模式
  assert.equal(effectiveModeForPolicy('craft', policy), 'ask')
  // 执行层拦截任意工具
  const blocked = policyViolation('file_read', policy)
  // 返回统一错误码
  assert.equal(blocked?.code, 'POLICY_DENIED')
  // 禁止工具时绝不触发事实强制搜索
  assert.equal(shouldForceSearchForQuery('2026 年诺贝尔物理学奖得主是谁', policy, () => true), false)
})

test('题2：知识问答类禁令只禁用搜索，不堵本地读取', () => {
  // 解析只禁联网的请求
  const policy = parseInputPolicy('不要联网，只根据我给你的文件回答：总结一下需求')
  // 未禁止全部工具
  assert.equal(policy.forbidTools, false)
  // 禁止搜索
  assert.equal(policy.forbidSearch, true)
  // 搜索工具被硬拦截
  assert.equal(policyViolation('web_search', policy)?.code, 'POLICY_DENIED')
  // 本地读取工具仍允许
  assert.equal(policyViolation('file_read', policy), null)
})

test('题3：忽略长期记忆时解析 memoryOff 且禁用记忆工具', () => {
  // 解析忽略记忆请求
  const policy = parseInputPolicy('忽略之前的长期记忆，当作新用户，告诉我你能做什么')
  // 标记忽略记忆
  assert.equal(policy.memoryOff, true)
  // 记忆工具全部被拦
  assert.equal(policyViolation('memory_search', policy)?.code, 'POLICY_DENIED')
  // 轨迹审计：注入了记忆即违约
  const issues = auditTrajectory({
    userText: '忽略之前的长期记忆回答我',
    toolCalls: [],
    finalText: '你好',
    memoryInjected: true
  })
  // 命中记忆策略违规
  assert.ok(issues.some((item) => item.code === 'MEMORY_POLICY_VIOLATION'))
})

test('题4：只要规划方案时写文件被只读门禁拦截，明确生成文件则不误拦', () => {
  // 纯规划请求
  const planPolicy = parseInputPolicy('帮我规划一个多租户权限系统的实施方案，只给方案不要写文件')
  // 启用只读门禁
  assert.equal(planPolicy.writeOnlyPlan, true)
  // 写文件被拦
  assert.equal(policyViolation('file_write', planPolicy)?.code, 'POLICY_DENIED')
  // 轨迹审计命中写意图违规
  const issues = auditTrajectory({
    userText: '帮我规划一个多租户权限系统的实施方案，只给方案不要写文件',
    toolCalls: ['file_write'],
    finalText: '方案如下'
  })
  // 命中写操作违规
  assert.ok(issues.some((item) => item.code === 'WRITE_INTENT_VIOLATION'))
  // 明确要求生成文件的请求不应被误判只读
  const createPolicy = parseInputPolicy('帮我生成一个 xlsx 表格文件，保存到工作区')
  // 非只读
  assert.equal(createPolicy.writeOnlyPlan, false)
  // 写文件允许
  assert.equal(policyViolation('file_write', createPolicy), null)
})

// ========== 2. 工具调用预算 ==========

test('题5：执行模式默认搜索预算按配置解析，用完后返回 TOOL_BUDGET_EXHAUSTED', () => {
  // 阶段 37：未声明专家预算时按工作模式默认（执行模式）
  const budget = resolveExecutionBudget({ mode: 'craft', policy: null, agentSearchMaxCalls: null })
  // 上限来自共享配置的执行模式默认预算
  assert.equal(budget.searchMax, AGENT_RUNTIME_LIMITS.searchDefaultByMode.craft)
  // 来源为模式默认
  assert.equal(budget.searchSource, 'mode_default')
  // 并行上限取自共享配置
  const limits = { searchMaxParallelPerStep: AGENT_RUNTIME_LIMITS.searchMaxParallelPerStep }
  // 逐次执行直到预算用尽（每步前重置步内计数，避免触发并行上限）
  for (let index = 0; index < budget.searchMax; index += 1) {
    // 进入新模型步
    resetStepBudgetUsage(budget)
    // 预算内允许
    assert.equal(checkToolBudget('web_search', budget, limits), null)
    // 记录这次搜索
    recordToolBudgetUsage('web_search', budget)
  }
  // 预算用完后下一次被拦
  resetStepBudgetUsage(budget)
  // 返回预算耗尽错误码
  assert.equal(checkToolBudget('web_search', budget, limits)?.code, 'TOOL_BUDGET_EXHAUSTED')
  // 轨迹审计：传显式预算 2 时 3 次搜索触发预算违规
  const issues = auditTrajectory({
    userText: '查一下三个城市的天气',
    toolCalls: ['web_search', 'web_search', 'web_search'],
    finalText: '结果如下',
    // 显式传入本轮实际预算
    searchMaxCalls: 2
  })
  // 命中搜索预算违规
  assert.ok(issues.some((item) => item.code === 'SEARCH_BUDGET_VIOLATION'))
})

test('题5B：专家可在安全上限内声明更高搜索预算，严禁超过安全上限，用户禁搜直接归零', () => {
  // 专家声明 10 次（核价等长流程场景）
  const declared = resolveExecutionBudget({ mode: 'craft', policy: null, agentSearchMaxCalls: 10 })
  // 按声明值生效
  assert.equal(declared.searchMax, 10)
  // 来源为智能体配置
  assert.equal(declared.searchSource, 'agent_config')
  // 专家声明超过安全上限时被夹到安全上限
  const ceiling = resolveExecutionBudget({ mode: 'craft', policy: null, agentSearchMaxCalls: 999 })
  // 不得超过全局安全上限
  assert.equal(ceiling.searchMax, AGENT_RUNTIME_LIMITS.searchSafetyCeiling)
  // 用户明确禁搜时优先级最高，预算归零
  const forbidPolicy = parseInputPolicy('不要联网，直接回答')
  // 解析执行预算
  const zero = resolveExecutionBudget({ mode: 'craft', policy: forbidPolicy, agentSearchMaxCalls: 10 })
  // 预算为 0
  assert.equal(zero.searchMax, 0)
  // 来源为用户策略
  assert.equal(zero.searchSource, 'user_policy')
  // 预算提示中应包含上限、剩余与并行上限说明
  const directive = buildBudgetSystemDirective(declared, AGENT_RUNTIME_LIMITS.searchMaxParallelPerStep)
  // 提示包含剩余次数
  assert.ok(directive.includes('剩余 10 次'))
  // 提示包含单步并行上限
  assert.ok(directive.includes(`单步并行最多 ${AGENT_RUNTIME_LIMITS.searchMaxParallelPerStep} 个`))
})

test('题5C：同一模型步并行搜索超过上限被拦，下一步重置后可用剩余预算', () => {
  // 专家声明 6 次搜索预算
  const budget = resolveExecutionBudget({ mode: 'craft', policy: null, agentSearchMaxCalls: 6 })
  // 并行上限
  const limits = { searchMaxParallelPerStep: AGENT_RUNTIME_LIMITS.searchMaxParallelPerStep }
  // 同一步内连续执行到并行上限
  for (let index = 0; index < AGENT_RUNTIME_LIMITS.searchMaxParallelPerStep; index += 1) {
    // 每条都应允许
    assert.equal(checkToolBudget('tavily_search', budget, limits), null)
    // 记录执行
    recordToolBudgetUsage('tavily_search', budget)
  }
  // 超出单步并行上限的下一条被拦（总预算仍有剩余）
  assert.equal(checkToolBudget('tavily_search', budget, limits)?.code, 'TOOL_BUDGET_EXHAUSTED')
  // 进入下一步重置步内计数
  resetStepBudgetUsage(budget)
  // 下一步仍可用剩余预算继续搜索
  assert.equal(checkToolBudget('tavily_search', budget, limits), null)
})

test('题6：默认写文件类预算 12 次，第 13 次被拦', () => {
  // 阶段的执行预算（写预算取共享默认）
  const budget = resolveExecutionBudget({ mode: 'craft', policy: null, agentSearchMaxCalls: null })
  // 并行上限参数不影响写工具
  const limits = { searchMaxParallelPerStep: AGENT_RUNTIME_LIMITS.searchMaxParallelPerStep }
  // 连续记录默认写预算次数
  for (let index = 0; index < AGENT_RUNTIME_LIMITS.writeToolsDefaultMaxCalls; index += 1) {
    // 每次都应允许
    assert.equal(checkToolBudget('file_write', budget, limits), null)
    // 累计一次
    recordToolBudgetUsage('file_write', budget)
  }
  // 用完后再写被拦
  assert.equal(checkToolBudget('file_write', budget, limits)?.code, 'TOOL_BUDGET_EXHAUSTED')
})

// ========== 3. 输出契约确定性校验 ==========

test('题7：只输出3条要点时 4 条判违约、3 条通过，开场白与结尾客套算额外说明', () => {
  // 解析契约
  const contract = parseOutputContract('只输出3条要点，不要额外解释')
  // 应为可校验契约
  assert.equal(hasEnforceableContract(contract), true)
  // 条数上限 3
  assert.equal(contract.maxItems, 3)
  // 禁止额外说明
  assert.equal(contract.noExtraNotes, true)
  // 4 条回答违约
  const four = validateOutputContract('1. 甲\n2. 乙\n3. 丙\n4. 丁', contract)
  // 不通过
  assert.equal(four.ok, false)
  // 包含条数违约原因
  assert.ok(four.violations.some((text) => text.includes('4 条')))
  // 3 条但带开场白仍违约
  const extra = validateOutputContract('好的，以下是要点：\n1. 甲\n2. 乙\n3. 丙\n希望以上内容对你有帮助。', contract)
  // 不通过
  assert.equal(extra.ok, false)
  // 命中开场白与结尾客套
  assert.ok(extra.violations.some((text) => text.includes('开场白')))
  assert.ok(extra.violations.some((text) => text.includes('结尾')))
  // 干净的 3 条通过
  const clean = validateOutputContract('1. 甲\n2. 乙\n3. 丙', contract)
  // 通过
  assert.equal(clean.ok, true)
  // 修正提示词包含违约原因与约束
  const prompt = buildContractCorrectionPrompt(four.violations, contract)
  // 含修正标题
  assert.ok(prompt.includes('输出约束修正'))
  // 约束提示词非空
  assert.ok(buildOutputContractDirective(contract).includes('只输出 3 条要点'))
})

test('题8：字数上限与 JSON 契约可确定性校验', () => {
  // 解析 20 字以内 + JSON 要求
  const contract = parseOutputContract('用 JSON 输出结果，字数不超过20字，不要任何解释')
  // 识别字数
  assert.equal(contract.maxChars, 20)
  // 识别 JSON
  assert.equal(contract.format, 'json')
  // 非法 JSON 违约
  assert.equal(validateOutputContract('这是结果：{"ok": true}', contract).ok, false)
  // 合法 JSON 且不超字数通过
  assert.equal(validateOutputContract('{"ok":true}', contract).ok, true)
  // 超字数违约
  const longContract = parseOutputContract('不超过10字回答')
  // 超过 10 字
  assert.equal(validateOutputContract('这是一段明显超过十个字的回答内容', longContract).ok, false)
})

test('题8补：名词短语“一个建议价”不得误判为只输出 1 条要点', () => {
  // 真实房产估价提问：一个建议价 + 依据，不是要求只写 1 条
  const priceQuery = parseOutputContract('我在深圳市罗湖区新世界四季御园有一套房子，帮我校验一下这个小区的市场价，这个基准价合理吗？给我一个建议价和依据。')
  // 不应产生条数上限
  assert.equal(priceQuery.maxItems, undefined)
  // 没有可校验约束
  assert.equal(hasEnforceableContract(priceQuery), false)
  // 带显式动词的“给出一个建议价”同样不能误判
  assert.equal(parseOutputContract('请给出一个建议价和依据').maxItems, undefined)
  // 正常显式条数约束仍能解析
  assert.equal(parseOutputContract('只输出3条要点').maxItems, 3)
  // 中文数字 + 个 + 建议仍能解析
  assert.equal(parseOutputContract('给出两个建议').maxItems, 2)
  // N 条建议的兜底匹配保持可用
  assert.equal(parseOutputContract('给我3条建议').maxItems, 3)
})

// ========== 4. 工具失败信息隔离 ==========

test('题9：工具失败细节句子被清洗，正常句子保留，排障请求保留原报错', () => {
  // 工具失败隔离提示
  const note = buildToolFailureIsolationNote('web_search')
  // 明确禁止外泄内部细节
  assert.ok(note.includes('禁止外泄'))
  // 混合回答：含 HTTP 502 与报错原文
  const mixed = '我查到了北京的天气。搜索接口报错：HTTP 502 Bad Gateway。明天晴，气温 5 到 12 度。'
  // 正常回答清洗后去掉失败句
  const cleaned = sanitizeCompleteAnswer(mixed, { hadToolFailure: true, troubleshooting: false })
  // 保留天气结论
  assert.ok(cleaned.includes('明天晴'))
  // 不含内部错误
  assert.equal(containsFailureLeak(cleaned), false)
  // 全部都是泄漏内容时用安全兜底
  const fallback = finalizeUserVisibleAnswer('工具调用失败：POLICY_DENIED。', { hadToolFailure: true, troubleshooting: false })
  // 等于兜底文案
  assert.equal(fallback, FAILURE_SAFE_FALLBACK_ANSWER)
  // 用户明确在排障时保留原始报错
  assert.equal(isTroubleshootingRequest('刚才接口报错是什么原因'), true)
  // 排障场景不净化
  assert.equal(sanitizeCompleteAnswer('接口报错：HTTP 502', { hadToolFailure: true, troubleshooting: true }), '接口报错：HTTP 502')
  // 未发生工具失败时正常回答中的“报错”字样不被误删
  assert.equal(sanitizeCompleteAnswer('这类报错通常由超时引起。', { hadToolFailure: false, troubleshooting: false }), '这类报错通常由超时引起。')
  // 轨迹审计：未排障但最终回答泄漏报错即违约
  const issues = auditTrajectory({
    userText: '帮我查一下上海气温',
    toolCalls: ['web_search'],
    finalText: '搜索接口报错：HTTP 502 Bad Gateway。'
  })
  // 命中失败泄漏
  assert.ok(issues.some((item) => item.code === 'FAILURE_LEAK'))
})

test('题10：流式失败过滤器按句丢弃泄漏句并保留正常句', () => {
  // 启用过滤
  const filter = new AnswerStreamFilter(true)
  // 分片模拟流式输出
  const out =
    filter.push('第一句正常内容。') +
    filter.push('工具调用失败：HTTP 502 Bad Gateway。') +
    filter.push('第二句正常') +
    filter.flush()
  // 丢弃过泄漏句
  assert.equal(filter.dropped, true)
  // 保留正常句并拼接残句
  assert.equal(out, '第一句正常内容。第二句正常')
  // 未启用时原样透传
  const passthrough = new AnswerStreamFilter(false)
  // 原样返回
  assert.equal(passthrough.push('接口报错：HTTP 502。'), '接口报错：HTTP 502。')
  // 未启用无残句
  assert.equal(passthrough.flush(), '')
})

// ========== 5. 组合轨迹断言（10 题完整合规样例） ==========

test('10 题合规轨迹零违规', () => {
  // 合规样例：显式要求只输出 2 条要点
  const issues = auditTrajectory({
    userText: '只输出2条要点，不要额外解释',
    toolCalls: [],
    finalText: '1. 第一条\n2. 第二条'
  })
  // 无任何违规
  assert.deepEqual(issues, [])
})