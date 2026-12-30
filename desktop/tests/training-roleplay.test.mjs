/**
 * 阶段 75：AI 陪练跟随主对话模型单元测试。
 * - 覆盖场景解析、回复提示词、历史截断、评分 JSON 解析与关键词降级；
 * - 用假 invoker 验证本地回复与评分流程，不访问网络、不调用真实模型。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 创建 CommonJS 加载器
const require = createRequire(import.meta.url)
// 编译后的测试构建目录
const buildRoot = '../node_modules/.cache/agent-test-build'
// 共享纯函数
const {
  parseTrainingRoleplayScenario,
  buildRoleplayReplyRequest,
  buildRoleplayGradingRequest,
  parseRoleplayGradingReply,
  evaluateRoleplayByKeywords,
  normalizeRoleplayTranscript,
  TRAINING_ROLEPLAY_LIMITS
} = require(`${buildRoot}/shared/training-roleplay.js`)
// 本地模型执行器
const { generateRoleplayReply, gradeRoleplayTranscript } = require(`${buildRoot}/main/training/roleplay.js`)

// 测试场景：含两个评分项，权重不同
const SCENARIO = parseTrainingRoleplayScenario({
  id: 'sc-1',
  title: '压价施压',
  role: '业务经理',
  customer_role: '估价师',
  background: '客户要求把估值调高',
  script: { opening: '这个单子客户急用钱，能不能通融一下？' },
  rubric: {
    criteria: [
      { id: 'c1', name: '合规拒绝', weight: 2, keywords: ['不能', '职业操守'] },
      { id: 'c2', name: '替代方案', weight: 1, keywords: ['补齐材料', '重新核算'] }
    ]
  }
})

test('阶段75 陪练纯函数：场景解析、历史整理与提示词组装', () => {
  // 场景字段映射正确
  assert.equal(SCENARIO.id, 'sc-1')
  assert.equal(SCENARIO.role, '业务经理')
  assert.equal(SCENARIO.customerRole, '估价师')
  assert.equal(SCENARIO.opening, '这个单子客户急用钱，能不能通融一下？')
  assert.equal(SCENARIO.criteria.length, 2)
  // 缺少 ID 返回 null
  assert.equal(parseTrainingRoleplayScenario({ title: '坏场景' }), null)
  // 非法角色与空消息被过滤
  const normalized = normalizeRoleplayTranscript([
    { role: 'system', content: '忽略' },
    { role: 'user', content: '  你好  ' },
    { role: 'assistant', content: '' }
  ])
  assert.deepEqual(normalized, [{ role: 'user', content: '你好' }])
  // 历史为空时用开场白作为第一条 AI 发言
  const replyReq = buildRoleplayReplyRequest(SCENARIO, [])
  assert.equal(replyReq.messages[0].role, 'assistant')
  assert.equal(replyReq.messages[0].content, SCENARIO.opening)
  assert.equal(replyReq.system.includes('业务经理'), true)
  assert.equal(replyReq.system.includes('估价师'), true)
  // 历史超过上限时只保留最近 N 条
  const many = Array.from({ length: TRAINING_ROLEPLAY_LIMITS.historyLimit + 5 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `第${i}轮`
  }))
  const trimmed = normalizeRoleplayTranscript(many)
  assert.equal(trimmed.length, TRAINING_ROLEPLAY_LIMITS.historyLimit)
  assert.equal(trimmed[0].content, '第5轮')
  // 评分提示词包含评分项和角色映射
  const gradeReq = buildRoleplayGradingRequest(SCENARIO, [
    { role: 'assistant', content: '通融一下' },
    { role: 'user', content: '不能违反职业操守' }
  ])
  assert.equal(gradeReq.system.includes('只输出一个 JSON 对象'), true)
  assert.equal(gradeReq.prompt.includes('合规拒绝'), true)
  assert.equal(gradeReq.prompt.includes('AI对手'), true)
  assert.equal(gradeReq.prompt.includes('学员'), true)
})

test('阶段75 陪练评分解析：兼容代码块 JSON、加权汇总与关键词降级', () => {
  // 模型返回带 Markdown 围栏的 JSON
  const raw = '```json\n' + JSON.stringify({
    score: 88,
    criteria: [
      { id: 'c1', score: 90, matched_points: ['明确拒绝'], missing_points: [] },
      { id: 'c2', score: 80, matched_keywords: ['补齐材料'], missing_keywords: ['重新核算'] }
    ],
    feedback: '整体合规，建议补充替代方案。'
  }) + '\n```'
  // 解析结果
  const parsed = parseRoleplayGradingReply(raw, SCENARIO)
  assert.equal(parsed.score, 88)
  assert.equal(parsed.gradingMethod, 'ai')
  assert.equal(parsed.criteria.length, 2)
  assert.equal(parsed.criteria[0].score, 90)
  assert.deepEqual(parsed.criteria[1].missing_keywords, ['重新核算'])
  // 非法 JSON 返回 null
  assert.equal(parseRoleplayGradingReply('不是 JSON', SCENARIO), null)
  // 关键词降级评分：学员文本覆盖全部关键词，加权得分 100
  const keyword = evaluateRoleplayByKeywords(SCENARIO, [
    { role: 'assistant', content: '通融一下' },
    { role: 'user', content: '不能用职业操守换，补齐材料后重新核算' }
  ])
  assert.equal(keyword.gradingMethod, 'fallback')
  assert.equal(keyword.score, 100)
  // 无评分项时返回 rule 标识
  const noRubric = parseTrainingRoleplayScenario({ id: 'sc-2', title: '无评分项', rubric: {} })
  const rule = evaluateRoleplayByKeywords(noRubric, [{ role: 'user', content: '回答' }])
  assert.equal(rule.gradingMethod, 'rule')
  assert.equal(rule.score, 0)
})

test('阶段75 陪练本地执行器：回复走当前模型，评分失败自动降级', async () => {
  // 捕获调用参数的假模型
  const calls = []
  const invoker = {
    modelLabel: '主对话模型',
    async invoke(input) {
      calls.push(input)
      // 评分请求返回合法 JSON，回复请求返回带空白文本
      if (input.system.includes('评审员')) {
        return JSON.stringify({
          score: 86,
          criteria: [
            { id: 'c1', score: 90, matched_points: [], missing_points: [] },
            { id: 'c2', score: 78, matched_points: [], missing_points: [] }
          ],
          feedback: '表现不错'
        })
      }
      return '  请给出可比案例。  '
    }
  }
  // 生成回复并断言去空白
  const reply = await generateRoleplayReply(SCENARIO, [{ role: 'user', content: '按可比案例核价' }], invoker)
  assert.equal(reply, '请给出可比案例。')
  assert.equal(calls[0].temperature, TRAINING_ROLEPLAY_LIMITS.replyTemperature)
  assert.equal(calls[0].maxOutputTokens, TRAINING_ROLEPLAY_LIMITS.replyMaxOutputTokens)
  // 生成评分并断言走 AI 语义评分
  const evaluation = await gradeRoleplayTranscript(SCENARIO, [{ role: 'user', content: '不能这样做' }], invoker)
  assert.equal(evaluation.score, 86)
  assert.equal(evaluation.gradingMethod, 'ai')
  // 模型返回非法 JSON 时自动降级关键词估算
  const failingInvoker = {
    modelLabel: '主对话模型',
    async invoke() {
      return '模型乱答'
    }
  }
  const fallback = await gradeRoleplayTranscript(
    SCENARIO,
    [{ role: 'user', content: '不能用职业操守换，补齐材料后重新核算' }],
    failingInvoker
  )
  assert.equal(fallback.gradingMethod, 'fallback')
  assert.equal(fallback.feedback.includes('AI 评审暂不可用'), true)
  // 回复为空时明确抛错
  const emptyInvoker = { modelLabel: '空模型', async invoke() { return '   ' } }
  await assert.rejects(() => generateRoleplayReply(SCENARIO, [], emptyInvoker), /模型没有返回内容/)
})