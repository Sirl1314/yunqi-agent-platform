/**
 * 阶段 19C 后台命令会话与本地图片查看单元测试：
 * - 图片头识别（PNG / GIF / WebP）与工具图片附件拆分校验纯函数；
 * - image_view 工具读取工作区图片、返回元数据与附件、拒绝非图片/受保护路径/越界路径；
 * - 后台命令工具启动/轮询游标/停止/超时、跨工作区隔离与命令安全策略拒绝；
 * - 权限门控与模式：image_view 只读放行、后台启动按需确认、保护路径拒绝、规划模式限制。
 * 仅使用本地临时目录、内存 SQLite 与本地 Node 子进程脚本，不访问网络、不调用模型。
 */
process.env.FANG_SANDBOX_BACKEND = 'policy'
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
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
// 权限门控
const { DefaultPermissionGate } = require(`${buildRoot}/main/agent/permission-gate.js`)
// 模式过滤
const { isToolAllowedInMode } = require(`${buildRoot}/main/agent/agent-mode.js`)
// 图片头识别
const { detectImageMeta } = require(`${buildRoot}/main/agent/tools/image-tools.js`)
// 阶段 75：shell 假成功判定与 Python 解释器统一解析
const { hasPowerShellStderrError, resolvePythonCommand } = require(`${buildRoot}/main/agent/tools/local-tools.js`)
// 后台会话管理器
const { BackgroundShellManager } = require(`${buildRoot}/main/agent/tools/background-shell.js`)
// 工具图片附件拆分纯函数
const { splitToolResultAttachments } = require(`${buildRoot}/shared/tool-attachments.js`)
// 阶段 31：容器沙箱模块，用于在离线单测中注入容器后端判定
const containerSandbox = require(`${buildRoot}/main/agent/security/container-sandbox.js`)

/** 一张合法 1x1 PNG 图片的 base64。 */
const PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

