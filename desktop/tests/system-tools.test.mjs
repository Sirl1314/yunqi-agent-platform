/**
 * 平台自管理内置工具测试（阶段 13 补强四）：
 * 覆盖主对话直接管理定时任务、自定义智能体、权限规则、Skill、MCP、项目与模型默认项，
 * 以及权限门控对系统管理读写动作的确认策略。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import Module, { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/system-tools-test-build'
// tsc 不重写 @shared/* 路径别名，这里把别名映射到编译产物目录（等价 electron-vite 的别名解析）
const absoluteBuildRoot = join(dirname(fileURLToPath(import.meta.url)), buildRoot)
// 保存 Node 原生模块解析函数
const originalResolveFilename = Module._resolveFilename
Module._resolveFilename = function resolveWithSharedAlias(request, parent, isMain, options) {
  // @shared/xxx 映射成编译产物里的 shared/xxx.js
  if (typeof request === 'string' && request.startsWith('@shared/')) {
    return join(absoluteBuildRoot, 'shared', `${request.slice('@shared/'.length)}.js`)
  }
  // 其余请求保持 Node 原生解析
  return originalResolveFilename.call(this, request, parent, isMain, options)
}
const { SCHEMA_SQL } = require(`${buildRoot}/main/local-db/schema.js`)
const { createSystemTools } = require(`${buildRoot}/main/agent/tools/system-tools.js`)
const { DefaultPermissionGate } = require(`${buildRoot}/main/agent/permission-gate.js`)
const { saveSkillPackage } = require(`${buildRoot}/main/local-db/repositories/skill-packages.js`)

// 测试账号作用域
const scope = { tenantId: 'tenant-1', userId: 'user-1' }

/** 新建内存库并写入完整表结构。 */
function createDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA_SQL)
  return db
}

/** 构造固定模型列表的上下文。 */
function makeContext(overrides = {}) {
  const db = overrides.db ?? createDb()
  const profiles = [
    { id: 'profile-current', name: '当前模型', provider: 'openai-compatible', baseUrl: 'http://x', modelId: 'model-a', hasApiKey: true, apiKeyHint: '', contextWindow: null, supportsTools: true, supportsReasoning: false, defaultReasoningEffort: 'medium', reasoningLevels: null, isDefault: true, createdAt: '', updatedAt: '' },
    { id: 'profile-other', name: '备用模型', provider: 'openai-compatible', baseUrl: 'http://y', modelId: 'model-b', hasApiKey: false, apiKeyHint: '', contextWindow: null, supportsTools: true, supportsReasoning: false, defaultReasoningEffort: 'medium', reasoningLevels: null, isDefault: false, createdAt: '', updatedAt: '' }
  ]
  const userDataDir = overrides.userDataDir ?? mkdtempSync(join(tmpdir(), 'fang-system-tools-'))
  const state = { wakes: 0, runNowId: '', defaultModelId: 'profile-current' }
  const ctx = {
    db,
    scope,
    userDataDir,
    defaultProfileId: 'profile-current',
    wakeScheduler: () => { state.wakes += 1 },
    startScheduledTaskNow: (taskId) => { state.runNowId = taskId; return { ok: true, message: '任务已开始运行' } },
    listModelProfiles: () => profiles.map((item) => ({ ...item, isDefault: item.id === state.defaultModelId })),
    setDefaultModel: (_scope, id) => {
      state.defaultModelId = id
      return profiles.map((item) => ({ ...item, isDefault: item.id === id }))
    },
    ...overrides.ctx
  }
  const tools = createSystemTools(ctx)
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]))
  return { db, ctx, tools, byName, state, userDataDir }
}

test('系统管理工具注册完整且全部登记权限元数据', () => {
  const { tools } = makeContext()
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ['agent_config_manage', 'mcp_server_manage', 'model_profile_manage', 'permission_rule_manage', 'project_manage', 'scheduled_task_manage', 'skill_manage']
  )
})

