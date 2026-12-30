/**
 * 阶段 7 通用 Agent 增强测试（Node 内置 node:test + node:sqlite，不引入新测试框架）。
 * 覆盖：上下文压缩与工具输出截断、AGENTS.md 项目规则加载、长期记忆仓储与工具隔离、
 * 细粒度权限规则匹配与始终允许落库、工作模式工具过滤、生命周期钩子与只读子 Agent 工具。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// 本文件聚焦规则语义本身，显式使用 policy 后端避免依赖本机 Docker 是否可用（容器降级风险由 security 测试覆盖）
process.env.FANG_SANDBOX_BACKEND = 'policy'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { SCHEMA_SQL } = require(`${buildRoot}/main/local-db/schema.js`)
const {
  compactMessages,
  deriveMessageTokenBudget,
  buildCompactionPrompt,
  buildCompactionSummaryInput,
  estimateConversationTokens,
  truncateToolOutput,
  estimateTextTokens
} = require(`${buildRoot}/main/agent/context-budget.js`)
const { loadProjectRules, buildProjectRulesPrompt } = require(`${buildRoot}/main/agent/project-rules.js`)
const {
  listMemories,
  searchMemories,
  addMemory,
  deleteMemory,
  clearMemories,
  buildMemoriesPrompt
} = require(`${buildRoot}/main/local-db/repositories/memories.js`)
const {
  listPermissionRules,
  addPermissionRule,
  deletePermissionRule
} = require(`${buildRoot}/main/local-db/repositories/permission-rules.js`)
const {
  getConversationSummary,
  saveConversationSummary
} = require(`${buildRoot}/main/local-db/repositories/conversation-summaries.js`)
const {
  DefaultPermissionGate,
  extractPermissionTarget,
  derivePermissionPattern,
  findMatchingPermissionRule
} = require(`${buildRoot}/main/agent/permission-gate.js`)
const { HookManager, emitHookSafe } = require(`${buildRoot}/main/agent/hooks.js`)
const { createModeRegistry, normalizeAgentMode, isToolAllowedInMode } = require(`${buildRoot}/main/agent/agent-mode.js`)
const { ToolRegistry } = require(`${buildRoot}/main/agent/tool-registry.js`)
const { createMemoryTools } = require(`${buildRoot}/main/agent/tools/memory-tools.js`)
const { createSubagentTool } = require(`${buildRoot}/main/agent/tools/subagent-tool.js`)

/** 新建带完整 schema 的内存库。 */
function createMemoryDb() {
  // 内存 SQLite
  const db = new DatabaseSync(':memory:')
  // 建表
  db.exec(SCHEMA_SQL)
  // 返回连接
  return db
}

/** 构造一个最小工具定义。 */
function makeTool(name, source = 'local', annotations) {
  // 返回工具结构
  return {
    name,
    description: name,
    source,
    inputSchema: { type: 'object', properties: {} },
    annotations,
    execute: async () => ({ ok: true })
  }
}