/** 创建临时工作区、内存数据库、独立后台会话管理器与本地工具环境。 */
function createEnv(manager = new BackgroundShellManager(), options = {}) {
  // 临时根目录
  const base = mkdtempSync(join(tmpdir(), 'yunqi-bgimage-'))
  // 工作区目录
  const workspace = join(base, 'workspace')
  // 工作区外目录
  const outside = join(base, 'outside')
  // 创建目录
  mkdirSync(join(workspace, 'assets'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  // 写入合法 PNG 图片
  writeFileSync(join(workspace, 'assets', 'pixel.png'), Buffer.from(PIXEL_PNG_BASE64, 'base64'))
  // 写入伪装成图片的文本文件
  writeFileSync(join(workspace, 'assets', 'fake.png'), 'not an image', 'utf8')
  // 受保护环境文件
  writeFileSync(join(workspace, '.env'), 'SECRET=hidden\n', 'utf8')
  // 工作区外图片
  writeFileSync(join(outside, 'outside.png'), Buffer.from(PIXEL_PNG_BASE64, 'base64'))
  // 后台短任务脚本：立即输出并经 350ms 后输出结束退出
  writeFileSync(
    join(workspace, 'fast.cjs'),
    "process.stdout.write('bg-start\\n'); setTimeout(() => { process.stdout.write('bg-done\\n'); process.exit(0) }, 350);",
    'utf8'
  )
  // 后台常驻脚本：持续输出直到被终止
  writeFileSync(
    join(workspace, 'long.cjs'),
    "process.stdout.write('long-start\\n'); setInterval(() => { process.stdout.write('tick\\n') }, 100);",
    'utf8'
  )
  // 后台超时脚本：只输出一次后保持运行
  writeFileSync(join(workspace, 'never.cjs'), "process.stdout.write('never-start\\n'); setInterval(() => {}, 1000);", 'utf8')
  // 内存数据库
  const db = new DatabaseSync(':memory:')
  // 初始化 schema
  db.exec(SCHEMA_SQL)
  // 工作区沙盒
  const sandbox = new WorkspaceSandbox({
    db,
    scope: { tenantId: 'tenant-bg', userId: 'user-bg', conversationId: 'conv-bg' },
    root: workspace
  })
  // 本地工具映射
  const tools = new Map(
    createLocalTools({ sandbox, backgroundShellManager: manager, ...options }).map((tool) => [tool.name, tool])
  )
  // 清理函数：可选是否销毁共享管理器，并容错 Windows 进程退出后的临时目录占用
  const cleanup = ({ disposeManager = true } = {}) => {
    // 终止全部后台会话
    if (disposeManager) manager.disposeAll()
    // 关闭数据库
    try {
      db.close()
    } catch {
      // 已关闭忽略
    }
    // 删除临时目录：Windows 子进程刚退出时目录可能短暂被占用，清理失败不影响测试断言
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    } catch {
      // 临时目录残留由系统清理
    }
  }
  // 返回环境
  return { base, workspace, outside, sandbox, tools, manager, cleanup }
}

/** 构造执行上下文。 */
function ctx(callId) {
  // 每次调用独立 callId 与取消信号
  return { callId, signal: new AbortController().signal }
}

test('阶段19C 纯函数：图片头识别与工具图片附件拆分校验', () => {
  // PNG 识别
  const png = detectImageMeta(Buffer.from(PIXEL_PNG_BASE64, 'base64'))
  // 必须识别为 1x1 PNG
  assert.deepEqual(png, { mime: 'image/png', width: 1, height: 1 })
  // GIF 构造最小头部
  const gif = Buffer.alloc(12)
  // 写入 GIF89a 签名
  gif.write('GIF89a', 0, 'ascii')
  // 写入宽 2 高 3
  gif.writeUInt16LE(2, 6)
  gif.writeUInt16LE(3, 8)
  // 识别 GIF 尺寸
  assert.deepEqual(detectImageMeta(gif), { mime: 'image/gif', width: 2, height: 3 })
  // WebP VP8L 构造最小头部
  const webp = Buffer.alloc(32)
  // 写入 RIFF....WEBP 容器头
  webp.write('RIFF', 0, 'ascii')
  webp.write('WEBP', 8, 'ascii')
  // 写入 VP8L 块类型
  webp.write('VP8L', 12, 'ascii')
  // 写入签名 0x2f
  webp[20] = 0x2f
  // 写入宽 5 高 7 的 14 位编码
  webp.writeUInt32LE((5 - 1) | ((7 - 1) << 14), 21)
  // 识别 WebP 尺寸
  assert.deepEqual(detectImageMeta(webp), { mime: 'image/webp', width: 5, height: 7 })
  // 非图片文本返回 null
  assert.equal(detectImageMeta(Buffer.from('not an image at all', 'utf8')), null)
  // 拆分合法附件：结果中移除 attachments 字段并返回图片字节
  const split = splitToolResultAttachments({
    ok: true,
    data: { path: 'assets/pixel.png' },
    attachments: [{ mediaType: 'image/png', dataBase64: PIXEL_PNG_BASE64 }]
  })
  // 结果不再包含 attachments
  assert.equal('attachments' in split.result, false)
  // data 保持不变
  assert.deepEqual(split.result.data, { path: 'assets/pixel.png' })
  // 附件校验通过
  assert.equal(split.attachments.length, 1)
  // MIME 正确
  assert.equal(split.attachments[0].mediaType, 'image/png')
  // 字节数正确
  assert.equal(split.attachments[0].bytes > 0, true)
  // 非法 base64 与非法 MIME 被拒绝且不泄露附件
  const bad = splitToolResultAttachments({
    ok: true,
    data: {},
    attachments: [
      { mediaType: 'image/png', dataBase64: '***' },
      { mediaType: 'application/pdf', dataBase64: PIXEL_PNG_BASE64 }
    ]
  })
  // 两个附件都被拒绝
  assert.equal(bad.attachments.length, 0)
  // 两条拒绝说明
  assert.equal(bad.rejected.length, 2)
  // 非对象结果原样返回
  assert.equal(splitToolResultAttachments('plain').result, 'plain')
})

test('阶段75 纯函数：PowerShell stderr 假成功识别与 Python 解释器配置读取', () => {
  // PowerShell 非终止错误特征必须识别为失败
  assert.equal(
    hasPowerShellStderrError(
      'powershell -NoProfile -File crop.ps1',
      '使用“1”个参数调用“FromImage”时发生异常。\n    + CategoryInfo          : NotSpecified: (:) [], MethodInvocationException\n    + FullyQualifiedErrorId : RuntimeException'
    ),
    true
  )
  // 普通命令的 stderr 日志不能被误判为 PowerShell 失败
  assert.equal(hasPowerShellStderrError('node build.js', 'Warning: deprecated API'), false)
  // 没有 stderr 不算失败
  assert.equal(hasPowerShellStderrError('powershell -Command "exit 0"', ''), false)
  // 非 PowerShell 命令即使包含类似字样也不启用该特征判定
  assert.equal(hasPowerShellStderrError('node test.js', 'CategoryInfo test output'), false)
  // 显式设置 PYTHON 时两个工具共用同一解释器配置
  const previous = process.env.PYTHON
  try {
    // 设置自定义解释器路径
    process.env.PYTHON = 'C:\\python\\python.exe'
    // 解析结果必须一致返回该路径
    assert.equal(resolvePythonCommand(), 'C:\\python\\python.exe')
  } finally {
    // 恢复原环境变量，避免污染其他测试
    if (previous === undefined) delete process.env.PYTHON
    else process.env.PYTHON = previous
  }
})

test('阶段75 image_view：支持 crop 局部裁剪、max_edge 缩放压缩并拒绝非法参数', async () => {
  // 准备环境
  const env = createEnv()
  try {
    // 用 sharp 生成一张 3200x1600 的大图，覆盖默认缩图与裁剪两条路径
    const sharp = require('sharp')
    // 写入工作区图片
    await sharp({ create: { width: 3200, height: 1600, channels: 3, background: { r: 200, g: 100, b: 50 } } })
      .png()
      .toFile(join(env.workspace, 'assets', 'wide.png'))
    // 取图片工具
    const imageTool = env.tools.get('image_view')
    // 默认查看会按 1600 最长边等比缩小并转 JPEG
    const auto = await imageTool.execute({ path: 'assets/wide.png' }, ctx('img-auto'))
    // 必须成功
    assert.equal(auto.ok, true)
    // 输出尺寸 1600x800
    assert.equal(auto.data.width, 1600)
    assert.equal(auto.data.height, 800)
    // 已发生缩放与格式转换
    assert.equal(auto.data.resized, true)
    assert.equal(auto.data.transformed, true)
    assert.equal(auto.data.mime, 'image/jpeg')
    // 附件 MIME 与数据一致
    assert.equal(auto.attachments[0].mediaType, 'image/jpeg')
    // 裁剪局部区域：坐标基于源图，裁剪后无需缩放
    const cropped = await imageTool.execute(
      { path: 'assets/wide.png', crop: { x: 1200, y: 400, width: 400, height: 200 } },
      ctx('img-crop')
    )
    // 裁剪成功
    assert.equal(cropped.ok, true)
    // 输出尺寸等于裁剪区域
    assert.equal(cropped.data.width, 400)
    assert.equal(cropped.data.height, 200)
    // 标记已裁剪且转换为 JPEG
    assert.equal(cropped.data.cropped, true)
    assert.equal(cropped.data.mime, 'image/jpeg')
    // 用 sharp 校验输出字节真实尺寸
    const decoded = await sharp(Buffer.from(cropped.attachments[0].dataBase64, 'base64')).metadata()
    // 宽高必须与声明一致
    assert.equal(decoded.width, 400)
    assert.equal(decoded.height, 200)
    // 自定义 max_edge=800 时输出 800x400
    const scaled = await imageTool.execute({ path: 'assets/wide.png', max_edge: 800 }, ctx('img-scale'))
    // 缩放成功
    assert.equal(scaled.ok, true)
    assert.equal(scaled.data.width, 800)
    assert.equal(scaled.data.height, 400)
    // 越界裁剪被拒绝
    const badCrop = await imageTool.execute(
      { path: 'assets/wide.png', crop: { x: 3100, y: 1500, width: 400, height: 200 } },
      ctx('img-bad-crop')
    )
    // 必须失败并给出范围提示
    assert.equal(badCrop.ok, false)
    assert.equal(String(badCrop.error).includes('crop 超出图片范围'), true)
    // 非整数 max_edge 被拒绝
    const badEdge = await imageTool.execute({ path: 'assets/wide.png', max_edge: 100 }, ctx('img-bad-edge'))
    // 必须失败
    assert.equal(badEdge.ok, false)
  } finally {
    // 清理临时目录
    env.cleanup()
  }
})

test('阶段19C image_view：读取图片元数据与视觉附件，拒绝伪图、受保护路径与越界路径', async () => {
  // 准备环境
  const env = createEnv()
  try {
    // 取图片工具
    const imageTool = env.tools.get('image_view')
    // 工具必须存在
    assert.ok(imageTool)
    // 正常查看 PNG
    const result = await imageTool.execute({ path: 'assets/pixel.png' }, ctx('img-1'))
    // 必须成功
    assert.equal(result.ok, true)
    // 元数据正确
    assert.equal(result.data.path, 'assets/pixel.png')
    assert.equal(result.data.mime, 'image/png')
    assert.equal(result.data.width, 1)
    assert.equal(result.data.height, 1)
    assert.equal(result.data.imageIncluded, true)
    // 返回一张图片附件
    assert.equal(result.attachments.length, 1)
    // 附件内容与源文件一致
    assert.equal(result.attachments[0].dataBase64, PIXEL_PNG_BASE64)
    // include_image=false 只返回元数据
    const metaOnly = await imageTool.execute({ path: 'assets/pixel.png', include_image: false }, ctx('img-2'))
    // 成功且无附件
    assert.equal(metaOnly.ok, true)
    assert.equal(metaOnly.data.imageIncluded, false)
    assert.equal('attachments' in metaOnly, false)
    // 伪图片按文件头识别拒绝
    const fake = await imageTool.execute({ path: 'assets/fake.png' }, ctx('img-3'))
    // 必须失败
    assert.equal(fake.ok, false)
    assert.equal(String(fake.error).includes('不支持的图片格式'), true)
    // 受保护路径拒绝
    const protectedFile = await imageTool.execute({ path: '.env' }, ctx('img-4'))
    // 必须失败
    assert.equal(protectedFile.ok, false)
    // 越界未授权拒绝
    const outside = await imageTool.execute({ path: env.outside + '/outside.png' }, ctx('img-5'))
    // 必须失败
    assert.equal(outside.ok, false)
    assert.equal(String(outside.error).includes('超出工作区且未获得授权'), true)
    // 缺少路径拒绝
    const missing = await imageTool.execute({}, ctx('img-6'))
    // 必须失败
    assert.equal(missing.ok, false)
    // 权限门控：工作区内 image_view 只读自动放行
    const gate = new DefaultPermissionGate({ sandbox: env.sandbox, mode: 'on_demand', rules: [] })
    // 检查工作区内图片
    const insideDecision = await gate.check(imageTool, { path: 'assets/pixel.png' }, 'gate-img-1')
    // 自动放行无需确认
    assert.equal(insideDecision.allowed, true)
    assert.equal(insideDecision.requiresConfirmation, false)
    // 越界图片走工作区授权
    const outsideDecision = await gate.check(imageTool, { path: env.outside + '/outside.png' }, 'gate-img-2')
    // 需要工作区确认
    assert.equal(outsideDecision.allowed, true)
    assert.equal(outsideDecision.requiresConfirmation, true)
    assert.equal(outsideDecision.kind, 'workspace')
    // 受保护路径由门控直接拒绝
    const protectedDecision = await gate.check(imageTool, { path: '.env' }, 'gate-img-3')
    // 直接拒绝
    assert.equal(protectedDecision.allowed, false)
    // 规划模式允许只读图片查看
    assert.equal(isToolAllowedInMode(imageTool, 'plan'), true)
    // 问答模式禁用
    assert.equal(isToolAllowedInMode(imageTool, 'ask'), false)
  } finally {
    // 清理环境
    env.cleanup()
  }
})

test('阶段19C 后台命令：启动、增量轮询、正常退出、停止与跨工作区隔离', async () => {
  // 准备环境
  const env = createEnv()
  try {
    // 取后台工具
    const startTool = env.tools.get('bash_background_start')
    const outputTool = env.tools.get('bash_background_output')
    const killTool = env.tools.get('bash_background_kill')
    // 工具必须全部注册
    assert.ok(startTool && outputTool && killTool)
    // 启动短任务，初始等待 100ms 应仍在运行
    const started = await startTool.execute({ command: 'node fast.cjs', yield_ms: 100 }, ctx('bg-1'))
    // 启动必须成功
    assert.equal(started.ok, true)
    // 会话 ID 存在
    assert.equal(typeof started.data.sessionId, 'string')
    // 此时进程应仍在运行
    assert.equal(started.data.running, true)
    // 保存会话 ID 与游标
    const sessionId = started.data.sessionId
    // 累计输出文本
    let output = started.data.output
    // 当前游标
    let cursor = started.data.nextOffset
    // 轮询直到结束或超时保护
    for (let attempt = 0; attempt < 10 && started.data.running; attempt += 1) {
      // 等待新输出或退出
      const polled = await outputTool.execute(
        { session_id: sessionId, cursor, wait_ms: 300 },
        ctx(`bg-poll-${attempt}`)
      )
      // 轮询必须成功
      assert.equal(polled.ok, true)
      // 追加增量输出
      output += polled.data.output
      // 更新游标
      cursor = polled.data.nextOffset
      // 进程结束则退出循环
      if (!polled.data.running) break
      // 更新状态用于循环判断
      started.data.running = polled.data.running
      // 保存最终轮询结果
      started.data.status = polled.data.status
      // 补充退出码
      started.data.exitCode = polled.data.exitCode
      // 记录结束输出
      if (!polled.data.running) {
        // 保存最终状态供断言
        started.data.finalPoll = polled.data
      }
    }
    // 等待足够时间确保任务消费完毕（循环最多 3 秒）
    const finalPoll = await outputTool.execute({ session_id: sessionId, cursor, wait_ms: 500 }, ctx('bg-final'))
    // 追加最后输出
    output += finalPoll.data.output
    // 最终应已退出且退出码 0
    assert.equal(finalPoll.data.running, false)
    assert.equal(finalPoll.data.status, 'exited')
    assert.equal(finalPoll.data.exitCode, 0)
    // 输出应包含开始与结束标记
    assert.equal(output.includes('bg-start'), true)
    assert.equal(output.includes('bg-done'), true)
    // 不传 cursor 时返回最新尾部窗口
    const tail = await outputTool.execute({ session_id: sessionId, wait_ms: 0 }, ctx('bg-tail'))
    // 成功且仍包含完整结束标记
    assert.equal(tail.ok, true)
    assert.equal(tail.data.output.includes('bg-done'), true)
    // 启动常驻任务再主动停止
    const longStarted = await startTool.execute({ command: 'node long.cjs', yield_ms: 150 }, ctx('bg-2'))
    // 启动成功
    assert.equal(longStarted.ok, true)
    assert.equal(longStarted.data.running, true)
    // 停止后台会话
    const killed = await killTool.execute({ session_id: longStarted.data.sessionId }, ctx('bg-3'))
    // 停止成功
    assert.equal(killed.ok, true)
    assert.equal(killed.data.killed, true)
    // 状态为 killed
    assert.equal(killed.data.status, 'killed')
    // 轮询确认已不在运行且标记 killed
    const afterKill = await outputTool.execute({ session_id: longStarted.data.sessionId, wait_ms: 0 }, ctx('bg-4'))
    // 成功
    assert.equal(afterKill.ok, true)
    assert.equal(afterKill.data.running, false)
    assert.equal(afterKill.data.killed, true)
    // 再次停止应提示已结束
    const killAgain = await killTool.execute({ session_id: longStarted.data.sessionId }, ctx('bg-5'))
    // 成功但 killed=false
    assert.equal(killAgain.ok, true)
    assert.equal(killAgain.data.killed, false)
    // 跨工作区隔离：另一个工作区不能读取本工作区会话
    const otherEnv = createEnv(env.manager)
    try {
      // 另一个工作区的输出工具
      const otherOutput = otherEnv.tools.get('bash_background_output')
      // 读取本工作区会话必须失败
      const cross = await otherOutput.execute({ session_id: sessionId, wait_ms: 0 }, ctx('bg-cross'))
      // 返回找不到会话
      assert.equal(cross.ok, false)
      assert.equal(String(cross.error).includes('找不到当前工作区的后台命令会话'), true)
      // 另一个工作区停止本工作区会话也必须失败
      const crossKill = await otherEnv.tools.get('bash_background_kill').execute(
        { session_id: sessionId },
        ctx('bg-cross-kill')
      )
      // 必须失败
      assert.equal(crossKill.ok, false)
    } finally {
      // 清理另一个工作区时只清理自己的临时目录，不销毁共享管理器（由外层清理）
      otherEnv.cleanup({ disposeManager: false })
    }
  } finally {
    // 清理环境
    env.cleanup()
  }
})

test('阶段19C 后台命令：超时终止、安全策略拒绝与后台工具权限门控', async () => {
  // 准备环境
  const env = createEnv()
  try {
    // 取后台工具
    const startTool = env.tools.get('bash_background_start')
    const outputTool = env.tools.get('bash_background_output')
    // 命令安全策略拒绝读取受保护 .env
    const denied = await startTool.execute({ command: 'cat .env', yield_ms: 0 }, ctx('bg-deny'))
    // 必须失败
    assert.equal(denied.ok, false)
    // 返回策略原因
    assert.equal(String(denied.error).includes('受保护') || String(denied.error).includes('安全策略'), true)
    // 超时场景：最长运行 1000ms，启动后等待 1400ms 轮询应看到 timed_out
    const timeoutStart = await startTool.execute(
      { command: 'node never.cjs', timeout_ms: 1000, yield_ms: 0 },
      ctx('bg-timeout-start')
    )
    // 启动成功
    assert.equal(timeoutStart.ok, true)
    // 等待超过超时时间，确保超时定时器触发进程树终止
    await new Promise((resolve) => setTimeout(resolve, 1200))
    // 传入已读游标轮询，读取超时日志与最终状态
    const timeoutPoll = await outputTool.execute(
      { session_id: timeoutStart.data.sessionId, cursor: timeoutStart.data.nextOffset, wait_ms: 0 },
      ctx('bg-timeout-poll')
    )
    // 轮询成功
    assert.equal(timeoutPoll.ok, true)
    // 状态为超时且不再运行
    assert.equal(timeoutPoll.data.running, false)
    assert.equal(timeoutPoll.data.status, 'timed_out')
    assert.equal(timeoutPoll.data.timedOut, true)
    // 权限门控检查
    const gate = new DefaultPermissionGate({ sandbox: env.sandbox, mode: 'on_demand', rules: [] })
    // 后台启动按需模式需要确认
    const startDecision = await gate.check(startTool, { command: 'node fast.cjs' }, 'gate-bg-1')
    // 需要普通工具确认
    assert.equal(startDecision.allowed, true)
    assert.equal(startDecision.requiresConfirmation, true)
    assert.equal(startDecision.kind, 'tool')
    // 原因包含后台命令提示
    assert.equal(String(startDecision.reason).includes('后台命令'), true)
    // 后台输出读取为工作区内只读轮询，自动放行
    const outputDecision = await gate.check(outputTool, { session_id: 'any-session' }, 'gate-bg-2')
    // 自动放行
    assert.equal(outputDecision.allowed, true)
    assert.equal(outputDecision.requiresConfirmation, false)
    // 受保护路径命令由门控直接拒绝
    const protectedDecision = await gate.check(startTool, { command: 'cat .env' }, 'gate-bg-3')
    // 直接拒绝
    assert.equal(protectedDecision.allowed, false)
    // 模式检查：规划/问答模式禁用后台命令，执行模式允许
    assert.equal(isToolAllowedInMode(startTool, 'plan'), false)
    assert.equal(isToolAllowedInMode(outputTool, 'plan'), false)
    assert.equal(isToolAllowedInMode(startTool, 'ask'), false)
    assert.equal(isToolAllowedInMode(startTool, 'craft'), true)
    // 关闭后台工具的实例不应注册后台工具
    const disabledEnv = createEnv(new BackgroundShellManager(), { enableBackgroundShell: false })
    try {
      // 三个后台工具都不存在
      assert.equal(disabledEnv.tools.has('bash_background_start'), false)
      assert.equal(disabledEnv.tools.has('bash_background_output'), false)
      assert.equal(disabledEnv.tools.has('bash_background_kill'), false)
      // 图片工具仍可用
      assert.equal(disabledEnv.tools.has('image_view'), true)
    } finally {
      // 清理禁用实例
      disabledEnv.cleanup()
    }
  } finally {
    // 清理环境
    env.cleanup()
  }
})

/** 阶段 31：创建假的容器 CLI 子进程（可手动写入输出与触发退出，不依赖真实 Docker）。 */
function createFakeContainerChild() {
  // 以事件发射器模拟 ChildProcess
  const child = new EventEmitter()
  // 标准输出管道，供测试写入容器输出
  child.stdout = new PassThrough()
  // 标准错误管道，供测试写入容器错误输出
  child.stderr = new PassThrough()
  // pid 设为 0，避免 Windows 下 killProcessTree 真的调用 taskkill
  child.pid = 0
  // 记录是否调用过 kill
  child.killedByManager = false
  // 模拟 kill，记录调用并返回 true
  child.kill = () => {
    // 标记已被终止
    child.killedByManager = true
    // 返回成功
    return true
  }
  // 返回假子进程
  return child
}

test('阶段31 容器沙箱后台命令：复用隔离容器安全边界、输出轮询、退出、停止与超时', async () => {
  // 记录假容器启动调用
  const spawnCalls = []
  // 记录假容器终止调用
  const killCalls = []
  // 每个后台会话对应的假子进程队列
  const children = []
  // 创建注入假容器运行时的管理器
  const manager = new BackgroundShellManager({
    // 假启动：记录运行时与参数，返回新的假子进程
    spawnContainer: (runtime, args) => {
      // 创建假子进程
      const child = createFakeContainerChild()
      // 记录调用参数
      spawnCalls.push({ runtime, args, child })
      // 加入队列供断言
      children.push(child)
      // 返回假子进程
      return child
    },
    // 假终止：记录 docker kill 调用
    killContainer: (runtime, containerName) => {
      // 记录调用
      killCalls.push({ runtime, containerName })
    }
  })
  // 保存原始后端判定函数，测试结束恢复，避免影响其他用例
  const originalResolve = containerSandbox.resolveSandboxBackend
  // 强制判定为容器后端，离线验证工具与容器管理器联动
  containerSandbox.resolveSandboxBackend = () => ({ backend: 'container', image: 'python:3.12-alpine', risk: 'safe' })
  // 创建带容器后端的本地工具环境
  const env = createEnv(manager)
  try {
    // 取后台工具
    const startTool = env.tools.get('bash_background_start')
    const outputTool = env.tools.get('bash_background_output')
    const killTool = env.tools.get('bash_background_kill')
    // 启动第一条容器后台命令
    const started = await startTool.execute({ command: 'echo container-ok', yield_ms: 0 }, ctx('bgc-1'))
    // 必须成功而不是被容器沙箱拒绝
    assert.equal(started.ok, true)
    // 返回后端标记为 container
    assert.equal(started.data.backend, 'container')
    // 必须触发了一次容器启动
    assert.equal(spawnCalls.length, 1)
    // 取出首次 docker run 参数
    const firstCall = spawnCalls[0]
    // 容器运行时默认 docker
    assert.equal(firstCall.runtime, 'docker')
    // 参数复用一次性容器安全边界：--rm、禁网、只读根文件系统、丢弃 capabilities、禁止提权
    assert.equal(firstCall.args.includes('--rm'), true)
    assert.equal(firstCall.args.includes('--read-only'), true)
    assert.equal(firstCall.args.includes('--cap-drop'), true)
    assert.equal(firstCall.args.includes('no-new-privileges'), true)
    assert.equal(firstCall.args[firstCall.args.indexOf('--network') + 1], 'none')
    // 容器名以 fang-bg- 开头，与前台一次性容器区分
    const containerName = firstCall.args[firstCall.args.indexOf('--name') + 1]
    assert.equal(containerName.startsWith('fang-bg-'), true)
    // 只挂载当前工作区到 /workspace
    const mountArg = firstCall.args[firstCall.args.indexOf('--mount') + 1]
    assert.equal(mountArg.includes('target=/workspace'), true)
    assert.equal(mountArg.includes(env.workspace), true)
    // 镜像与命令参数为 sh -lc <用户命令>
    assert.equal(firstCall.args.includes('python:3.12-alpine'), true)
    assert.equal(firstCall.args[firstCall.args.length - 3], 'sh')
    assert.equal(firstCall.args[firstCall.args.length - 2], '-lc')
    assert.equal(firstCall.args[firstCall.args.length - 1], 'echo container-ok')
    // 模拟容器输出两段文本
    children[0].stdout.write('container-start\n')
    children[0].stdout.write('container-done\n')
    // 等待流数据落盘到会话缓冲
    await new Promise((resolveWait) => setTimeout(resolveWait, 30))
    // 轮询输出，应读到容器文本
    const polledRunning = await outputTool.execute(
      { session_id: started.data.sessionId, cursor: 0, wait_ms: 0 },
      ctx('bgc-poll-1')
    )
    // 轮询成功且仍在运行
    assert.equal(polledRunning.ok, true)
    assert.equal(polledRunning.data.running, true)
    assert.equal(polledRunning.data.output.includes('container-start'), true)
    assert.equal(polledRunning.data.output.includes('container-done'), true)
    // 模拟容器正常退出
    children[0].emit('close', 0, null)
    // 轮询最终状态
    const polledExit = await outputTool.execute(
      { session_id: started.data.sessionId, cursor: polledRunning.data.nextOffset, wait_ms: 0 },
      ctx('bgc-poll-2')
    )
    // 状态为 exited 且退出码 0
    assert.equal(polledExit.data.running, false)
    assert.equal(polledExit.data.status, 'exited')
    assert.equal(polledExit.data.exitCode, 0)
    // 启动常驻容器命令并主动停止
    const longStarted = await startTool.execute({ command: 'sleep 100', yield_ms: 0 }, ctx('bgc-2'))
    // 启动成功
    assert.equal(longStarted.ok, true)
    // 停止会话
    const killed = await killTool.execute({ session_id: longStarted.data.sessionId }, ctx('bgc-3'))
    // 停止成功且状态为 killed
    assert.equal(killed.ok, true)
    assert.equal(killed.data.killed, true)
    assert.equal(killed.data.status, 'killed')
    // 必须触发 docker kill，且目标为对应容器名
    assert.equal(killCalls.length, 1)
    assert.equal(killCalls[0].runtime, 'docker')
    assert.equal(killCalls[0].containerName, spawnCalls[1].args[spawnCalls[1].args.indexOf('--name') + 1])
    // 停止后模拟 docker CLI 退出
    children[1].emit('close', 137, null)
    // 轮询状态保持 killed
    const afterKill = await outputTool.execute({ session_id: longStarted.data.sessionId, wait_ms: 0 }, ctx('bgc-4'))
    assert.equal(afterKill.data.status, 'killed')
    assert.equal(afterKill.data.killed, true)
    // 超时场景：最长运行 1000ms
    const timeoutStarted = await startTool.execute(
      { command: 'sleep 999', timeout_ms: 1000, yield_ms: 0 },
      ctx('bgc-5')
    )
    // 启动成功
    assert.equal(timeoutStarted.ok, true)
    // 等待超过超时时间
    await new Promise((resolveWait) => setTimeout(resolveWait, 1200))
    // 轮询应看到 timed_out
    const timeoutPoll = await outputTool.execute(
      { session_id: timeoutStarted.data.sessionId, wait_ms: 0 },
      ctx('bgc-6')
    )
    // 状态为超时且不再运行
    assert.equal(timeoutPoll.data.running, false)
    assert.equal(timeoutPoll.data.status, 'timed_out')
    assert.equal(timeoutPoll.data.timedOut, true)
    // 超时应再次触发 docker kill
    assert.equal(killCalls.length, 2)
    // 应用退出时 disposeAll 清理运行中容器
    const disposeStarted = await startTool.execute({ command: 'sleep 888', yield_ms: 0 }, ctx('bgc-7'))
    // 启动成功
    assert.equal(disposeStarted.ok, true)
    // 执行统一销毁
    manager.disposeAll()
    // 销毁应再触发一次 docker kill
    assert.equal(killCalls.length, 3)
  } finally {
    // 恢复原始后端判定函数
    containerSandbox.resolveSandboxBackend = originalResolve
    // 清理测试环境
    env.cleanup({ disposeManager: false })
  }
})