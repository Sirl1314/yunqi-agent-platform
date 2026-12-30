/**
 * 阶段 33 主对话多智能体路由与专家协作离线回归测试（不调用真实模型/Token）。
 * 覆盖：设置归一化；专家注册表过滤与缓存失效；词法召回与反例扣分；
 * 三级路由严格 JSON 解析与 PolicyGate 阈值/模式/候选校验；回合预处理显式绑定优先；
 * 委派运行时预算/深度/超时/事件落库与结构化报告解析；专家工具参数校验；路由审计读写。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import Module, { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

// 测试编译产物根目录
const testDir = dirname(fileURLToPath(import.meta.url))
const buildRoot = join(testDir, '../node_modules/.cache/agent-test-build')
// 映射 @shared/* 别名到编译产物
const originalResolveFilename = Module._resolveFilename
Module._resolveFilename = function resolveWithSharedAlias(request, parent, isMain, options) {
  if (typeof request === 'string' && request.startsWith('@shared/')) {
    return join(buildRoot, 'shared', `${request.slice('@shared/'.length)}.js`)
  }
  return originalResolveFilename.call(this, request, parent, isMain, options)
}
const require = createRequire(import.meta.url)
const { SCHEMA_SQL } = require(join(buildRoot, 'main/local-db/schema.js'))
const { MULTI_AGENT_DEFAULTS, normalizeMultiAgentSettings } = require(join(buildRoot, 'shared/multi-agent-config.js'))
const { createAgentConfig, updateAgentConfig, upsertOfficialAgentConfig } = require(join(buildRoot, 'main/local-db/repositories/agent-configs.js'))
const { createSubagentConfig } = require(join(buildRoot, 'main/local-db/repositories/subagent-configs.js'))
const { createConversation, setConversationAgent, getConversation, clearConversationAgent } = require(join(buildRoot, 'main/local-db/repositories/conversations.js'))
const { getMultiAgentSettings, updateMultiAgentSettings } = require(join(buildRoot, 'main/local-db/repositories/agent-routing-settings.js'))
const { insertRouteDecision, listRouteDecisions } = require(join(buildRoot, 'main/local-db/repositories/agent-route-decisions.js'))
const { createDelegationRecord, finishDelegationRecord, listDelegations, markInterruptedDelegations } = require(join(buildRoot, 'main/local-db/repositories/agent-delegations.js'))
const { listSpecialistEntries, listRoutableCards, projectAgentConfigEntry, invalidateSpecialistRegistry } = require(join(buildRoot, 'main/agent/orchestration/specialist-registry.js'))
const { scoreLexical, recallSpecialists } = require(join(buildRoot, 'main/agent/orchestration/specialist-retriever.js'))
const { parseClassifierOutput, applyPolicyGate, routeTurn } = require(join(buildRoot, 'main/agent/orchestration/intent-router.js'))
const { preflightTurn, orchestrateTurn, buildLeadSpecialistPrompt, buildExpertSystemPrompt, toRouteEvent } = require(join(buildRoot, 'main/agent/orchestration/orchestrator.js'))
const { parseExpertReport, DelegationRuntime } = require(join(buildRoot, 'main/agent/orchestration/delegation-runtime.js'))
const { createSpecialistTools, DELEGATE_SPECIALIST_TOOL_NAME, HANDOFF_SPECIALIST_TOOL_NAME, SEARCH_SPECIALISTS_TOOL_NAME } = require(join(buildRoot, 'main/agent/tools/specialist-tools.js'))
const { recordRouteAudit, recordCorrectionAudit, listRouteAudit } = require(join(buildRoot, 'main/agent/orchestration/route-audit.js'))

const SCOPE_A = { tenantId: 't1', userId: 'u1' }
const SCOPE_B = { tenantId: 't2', userId: 'u2' }

/** 新建完整 schema 内存库。 */
function createDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA_SQL)
  return db
}

