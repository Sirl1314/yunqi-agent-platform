/**
 * 阶段 38：消息 Markdown 渲染核心（markdown-it + highlight.js + KaTeX + Mermaid 占位 + 代码块/表格工具栏）。
 * 背景：旧版只配了 highlight.js，模型输出的 LaTeX 公式（$...$ / $$...$$ / \(...\) / \[...\]）会原样暴露成“乱码”，
 * 代码块没有语言栏与独立复制按钮，表格不能横向滚动复制，任务列表也只是普通文字。
 * 安全约束：仍然关闭原始 HTML 透传防 XSS；KaTeX 关闭 trust；Mermaid 只输出源码占位，由受控渲染器懒加载渲染成 SVG。
 * 性能约束：整体渲染结果与单条公式都做 LRU 缓存，避免聊天页任意响应式变化导致全部历史消息重新排版。
 * 架构说明：本文件不引入任何 CSS，便于 Node 回归测试直接编译；样式由同目录 markdown.ts 入口统一加载。
 */
import MarkdownIt from 'markdown-it'
// 只引入类型，用于自定义规则参数标注（不产生运行时代码）
import type { StateBlock, StateCore, StateInline, Token } from 'markdown-it'
import hljs from 'highlight.js'
// 数学公式渲染引擎：比 MathJax 轻量、同步输出 HTML，适合聊天流式渲染
import katex from 'katex'
// 渲染与交互参数统一来自共享配置，避免魔法数字散落
import {
  // 代码围栏语言到展示名称的映射
  CODE_LANGUAGE_LABELS,
  // 未标注语言时的默认标签
  DEFAULT_CODE_LANGUAGE_LABEL,
  // 渲染结果缓存最大字符预算
  MARKDOWN_CACHE_MAX_CHARS,
  // 渲染结果缓存最大条目数
  MARKDOWN_CACHE_MAX_ENTRIES,
  // 公式渲染缓存最大条目数
  MATH_CACHE_MAX_ENTRIES,
  // 按行间公式处理的围栏语言列表
  MATH_FENCE_LANGS,
  // Mermaid 代码围栏语言标记
  MERMAID_FENCE_LANG,
  // Mermaid 渲染失败提示文案
  MERMAID_RENDER_ERROR_TEXT
} from '../../../shared/chat-render-config'

