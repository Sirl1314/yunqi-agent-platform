/**
 * 阶段 17D 多层上下文压缩与路径规则离线测试（node:test，不调用任何模型）。
 * 覆盖：旧工具输出微压缩、分层压缩流水线（微压缩优先 → 摘要兜底）、子目录 AGENTS.md 与按路径规则加载。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const {
  estimateModelMessagesTokens,
  microCompactModelMessages,
  runContextCompactionPipeline
} = require(`${buildRoot}/main/agent/context-budget.js`)
const { loadProjectRules, loadPathRules, buildProjectRulesPrompt } = require(`${buildRoot}/main/agent/project-rules.js`)

// 构造一条 assistant 工具调用消息
function assistantCall(id) {
  return { role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName: 'file_read', input: { path: 'a.txt' } }] }
}

// 构造一条工具结果消息（output 使用 AI SDK 的文本结构）
function toolResult(id, text) {
  return { role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName: 'file_read', output: { type: 'text', value: text } }] }
}

// 1. 微压缩只裁剪较早的工具输出，保留最近工具输出完整，且不修改原数组
test('微压缩：旧工具输出截断、最近工具输出保持完整', () => {
  const bigOld = '旧'.repeat(600)
  const bigRecent = '新'.repeat(600)
  const messages = [assistantCall('c1'), toolResult('c1', bigOld), assistantCall('c2'), toolResult('c2', bigRecent)]
  const originalText = messages[1].content[0].output.value
  const result = microCompactModelMessages(messages, { keepRecentToolOutputs: 1, maxChars: 120 })
  assert.equal(result.changedCount, 1)
  assert.ok(result.savedTokens > 0)
  assert.match(result.messages[1].content[0].output.value, /微压缩/)
  assert.ok(String(result.messages[1].content[0].output.value).length < bigOld.length)
  assert.equal(result.messages[3].content[0].output.value, bigRecent)
  assert.equal(originalText, bigOld)
})

// 2. 分层压缩：预算只超过微压缩后水平时停在微压缩阶段，不触发摘要
test('分层压缩：微压缩足够时 stage=micro', () => {
  const messages = []
  for (let i = 0; i < 4; i += 1) {
    messages.push(assistantCall(`c${i}`))
    messages.push(toolResult(`c${i}`, '输出'.repeat(900)))
  }
  const micro = microCompactModelMessages(messages, { keepRecentToolOutputs: 1, maxChars: 100 })
  const before = estimateModelMessagesTokens(messages)
  const afterMicro = micro.estimatedTokens
  assert.ok(before > afterMicro)
  const budget = afterMicro + 20
  const result = runContextCompactionPipeline(messages, {
    maxTokens: budget,
    keepRecentToolOutputs: 1,
    oldToolOutputMaxChars: 100
  })
  assert.equal(result.stage, 'micro')
  assert.equal(result.microCompacted, true)
  assert.equal(result.droppedCount, 0)
  assert.ok(result.estimatedTokens <= budget)
})

// 3. 分层压缩：微压缩后仍超预算时进入摘要压缩，并保留最近上下文
test('分层压缩：微压缩后仍超预算则进入 summary', () => {
  const messages = []
  for (let i = 0; i < 8; i += 1) {
    messages.push({ role: 'user', content: `第 ${i} 轮用户问题：${'详细需求说明'.repeat(80)}` })
    messages.push({ role: 'assistant', content: `第 ${i} 轮助手答复：${'分析结论内容'.repeat(80)}` })
    messages.push(assistantCall(`c${i}`))
    messages.push(toolResult(`c${i}`, '工具结果'.repeat(600)))
  }
  const result = runContextCompactionPipeline(messages, {
    maxTokens: 1500,
    minKeepMessages: 2,
    keepRecentToolOutputs: 1,
    oldToolOutputMaxChars: 100
  })
  assert.equal(result.stage, 'summary')
  assert.equal(result.compacted, true)
  assert.ok(result.droppedCount > 0)
  assert.ok(result.summary.length > 0)
  assert.ok(result.messages.length < messages.length)
})

// 4. 子目录 AGENTS.md 聚合：根目录在前、子目录在后，来源清晰且提示词说明优先级
test('路径规则：加载根目录与子目录 AGENTS.md 并标注来源', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fang-path-rules-'))
  try {
    writeFileSync(join(dir, 'AGENTS.md'), '根目录规则：统一使用中文。', 'utf8')
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src', 'AGENTS.md'), 'src 规则：函数必须写注释。', 'utf8')
    const rules = loadProjectRules(dir)
    assert.equal(rules.sources.length, 2)
    assert.deepEqual(rules.sources.map((item) => item.relativePath), ['AGENTS.md', 'src/AGENTS.md'])
    assert.match(rules.content, /根目录规则/)
    assert.match(rules.content, /src 规则/)
    const prompt = buildProjectRulesPrompt(rules)
    assert.match(prompt, /子目录规则优先于根目录规则/)
    assert.match(prompt, /src\/AGENTS\.md/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// 5. 按目标路径加载规则链：只带祖先目录规则，越界路径拒绝
test('路径规则：loadPathRules 只加载目标祖先目录规则并拒绝越界', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fang-path-rules-chain-'))
  try {
    writeFileSync(join(dir, 'AGENTS.md'), '根规则', 'utf8')
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src', 'AGENTS.md'), 'src 规则', 'utf8')
    mkdirSync(join(dir, 'docs'), { recursive: true })
    writeFileSync(join(dir, 'docs', 'AGENTS.md'), 'docs 规则', 'utf8')
    const inSrc = loadPathRules(dir, 'src/app.ts')
    assert.deepEqual(inSrc.sources.map((item) => item.relativePath), ['AGENTS.md', 'src/AGENTS.md'])
    assert.doesNotMatch(inSrc.content, /docs 规则/)
    const inDocs = loadPathRules(dir, 'docs/guide.md')
    assert.deepEqual(inDocs.sources.map((item) => item.relativePath), ['AGENTS.md', 'docs/AGENTS.md'])
    const escaped = loadPathRules(dir, '../outside.txt')
    assert.equal(escaped.content, '')
    assert.equal(escaped.sources.length, 0)
    assert.match(escaped.reason, /超出工作区/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})