test('上下文压缩：超过预算保留最近消息并生成早期摘要', () => {
  // 构造 40 轮历史消息（总估算 token 远超最小 1000 预算）
  const messages = []
  for (let index = 0; index < 40; index += 1) {
    messages.push({ role: 'user', content: `第${index}轮用户问题：请帮我整理房产项目资料并核对户型。` })
    messages.push({ role: 'assistant', content: `第${index}轮助手回答：已经整理完毕，包含户型与价格说明。` })
  }
  // 当前问题
  messages.push({ role: 'user', content: '现在请总结最新结论' })
  // 用小预算触发压缩
  const result = compactMessages(messages, { maxTokens: 200, minKeepMessages: 2 })
  // 应发生压缩
  assert.equal(result.compacted, true)
  // 有消息被压掉
  assert.ok(result.droppedCount > 0)
  // 最后一条当前问题必须保留
  assert.equal(result.messages[result.messages.length - 1].content, '现在请总结最新结论')
  // 摘要包含最早轮次内容
  assert.match(result.summary, /第0轮用户问题/)
  // 被丢弃的早期消息原文会保留下来供智能摘要使用
  assert.equal(result.droppedMessages.length, result.droppedCount)
  assert.ok(result.droppedMessages.length > 0)
  // 增量摘要输入会同时带上旧摘要与新增早期对话
  const summaryInput = buildCompactionSummaryInput('旧摘要：用户在看房', result.droppedMessages.slice(-2))
  assert.match(summaryInput, /旧摘要：用户在看房/)
  assert.match(summaryInput, /需要合并的新增早期对话/)
  // 整段对话估算应大于单条正文估算，且至少大于 0
  assert.ok(estimateConversationTokens(messages.slice(-2)) > estimateTextTokens(messages[messages.length - 2].content))
  assert.ok(estimateConversationTokens(messages.slice(-2)) > 0)
  // 摘要提示词包装
  assert.match(buildCompactionPrompt(result.summary), /早期对话摘要/)
  // 预算内不压缩
  const noCompaction = compactMessages(messages.slice(-2), { maxTokens: 20000 })
  assert.equal(noCompaction.compacted, false)
  assert.equal(noCompaction.summary, '')
  assert.equal(noCompaction.droppedMessages.length, 0)
  // 预算推导：小窗口保底，大窗口对齐主流工作预算，空值默认
  assert.equal(deriveMessageTokenBudget(128000), 96000)
  assert.equal(deriveMessageTokenBudget(32000), 24000)
  assert.equal(deriveMessageTokenBudget(null), 24000)
  // 中文 token 估算至少按字计
  assert.ok(estimateTextTokens('中文测试') >= 4)
})

test('工具输出治理：超长结果截断并保留原始长度提示', () => {
  // 短文本原样返回
  assert.equal(truncateToolOutput('短结果', 100), '短结果')
  // 长文本截断
  const truncated = truncateToolOutput('A'.repeat(200), 50)
  assert.equal(typeof truncated, 'string')
  assert.match(truncated, /输出已截断/)
  assert.match(truncated, /200/)
  // 对象序列化后超长也截断
  const objResult = truncateToolOutput({ data: 'B'.repeat(200) }, 60)
  assert.match(objResult, /输出已截断/)
})

test('项目规则：读取工作区 AGENTS.md 并限制超大文件', () => {
  // 临时工作区
  const dir = mkdtempSync(join(tmpdir(), 'fang-project-rules-'))
  try {
    // 写入规则文件
    writeFileSync(join(dir, 'AGENTS.md'), '# 项目规则\n回答必须使用中文。', 'utf8')
    // 加载规则
    const rules = loadProjectRules(dir)
    assert.equal(rules.truncated, false)
    assert.match(rules.content, /回答必须使用中文/)
    assert.ok(rules.path)
    // 包装提示词
    assert.match(buildProjectRulesPrompt(rules), /项目规则/)
    // 没有规则文件返回空
    const emptyDir = mkdtempSync(join(tmpdir(), 'fang-project-empty-'))
    const empty = loadProjectRules(emptyDir)
    assert.equal(empty.content, '')
    assert.equal(buildProjectRulesPrompt(empty), '')
    rmSync(emptyDir, { recursive: true, force: true })
    // 超过 128KB 忽略
    writeFileSync(join(dir, 'AGENTS.md'), 'X'.repeat(140 * 1024), 'utf8')
    const tooLarge = loadProjectRules(dir)
    assert.equal(tooLarge.content, '')
    assert.match(tooLarge.reason, /128KB/)
  } finally {
    // 清理临时目录
    rmSync(dir, { recursive: true, force: true })
  }
})

