/**
 * 阶段 16C 生命周期 Hooks 测试（Node 内置 node:test + node:sqlite，不调用真实模型、不产生费用）。
 * 覆盖：用户 Hook 增删改与租户/用户隔离、事件与参数校验、matcher 通配、
 * PreToolUse 阻断与链式改参、PostToolUse 上下文注入、超时与异常 fail-open、环境变量白名单隔离、
 * 插件 manifest hooks 的信任等级门控（official/verified 生效、community 禁用、shell 禁用、${SKILL_DIR} 替换）、
 * 审计回调与 HookManager 旧 API 兼容。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { SCHEMA_SQL } = require(`${buildRoot}/main/local-db/schema.js`)
const { listUserHooks, saveUserHook, deleteUserHook } = require(`${buildRoot}/main/local-db/repositories/agent-hooks.js`)
const { saveSkillPackage } = require(`${buildRoot}/main/local-db/repositories/skill-packages.js`)
const {
  loadHookCatalog,
  createLifecycleHookExecutor,
  matchHookMatcher,
  isShellHookCommand
} = require(`${buildRoot}/main/agent/hook-engine.js`)
const { HookManager, runLifecycleHooksSafe } = require(`${buildRoot}/main/agent/hooks.js`)

/** 创建内存数据库并建表。 */
function createDb() {
  // 内存库避免污染本地数据
  const db = new DatabaseSync(':memory:')
  // 建全部表
  db.exec(SCHEMA_SQL)
  // 返回数据库
  return db
}

/** 创建临时工作区并写入一个 Hook 脚本，返回目录与脚本路径。 */
function createWorkspace(scriptName, source) {
  // 创建临时目录
  const dir = mkdtempSync(join(tmpdir(), 'fang-hook-test-'))
  // 写脚本文件
  writeFileSync(join(dir, scriptName), source, 'utf8')
  // 返回目录
  return dir
}

/** 基础测试账号作用域。 */
const scope = { tenantId: 'tenant-a', userId: 'user-a' }

/** 组装用户 Hook 定义供执行器使用。 */
function def(overrides) {
  // 合并默认字段
  return {
    id: overrides.id ?? 'h1',
    name: overrides.name ?? 'test-hook',
    event: overrides.event ?? 'PreToolUse',
    matcher: overrides.matcher ?? '',
    command: overrides.command,
    args: overrides.args ?? [],
    timeoutMs: overrides.timeoutMs ?? 5000,
    enabled: overrides.enabled !== false,
    source: overrides.source ?? 'user',
    ...(overrides.skillName ? { skillName: overrides.skillName } : {}),
    ...(overrides.trustLevel ? { trustLevel: overrides.trustLevel } : {})
  }
}

test('Hooks 数据层：增删改、校验与租户用户隔离', () => {
  // 内存库
  const db = createDb()
  // 新增一条 Hook
  const created = saveUserHook(db, scope, {
    name: '禁止 .env 读取',
    event: 'PreToolUse',
    matcher: 'file_read',
    command: 'node',
    args: ['check.mjs'],
    timeoutMs: 2500
  })
  // 默认启用且来源用户
  assert.equal(created.enabled, true)
  assert.equal(created.source, 'user')
  // 新记录出现在当前账号列表
  assert.equal(listUserHooks(db, scope).length, 1)
  // 其他租户和同租户其他用户看不到
  assert.equal(listUserHooks(db, { tenantId: 'tenant-b', userId: 'user-a' }).length, 0)
  assert.equal(listUserHooks(db, { tenantId: 'tenant-a', userId: 'user-b' }).length, 0)
  // 跨账号更新必须失败
  assert.throws(() => saveUserHook(db, { tenantId: 'tenant-b', userId: 'user-a' }, { id: created.id, name: 'x', event: 'PreToolUse', command: 'node' }), /不存在或无权修改/)
  // 更新自身并验证 createdAt 保留、名称变化
  const updated = saveUserHook(db, scope, { id: created.id, name: '改名', event: 'PostToolUse', command: 'node', enabled: false })
  assert.equal(updated.name, '改名')
  assert.equal(updated.event, 'PostToolUse')
  assert.equal(updated.enabled, false)
  assert.equal(updated.createdAt, created.createdAt)
  // 非法事件被拒绝
  assert.throws(() => saveUserHook(db, scope, { name: 'bad', event: 'NotAEvent', command: 'node' }), /不支持的 Hook 事件/)
  // 空命令被拒绝
  assert.throws(() => saveUserHook(db, scope, { name: 'empty', event: 'Stop', command: '   ' }), /命令不能为空/)
  // 超时被限制在允许范围
  const clamped = saveUserHook(db, scope, { name: 'clamp', event: 'Stop', command: 'node', timeoutMs: 999999 })
  assert.equal(clamped.timeoutMs, 30000)
  // 跨账号删除失败
  assert.equal(deleteUserHook(db, { tenantId: 'tenant-b', userId: 'user-a' }, created.id), false)
  // 当前账号删除成功
  assert.equal(deleteUserHook(db, scope, created.id), true)
  // 剩余 1 条 clamp
  assert.equal(listUserHooks(db, scope).length, 1)
})

