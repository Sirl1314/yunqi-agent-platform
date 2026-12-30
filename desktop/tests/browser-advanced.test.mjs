/**
 * 阶段 17A 浏览器完整能力测试：
 * - 纯函数：URL 规范化、下载文件名清洗与重名去重、等待/重试参数收敛；
 * - 工具契约：多标签、坐标点击、复杂表单、上传、截图与视觉定位、等待、网络日志、弹窗、下载；
 * - 权限门控：表单/上传/截图/弹窗确认规则、工作区越界授权与受保护路径拒绝。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { SCHEMA_SQL } = require(`${buildRoot}/main/local-db/schema.js`)
const { WorkspaceSandbox } = require(`${buildRoot}/main/agent/workspace/sandbox.js`)
const { DefaultPermissionGate } = require(`${buildRoot}/main/agent/permission-gate.js`)
const { createBrowserTools } = require(`${buildRoot}/main/agent/tools/browser-tools.js`)
const {
  normalizeBrowserUrl,
  sanitizeDownloadFilename,
  buildUniqueDownloadPath,
  clampBrowserWaitMs,
  clampBrowserRetryMs,
  clampBrowserWaitTimeoutMs
} = require(`${buildRoot}/main/agent/browser/browser-utils.js`)
const { AGENT_RUNTIME_LIMITS } = require(`${buildRoot}/shared/agent-runtime-limits.js`)

/** 构造测试用工作区沙盒。 */
function createSandbox(root) {
  // 内存库
  const db = new DatabaseSync(':memory:')
  // 建表
  db.exec(SCHEMA_SQL)
  // 当前账号会话作用域
  const scope = { tenantId: 't1', userId: 'u1', conversationId: 'c1' }
  // 创建沙盒
  const sandbox = new WorkspaceSandbox({ db, scope, root })
  // 返回沙盒与数据库
  return { sandbox, db, scope }
}

/** 基础快照。 */
const baseSnapshot = {
  title: '示例页',
  url: 'https://example.com',
  text: '正文',
  truncated: false,
  elements: [
    {
      ref: 'e1',
      tag: 'button',
      label: '提交',
      rect: { x: 10, y: 20, width: 100, height: 40 },
      center: { x: 60, y: 40 }
    }
  ]
}

/** 阶段 21R：假驱动返回的原始图片字节（用于验证原图直存不经过截图压缩）。 */
const originalImageBytes = new Uint8Array([255, 216, 255, 224, 1, 2, 3, 4])

