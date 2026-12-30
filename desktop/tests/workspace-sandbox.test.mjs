/**
 * 阶段 5F 工作区沙盒与本地工具测试（Node 内置 node:test + node:sqlite，不引入新测试框架）。
 * 先由 tests/tsconfig.workspace-test.json 把相关主进程源码编译成 CommonJS 到 node_modules/.cache，
 * 再通过 createRequire 加载被测模块。
 * 覆盖：会话工作区绑定与跨账号隔离、路径归一化与 .. 越界、符号链接逃逸、
 * 允许一次/始终允许授权与审计、权限门控结论、本地文件读写编辑工具、命令与 Python 执行、目录浏览校验。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// 本文件测试宿主机 Windows/cmd 语义，强制使用应用层策略后端，不依赖 Docker
process.env.FANG_SANDBOX_BACKEND = 'policy'
// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/workspace-test-build'
const { SCHEMA_SQL } = require(`${buildRoot}/main/local-db/schema.js`)
const { openDatabase, closeDatabase } = require(`${buildRoot}/main/local-db/client.js`)
const {
  deleteConversation,
  createConversation,
  getConversation,
  addMessage,
  listMessages
} = require(`${buildRoot}/main/local-db/repositories/conversations.js`)
const {
  listProjects,
  createProject,
  updateProject,
  deleteProject
} = require(`${buildRoot}/main/local-db/repositories/projects.js`)
const {
  listWorkspaceGrants,
  findWorkspaceGrant,
  addWorkspaceGrant,
  listWorkspaceAudits
} = require(`${buildRoot}/main/local-db/repositories/workspace.js`)
const { WorkspaceSandbox } = require(`${buildRoot}/main/agent/workspace/sandbox.js`)
const {
  ensureConversationWorkspace,
  defaultWorkspaceRoot,
  isDefaultWorkspace,
  setConversationWorkspace,
  resetConversationWorkspace,
  listWorkspaceDirectory
} = require(`${buildRoot}/main/agent/workspace/service.js`)
const { createLocalTools } = require(`${buildRoot}/main/agent/tools/local-tools.js`)
const { DefaultPermissionGate } = require(`${buildRoot}/main/agent/permission-gate.js`)
// 附件落盘、模型上下文说明与视觉图片加载（阶段 5F 修订）
const {
  materializeAttachments,
  buildAttachmentContext,
  loadImageAttachments
} = require(`${buildRoot}/main/agent/attachments.js`)

// 测试作用域 A（租户 a + 用户 a + 会话 conv-a）
const scopeA = { tenantId: 'tenant-a', userId: 'user-a', conversationId: 'conv-a' }
// 测试作用域 B（同租户不同用户 + 会话 conv-b，用于验证跨账号隔离）
const scopeB = { tenantId: 'tenant-a', userId: 'user-b', conversationId: 'conv-b' }

/** 创建临时目录 + 内存数据库 + 两个相互隔离的会话，并返回清理函数。 */
function createEnv() {
  // 临时根目录，所有测试文件都放在其中，结束后整体删除
  const base = mkdtempSync(join(tmpdir(), 'fang-ws-'))
  // Electron userData 模拟目录
  const userData = join(base, 'userData')
  // 默认工作区模拟目录
  const workspace = join(base, 'workspace')
  // 工作区外的目录
  const outside = join(base, 'outside')
  // 创建三类目录
  mkdirSync(userData, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(outside, { recursive: true })
  // 内存 SQLite 并执行完整 schema（含 v7 工作区列与授权/审计表）
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA_SQL)
  // 插入两个会话，分别归属 user-a / user-b
  const insert = db.prepare(
    'INSERT INTO conversations (id, tenant_id, user_id, title, workspace_path) VALUES (?, ?, ?, ?, ?)'
  )
  insert.run('conv-a', 'tenant-a', 'user-a', '会话 A', '')
  insert.run('conv-b', 'tenant-a', 'user-b', '会话 B', '')
  // 清理函数：关闭数据库并删除临时目录
  const cleanup = () => {
    try {
      db.close()
    } catch {
      // 已关闭忽略
    }
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
  // 返回测试环境
  return { base, userData, workspace, outside, db, cleanup }
}

/** 把本地工具列表转成按名称索引的 Map。 */
function toolsByName(sandbox) {
  // 逐个按 name 建索引
  return new Map(createLocalTools({ sandbox }).map((tool) => [tool.name, tool]))
}

test('会话工作区绑定：默认目录自动创建并写回，自定义目录校验存在且跨账号隔离', () => {
  // 准备测试环境
  const env = createEnv()
  try {
    // 首次 ensure：自动创建默认会话工作区并写回 workspace_path
    const rootA = ensureConversationWorkspace(env.db, env.userData, scopeA)
    // 默认目录应等于约定路径
    assert.equal(rootA, defaultWorkspaceRoot(env.userData, scopeA))
    // 目录必须已真实创建
    assert.equal(existsSync(rootA), true)
    // 标记为默认工作区
    assert.equal(isDefaultWorkspace(env.userData, scopeA, rootA), true)
    // 再次 ensure 幂等返回同一路径
    assert.equal(ensureConversationWorkspace(env.db, env.userData, scopeA), rootA)

    // 切换到工作区外的自定义目录
    const custom = setConversationWorkspace(env.db, scopeA, env.outside)
    assert.equal(custom.ok, true)
    assert.equal(custom.rootPath, resolve(env.outside))
    // 自定义后 ensure 返回自定义目录
    assert.equal(ensureConversationWorkspace(env.db, env.userData, scopeA), resolve(env.outside))
    // 不再是默认工作区
    assert.equal(isDefaultWorkspace(env.userData, scopeA, custom.rootPath), false)

    // 另一个账号的会话仍使用自己的默认目录，互不影响
    const rootB = ensureConversationWorkspace(env.db, env.userData, scopeB)
    assert.notEqual(rootB, custom.rootPath)
    assert.equal(rootB, defaultWorkspaceRoot(env.userData, scopeB))

    // 跨账号拿别人的会话作用域操作：必须抛错拒绝
    assert.throws(
      () => ensureConversationWorkspace(env.db, env.userData, { ...scopeA, userId: 'user-b' }),
      /会话不存在或无权访问/
    )
    // 跨账号改工作区：返回失败而不是静默成功
    const cross = setConversationWorkspace(env.db, { ...scopeA, userId: 'user-b' }, env.workspace)
    assert.equal(cross.ok, false)

    // 选择文件而不是文件夹：拒绝
    const filePath = join(env.base, 'not-a-dir.txt')
    writeFileSync(filePath, 'x')
    const notDir = setConversationWorkspace(env.db, scopeA, filePath)
    assert.equal(notDir.ok, false)
    assert.match(notDir.message, /不是文件夹/)

    // 相对路径拒绝
    const relative = setConversationWorkspace(env.db, scopeA, 'relative/dir')
    assert.equal(relative.ok, false)
    assert.match(relative.message, /绝对路径/)

    // 恢复默认工作区
    const reset = resetConversationWorkspace(env.db, env.userData, scopeA)
    assert.equal(reset.ok, true)
    assert.equal(reset.rootPath, defaultWorkspaceRoot(env.userData, scopeA))
    assert.equal(isDefaultWorkspace(env.userData, scopeA, reset.rootPath), true)
  } finally {
    // 清理临时目录与数据库
    env.cleanup()
  }
})

test('路径解析与越界判断：相对/绝对路径在工作区内，.. 穿越与工作区外路径判为越界', () => {
  // 准备测试环境
  const env = createEnv()
  try {
    // 创建绑定工作区的沙盒
    const root = ensureConversationWorkspace(env.db, env.userData, scopeA)
    const sandbox = new WorkspaceSandbox({ db: env.db, scope: scopeA, root })

    // 相对路径基于工作区根目录解析
    const rel = sandbox.resolve('notes/a.txt')
    assert.equal(rel.outside, false)
    assert.equal(rel.absPath, resolve(join(root, 'notes', 'a.txt')))
    assert.equal(rel.relativePath, join('notes', 'a.txt'))

    // 工作区内的绝对路径直接放行
    const absInside = sandbox.resolve(join(root, 'b.txt'))
    assert.equal(absInside.outside, false)

    // ../ 穿越逃逸必须判为越界（解析到工作区根目录的上级目录）
    const traversal = sandbox.resolve('../outside/x.txt')
    assert.equal(traversal.outside, true)
    assert.equal(traversal.absPath, resolve(root, '../outside/x.txt'))

    // 直接给工作区外绝对路径也必须判为越界
    const absOutside = sandbox.resolve(join(env.outside, 'secret.txt'))
    assert.equal(absOutside.outside, true)

    // 未授权时工作区外路径不允许访问
    assert.equal(sandbox.isAllowed('call-1', absOutside.absPath), false)
    // 工作区内始终允许
    assert.equal(sandbox.isAllowed('call-1', absInside.absPath), true)

    // 空路径由 resolve 抛错，交由上层转可读提示
    assert.throws(() => sandbox.resolve('   '), /路径不能为空/)

    // 批量评估：只把越界路径放进 outside 列表
    const evaluation = sandbox.evaluate(['a.txt', '../outside/x.txt', join(env.outside, 'y.txt')])
    assert.equal(evaluation.outside.length, 2)
  } finally {
    // 清理环境
    env.cleanup()
  }
})

test('符号链接逃逸：工作区内的软链接指向外部目录时仍判为越界', (t) => {
  // 准备测试环境
  const env = createEnv()
  try {
    // 创建沙盒
    const root = ensureConversationWorkspace(env.db, env.userData, scopeA)
    const sandbox = new WorkspaceSandbox({ db: env.db, scope: scopeA, root })
    // 在工作区内创建指向外部目录的符号链接（Windows 用 junction，无需管理员权限）
    const linkPath = join(root, 'escape-link')
    try {
      symlinkSync(env.outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      // 当前系统不支持创建链接则跳过
      t.skip(`当前系统无法创建符号链接：${error.message}`)
      return
    }
    // 通过链接访问外部文件，字面路径在工作区内但真实路径越界
    const info = sandbox.resolve('escape-link/data.txt')
    assert.equal(info.outside, true)
    // 未授权不得访问
    assert.equal(sandbox.isAllowed('call-link', info.absPath), false)
  } finally {
    // 清理环境
    env.cleanup()
  }
})

test('越界授权：允许一次只对本次调用生效，始终允许落库并覆盖子目录，跨会话隔离且写审计', () => {
  // 准备测试环境
  const env = createEnv()
  try {
    // 沙盒 A
    const root = ensureConversationWorkspace(env.db, env.userData, scopeA)
    const sandbox = new WorkspaceSandbox({ db: env.db, scope: scopeA, root })
    // 外部目标文件
    const outsideFile = join(env.outside, 'data.txt')
    // 允许一次：只对 call-1 有效
    sandbox.approveOnce('call-1', [outsideFile])
    assert.equal(sandbox.isAllowed('call-1', outsideFile), true)
    // 换一个调用 ID 就不再生效
    assert.equal(sandbox.isAllowed('call-2', outsideFile), false)

    // 始终允许：授权整个外部目录
    sandbox.grantAlways([env.outside])
    // 目录本身与子目录文件都应命中授权
    assert.equal(sandbox.isAlwaysGranted(outsideFile), true)
    assert.equal(sandbox.isAlwaysGranted(join(env.outside, 'nested', 'a.txt')), true)
    // 新建沙盒实例（模拟下一轮对话）仍能读到落库的授权
    const sandboxNext = new WorkspaceSandbox({ db: env.db, scope: scopeA, root })
    assert.equal(sandboxNext.isAllowed('call-x', join(env.outside, 'nested', 'a.txt')), true)

    // 授权记录可直接查询
    assert.equal(listWorkspaceGrants(env.db, scopeA).length, 1)
    assert.ok(findWorkspaceGrant(env.db, scopeA, outsideFile))

    // 另一个用户/会话读不到这条授权（跨会话隔离）
    const rootB = ensureConversationWorkspace(env.db, env.userData, scopeB)
    const sandboxB = new WorkspaceSandbox({ db: env.db, scope: scopeB, root: rootB })
    assert.equal(sandboxB.isAlwaysGranted(outsideFile), false)
    assert.equal(listWorkspaceGrants(env.db, scopeB).length, 0)

    // 写审计记录
    sandbox.recordAudit({
      callId: 'call-audit',
      toolName: 'file_read',
      targetPath: outsideFile,
      decision: 'allow_once',
      detail: '测试审计'
    })
    // 审计按会话作用域可查
    const audits = listWorkspaceAudits(env.db, scopeA)
    assert.equal(audits.length, 1)
    assert.equal(audits[0].decision, 'allow_once')
    assert.equal(audits[0].targetPath, resolve(outsideFile))
    assert.equal(listWorkspaceAudits(env.db, scopeB).length, 0)

    // 删除会话时级联清理该会话的授权与审计，但不动其他会话
    addWorkspaceGrant(env.db, scopeB, env.outside)
    // 写入一条工具调用审计，验证删除会话后不残留工具入参与结果
    env.db
      .prepare(
        `INSERT INTO tool_calls (id, tenant_id, user_id, conversation_id, message_id, call_id, tool_name, args_json, result_json, ok, duration_ms)
         VALUES ('tc-delete-test', 'tenant-a', 'user-a', 'conv-a', 'msg-a', 'call-delete', 'file_read', '{}', '{}', 1, 1)`
      )
      .run()
    // 删除会话
    deleteConversation(env.db, 'tenant-a', 'user-a', 'conv-a')
    // 授权、审计与工具调用审计都应被清理
    assert.equal(listWorkspaceGrants(env.db, scopeA).length, 0)
    assert.equal(listWorkspaceAudits(env.db, scopeA).length, 0)
    assert.equal(env.db.prepare("SELECT COUNT(*) AS c FROM tool_calls WHERE conversation_id = 'conv-a'").get().c, 0)
    assert.equal(listWorkspaceGrants(env.db, scopeB).length, 1)
  } finally {
    // 清理环境
    env.cleanup()
  }
})

test('权限门控：工作区内只读放行、写操作普通确认、越界走工作区授权并记录三态审计', async () => {
  // 准备测试环境
  const env = createEnv()
  try {
    // 创建沙盒、工具集与门控
    const root = ensureConversationWorkspace(env.db, env.userData, scopeA)
    const sandbox = new WorkspaceSandbox({ db: env.db, scope: scopeA, root })
    const tools = toolsByName(sandbox)
    const gate = new DefaultPermissionGate({ sandbox })

    // 工作区内读取：自动放行
    const readInside = await gate.check(tools.get('file_read'), { path: 'notes.txt' })
    assert.equal(readInside.allowed, true)
    assert.equal(readInside.requiresConfirmation, false)

    // 工作区内写入：普通工具确认（阶段 7 起提供「始终允许此工具」，选择后写入细粒度规则）
    const writeInside = await gate.check(tools.get('file_write'), { path: 'notes.txt', content: 'x' })
    assert.equal(writeInside.requiresConfirmation, true)
    assert.equal(writeInside.kind, 'tool')
    assert.equal(writeInside.allowAlways, true)

    // 工作区外读取：工作区越界授权，提供始终允许
    const outsideFile = join(env.outside, 'secret.txt')
    const readOutside = await gate.check(tools.get('file_read'), { path: outsideFile })
    assert.equal(readOutside.requiresConfirmation, true)
    assert.equal(readOutside.kind, 'workspace')
    assert.equal(readOutside.allowAlways, true)
    assert.deepEqual(readOutside.targetPaths, [resolve(outsideFile)])
    assert.match(readOutside.reason, /超出当前工作区/)

    // 允许一次：记录一次性授权与审计
    gate.applyDecision(tools.get('file_read'), { path: outsideFile }, 'call-once', readOutside, 'allow_once')
    assert.equal(sandbox.isAllowed('call-once', resolve(outsideFile)), true)
    assert.equal(sandbox.isAllowed('call-other', resolve(outsideFile)), false)

    // 始终允许：写入授权表，后续同路径不再需要确认
    gate.applyDecision(tools.get('file_read'), { path: outsideFile }, 'call-always', readOutside, 'always')
    const afterGrant = await gate.check(tools.get('file_read'), { path: outsideFile })
    assert.equal(afterGrant.requiresConfirmation, false)
    // 但工作区外写入（已始终允许路径）仍需要普通写操作确认
    const writeGranted = await gate.check(tools.get('file_write'), { path: outsideFile, content: 'x' })
    assert.equal(writeGranted.requiresConfirmation, true)
    assert.equal(writeGranted.kind, 'tool')

    // 拒绝：不产生授权但必须写审计
    const rejectFile = join(env.outside, 'reject.txt')
    const decisionReject = await gate.check(tools.get('file_read'), { path: rejectFile })
    gate.applyDecision(tools.get('file_read'), { path: rejectFile }, 'call-deny', decisionReject, 'deny')
    assert.equal(sandbox.isAllowed('call-deny', resolve(rejectFile)), false)

    // 审计覆盖 allow_once / always / deny 三种结论
    const decisions = listWorkspaceAudits(env.db, scopeA).map((item) => item.decision).sort()
    assert.deepEqual(decisions, ['allow_once', 'always', 'deny'])

    // bash_tool 未传 cwd：工作区内但属于命令执行，必须普通确认
    const bashDecision = await gate.check(tools.get('bash_tool'), { command: 'echo hi' })
    assert.equal(bashDecision.requiresConfirmation, true)
    assert.equal(bashDecision.kind, 'tool')

    // bash_tool 传工作区外 cwd：走工作区越界授权
    const bashOutside = await gate.check(tools.get('bash_tool'), { command: 'echo hi', cwd: env.outside })
    assert.equal(bashOutside.kind, 'workspace')
    assert.equal(bashOutside.allowAlways, true)
  } finally {
    // 清理环境
    env.cleanup()
  }
})

test('本地文件工具：工作区内写入/读取/编辑正常，越界未授权被拒绝，授权后放行', async () => {
  // 准备测试环境
  const env = createEnv()
  try {
    // 创建沙盒与工具索引
    const root = ensureConversationWorkspace(env.db, env.userData, scopeA)
    const sandbox = new WorkspaceSandbox({ db: env.db, scope: scopeA, root })
    const tools = toolsByName(sandbox)
    // 取出文件工具
    const fileWrite = tools.get('file_write')
    const fileRead = tools.get('file_read')
    const fileEdit = tools.get('file_edit')

    // 工作区内写入（自动创建父目录）
    const written = await fileWrite.execute(
      { path: 'docs/report.md', content: '第一行\n第二行\n第二行' },
      { callId: 'w1' }
    )
    assert.equal(written.ok, true)
    assert.equal(existsSync(join(root, 'docs', 'report.md')), true)
    assert.equal(written.data.created, true)

    // 读取全文
    const readAll = await fileRead.execute({ path: 'docs/report.md' }, { callId: 'r1' })
    assert.equal(readAll.ok, true)
    assert.equal(readAll.data.totalLines, 3)
    assert.match(readAll.data.content, /第一行/)

    // 按行分段读取
    const readPart = await fileRead.execute({ path: 'docs/report.md', offset: 2, limit: 1 }, { callId: 'r2' })
    assert.equal(readPart.ok, true)
    assert.equal(readPart.data.content, '第二行')
    assert.equal(readPart.data.truncated, true)

    // 编辑：找不到原文
    const notFound = await fileEdit.execute(
      { path: 'docs/report.md', old_string: '不存在', new_string: 'x' },
      { callId: 'e1' }
    )
    assert.equal(notFound.ok, false)
    assert.match(notFound.error, /未在文件中找到/)

    // 编辑：多处匹配未允许全部替换
    const ambiguous = await fileEdit.execute(
      { path: 'docs/report.md', old_string: '第二行', new_string: '新行' },
      { callId: 'e2' }
    )
    assert.equal(ambiguous.ok, false)
    assert.match(ambiguous.error, /出现 2 次/)

    // 编辑：replace_all 全部替换
    const replaced = await fileEdit.execute(
      { path: 'docs/report.md', old_string: '第二行', new_string: '新行', replace_all: true },
      { callId: 'e3' }
    )
    assert.equal(replaced.ok, true)
    assert.equal(replaced.data.replaced, 2)
    assert.equal(readFileSync(join(root, 'docs', 'report.md'), 'utf8'), '第一行\n新行\n新行')

    // 动作：工作区外写入未授权，拒绝且不落盘
    const outsideFile = join(env.outside, 'blocked.txt')
    const blocked = await fileWrite.execute(
      { path: outsideFile, content: '越界内容' },
      { callId: 'w-out-1' }
    )
    assert.equal(blocked.ok, false)
    assert.match(blocked.error, /超出工作区/)
    assert.equal(existsSync(outsideFile), false)

    // 动作：工作区外读取未授权，拒绝
    writeFileSync(outsideFile, '外部文件内容')
    const blockedRead = await fileRead.execute({ path: outsideFile }, { callId: 'r-out-1' })
    assert.equal(blockedRead.ok, false)
    assert.match(blockedRead.error, /超出工作区/)

    // 允许一次后同一 callId 可写并读取
    sandbox.approveOnce('w-out-2', [resolve(outsideFile)])
    const allowedWrite = await fileWrite.execute(
      { path: outsideFile, content: '授权写入' },
      { callId: 'w-out-2' }
    )
    assert.equal(allowedWrite.ok, true)
    sandbox.approveOnce('r-out-2', [resolve(outsideFile)])
    const allowedRead = await fileRead.execute({ path: outsideFile }, { callId: 'r-out-2' })
    assert.equal(allowedRead.ok, true)
    assert.equal(allowedRead.data.content, '授权写入')

    // 始终允许整个外部目录后，带新 callId 直接可读
    sandbox.grantAlways([env.outside])
    const grantedRead = await fileRead.execute({ path: outsideFile }, { callId: 'r-out-3' })
    assert.equal(grantedRead.ok, true)
  } finally {
    // 清理环境
    env.cleanup()
  }
})

test('本地命令工具：bash_tool 与 run_python_script 在工作区内执行，工作区外 cwd 未授权被拒绝', async () => {
  // 准备测试环境
  const env = createEnv()
  try {
    // 创建沙盒与工具索引
    const root = ensureConversationWorkspace(env.db, env.userData, scopeA)
    const sandbox = new WorkspaceSandbox({ db: env.db, scope: scopeA, root })
    const tools = toolsByName(sandbox)
    // 取出命令工具
    const bashTool = tools.get('bash_tool')
    const pythonTool = tools.get('run_python_script')

    // bash_tool：在工作区根目录执行 echo
    const bashResult = await bashTool.execute({ command: 'echo hello-workspace' }, { callId: 'b1' })
    assert.equal(bashResult.ok, true)
    assert.equal(bashResult.data.cwd, '.')
    assert.match(bashResult.data.stdout, /hello-workspace/)

    // bash_tool：工作区外 cwd 未授权直接拒绝
    const bashBlocked = await bashTool.execute(
      { command: 'echo hi', cwd: env.outside },
      { callId: 'b2' }
    )
    assert.equal(bashBlocked.ok, false)
    assert.match(bashBlocked.error, /超出工作区/)

    // bash_tool：授权后可在外部目录执行
    sandbox.approveOnce('b3', [resolve(env.outside)])
    const bashAllowed = await bashTool.execute(
      { command: 'echo outside-ok', cwd: env.outside },
      { callId: 'b3' }
    )
    assert.equal(bashAllowed.ok, true)
    assert.match(bashAllowed.data.stdout, /outside-ok/)

    // bash_tool：Windows 下 cmd 内置命令的中文输出与中文文件名不乱码
    writeFileSync(join(root, '中文测试文件.txt'), 'x')
    const bashChinese = await bashTool.execute(
      { command: 'dir /b 中文测试文件.txt & echo 中文输出测试' },
      { callId: 'b4' }
    )
    assert.equal(bashChinese.ok, true, bashChinese.error ?? '')
    assert.match(bashChinese.data.stdout, /中文测试文件\.txt/)
    assert.match(bashChinese.data.stdout, /中文输出测试/)

    // run_python_script：内联代码执行
    const pyResult = await pythonTool.execute({ code: 'print(6 * 7)' }, { callId: 'p1' })
    assert.equal(pyResult.ok, true, pyResult.error ? `${pyResult.error} ${JSON.stringify(pyResult.data)}` : '')
    assert.match(pyResult.data.stdout, /42/)

    // run_python_script：显式 UTF-8 中文输出仍需正常解码（不能被 GB18030 回退误伤）
    const pyChinese = await pythonTool.execute({ code: 'print("中文输出")' }, { callId: 'p1-cn' })
    assert.equal(pyChinese.ok, true, pyChinese.error ?? '')
    assert.match(pyChinese.data.stdout, /中文输出/)

    // run_python_script：工作区内脚本文件执行
    writeFileSync(join(root, 'hello.py'), 'import sys\nprint("py-script", sys.argv[1])\n')
    const pyFileResult = await pythonTool.execute(
      { path: 'hello.py', args: ['abc'] },
      { callId: 'p2' }
    )
    assert.equal(pyFileResult.ok, true)
    assert.match(pyFileResult.data.stdout, /py-script abc/)

    // run_python_script：工作区外脚本未授权拒绝
    writeFileSync(join(env.outside, 'evil.py'), 'print("evil")\n')
    const pyBlocked = await pythonTool.execute({ path: join(env.outside, 'evil.py') }, { callId: 'p3' })
    assert.equal(pyBlocked.ok, false)
    assert.match(pyBlocked.error, /超出工作区/)

    // run_python_script：path 与 code 同时传或都不传都拒绝
    const both = await pythonTool.execute({ path: 'hello.py', code: 'print(1)' }, { callId: 'p4' })
    assert.equal(both.ok, false)
    const none = await pythonTool.execute({}, { callId: 'p5' })
    assert.equal(none.ok, false)
  } finally {
    // 清理环境
    env.cleanup()
  }
})

test('项目分组：项目 CRUD 按账号隔离，项目会话跟随项目工作目录，删除项目后会话移回普通会话', () => {
  // 准备测试环境
  const env = createEnv()
  try {
    // 账号 A 创建项目，工作目录指向测试工作区
    const project = createProject(env.db, {
      tenantId: scopeA.tenantId,
      userId: scopeA.userId,
      name: ' 房产项目 ',
      workspacePath: env.workspace
    })
    // 名称去空白、工作目录解析为绝对路径、初始会话数为 0
    assert.equal(project.name, '房产项目')
    assert.equal(project.workspacePath, resolve(env.workspace))
    assert.equal(project.conversationCount, 0)
    // 账号 A 能列出项目，账号 B 看不到（跨账号隔离）
    assert.equal(listProjects(env.db, scopeA.tenantId, scopeA.userId).length, 1)
    assert.equal(listProjects(env.db, scopeB.tenantId, scopeB.userId).length, 0)

    // 空名称与空目录必须拒绝
    assert.throws(() => createProject(env.db, { ...scopeA, name: '  ', workspacePath: env.workspace }), /项目名称不能为空/)
    assert.throws(() => createProject(env.db, { ...scopeA, name: '无目录', workspacePath: ' ' }), /请选择项目工作目录/)

    // 在项目下新建会话：记录 projectId，工作目录在创建时保持空串（由项目统一决定）
    const projectConv = createConversation(env.db, { ...scopeA, title: '项目会话', projectId: project.id })
    assert.equal(projectConv.projectId, project.id)
    // 项目会话数量实时统计
    assert.equal(listProjects(env.db, scopeA.tenantId, scopeA.userId)[0].conversationCount, 1)
    // 项目会话的工作区解析为项目工作目录
    const projectScope = { ...scopeA, conversationId: projectConv.id }
    assert.equal(ensureConversationWorkspace(env.db, env.userData, projectScope), resolve(env.workspace))

    // 修改项目工作目录后，项目内会话立即跟随（项目目录是唯一事实来源）
    const updated = updateProject(env.db, scopeA.tenantId, scopeA.userId, project.id, {
      name: '改名项目',
      workspacePath: env.outside
    })
    assert.equal(updated.name, '改名项目')
    assert.equal(ensureConversationWorkspace(env.db, env.userData, projectScope), resolve(env.outside))

    // 即使给项目会话单独设置工作区，也仍以项目目录为准
    setConversationWorkspace(env.db, projectScope, env.workspace)
    assert.equal(ensureConversationWorkspace(env.db, env.userData, projectScope), resolve(env.outside))

    // 账号 B 不能修改、删除账号 A 的项目，也不能往 A 的项目里建会话
    assert.equal(updateProject(env.db, scopeB.tenantId, scopeB.userId, project.id, { name: '越权' }), null)
    assert.equal(deleteProject(env.db, scopeB.tenantId, scopeB.userId, project.id), false)
    assert.throws(
      () => createConversation(env.db, { ...scopeB, title: '越权会话', projectId: project.id }),
      /项目不存在或无权访问/
    )

    // 普通会话 projectId 为空串
    const normalConv = createConversation(env.db, { ...scopeA, title: '普通会话' })
    assert.equal(normalConv.projectId, '')

    // 账号 A 删除项目：项目消失，项目内会话移回普通会话且仍可读取，工作区回退为默认会话目录
    assert.equal(deleteProject(env.db, scopeA.tenantId, scopeA.userId, project.id), true)
    assert.equal(listProjects(env.db, scopeA.tenantId, scopeA.userId).length, 0)
    const moved = getConversation(env.db, scopeA.tenantId, scopeA.userId, projectConv.id)
    assert.ok(moved)
    assert.equal(moved.projectId, '')
    assert.equal(
      ensureConversationWorkspace(env.db, env.userData, projectScope),
      defaultWorkspaceRoot(env.userData, projectScope)
    )
  } finally {
    // 清理环境
    env.cleanup()
  }
})

test('老库升级：缺少 project_id 的旧数据库能启动并补齐 projects 表与索引，不报 no such column', () => {
  // 临时根目录模拟 userData
  const base = mkdtempSync(join(tmpdir(), 'fang-migrate-'))
  // 租户目录
  const tenantId = 'tenant-old'
  // 目录与旧库路径
  const dir = join(base, 'tenants', tenantId)
  mkdirSync(dir, { recursive: true })
  // 建一个阶段 5F 之前的老库：conversations 缺少 project_id / workspace_path 等后补列
  const oldDb = new DatabaseSync(join(dir, 'app.db'))
  oldDb.exec(`CREATE TABLE conversations (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    agent_id TEXT,
    message_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`)
  // 放入一条老会话记录
  oldDb.prepare("INSERT INTO conversations (id, tenant_id, title) VALUES ('old-conv', ?, '老会话')").run(tenantId)
  oldDb.close()
  try {
    // 走真实 openDatabase 流程：建表 + 补列 + 建项目索引，任何一步报错都会让测试失败
    const db = openDatabase({ userDataDir: base, tenantId })
    // 老会话仍可读取，且新列 project_id 默认空串
    const oldConv = getConversation(db, tenantId, 'user-x', 'old-conv')
    // 老会话没有 user_id 归属，按新账号查不到属于预期（老库补列默认空串做隔离）
    assert.equal(oldConv, null)
    // 直接查 columns 确认 project_id 与 workspace_path 已补齐
    const cols = db.prepare('PRAGMA table_info(conversations)').all().map((item) => item.name)
    assert.ok(cols.includes('project_id'))
    assert.ok(cols.includes('workspace_path'))
    // projects 表可用
    const project = createProject(db, { tenantId, userId: 'user-x', name: '老库项目', workspacePath: base })
    assert.equal(project.name, '老库项目')
    // 项目分组索引已建
    const indexes = db.prepare('PRAGMA index_list(conversations)').all().map((item) => item.name)
    assert.ok(indexes.includes('idx_conversations_project'))
  } finally {
    // 关闭连接并清理临时目录
    closeDatabase(tenantId)
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('附件落盘：文件/图片/文件夹复制到工作区 uploads，重名自动序号，消息附件落库可还原', () => {
  // 准备测试环境
  const env = createEnv()
  try {
    // 当前会话工作区
    const root = ensureConversationWorkspace(env.db, env.userData, scopeA)
    // 外部待上传文件、图片与文件夹
    const reportPath = join(env.outside, '报告.txt')
    const imagePath = join(env.outside, '截图.png')
    const folderPath = join(env.outside, '资料夹')
    writeFileSync(reportPath, '报告内容')
    writeFileSync(imagePath, 'fake-png')
    mkdirSync(join(folderPath, '子目录'), { recursive: true })
    writeFileSync(join(folderPath, 'a.txt'), 'A')
    writeFileSync(join(folderPath, '子目录', 'b.txt'), 'BB')

    // 一次性上传文件 + 图片 + 文件夹，文件名带路径部分应被清洗
    const result = materializeAttachments(root, [
      { name: '../报告.txt', path: reportPath, kind: 'file' },
      { name: '截图.png', path: imagePath, kind: 'image' },
      { name: '资料夹', path: folderPath, kind: 'folder' }
    ])
    assert.equal(result.ok, true, result.message)
    assert.equal(result.attachments.length, 3)
    // 文件名只保留 basename，不出现 ../
    assert.equal(result.attachments[0].name, '报告.txt')
    assert.equal(result.attachments[0].kind, 'file')
    assert.equal(result.attachments[0].relativePath, 'uploads/报告.txt')
    assert.equal(existsSync(join(root, 'uploads', '报告.txt')), true)
    // 图片被识别为 image
    assert.equal(result.attachments[1].kind, 'image')
    // 文件夹递归复制并统计大小
    assert.equal(result.attachments[2].kind, 'folder')
    assert.equal(result.attachments[2].relativePath, 'uploads/资料夹')
    assert.equal(readFileSync(join(root, 'uploads', '资料夹', '子目录', 'b.txt'), 'utf8'), 'BB')
    assert.equal(result.attachments[2].size, 3)

    // 再次上传同名文件：自动追加序号，不覆盖旧文件
    const duplicate = materializeAttachments(root, [{ name: '报告.txt', path: reportPath, kind: 'file' }])
    assert.equal(duplicate.ok, true)
    assert.equal(duplicate.attachments[0].relativePath, 'uploads/报告 (2).txt')

    // 不存在的路径与超过 10 个附件都被拒绝
    const missing = materializeAttachments(root, [{ name: '无.txt', path: join(env.outside, 'missing.txt'), kind: 'file' }])
    assert.equal(missing.ok, false)
    assert.match(missing.message, /附件不存在/)
    const tooMany = materializeAttachments(
      root,
      Array.from({ length: 11 }, () => ({ name: '报告.txt', path: reportPath, kind: 'file' }))
    )
    assert.equal(tooMany.ok, false)
    assert.match(tooMany.message, /最多上传 10 个/)
    // 模型上下文说明包含相对路径
    const context = buildAttachmentContext(result.attachments)
    assert.match(context, /uploads\/报告\.txt/)
    assert.match(context, /uploads\/资料夹/)
    // 图片视觉输入：把落盘图片读成二进制与 MIME，且说明明确提示已随消息提供视觉输入
    const visualImages = loadImageAttachments(root, result.attachments)
    assert.equal(visualImages.length, 1)
    assert.equal(visualImages[0].name, '截图.png')
    assert.equal(visualImages[0].mediaType, 'image/png')
    assert.equal(Buffer.from(visualImages[0].data).toString('utf8'), 'fake-png')
    const visualContext = buildAttachmentContext(result.attachments, new Set(['截图.png']))
    assert.match(visualContext, /已作为图片视觉输入随本消息提供/)
    // 路径穿越的附件信息不能读取工作区外文件
    writeFileSync(join(env.outside, 'outside.png'), 'outside')
    const escaped = loadImageAttachments(root, [
      { name: 'outside.png', relativePath: '../outside.png', kind: 'image' }
    ])
    assert.equal(escaped.length, 0)

    // 项目会话：附件复制到项目工作目录 uploads，而不是普通会话默认目录
    const proj = createProject(env.db, {
      tenantId: scopeA.tenantId,
      userId: scopeA.userId,
      name: '附件项目',
      workspacePath: env.workspace
    })
    const projConv = createConversation(env.db, { ...scopeA, title: '项目附件', projectId: proj.id })
    const projRoot = ensureConversationWorkspace(env.db, env.userData, {
      ...scopeA,
      conversationId: projConv.id
    })
    const projUpload = materializeAttachments(projRoot, [{ name: '项目专属.txt', path: reportPath, kind: 'file' }])
    assert.equal(projUpload.ok, true)
    assert.equal(existsSync(join(env.workspace, 'uploads', '项目专属.txt')), true)
    // 普通会话的默认工作区里不会出现项目附件，证明两类会话目录相互独立
    assert.equal(existsSync(join(root, 'uploads', '项目专属.txt')), false)
    assert.notEqual(projRoot, root)

    // 用户消息写入附件并落库，列表读取能还原附件；无附件消息默认空数组
    const msg = addMessage(env.db, {
      conversationId: 'conv-a',
      tenantId: scopeA.tenantId,
      userId: scopeA.userId,
      role: 'user',
      content: '帮我看这些文件',
      attachments: result.attachments
    })
    assert.equal(msg.attachments.length, 3)
    addMessage(env.db, {
      conversationId: 'conv-a',
      tenantId: scopeA.tenantId,
      userId: scopeA.userId,
      role: 'user',
      content: '纯文本消息'
    })
    const listed = listMessages(env.db, scopeA.tenantId, scopeA.userId, 'conv-a')
    assert.equal(listed.length, 2)
    assert.equal(listed[0].attachments.length, 3)
    assert.equal(listed[0].attachments[0].relativePath, 'uploads/报告.txt')
    assert.deepEqual(listed[1].attachments, [])
  } finally {
    // 清理环境
    env.cleanup()
  }
})

test('权限模式：始终询问全部确认，按需确认保持默认，全部允许自动授权并写 allow_all 审计', async () => {
  // 准备测试环境
  const env = createEnv()
  try {
    // 创建沙盒与工具集
    const root = ensureConversationWorkspace(env.db, env.userData, scopeA)
    const sandbox = new WorkspaceSandbox({ db: env.db, scope: scopeA, root })
    const tools = toolsByName(sandbox)
    // 模拟只读与未声明注解的 MCP 工具
    const mcpReadonly = { name: 'mcp_read', source: 'mcp', annotations: { readOnlyHint: true, destructiveHint: false } }
    const mcpWrite = { name: 'mcp_write', source: 'mcp', annotations: { readOnlyHint: false, destructiveHint: true } }
    // 工作区外文件
    const outsideFile = join(env.outside, 'outside.txt')

    // 始终询问：工作区内只读、写入、MCP 只读全部要求确认
    const askGate = new DefaultPermissionGate({ sandbox, mode: 'always_ask' })
    assert.equal(askGate.mode, 'always_ask')
    const askRead = await askGate.check(tools.get('file_read'), { path: 'a.txt' }, 'ask-1')
    assert.equal(askRead.requiresConfirmation, true)
    assert.equal(askRead.kind, 'tool')
    const askMcp = await askGate.check(mcpReadonly, {}, 'ask-2')
    assert.equal(askMcp.requiresConfirmation, true)
    // 始终询问下工作区外仍是工作区越界授权
    const askOutside = await askGate.check(tools.get('file_read'), { path: outsideFile }, 'ask-3')
    assert.equal(askOutside.requiresConfirmation, true)
    assert.equal(askOutside.kind, 'workspace')

    // 按需确认（默认）：只读自动放行、写操作确认、只读 MCP 放行、MCP 写操作确认
    const demandGate = new DefaultPermissionGate({ sandbox })
    assert.equal(demandGate.mode, 'on_demand')
    const demandRead = await demandGate.check(tools.get('file_read'), { path: 'a.txt' }, 'd-1')
    assert.equal(demandRead.requiresConfirmation, false)
    const demandWrite = await demandGate.check(tools.get('file_write'), { path: 'a.txt', content: 'x' }, 'd-2')
    assert.equal(demandWrite.requiresConfirmation, true)
    const demandMcpRead = await demandGate.check(mcpReadonly, {}, 'd-3')
    assert.equal(demandMcpRead.requiresConfirmation, false)
    const demandMcpWrite = await demandGate.check(mcpWrite, {}, 'd-4')
    assert.equal(demandMcpWrite.requiresConfirmation, true)

    // 全部允许：工作区内读写、MCP 直接放行
    const allowGate = new DefaultPermissionGate({ sandbox, mode: 'allow_all' })
    assert.equal(allowGate.mode, 'allow_all')
    const allowRead = await allowGate.check(tools.get('file_read'), { path: 'a.txt' }, 'all-1')
    assert.equal(allowRead.requiresConfirmation, false)
    const allowWrite = await allowGate.check(tools.get('file_write'), { path: 'a.txt', content: 'x' }, 'all-2')
    assert.equal(allowWrite.requiresConfirmation, false)
    const allowMcp = await allowGate.check(mcpWrite, {}, 'all-3')
    assert.equal(allowMcp.requiresConfirmation, false)
    // 全部允许下访问工作区外：不弹窗，自动绑定本次 callId 并写 allow_all 审计
    const allowOutside = await allowGate.check(tools.get('file_write'), { path: outsideFile, content: 'x' }, 'all-out-1')
    assert.equal(allowOutside.requiresConfirmation, false)
    assert.equal(sandbox.isAllowed('all-out-1', resolve(outsideFile)), true)
    // 其它 callId 并未获得一次性授权
    assert.equal(sandbox.isAllowed('all-out-2', resolve(outsideFile)), false)
    // 工具执行能通过 sandbox.isAllowed 纵深校验
    writeFileSync(outsideFile, 'before')
    const executed = await tools.get('file_write').execute(
      { path: outsideFile, content: 'after' },
      { callId: 'all-out-3' }
    )
    // 未给 all-out-3 授权仍会被 local-tools 拒绝（证明自动放行依赖 approveOnce，而不是绕过沙盒）
    assert.equal(executed.ok, false)
    const gateDecision = await allowGate.check(tools.get('file_write'), { path: outsideFile, content: 'x' }, 'all-out-3')
    assert.equal(gateDecision.requiresConfirmation, false)
    const executedAllowed = await tools.get('file_write').execute(
      { path: outsideFile, content: 'after' },
      { callId: 'all-out-3' }
    )
    assert.equal(executedAllowed.ok, true)
    // 审计记录为 allow_all
    const audits = listWorkspaceAudits(env.db, scopeA)
    assert.ok(audits.some((item) => item.decision === 'allow_all' && item.callId === 'all-out-1'))
    assert.ok(audits.some((item) => item.decision === 'allow_all' && item.callId === 'all-out-3'))
  } finally {
    // 清理环境
    env.cleanup()
  }
})

test('工作区目录浏览：目录在前文件在后，拒绝 ../ 与绝对路径越界', () => {
  // 准备测试环境
  const env = createEnv()
  try {
    // 创建根目录与测试文件/子目录
    const root = ensureConversationWorkspace(env.db, env.userData, scopeA)
    writeFileSync(join(root, 'z.txt'), 'hello')
    mkdirSync(join(root, 'sub'))
    writeFileSync(join(root, 'sub', 'a.txt'), '12345')
    writeFileSync(join(env.outside, 'secret.txt'), 'secret')

    // 列出根目录：目录排在文件前面
    const rootList = listWorkspaceDirectory(root, '')
    assert.equal(rootList.ok, true)
    assert.equal(rootList.entries[0].name, 'sub')
    assert.equal(rootList.entries[0].isDir, true)
    assert.equal(rootList.entries[0].relativePath, 'sub')
    const fileEntry = rootList.entries.find((item) => item.name === 'z.txt')
    assert.equal(fileEntry.size, 5)

    // 浏览子目录：relativePath 带前缀 sub/
    const subList = listWorkspaceDirectory(root, 'sub')
    assert.equal(subList.ok, true)
    assert.equal(subList.subPath, 'sub')
    assert.equal(subList.entries[0].relativePath, 'sub/a.txt')

    // ../ 穿越拒绝
    const traversal = listWorkspaceDirectory(root, '../outside')
    assert.equal(traversal.ok, false)
    assert.match(traversal.message, /不合法/)

    // 绝对路径拒绝
    const absolute = listWorkspaceDirectory(root, env.outside)
    assert.equal(absolute.ok, false)
    assert.match(absolute.message, /不合法/)

    // 不存在的子目录返回可读提示
    const missing = listWorkspaceDirectory(root, 'no-such-dir')
    assert.equal(missing.ok, false)
    assert.match(missing.message, /目录不存在/)
  } finally {
    // 清理环境
    env.cleanup()
  }
})
test('阶段16B：文件与脚本工具拒绝 .git/.env 受保护路径并记录拒绝审计', async () => {
  // 准备测试环境
  const env = createEnv()
  try {
    // 创建工作区、沙盒与本地工具
    const root = ensureConversationWorkspace(env.db, env.userData, scopeA)
    const sandbox = new WorkspaceSandbox({ db: env.db, scope: scopeA, root })
    const tools = toolsByName(sandbox)
    // 预置受保护文件与目录
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true })
    writeFileSync(join(root, '.env'), 'SECRET=1')
    writeFileSync(join(root, '.env.example'), 'SECRET=example')
    // 写入 .git 钩子必须被拒绝且不能落盘
    const writeHook = await tools.get('file_write').execute(
      { path: '.git/hooks/pre-commit', content: 'echo hacked' },
      { callId: 'p16b-write-hook' }
    )
    assert.equal(writeHook.ok, false)
    assert.equal(writeHook.data?.rule, 'vcs-metadata')
    assert.equal(existsSync(join(root, '.git', 'hooks', 'pre-commit')), false)
    // 读取 .env 被拒绝，读取 .env.example 正常
    const readEnv = await tools.get('file_read').execute({ path: '.env' }, { callId: 'p16b-read-env' })
    assert.equal(readEnv.ok, false)
    assert.equal(readEnv.data?.rule, 'env-file')
    const readExample = await tools.get('file_read').execute({ path: '.env.example' }, { callId: 'p16b-read-example' })
    assert.equal(readExample.ok, true)
    // Python 脚本直接访问 .git 配置被静态策略拒绝
    const pyGit = await tools.get('run_python_script').execute(
      { code: 'print(open(".git/config").read())' },
      { callId: 'p16b-python-git' }
    )
    assert.equal(pyGit.ok, false)
    assert.equal(pyGit.data?.rule, 'protected-path')
    // 权限门控在全部允许模式下也直接拒绝，不进入确认或授权
    const gate = new DefaultPermissionGate({ sandbox, mode: 'allow_all' })
    const gateDenied = await gate.check(tools.get('file_write'), { path: '.git/hooks/pre-commit', content: 'x' }, 'p16b-gate')
    assert.equal(gateDenied.allowed, false)
    // 审计表记录拒绝事件（写入 hook、读取 .env、Python 访问 .git、门控拒绝）
    const audits = listWorkspaceAudits(env.db, scopeA)
    const denies = audits.filter((item) => item.decision === 'deny')
    assert.ok(denies.length >= 3)
    assert.ok(denies.some((item) => item.toolName === 'file_write'))
    assert.ok(denies.some((item) => item.toolName === 'run_python_script'))
  } finally {
    // 清理环境
    env.cleanup()
  }
})
test('file_read 字符分块：charOffset/maxChars 无损续读超长单行，按行读取返回总字符与续读游标', async () => {
  // 创建独立临时工作区
  const env = createEnv()
  try {
    // 绑定会话工作区
    const root = ensureConversationWorkspace(env.db, env.userData, scopeA)
    // 沙盒与工具
    const sandbox = new WorkspaceSandbox({ db: env.db, scope: scopeA, root })
    const tools = toolsByName(sandbox)
    // 超长单行数据（包含中文与英文）
    const content = `${'房产业务宽表数据-'.repeat(120)}${'abcdef123456'.repeat(160)}`
    // 写入中间数据目录
    const written = await tools.get('file_write').execute({ path: '.agent-data/big.txt', content }, { callId: 'fr-write' })
    assert.equal(written.ok, true)
    // 按字符分块循环读取
    let offset = 0
    let collected = ''
    for (let guard = 0; guard < 100; guard += 1) {
      const part = await tools.get('file_read').execute({ path: '.agent-data/big.txt', charOffset: offset, maxChars: 300 }, { callId: `fr-${guard}` })
      assert.equal(part.ok, true)
      assert.equal(part.data.mode, 'char')
      assert.equal(part.data.totalChars, content.length)
      collected += part.data.content
      if (part.data.nextCharOffset === null) break
      assert.equal(part.data.nextCharOffset, offset + part.data.content.length)
      offset = part.data.nextCharOffset
    }
    // 完整拼回原文，不能丢任何一个字符
    assert.equal(collected, content)
    // 按行读取也返回总字符数与下一段字符游标
    const line = await tools.get('file_read').execute({ path: '.agent-data/big.txt', offset: 1, limit: 1 }, { callId: 'fr-line' })
    assert.equal(line.ok, true)
    assert.equal(line.data.mode, 'lines')
    assert.equal(line.data.totalChars, content.length)
    assert.equal(line.data.content, content)
    assert.equal(line.data.nextOffset, null)
    // CRLF 文件按行读取后的下一行字符游标必须按 2 字符换行计算，直接续读不能多出换行残留
    const crlfWritten = await tools.get('file_write').execute({ path: '.agent-data/crlf.txt', content: '第一行\r\n第二行\r\n第三行' }, { callId: 'fr-crlf-write' })
    assert.equal(crlfWritten.ok, true)
    const crlfFirst = await tools.get('file_read').execute({ path: '.agent-data/crlf.txt', offset: 1, limit: 1 }, { callId: 'fr-crlf-1' })
    assert.equal(crlfFirst.ok, true)
    assert.equal(crlfFirst.data.content, '第一行')
    assert.equal(crlfFirst.data.nextCharOffset, 5)
    const crlfRest = await tools.get('file_read').execute({ path: '.agent-data/crlf.txt', charOffset: crlfFirst.data.nextCharOffset, maxChars: 20 }, { callId: 'fr-crlf-2' })
    assert.equal(crlfRest.ok, true)
    assert.equal(crlfRest.data.content, '第二行\r\n第三行')
  } finally {
    env.cleanup()
  }
})