/** 基础 HTML 转义，用于代码、属性与公式回退文本，保证输出只当文本展示。 */
function escapeHtml(text: string): string {
  // 转义 &、<、>、双引号，既可用于文本节点也可用于双引号属性
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 复制按钮的“复制”图标（lucide copy 路径，内联 SVG 便于 v-html 字符串直接输出）。 */
const COPY_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>'

/** 复制按钮的“已复制”勾选图标（lucide check 路径）。 */
const CHECK_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>'

/**
 * 生成统一风格的复制按钮 HTML（代码块、表格、Mermaid 源码共用）。
 * 交互层（markdownActions.ts）通过 data-copy-action 识别动作，并在复制成功后切换 is-copied 类与文案。
 */
function renderCopyButtonHtml(action: 'code' | 'table', label: string, title: string): string {
  // 同时输出复制与勾选两个图标，由 CSS 按 is-copied 类切换显示，避免交互层替换 innerHTML
  return (
    `<button type="button" class="md-copy-btn" data-copy-action="${action}" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}">` +
    `<span class="md-copy-icon md-copy-icon-copy">${COPY_ICON_SVG}</span>` +
    `<span class="md-copy-icon md-copy-icon-check">${CHECK_ICON_SVG}</span>` +
    `<span class="md-copy-label">${escapeHtml(label)}</span>` +
    `</button>`
  )
}

// ---------------------------------------------------------------------------
// KaTeX 公式渲染（带 LRU 缓存，失败时回退为可读源码）
// ---------------------------------------------------------------------------

// 公式渲染缓存：key = 行内/行间标记 + 原始 TeX，value = 渲染后的 HTML（null 表示上次已判定失败）
const mathRenderCache = new Map<string, string | null>()

/**
 * 把 TeX 源码渲染为 KaTeX HTML；失败返回 null 让调用方回退成源码展示，而不是让整条消息渲染报错。
 */
function renderTex(tex: string, displayMode: boolean): string | null {
  // 源码去掉首尾空白，避免公式里多余换行影响排版
  const source = tex.trim()
  // 空公式直接判定失败
  if (!source) return null
  // 缓存键区分行内与行间，避免同一公式两种模式串用
  const cacheKey = `${displayMode ? 'D' : 'I'}\u0000${source}`
  // 命中缓存直接返回（包括判定过失败的 null）
  if (mathRenderCache.has(cacheKey)) {
    // 取出缓存值并刷新 LRU 顺序
    const cached = mathRenderCache.get(cacheKey) ?? null
    // 先删后插，把最近使用的条目移到末尾
    mathRenderCache.delete(cacheKey)
    // 写回末尾并保持缓存值
    mathRenderCache.set(cacheKey, cached)
    // 返回缓存结果
    return cached
  }
  // 真正的 KaTeX 渲染放进 try/catch，任何语法或内部异常都降级为源码
  let rendered: string | null = null
  try {
    // 渲染成 HTML+MathML：屏幕阅读器可读，同时浏览器只展示 HTML 部分
    rendered = katex.renderToString(source, {
      // 行间公式居中独占一行，行内公式与文字同行
      displayMode,
      // 语法错误直接抛给 catch，由我们统一回退成源码样式
      throwOnError: true,
      // 忽略部分非致命警告（例如中文标点或公式内换行），避免控制台刷屏
      strict: 'ignore',
      // 禁止 \href / \htmlClass 等扩展，杜绝公式中夹带链接或样式导致的注入面
      trust: false,
      // 同时输出 HTML 与 MathML
      output: 'htmlAndMathml'
    })
  } catch {
    // 渲染失败统一走源码回退
    rendered = null
  }
  // 写入缓存并维持条目上限
  mathRenderCache.set(cacheKey, rendered)
  // 超过条目上限时按插入顺序淘汰最旧条目
  while (mathRenderCache.size > MATH_CACHE_MAX_ENTRIES) {
    // 取 Map 的第一个键（最久未使用）
    const oldest = mathRenderCache.keys().next().value
    // 没有键可删就退出循环
    if (oldest === undefined) break
    // 删除最旧条目
    mathRenderCache.delete(oldest)
  }
  // 返回渲染结果或失败标记
  return rendered
}

/** 行内公式失败时的 HTML：保留原始 TeX 源码，加提示说明为何没排版。 */
function renderInlineMathFallback(tex: string): string {
  // 用等宽样式展示原始源码，悬停提示原因
  return `<code class="md-math-fallback" title="公式语法无法解析，已按源码显示">${escapeHtml(tex)}</code>`
}

/** 行间公式失败时的 HTML：整块展示原始源码，避免整条消息渲染中断。 */
function renderBlockMathFallback(tex: string): string {
  // 用块级容器包裹源码，保持与正常公式相近的视觉占位（用 div 避免被旧裸 pre 样式覆盖）
  return `<div class="md-math-block md-math-block-fallback" title="公式语法无法解析，已按源码显示"><div class="md-math-fallback">${escapeHtml(tex)}</div></div>\n`
}

/**
 * 行内美元公式规则：识别 $...$（遵守 pandoc 边界规则，避免把 $5、$10 这类价格金额误当公式）。
 * 规则注册在 escape 之前，保证公式内的 \_、\{、\\ 等反斜杠原样进入 KaTeX，不被 Markdown 转义规则吃掉。
 */
function ruleMathInlineDollar(state: StateInline, silent: boolean): boolean {
  // 读取当前待扫描源码与位置
  const src = state.src
  // 起始位置
  const start = state.pos
  // 不是单个 $ 开头直接跳过（$$ 交给块级规则）
  if (src.charCodeAt(start) !== 0x24) return false
  // 连续 $$ 不按行内公式处理，避免吞掉行间公式起始符
  if (src.charCodeAt(start + 1) === 0x24) return false
  // 起始 $ 后是空白或行尾，说明更像金额/普通符号而非公式
  const firstCode = src.charCodeAt(start + 1)
  // 越界、空格、制表、换行都判定为普通文本
  if (Number.isNaN(firstCode) || firstCode === 0x20 || firstCode === 0x09 || firstCode === 0x0a || firstCode === 0x0d) {
    return false
  }
  // 从起始符后一位开始寻找闭合 $（不跨行）
  let pos = start + 1
  // 记录闭合符位置，-1 表示没找到
  let closePos = -1
  // 逐字符向后扫描
  for (; pos < state.posMax; pos++) {
    // 当前字符
    const ch = src.charCodeAt(pos)
    // 行内公式不跨行，遇到换行说明没闭合，放弃本次匹配
    if (ch === 0x0a || ch === 0x0d) break
    // 命中未转义的 $ 即闭合符（前一位是反斜杠表示被转义的 \$，跳过）
    if (ch === 0x24 && src.charCodeAt(pos - 1) !== 0x5c) {
      // 记录位置
      closePos = pos
      // 跳出扫描
      break
    }
  }
  // 没找到闭合符或内容为空（单个 $）都不算公式
  if (closePos < 0 || closePos === start + 1) return false
  // 闭合 $ 前是空白不算公式，避免把 “$ x $” 这类带空格的普通文本误判
  const prevCode = src.charCodeAt(closePos - 1)
  // 前一位是空格/制表符则放弃
  if (prevCode === 0x20 || prevCode === 0x09) return false
  // 闭合 $ 后紧跟数字时按金额处理（如 $10 到 $20），不当作公式
  const nextCode = src.charCodeAt(closePos + 1)
  // 数字范围 0-9 判定为金额
  if (nextCode >= 0x30 && nextCode <= 0x39) return false
  // silent 模式（仅试探是否匹配）到此返回 true
  if (silent) return true
  // 截取 $ 之间的原始 TeX 源码（此时还未经过 Markdown 转义）
  const tex = src.slice(start + 1, closePos)
  // 推入行内公式 token
  const token = state.push('math_inline', 'math', 0)
  // 记录起始标记，便于调试或后续扩展
  token.markup = '$'
  // token 内容保存原始 TeX 源码
  token.content = tex
  // 移动解析指针到闭合 $ 之后
  state.pos = closePos + 1
  // 匹配成功
  return true
}

/**
 * 行内 LaTeX 括号公式规则：识别 \(...\)，兼容部分模型输出的 LaTeX 原始定界符。
 * 同样注册在 escape 之前，保证 \( 不会被 Markdown 当成转义括号。
 */
function ruleMathInlineParen(state: StateInline, silent: boolean): boolean {
  // 读取当前待扫描源码与位置
  const src = state.src
  // 起始位置
  const start = state.pos
  // 必须以反斜杠 + 左圆括号开头
  if (src.charCodeAt(start) !== 0x5c || src.charCodeAt(start + 1) !== 0x28) return false
  // 从 \( 之后开始寻找 \)
  let pos = start + 2
  // 记录闭合位置，-1 表示没找到
  let closePos = -1
  // 逐字符扫描
  while (pos < state.posMax) {
    // 当前字符
    const ch = src.charCodeAt(pos)
    // 行内公式不跨行，避免吃掉跨段文本
    if (ch === 0x0a || ch === 0x0d) return false
    // 命中 \) 即闭合
    if (ch === 0x5c && src.charCodeAt(pos + 1) === 0x29) {
      // 记录闭合位置
      closePos = pos
      // 结束扫描
      break
    }
    // 继续向后
    pos++
  }
  // 没找到闭合符
  if (closePos < 0) return false
  // 截取括号之间的 TeX 源码并去掉首尾空白
  const tex = src.slice(start + 2, closePos).trim()
  // 空公式不算
  if (!tex) return false
  // silent 模式到此返回 true
  if (silent) return true
  // 推入行内公式 token
  const token = state.push('math_inline', 'math', 0)
  // 记录起始标记
  token.markup = '\\('
  // token 内容保存原始 TeX 源码
  token.content = tex
  // 解析指针跳到闭合符之后
  state.pos = closePos + 2
  // 匹配成功
  return true
}

/**
 * 行间数学公式块规则：支持 $$...$$（单行或多行）与 \[...\]（单行或多行）。
 * 返回 token 由渲染规则统一交给 KaTeX 按 displayMode 排版。
 */
function ruleMathBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  // 读取整篇源码与当前行边界
  const src = state.src
  // 当前行跳过缩进后的起点
  const lineStart = state.bMarks[startLine] + state.tShift[startLine]
  // 当前行有效终点（不含换行）
  const lineEnd = state.eMarks[startLine]
  // 缩进超过 4 个空格按代码块/缩进文本处理，不抢解析
  if (state.sCount[startLine] - state.blkIndent >= 4) return false
  // 起始行文本
  const firstLineText = src.slice(lineStart, lineEnd)
  // 判断起始定界符类型：$$ 或 \[
  let openDelimiter = ''
  // 闭合定界符
  let closeDelimiter = ''
  // 美元符号行间公式
  if (firstLineText.startsWith('$$')) {
    // 记录定界符
    openDelimiter = '$$'
    // 闭合定界符
    closeDelimiter = '$$'
  } else if (firstLineText.startsWith('\\[')) {
    // LaTeX 方括号行间公式
    openDelimiter = '\\['
    // 闭合定界符
    closeDelimiter = '\\]'
  } else {
    // 不是公式块起始行
    return false
  }
  // 起始行去掉起始定界符后的剩余内容
  const restOfFirstLine = firstLineText.slice(openDelimiter.length)
  // 收集公式内容行
  const contentLines: string[] = []
  // 记录公式块结束后的下一行行号
  let nextLine = -1
  // 起始行去掉尾部空白后判断是否同行闭合
  const trimmedRest = restOfFirstLine.trimEnd()
  // 单行写法：打开与闭合在同一行（$$x$$ 或 \[x\]）
  if (trimmedRest.endsWith(closeDelimiter) && trimmedRest.length >= closeDelimiter.length) {
    // 取出两个定界符之间的内容
    const inner = trimmedRest.slice(0, trimmedRest.length - closeDelimiter.length).trim()
    // 内容为空（例如 $$$$）按普通文本处理
    if (!inner) return false
    // 写入内容
    contentLines.push(inner)
    // 下一行从当前行之后开始
    nextLine = startLine + 1
  } else {
    // 多行写法：先把起始行剩余内容放入（非空时）
    if (restOfFirstLine.trim()) contentLines.push(restOfFirstLine.trimEnd())
    // 从下一行开始逐行寻找闭合定界符
    let line = startLine + 1
    // 找到闭合或到达块结束行
    for (; line < endLine; line++) {
      // 读取当前行去掉缩进后的文本
      const currentLineText = src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line])
      // 去掉行尾空白再判断
      const trimmedLine = currentLineText.trimEnd()
      // 命中闭合定界符（要求出现在行尾，避免误伤公式中间出现 $$ 的情况）
      if (trimmedLine.endsWith(closeDelimiter)) {
        // 去掉定界符后的行内容
        const inner = trimmedLine.slice(0, trimmedLine.length - closeDelimiter.length)
        // 闭合行在定界符前还有内容时保留
        if (inner.trim()) contentLines.push(inner)
        // 下一行从闭合行之后开始
        nextLine = line + 1
        // 跳出寻找
        break
      }
      // 当前行整行作为公式内容（保留缩进对齐关系）
      contentLines.push(currentLineText)
    }
    // 直到块末尾都没闭合，说明不是公式块，交回默认规则
    if (nextLine < 0) return false
  }
  // 拼接 TeX 源码
  const tex = contentLines.join('\n').trim()
  // 空公式按普通文本处理
  if (!tex) return false
  // silent 模式到此返回 true
  if (silent) return true
  // 推入行间公式 token
  const token = state.push('math_block', 'math', 0)
  // 标记为块级 token
  token.block = true
  // 记录源码行范围，方便定位
  token.map = [startLine, nextLine]
  // 记录起始定界符
  token.markup = openDelimiter
  // token 内容保存原始 TeX 源码
  token.content = tex
  // 跳过已消费的行
  state.line = nextLine
  // 匹配成功
  return true
}