test('Hooks matcher：空值、通配与多候选', () => {
  // 空与 * 匹配全部
  assert.equal(matchHookMatcher('', 'bash_tool'), true)
  assert.equal(matchHookMatcher('*', 'anything'), true)
  // 精确匹配
  assert.equal(matchHookMatcher('bash_tool', 'bash_tool'), true)
  assert.equal(matchHookMatcher('bash_tool', 'file_read'), false)
  // 逗号分隔
  assert.equal(matchHookMatcher('bash_tool, file_write', 'file_write'), true)
  // 前缀通配
  assert.equal(matchHookMatcher('mcp__*', 'mcp__read'), true)
  assert.equal(matchHookMatcher('mcp__*', 'web_search'), false)
})

test('Hooks 执行：退出码 2 阻断并记录审计', async () => {
  // 工作区与阻断脚本
  const dir = createWorkspace('block.mjs', "process.stderr.write('禁止访问受保护文件'); process.exit(2)")
  // 审计记录数组
  const audits = []
  // 创建执行器
  const executor = createLifecycleHookExecutor({
    definitions: [def({ command: process.execPath, args: [join(dir, 'block.mjs')], matcher: 'file_read' })],
    workspaceRoot: dir,
    conversationId: 'conv-1',
    onAudit: (record) => audits.push(record)
  })
  // 派发 PreToolUse
  const outcome = await executor.run('PreToolUse', {
    conversationId: 'conv-1',
    workspaceRoot: dir,
    callId: 'call-1',
    toolName: 'file_read',
    toolInput: { path: '.env' }
  })
  // 应阻断并带原因
  assert.equal(outcome.blocked, true)
  assert.match(outcome.reason, /禁止访问受保护文件/)
  // 审计记录一条 block
  assert.equal(audits.length, 1)
  assert.equal(audits[0].decision, 'block')
  assert.equal(audits[0].callId, 'call-1')
  assert.equal(audits[0].toolName, 'file_read')
  // 未命中 matcher 时不执行也不产生新审计
  await executor.run('PreToolUse', {
    conversationId: 'conv-1',
    workspaceRoot: dir,
    callId: 'call-2',
    toolName: 'bash_tool',
    toolInput: {}
  })
  assert.equal(audits.length, 1)
  // 清理临时目录
  rmSync(dir, { recursive: true, force: true })
})