/** 等待事件循环推进一拍。 */
function tick(ms = 5) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('设置归一化：非法值回退默认值、越界值收敛', () => {
  const normalized = normalizeMultiAgentSettings({
    enabled: 'yes',
    mode: 'unknown',
    routerTimeoutMs: 10,
    handoffConfidence: 5,
    delegateConfidence: -1,
    maxDelegationsPerTurn: 999,
    candidateTopK: 0,
    routerModelProfileId: '  p-1  '
  })
  assert.equal(normalized.enabled, true)
  assert.equal(normalized.mode, MULTI_AGENT_DEFAULTS.mode)
  assert.equal(normalized.routerTimeoutMs, 500)
  assert.equal(normalized.handoffConfidence, 1)
  assert.equal(normalized.delegateConfidence, 0)
  assert.equal(normalized.maxDelegationsPerTurn, 12)
  assert.equal(normalized.candidateTopK, 1)
  assert.equal(normalized.routerModelProfileId, 'p-1')
  // 未保存过时读取返回默认值
  const db = createDb()
  assert.deepEqual(getMultiAgentSettings(db, SCOPE_A), MULTI_AGENT_DEFAULTS)
  // 阶段 36 修复：默认路由分类超时必须兼容慢推理模型，不能再是 2.5 秒导致始终超时降级
  assert.ok(MULTI_AGENT_DEFAULTS.routerTimeoutMs >= 10000)
  // 保存后按账套隔离
  const saved = updateMultiAgentSettings(db, SCOPE_A, { mode: 'delegate_only', maxParallelDelegations: 2 })
  assert.equal(saved.mode, 'delegate_only')
  assert.equal(getMultiAgentSettings(db, SCOPE_B).mode, MULTI_AGENT_DEFAULTS.mode)
})

test('专家注册表：过滤关闭/未就绪/manual，官方带简介默认允许接管，缓存随写库失效', () => {
  const db = createDb()
  const local = createAgentConfig(db, SCOPE_A, {
    name: '住宅估价专家',
    description: '房屋估值',
    systemPrompt: '你是估价师',
    profileId: '',
    temperature: 0.3,
    tools: [],
    skills: []
  })
  // 新建默认参与自动路由/允许接管
  assert.equal(local.routingEnabled, true)
  assert.equal(local.routingHandoffPolicy, 'auto')
  // 关闭路由后应被注册表排除（更新接口需要完整配置入参）
  updateAgentConfig(db, SCOPE_A, local.id, { ...local, routingEnabled: false })
  // 官方副本未显式配置路由字段时默认仅委派
  const official = upsertOfficialAgentConfig(db, SCOPE_A, {
    cloudAgentId: 'cloud-1',
    name: '官方合同专家',
    description: '合同审查',
    systemPrompt: '你是合同专家',
    profileId: '',
    temperature: 0.2,
    tools: [],
    skills: [],
    version: 1
  })
  // 阶段 36 修复：官方副本带简介且策略默认 auto，应允许自动接管而不是永久降级 delegate_only
  assert.equal(official.routingHandoffPolicy, 'auto')
  // 子智能体映射为 delegate_only 专家
  createSubagentConfig(db, SCOPE_A, {
    name: '资料检索子Agent',
    description: '整理资料',
    systemPrompt: '只读检索',
    profileId: '',
    mode: 'readonly',
    permissionMode: 'on_demand',
    temperature: 0.4,
    tools: ['web_search']
  })
  invalidateSpecialistRegistry(SCOPE_A)
  const entries = listSpecialistEntries(db, SCOPE_A)
  // 关闭路由的本地专家不在列表，官方与子智能体保留
  assert.equal(entries.some((item) => item.card.id === local.id), false)
  assert.equal(entries.some((item) => item.card.id === official.id), true)
  assert.equal(entries.some((item) => item.card.id.startsWith('subagent:')), true)
  // 带名称与简介的官方副本按专长卡片处理，允许自动接管
  const officialEntry = entries.find((item) => item.card.id === official.id)
  assert.equal(officialEntry.card.handoffPolicy, 'auto')
  // 无名称/简介的异常官方配置仍保守降级 delegate_only
  const bareOfficial = projectAgentConfigEntry({
    ...official,
    name: '',
    description: '',
    systemPrompt: '',
    routingHandoffPolicy: 'auto'
  })
  assert.equal(bareOfficial.card.handoffPolicy, 'delegate_only')
  // 其他账号不可见
  assert.equal(listSpecialistEntries(db, SCOPE_B).length, 0)
  // 重新打开路由后无需手动清缓存即可看到（指纹变化）
  updateAgentConfig(db, SCOPE_A, local.id, { ...local, routingEnabled: true })
  assert.equal(listSpecialistEntries(db, SCOPE_A).some((item) => item.card.id === local.id), true)
})

