/**
 * 阶段 16D 多 Agent 写隔离与自定义子 Agent 测试（不调用真实模型、不产生费用）。
 * 覆盖：子 Agent 定义 CRUD 与租户/用户隔离、权限继承（子级不能比父级更宽松）、
 * 工具白名单按只读/写模式裁剪、隔离工作区复制排除敏感与大目录、diff 计算、
 * 合并成功/冲突拒绝/受保护路径拒绝/路径穿越拒绝、清理隔离目录、工具入参契约。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { SCHEMA_SQL } = require(`${buildRoot}/main/local-db/schema.js`)
const {
  listSubagentConfigs,
  getSubagentConfig,
  findSubagentConfig,
  createSubagentConfig,
  updateSubagentConfig,
  deleteSubagentConfig
} = require(`${buildRoot}/main/local-db/repositories/subagent-configs.js`)
const {
  createSubagentIsolatedWorkspace,
  computeSubagentWorkspaceDiff,
  hasSubagentWorkspaceChanges,
  mergeSubagentWorkspace,
  cleanupSubagentWorktree
} = require(`${buildRoot}/main/agent/subagent-workspace.js`)
const {
  resolveEffectiveSubagentPermissionMode,
  resolveSubagentToolWhitelist,
  buildSubagentDefinitionsPrompt,
  SUBAGENT_DEFAULT_READONLY_TOOLS,
  SUBAGENT_DEFAULT_WRITE_TOOLS
} = require(`${buildRoot}/shared/subagent-config.js`)
const {
  createSubagentTool,
  createSubagentParallelTool
} = require(`${buildRoot}/main/agent/tools/subagent-tool.js`)

// 测试账号 A
const scopeA = { tenantId: 'tenant-a', userId: 'user-a' }
// 测试账号 B（同租户不同用户）
const scopeB = { tenantId: 'tenant-a', userId: 'user-b' }
// 测试租户 C（不同租户）
const scopeC = { tenantId: 'tenant-c', userId: 'user-a' }

/** 创建内存数据库并建全部表。 */
function createDb() {
  // 内存库避免污染真实数据
  const db = new DatabaseSync(':memory:')
  // 执行建表 SQL
  db.exec(SCHEMA_SQL)
  // 返回数据库
  return db
}

test('子 Agent 定义数据层：CRUD、重名校验与租户用户隔离', () => {
  // 准备内存库
  const db = createDb()
  // 新建只读子 Agent
  const created = createSubagentConfig(db, scopeA, {
    name: '资料整理助手',
    description: '把材料整理成要点',
    systemPrompt: '只输出结构化要点',
    mode: 'readonly',
    permissionMode: 'on_demand',
    temperature: 0.3,
    tools: ['file_read', 'web_search']
  })
  // 校验字段
  assert.equal(created.name, '资料整理助手')
  assert.equal(created.mode, 'readonly')
  assert.deepEqual(created.tools, ['file_read', 'web_search'])
  // 同账号重名（大小写不敏感）应拒绝
  assert.throws(() => createSubagentConfig(db, scopeA, { name: '资料整理助手' }), /已存在同名子 Agent/)
  // 另外两个作用域均不可见
  assert.equal(getSubagentConfig(db, scopeB, created.id), null)
  assert.equal(getSubagentConfig(db, scopeC, created.id), null)
  assert.equal(listSubagentConfigs(db, scopeB).length, 0)
  assert.equal(listSubagentConfigs(db, scopeC).length, 0)
  // 不同账号可创建同名定义，互不影响
  const other = createSubagentConfig(db, scopeB, { name: '资料整理助手', mode: 'write' })
  assert.equal(other.mode, 'write')
  // 按名称查找不区分大小写
  const byName = findSubagentConfig(db, scopeA, '资料整理助手')
  assert.equal(byName?.id, created.id)
  // 更新归属校验：B 不能修改 A 的定义
  const notChanged = updateSubagentConfig(db, scopeB, created.id, { name: '越权修改' })
  assert.equal(notChanged, null)
  // A 正常更新
  const updated = updateSubagentConfig(db, scopeA, created.id, {
    name: '资料整理助手',
    mode: 'write',
    permissionMode: 'always_ask',
    tools: ['file_read', 'file_write', 'bash_tool']
  })
  assert.equal(updated?.mode, 'write')
  assert.equal(updated?.permissionMode, 'always_ask')
  assert.deepEqual(updated?.tools, ['file_read', 'file_write', 'bash_tool'])
  // B 不能删除 A 的定义
  assert.equal(deleteSubagentConfig(db, scopeB, created.id), false)
  // A 删除成功
  assert.equal(deleteSubagentConfig(db, scopeA, created.id), true)
  assert.equal(listSubagentConfigs(db, scopeA).length, 0)
})