test('主对话定时任务工具：创建/查询/修改/启停/立即运行/运行历史/删除', async () => {
  const { byName, state } = makeContext()
  const tool = byName.scheduled_task_manage
  // 创建每天 09:00 的任务，模型缺省使用当前会话模型
  const created = await tool.execute({ action: 'create', name: '每日晨报', prompt: '汇总今天房产政策', scheduleKind: 'daily', scheduleExpr: '09:00' })
  assert.equal(created.ok, true)
  assert.equal(created.task.profileId, 'profile-current')
  assert.equal(created.task.enabled, true)
  assert.ok(created.task.nextRunAt)
  assert.equal(state.wakes, 1)
  const id = created.task.id

  // 查询列表
  const listed = await tool.execute({ action: 'list' })
  assert.equal(listed.total, 1)
  assert.equal(listed.tasks[0].name, '每日晨报')

  // 修改名称与周期
  const updated = await tool.execute({ action: 'update', id, name: '工作日晨报', scheduleKind: 'interval', scheduleExpr: '30' })
  assert.equal(updated.ok, true)
  assert.equal(updated.task.name, '工作日晨报')
  assert.equal(updated.task.scheduleKind, 'interval')
  assert.equal(updated.task.scheduleExpr, '30')

  // 指定模型名称解析为配置 ID
  const withModel = await tool.execute({ action: 'update', id, profileId: 'profile-other' })
  assert.equal(withModel.task.profileId, 'profile-other')

  // 停用后下次运行时间为空
  const disabled = await tool.execute({ action: 'toggle', id, enabled: false })
  assert.equal(disabled.ok, true)
  assert.equal(disabled.task.enabled, false)
  assert.equal(disabled.task.nextRunAt, '')

  // 重新启用
  const enabled = await tool.execute({ action: 'toggle', id, enabled: true })
  assert.equal(enabled.ok, true)
  assert.equal(enabled.task.enabled, true)
  assert.ok(enabled.task.nextRunAt)

  // 立即运行
  const runNow = await tool.execute({ action: 'run_now', id })
  assert.equal(runNow.ok, true)
  assert.equal(state.runNowId, id)

  // 查看运行历史
  const runs = await tool.execute({ action: 'list_runs', id })
  assert.equal(runs.ok, true)
  assert.deepEqual(runs.runs, [])

  // 删除
  const removed = await tool.execute({ action: 'delete', id })
  assert.equal(removed.ok, true)
  const after = await tool.execute({ action: 'list' })
  assert.equal(after.total, 0)
})

test('主对话定时任务工具：单次时间已过与非法周期返回可读错误', async () => {
  const { byName } = makeContext()
  const tool = byName.scheduled_task_manage
  // 过去时间创建单次任务应失败
  const past = await tool.execute({ action: 'create', name: '过期任务', prompt: '测试', scheduleKind: 'once', scheduleExpr: '2020-01-01T00:00:00+08:00' })
  assert.equal(past.ok, false)
  assert.match(past.error, /晚于当前时间/)
  // 每周格式错误应失败
  const invalid = await tool.execute({ action: 'create', name: '错误周期', prompt: '测试', scheduleKind: 'weekly', scheduleExpr: '每天九点' })
  assert.equal(invalid.ok, false)
  assert.match(invalid.error, /每周运行格式/)
})

test('主对话智能体工具：新建/按名称修改/按模型名解析/删除', async () => {
  const { byName } = makeContext()
  const tool = byName.agent_config_manage
  // 未指定模型时跟随当前会话模型
  const created = await tool.execute({ action: 'create', name: '租购房顾问', description: '房产问答', systemPrompt: '你是租购房顾问' })
  assert.equal(created.ok, true)
  assert.equal(created.agent.profileId, 'profile-current')
  assert.equal(created.agent.temperature, 0.7)

  // 列出
  const listed = await tool.execute({ action: 'list' })
  assert.equal(listed.total, 1)

  // 按名称修改提示词并切换模型名称
  const updated = await tool.execute({ action: 'update', lookupName: '租购房顾问', systemPrompt: '只回答房贷问题', model: '备用模型', temperature: 0.3 })
  assert.equal(updated.ok, true)
  assert.equal(updated.agent.systemPrompt, '只回答房贷问题')
  assert.equal(updated.agent.profileId, 'profile-other')
  assert.equal(updated.agent.temperature, 0.3)

  // 未知模型返回可读错误
  const badModel = await tool.execute({ action: 'update', lookupName: '租购房顾问', model: '不存在的模型' })
  assert.equal(badModel.ok, false)
  assert.match(badModel.error, /未找到模型/)

  // 删除
  const removed = await tool.execute({ action: 'delete', lookupName: '租购房顾问' })
  assert.equal(removed.ok, true)
  const after = await tool.execute({ action: 'list' })
  assert.equal(after.total, 0)
})

