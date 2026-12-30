/**
 * 阶段 38：Markdown 渲染结果的交互委托工具。
 * 因为消息正文是 v-html 注入的 HTML 字符串，不在 Vue 模板里维护成百上千个按钮组件，
 * 统一在容器上做事件委托：识别 data-copy-action 按钮（代码复制、表格复制、Mermaid 切换）与正文图片。
 * 聊天页与右侧 Markdown 产物预览共用同一套实现，避免两处各写一份导致行为不一致。
 */
import { COPY_FEEDBACK_MS } from '../../../shared/chat-render-config'
import { applyMermaidView, type MermaidView } from './mermaidRender'

/** 渲染器输出的复制/切换按钮动作类型。 */
type MarkdownCopyAction = 'code' | 'table' | 'mermaid-toggle'

// 每个按钮当前的“已复制”恢复定时器，重复点击时先清旧定时器
const copyResetTimers = new WeakMap<HTMLButtonElement, number>()

// 每个按钮复制前的原始文案与悬停标题，恢复时还原
const copyOriginalState = new WeakMap<HTMLButtonElement, { label: string; title: string }>()

/** 写入系统剪贴板的统一入口（整条消息复制、代码块复制、表格复制共用）。 */
export async function writeClipboardText(text: string): Promise<void> {
  // 走浏览器剪贴板 API，Electron 渲染层已具备权限
  await navigator.clipboard.writeText(text)
}

/** 从代码块容器中取出纯代码文本：只取 pre code 的文本，不含语言标签、按钮文字与高亮标签。 */
function extractCodeText(block: Element): string {
  // 定位代码本体
  const codeEl = block.querySelector('pre code')
  // textContent 会自动还原 highlight.js 拆出的 span 文本，保留原始缩进与换行
  return codeEl?.textContent ?? ''
}

/** 从表格容器中提取 TSV 文本：单元格用制表符分隔、行用换行分隔，可直接粘贴到 Excel / 飞书表格。 */
export function extractTableTsv(wrap: Element): string {
  // 取所有行
  const rows = Array.from(wrap.querySelectorAll('table tr'))
  // 逐行拼单元格
  return rows
    .map((row) => {
      // 取该行所有表头/数据单元格
      const cells = Array.from(row.querySelectorAll('th, td'))
      // 单元格文本压缩连续空白后用制表符连接
      return cells
        .map((cell) => (cell.textContent ?? '').replace(/\s+/g, ' ').trim())
        .join('\t')
    })
    .join('\n')
}

/** 复制成功后给按钮切换到“已复制”反馈，超时后恢复原样。 */
function markButtonCopied(button: HTMLButtonElement): void {
  // 首次点击时记录原始文案与标题
  if (!copyOriginalState.has(button)) {
    // 取文案元素
    const labelEl = button.querySelector('.md-copy-label')
    // 保存原始状态
    copyOriginalState.set(button, { label: labelEl?.textContent ?? '复制', title: button.title })
  }
  // 加类名切换勾选图标与状态色
  button.classList.add('is-copied')
  // 悬停提示改为已复制
  button.title = '已复制'
  // 文案元素同步改成已复制
  const labelEl = button.querySelector('.md-copy-label')
  // 存在就更新文案
  if (labelEl) labelEl.textContent = '已复制'
  // 清掉上一次的恢复定时器
  const existingTimer = copyResetTimers.get(button)
  // 有旧定时器先清除
  if (existingTimer !== undefined) window.clearTimeout(existingTimer)
  // 启动新的恢复定时器
  const timer = window.setTimeout(() => {
    // 恢复正常样式
    button.classList.remove('is-copied')
    // 取保存的原始状态
    const original = copyOriginalState.get(button)
    // 恢复原文案
    const currentLabelEl = button.querySelector('.md-copy-label')
    // 存在就还原
    if (currentLabelEl && original) currentLabelEl.textContent = original.label
    // 恢复原悬停标题
    if (original) button.title = original.title
    // 清理定时器记录
    copyResetTimers.delete(button)
  }, COPY_FEEDBACK_MS)
  // 记录定时器
  copyResetTimers.set(button, timer)
}

/**
 * 处理 Markdown 容器内的按钮点击（事件委托）。
 * 返回 true 表示这次点击已被复制/切换按钮消费，调用方可跳过后续图片放大等逻辑。
 */
export async function handleMarkdownActionClick(event: MouseEvent): Promise<boolean> {
  // 事件目标可能是按钮内部的 svg / span，向上找带动作标记的按钮
  const target = event.target as Element | null
  // closest 在非 Element 或已脱离 DOM 时可能返回 null
  const button = target && typeof target.closest === 'function' ? (target.closest('button[data-copy-action]') as HTMLButtonElement | null) : null
  // 不是动作按钮直接返回未消费
  if (!button) return false
  // 读取动作类型
  const action = button.dataset.copyAction as MarkdownCopyAction | undefined
  // Mermaid 图表的“查看源码/查看图表”切换
  if (action === 'mermaid-toggle') {
    // 找所属 Mermaid 图表块
    const block = button.closest<HTMLElement>('.md-mermaid')
    // 找不到块按已消费处理，避免继续触发图片逻辑
    if (!block) return true
    // 当前视图
    const currentView = (block.dataset.mermaidView as MermaidView | undefined) ?? 'source'
    // 在图表与源码之间切换
    applyMermaidView(block, currentView === 'diagram' ? 'source' : 'diagram')
    // 已消费
    return true
  }
  // 根据动作提取要复制的文本
  let textToCopy = ''
  // 代码块复制（含 Mermaid 源码复制）
  if (action === 'code') {
    // 向上找到代码块容器
    const block = button.closest('.md-code-block')
    // 取纯代码文本
    textToCopy = block ? extractCodeText(block) : ''
  } else if (action === 'table') {
    // 表格复制：找外层包裹容器并转 TSV
    const wrap = button.closest('.md-table-wrap')
    // 取表格文本
    textToCopy = wrap ? extractTableTsv(wrap) : ''
  }
  // 没取到内容按已消费处理，不做多余提示
  if (!textToCopy) return true
  try {
    // 写剪贴板
    await writeClipboardText(textToCopy)
    // 展示已复制反馈
    markButtonCopied(button)
  } catch {
    // 剪贴板不可用时仅更新悬停提示，不打断阅读
    button.title = '复制失败，请检查系统剪贴板权限'
  }
  // 阻止默认行为并告知调用方已消费
  event.preventDefault()
  return true
}

/** 收集正文容器内所有可点击放大的 Markdown 图片（src + alt 名称）。 */
export function collectMarkdownImages(root: Element): Array<{ src: string; name: string }> {
  // 遍历容器内所有 img
  return Array.from(root.querySelectorAll('img'))
    .map((img) => {
      // 优先原始 src 属性，避免相对地址被解析丢失原样
      const rawSrc = img.getAttribute('src') ?? img.src
      // 用 alt 作为大图预览名称
      const name = img.getAttribute('alt') || '图片'
      // 返回预览项
      return { src: rawSrc, name }
    })
    .filter((item) => Boolean(item.src))
}