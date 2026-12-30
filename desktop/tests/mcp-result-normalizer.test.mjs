/**
 * MCP 工具结果标准化与产物通道离线回归测试（node:test，不调用任何模型与外部 MCP 服务）。
 * 覆盖：content 多类型块（text/image/resource_link/resource）解析、structuredContent 保留、
 * 图片 base64 落盘工作区并受数量上限约束、resource_link 工作区本地文件登记与外部链接忽略、路径穿越拦截。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import Module, { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// 测试编译产物根目录
const testDir = dirname(fileURLToPath(import.meta.url))
const buildRoot = join(testDir, '../node_modules/.cache/agent-test-build')
// 映射 @shared/* 别名到编译产物，兼容共享模块导入
const originalResolveFilename = Module._resolveFilename
Module._resolveFilename = function resolveWithSharedAlias(request, parent, isMain, options) {
  // 共享别名直接映射到编译后的 shared 目录
  if (typeof request === 'string' && request.startsWith('@shared/')) {
    // 拼接编译产物路径并交给默认解析
    return join(buildRoot, 'shared', `${request.slice('@shared/'.length)}.js`)
  }
  // 其余模块走默认解析
  return originalResolveFilename.call(this, request, parent, isMain, options)
}
// 复用 require 加载编译后的主进程纯函数模块
const require = createRequire(import.meta.url)
// 结果标准化与产物解析模块
const { normalizeMcpResult, resolveMcpArtifacts, buildMcpModelPayloadText } = require(join(buildRoot, 'main/mcp/result-normalizer.js'))
// 不可信边界包装器，用于验证模型可见文本仍可被统一塑形
const { wrapUntrustedContent } = require(join(buildRoot, 'main/agent/security/untrusted-content.js'))
// 共享运行时上限，断言数量上限与配置一致
const { AGENT_RUNTIME_LIMITS } = require(join(buildRoot, 'shared/agent-runtime-limits.js'))

test('MCP 结果标准化：保留 structuredContent、图片块、资源链接块与内嵌资源文本', () => {
  // 构造同时包含 text / image / resource_link / resource 与 structuredContent 的 SDK 返回
  const normalized = normalizeMcpResult({
    content: [
      { type: 'text', text: '查询成功' },
      { type: 'image', data: Buffer.from('png-bytes').toString('base64'), mimeType: 'image/png' },
      { type: 'image', data: Buffer.from('jpeg-bytes').toString('base64') },
      { type: 'resource_link', uri: 'file:///workspace/report.pdf', name: '报告', mimeType: 'application/pdf' },
      { type: 'resource', resource: { uri: 'memory://note', text: '内嵌文本' } }
    ],
    structuredContent: { count: 3, rows: [{ id: 1 }] }
  })
  // structuredContent 作为主载荷优先返回
  assert.deepEqual(normalized.data, { count: 3, rows: [{ id: 1 }] })
  // 图片块两条：缺省 MIME 按 image/png 补齐
  assert.equal(normalized.media.length, 2)
  assert.equal(normalized.media[0].mimeType, 'image/png')
  assert.equal(normalized.media[1].mimeType, 'image/png')
  // 资源链接块保留 URI 与名称
  assert.equal(normalized.resourceLinks.length, 1)
  assert.equal(normalized.resourceLinks[0].uri, 'file:///workspace/report.pdf')
  assert.equal(normalized.resourceLinks[0].name, '报告')
  // 文本块与内嵌资源文本都进入 texts
  assert.deepEqual(normalized.texts, ['查询成功', '内嵌文本'])
})

test('MCP 结果标准化：无 structuredContent 时优先文本拼接，仅有图片时返回摘要而非 base64', () => {
  // 仅文本块
  const textOnly = normalizeMcpResult({ content: [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }] })
  // 文本拼接为主载荷
  assert.equal(textOnly.data, '第一段\n第二段')
  // 仅图片块
  const imageOnly = normalizeMcpResult({ content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }] })
  // 返回可读摘要，不能把 base64 塞进上下文
  assert.ok(typeof imageOnly.data === 'string' && imageOnly.data.includes('1 张图片'))
  assert.ok(!imageOnly.data.includes('AAAA'))
})

test('MCP 产物落盘：图片写入工作区 mcp-media 目录，resource_link 本地文件登记，外部链接与穿越忽略', () => {
  // 临时工作区
  const workspace = mkdtempSync(join(tmpdir(), 'fang-agent-mcp-media-'))
  // 工作区外的目录，用于验证外部路径不被登记
  const outsideDir = mkdtempSync(join(tmpdir(), 'fang-agent-mcp-outside-'))
  try {
    // 在工作区写入一份本地报告文件，供 resource_link 引用
    mkdirSync(join(workspace, 'reports'), { recursive: true })
    writeFileSync(join(workspace, 'reports', 'report.pdf'), 'pdf-bytes')
    // 工作区外写入一份敏感文件，resource_link 不得登记它
    writeFileSync(join(outsideDir, 'secret.txt'), 'secret')
    // 1x1 PNG 的合法 base64（带 data URL 前缀，验证前缀剥离）
    const pngBase64 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    // 执行产物解析
    const { artifactPaths } = resolveMcpArtifacts({
      // 当前工作区
      workspaceRoot: workspace,
      // 服务安全片段名
      serverSlug: 'photo_srv',
      // 固定时间戳便于断言文件名
      now: 1700000000000,
      // 两张图片
      media: [
        { type: 'image', data: pngBase64, mimeType: 'image/png' },
        { type: 'image', data: Buffer.from('gif-bytes').toString('base64'), mimeType: 'image/gif' }
      ],
      // 三个资源链接：本地 file://、外部 https、路径穿越
      resourceLinks: [
        { uri: pathToFileURL(join(workspace, 'reports', 'report.pdf')).href, name: '报告' },
        { uri: 'https://example.com/a.pdf', name: '外部' },
        { uri: `../${outsideDir.split(/[\\/]/).pop()}/secret.txt`, name: '穿越' }
      ]
    })
    // 共登记 2 张图片 + 1 个本地报告
    assert.deepEqual(artifactPaths, [
      'mcp-media/photo_srv/1700000000000-1.png',
      'mcp-media/photo_srv/1700000000000-2.gif',
      'reports/report.pdf'
    ])
    // 落盘文件真实存在且字节解码正确
    const pngPath = join(workspace, 'mcp-media/photo_srv/1700000000000-1.png')
    assert.ok(existsSync(pngPath))
    assert.equal(readFileSync(pngPath).toString('base64'), pngBase64.split(',')[1])
    // 工作区外文件没有被拷贝进媒体目录
    assert.ok(!existsSync(join(workspace, 'mcp-media', 'secret.txt')))
  } finally {
    // 清理临时目录
    rmSync(workspace, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  }
})

test('MCP 产物落盘：单次图片数量受集中配置上限约束', () => {
  // 临时工作区
  const workspace = mkdtempSync(join(tmpdir(), 'fang-agent-mcp-limit-'))
  try {
    // 构造超过上限的图片块
    const media = Array.from({ length: AGENT_RUNTIME_LIMITS.mcpMediaMaxItemsPerCall + 3 }, () => ({
      type: 'image',
      data: Buffer.from('img').toString('base64'),
      mimeType: 'image/webp'
    }))
    // 执行解析
    const { artifactPaths } = resolveMcpArtifacts({ workspaceRoot: workspace, serverSlug: 'srv', media, now: 42 })
    // 最多只登记配置上限数量
    assert.equal(artifactPaths.length, AGENT_RUNTIME_LIMITS.mcpMediaMaxItemsPerCall)
    // 扩展名为 webp
    assert.ok(artifactPaths[0].endsWith('.webp'))
  } finally {
    // 清理临时目录
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('MCP 模型载荷：结构化对象合并 _artifacts/_resourceLinks 为紧凑 JSON，文本载荷追加说明行', () => {
  // 结构化对象 + 图片产物 + 外部资源链接
  const structuredText = buildMcpModelPayloadText(
    { count: 2, items: [{ name: '房源A' }] },
    ['mcp-media/srv/1-1.png'],
    [{ uri: 'https://example.com/a', name: '外部资源' }]
  )
  // 必须是单行紧凑 JSON（无 pretty 缩进换行）
  assert.ok(!structuredText.includes('\n'))
  // 可解析且保留原字段与内部元信息
  const parsed = JSON.parse(structuredText)
  assert.equal(parsed.count, 2)
  assert.deepEqual(parsed._artifacts, ['mcp-media/srv/1-1.png'])
  assert.equal(parsed._resourceLinks[0].uri, 'https://example.com/a')
  // 文本 JSON 载荷（text 块里是 JSON 字符串）同样合并内部元信息
  const jsonTextPayload = buildMcpModelPayloadText('{"count":2}', ['mcp-media/srv/2-1.png'], [])
  // 解析结果包含 _artifacts
  assert.deepEqual(JSON.parse(jsonTextPayload)._artifacts, ['mcp-media/srv/2-1.png'])
  // 普通文本载荷：保留原文并追加图片产物说明行
  const plainText = buildMcpModelPayloadText('已完成查询', ['mcp-media/srv/3-1.jpg'], [])
  // 原文与说明都保留
  assert.ok(plainText.startsWith('已完成查询'))
  assert.ok(plainText.includes('mcp-media/srv/3-1.jpg'))
  // 包装为不可信边界后仍保留内部 JSON 与产物字段
  const wrapped = wrapUntrustedContent('mcp_tool_result', '相册服务/search_photo', structuredText)
  // 存在不可信边界与产物字段
  assert.ok(wrapped.includes('<untrusted_content'))
  assert.ok(wrapped.includes('_artifacts'))
})