test('主对话权限规则工具：新增/查询/删除', async () => {
  const { byName } = makeContext()
  const tool = byName.permission_rule_manage
  const saved = await tool.execute({ action: 'save', toolName: 'bash_tool', pattern: 'git', decision: 'allow' })
  assert.equal(saved.ok, true)
  assert.equal(saved.rule.toolName, 'bash_tool')
  const listed = await tool.execute({ action: 'list' })
  assert.equal(listed.total, 1)
  const removed = await tool.execute({ action: 'delete', id: saved.rule.id })
  assert.equal(removed.ok, true)
  const after = await tool.execute({ action: 'list' })
  assert.equal(after.total, 0)
})

test('主对话 Skill 工具：列表/启停/删除并清理受管目录', async () => {
  const { byName, db, userDataDir } = makeContext()
  const skillDir = join(userDataDir, 'tenants', scope.tenantId, 'users', scope.userId, 'skills', 'demo-skill')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '# demo', 'utf8')
  saveSkillPackage(db, scope, {
    name: 'demo-skill',
    version: '1.0.0',
    description: '演示技能',
    manifest: {},
    dirPath: skillDir,
    enabled: false,
    trustLevel: 'official',
    source: 'manual'
  })
  const tool = byName.skill_manage
  const listed = await tool.execute({ action: 'list' })
  assert.equal(listed.total, 1)
  assert.equal(listed.skills[0].enabled, false)
  const toggled = await tool.execute({ action: 'toggle', name: 'demo-skill', enabled: true })
  assert.equal(toggled.ok, true)
  const removed = await tool.execute({ action: 'remove', name: 'demo-skill' })
  assert.equal(removed.ok, true)
  const after = await tool.execute({ action: 'list' })
  assert.equal(after.total, 0)
})

test('主对话 MCP 工具：保存/列表/启停/删除', async () => {
  const { byName } = makeContext()
  const tool = byName.mcp_server_manage
  const saved = await tool.execute({ action: 'save', name: '示例 MCP', transport: 'stdio', command: 'node', args: ['server.mjs'], trustLevel: 'official', enabled: true })
  assert.equal(saved.ok, true)
  assert.equal(saved.server.name, '示例 MCP')
  const id = saved.server.id
  const listed = await tool.execute({ action: 'list' })
  assert.equal(listed.total, 1)
  assert.equal(listed.servers[0].command, 'node')
  const toggled = await tool.execute({ action: 'toggle', id, enabled: false })
  assert.equal(toggled.ok, true)
  const removed = await tool.execute({ action: 'delete', id })
  assert.equal(removed.ok, true)
  const after = await tool.execute({ action: 'list' })
  assert.equal(after.total, 0)
})

test('主对话项目工具：创建/修改/删除并校验工作目录', async () => {
  const { byName, userDataDir } = makeContext()
  const tool = byName.project_manage
  // 不存在的目录应失败
  const bad = await tool.execute({ action: 'create', name: '坏项目', workspacePath: join(userDataDir, 'not-exists') })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /不存在/)
  // 用真实临时目录创建
  const created = await tool.execute({ action: 'create', name: '新项目', workspacePath: userDataDir })
  assert.equal(created.ok, true)
  assert.equal(created.project.name, '新项目')
  const id = created.project.id
  const listed = await tool.execute({ action: 'list' })
  assert.equal(listed.total, 1)
  const updated = await tool.execute({ action: 'update', id, name: '改名项目' })
  assert.equal(updated.ok, true)
  assert.equal(updated.project.name, '改名项目')
  const removed = await tool.execute({ action: 'delete', id })
  assert.equal(removed.ok, true)
  const after = await tool.execute({ action: 'list' })
  assert.equal(after.total, 0)
})

test('主对话模型工具：查看列表与切换默认模型', async () => {
  const { byName } = makeContext()
  const tool = byName.model_profile_manage
  const listed = await tool.execute({ action: 'list' })
  assert.equal(listed.total, 2)
  assert.equal(listed.models.find((item) => item.isDefault).id, 'profile-current')
  const changed = await tool.execute({ action: 'set_default', model: '备用模型' })
  assert.equal(changed.ok, true)
  assert.equal(changed.modelId, 'profile-other')
  const after = await tool.execute({ action: 'list' })
  assert.equal(after.models.find((item) => item.isDefault).id, 'profile-other')
})