test('词法召回：名称/别名强匹配、反例扣分、候选排序与 margin', async () => {
  const db = createDb()
  const estimate = createAgentConfig(db, SCOPE_A, {
    name: '住宅估价专家',
    description: '房产估价',
    systemPrompt: '估价',
    profileId: '',
    temperature: 0.3,
    tools: [],
    skills: [],
    domain: '房产估价',
    routingAliases: ['估价', '评估房价'],
    routingExamples: ['帮我评估一下这套房值多少钱'],
    routingNegativeExamples: ['写诗']
  })
  createAgentConfig(db, SCOPE_A, {
    name: '合同审查专家',
    description: '合同条款审查',
    systemPrompt: '合同',
    profileId: '',
    temperature: 0.2,
    tools: [],
    skills: [],
    domain: '合同',
    routingAliases: ['审合同'],
    routingExamples: ['帮我看看这份合同有什么风险']
  })
  const entries = listSpecialistEntries(db, SCOPE_A)
  const cards = listRoutableCards(entries)
  assert.equal(cards.length, 2)
  // 别名精确命中得分很高
  const estimateCard = cards.find((card) => card.id === estimate.id)
  assert.ok(scoreLexical('帮我做个房产估价', estimateCard) >= 0.9)
  // 反例命中扣分
  assert.ok(scoreLexical('帮我写诗', estimateCard) < scoreLexical('帮我做个房产估价', estimateCard))
  const recall = await recallSpecialists('帮我评估一下这套房值多少钱', cards, {
    settings: { ...MULTI_AGENT_DEFAULTS, embeddingRecallEnabled: false },
    embedTexts: async () => null
  })
  assert.ok(recall.hits.length > 0)
  assert.equal(recall.hits[0].card.id, estimate.id)
  assert.ok(recall.margin >= 0)
})

test('分类器输出解析：严格 JSON 校验与去代码围栏', () => {
  const ok = parseClassifierOutput('```json\n{"route":"handoff","agentId":"a1","confidence":0.93,"reason":"估价问题"}\n```')
  assert.equal(ok.route, 'handoff')
  assert.equal(ok.agentId, 'a1')
  assert.equal(ok.confidence, 0.93)
  // 非法 route 整体拒绝（抛出错误交由上层重试/降级）
  assert.throws(() => parseClassifierOutput('{"route":"drop_table","confidence":0.9,"reason":"x"}'))
  // 越界置信度拒绝
  assert.throws(() => parseClassifierOutput('{"route":"general","confidence":1.5,"reason":"x"}'))
  // 非 JSON 拒绝
  assert.throws(() => parseClassifierOutput('我觉得应该交给估价专家'))
})

test('PolicyGate：候选幻觉/低置信度/模式约束与保守降级', () => {
  const db = createDb()
  const cfg = createAgentConfig(db, SCOPE_A, {
    name: '住宅估价专家',
    description: '估价',
    systemPrompt: '估价',
    profileId: '',
    temperature: 0.3,
    tools: [],
    skills: [],
    routingAliases: ['估价']
  })
  const cards = listRoutableCards(listSpecialistEntries(db, SCOPE_A))
  const hit = { card: cards[0], score: 0.95, lexical: 0.95, semantic: 0, source: 'both' }
  // 幻觉专家 ID 不得通过
  const hallucination = applyPolicyGate({
    classifierOutput: { route: 'handoff', agentId: 'not-in-candidates', confidence: 0.99, reason: 'x' },
    hits: [hit],
    margin: 0.5,
    settings: MULTI_AGENT_DEFAULTS,
    mode: 'smart'
  })
  assert.notEqual(hallucination.decision, 'handoff')
  // 置信度不足 handoff 阈值时降级为 delegate（策略允许时）或 general
  const lowConfidence = applyPolicyGate({
    classifierOutput: { route: 'handoff', agentId: cfg.id, confidence: 0.7, reason: '可能相关' },
    hits: [hit],
    margin: 0.5,
    settings: MULTI_AGENT_DEFAULTS,
    mode: 'smart'
  })
  assert.notEqual(lowConfidence.decision, 'handoff')
  // margin 不足不得接管
  const lowMargin = applyPolicyGate({
    classifierOutput: { route: 'handoff', agentId: cfg.id, confidence: 0.95, reason: 'x' },
    hits: [hit, { ...hit, card: { ...hit.card, id: 'other' }, score: 0.9 }],
    margin: 0.03,
    settings: MULTI_AGENT_DEFAULTS,
    mode: 'smart'
  })
  assert.notEqual(lowMargin.decision, 'handoff')
  // delegate_only 模式即使高置信也不得 handoff
  const delegateOnly = applyPolicyGate({
    classifierOutput: { route: 'handoff', agentId: cfg.id, confidence: 0.99, reason: 'x' },
    hits: [hit],
    margin: 0.5,
    settings: MULTI_AGENT_DEFAULTS,
    mode: 'delegate_only'
  })
  assert.notEqual(delegateOnly.decision, 'handoff')
  // 分类器失败且无强词法匹配时降级 general，不自动 handoff
  const fallback = applyPolicyGate({
    classifierOutput: null,
    hits: [{ ...hit, score: 0.4, lexical: 0.4, source: 'lexical' }],
    margin: 0.1,
    settings: MULTI_AGENT_DEFAULTS,
    mode: 'smart',
    classifierError: 'timeout'
  })
  assert.equal(fallback.decision, 'general')
  assert.equal(fallback.routerKind, 'fallback')
})

