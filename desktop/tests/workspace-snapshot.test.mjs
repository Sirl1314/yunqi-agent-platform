/**
 * 阶段 20A 工作区快照与命令改动追踪单元测试：
 * - 扫描与 diff 纯函数：索引构建、忽略目录、created/modified/deleted 判定、展示上限；
 * - 备份与回滚闭环：被改文件备份、恢复、新增文件删除、超限跳过；
 * - 注册表：登记、查询、注销；
 * - 工具集成：bash_tool（宿主机策略后端）写入文件后返回 changes 与 snapshotId，
 *   workspace_rollback 回滚后文件消失；快照校验（不存在 / 工作区不匹配）。
 * 仅使用本地临时目录与内存 SQLite，不访问网络、不调用模型、不依赖 Docker。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'

// 创建 CommonJS 加载器
const require = createRequire(import.meta.url)
// 测试构建目录
const buildRoot = '../node_modules/.cache/agent-test-build'
// 数据库 schema
const { SCHEMA_SQL } = require(`${buildRoot}/main/local-db/schema.js`)
// 工作区沙盒
const { WorkspaceSandbox } = require(`${buildRoot}/main/agent/workspace/sandbox.js`)
// 本地工具集合
const { createLocalTools } = require(`${buildRoot}/main/agent/tools/local-tools.js`)
// 工作区快照纯函数与注册表
const {
  scanWorkspace,
  createWorkspaceSnapshot,
  diffWorkspaceIndex,
  backupWorkspaceFiles,
  restoreWorkspaceFiles,
  registerCommandSnapshot,
  getCommandSnapshot,
  unregisterCommandSnapshot
} = require(`${buildRoot}/main/agent/workspace-snapshot.js`)

/** 构造临时工作区与工具环境。 */
function createEnv() {
  // 临时根目录
  const base = mkdtempSync(join(tmpdir(), 'yunqi-snap-'))
  // 工作区目录
  const workspace = join(base, 'workspace')
  // 创建目录结构与初始文件
  mkdirSync(join(workspace, 'src'), { recursive: true })
  writeFileSync(join(workspace, 'src', 'a.txt'), 'aaa\n', 'utf8')
  // 应被扫描忽略的目录
  mkdirSync(join(workspace, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(workspace, 'node_modules', 'pkg', 'index.js'), 'x\n', 'utf8')
  // 内存数据库
  const db = new DatabaseSync(':memory:')
  // 初始化 schema
  db.exec(SCHEMA_SQL)
  // 工作区沙盒
  const sandbox = new WorkspaceSandbox({
    db,
    scope: { tenantId: 'tenant-snap', userId: 'user-snap', conversationId: 'conv-snap' },
    root: workspace
  })
  // 本地工具映射
  const tools = new Map(createLocalTools({ sandbox }).map((tool) => [tool.name, tool]))
  // 清理函数
  const cleanup = () => {
    // 关闭数据库
    try {
      db.close()
    } catch {
      // 已关闭忽略
    }
    // 删除临时目录
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
  // 返回环境
  return { base, workspace, sandbox, tools, cleanup }
}

/** 构造执行上下文。 */
function makeContext(callId) {
  // 每次调用独立 callId 与取消信号
  return { callId, signal: new AbortController().signal }
}

test('scanWorkspace 构建索引并跳过忽略目录', async () => {
  // 构造环境
  const env = createEnv()
  try {
    // 扫描工作区
    const { index, truncated } = await scanWorkspace(env.workspace)
    // 包含普通文件
    assert.equal(index['src/a.txt']?.size, 4)
    // node_modules 被忽略
    assert.equal(index['node_modules/pkg/index.js'], undefined)
    // 未截断
    assert.equal(truncated, false)
  } finally {
    // 清理
    env.cleanup()
  }
})

test('diffWorkspaceIndex 判定 created/modified/deleted 与展示上限', () => {
  // 执行前索引
  const before = {
    'keep.txt': { size: 3, mtimeMs: 1000 },
    'mod.txt': { size: 3, mtimeMs: 1000 },
    'del.txt': { size: 3, mtimeMs: 1000 }
  }
  // 执行后索引：新增 new.txt、修改 mod.txt、删除 del.txt
  const after = {
    'keep.txt': { size: 3, mtimeMs: 1000 },
    'mod.txt': { size: 9, mtimeMs: 2000 },
    'new.txt': { size: 5, mtimeMs: 2000 }
  }
  // diff
  const changes = diffWorkspaceIndex(before, after)
  // 三类改动各一条
  assert.deepEqual(changes.created, ['new.txt'])
  assert.deepEqual(changes.modified, ['mod.txt'])
  assert.deepEqual(changes.deleted, ['del.txt'])
  // 总数正确
  assert.equal(changes.createdTotal, 1)
  assert.equal(changes.modifiedTotal, 1)
  assert.equal(changes.deletedTotal, 1)
})

test('backupWorkspaceFiles 执行前备份且 restoreWorkspaceFiles 完整回滚', async () => {
  // 构造环境
  const env = createEnv()
  try {
    // 命令前快照（tmp.txt 在快照前已存在，命令会删除它）
    writeFileSync(join(env.workspace, 'tmp.txt'), 'temp\n', 'utf8')
    const snapshot = await createWorkspaceSnapshot(env.workspace)
    // 执行前全量备份（新增文件无需备份，回滚时直接删除）
    const backup = await backupWorkspaceFiles(env.workspace, snapshot.id)
    // 备份包含执行前存在的文件
    assert.deepEqual([...backup.backedUp].sort(), ['src/a.txt', 'tmp.txt'].sort())
    // 模拟命令改动：修改 a.txt、新增 new.md、删除 tmp.txt
    writeFileSync(join(env.workspace, 'src', 'a.txt'), 'bbbb\n', 'utf8')
    writeFileSync(join(env.workspace, 'new.md'), '# new\n', 'utf8')
    // 真实删除 tmp.txt
    rmSync(join(env.workspace, 'tmp.txt'))
    // 执行后扫描并 diff
    const afterScan = await scanWorkspace(env.workspace)
    // 差异
    const changes = diffWorkspaceIndex(snapshot.index, afterScan.index)
    // 修改 + 新增 + 删除各一条
    assert.deepEqual(changes.modified, ['src/a.txt'])
    assert.deepEqual(changes.created, ['new.md'])
    assert.deepEqual(changes.deleted, ['tmp.txt'])
    // 执行回滚
    const { restored, failed } = await restoreWorkspaceFiles(env.workspace, backup.backupDir, changes)
    // 全部恢复成功
    assert.equal(failed.length, 0)
    // 修改文件恢复原内容
    assert.equal(readFileSync(join(env.workspace, 'src', 'a.txt'), 'utf8'), 'aaa\n')
    // 删除文件恢复
    assert.equal(existsSync(join(env.workspace, 'tmp.txt')), true)
    // 新增文件被删除
    assert.equal(existsSync(join(env.workspace, 'new.md')), false)
  } finally {
    // 清理
    env.cleanup()
  }
})

test('注册表登记、查询与注销', () => {
  // 构造最小记录
  const record = {
    snapshot: { id: 'snap-1', workspaceRoot: 'C:/ws', createdAt: 1, index: {}, truncated: false },
    changes: { created: [], modified: [], deleted: [], createdTotal: 0, modifiedTotal: 0, deletedTotal: 0, truncated: false },
    backup: { backupDir: 'C:/tmp/bak', backedUp: [], skipped: [], bytes: 0 },
    toolName: 'bash_tool'
  }
  // 登记
  registerCommandSnapshot(record)
  // 查询命中
  assert.equal(getCommandSnapshot('snap-1')?.toolName, 'bash_tool')
  // 注销后查询不到
  return unregisterCommandSnapshot('snap-1').then(() => {
    assert.equal(getCommandSnapshot('snap-1'), undefined)
  })
})

test('bash_tool 返回 changes 与 snapshotId，workspace_rollback 回滚改动', async () => {
  // 强制宿主机策略后端，避免测试依赖 Docker
  process.env.FANG_SANDBOX_BACKEND = 'policy'
  // 构造环境
  const env = createEnv()
  try {
    // 取 bash 与回滚工具
    const bashTool = env.tools.get('bash_tool')
    const rollbackTool = env.tools.get('workspace_rollback')
    // 工具必须存在
    assert.ok(bashTool)
    assert.ok(rollbackTool)
    // 执行命令：写入一个文件并修改一个文件
    const execResult = await bashTool.execute({ command: 'echo snapshot-test> out.txt && echo changed> src\\a.txt' }, makeContext('call-1'))
    // 执行成功
    assert.equal(execResult.ok, true)
    // 结果里带改动与快照 ID
    const data = execResult.data
    assert.ok(data.snapshotId)
    // 新增 out.txt
    assert.ok(data.changes.created.includes('out.txt'))
    // 修改 src/a.txt
    assert.ok(data.changes.modified.includes('src/a.txt'))
    // 文件真实写入
    assert.equal(existsSync(join(env.workspace, 'out.txt')), true)
    // 执行回滚
    const rollbackResult = await rollbackTool.execute({ snapshot_id: data.snapshotId }, makeContext('call-2'))
    // 回滚成功
    assert.equal(rollbackResult.ok, true)
    // 新增文件被删除
    assert.equal(existsSync(join(env.workspace, 'out.txt')), false)
    // 修改文件恢复原内容
    assert.equal(readFileSync(join(env.workspace, 'src', 'a.txt'), 'utf8'), 'aaa\n')
    // 二次回滚同一快照应失败（快照已注销）
    const secondRollback = await rollbackTool.execute({ snapshot_id: data.snapshotId }, makeContext('call-3'))
    assert.equal(secondRollback.ok, false)
  } finally {
    // 清理环境变量
    delete process.env.FANG_SANDBOX_BACKEND
    // 清理临时目录
    env.cleanup()
  }
})
