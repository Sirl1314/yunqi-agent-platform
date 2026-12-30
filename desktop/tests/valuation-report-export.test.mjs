/**
 * 估价报告自动导出（纯函数）单元测试：
 * - isValuationReportTool 识别 MCP 命名空间工具名；
 * - extractValuationReport 从 MCP 不可信包装结果中解析 report.markdown / report.structured / reportNo；
 * - buildValuationReportHtml 渲染标题、封面信息框、表格、列表、代码块并转义 HTML；
 * - buildReportBaseName 生成安全文件名；
 * - extractArtifactRefs 从报告工具结果的 data.artifacts 提取 PDF / Markdown 产物引用。
 * 仅使用纯函数，不访问网络、不调用 Electron、不落盘。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 创建 CommonJS 加载器
const require = createRequire(import.meta.url)
// 测试构建目录
const buildRoot = '../node_modules/.cache/agent-test-build'
// 估价报告导出纯函数
const {
  isValuationReportTool,
  extractValuationReport,
  buildValuationReportHtml,
  buildReportBaseName,
  sanitizeReportFilePart
} = require(`${buildRoot}/shared/valuation-report-export.js`)
// 产物引用提取
const { extractArtifactRefs } = require(`${buildRoot}/shared/artifact-refs.js`)
// 不可信内容包装器（与桌面端 MCP 工具结果保持一致）
const { wrapUntrustedContent } = require(`${buildRoot}/main/agent/security/untrusted-content.js`)

/** 构造与桌面端 MCP 成功结果一致的包装对象。 */
function makeMcpResult() {
  // 与 yunqi_mcp ok(summary, data) 的 structuredContent 一致
  const structured = {
    status: 'ok',
    summary: '估价报告已生成并归档',
    data: {
      resolved: true,
      schemaVersion: 'valuation-report/2.0',
      report: {
        schemaVersion: 'valuation-report/2.0',
        markdown: '# 房地产估价报告\n\n> **报告编号**：YQ-20261227-SHENZHEN003293-F\n\n## 一、致估价委托人函\n\n正文内容\n',
        structured: { meta: { reportNo: 'YQ-20261227-SHENZHEN003293-F', projectName: '新世界四季御园' } }
      },
      missing: [],
      warnings: [],
      archive: { reportNo: 'YQ-20261227-SHENZHEN003293-F' }
    }
  }
  // 模拟 mcp-tools.ts 中的包装
  const content = wrapUntrustedContent('mcp_tool_result', '云栖房产估价报告/generate_valuation_report', structured)
  // 模拟 loop.ts 中工具执行返回结构
  return { ok: true, data: { untrusted: true, source: '云栖房产估价报告/generate_valuation_report', content } }
}

test('isValuationReportTool 识别 MCP 命名空间与裸工具名', () => {
  // MCP 暴露名
  assert.equal(isValuationReportTool('mcp__yunqi_report__generate_valuation_report'), true)
  // 裸工具名
  assert.equal(isValuationReportTool('generate_valuation_report'), true)
  // originalName 优先
  assert.equal(isValuationReportTool('mcp__x__report', 'generate_valuation_report'), true)
  // 其他工具不命中
  assert.equal(isValuationReportTool('mcp__yunqi_valuation__render_valuation_report'), false)
  assert.equal(isValuationReportTool('file_write'), false)
})

test('extractValuationReport 解析包装后的报告正文与元数据', () => {
  const parsed = extractValuationReport(makeMcpResult())
  assert.ok(parsed)
  assert.equal(parsed.reportNo, 'YQ-20261227-SHENZHEN003293-F')
  assert.equal(parsed.projectName, '新世界四季御园')
  assert.match(parsed.markdown, /^# 房地产估价报告/)
  // 失败结果与无关结果返回 null
  assert.equal(extractValuationReport({ ok: false, data: {} }), null)
  assert.equal(extractValuationReport({ ok: true, data: { content: '不是JSON' } }), null)
  assert.equal(extractValuationReport(null), null)
})

test('buildValuationReportHtml 渲染主要 Markdown 结构并转义 HTML', () => {
  const md = [
    '# 房地产估价报告',
    '',
    '> **报告编号**：YQ-001',
    '> **估价机构**：云栖信息技术有限公司',
    '',
    '## 一、致估价委托人函',
    '',
    '正文含 <script> 标签与 **粗体**。',
    '',
    '| 列A | 列B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '- 列表项一',
    '- 列表项二',
    '',
    '1. 有序一',
    '',
    '```text',
    '审核记录 <x>',
    '```',
    '',
    '*结尾注释*'
  ].join('\n')
  const html = buildValuationReportHtml(md)
  // 标题与封面框
  assert.match(html, /<h1>房地产估价报告<\/h1>/)
  assert.match(html, /<div class="meta">[\s\S]*<strong>报告编号<\/strong>：YQ-001/)
  assert.match(html, /<h2>一、致估价委托人函<\/h2>/)
  // HTML 转义与粗体
  assert.match(html, /&lt;script&gt;/)
  assert.match(html, /<strong>粗体<\/strong>/)
  // 表格 / 列表 / 代码块 / 注释段落
  assert.match(html, /<table class="data">[\s\S]*<th>列A<\/th>/)
  assert.match(html, /<ul>[\s\S]*<li>列表项一<\/li>/)
  assert.match(html, /<ol>[\s\S]*<li>有序一<\/li>/)
  assert.match(html, /<pre class="audit">审核记录 &lt;x&gt;<\/pre>/)
  assert.match(html, /<p class="note"><em>结尾注释<\/em><\/p>/)
})

test('文件名清洗与报告基础名', () => {
  assert.equal(sanitizeReportFilePart('YQ/2026:12*27?'), 'YQ_2026_12_27')
  const base = buildReportBaseName({ reportNo: 'YQ-20261227-SHENZHEN003293-F', projectName: '新世界四季御园', markdown: '#', structured: null })
  assert.equal(base, '估价报告_YQ-20261227-SHENZHEN003293-F')
  // 报告编号缺失退回楼盘名，仍为空用兜底
  assert.equal(buildReportBaseName({ reportNo: '', projectName: '新世界/四季御园', markdown: '#', structured: null }), '估价报告_新世界_四季御园')
  assert.equal(buildReportBaseName({ reportNo: '', projectName: '', markdown: '#', structured: null }), '估价报告_valuation-report')
})

test('extractArtifactRefs 提取报告工具结果中的 PDF 与 Markdown 产物', () => {
  const result = makeMcpResult()
  // 模拟主循环把导出文件路径挂到 data.artifacts
  result.data.artifacts = ['估价报告_YQ-20261227-SHENZHEN003293-F.pdf', '估价报告_YQ-20261227-SHENZHEN003293-F.md']
  const refs = extractArtifactRefs('mcp__yunqi_report__generate_valuation_report', result)
  assert.equal(refs.length, 2)
  assert.equal(refs[0].relativePath, '估价报告_YQ-20261227-SHENZHEN003293-F.pdf')
  assert.equal(refs[0].kind, 'pdf')
  assert.equal(refs[0].source, 'valuation_report')
  assert.equal(refs[1].kind, 'text')
  // 路径穿越被拒绝
  const bad = extractArtifactRefs('mcp__yunqi_report__generate_valuation_report', {
    ok: true,
    data: { artifacts: ['../outside.pdf'] }
  })
  assert.equal(bad.length, 0)
})