/** 创建记录全部调用的高级假浏览器驱动。 */
function createAdvancedDriver() {
  // 调用记录
  const calls = []
  // 下载记录
  const downloads = [
    {
      id: 'dl-1',
      filename: 'report.pdf',
      path: '/tmp/report.pdf',
      relativePath: '.browser/downloads/report.pdf',
      url: 'https://example.com/report.pdf',
      state: 'completed',
      receivedBytes: 100,
      totalBytes: 100,
      startedAt: Date.now()
    }
  ]
  // 弹窗记录
  const dialogs = [
    { id: 'd1', type: 'confirm', message: '确认提交？', openedAt: Date.now(), handled: false }
  ]
  // 驱动实现
  const driver = {
    async open(url, waitMs) {
      calls.push(['open', url, waitMs])
      return { ...baseSnapshot, tabId: 'tab-1', tabs: [{ tabId: 'tab-1', title: '示例页', url, active: true, loading: false }] }
    },
    async snapshot(maxChars) {
      calls.push(['snapshot', maxChars])
      return { ...baseSnapshot, tabId: 'tab-1', tabs: [{ tabId: 'tab-1', title: '示例页', url: 'https://example.com', active: true, loading: false }] }
    },
    async click(ref, waitMs, signal, retryMs) {
      calls.push(['click', ref, waitMs, retryMs])
      return { ...baseSnapshot, tabId: 'tab-1' }
    },
    async clickAt(x, y, waitMs) {
      calls.push(['clickAt', x, y, waitMs])
      return { ...baseSnapshot, tabId: 'tab-1' }
    },
    async type(ref, text, submit, waitMs, signal, retryMs) {
      calls.push(['type', ref, text, submit, retryMs])
      return { ...baseSnapshot, tabId: 'tab-1' }
    },
    async formFill(fields, options) {
      calls.push(['formFill', fields, options])
      return { ...baseSnapshot, tabId: 'tab-1' }
    },
    async upload(ref, filePaths, waitMs) {
      calls.push(['upload', ref, filePaths, waitMs])
      return { ...baseSnapshot, tabId: 'tab-1' }
    },
    async wait(condition) {
      calls.push(['wait', condition])
      return { matched: true, elapsedMs: 15, url: 'https://example.com', title: '示例页' }
    },
    async screenshot(fullPage) {
      calls.push(['screenshot', fullPage])
      return { image: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), width: 640, height: 480, fullPage }
    },
    async fetchImage(url) {
      calls.push(['fetchImage', url])
      // 模拟非图片响应错误
      if (url.includes('not-image')) throw new Error('目标地址不是图片（Content-Type: text/html）')
      // 返回原始字节与推导文件名
      return {
        bytes: originalImageBytes,
        mime: 'image/jpeg',
        finalUrl: url,
        filename: url.split('/').pop() || 'image.jpg'
      }
    },
    networkLog() {
      calls.push(['networkLog'])
      return [
        { id: 'r1', method: 'GET', url: 'https://example.com/api/a', status: 200, startedAt: 1, durationMs: 10 },
        { id: 'r2', method: 'POST', url: 'https://example.com/api/b', status: 500, startedAt: 2, durationMs: 20, failed: true, error: '500' }
      ]
    },
    clearNetworkLog() {
      calls.push(['clearNetworkLog'])
    },
    dialogs() {
      calls.push(['dialogs'])
      return dialogs.map((item) => ({ ...item }))
    },
    async handleDialog(dialogId, accept, promptText) {
      calls.push(['handleDialog', dialogId, accept, promptText])
      return { ...dialogs[0], id: dialogId || 'd1', handled: true, accepted: accept }
    },
    downloads() {
      calls.push(['downloads'])
      return downloads.map((item) => ({ ...item }))
    },
    async waitForDownload(downloadId) {
      calls.push(['waitForDownload', downloadId])
      return { ...downloads[0] }
    },
    listTabs() {
      calls.push(['listTabs'])
      return [{ tabId: 'tab-1', title: '示例页', url: 'https://example.com', active: true, loading: false }]
    },
    async newTab(url, waitMs) {
      calls.push(['newTab', url, waitMs])
      return { ...baseSnapshot, tabId: 'tab-2' }
    },
    async switchTab(tabId) {
      calls.push(['switchTab', tabId])
      return { ...baseSnapshot, tabId }
    },
    async closeTab(tabId) {
      calls.push(['closeTab', tabId])
      return []
    },
    async close() {
      calls.push(['close'])
    }
  }
  // 返回驱动与调用记录
  return { driver, calls }
}

test('浏览器纯函数：URL 校验、下载文件名去重与等待参数收敛', () => {
  // 补全默认协议
  assert.equal(normalizeBrowserUrl('example.com'), 'https://example.com/')
  // 保留 http
  assert.equal(normalizeBrowserUrl('http://example.com/a'), 'http://example.com/a')
  // 拒绝本地协议
  assert.throws(() => normalizeBrowserUrl('file:///etc/passwd'), /只允许访问 http\/https/)
  // 拒绝脚本协议
  assert.throws(() => normalizeBrowserUrl('javascript:alert(1)'), /只允许访问 http\/https/)
  // 拒绝空地址
  assert.throws(() => normalizeBrowserUrl('   '), /缺少 url/)
  // 清洗路径穿越与非法字符
  assert.equal(sanitizeDownloadFilename('../../etc/passwd'), 'passwd')
  // Windows 路径与非法字符替换
  assert.equal(sanitizeDownloadFilename('C:\\temp\\a:b?.pdf'), 'a_b_.pdf')
  // 空文件名的兜底
  assert.equal(sanitizeDownloadFilename('...'), 'download.bin')
  // 超长文件名限制在 120 字符内并保留扩展名
  const longName = sanitizeDownloadFilename(`${'a'.repeat(200)}.pdf`)
  assert.ok(longName.length <= 120)
  assert.ok(longName.endsWith('.pdf'))
  // 下载目录中重名自动加序号
  const dir = mkdtempSync(join(tmpdir(), 'fang-browser-dl-'))
  try {
    // 初始存在原文件
    writeFileSync(join(dir, 'report.pdf'), 'x')
    // 第一次去重
    assert.equal(buildUniqueDownloadPath(dir, 'report.pdf'), join(dir, 'report (1).pdf'))
    // 再创建同名带序号文件
    writeFileSync(join(dir, 'report (1).pdf'), 'x')
    // 第二次去重
    assert.equal(buildUniqueDownloadPath(dir, 'report.pdf'), join(dir, 'report (2).pdf'))
  } finally {
    // 清理临时目录
    rmSync(dir, { recursive: true, force: true })
  }
  // 等待毫秒收敛到共享配置上限
  assert.equal(clampBrowserWaitMs(99999, 8000), 8000)
  // 重试毫秒收敛到最大重试配置
  assert.equal(clampBrowserRetryMs(99999), AGENT_RUNTIME_LIMITS.browserMaxRetryMs)
  // 等待超时收敛到最大等待配置
  assert.equal(clampBrowserWaitTimeoutMs(99999), AGENT_RUNTIME_LIMITS.browserWaitMaxMs)
  // 非数字回退默认值
  assert.equal(clampBrowserWaitTimeoutMs(undefined), AGENT_RUNTIME_LIMITS.browserWaitDefaultMs)
})