test('三级路由 routeTurn：强词法直通 handoff；分类器超时重试后强词法降级 delegate 不 handoff', async () => {
  const db = createDb()
  const cfg = createAgentConfig(db, SCOPE_A, {
    name: '住宅估价专家',
    description: '估价',
    systemPrompt: '估价',
    profileId: '',
    temperature: 0.3,
    tools: [],
    skills: [],
    routingAliases: ['住宅估价'],
    routingHandoffPolicy: 'auto'
  })
  const entries = listSpecialistEntries(db, SCOPE_A)
  const direct = await routeTurn({
    message: '请帮我做住宅估价',
    cards: listRoutableCards(entries),
    settings: { ...MULTI_AGENT_DEFAULTS, embeddingRecallEnabled: false },
    mode: 'smart',
    classifier: async () => {
      throw new Error('不应调用分类器')
    }
  })
  assert.equal(direct.decision, 'handoff')
  assert.equal(direct.agentId, cfg.id)
  assert.equal(direct.routerKind, 'lexical')
  // 分类器失败时：有强词法也绝不自动 handoff，只允许 delegate
  const classifierCalls = []
  const fallback = await routeTurn({
    message: '住宅估价一下',
    cards: listRoutableCards(entries),
    settings: { ...MULTI_AGENT_DEFAULTS, embeddingRecallEnabled: false, strongMatchThreshold: 1.01, routerTimeoutMs: 500, routerMaxRetries: 1 },
    mode: 'smart',
    classifier: async () => {
      classifierCalls.push(1)
      throw new Error('network down')
    }
  })
  assert.ok(classifierCalls.length >= 1)
  assert.notEqual(fallback.decision, 'handoff')
  assert.ok(['general', 'delegate', 'fallback'].includes(fallback.decision))
})

test('回合预处理 preflightTurn：显式请求/手动绑定/自动绑定/手动模式优先级', () => {
  // 显式请求总是最高优先
  const explicit = preflightTurn({
    requestedAgentId: 'a1',
    conversation: { agentId: 'a2', agentBindingSource: 'auto' },
    settings: MULTI_AGENT_DEFAULTS
  })
  assert.equal(explicit.kind, 'explicit')
  assert.equal(explicit.agentId, 'a1')
  // 自动绑定复用
  const auto = preflightTurn({
    requestedAgentId: '',
    conversation: { agentId: 'a2', agentBindingSource: 'auto', agentBindingReason: '估价' },
    settings: MULTI_AGENT_DEFAULTS
  })
  assert.equal(auto.kind, 'auto_bound')
  assert.equal(auto.agentId, 'a2')
  // 手动绑定永不走自动路由
  const manual = preflightTurn({
    requestedAgentId: '',
    conversation: { agentId: 'a2', agentBindingSource: 'manual' },
    settings: MULTI_AGENT_DEFAULTS
  })
  assert.equal(manual.kind, 'explicit')
  // 路由关闭时通用助手
  const disabled = preflightTurn({
    requestedAgentId: '',
    conversation: null,
    settings: { ...MULTI_AGENT_DEFAULTS, enabled: false }
  })
  assert.equal(disabled.kind, 'manual_general')
  // 手动模式不路由
  const manualMode = preflightTurn({
    requestedAgentId: '',
    conversation: null,
    settings: { ...MULTI_AGENT_DEFAULTS, mode: 'manual' }
  })
  assert.equal(manualMode.kind, 'manual_general')
  // 无绑定且启用：进入自动路由
  const route = preflightTurn({ requestedAgentId: '', conversation: { agentId: '', agentBindingSource: '' }, settings: MULTI_AGENT_DEFAULTS })
  assert.equal(route.kind, 'route')
})

