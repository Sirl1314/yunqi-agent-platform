/**
 * 阶段 38：消息 Markdown 渲染器核心单元测试。
 * 覆盖：KaTeX 公式（$...$ / $$...$$ / \(...\) / \[...\] / ```math）、代码块头部栏与复制按钮、
 * 表格工具栏、任务列表复选框、Mermaid 懒渲染占位、金额防误判、XSS 转义、非法公式回退与渲染缓存。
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
// Markdown 渲染测试编译输出目录
const buildRoot = path.join(__dirname, '..', 'node_modules', '.cache', 'markdown-test-build')
// 读取编译后的渲染核心导出
const { renderMarkdown } = require(path.join(buildRoot, 'renderer', 'src', 'utils', 'markdownCore.js'))

test('行内 $...$ 与块级 $$...$$ 公式渲染为 KaTeX，不再原样暴露 LaTeX 源码', () => {
  // 行内公式与正文混排
  const inline = renderMarkdown('梯度法公式为 $x^{(k+1)} = D^{-1}(L+U)x^{(k)} + D^{-1}b$ 结束。')
  // 必须出现 KaTeX 容器
  assert.ok(inline.includes('class="katex"'))
  // 原始公式源码不应原样出现
  assert.ok(!inline.includes('$x^{(k+1)}'))
  // 公式后的正文保持完整
  assert.ok(inline.includes('结束。'))
  // 块级公式（对应对话里出问题的矩阵迭代公式）
  const block = renderMarkdown('$$\nx_i^{(k+1)} = \\frac{1}{a_{ii}}\\Big(b_i - \\sum_{j\\ne i} a_{ij}x_j^{(k)}\\Big)\n$$')
  // 行间公式应输出 katex-display
  assert.ok(block.includes('katex-display'))
  // 外层带统一样式容器
  assert.ok(block.includes('md-math-block'))
})

test('\\(...\\) 与 \\[...\\] 定界符公式同样可渲染', () => {
  // 行内圆括号定界符
  const paren = renderMarkdown('行内 \\(a^2+b^2=c^2\\) 结束')
  // 渲染为 KaTeX
  assert.ok(paren.includes('class="katex"'))
  // 行间方括号定界符
  const bracket = renderMarkdown('\\[\nE = mc^2\n\\]')
  // 渲染为行间公式
  assert.ok(bracket.includes('katex-display'))
})

test('多行 aligned 公式中的换行与反斜杠不被 Markdown 转义吃掉', () => {
  // aligned 环境的换行符是 \\，旧渲染器会把其中反斜杠吃掉
  const aligned = renderMarkdown('$$\n\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}\n$$')
  // 必须渲染成功并生成对齐表格
  assert.ok(aligned.includes('katex-display') && aligned.includes('mtable'))
})

test('金额写法（$5 到 $20）不被误判为公式', () => {
  // 两个美元金额在同一行
  const html = renderMarkdown('价格从 $5 到 $20 不等')
  // 不应生成 KaTeX 节点
  assert.ok(!html.includes('class="katex"'))
  // 原文金额保持原样
  assert.ok(html.includes('$5') && html.includes('$20'))
})

test('公式语法无法解析时回退为可读源码且不生成危险链接', () => {
  // 含非法分式与 \href 注入尝试
  const html = renderMarkdown('$\\frac{1}{$ 与 $\\href{javascript:alert(1)}{x}$')
  // 非法公式回退成源码样式
  assert.ok(html.includes('md-math-fallback'))
  // KaTeX trust=false 不得生成 javascript: 链接
  assert.ok(!html.includes('href="javascript:'))
})

test('代码块输出头部栏：语言标签 + 独立复制按钮 + 高亮', () => {
  // MATLAB 围栏
  const html = renderMarkdown('```matlab\ndisp(1+2)\n```')
  // 头部栏与复制按钮存在
  assert.ok(html.includes('md-code-bar') && html.includes('md-copy-btn'))
  // 语言标记映射为展示名
  assert.ok(html.includes('>MATLAB<'))
  // 复制动作标记为 code
  assert.ok(html.includes('data-copy-action="code"'))
  // highlight.js 高亮生效
  assert.ok(html.includes('class="hljs"'))
})

test('```math 围栏按行间公式渲染，```mermaid 围栏输出懒渲染占位', () => {
  // 数学围栏
  const mathFence = renderMarkdown('```math\n\\int_0^1 x dx\n```')
  // 渲染成行间公式
  assert.ok(mathFence.includes('katex-display'))
  // Mermaid 围栏
  const mermaid = renderMarkdown('```mermaid\ngraph TD\n  A-->B\n```')
  // 输出待渲染占位状态，由 mermaidRender 异步接管
  assert.ok(mermaid.includes('data-mermaid-state="pending"') && mermaid.includes('md-mermaid-toggle'))
  // 同样提供复制源码按钮
  assert.ok(mermaid.includes('md-copy-btn'))
})

test('表格外包工具栏与横向滚动容器，任务列表渲染只读复选框', () => {
  // GFM 表格
  const table = renderMarkdown('| 列1 | 列2 |\n| --- | --- |\n| a | b |')
  // 带表格工具栏与复制按钮
  assert.ok(table.includes('md-table-wrap') && table.includes('data-copy-action="table"'))
  // 任务列表三种状态
  const tasks = renderMarkdown('- [ ] 未完成\n- [x] 已完成\n- [X] 大写完成')
  // 三个复选框都渲染
  assert.equal((tasks.match(/md-task-checkbox/g) || []).length, 3)
  // 已完成项带 checked 属性
  assert.ok(tasks.includes(' checked'))
  // 列表带任务样式类
  assert.ok(tasks.includes('md-task-list'))
})

test('原始 HTML 继续被转义（不放开 XSS 面）', () => {
  // 注入尝试
  const html = renderMarkdown('<img src=x onerror=alert(1)> <b>粗</b>')
  // img 标签不得原样出现
  assert.ok(!html.includes('<img src=x'))
  // 应按文本转义展示
  assert.ok(html.includes('&lt;img'))
})

test('重复渲染命中 LRU 缓存且结果一致', () => {
  // 同一文本渲染两次
  const first = renderMarkdown('缓存测试 $a+b$')
  // 第二次
  const second = renderMarkdown('缓存测试 $a+b$')
  // 内容非空且完全一致
  assert.ok(first.length > 0 && first === second)
})