test('高级浏览器工具：多标签、表单、上传、截图、等待、网络、弹窗与下载', async () => {
  // 临时工作区
  const root = mkdtempSync(join(tmpdir(), 'fang-browser-ws-'))
  // 创建上传文件目录
  mkdirSync(join(root, 'docs'), { recursive: true })
  // 写入待上传文件
  writeFileSync(join(root, 'docs', 'upload.txt'), 'hello upload', 'utf8')
  // 创建沙盒
  const { sandbox } = createSandbox(root)
  // 创建高级假驱动
  const { driver, calls } = createAdvancedDriver()
  // 创建工具集
  const tools = createBrowserTools({ driver, sandbox })
  // 按名称索引
  const byName = new Map(tools.map((item) => [item.name, item]))
  // 执行上下文
  const ctx = { callId: 'c1', signal: new AbortController().signal }
  try {
    // 验证工具集完整注册
    for (const name of [
      'browser_open',
      'browser_snapshot',
      'browser_tabs',
      'browser_click',
      'browser_type',
      'browser_form',
      'browser_upload',
      'browser_wait',
      'browser_save_image',
      'browser_screenshot',
      'browser_network_log',
      'browser_dialog',
      'browser_downloads',
      'browser_close'
    ]) {
      assert.ok(byName.has(name), `缺少工具 ${name}`)
    }
    // 多标签列表与新建
    assert.equal((await byName.get('browser_tabs').execute({ action: 'list' }, ctx)).ok, true)
    const created = await byName.get('browser_tabs').execute({ action: 'new', url: 'https://example.com/tab2' }, ctx)
    assert.equal(created.ok, true)
    assert.equal(created.tab_id, 'tab-2')
    // 切换标签
    const switched = await byName.get('browser_tabs').execute({ action: 'switch', tab_id: 'tab-1' }, ctx)
    assert.equal(switched.ok, true)
    // 关闭标签
    const closed = await byName.get('browser_tabs').execute({ action: 'close', tab_id: 'tab-2' }, ctx)
    assert.equal(closed.ok, true)
    // 点击元素带重试参数
    const clicked = await byName.get('browser_click').execute({ ref: 'e1', retry_ms: 300 }, ctx)
    assert.equal(clicked.ok, true)
    // 坐标点击走 clickAt
    const clickAt = await byName.get('browser_click').execute({ x: 60, y: 40 }, ctx)
    assert.equal(clickAt.ok, true)
    // 点击参数缺失返回错误
    assert.equal((await byName.get('browser_click').execute({}, ctx)).ok, false)
    // 输入带重试参数
    const typed = await byName.get('browser_type').execute({ ref: 'e2', text: '你好', submit: true, retry_ms: 400 }, ctx)
    assert.equal(typed.ok, true)
    // 复杂表单
    const formed = await byName.get('browser_form').execute(
      {
        fields: [
          { ref: 'e1', value: '张三' },
          { ref: 'e2', selected: ['北京', '上海'] },
          { ref: 'e3', checked: true },
          { ref: 'e4', submit: true }
        ],
        submit: true,
        wait_ms: 100
      },
      ctx
    )
    assert.equal(formed.ok, true)
    // 表单空数组报错
    assert.equal((await byName.get('browser_form').execute({ fields: [] }, ctx)).ok, false)
    // 上传工作区文件
    const uploaded = await byName.get('browser_upload').execute({ ref: 'e5', paths: ['docs/upload.txt'] }, ctx)
    assert.equal(uploaded.ok, true)
    assert.equal(uploaded.uploaded_count, 1)
    // 上传不存在文件报错
    assert.equal((await byName.get('browser_upload').execute({ ref: 'e5', paths: ['docs/missing.txt'] }, ctx)).ok, false)
    // 上传路径穿越报错
    assert.equal((await byName.get('browser_upload').execute({ ref: 'e5', paths: ['../outside.txt'] }, ctx)).ok, false)
    // 截图保存到工作区并返回视觉定位
    const shot = await byName.get('browser_screenshot').execute({ path: 'shots/page.png', full_page: true }, ctx)
    assert.equal(shot.ok, true)
    assert.equal(shot.path, 'shots/page.png')
    assert.equal(shot.width, 640)
    assert.equal(shot.full_page, true)
    assert.deepEqual(shot.elements[0].center, { x: 60, y: 40 })
    assert.ok(existsSync(join(root, 'shots', 'page.png')))
    // 阶段 21R：原图直存保留服务端原始字节并落到默认 images 目录
    const savedOriginal = await byName.get('browser_save_image').execute({ url: 'https://example.com/photos/campus.jpg' }, ctx)
    assert.equal(savedOriginal.ok, true)
    assert.equal(savedOriginal.path, 'images/campus.jpg')
    assert.equal(savedOriginal.mime, 'image/jpeg')
    // 原图保存结果显式声明 artifacts 产物契约，供 harness 登记并内联展示
    assert.deepEqual(savedOriginal.artifacts, ['images/campus.jpg'])
    assert.deepEqual(new Uint8Array(readFileSync(join(root, 'images', 'campus.jpg'))), originalImageBytes)
    // 同址再次保存自动追加序号，不覆盖已有原图
    const savedDuplicate = await byName.get('browser_save_image').execute({ url: 'https://example.com/photos/campus.jpg' }, ctx)
    assert.equal(savedDuplicate.ok, true)
    assert.equal(savedDuplicate.path, 'images/campus (1).jpg')
    // 显式指定工作区路径时按指定路径保存
    const savedCustom = await byName.get('browser_save_image').execute(
      { url: 'https://example.com/photos/site.jpg', path: 'custom/site-original.jpg' },
      ctx
    )
    assert.equal(savedCustom.ok, true)
    assert.equal(savedCustom.path, 'custom/site-original.jpg')
    // 自定义路径同样通过 artifacts 契约登记为产物
    assert.deepEqual(savedCustom.artifacts, ['custom/site-original.jpg'])
    assert.ok(existsSync(join(root, 'custom', 'site-original.jpg')))
    // 非图片地址返回可读错误，不落盘
    const savedBad = await byName.get('browser_save_image').execute({ url: 'https://example.com/not-image' }, ctx)
    assert.equal(savedBad.ok, false)
    // 缺少 url 参数直接报错
    assert.equal((await byName.get('browser_save_image').execute({}, ctx)).ok, false)
    // 越界路径拒绝写入
    const savedEscape = await byName.get('browser_save_image').execute(
      { url: 'https://example.com/photos/a.jpg', path: '../outside.jpg' },
      ctx
    )
    assert.equal(savedEscape.ok, false)
    assert.equal(readFileSync(join(root, 'shots', 'page.png')).length, 8)
    // 默认截图路径写入 .browser/screenshots
    const defaultShot = await byName.get('browser_screenshot').execute({}, ctx)
    assert.equal(defaultShot.ok, true)
    assert.ok(defaultShot.path.startsWith('.browser/screenshots/'))
    assert.ok(existsSync(defaultShot.absolute_path))
    // 截图不能写入受保护路径
    assert.equal((await byName.get('browser_screenshot').execute({ path: '.env' }, ctx)).ok, false)
    // 等待条件成功
    const waited = await byName.get('browser_wait').execute({ text: '加载完成', network_idle: true, timeout_ms: 1000 }, ctx)
    assert.equal(waited.ok, true)
    assert.equal(waited.matched, true)
    // 无等待条件报错
    assert.equal((await byName.get('browser_wait').execute({}, ctx)).ok, false)
    // 网络日志过滤失败请求
    const failedLog = await byName.get('browser_network_log').execute({ only_failed: true }, ctx)
    assert.equal(failedLog.ok, true)
    assert.equal(failedLog.total, 1)
    assert.equal(failedLog.entries[0].status, 500)
    // 网络日志读取后清空
    const cleared = await byName.get('browser_network_log').execute({ filter_url: '/api/', clear: true }, ctx)
    assert.equal(cleared.ok, true)
    assert.equal(cleared.total, 2)
    // 弹窗列表
    const dialogList = await byName.get('browser_dialog').execute({ action: 'list' }, ctx)
    assert.equal(dialogList.ok, true)
    assert.equal(dialogList.dialogs.length, 1)
    // 接受弹窗并带 prompt 文本
    const dialogAccept = await byName.get('browser_dialog').execute({ action: 'accept', prompt_text: '确认' }, ctx)
    assert.equal(dialogAccept.ok, true)
    assert.equal(dialogAccept.dialog.accepted, true)
    // 下载记录列表
    assert.equal((await byName.get('browser_downloads').execute({}, ctx)).downloads.length, 1)
    // 等待下载完成
    const downloadWait = await byName.get('browser_downloads').execute({ wait: true, download_id: 'dl-1' }, ctx)
    assert.equal(downloadWait.ok, true)
    assert.equal(downloadWait.download.state, 'completed')
    // 关闭全部
    assert.equal((await byName.get('browser_close').execute({}, ctx)).ok, true)
    // 校验关键调用参数
    assert.ok(calls.some((call) => call[0] === 'newTab' && call[1] === 'https://example.com/tab2'))
    assert.ok(calls.some((call) => call[0] === 'click' && call[1] === 'e1' && call[3] === 300))
    assert.ok(calls.some((call) => call[0] === 'clickAt' && call[1] === 60 && call[2] === 40))
    assert.ok(calls.some((call) => call[0] === 'type' && call[1] === 'e2' && call[2] === '你好' && call[3] === true && call[4] === 400))
    assert.ok(calls.some((call) => call[0] === 'formFill' && call[1].length === 4 && call[2].submit === true))
    const uploadCall = calls.find((call) => call[0] === 'upload')
    assert.ok(uploadCall && uploadCall[2][0] === join(root, 'docs', 'upload.txt'))
    assert.ok(calls.some((call) => call[0] === 'screenshot' && call[1] === true))
    assert.ok(calls.some((call) => call[0] === 'wait' && call[1].networkIdle === true))
    assert.ok(calls.some((call) => call[0] === 'handleDialog' && call[1] === undefined && call[2] === true && call[3] === '确认'))
    assert.ok(calls.some((call) => call[0] === 'clearNetworkLog'))
    assert.ok(calls.some((call) => call[0] === 'waitForDownload' && call[1] === 'dl-1'))
  } finally {
    // 清理临时工作区
    rmSync(root, { recursive: true, force: true })
  }
})

