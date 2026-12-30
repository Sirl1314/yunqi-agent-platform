/**
 * 阶段 38：聊天 Markdown 渲染与交互的共享配置（单一事实来源）。
 * 渲染器（markdown.ts / mermaidRender.ts）与聊天页、产物预览统一从这里取参数，禁止在各处散落魔法数字。
 */

/** Markdown 渲染结果 LRU 缓存最大条目数：限制长对话与流式逐字重渲染时的内存占用。 */
export const MARKDOWN_CACHE_MAX_ENTRIES = 120

/** Markdown 渲染结果 LRU 缓存最大累计字符数：单条超长消息时优先按字符预算淘汰旧结果。 */
export const MARKDOWN_CACHE_MAX_CHARS = 1_500_000

/** 公式（KaTeX）渲染结果缓存最大条目数：同一公式在流式重渲时直接复用已排好的 HTML。 */
export const MATH_CACHE_MAX_ENTRIES = 400

/** 复制按钮（代码块 / 表格 / 整条消息）成功反馈的显示时长（毫秒）。 */
export const COPY_FEEDBACK_MS = 1600

/** 聊天滚动区距离底部超过该像素时显示「回到底部」悬浮按钮。 */
export const SCROLL_TO_BOTTOM_THRESHOLD_PX = 240

/** 这些语言标记的代码围栏按行间数学公式渲染（```math / ```latex / ```tex / ```katex）。 */
export const MATH_FENCE_LANGS = ['math', 'latex', 'tex', 'katex'] as const

/** 该语言标记的代码围栏按 Mermaid 图表渲染。 */
export const MERMAID_FENCE_LANG = 'mermaid'

/** Mermaid 渲染节点 ID 前缀；每次渲染追加自增序号，避免同页多个图表 ID 冲突。 */
export const MERMAID_RENDER_ID_PREFIX = 'md-mermaid-'

/** Mermaid 渲染失败时展示在图表块内的可读提示。 */
export const MERMAID_RENDER_ERROR_TEXT = '图表渲染失败，已保留 Mermaid 源码'

/** 代码围栏未标注语言时头部栏显示的默认语言标签。 */
export const DEFAULT_CODE_LANGUAGE_LABEL = 'text'

/** 代码围栏语言标记到展示名称的映射（未命中的语言原样展示标记本身）。 */
export const CODE_LANGUAGE_LABELS: Record<string, string> = {
  // JavaScript 系
  js: 'JavaScript',
  javascript: 'JavaScript',
  jsx: 'JSX',
  ts: 'TypeScript',
  typescript: 'TypeScript',
  tsx: 'TSX',
  // 脚本与 Shell
  py: 'Python',
  python: 'Python',
  sh: 'Shell',
  bash: 'Shell',
  zsh: 'Shell',
  powershell: 'PowerShell',
  ps1: 'PowerShell',
  // 数据与配置
  json: 'JSON',
  yaml: 'YAML',
  yml: 'YAML',
  xml: 'XML',
  toml: 'TOML',
  sql: 'SQL',
  csv: 'CSV',
  // 前端与样式
  html: 'HTML',
  css: 'CSS',
  scss: 'SCSS',
  md: 'Markdown',
  markdown: 'Markdown',
  // 通用编程语言
  c: 'C',
  cpp: 'C++',
  'c++': 'C++',
  cs: 'C#',
  java: 'Java',
  go: 'Go',
  rust: 'Rust',
  kotlin: 'Kotlin',
  swift: 'Swift',
  php: 'PHP',
  ruby: 'Ruby',
  r: 'R',
  // 科研与数学
  matlab: 'MATLAB',
  latex: 'LaTeX',
  tex: 'LaTeX'
}