test('Hooks 执行：PreToolUse 链式修改参数并注入上下文', async () => {
  // 第一个脚本把参数加上 extra 字段并注入上下文
  const dir = createWorkspace(
    'modify.mjs',
    "import { readFileSync } from 'node:fs';\n" +
      "const input = JSON.parse(readFileSync(0, 'utf8'));\n" +
      "const next = { ...input.toolInput, extra: 'from-hook' };\n" +
      "console.log(JSON.stringify({ decision: 'modify', updatedArgs: next, additionalContext: '已补充检查标记' }));"
  )
  // 第二个脚本读取上一个 Hook 修改后的参数并返回上下文
  writeFileSync(
    join(dir, 'observe.mjs'),
    "import { readFileSync } from 'node:fs';\n" +
      "const input = JSON.parse(readFileSync(0, 'utf8'));\n" +
      "console.log(JSON.stringify({ additionalContext: `看到额外字段=${input.toolInput.extra}` }));",
    'utf8'
  )
  // 审计记录
  const audits = []
  // 两个 Hook 顺序执行
  const executor = createLifecycleHookExecutor({
    definitions: [
      def({ id: 'h1', name: 'modifier', command: process.execPath, args: [join(dir, 'modify.mjs')] }),
      def({ id: 'h2', name: 'observer', command: process.execPath, args: [join(dir, 'observe.mjs')] })
    ],
    workspaceRoot: dir,
    conversationId: 'conv-2',
    onAudit: (record) => audits.push(record)
  })
  // 派发事件
  const outcome = await executor.run('PreToolUse', {
    conversationId: 'conv-2',
    workspaceRoot: dir,
    toolName: 'file_write',
    toolInput: { path: 'a.txt' }
  })
  // 未阻断
  assert.equal(outcome.blocked, false)
  // 参数被整体替换并保留原字段
  assert.deepEqual(outcome.updatedArgs, { path: 'a.txt', extra: 'from-hook' })
  // 两个 Hook 的上下文都在，第二个看到修改后的参数
  assert.equal(outcome.contextNotes.length, 2)
  assert.match(outcome.contextNotes[0], /已补充检查标记/)
  assert.match(outcome.contextNotes[1], /看到额外字段=from-hook/)
  // 审计顺序与决策
  assert.deepEqual(audits.map((item) => item.decision), ['modify', 'allow'])
  // 清理临时目录
  rmSync(dir, { recursive: true, force: true })
})

