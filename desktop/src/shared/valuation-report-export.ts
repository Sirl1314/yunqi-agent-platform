/**
 * 估价报告自动导出（纯函数部分）：
 * - 识别 MCP 工具 generate_valuation_report 成功结果中的报告正文（Markdown）与元数据；
 * - 把报告 Markdown 渲染为 A4 版式 HTML（样式沿用 F:\房产saas系统\output\build_report_pdf.py）；
 * - 生成安全的产物文件名，保证落在会话工作区且跨平台合法；
 * - 这里不访问 Electron 与磁盘，方便单元测试；写文件与 PDF 渲染见 main/agent/valuation-report-export.ts。
 */

/** 从工具结果解析出的估价报告正文与元数据。 */
export interface ParsedValuationReport {
  /** 报告编号（用于产物文件名） */
  reportNo: string
  /** 楼盘名称 */
  projectName: string
  /** 报告 Markdown 正文 */
  markdown: string
  /** 结构化报告对象（valuation-report/2.0） */
  structured: Record<string, unknown> | null
}

/** 安全取对象。 */
function asRecord(value: unknown): Record<string, unknown> | null {
  // 只接受非数组普通对象
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/** 安全取字符串。 */
function asString(value: unknown): string {
  // 非字符串返回空串
  return typeof value === 'string' ? value : ''
}

/**
 * 判断当前工具是否为生成正式估价报告的 MCP 工具。
 * 桌面端 MCP 工具名形如 mcp__<server>__generate_valuation_report，同时兼容原始名判断。
 */
export function isValuationReportTool(toolName: string, originalName?: string): boolean {
  // 有原始工具名时以其为准（最准确）
  if (originalName) return originalName === 'generate_valuation_report'
  // 没有原始名时按统一命名规则判断
  const normalized = String(toolName || '').toLowerCase()
  // 兼容不带前缀的裸名与 MCP 命名空间前缀
  return normalized === 'generate_valuation_report' || normalized.endsWith('__generate_valuation_report')
}

/**
 * 从 MCP 工具结果中解析估价报告：
 * 结果形态为 { ok: true, data: { untrusted: true, source, content: '...<untrusted_content>JSON</untrusted_content>' } }，
 * 内部 JSON 为 ok(summary, data) 的 structuredContent：{ status:'ok', summary, data:{ report:{ markdown, structured }, archive } }。
 * 解析不到合法报告正文返回 null，不抛异常。
 */
export function extractValuationReport(resultValue: unknown): ParsedValuationReport | null {
  // 失败结果不导出
  const record = asRecord(resultValue)
  // 非对象或明确失败直接返回空
  if (!record || record.ok === false) return null
  // 取 data 包装层
  const data = asRecord(record.data)
  // 读取不可信内容包装文本
  const content = asString(data?.content)
  // 没有包装文本时尝试直接把 data 当结构化结果（便于单测与兼容其他来源）
  let payload: Record<string, unknown> | null = null
  if (content) {
    // 提取 <untrusted_content ...> 内部正文；要求带 source 属性，避免误匹配前导说明里的同名占位文本
    const matched = content.match(/<untrusted_content\b[^>]*\bsource="[^"]*"[^>]*>([\s\S]*?)<\/untrusted_content>/i)
    // 未命中包装边界时退回整段文本
    const body = (matched ? matched[1] : content).replace(/&lt;\/untrusted_content&gt;/gi, '</untrusted_content>').trim()
    // 尝试解析为 JSON
    try {
      payload = asRecord(JSON.parse(body))
    } catch {
      // 非 JSON 文本不视为估价报告结果
      payload = null
    }
  } else {
    // 兼容调用方直接传入 structuredContent 的情况
    payload = asRecord(record)
  }
  // 仍无结果返回空
  if (!payload) return null
  // structuredContent 外层 data 字段
  const inner = asRecord(payload.data) ?? payload
  // report 对象（含 markdown 与 structured）
  const report = asRecord(inner.report) ?? inner
  // 提取 Markdown 正文
  const markdown = asString(report.markdown)
  // 正文为空说明不是正式报告结果
  if (!markdown.trim()) return null
  // 结构化报告
  const structured = asRecord(report.structured)
  // 结构化 meta 用于取编号与楼盘名
  const meta = asRecord(structured?.meta)
  // 归档信息用于取最终报告编号（含冲突追加序号）
  const archive = asRecord(inner.archive)
  // 报告编号优先级：归档编号 > 结构化 meta > 兜底
  const reportNo = asString(archive?.reportNo) || asString(meta?.reportNo) || `valuation-report-${Date.now()}`
  // 楼盘名称
  const projectName = asString(meta?.projectName)
  // 返回解析结果
  return { reportNo, projectName, markdown, structured }
}

/** 把文本转义为安全 HTML。 */
function escapeHtml(text: string): string {
  // 仅转义 & < >，保留引号便于中文排版
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** 行内 Markdown 转 HTML（粗体、行内代码、斜体）。 */
function inlineMarkdown(text: string): string {
  // 先转义 HTML 特殊字符
  let t = escapeHtml(text)
  // 粗体
  t = t.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  // 行内代码
  t = t.replace(/`([^`]+)`/g, '<code>$1</code>')
  // 斜体（不使用 lookbehind 关键字冲突，简单写法即可）
  t = t.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>')
  // 返回结果
  return t
}

/** A4 估价报告打印样式（与 SaaS 侧样例 PDF 版式保持一致）。 */
const REPORT_CSS = `
@page { size: A4; margin: 19mm 17mm 18mm 17mm; }
* { box-sizing: border-box; }
body { font-family: "SimSun", "Songti SC", "STSong", serif; font-size: 10.5pt; line-height: 1.85; color: #1a1a1a; margin: 0; }
h1 { font-family: "Microsoft YaHei", "SimHei", sans-serif; font-size: 26pt; font-weight: 700; letter-spacing: 8px; text-align: center; margin: 30mm 0 12mm; color: #16293f; }
h2 { font-family: "Microsoft YaHei", "SimHei", sans-serif; font-size: 15pt; font-weight: 700; color: #16293f; margin: 0 0 5mm; padding-bottom: 2mm; border-bottom: 2.2px solid #16293f; page-break-before: always; }
h3 { font-family: "Microsoft YaHei", "SimHei", sans-serif; font-size: 12pt; font-weight: 700; margin: 5mm 0 1.8mm; color: #1f3b57; }
h4 { font-family: "Microsoft YaHei", "SimHei", sans-serif; font-size: 10.8pt; font-weight: 700; margin: 3.5mm 0 1.2mm; color: #1f3b57; }
p { margin: 1.4mm 0; text-align: justify; text-indent: 2em; }
p.note { text-indent: 0; text-align: center; font-size: 9pt; color: #555; margin-top: 4mm; }
.meta { border: 1.4px solid #16293f; padding: 8mm 10mm; margin: 8mm 14mm 4mm; font-size: 10.5pt; line-height: 2.1; page-break-inside: avoid; }
.meta p { text-indent: 0; text-align: left; margin: 0; }
.meta strong { font-family: "Microsoft YaHei", "SimHei", sans-serif; }
ul, ol { margin: 1.4mm 0 1.6mm 0; padding-left: 7mm; }
li { margin: 0.8mm 0; text-align: justify; }
table.data { width: 100%; border-collapse: collapse; margin: 2.5mm 0 3mm; font-size: 8.6pt; line-height: 1.5; }
table.data th, table.data td { border: 0.8px solid #5a5a5a; padding: 1.5mm 1.8mm; text-align: center; vertical-align: middle; word-break: break-all; }
table.data th { background: #e9eef3; font-family: "Microsoft YaHei", "SimHei", sans-serif; font-weight: 700; }
table.data tr { page-break-inside: avoid; }
pre.audit { font-family: Consolas, "Courier New", monospace; font-size: 8.4pt; background: #f6f6f6; border: 0.8px solid #bbb; padding: 3mm; white-space: pre-wrap; line-height: 1.6; }
em { font-style: normal; }
code { font-family: Consolas, monospace; font-size: 9pt; background: #f2f2f2; padding: 0 1mm; }
`

/** 把估价报告 Markdown 转成可直接加载打印的完整 HTML（A4 版式）。 */
export function buildValuationReportHtml(markdown: string): string {
  // 按行拆分 Markdown
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n')
  // 输出 HTML 片段
  const out: string[] = []
  // 当前行号
  let i = 0
  // 总行数
  const n = lines.length
  while (i < n) {
    // 当前行
    const line = lines[i]
    // 代码块（审核记录）
    if (line.startsWith('```')) {
      // 跳过开头的 ``` 行
      i += 1
      // 收集代码块内容
      const buf: string[] = []
      // 直到遇到闭合 ``` 或文件结束
      while (i < n && !lines[i].startsWith('```')) {
        // 转义后加入缓冲区
        buf.push(escapeHtml(lines[i]))
        // 行号递增
        i += 1
      }
      // 跳过闭合 ``` 行
      i += 1
      // 输出预格式化块
      out.push(`<pre class="audit">${buf.join('\n')}</pre>`)
      // 继续下一段
      continue
    }
    // 空行跳过
    if (!line.trim()) {
      // 行号递增
      i += 1
      // 继续
      continue
    }
    // 标题（# ~ ####）
    const heading = line.match(/^(#{1,4})\s+(.*)$/)
    if (heading) {
      // 标题级别
      const level = heading[1].length
      // 输出标题
      out.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`)
      // 行号递增
      i += 1
      // 继续
      continue
    }
    // 分隔线不输出
    if (/^\s*---+\s*$/.test(line)) {
      // 行号递增
      i += 1
      // 继续
      continue
    }
    // 引用块（封面信息）
    if (line.startsWith('>')) {
      // 收集连续引用行
      const buf: string[] = []
      // 连续读取
      while (i < n && lines[i].startsWith('>')) {
        // 去掉引用符号并修整空白
        const txt = lines[i].slice(1).trim()
        // 非空才加入
        if (txt) buf.push(txt)
        // 行号递增
        i += 1
      }
      // 输出封面信息框
      out.push('<div class="meta">')
      // 逐行输出封面字段
      for (const b of buf) out.push(`<p>${inlineMarkdown(b)}</p>`)
      // 闭合信息框
      out.push('</div>')
      // 继续
      continue
    }
    // 表格（当前行是表头，下一行是 |---|---| 分隔）
    if (line.startsWith('|') && i + 1 < n && /^\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      // 解析表头单元格
      const header = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
      // 跳过分隔行
      i += 2
      // 收集表格数据行
      const rows: string[][] = []
      // 连续读取 | 开头的行
      while (i < n && lines[i].startsWith('|')) {
        // 解析当前行单元格
        rows.push(lines[i].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim()))
        // 行号递增
        i += 1
      }
      // 输出表格
      out.push('<table class="data">')
      // 表头
      out.push('<thead><tr>' + header.map((c) => `<th>${inlineMarkdown(c)}</th>`).join('') + '</tr></thead>')
      // 表体
      out.push('<tbody>')
      // 逐行输出
      for (const r of rows) {
        out.push('<tr>' + r.map((c) => `<td>${inlineMarkdown(c)}</td>`).join('') + '</tr>')
      }
      // 闭合表格
      out.push('</tbody></table>')
      // 继续
      continue
    }
    // 无序列表
    if (line.startsWith('- ')) {
      // 列表开始
      out.push('<ul>')
      // 连续读取列表项
      while (i < n && lines[i].startsWith('- ')) {
        // 输出列表项
        out.push(`<li>${inlineMarkdown(lines[i].slice(2).trim())}</li>`)
        // 行号递增
        i += 1
      }
      // 列表结束
      out.push('</ul>')
      // 继续
      continue
    }
    // 有序列表
    if (/^\d+\.\s/.test(line)) {
      // 列表开始
      out.push('<ol>')
      // 连续读取编号项
      while (i < n && /^\d+\.\s/.test(lines[i])) {
        // 去掉编号后输出列表项
        out.push(`<li>${inlineMarkdown(lines[i].replace(/^\d+\.\s*/, ''))}</li>`)
        // 行号递增
        i += 1
      }
      // 列表结束
      out.push('</ol>')
      // 继续
      continue
    }
    // 普通段落：合并连续普通行
    const buf = [line.trim()]
    // 行号递增
    i += 1
    // 继续合并直到遇到空行或下一个块级语法
    while (i < n && lines[i].trim() && !/^(#{1,4}\s|>|\||-\s|\d+\.\s|---+$|```)/.test(lines[i])) {
      // 追加普通行
      buf.push(lines[i].trim())
      // 行号递增
      i += 1
    }
    // 合并段落文本
    const text = buf.join(' ')
    // 以 * 开头的段落按结尾注释样式排版
    const cls = text.startsWith('*') ? ' class="note"' : ''
    // 输出段落
    out.push(`<p${cls}>${inlineMarkdown(text)}</p>`)
  }
  // 拼装完整 HTML 文档
  return `<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n<title>房地产估价报告</title>\n<style>${REPORT_CSS}</style>\n</head>\n<body>\n${out.join('\n')}\n</body>\n</html>\n`
}

/** 清洗文件名片段：去掉跨平台非法字符并限制长度。 */
export function sanitizeReportFilePart(value: string, fallback = 'report'): string {
  // 替换 Windows/Unix 非法文件名字符为下划线
  const cleaned = String(value || '')
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80)
  // 空结果用兜底名
  return cleaned || fallback
}

/** 生成产物基础文件名：估价报告_<报告编号>（不带扩展名）。 */
export function buildReportBaseName(report: ParsedValuationReport): string {
  // 优先用报告编号，缺失时退回楼盘名
  const part = sanitizeReportFilePart(report.reportNo || report.projectName, 'valuation-report')
  // 统一前缀便于产物面板识别
  return `估价报告_${part}`
}