// ---------------------------------------------------------------------------
// 代码块 / Mermaid 代码块 HTML 生成
// ---------------------------------------------------------------------------

/** 把围栏 info 规范化为小写语言标记（去掉 ```js title=xxx 里的附加参数）。 */
function normalizeCodeLang(info: string): string {
  // 取首个空白分隔的片段
  const first = info.trim().split(/\s+/)[0] ?? ''
  // 统一小写，方便匹配 highlight.js 语言名和配置表
  return first.toLowerCase()
}

/** 根据语言标记取头部栏展示名，未知语言原样展示标记本身。 */
function codeLanguageLabel(lang: string): string {
  // 无语言标记时展示默认标签
  if (!lang) return DEFAULT_CODE_LANGUAGE_LABEL
  // 命中映射表用映射名，否则原样显示
  return CODE_LANGUAGE_LABELS[lang] ?? lang
}

/** 用 highlight.js 给代码着色；语言未知或高亮异常时退化为纯转义文本。 */
function highlightCode(code: string, lang: string): string {
  // 语言命中才尝试高亮
  if (lang && hljs.getLanguage(lang)) {
    try {
      // 返回高亮后的 HTML 片段
      return hljs.highlight(code, { language: lang }).value
    } catch {
      // 高亮失败统一走转义兜底
    }
  }
  // 未命中语言只做 HTML 转义，保证不执行任何标签
  return escapeHtml(code)
}