test('长期记忆：仓储隔离、去重、搜索与工具执行', async () => {
  // 内存库
  const db = createMemoryDb()
  // 两个账号作用域
  const scopeA = { tenantId: 'tenant-a', userId: 'user-a' }
  const scopeB = { tenantId: 'tenant-b', userId: 'user-b' }
  // A 保存记忆
  const first = addMemory(db, scopeA, { content: '回答房产问题时优先用表格对比', tags: ['偏好', '格式'] })
  // 重复正文返回同一条
  const duplicate = addMemory(db, scopeA, { content: '回答房产问题时优先用表格对比' })
  assert.equal(duplicate.id, first.id)
  // A 列表有一条
  assert.equal(listMemories(db, scopeA).length, 1)
  // A 搜索命中
  assert.equal((await searchMemories(db, scopeA, '表格')).length, 1)
  // B 看不到 A 的记忆
  assert.equal(listMemories(db, scopeB).length, 0)
  assert.equal((await searchMemories(db, scopeB, '表格')).length, 0)
  // B 不能删除 A 的记忆
  assert.equal(deleteMemory(db, scopeB, first.id), false)
  // 空正文抛错
  assert.throws(() => addMemory(db, scopeA, { content: '   ' }), /记忆内容不能为空/)
  // 提示词包含记忆内容与标签
  const prompt = buildMemoriesPrompt(listMemories(db, scopeA))
  assert.match(prompt, /用户长期记忆/)
  assert.match(prompt, /偏好/)
  // 通过工具写入第二条并搜索
  const tools = createMemoryTools(db, scopeA)
  const saveTool = tools.find((tool) => tool.name === 'memory_save')
  const searchTool = tools.find((tool) => tool.name === 'memory_search')
  const forgetTool = tools.find((tool) => tool.name === 'memory_forget')
  const saved = await saveTool.execute({ content: '客户看房优先安排周末上午', tags: ['看房'] })
  assert.equal(saved.ok, true)
  const found = await searchTool.execute({ query: '看房' })
  assert.equal(found.ok, true)
  assert.equal(found.items.length, 1)
  // 工具删除
  const removed = await forgetTool.execute({ id: saved.item.id })
  assert.equal(removed.ok, true)
  // A 剩余一条
  assert.equal(listMemories(db, scopeA).length, 1)
  // 清空只清当前账号
  clearMemories(db, scopeA)
  assert.equal(listMemories(db, scopeA).length, 0)
})

test('细粒度权限规则：匹配、优先级、始终允许落库与账号隔离', async () => {
  // 内存库
  const db = createMemoryDb()
  // 作用域
  const scope = { tenantId: 'tenant-a', userId: 'user-a' }
  // 写一条允许规则
  const rule = addPermissionRule(db, scope, { toolName: 'bash_tool', pattern: 'git status', decision: 'allow' })
  // 重复保存更新结论不新增
  const updated = addPermissionRule(db, scope, { toolName: 'bash_tool', pattern: 'git status', decision: 'allow' })
  assert.equal(updated.id, rule.id)
  assert.equal(listPermissionRules(db, scope).length, 1)
  // 另一个账号看不到
  assert.equal(listPermissionRules(db, { tenantId: 'tenant-b', userId: 'user-b' }).length, 0)
  // 目标抽取与规则匹配
  assert.equal(extractPermissionTarget('bash_tool', { command: 'git status -s' }), 'git status -s')
  assert.equal(derivePermissionPattern('bash_tool', { command: 'git status -s' }), 'git status -s')
  assert.ok(findMatchingPermissionRule(listPermissionRules(db, scope), 'bash_tool', { command: 'git status -s' }))
  // 命中允许规则：不再要求确认
  const allowGate = new DefaultPermissionGate({
    mode: 'on_demand',
    rules: listPermissionRules(db, scope)
  })
  const bashTool = makeTool('bash_tool')
  const allowedDecision = await allowGate.check(bashTool, { command: 'git status -s' }, 'call-1')
  assert.equal(allowedDecision.allowed, true)
  assert.equal(allowedDecision.requiresConfirmation, false)
  // 不同命令仍需要确认，且提供始终允许
  const confirmDecision = await allowGate.check(bashTool, { command: 'npm test' }, 'call-2')
  assert.equal(confirmDecision.requiresConfirmation, true)
  assert.equal(confirmDecision.allowAlways, true)
  // 命中拒绝规则直接拦截
  const denyGate = new DefaultPermissionGate({
    mode: 'on_demand',
    rules: [{ toolName: 'bash_tool', pattern: 'rm -rf', decision: 'deny' }]
  })
  const denied = await denyGate.check(bashTool, { command: 'rm -rf ./out' }, 'call-3')
  assert.equal(denied.allowed, false)
  // 普通工具确认选始终允许：回调持久化，并且同命令后续不再确认
  let savedRule = null
  const savingGate = new DefaultPermissionGate({
    mode: 'on_demand',
    onRuleSave: (item) => {
      savedRule = item
    }
  })
  savingGate.applyDecision(
    bashTool,
    { command: 'npm test' },
    'call-4',
    { allowed: true, requiresConfirmation: true, kind: 'tool' },
    'always'
  )
  assert.deepEqual(savedRule, { toolName: 'bash_tool', pattern: 'npm test', decision: 'allow' })
  const nextDecision = await savingGate.check(bashTool, { command: 'npm test -- --run' }, 'call-5')
  assert.equal(nextDecision.requiresConfirmation, false)
  // 删除规则
  assert.equal(deletePermissionRule(db, scope, rule.id), true)
  assert.equal(listPermissionRules(db, scope).length, 0)
})

