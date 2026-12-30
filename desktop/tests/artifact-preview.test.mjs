/**
 * 阶段 23：产物预览自定义协议地址与浏览器面板共享纯函数单元测试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// 创建 CommonJS 加载器
const require = createRequire(import.meta.url)
// 当前测试文件目录
const __dirname = path.dirname(fileURLToPath(import.meta.url))
// 共享纯函数测试构建目录
const buildRoot = path.join(__dirname, '..', 'node_modules', '.cache', 'agent-test-build')
const { buildArtifactPreviewUrl, parseArtifactPreviewUrl, isHtmlArtifactPath, isMarkdownArtifactPath, injectHtmlPreviewBridge, isArtifactInProgress } = require(path.join(buildRoot, 'shared', 'artifact-preview.js'))
const { createEmptyBrowserPanelState } = require(path.join(buildRoot, 'shared', 'browser-panel.js'))
const { decodeTextBuffer, decodeHttpBody, inspectTextEncodingIssue, tryRepairDoubleEncodedUtf8, countCjkChars } = require(path.join(buildRoot, 'shared', 'text-encoding.js'))

test('产物预览 URL 构造与解析可往返处理中文、空格与井号', () => {
  // 含中文、空格、井号、子目录的相对路径
  const relativePath = '报告 目录/海报 #1.html'
  // 构造带缓存版本参数的 URL
  const url = buildArtifactPreviewUrl('conv-123', relativePath, 1700000000000)
  // 必须以自定义协议与固定主机开头
  assert.ok(url.startsWith('fang-artifact://workspace/conv-123/'))
  // 解析回会话与相对路径
  const parsed = parseArtifactPreviewUrl(url)
  // 往返后必须完全一致
  assert.deepEqual(parsed, { conversationId: 'conv-123', relativePath })
  // 无缓存参数时也能正常解析
  assert.deepEqual(parseArtifactPreviewUrl(buildArtifactPreviewUrl('conv-123', 'index.html')), {
    conversationId: 'conv-123',
    relativePath: 'index.html'
  })
})

test('产物预览 URL 解析拒绝非法协议、主机与缺少路径', () => {
  // 其他协议
  assert.equal(parseArtifactPreviewUrl('https://workspace/conv/index.html'), null)
  // 其他主机名
  assert.equal(parseArtifactPreviewUrl('fang-artifact://evil/conv/index.html'), null)
  // 缺少文件路径段
  assert.equal(parseArtifactPreviewUrl('fang-artifact://workspace/conv-123'), null)
  // 非 URL 字符串
  assert.equal(parseArtifactPreviewUrl('not a url'), null)
})

test('HTML/Markdown 文件判定覆盖扩展名与查询串', () => {
  // HTML 常见扩展名
  assert.equal(isHtmlArtifactPath('index.html'), true)
  assert.equal(isHtmlArtifactPath('pages/ABOUT.HTM'), true)
  assert.equal(isHtmlArtifactPath('poster.xhtml?v=1'), true)
  assert.equal(isHtmlArtifactPath('index.HTML#top'), true)
  // 非 HTML
  assert.equal(isHtmlArtifactPath('report.md'), false)
  // Markdown 常见扩展名
  assert.equal(isMarkdownArtifactPath('README.md'), true)
  assert.equal(isMarkdownArtifactPath('docs/guide.MARKDOWN'), true)
  assert.equal(isMarkdownArtifactPath('script.mjs'), false)
})

test('空浏览器面板状态结构稳定', () => {
  // 无会话 ID 时也保持固定字段
  assert.deepEqual(createEmptyBrowserPanelState(), { conversationId: '', tabs: [], activeTabId: null })
  // 传入会话 ID 时回填
  assert.deepEqual(createEmptyBrowserPanelState('c1'), { conversationId: 'c1', tabs: [], activeTabId: null })
})

test('HTML 预览 URL 携带 preview=1 且协议注入测量桥但不重复注入', () => {
  // 预览模式地址应带 preview=1，同时保留版本参数
  const url = buildArtifactPreviewUrl('conv-1', 'poster.html', 123, true)
  // 校验查询参数同时包含版本与预览标记
  assert.ok(url.includes('v=123'))
  assert.ok(url.includes('preview=1'))
  // 解析仍返回原会话与路径
  assert.deepEqual(parseArtifactPreviewUrl(url), { conversationId: 'conv-1', relativePath: 'poster.html' })
  // 带 body 结束标签的 HTML 应插在 </body> 之前
  const injected = injectHtmlPreviewBridge('<html><body><h1>海报</h1></body></html>')
  // 测量脚标与 body 结束标签都在
  assert.ok(injected.includes('data-fang-artifact-preview-bridge'))
  assert.ok(injected.indexOf('data-fang-artifact-preview-bridge') < injected.lastIndexOf('</body>'))
  // 二次注入保持幂等
  assert.equal(injectHtmlPreviewBridge(injected), injected)
  // 片段 HTML 没有 body 结束标签时追加到末尾
  const appended = injectHtmlPreviewBridge('<div>片段</div>')
  // 仍包含桥接标记
  assert.ok(appended.includes('data-fang-artifact-preview-bridge'))
})

test('产物生成中判定只命中本轮运行中修改的生成产物', () => {
  // 本轮开始时间
  const startedAt = Date.parse('2026-12-29T05:00:00.000Z')
  // 运行中开始后修改的生成产物：生成中
  assert.equal(isArtifactInProgress({ source: 'output', modifiedAt: '2026-12-29T05:00:05.000Z' }, true, startedAt), true)
  // 运行前已存在的历史产物：不算生成中
  assert.equal(isArtifactInProgress({ source: 'output', modifiedAt: '2026-12-29T04:59:59.000Z' }, true, startedAt), false)
  // 用户上传文件：不算生成中
  assert.equal(isArtifactInProgress({ source: 'upload', modifiedAt: '2026-12-29T05:00:05.000Z' }, true, startedAt), false)
  // 任务已结束：一律不算生成中
  assert.equal(isArtifactInProgress({ source: 'output', modifiedAt: '2026-12-29T05:00:05.000Z' }, false, startedAt), false)
  // 缺少运行开始时间或条目时安全返回 false
  assert.equal(isArtifactInProgress({ source: 'output', modifiedAt: '2026-12-29T05:00:05.000Z' }, true, 0), false)
  assert.equal(isArtifactInProgress(null, true, startedAt), false)
})

test('双重编码乱码可无损还原为正常中文，正常 UTF-8 文本不受影响', () => {
  // 正常 UTF-8 中文样本
  const original = '<title>影像知行-湖北大学知行学院</title>'
  // 模拟事故链路：UTF-8 字节按 Latin-1 错读后再按 UTF-8 保存
  const mojibake = Buffer.from(original, 'utf8').toString('latin1')
  // 还原结果必须与原文完全一致
  assert.equal(tryRepairDoubleEncodedUtf8(mojibake), original)
  // 含 BOM 的双重编码样本：解码后先去 BOM 再还原
  const doubleBomBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(mojibake, 'utf8')])
  // 解码结果应自动标记已修复并给出提示
  const decoded = decodeTextBuffer(new Uint8Array(doubleBomBytes))
  assert.equal(decoded.repaired, true)
  assert.equal(decoded.text, original)
  assert.ok(decoded.notice && decoded.notice.includes('双重编码'))
  // 正常中文文本不应误触发修复
  assert.equal(tryRepairDoubleEncodedUtf8(original), null)
  assert.ok(countCjkChars(original) > 10)
})

test('GBK 与 GB18030 网页字节可按 meta 声明与响应头正确解码', () => {
  // 「中文」的 GBK 字节：D6 D0 CE C4
  const gbkHtmlBytes = new Uint8Array([
    ...Buffer.from('<html><head><meta charset="gbk"><title>', 'ascii'),
    0xd6, 0xd0, 0xce, 0xc4,
    ...Buffer.from('</title></head><body>ok</body></html>', 'ascii')
  ])
  // 无外部声明时通过 meta 嗅探出 GBK 并正常解码
  const sniffed = decodeTextBuffer(gbkHtmlBytes)
  assert.equal(sniffed.encoding, 'gb18030')
  assert.equal(sniffed.text.includes('中文'), true)
  // HTTP 响应头声明 charset=gbk 时同样正确解码
  const viaHeader = decodeHttpBody(gbkHtmlBytes, 'text/html; charset=gbk')
  assert.equal(viaHeader.text.includes('中文'), true)
  // 落盘质检：双重编码文本会被识别为异常
  const badBytes = new Uint8Array(Buffer.from(Buffer.from('影像知行', 'utf8').toString('latin1'), 'utf8'))
  assert.ok(inspectTextEncodingIssue(badBytes)?.includes('双重编码'))
  // 正常的 UTF-8 文件不报异常
  assert.equal(inspectTextEncodingIssue(new Uint8Array(Buffer.from('影像知行', 'utf8'))), null)
})