/**
 * 生成带头部栏的代码块 HTML：左侧语言标签，右侧独立复制按钮。
 * 复制按钮与代码本体分属头部栏和 pre，复制时只取 pre 内文本，不会带上语言标签或按钮文字。
 */
function renderCodeBlockHtml(code: string, lang: string): string {
  // 头部栏展示名
  const label = escapeHtml(codeLanguageLabel(lang))
  // 代码块容器上的语言属性，便于交互层或样式定位
  const langAttr = lang ? ` data-code-lang="${escapeHtml(lang)}"` : ''
  // 代码高亮后的 HTML
  const highlighted = highlightCode(code, lang)
  // code 上的 language-* 类名，保持与 highlight.js 主题兼容
  const codeClass = `language-${lang ? escapeHtml(lang) : 'plaintext'}`
  // 返回完整结构
  return (
    `<div class="md-code-block"${langAttr}>` +
    `<div class="md-code-bar">` +
    `<span class="md-code-lang">${label}</span>` +
    `${renderCopyButtonHtml('code', '复制', '复制代码')}` +
    `</div>` +
    `<pre class="hljs"><code class="${codeClass}">${highlighted}</code></pre>` +
    `</div>\n`
  )
}

/**
 * 生成 Mermaid 图表代码块 HTML：先输出源码与占位舞台，由 mermaidRender.ts 在内容稳定后懒加载渲染。
 * 默认源码可见（data-mermaid-view="source"），渲染成功后交互层切换为图表视图并显示“查看源码”按钮。
 */