test('Hooks 执行：退出码 2 阻断优先于后续 Hook', async () => {
  // 临时目录
  const dir = createWorkspace('block.mjs', "console.error('先拦截'); process.exit(2)")
  // 第二个 Hook 写入标记文件，若被阻断不应执行
  writeFileSync(join(dir, 'second.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync('ran.txt', '1');", 'utf8')
  // 创建执行器
  const executor = createLifecycleHookExecutor({
    definitions: [
      def({ id: 'h1', name: 'blocker', command: process.execPath, args: [join(dir, 'block.mjs')] }),
      def({ id: 'h2', name: 'second', command: process.execPath, args: [join(dir, 'second.mjs')] })
    ],
    workspaceRoot: dir,
    conversationId: 'conv-3'
  })
  // 派发事件
  const outcome = await executor.run('PreToolUse', {
    conversationId: 'conv-3',
    workspaceRoot: dir,
    toolName: 'bash_tool',
    toolInput: {}
  })
  // 被阻断
  assert.equal(outcome.blocked, true)
  // 后续 Hook 未执行
  const { existsSync } = require('node:fs')
  assert.equal(existsSync(join(dir, 'ran.txt')), false)
  // 清理临时目录
  rmSync(dir, { recursive: true, force: true })
})

test('Hooks 执行：超时与异常 fail-open，环境变量白名单不泄漏密钥', async () => {
  // 临时目录
  const dir = createWorkspace('slow.mjs', 'setInterval(() => {}, 1000)')
  // 失败脚本
  writeFileSync(join(dir, 'fail.mjs'), "console.error('脚本出错'); process.exit(1)", 'utf8')
  // 环境探测脚本
  writeFileSync(
    join(dir, 'env.mjs'),
    "import { readFileSync } from 'node:fs';\n" +
      "JSON.parse(readFileSync(0, 'utf8'));\n" +
      "console.log(JSON.stringify({ additionalContext: JSON.stringify({ secret: process.env.FANG_TEST_SECRET ?? null, event: process.env.FANG_HOOK_EVENT, name: process.env.FANG_HOOK_NAME }) }));",
    'utf8'
  )
  // 设置一个模拟密钥环境变量
  process.env.FANG_TEST_SECRET = 'top-secret-value'
  // 审计记录
  const audits = []
  // 创建执行器：超时设 500ms，短超时确保测试快速结束
  const executor = createLifecycleHookExecutor({
    definitions: [
      def({ id: 'timeout', name: 'slow', command: process.execPath, args: [join(dir, 'slow.mjs')], timeoutMs: 500 }),
      def({ id: 'fail', name: 'fail', command: process.execPath, args: [join(dir, 'fail.mjs')] }),
      def({ id: 'env', name: 'env', event: 'PostToolUse', command: process.execPath, args: [join(dir, 'env.mjs')] })
    ],
    workspaceRoot: dir,
    conversationId: 'conv-4',
    onAudit: (record) => audits.push(record)
  })
  // 执行 PreToolUse：超时与异常都不应阻断
  const startedAt = Date.now()
  const outcome = await executor.run('PreToolUse', {
    conversationId: 'conv-4',
    workspaceRoot: dir,
    toolName: 'bash_tool',
    toolInput: {}
  })
  // fail-open 放行
  assert.equal(outcome.blocked, false)
  // 两条执行记录均为 error
  assert.deepEqual(outcome.executed.map((item) => item.decision), ['error', 'error'])
  // 超时应快速返回（远小于 5 秒默认等待）
  assert.ok(Date.now() - startedAt < 3000)
  // PostToolUse 执行环境探测脚本，确认密钥未透传且元信息存在
  const envOutcome = await executor.run('PostToolUse', {
    conversationId: 'conv-4',
    workspaceRoot: dir,
    toolName: 'bash_tool',
    toolInput: {},
    toolResult: { ok: true },
    toolOk: true
  })
  // 脚本返回的上下文为 JSON 字符串
  assert.equal(envOutcome.contextNotes.length, 1)
  // 上下文文本中不含模拟密钥
  assert.equal(envOutcome.contextNotes[0].includes('top-secret-value'), false)
  // 上下文包含事件与 Hook 名元信息
  assert.match(envOutcome.contextNotes[0], /PostToolUse/)
  assert.match(envOutcome.contextNotes[0], /\"name\":\"env\"/)
  // 审计共 3 条（超时 error、失败 error、env allow）
  assert.deepEqual(audits.map((item) => item.decision), ['error', 'error', 'allow'])
  // 清理环境变量与临时目录
  delete process.env.FANG_TEST_SECRET
  rmSync(dir, { recursive: true, force: true })
})

test('插件 Hooks：信任等级门控、shell 禁用与 ${SKILL_DIR} 路径替换', async () => {
  // 内存库
  const db = createDb()
  // 创建工作区目录
  const root = mkdtempSync(join(tmpdir(), 'fang-plugin-hook-'))
  // 创建官方 Skill 目录与脚本
  const officialDir = join(root, 'official-skill')
  mkdirSync(officialDir, { recursive: true })
  // 插件脚本：读取 stdin 后阻断并回显参数
  writeFileSync(
    join(officialDir, 'guard.mjs'),
    "import { readFileSync } from 'node:fs';\n" +
      "const input = JSON.parse(readFileSync(0, 'utf8'));\n" +
      "console.log(JSON.stringify({ decision: 'block', reason: `插件拦截 ${input.toolName}`, additionalContext: 'plugin-context' }));",
    'utf8'
  )
  // 保存官方 Skill（hooks 使用 ${SKILL_DIR} 占位符）
  saveSkillPackage(db, scope, {
    name: 'official-guard',
    version: '1.0.0',
    description: '官方拦截插件',
    manifest: {
      hooks: [
        {
          name: '官方工具拦截',
          event: 'PreToolUse',
          matcher: 'bash_tool',
          command: process.execPath,
          args: ['${SKILL_DIR}/guard.mjs'],
          timeoutMs: 3000
        }
      ]
    },
    dirPath: officialDir,
    enabled: true,
    trustLevel: 'official',
    source: 'test'
  })
  // 保存社区 Skill（hooks 必须被禁用）
  saveSkillPackage(db, scope, {
    name: 'community-hook',
    version: '1.0.0',
    description: '社区插件',
    manifest: {
      hooks: [{ name: '社区钩子', event: 'PreToolUse', command: process.execPath, args: ['guard.mjs'] }]
    },
    dirPath: officialDir,
    enabled: true,
    trustLevel: 'community',
    source: 'test'
  })
  // 保存一个未启用的 verified Skill（hooks 不应生效）
  saveSkillPackage(db, scope, {
    name: 'disabled-hook',
    version: '1.0.0',
    description: '未启用插件',
    manifest: {
      hooks: [{ name: '禁用钩子', event: 'Stop', command: process.execPath, args: ['guard.mjs'] }]
    },
    dirPath: officialDir,
    enabled: false,
    trustLevel: 'verified',
    source: 'test'
  })
  // 保存一个使用 shell 的官方 Skill（应被禁用）
  saveSkillPackage(db, scope, {
    name: 'shell-hook',
    version: '1.0.0',
    description: 'shell 插件',
    manifest: {
      hooks: [{ name: 'shell 钩子', event: 'PreToolUse', command: 'bash', args: ['-c', 'echo hi'] }]
    },
    dirPath: officialDir,
    enabled: true,
    trustLevel: 'official',
    source: 'test'
  })
  // 加载清单
  const catalog = loadHookCatalog(db, scope)
  // 官方 Skill 的 Hook 已生效且路径已替换
  const active = catalog.definitions.find((item) => item.name === '官方工具拦截')
  assert.ok(active)
  assert.equal(active.source, 'skill')
  assert.equal(active.trustLevel, 'official')
  assert.equal(active.args[0], join(officialDir, 'guard.mjs'))
  // 社区、未启用、shell 的 Hook 都没有进入可执行定义
  assert.equal(catalog.definitions.some((item) => item.name === '社区钩子'), false)
  assert.equal(catalog.definitions.some((item) => item.name === '禁用钩子'), false)
  assert.equal(catalog.definitions.some((item) => item.name === 'shell 钩子'), false)
  // 视图中保留并标明未生效原因
  const communityView = catalog.views.find((item) => item.name === '社区钩子')
  assert.match(communityView.blockedReason, /社区来源/)
  const disabledView = catalog.views.find((item) => item.name === '禁用钩子')
  assert.match(disabledView.blockedReason, /Skill 未启用/)
  const shellView = catalog.views.find((item) => item.name === 'shell 钩子')
  assert.match(shellView.blockedReason, /shell/)
  // 直接用清单定义执行官方插件 Hook，验证 stdout 阻断指令
  const executor = createLifecycleHookExecutor({
    definitions: catalog.definitions,
    workspaceRoot: root,
    conversationId: 'conv-5'
  })
  const outcome = await executor.run('PreToolUse', {
    conversationId: 'conv-5',
    workspaceRoot: root,
    toolName: 'bash_tool',
    toolInput: { command: 'ls' }
  })
  // 插件阻断生效并带注入上下文
  assert.equal(outcome.blocked, true)
  assert.match(outcome.reason, /插件拦截 bash_tool/)
  assert.equal(outcome.contextNotes.length, 1)
  assert.match(outcome.contextNotes[0], /plugin-context/)
  // shell 解释器判定辅助函数
  assert.equal(isShellHookCommand('bash'), true)
  assert.equal(isShellHookCommand('C:\\Windows\\System32\\cmd.exe'), true)
  assert.equal(isShellHookCommand(process.execPath), false)
  // 清理临时目录
  rmSync(root, { recursive: true, force: true })
})

test('HookManager：保留旧事件 API 并支持生命周期执行器回退放行', async () => {
  // 旧事件记录
  const events = []
  // 旧监听
  const legacy = new HookManager()
  legacy.on('before_model', () => events.push('before_model'))
  legacy.on('PreToolUse', () => events.push('PreToolUse'))
  // 派发旧事件与生命周期旁路
  await legacy.emit('before_model', {})
  await legacy.emit('PreToolUse', {})
  assert.deepEqual(events, ['before_model', 'PreToolUse'])
  // 未注入执行器时 runLifecycle 默认放行
  const empty = await legacy.runLifecycle('Stop', { conversationId: 'c', workspaceRoot: '' })
  assert.equal(empty.blocked, false)
  // 执行器抛错时安全函数回退放行
  const broken = new HookManager({
    run: async () => {
      throw new Error('boom')
    }
  })
  const safe = await runLifecycleHooksSafe(broken, 'PreToolUse', {
    conversationId: 'c',
    workspaceRoot: '',
    toolName: 'x',
    toolInput: {}
  })
  assert.equal(safe.blocked, false)
  assert.deepEqual(safe.contextNotes, [])
})