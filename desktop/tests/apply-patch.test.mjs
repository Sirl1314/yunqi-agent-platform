/**
 * 阶段 19B 批量结构化补丁（apply_patch）单元测试：
 * - 补丁解析与应用纯函数：多文件新增/更新/删除、上下文唯一匹配、错误提示、CRLF 保留；
 * - apply_patch 工具：一次补丁多文件写盘、文件历史记录与删除回滚、失败回滚；
 * - 权限门控与模式：按需确认、越界工作区授权、受保护路径拒绝、规划/问答模式禁用。
 * 仅使用本地临时目录、内存 SQLite 与真实文件历史存储，不访问网络、不调用模型。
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
// 文件修改历史
const { FileHistoryStore } = require(`${buildRoot}/main/agent/file-history.js`)
// 本地工具集合
const { createLocalTools } = require(`${buildRoot}/main/agent/tools/local-tools.js`)
// 权限门控
const { DefaultPermissionGate } = require(`${buildRoot}/main/agent/permission-gate.js`)
// 模式过滤
const { isToolAllowedInMode } = require(`${buildRoot}/main/agent/agent-mode.js`)
// 补丁纯函数
const { extractPatchPaths, parseApplyPatch, applyPatchToContent } = require(`${buildRoot}/shared/apply-patch.js`)

/** 创建临时工作区、内存数据库与本地工具环境。 */
function createEnv() {
  // 临时根目录
  const base = mkdtempSync(join(tmpdir(), 'yunqi-patch-'))
  // 工作区目录
  const workspace = join(base, 'workspace')
  // 工作区外目录
  const outside = join(base, 'outside')
  // 创建目录
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  // 被更新文件
  writeFileSync(join(workspace, 'src', 'a.ts'), ['line1', 'line2', 'line3', ''].join('\n'), 'utf8')
  // 被删除文件
  writeFileSync(join(workspace, 'src', 'old.txt'), 'delete me\n', 'utf8')
  // 受保护环境文件
  writeFileSync(join(workspace, '.env'), 'SECRET_TOKEN=hidden\n', 'utf8')
  // 用作父路径冲突的普通文件，验证写盘失败回滚
  writeFileSync(join(workspace, 'blocker'), 'not a directory\n', 'utf8')
  // 工作区外文件
  writeFileSync(join(outside, 'target.txt'), 'outside\n', 'utf8')
  // 内存数据库
  const db = new DatabaseSync(':memory:')
  // 初始化 schema
  db.exec(SCHEMA_SQL)
  // 工作区沙盒
  const sandbox = new WorkspaceSandbox({
    db,
    scope: { tenantId: 'tenant-patch', userId: 'user-patch', conversationId: 'conv-patch' },
    root: workspace
  })
  // 文件修改历史
  const fileHistory = new FileHistoryStore(join(base, 'history'), 'conv-patch')
  // 本地工具映射
  const tools = new Map(createLocalTools({ sandbox, fileHistory }).map((tool) => [tool.name, tool]))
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
  return { base, workspace, outside, sandbox, fileHistory, tools, cleanup }
}

/** 构造执行上下文。 */
function makeContext(callId) {
  // 每次调用独立 callId 与取消信号
  return { callId, signal: new AbortController().signal }
}