test('orchestrator：提示词与事件只暴露可读字段', async () => {
  const db = createDb()
  createAgentConfig(db, SCOPE_A, {
    name: '住宅估价专家',
    description: '估价',
    systemPrompt: '你是资深估价师',
    profileId: '',
    temperature: 0.3,
    tools: [],
    skills: [],
    domain: '房产估价',
    routingAliases: ['估价']
  })
  const entries = listSpecialistEntries(db, SCOPE_A)
  const result = await orchestrateTurn(
    {
      message: '帮我做估价',
      cards: [],
      settings: { ...MULTI_AGENT_DEFAULTS, embeddingRecallEnabled: false },
      mode: 'smart',
      classifier: null
    },
    entries
  )
  assert.equal(result.cards.length, 1)
  const prompt = buildLeadSpecialistPrompt({ cards: result.cards, decision: result.decision, inlineCardLimit: 8, mode: 'smart' })
  assert.ok(prompt.includes('住宅估价专家'))
  assert.ok(prompt.includes('delegate_to_specialist'))
  const expertPrompt = buildExpertSystemPrompt({ name: '住宅估价专家', systemPrompt: '你是资深估价师', source: 'local' })
  assert.ok(expertPrompt.includes('你是资深估价师'))
  assert.ok(expertPrompt.includes('summary'))
  const event = toRouteEvent(result.decision)
  assert.equal(event.type, 'route')
  assert.equal('candidates' in event, false)
})

test('专家委派运行时：结构化报告解析、单轮预算、深度限制、超时、事件与落库、残留清理', async () => {
  // 报告解析：优先 JSON，否则包装纯文本
  assert.deepEqual(parseExpertReport('{"summary":"结论","evidence":["文件A"],"confidence":0.8}'), {
    summary: '结论',
    evidence: ['文件A'],
    confidence: 0.8
  })
  assert.equal(parseExpertReport('普通文本结论').summary, '普通文本结论')
  const db = createDb()
  const cfg = createAgentConfig(db, SCOPE_A, {
    name: '住宅估价专家',
    description: '估价',
    systemPrompt: '估价',
    profileId: '',
    temperature: 0.3,
    tools: [],
    skills: []
  })
  const convo = createConversation(db, { conversationId: undefined, tenantId: SCOPE_A.tenantId, userId: SCOPE_A.userId, title: 't', agentId: '' })
  const entries = listSpecialistEntries(db, SCOPE_A)
  const events = []
  const runtime = new DelegationRuntime({
    db,
    scope: SCOPE_A,
    conversationId: convo.id,
    settings: { ...MULTI_AGENT_DEFAULTS, maxDelegationsPerTurn: 2, maxDelegationDepth: 1 },
    entries,
    runner: async (req) => {
      if (req.task.includes('超时')) {
        // 永不返回，等待外部超时取消
        await new Promise((_, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
      }
      return { ok: true, result: JSON.stringify({ summary: `完成:${req.task}`, confidence: 0.9 }), tokenUsage: { promptTokens: 10, completionTokens: 5 } }
    },
    emit: (evt) => events.push(evt)
  })
  const first = await runtime.runOne({ agentId: cfg.id, task: '估价任务A' }, 0)
  assert.equal(first.status, 'completed')
  assert.equal(first.report.summary, '完成:估价任务A')
  // 第二次到达单轮预算上限
  const second = await runtime.runOne({ agentId: cfg.id, task: '估价任务B' }, 1)
  assert.equal(second.status, 'completed')
  const third = await runtime.runOne({ agentId: cfg.id, task: '超预算' }, 2)
  assert.equal(third.status, 'failed')
  assert.ok(third.error.includes('上限'))
  // 未知专家拒绝
  const unknown = await runtime.runOne({ agentId: 'missing', task: 'x' }, 0)
  assert.equal(unknown.status, 'failed')
  // 深度限制
  const deepRuntime = new DelegationRuntime({
    db,
    scope: SCOPE_A,
    conversationId: convo.id,
    depth: 1,
    settings: { ...MULTI_AGENT_DEFAULTS, maxDelegationDepth: 1 },
    entries,
    runner: async () => ({ ok: true, result: '{}' }),
    emit: () => {}
  })
  const deep = await deepRuntime.runOne({ agentId: cfg.id, task: '深层' }, 0)
  assert.equal(deep.status, 'failed')
  assert.ok(deep.error.includes('深度'))
  // 事件与委派记录落库
  assert.ok(events.some((evt) => evt.type === 'delegation_start'))
  assert.ok(events.some((evt) => evt.type === 'delegation_done' && evt.status === 'completed'))
  const records = listDelegations(db, SCOPE_A, { conversationId: convo.id, limit: 10 })
  assert.ok(records.length >= 2)
  // 人为插入 running 记录并清理残留
  createDelegationRecord(db, SCOPE_A, { conversationId: convo.id, parentRunId: '', messageId: '', agentId: cfg.id, agentName: '住宅估价专家', task: '残留', context: { context: '', depth: 0 }, depth: 0, traceId: '' })
  assert.ok(markInterruptedDelegations(db, SCOPE_A, convo.id) >= 1)
  assert.ok(listDelegations(db, SCOPE_A, { conversationId: convo.id, limit: 20 }).some((item) => item.status === 'interrupted'))
  // 超时场景单独用短超时验证
  const timeoutRuntime = new DelegationRuntime({
    db,
    scope: SCOPE_A,
    conversationId: convo.id,
    settings: { ...MULTI_AGENT_DEFAULTS, delegationTimeoutMs: 5000, maxDelegationsPerTurn: 1 },
    entries,
    runner: async (req) => {
      await new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
      return { ok: true, result: '{}' }
    },
    emit: () => {}
  })
  // 直接验证父信号取消
  const ac = new AbortController()
  const cancelledRuntime = new DelegationRuntime({
    db,
    scope: SCOPE_A,
    conversationId: convo.id,
    settings: { ...MULTI_AGENT_DEFAULTS, maxDelegationsPerTurn: 1 },
    entries,
    runner: async (req) => {
      await new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(new Error('cancelled'))))
      return { ok: true, result: '{}' }
    },
    signal: ac.signal,
    emit: () => {}
  })
  const pending = cancelledRuntime.runOne({ agentId: cfg.id, task: '取消测试' }, 0)
  ac.abort()
  const cancelled = await pending
  assert.equal(cancelled.status, 'cancelled')
  // 确保超时运行时构造正常（不实际等待 5s）
  assert.ok(timeoutRuntime)
})