test('工作模式：ask 无工具、plan 仅只读、craft 全部', () => {
  // 构造注册表
  const registry = new ToolRegistry()
  // 写入各类工具
  registry.register(makeTool('file_read'))
  registry.register(makeTool('file_write'))
  registry.register(makeTool('todo_create'))
  registry.register(makeTool('todo_complete'))
  registry.register(makeTool('memory_search'))
  registry.register(makeTool('memory_save'))
  // 阶段 11：联网搜索是只读工具，规划模式应放行
  registry.register(makeTool('web_search'))
  registry.register(makeTool('subagent_run'))
  registry.register(makeTool('mcp__read', 'mcp', { readOnlyHint: true, destructiveHint: false }))
  registry.register(makeTool('mcp__write', 'mcp', { readOnlyHint: false, destructiveHint: true }))
  // 模式归一化
  assert.equal(normalizeAgentMode(undefined), 'craft')
  assert.equal(normalizeAgentMode('plan'), 'plan')
  assert.equal(normalizeAgentMode('ask'), 'ask')
  assert.equal(normalizeAgentMode('bad'), 'craft')
  // ask 不暴露任何工具
  assert.equal(createModeRegistry(registry, 'ask').list().length, 0)
  // plan 只保留只读与计划工具
  const planNames = createModeRegistry(registry, 'plan').list().map((tool) => tool.name).sort()
  assert.deepEqual(planNames, ['file_read', 'mcp__read', 'memory_search', 'todo_create', 'web_search'])
  // craft 保留全部
  assert.equal(createModeRegistry(registry, 'craft').list().length, registry.list().length)
  // 单工具判断
  assert.equal(isToolAllowedInMode(makeTool('file_write'), 'plan'), false)
})

test('Hooks：事件顺序与异常隔离', async () => {
  // 钩子管理器
  const hooks = new HookManager()
  // 事件记录
  const events = []
  hooks.on('before_model', () => events.push('before_model'))
  hooks.on('before_tool', () => events.push('before_tool'))
  hooks.on('after_tool', () => events.push('after_tool'))
  hooks.on('on_error', () => events.push('on_error'))
  hooks.on('on_finish', () => events.push('on_finish'))
  // 依次派发
  await hooks.emit('before_model', {})
  await hooks.emit('before_tool', {})
  await hooks.emit('after_tool', {})
  await hooks.emit('on_error', {})
  await hooks.emit('on_finish', {})
  assert.deepEqual(events, ['before_model', 'before_tool', 'after_tool', 'on_error', 'on_finish'])
  // 抛错钩子不影响安全派发
  const broken = new HookManager()
  broken.on('before_model', () => {
    throw new Error('hook failed')
  })
  await assert.doesNotReject(() => emitHookSafe(broken, 'before_model', {}))
})