test('浏览器权限门控：表单/上传/截图/弹窗确认、工作区越界与受保护路径', async () => {
  // 临时工作区
  const root = mkdtempSync(join(tmpdir(), 'fang-browser-gate-'))
  try {
    // 创建沙盒
    const { sandbox } = createSandbox(root)
    // 高级假驱动
    const { driver } = createAdvancedDriver()
    // 创建工具集
    const tools = createBrowserTools({ driver, sandbox })
    // 按名称索引
    const byName = new Map(tools.map((item) => [item.name, item]))
    // 按需确认门控
    const gate = new DefaultPermissionGate({ sandbox, mode: 'on_demand' })
    // 表单需要确认
    assert.equal((await gate.check(byName.get('browser_form'), { fields: [{ ref: 'e1', value: 'x' }] }, 'c1')).requiresConfirmation, true)
    // 弹窗列表只读无需确认
    assert.equal((await gate.check(byName.get('browser_dialog'), { action: 'list' }, 'c2')).requiresConfirmation, false)
    // 接受弹窗需要确认
    assert.equal((await gate.check(byName.get('browser_dialog'), { action: 'accept' }, 'c3')).requiresConfirmation, true)
    // 截图写入工作区内需要确认
    assert.equal((await gate.check(byName.get('browser_screenshot'), { path: 'shots/a.png' }, 'c4')).requiresConfirmation, true)
    // 截图写受保护 .env 直接拒绝
    const protectedShot = await gate.check(byName.get('browser_screenshot'), { path: '.env' }, 'c5')
    assert.equal(protectedShot.allowed, false)
    assert.match(protectedShot.reason || '', /受保护|\.env/)
    // 上传工作区内文件需要确认
    assert.equal((await gate.check(byName.get('browser_upload'), { paths: ['docs/a.txt'] }, 'c6')).requiresConfirmation, true)
    // 上传工作区外文件走越界授权
    const outside = await gate.check(byName.get('browser_upload'), { paths: ['../outside.txt'] }, 'c7')
    assert.equal(outside.allowed, true)
    assert.equal(outside.requiresConfirmation, true)
    assert.equal(outside.kind, 'workspace')
    assert.ok((outside.targetPaths || []).some((item) => item.endsWith('outside.txt')))
    // 全部允许模式表单自动放行
    const allowAll = new DefaultPermissionGate({ sandbox, mode: 'allow_all' })
    assert.equal((await allowAll.check(byName.get('browser_form'), { fields: [{ ref: 'e1', value: 'x' }] }, 'c8')).requiresConfirmation, false)
  } finally {
    // 清理临时目录
    rmSync(root, { recursive: true, force: true })
  }
})