test('子 Agent 权限继承：父级严格程度是上限，子级不能更宽松', () => {
  // 父级 allow_all 时，子级可按自身配置收紧或沿用
  assert.equal(resolveEffectiveSubagentPermissionMode('allow_all', 'inherit'), 'allow_all')
  assert.equal(resolveEffectiveSubagentPermissionMode('allow_all', 'on_demand'), 'on_demand')
  assert.equal(resolveEffectiveSubagentPermissionMode('allow_all', 'always_ask'), 'always_ask')
  // 父级 on_demand 时，子级不能放宽到 allow_all，只能保持或更严格
  assert.equal(resolveEffectiveSubagentPermissionMode('on_demand', 'inherit'), 'on_demand')
  assert.equal(resolveEffectiveSubagentPermissionMode('on_demand', 'on_demand'), 'on_demand')
  assert.equal(resolveEffectiveSubagentPermissionMode('on_demand', 'always_ask'), 'always_ask')
  // 父级 always_ask 时，子级永远保持 always_ask
  assert.equal(resolveEffectiveSubagentPermissionMode('always_ask', 'inherit'), 'always_ask')
  assert.equal(resolveEffectiveSubagentPermissionMode('always_ask', 'on_demand'), 'always_ask')
  assert.equal(resolveEffectiveSubagentPermissionMode('always_ask', 'always_ask'), 'always_ask')
})

test('工具白名单按模式裁剪：只读模式剔除写类工具，默认集合与 MCP 键保留', () => {
  // 只读模式即使请求写工具也被剔除并回退默认只读集合
  const readonly = resolveSubagentToolWhitelist('readonly', ['file_read', 'file_write', 'bash_tool'])
  assert.deepEqual(readonly, ['file_read'])
  // 只选写工具时全部被剔除，回退默认只读工具
  const fallbackReadonly = resolveSubagentToolWhitelist('readonly', ['file_write', 'bash_tool'])
  assert.deepEqual(fallbackReadonly, [...SUBAGENT_DEFAULT_READONLY_TOOLS])
  // 写模式保留写工具
  const write = resolveSubagentToolWhitelist('write', ['file_read', 'file_write', 'run_python_script'])
  assert.deepEqual(write, ['file_read', 'file_write', 'run_python_script'])
  // 写模式未指定时回退默认写工具全集
  assert.deepEqual(resolveSubagentToolWhitelist('write', undefined), [...SUBAGENT_DEFAULT_WRITE_TOOLS])
  // MCP 工具键（serverId:originalName）保留
  const withMcp = resolveSubagentToolWhitelist('readonly', ['file_read', 'srv1:search_house'])
  assert.deepEqual(withMcp, ['file_read', 'srv1:search_house'])
  // 定义提示词列表包含名称、模式与描述
  const prompt = buildSubagentDefinitionsPrompt([
    { name: '整理助手', description: '整理资料', mode: 'readonly' },
    { name: '改稿助手', description: '修改文档', mode: 'write' }
  ])
  assert.match(prompt, /整理助手（只读）/)
  assert.match(prompt, /改稿助手（可写隔离工作区）/)
  // 空列表不生成提示词
  assert.equal(buildSubagentDefinitionsPrompt([]), '')
})