function renderMermaidBlockHtml(code: string): string {
  // 源码按 HTML 转义后放入 code 元素（高亮保持纯文本，避免 mermaid 关键字被拆碎）
  const escapedSource = escapeHtml(code)
  // 返回完整结构：头部栏（标题、切换按钮、复制按钮）、渲染舞台、源码 pre、失败提示
  return (
    `<div class="md-code-block md-mermaid" data-code-lang="mermaid" data-mermaid-state="pending" data-mermaid-view="source">` +
    `<div class="md-code-bar">` +
    `<span class="md-code-lang">Mermaid 图表</span>` +
    // 切换按钮初始隐藏，只有图表渲染成功后才显示
    `<button type="button" class="md-copy-btn md-mermaid-toggle" data-copy-action="mermaid-toggle" title="切换图表与源码" hidden>查看图表</button>` +
    `${renderCopyButtonHtml('code', '复制', '复制 Mermaid 源码')}` +
    `</div>` +
    // 渲染舞台：成功后注入 SVG
    `<div class="md-mermaid-stage" hidden></div>` +
    // 源码区：默认显示，图表视图下由 CSS 隐藏
    `<pre class="hljs md-mermaid-source"><code class="language-mermaid">${escapedSource}</code></pre>` +
    // 渲染失败提示：默认隐藏
    `<div class="md-mermaid-error" hidden>${MERMAID_RENDER_ERROR_TEXT}</div>` +
    `</div>\n`
  )
}