test('阶段19B 纯函数：补丁解析、路径提取、上下文唯一匹配与 CRLF 保留', () => {
  // 提取多文件路径
  assert.deepEqual(
    extractPatchPaths(
      '*** Begin Patch\n*** Add File: src/new.ts\n+x\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Delete File: old.txt\n*** End Patch'
    ),
    ['src/new.ts', 'src/a.ts', 'old.txt']
  )
  // 解析多文件补丁
  const parsed = parseApplyPatch(
    '*** Begin Patch\n*** Add File: src/new.ts\n+export const a = 1\n+export const b = 2\n*** Update File: src/a.ts\n@@\n line1\n-line2\n+line2-next\n line3\n*** Delete File: old.txt\n*** End Patch'
  )
  // 必须解析成功
  assert.equal(parsed.ok, true)
  // 三个文件操作
  assert.equal(parsed.operations.length, 3)
  // 新增文件带结尾换行
  assert.equal(parsed.operations[0].content, 'export const a = 1\nexport const b = 2\n')
  // 计划模式中新增行数
  assert.equal(parsed.operations[0].lineCount, 2)
  // 更新块上下文匹配成功
  const applied = applyPatchToContent('line1\nline2\nline3\n', parsed.operations[1].hunks, 'src/a.ts')
  // 应用成功
  assert.equal(applied.ok, true)
  // 替换一行
  assert.equal(applied.replacements, 1)
  // 内容正确更新
  assert.equal(applied.content, 'line1\nline2-next\nline3\n')
  // 上下文命中多处时报错
  const duplicate = applyPatchToContent('a\nb\na\nb\n', [{ oldLines: ['a', 'b'], newLines: ['c'] }], 'dup.txt')
  // 必须失败
  assert.equal(duplicate.ok, false)
  // 错误包含不唯一提示
  assert.equal(duplicate.error.includes('上下文不唯一'), true)
  // 上下文未命中时报错
  const missing = applyPatchToContent('a\nb\n', [{ oldLines: ['x'], newLines: ['y'] }], 'miss.txt')
  // 必须失败
  assert.equal(missing.ok, false)
  // 错误包含未命中提示
  assert.equal(missing.error.includes('未找到匹配上下文'), true)
  // CRLF 文件应用后保持 CRLF 与末尾换行
  const crlf = applyPatchToContent('a\r\nb\r\n', [{ oldLines: ['b'], newLines: ['B'] }], 'crlf.txt')
  // 必须成功
  assert.equal(crlf.ok, true)
  // 换行风格保持
  assert.equal(crlf.content, 'a\r\nB\r\n')
  // 重复路径拒绝
  const duplicatePath = parseApplyPatch('*** Begin Patch\n*** Delete File: a.txt\n*** Add File: a.txt\n+x\n*** End Patch')
  // 必须失败
  assert.equal(duplicatePath.ok, false)
  // 错误包含重复路径提示
  assert.equal(duplicatePath.error.includes('重复操作路径'), true)
  // 缺少开始标记拒绝
  const missingBegin = parseApplyPatch('*** Add File: a.txt\n+x\n*** End Patch')
  // 必须失败
  assert.equal(missingBegin.ok, false)
  // 错误包含开始标记提示
  assert.equal(missingBegin.error.includes('*** Begin Patch'), true)
  // 只有上下文没有增删的更新块拒绝
  const noChange = parseApplyPatch('*** Begin Patch\n*** Update File: a.txt\n@@\n same\n*** End Patch')
  // 必须失败
  assert.equal(noChange.ok, false)
  // 错误包含缺少增删提示
  assert.equal(noChange.error.includes('缺少 + 或 - 行'), true)
})