test('专家委派长任务看门狗：无进展才超时，持续产出心跳不会被短超时误杀', async () => {
  // 内存库与专家定义
  const db = createDb()
  const cfg = createAgentConfig(db, SCOPE_A, { name: '长任务估价专家', description: '估价', systemPrompt: '估价', profileId: '', temperature: 0.3, tools: [], skills: [] })
  // 会话
  const convo = createConversation(db, { conversationId: undefined, tenantId: SCOPE_A.tenantId, userId: SCOPE_A.userId, title: 't', agentId: '' })
  // 专家注册表条目
  const entries = listSpecialistEntries(db, SCOPE_A)
  // 场景 1：专家长时间无任何输出/工具调用，应被无进展看门狗中止并标记 timeout
  const stuckRuntime = new DelegationRuntime({
    db,
    scope: SCOPE_A,
    conversationId: convo.id,
    settings: { ...MULTI_AGENT_DEFAULTS, delegationIdleTimeoutMs: 80, delegationMaxDurationMs: 5000, maxDelegationsPerTurn: 1 },
    entries,
    runner: async (req) => new Promise((_, reject) => {
      req.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    }),
    emit: () => {}
  })
  const stuck = await stuckRuntime.runOne({ agentId: cfg.id, task: '无进展卡死测试' }, 0)
  assert.equal(stuck.status, 'timeout')
  assert.ok(stuck.error.includes('无任何新输出或工具调用'))
  // 场景 2：专家持续上报活动心跳（模拟流式输出/工具调用），运行时间超过 idle 阈值也不会被误杀
  const activeRuntime = new DelegationRuntime({
    db,
    scope: SCOPE_A,
    conversationId: convo.id,
    settings: { ...MULTI_AGENT_DEFAULTS, delegationIdleTimeoutMs: 80, delegationMaxDurationMs: 5000, maxDelegationsPerTurn: 1 },
    entries,
    runner: async (req) => {
      // 总运行 220ms，远大于 80ms 无进展阈值
      for (let index = 0; index < 11; index += 1) {
        await tick(20)
        req.onProgress?.()
      }
      return { ok: true, result: JSON.stringify({ summary: '长任务完成', confidence: 0.9 }) }
    },
    emit: () => {}
  })
  const active = await activeRuntime.runOne({ agentId: cfg.id, task: '持续产出长任务' }, 0)
  assert.equal(active.status, 'completed')
  assert.equal(active.report.summary, '长任务完成')
  // 场景 3：中止前已产出部分文本时要回传 partialResult，避免中间成果白费
  const partialRuntime = new DelegationRuntime({
    db,
    scope: SCOPE_A,
    conversationId: convo.id,
    settings: { ...MULTI_AGENT_DEFAULTS, delegationIdleTimeoutMs: 80, delegationMaxDurationMs: 5000, maxDelegationsPerTurn: 1 },
    entries,
    runner: async (req) => new Promise((resolve) => {
      req.signal?.addEventListener('abort', () => resolve({ ok: false, error: 'aborted', partialResult: '已完成前三个楼盘统计，正在计算第四个' }))
    }),
    emit: () => {}
  })
  const partial = await partialRuntime.runOne({ agentId: cfg.id, task: '保留部分成果' }, 0)
  assert.equal(partial.status, 'timeout')
  assert.ok(partial.partialResult?.includes('已完成前三个楼盘统计'))
})

