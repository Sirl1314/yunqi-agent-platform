/**
 * 阶段 33 离线路由基准评测（不调用任何真实模型/Token）。
 * 使用固定语料 fixtures/routing-benchmark.jsonl + 确定性 stub 分类器，验证三级路由、PolicyGate
 * 与专家提示词内联在典型语料上的准确率，作为后续替换真实路由模型时的回归基线。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import Module, { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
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
const { MULTI_AGENT_DEFAULTS } = require(join(buildRoot, 'shared/multi-agent-config.js'))
const { createAgentConfig } = require(join(buildRoot, 'main/local-db/repositories/agent-configs.js'))
const { listSpecialistEntries } = require(join(buildRoot, 'main/agent/orchestration/specialist-registry.js'))
const { routeTurn } = require(join(buildRoot, 'main/agent/orchestration/intent-router.js'))

const SCOPE = { tenantId: 'bench-tenant', userId: 'bench-user' }

test('阶段 33 离线路由基准：10 条典型语料全部按预期路由', async () => {
  // 建内存库与两名典型专家
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA_SQL)
  createAgentConfig(db, SCOPE, {
    name: '住宅估价专家',
    description: '房产估价与估值报告',
    systemPrompt: '你是资深房产估价师',
    profileId: '',
    temperature: 0.3,
    tools: [],
    skills: [],
    domain: '房产估价',
    routingAliases: ['估价', '评估房价', '房产估价'],
    routingExamples: ['帮我评估一下这套房现在值多少钱', '住宅估价帮我做一下', '抵押贷款需要房产估价报告'],
    routingNegativeExamples: ['写诗', '翻译英文', '天气']
  })
  createAgentConfig(db, SCOPE, {
    name: '合同审查专家',
    description: '租赁与买卖合同条款风险审查',
    systemPrompt: '你是合同审查律师',
    profileId: '',
    temperature: 0.2,
    tools: [],
    skills: [],
    domain: '合同审查',
    routingAliases: ['审合同', '合同审查'],
    routingExamples: ['帮我审一下这份租赁合同有什么风险', '这份合同条款对我有利吗'],
    routingNegativeExamples: ['房产估值', '写诗']
  })
  const entries = listSpecialistEntries(db, SCOPE)
  const cards = entries.map((item) => item.card)
  // 读取固定语料
  const lines = readFileSync(join(testDir, 'fixtures/routing-benchmark.jsonl'), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const dataset = lines.map((line) => JSON.parse(line))
  assert.ok(dataset.length >= 10)
  // 用确定性 stub 模拟“理想分类器”（只验证检索/Prompt 注入/PolicyGate 链路）
  const classifierFor = (row) => async () => {
    if (row.expectedRoute === 'general') {
      return { text: JSON.stringify({ route: 'general', confidence: 0.9, reason: '通用问题' }) }
    }
    // 在专家条目中按名称找目标专家 ID
    const target = entries.find((item) => item.card.name === row.expectedExpert)
    if (!target) throw new Error(`基准语料专家缺失：${row.expectedExpert}`)
    return {
      text: JSON.stringify({ route: 'handoff', agentId: target.card.id, confidence: 0.95, reason: `命中${row.expectedExpert}` })
    }
  }
  const failures = []
  for (const row of dataset) {
    const decision = await routeTurn({
      message: row.message,
      cards,
      settings: { ...MULTI_AGENT_DEFAULTS, embeddingRecallEnabled: false },
      mode: 'smart',
      classifier: classifierFor(row)
    })
    const actualName = entries.find((item) => item.card.id === decision.agentId)?.card.name || ''
    if (decision.decision !== row.expectedRoute || actualName !== row.expectedExpert) {
      failures.push({ id: row.id, expected: `${row.expectedRoute}/${row.expectedExpert}`, actual: `${decision.decision}/${actualName}`, reason: decision.reason })
    }
  }
  assert.deepEqual(failures, [])
})