test('子 Agent 工具：透传任务与背景并返回精简结论', async () => {
  // 记录入参
  let received = null
  // 假运行器
  const tool = createSubagentTool(async (input) => {
    received = input
    return { ok: true, result: '已整理 3 条结论' }
  })
  // 正常执行
  const ok = await tool.execute({ task: '调研户型资料', context: '只看工作区文件' })
  assert.equal(ok.ok, true)
  assert.match(ok.result, /3 条结论/)
  assert.deepEqual(received, { task: '调研户型资料', context: '只看工作区文件' })
  // 缺少任务参数
  const missing = await tool.execute({})
  assert.equal(missing.ok, false)
  // 运行器失败透传
  const failing = createSubagentTool(async () => ({ ok: false, error: '模型不可用' }))
  const failed = await failing.execute({ task: '调研' })
  assert.equal(failed.ok, false)
  assert.match(failed.error, /模型不可用/)
  // 阶段 36：子 Agent 内部 token 用量通过 onUsage 上报，且不泄露进工具结果
  const reportedSuccess = []
  const usageTool = createSubagentTool(async () => ({
    ok: true,
    result: '结论',
    tokenUsage: { promptTokens: 120, completionTokens: 30 }
  }))
  const usageResult = await usageTool.execute(
    { task: '统计用量' },
    { callId: 'call-1', signal: new AbortController().signal, onUsage: (usage) => reportedSuccess.push(usage) }
  )
  assert.equal(usageResult.ok, true)
  assert.equal(usageResult.tokenUsage, undefined)
  assert.deepEqual(reportedSuccess, [{ promptTokens: 120, completionTokens: 30 }])
  // 失败子 Agent 的 token 用量同样上报
  const reportedFailure = []
  const failingUsageTool = createSubagentTool(async () => ({
    ok: false,
    error: '超时',
    tokenUsage: { promptTokens: 80, completionTokens: 10 }
  }))
  await failingUsageTool.execute(
    { task: '统计失败用量' },
    { callId: 'call-2', signal: new AbortController().signal, onUsage: (usage) => reportedFailure.push(usage) }
  )
  assert.deepEqual(reportedFailure, [{ promptTokens: 80, completionTokens: 10 }])
})

test('会话摘要缓存：schema v15 建表、按账号隔离读写与覆盖更新', () => {
  // 内存数据库加载完整 schema
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA_SQL)
  // 当前账号作用域
  const scope = { tenantId: 'tenant-a', userId: 'user-a' }
  // 另一个账号作用域
  const otherScope = { tenantId: 'tenant-a', userId: 'user-b' }
  // 插入会话
  db.prepare("INSERT INTO conversations (id, tenant_id, user_id, title) VALUES (?, ?, ?, ?)").run(
    'conv-summary-1',
    scope.tenantId,
    scope.userId,
    '摘要测试会话'
  )
  // 初始没有缓存
  assert.equal(getConversationSummary(db, scope, 'conv-summary-1'), null)
  // 写入摘要缓存
  assert.equal(saveConversationSummary(db, scope, 'conv-summary-1', 12, '用户目标：整理户型资料。'), true)
  // 当前账号可以读到
  const saved = getConversationSummary(db, scope, 'conv-summary-1')
  assert.ok(saved)
  assert.equal(saved.summarizedCount, 12)
  assert.match(saved.summary, /整理户型资料/)
  // 其他账号读不到，也不能覆盖
  assert.equal(getConversationSummary(db, otherScope, 'conv-summary-1'), null)
  assert.equal(saveConversationSummary(db, otherScope, 'conv-summary-1', 99, '越权摘要'), false)
  // 原账号缓存保持不变
  assert.equal(getConversationSummary(db, scope, 'conv-summary-1').summarizedCount, 12)
  // 同一会话再次保存应覆盖旧缓存
  assert.equal(saveConversationSummary(db, scope, 'conv-summary-1', 20, '更新后的增量摘要'), true)
  assert.equal(getConversationSummary(db, scope, 'conv-summary-1').summarizedCount, 20)
  assert.match(getConversationSummary(db, scope, 'conv-summary-1').summary, /增量摘要/)
  // 不存在的会话拒绝写入
  assert.equal(saveConversationSummary(db, scope, 'missing-conversation', 1, '无效'), false)
  // 关闭内存数据库
  db.close()
})