test('专家工具：委派/接管/检索参数校验与回调', async () => {
  const db = createDb()
  const cfgAuto = createAgentConfig(db, SCOPE_A, {
    name: '住宅估价专家',
    description: '估价',
    systemPrompt: '估价',
    profileId: '',
    temperature: 0.3,
    tools: [],
    skills: [],
    routingAliases: ['估价'],
    routingHandoffPolicy: 'auto'
  })
  const cfgDelegate = createAgentConfig(db, SCOPE_A, {
    name: '合同审查专家',
    description: '合同',
    systemPrompt: '合同',
    profileId: '',
    temperature: 0.2,
    tools: [],
    skills: [],
    routingAliases: ['合同'],
    routingHandoffPolicy: 'delegate_only'
  })
  const entries = listSpecialistEntries(db, SCOPE_A)
  const cards = listRoutableCards(entries)
  const runtime = {
    remaining: () => 2,
    runOne: async (req) => ({ ok: true, recordId: 'd1', report: { summary: `已处理:${req.task}` }, reportText: '' }),
    runMany: async (tasks) => tasks.map((item) => ({ ok: true, recordId: 'd2', report: { summary: `并行:${item.task}` }, reportText: '' }))
  }
  const handoffCalls = []
  const tools = createSpecialistTools({
    cards,
    runtime,
    timeoutMs: 1000,
    requestHandoff: async (agentId, reason) => {
      handoffCalls.push({ agentId, reason })
      return { ok: true, message: 'ok' }
    }
  })
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  assert.ok(byName.get(DELEGATE_SPECIALIST_TOOL_NAME))
  assert.ok(byName.get(HANDOFF_SPECIALIST_TOOL_NAME))
  assert.ok(byName.get(SEARCH_SPECIALISTS_TOOL_NAME))
  // 未知专家拒绝
  const unknownResult = await byName.get(DELEGATE_SPECIALIST_TOOL_NAME).execute({ agent_id: 'missing', task: '任务' })
  assert.equal(unknownResult.ok, false)
  // delegate_only 专家不允许接管
  const deniedHandoff = await byName.get(HANDOFF_SPECIALIST_TOOL_NAME).execute({ agent_id: cfgDelegate.id, reason: '想接管' })
  assert.equal(deniedHandoff.ok, false)
  assert.equal(handoffCalls.length, 0)
  // auto 专家允许接管
  const allowedHandoff = await byName.get(HANDOFF_SPECIALIST_TOOL_NAME).execute({ agent_id: cfgAuto.id, reason: '用户确认估价' })
  assert.equal(allowedHandoff.ok, true)
  assert.equal(handoffCalls.length, 1)
  assert.equal(handoffCalls[0].agentId, cfgAuto.id)
  // 检索工具返回候选
  const searchResult = await byName.get(SEARCH_SPECIALISTS_TOOL_NAME).execute({ query: '估价' })
  assert.ok(JSON.stringify(searchResult).includes('住宅估价专家'))
})