// ---------------------------------------------------------------------------
// 任务列表、表格工具栏
// ---------------------------------------------------------------------------

/** 任务列表插件：把列表项开头的 [ ] / [x] / [X] 渲染成只读复选框，对齐主流对话助手的待办清单展示。 */
function taskListPlugin(md: MarkdownIt): void {
  // 在 inline 解析之后执行 core 规则，此时每个列表项都有完整的 children token
  md.core.ruler.after('inline', 'md_task_lists', (state: StateCore) => {
    // 当前所有块级 token
    const tokens = state.tokens
    // 记录当前打开的列表容器栈，用于给有任务项的列表加样式类
    const listStack: Token[] = []
    // 逐 token 扫描
    for (let i = 0; i < tokens.length; i++) {
      // 当前 token
      const token = tokens[i]
      // 进入列表容器
      if (token.type === 'bullet_list_open' || token.type === 'ordered_list_open') {
        // 压栈
        listStack.push(token)
        // 继续下一个
        continue
      }
      // 离开列表容器
      if (token.type === 'bullet_list_close' || token.type === 'ordered_list_close') {
        // 出栈
        listStack.pop()
        // 继续下一个
        continue
      }
      // 只处理 inline token
      if (token.type !== 'inline') continue
      // 列表项结构固定为 list_item_open → paragraph_open → inline，取前两个 token 校验
      const itemOpen = tokens[i - 2]
      // 前一个 token 必须是段落开始（紧收列表的 paragraph_open 也在 token 流里）
      const paragraphOpen = tokens[i - 1]
      // 不满足结构说明不是普通列表项段落
      if (!itemOpen || itemOpen.type !== 'list_item_open' || !paragraphOpen || paragraphOpen.type !== 'paragraph_open') {
        continue
      }
      // 取内联子 token 列表
      const children = token.children
      // 没有子节点跳过
      if (!children || children.length === 0) continue
      // 第一个子节点必须是文本节点
      const firstChild = children[0]
      // 非文本节点（例如直接以加粗开头）不当作任务项
      if (firstChild.type !== 'text') continue
      // 匹配开头的 [ ] 或 [x] 加至少一个空白
      const matched = /^\[([ xX])\]\s+/.exec(firstChild.content)
      // 没匹配到跳过
      if (!matched) continue
      // 是否勾选完成
      const checked = matched[1].toLowerCase() === 'x'
      // 去掉文本前缀，只保留任务正文
      firstChild.content = firstChild.content.slice(matched[0].length)
      // 新建复选框 token
      const checkbox = new state.Token('task_checkbox', 'input', 0)
      // 记录勾选状态，渲染规则据此输出 checked
      checkbox.meta = { checked }
      // 插入到行内子 token 最前面
      children.unshift(checkbox)
      // 给列表项加样式类，去掉默认圆点
      itemOpen.attrJoin('class', 'md-task-item')
      // 给所属列表容器加样式类，重设左内边距
      const listToken = listStack[listStack.length - 1]
      // 有容器时加类名
      if (listToken) listToken.attrJoin('class', 'md-task-list')
    }
  })
  // 复选框渲染规则：只读 disabled，防止在消息里被误点出现状态不一致
  md.renderer.rules.task_checkbox = (tokens, idx) => {
    // 读取勾选状态
    const checked = Boolean(tokens[idx].meta?.checked)
    // 输出只读复选框与一个可读 aria-label
    return `<input type="checkbox" class="md-task-checkbox" disabled${checked ? ' checked' : ''} aria-label="${checked ? '已完成' : '未完成'}"> `
  }
}