test('写子 Agent 隔离工作区：复制工作区并排除敏感/大目录，基线清单路径正确', () => {
  // 临时 userData 与主工作区
  const userDataDir = mkdtempSync(join(tmpdir(), 'fang-subagent-userdata-'))
  const baseRoot = mkdtempSync(join(tmpdir(), 'fang-subagent-base-'))
  try {
    // 主工作区建立多层文件
    mkdirSync(join(baseRoot, 'docs'), { recursive: true })
    writeFileSync(join(baseRoot, 'readme.md'), 'hello\nworld\n', 'utf8')
    writeFileSync(join(baseRoot, 'docs', 'plan.md'), 'plan v1\n', 'utf8')
    // 应被排除的目录与受保护文件
    mkdirSync(join(baseRoot, '.git'), { recursive: true })
    writeFileSync(join(baseRoot, '.git', 'config'), 'secret-git', 'utf8')
    mkdirSync(join(baseRoot, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(baseRoot, 'node_modules', 'pkg', 'index.js'), 'dep', 'utf8')
    writeFileSync(join(baseRoot, '.env'), 'API_KEY=secret', 'utf8')
    // 创建隔离副本
    const created = createSubagentIsolatedWorkspace({
      userDataDir,
      scope: { tenantId: 'tenant-a', userId: 'user-a' },
      conversationId: 'conversation-1',
      baseRoot,
      subagentType: '改稿助手'
    })
    // 必须创建成功
    assert.equal(created.ok, true)
    assert.ok(created.workspaceRoot && created.worktreeDir)
    // 包含普通文件与嵌套路径基线
    assert.equal(readFileSync(join(created.workspaceRoot, 'readme.md'), 'utf8'), 'hello\nworld\n')
    assert.equal(readFileSync(join(created.workspaceRoot, 'docs', 'plan.md'), 'utf8'), 'plan v1\n')
    assert.ok(created.baseManifest['readme.md'])
    assert.ok(created.baseManifest['docs/plan.md'])
    // 排除目录与敏感文件
    assert.equal(existsSync(join(created.workspaceRoot, '.git')), false)
    assert.equal(existsSync(join(created.workspaceRoot, 'node_modules')), false)
    assert.equal(existsSync(join(created.workspaceRoot, '.env')), false)
    // 隔离目录位于 userData 的账号隔离目录下
    assert.match(created.worktreeDir.replace(/\\/g, '/'), /tenants\/tenant-a\/users\/user-a\/subagent-worktrees\/conversation-1\//)
    // 清理后整个隔离目录被删除
    cleanupSubagentWorktree(created.worktreeDir)
    assert.equal(existsSync(created.worktreeDir), false)
    // 非 subagent-worktrees 目录拒绝清理（防止误删）
    cleanupSubagentWorktree(baseRoot)
    assert.equal(existsSync(baseRoot), true)
  } finally {
    rmSync(userDataDir, { recursive: true, force: true })
    rmSync(baseRoot, { recursive: true, force: true })
  }
})

test('写子 Agent diff 与合并：正常合并、基线冲突拒绝、受保护路径/路径穿越拒绝', () => {
  // 临时目录
  const userDataDir = mkdtempSync(join(tmpdir(), 'fang-subagent-merge-ud-'))
  const baseRoot = mkdtempSync(join(tmpdir(), 'fang-subagent-merge-base-'))
  try {
    // 主工作区初始文件
    mkdirSync(join(baseRoot, 'src'), { recursive: true })
    writeFileSync(join(baseRoot, 'src', 'a.txt'), 'line1\nline2\n', 'utf8')
    writeFileSync(join(baseRoot, 'old.txt'), 'to be deleted\n', 'utf8')
    // 创建隔离副本
    const created = createSubagentIsolatedWorkspace({
      userDataDir,
      scope: { tenantId: 'tenant-a', userId: 'user-a' },
      conversationId: 'conversation-2',
      baseRoot,
      subagentType: 'editor'
    })
    assert.equal(created.ok, true)
    // 隔离区修改、新增、删除
    writeFileSync(join(created.workspaceRoot, 'src', 'a.txt'), 'line1\nline2 changed\nline3\n', 'utf8')
    writeFileSync(join(created.workspaceRoot, 'new.md'), '# new file\n', 'utf8')
    rmSync(join(created.workspaceRoot, 'old.txt'))
    // 计算差异
    const diff = computeSubagentWorkspaceDiff(baseRoot, created.workspaceRoot)
    assert.equal(hasSubagentWorkspaceChanges(diff), true)
    assert.equal(diff.allFiles.length, 3)
    // 新增/修改/删除分类
    const byPath = Object.fromEntries(diff.allFiles.map((item) => [item.path, item]))
    assert.equal(byPath['src/a.txt'].kind, 'modified')
    assert.equal(byPath['new.md'].kind, 'added')
    assert.equal(byPath['old.txt'].kind, 'deleted')
    // patch 中包含新增行与删除行标记
    assert.match(diff.patch, /\+ line2 changed/)
    assert.match(diff.patch, /\+ # new file/)
    // 主工作区在合并前未变化
    assert.equal(readFileSync(join(baseRoot, 'src', 'a.txt'), 'utf8'), 'line1\nline2\n')
    // 审批通过后合并
    const merged = mergeSubagentWorkspace({
      baseRoot,
      isolatedRoot: created.workspaceRoot,
      baseManifest: created.baseManifest,
      diff
    })
    assert.equal(merged.ok, true)
    assert.equal(merged.mergedCount, 3)
    assert.equal(readFileSync(join(baseRoot, 'src', 'a.txt'), 'utf8'), 'line1\nline2 changed\nline3\n')
    assert.equal(readFileSync(join(baseRoot, 'new.md'), 'utf8'), '# new file\n')
    assert.equal(existsSync(join(baseRoot, 'old.txt')), false)
    // 清理
    cleanupSubagentWorktree(created.worktreeDir)
    assert.equal(existsSync(created.worktreeDir), false)
  } finally {
    rmSync(userDataDir, { recursive: true, force: true })
    rmSync(baseRoot, { recursive: true, force: true })
  }

  // 基线冲突测试
  const userDataDir2 = mkdtempSync(join(tmpdir(), 'fang-subagent-conflict-ud-'))
  const baseRoot2 = mkdtempSync(join(tmpdir(), 'fang-subagent-conflict-base-'))
  try {
    writeFileSync(join(baseRoot2, 'a.txt'), 'v1\n', 'utf8')
    const created = createSubagentIsolatedWorkspace({
      userDataDir: userDataDir2,
      scope: { tenantId: 'tenant-a', userId: 'user-a' },
      conversationId: 'conversation-3',
      baseRoot: baseRoot2,
      subagentType: 'editor'
    })
    // 隔离区改文件
    writeFileSync(join(created.workspaceRoot, 'a.txt'), 'v2-subagent\n', 'utf8')
    const diff = computeSubagentWorkspaceDiff(baseRoot2, created.workspaceRoot)
    // 主工作区在运行期间被外部修改
    writeFileSync(join(baseRoot2, 'a.txt'), 'v2-main\n', 'utf8')
    const merged = mergeSubagentWorkspace({
      baseRoot: baseRoot2,
      isolatedRoot: created.workspaceRoot,
      baseManifest: created.baseManifest,
      diff
    })
    // 应判定冲突并整体拒绝，主工作区保持外部改动
    assert.equal(merged.ok, false)
    assert.deepEqual(merged.conflicts, ['a.txt'])
    assert.equal(readFileSync(join(baseRoot2, 'a.txt'), 'utf8'), 'v2-main\n')
    // 清理
    cleanupSubagentWorktree(created.worktreeDir)
  } finally {
    rmSync(userDataDir2, { recursive: true, force: true })
    rmSync(baseRoot2, { recursive: true, force: true })
  }

  // 受保护路径与路径穿越拒绝测试
  const baseRoot3 = mkdtempSync(join(tmpdir(), 'fang-subagent-protect-'))
  const isolatedRoot3 = mkdtempSync(join(tmpdir(), 'fang-subagent-protect-iso-'))
  try {
    // 构造伪造 diff 试图合并 .env 与越界路径
    writeFileSync(join(isolatedRoot3, '.env'), 'HACK=1\n', 'utf8')
    const envMerge = mergeSubagentWorkspace({
      baseRoot: baseRoot3,
      isolatedRoot: isolatedRoot3,
      baseManifest: {},
      diff: { files: [{ path: '.env', kind: 'added', additions: 1, deletions: 0 }], patch: '', truncated: false, allFiles: [{ path: '.env', kind: 'added', additions: 1, deletions: 0 }], totalAdditions: 1, totalDeletions: 0 }
    })
    assert.equal(envMerge.ok, false)
    assert.match(envMerge.error || '', /受保护路径|拒绝/)
    // 路径穿越拒绝
    const traversal = mergeSubagentWorkspace({
      baseRoot: baseRoot3,
      isolatedRoot: isolatedRoot3,
      baseManifest: {},
      diff: { files: [{ path: '../escape.txt', kind: 'added', additions: 1, deletions: 0 }], patch: '', truncated: false, allFiles: [{ path: '../escape.txt', kind: 'added', additions: 1, deletions: 0 }], totalAdditions: 1, totalDeletions: 0 }
    })
    assert.equal(traversal.ok, false)
    assert.match(traversal.error || '', /不合法/)
  } finally {
    rmSync(baseRoot3, { recursive: true, force: true })
    rmSync(isolatedRoot3, { recursive: true, force: true })
  }
})

test('子 Agent 工具契约：支持 agent 参数，并行工具标记 parallel 且不传 agent', async () => {
  // 记录调用的 runner
  const calls = []
  const runner = async (input) => {
    calls.push(input)
    return { ok: true, result: 'done' }
  }
  // 单个子 Agent 工具
  const single = createSubagentTool(runner, { timeoutMs: 123 })
  assert.equal(single.timeoutMs, 123)
  // 可写子 Agent 可能产生副作用，不再声明只读
  assert.equal(single.annotations?.readOnlyHint, false)
  // 入参 schema 暴露 agent 字段
  assert.ok(single.inputSchema.properties.agent)
  // 调用时传入自定义子 Agent 名称
  const singleResult = await single.execute({ task: '改文档', context: '背景', agent: '改稿助手' })
  assert.equal(singleResult.ok, true)
  assert.equal(calls[0].agent, '改稿助手')
  // 并行工具：两个任务均标记 parallel: true 且不携带 agent
  const parallel = createSubagentParallelTool(runner)
  const parallelResult = await parallel.execute({ tasks: [{ task: '任务1' }, { task: '任务2' }] })
  assert.equal(parallelResult.ok, true)
  assert.equal(parallelResult.total, 2)
  // 后两次调用来自并行工具
  assert.equal(calls[1].parallel, true)
  assert.equal(calls[2].parallel, true)
  assert.equal('agent' in calls[1], false)
})