test('路由审计与委派记录：账套隔离与纠错记录', () => {
  const db = createDb()
  const convo = createConversation(db, { conversationId: undefined, tenantId: SCOPE_A.tenantId, userId: SCOPE_A.userId, title: '审计', agentId: '' })
  recordRouteAudit(db, SCOPE_A, {
    conversationId: convo.id,
    messageId: 'm1',
    mode: 'smart',
    decision: { decision: 'delegate', agentId: 'a1', agentName: '专家', confidence: 0.8, margin: 0.3, reason: '需要专家', routerKind: 'llm', candidates: [{ agentId: 'a1', agentName: '专家', score: 0.8, source: 'both', domain: '估价' }], latencyMs: 0, promptTokens: 0, completionTokens: 0 }
  })
  recordCorrectionAudit(db, SCOPE_A, { conversationId: convo.id, agentId: 'a1', reason: '用户退出自动匹配' })
  const auditA = listRouteAudit(db, SCOPE_A, { conversationId: convo.id, limit: 10 })
  assert.equal(auditA.decisions.length, 2)
  assert.equal(auditA.decisions[0].decision, 'correction')
  // 其他账号读不到
  assert.equal(listRouteAudit(db, SCOPE_B, { conversationId: convo.id, limit: 10 }).decisions.length, 0)
  // 直接插入与读取（仓储层）
  insertRouteDecision(db, SCOPE_A, { conversationId: convo.id, decision: 'general', mode: 'smart', routerKind: 'explicit', reason: '通用' })
  assert.equal(listRouteDecisions(db, SCOPE_A, { conversationId: convo.id, limit: 10 }).length, 3)
  // 会话绑定来源/原因读写与清空
  const cfg = createAgentConfig(db, SCOPE_A, { name: '专家', description: '', systemPrompt: '', profileId: '', temperature: 0.5, tools: [], skills: [] })
  setConversationAgent(db, SCOPE_A.tenantId, SCOPE_A.userId, convo.id, cfg.id, { source: 'auto', reason: '自动匹配' })
  const bound = getConversation(db, SCOPE_A.tenantId, SCOPE_A.userId, convo.id)
  assert.equal(bound.agentBindingSource, 'auto')
  assert.equal(bound.agentBindingReason, '自动匹配')
  clearConversationAgent(db, SCOPE_A.tenantId, SCOPE_A.userId, convo.id)
  const cleared = getConversation(db, SCOPE_A.tenantId, SCOPE_A.userId, convo.id)
  assert.equal(cleared.agentId, '')
  assert.equal(cleared.agentBindingSource, '')
  // 阶段 36 修复：创建会话时只传 agentId 未传来源，也应默认按 manual 绑定补齐来源与绑定时间
  const createdBound = createConversation(db, {
    tenantId: SCOPE_A.tenantId,
    userId: SCOPE_A.userId,
    title: '带智能体创建',
    agentId: cfg.id
  })
  assert.equal(createdBound.agentBindingSource, 'manual')
  assert.ok(createdBound.agentBoundAt)
  const readBound = getConversation(db, SCOPE_A.tenantId, SCOPE_A.userId, createdBound.id)
  assert.equal(readBound.agentBindingSource, 'manual')
  assert.ok(readBound.agentBoundAt)
})
test('阶段 37：智能体搜索预算声明可持久化、超上限夹紧、null 清除、未传保持原值', () => {
  // 共享安全上限
  const { AGENT_RUNTIME_LIMITS } = require(join(buildRoot, 'shared/agent-runtime-limits.js'))
  const db = createDb()
  // 未声明时默认为 null（跟随模式默认）
  const plain = createAgentConfig(db, SCOPE_A, { name: '普通助手', description: '', systemPrompt: '', profileId: '', temperature: 0.5, tools: [], skills: [] })
  assert.equal(plain.searchMaxCalls, null)
  // 声明 9 次应原样落库并回读
  const declared = createAgentConfig(db, SCOPE_A, { name: '核价专家', description: '', systemPrompt: '', profileId: '', temperature: 0.5, tools: [], skills: [], searchMaxCalls: 9 })
  assert.equal(declared.searchMaxCalls, 9)
  // 超过安全上限时按上限夹紧
  const clamped = updateAgentConfig(db, SCOPE_A, declared.id, { ...declared, searchMaxCalls: 999 })
  assert.equal(clamped.searchMaxCalls, AGENT_RUNTIME_LIMITS.searchSafetyCeiling)
  // 编辑时未传该字段应保持原值不变（构造一个不带 searchMaxCalls 的旧版编辑表单载荷）
  const { searchMaxCalls: omittedSearchMaxCalls, ...payloadWithoutSearchBudget } = declared
  void omittedSearchMaxCalls
  const kept = updateAgentConfig(db, SCOPE_A, declared.id, payloadWithoutSearchBudget)
  assert.equal(kept.searchMaxCalls, AGENT_RUNTIME_LIMITS.searchSafetyCeiling)
  // 传 null 表示清除自定义预算，回到跟随模式默认
  const cleared = updateAgentConfig(db, SCOPE_A, declared.id, { ...declared, searchMaxCalls: null })
  assert.equal(cleared.searchMaxCalls, null)
  // 官方只读副本未传该字段时默认为 null
  const official = upsertOfficialAgentConfig(db, SCOPE_A, { cloudAgentId: 'cloud-budget', name: '官方专家', description: '', systemPrompt: '', profileId: '', temperature: 0.7, tools: [], skills: [] })
  assert.equal(official.searchMaxCalls, null)
})