// ---------------------------------------------------------------------------
// MarkdownIt 单例配置
// ---------------------------------------------------------------------------

// 单例渲染器：配置一次全局复用
const md = new MarkdownIt({
  // 禁止模型输出里的原始 HTML 直接生效，防 XSS
  html: false,
  // 自动把裸链接转成可点击链接
  linkify: true,
  // 单个换行渲染成 <br>，贴近聊天场景
  breaks: true
})

// 注册数学公式规则：行内规则放在 escape 之前，避免公式里的反斜杠被 Markdown 转义先吃掉
md.inline.ruler.before('escape', 'math_inline_dollar', ruleMathInlineDollar)
// 注册 \(...\) 行内公式规则
md.inline.ruler.before('escape', 'math_inline_paren', ruleMathInlineParen)
// 注册块级公式规则：放在 fence 之前，且允许终止段落，让公式块独占一行
md.block.ruler.before('fence', 'math_block', ruleMathBlock, { alt: ['paragraph', 'reference', 'blockquote', 'list'] })
// 安装任务列表插件
md.use(taskListPlugin)

// 行内公式渲染：优先 KaTeX，失败退回源码
md.renderer.rules.math_inline = (tokens, idx) => {
  // 取原始 TeX 源码
  const tex = tokens[idx].content
  // 按行内模式渲染
  const rendered = renderTex(tex, false)
  // 成功输出 KaTeX HTML，失败输出源码回退
  return rendered ?? renderInlineMathFallback(tex)
}

// 行间公式渲染：优先 KaTeX（displayMode 居中），失败退回源码块
md.renderer.rules.math_block = (tokens, idx) => {
  // 取原始 TeX 源码
  const tex = tokens[idx].content
  // 按行间模式渲染
  const rendered = renderTex(tex, true)
  // 成功包一层块级容器便于横向滚动，失败输出源码块
  return rendered ? `<div class="md-math-block">${rendered}</div>\n` : renderBlockMathFallback(tex)
}

// 代码围栏渲染：统一输出带头部栏的代码块 / 公式块 / Mermaid 占位块
md.renderer.rules.fence = (tokens, idx) => {
  // 取当前 fence token
  const token = tokens[idx]
  // 规范化语言标记
  const lang = normalizeCodeLang(token.info ?? '')
  // 去掉围栏内容末尾多余换行，避免复制结果与高亮块多出空行
  const code = token.content.replace(/\n+$/, '')
  // 数学公式围栏（```math / ```latex 等）按行间公式渲染
  if ((MATH_FENCE_LANGS as readonly string[]).includes(lang)) {
    // 尝试按行间公式渲染
    const rendered = renderTex(code.trim(), true)
    // 成功直接输出公式块
    if (rendered) return `<div class="md-math-block">${rendered}</div>\n`
    // 失败按普通代码块降级展示，保留源码
  }
  // Mermaid 围栏输出懒渲染占位块
  if (lang === MERMAID_FENCE_LANG) return renderMermaidBlockHtml(code)
  // 其他语言输出带头部栏的普通代码块
  return renderCodeBlockHtml(code, lang)
}

