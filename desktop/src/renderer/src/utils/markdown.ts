/**
 * 阶段 38：消息 Markdown 渲染入口（核心逻辑在 markdownCore.ts）。
 * 本文件只负责集中加载渲染所需样式，业务与测试统一从 markdownCore 取渲染函数：
 * - highlight.js 暗色高亮主题；
 * - KaTeX 官方样式与字体（Vite 会把字体一起打进渲染层资源）；
 * - 代码块头部栏、表格工具栏、任务列表、公式与 Mermaid 样式（聊天消息与 Markdown 产物预览共用）。
 */
import 'highlight.js/styles/github-dark.css'
// KaTeX 官方样式与字体
import 'katex/dist/katex.min.css'
// 阶段 38 新增的内容增强样式
import '../styles/markdown-content.css'
// 重新导出核心渲染函数，调用方保持从 markdown 入口引入
export { renderMarkdown } from './markdownCore'