test('阶段19B apply_patch 工具：一次补丁多文件写盘并记录历史，删除记录可回滚', async () => {
  // 准备环境
  const env = createEnv()
  try {
    // 取工具
    const applyTool = env.tools.get('apply_patch')
    // 工具应已注册
    assert.ok(applyTool)
    // 批量补丁：新增、更新、删除一次完成
    const patch = [
      '*** Begin Patch',
      '*** Add File: src/new.ts',
      '+export const n = 1',
      '+export const m = n + 1',
      '*** Update File: src/a.ts',
      '@@',
      ' line1',
      '-line2',
      '+line2-updated',
      ' line3',
      '*** Delete File: src/old.txt',
      '*** End Patch'
    ].join('\n')
    // 执行补丁
    const result = await applyTool.execute({ patch }, makeContext('patch-1'))
    // 必须成功
    assert.equal(result.ok, true)
    // 涉及 3 个文件
    assert.equal(result.data.fileCount, 3)
    // 三条修改历史 ID
    assert.equal(result.data.changeIds.length, 3)
    // 新增文件内容正确
    assert.equal(readFileSync(join(env.workspace, 'src', 'new.ts'), 'utf8'), 'export const n = 1\nexport const m = n + 1\n')
    // 更新文件内容正确
    assert.equal(readFileSync(join(env.workspace, 'src', 'a.ts'), 'utf8'), 'line1\nline2-updated\nline3\n')
    // 删除文件已移除
    assert.equal(existsSync(join(env.workspace, 'src', 'old.txt')), false)
    // 历史记录包含新增、编辑、删除三种操作
    const history = env.fileHistory.list()
    // 三条记录
    assert.equal(history.length, 3)
    // 操作类型集合
    const operations = new Set(history.map((item) => item.operation))
    // 包含删除
    assert.equal(operations.has('delete'), true)
    // 包含新增
    assert.equal(operations.has('create'), true)
    // 包含编辑
    assert.equal(operations.has('edit'), true)
    // 按文件路径找到删除记录
    const deleteRecord = history.find((item) => item.operation === 'delete')
    // 删除记录必须存在
    assert.ok(deleteRecord)
    // 回滚删除应恢复原文件
    const revertDelete = env.fileHistory.revert(deleteRecord.id, env.workspace)
    // 回滚成功
    assert.equal(revertDelete.ok, true)
    // 原内容恢复
    assert.equal(readFileSync(join(env.workspace, 'src', 'old.txt'), 'utf8'), 'delete me\n')
    // 找到新增记录
    const createRecord = history.find((item) => item.operation === 'create')
    // 新增记录必须存在
    assert.ok(createRecord)
    // 回滚新增应删除文件
    const revertCreate = env.fileHistory.revert(createRecord.id, env.workspace)
    // 回滚成功
    assert.equal(revertCreate.ok, true)
    // 新增文件已移除
    assert.equal(existsSync(join(env.workspace, 'src', 'new.ts')), false)
    // 找到编辑记录
    const editRecord = history.find((item) => item.operation === 'edit')
    // 编辑记录必须存在
    assert.ok(editRecord)
    // 回滚编辑应恢复原内容
    const revertEdit = env.fileHistory.revert(editRecord.id, env.workspace)
    // 回滚成功
    assert.equal(revertEdit.ok, true)
    // 原内容恢复
    assert.equal(readFileSync(join(env.workspace, 'src', 'a.ts'), 'utf8'), 'line1\nline2\nline3\n')
  } finally {
    // 清理环境
    env.cleanup()
  }
})

test('阶段19B apply_patch 工具：预校验失败不写入，写盘中途失败逆序回滚', async () => {
  // 准备环境
  const env = createEnv()
  try {
    // 取工具
    const applyTool = env.tools.get('apply_patch')
    // 上下文不匹配的补丁：即使前面有新增文件也不应写入任何文件
    const precheckPatch = [
      '*** Begin Patch',
      '*** Add File: src/should-not-exist.ts',
      '+export const x = 1',
      '*** Update File: src/a.ts',
      '@@',
      '-missing line',
      '+replacement',
      '*** End Patch'
    ].join('\n')
    // 执行补丁
    const precheck = await applyTool.execute({ patch: precheckPatch }, makeContext('patch-2'))
    // 必须失败
    assert.equal(precheck.ok, false)
    // 错误包含未命中提示
    assert.equal(String(precheck.error).includes('未找到匹配上下文'), true)
    // 新增文件不应写入
    assert.equal(existsSync(join(env.workspace, 'src', 'should-not-exist.ts')), false)
    // 原文件未变化
    assert.equal(readFileSync(join(env.workspace, 'src', 'a.ts'), 'utf8'), 'line1\nline2\nline3\n')
    // 写盘中途失败的补丁：先更新成功，再新增子路径因父路径是文件失败，应回滚更新
    const rollbackPatch = [
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '@@',
      '-line2',
      '+line2-changed',
      '*** Add File: blocker/child.txt',
      '+cannot write',
      '*** End Patch'
    ].join('\n')
    // 执行补丁
    const rollback = await applyTool.execute({ patch: rollbackPatch }, makeContext('patch-3'))
    // 必须失败
    assert.equal(rollback.ok, false)
    // 错误包含回滚提示
    assert.equal(String(rollback.error).includes('回滚'), true)
    // 原文件内容已回滚
    assert.equal(readFileSync(join(env.workspace, 'src', 'a.ts'), 'utf8'), 'line1\nline2\nline3\n')
    // 子路径未写入
    assert.equal(existsSync(join(env.workspace, 'blocker', 'child.txt')), false)
    // 失败补丁不应产生部分文件历史
    assert.equal(env.fileHistory.list().length, 0)
  } finally {
    // 清理环境
    env.cleanup()
  }
})