// 表格打开规则：外包横向滚动容器与工具栏（复制表格），避免宽表撑破消息列
md.renderer.rules.table_open = () => {
  // 返回包裹容器、工具栏与 table 开始标签
  return (
    `<div class="md-table-wrap">` +
    `<div class="md-table-bar">` +
    `<span class="md-code-lang">表格</span>` +
    `${renderCopyButtonHtml('table', '复制表格', '复制为可直接粘贴到 Excel 的表格文本')}` +
    `</div>` +
    `<div class="md-table-scroll"><table>\n`
  )
}

// 表格关闭规则：闭合同步补上与 table_open 对应的容器
md.renderer.rules.table_close = () => {
  // 关闭 table、滚动容器与外层包裹
  return `</table></div></div>\n`
}

// 链接强制新窗口打开并加 rel，避免渲染进程被导航走
md.renderer.rules.link_open = (tokens, idx, options, _env, self) => {
  // 取当前链接 token
  const token = tokens[idx]
  // 新窗口打开
  token.attrSet('target', '_blank')
  // 防止新窗口拿 window.opener
  token.attrSet('rel', 'noopener noreferrer')
  // 正常渲染链接
  return self.renderToken(tokens, idx, options)
}

// ---------------------------------------------------------------------------
// 渲染结果 LRU 缓存
// ---------------------------------------------------------------------------

// 渲染结果缓存：key = 原始 Markdown 文本，value = 完整 HTML；流式输出时每个 token 都是新 key，因此必须有上限
const renderCache = new Map<string, string>()

// 当前缓存累计字符数，用于按字符预算淘汰超长消息
let renderCacheChars = 0

/** 写入渲染缓存并按条目数 + 字符数双上限淘汰最旧条目。 */
function setRenderCache(key: string, value: string): void {
  // 先移除同 key 旧值（理论上不存在，兜底保持字符统计准确）
  const previous = renderCache.get(key)
  // 有旧值就扣掉旧字符数
  if (previous !== undefined) {
    // 减去旧条目长度
    renderCacheChars -= previous.length
    // 删除旧条目
    renderCache.delete(key)
  }
  // 写入新结果
  renderCache.set(key, value)
  // 累加字符数
  renderCacheChars += value.length
  // 按条目数与字符数双上限淘汰最旧条目
  while (renderCache.size > MARKDOWN_CACHE_MAX_ENTRIES || renderCacheChars > MARKDOWN_CACHE_MAX_CHARS) {
    // 只剩当前这一条时不能再删，直接退出（避免把刚写入的结果删掉）
    if (renderCache.size <= 1) break
    // 取最旧的 key
    const oldestKey = renderCache.keys().next().value
    // 没有可删条目退出
    if (oldestKey === undefined) break
    // 取出最旧值以扣减字符数
    const oldestValue = renderCache.get(oldestKey)
    // 删除最旧条目
    renderCache.delete(oldestKey)
    // 扣减对应字符数
    if (oldestValue !== undefined) renderCacheChars -= oldestValue.length
  }
}

/** 把 Markdown 文本渲染成安全 HTML，供消息气泡 v-html 使用（带 LRU 缓存）。 */
export function renderMarkdown(text: string): string {
  // 空文本直接返回空串
  if (!text) return ''
  // 命中缓存：先删后插刷新 LRU 顺序并直接返回
  const cached = renderCache.get(text)
  // 有缓存就复用
  if (cached !== undefined) {
    // 删除旧位置
    renderCache.delete(text)
    // 插到末尾表示最近使用
    renderCache.set(text, cached)
    // 返回缓存 HTML
    return cached
  }
  // 未命中则真正渲染
  const html = md.render(text)
  // 写入缓存
  setRenderCache(text, html)
  // 返回渲染结果
  return html
}