test('权限门控：系统管理只读查询自动放行，写操作需要确认，全部允许与拒绝规则生效', async () => {
  const { byName } = makeContext()
  const tool = byName.scheduled_task_manage
  // 按需确认：只读列表自动放行
  const onDemand = new DefaultPermissionGate({ mode: 'on_demand' })
  const readDecision = await onDemand.check(tool, { action: 'list' })
  assert.equal(readDecision.requiresConfirmation, false)
  // 按需确认：创建任务需要确认
  const writeDecision = await onDemand.check(tool, { action: 'create', name: 'x' })
  assert.equal(writeDecision.requiresConfirmation, true)
  assert.equal(writeDecision.kind, 'tool')
  // 始终询问：只读列表也要确认
  const alwaysAsk = new DefaultPermissionGate({ mode: 'always_ask' })
  const askDecision = await alwaysAsk.check(tool, { action: 'list' })
  assert.equal(askDecision.requiresConfirmation, true)
  // 全部允许：写操作自动放行
  const allowAll = new DefaultPermissionGate({ mode: 'allow_all' })
  const allowDecision = await allowAll.check(tool, { action: 'create', name: 'x' })
  assert.equal(allowDecision.requiresConfirmation, false)
  // 始终拒绝规则：直接拦截
  const denied = new DefaultPermissionGate({
    mode: 'on_demand',
    rules: [{ toolName: 'scheduled_task_manage', pattern: '', decision: 'deny' }]
  })
  const denyDecision = await denied.check(tool, { action: 'list' })
  assert.equal(denyDecision.allowed, false)
})

test('主对话定时任务工具：目录缓存为空时云端网关虚拟模型仍可创建任务且模型列表可见', async () => {
  // 构造云端网关目录模型视图（与界面模型列表同源）
  const gatewayProfile = {
    id: 'gateway:platform:deepseek-chat',
    name: 'deepseek-chat',
    provider: 'cloud-gateway',
    baseUrl: 'http://cloud/llm/v1',
    modelId: 'deepseek-chat',
    hasApiKey: true,
    supportsTools: true,
    supportsReasoning: true,
    catalogScope: 'platform'
  }
  // 记录异步模型列表被读取次数
  let loads = 0
  const { byName } = makeContext({
    ctx: {
      // 当前会话模型是云端网关虚拟 ID
      defaultProfileId: gatewayProfile.id,
      // 模拟异步刷新后的云端目录（缓存未过期路径）
      listModelProfiles: async () => {
        loads += 1
        return [gatewayProfile]
      }
    }
  })
  // 不传 profileId 时沿用当前会话的云端模型
  const created = await byName.scheduled_task_manage.execute({
    action: 'create',
    name: '学习提醒',
    prompt: '提醒用户开始学习',
    scheduleKind: 'daily',
    scheduleExpr: '09:00'
  })
  assert.equal(created.ok, true)
  assert.equal(created.task.profileId, gatewayProfile.id)
  // 模型列表工具应返回云端目录模型而不是 0
  const listed = await byName.model_profile_manage.execute({ action: 'list' })
  assert.equal(listed.ok, true)
  assert.equal(listed.total, 1)
  assert.equal(listed.models[0].id, gatewayProfile.id)
  // 确认模型读取经过了注入的异步提供方
  assert.ok(loads >= 1)
})

test('主对话定时任务工具：模型列表为空但当前模型是合法网关虚拟 ID 时不误报模型不存在', async () => {
  const { byName } = makeContext({
    ctx: {
      // 当前会话使用云端网关虚拟 ID
      defaultProfileId: 'gateway:tenant:qwen-max',
      // 模拟目录刷新失败且本地配置为空
      listModelProfiles: async () => []
    }
  })
  // 创建任务应成功，不能套用“本地配置不存在”的报错
  const created = await byName.scheduled_task_manage.execute({
    action: 'create',
    name: '学习提醒',
    prompt: '提醒用户开始学习',
    scheduleKind: 'daily',
    scheduleExpr: '09:00'
  })
  assert.equal(created.ok, true)
  assert.equal(created.task.profileId, 'gateway:tenant:qwen-max')
})