test('阶段19B 权限门控与模式：apply_patch 按需确认、越界走工作区授权、受保护路径拒绝、规划模式禁用', async () => {
  // 准备环境
  const env = createEnv()
  try {
    // 取工具
    const applyTool = env.tools.get('apply_patch')
    // 按需确认权限门控
    const gate = new DefaultPermissionGate({ sandbox: env.sandbox, mode: 'on_demand', rules: [] })
    // 工作区内补丁需要普通工具确认
    const insidePatch = '*** Begin Patch\n*** Add File: src/inside.ts\n+x\n*** End Patch'
    // 门控检查
    const insideDecision = await gate.check(applyTool, { patch: insidePatch }, 'gate-patch-1')
    // 允许进入确认流程
    assert.equal(insideDecision.allowed, true)
    // 需要确认
    assert.equal(insideDecision.requiresConfirmation, true)
    // 普通工具确认类型
    assert.equal(insideDecision.kind, 'tool')
    // 原因包含批量补丁说明
    assert.equal(String(insideDecision.reason).includes('批量补丁'), true)
    // 越界路径触发工作区授权
    const outsidePatch = `*** Begin Patch\n*** Add File: ${join(env.outside, 'escape.txt')}\n+x\n*** End Patch`
    // 门控检查
    const outsideDecision = await gate.check(applyTool, { patch: outsidePatch }, 'gate-patch-2')
    // 允许进入工作区授权
    assert.equal(outsideDecision.allowed, true)
    // 需要确认
    assert.equal(outsideDecision.requiresConfirmation, true)
    // 工作区授权类型
    assert.equal(outsideDecision.kind, 'workspace')
    // 受保护路径直接拒绝
    const protectedPatch = '*** Begin Patch\n*** Update File: .env\n@@\n-SECRET_TOKEN=hidden\n+LEAK=1\n*** End Patch'
    // 门控检查
    const protectedDecision = await gate.check(applyTool, { patch: protectedPatch }, 'gate-patch-3')
    // 不允许执行
    assert.equal(protectedDecision.allowed, false)
    // 规划模式禁止批量补丁
    assert.equal(isToolAllowedInMode(applyTool, 'plan'), false)
    // 问答模式禁止全部工具
    assert.equal(isToolAllowedInMode(applyTool, 'ask'), false)
    // 执行模式允许
    assert.equal(isToolAllowedInMode(applyTool, 'craft'), true)
    // 越界补丁直接执行也必须被工具拒绝（未授权）
    const directOutside = await applyTool.execute(
      { patch: `*** Begin Patch\n*** Update File: ${join(env.outside, 'target.txt')}\n@@\n-outside\n+changed\n*** End Patch` },
      makeContext('patch-outside')
    )
    // 必须失败
    assert.equal(directOutside.ok, false)
    // 外部文件保持原样
    assert.equal(readFileSync(join(env.outside, 'target.txt'), 'utf8'), 'outside\n')
    // 受保护路径直接执行也必须被工具拒绝
    const directProtected = await applyTool.execute({ patch: protectedPatch }, makeContext('patch-env'))
    // 必须失败
    assert.equal(directProtected.ok, false)
    // 受保护文件保持原样
    assert.equal(readFileSync(join(env.workspace, '.env'), 'utf8'), 'SECRET_TOKEN=hidden\n')
  } finally {
    // 清理环境
    env.cleanup()
  }
})