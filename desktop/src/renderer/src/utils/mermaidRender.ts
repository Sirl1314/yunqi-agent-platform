/**
 * 阶段 38：Mermaid 图表懒渲染器。
 * 设计取舍：Mermaid 体积较大且依赖真实 DOM，不在 markdown.ts 同步渲染，而是在消息内容稳定后由调用方触发本模块；
 * 只在真正出现 ```mermaid 代码块时才动态 import('mermaid')，首屏和普通对话零额外开销。
 * 安全取舍：securityLevel 固定为 strict，渲染结果仅插入自身占位容器；失败时保留源码并给出可读提示，不影响正文阅读。
 */
import {
  // 渲染节点 ID 前缀，避免同页多个图表冲突
  MERMAID_RENDER_ID_PREFIX
} from '../../../shared/chat-render-config'

/** 图表块的两种展示视图：渲染后的图（diagram）或 Mermaid 源码（source）。 */
export type MermaidView = 'diagram' | 'source'

// mermaid 默认导出类型，从动态 import 推导，避免静态依赖被打进首屏包
type MermaidApi = (typeof import('mermaid'))['default']

// 动态加载的 mermaid 单例 Promise；加载失败时清空以便下次重试
let mermaidLoader: Promise<MermaidApi> | null = null

// 渲染 ID 自增序号：同一页面每个图表使用独立 ID
let renderSequence = 0

/** 懒加载并初始化 mermaid（严格安全模式、不自动扫描页面）。 */
async function loadMermaid(): Promise<MermaidApi> {
  // 已加载过直接复用
  if (!mermaidLoader) {
    // 发起动态导入并在拿到模块后完成一次性初始化
    mermaidLoader = import('mermaid')
      .then((mod) => {
        // 取默认导出
        const mermaid = mod.default
        // 初始化：关闭自动扫描，只渲染我们显式调用的图表
        mermaid.initialize({
          // 由我们主动调用 render，禁止它扫描整页
          startOnLoad: false,
          // 严格安全模式：清洗标签与链接，防止图表源码注入脚本或事件属性
          securityLevel: 'strict',
          // 使用默认主题，浅色界面下与正文协调
          theme: 'default',
          // 失败时不由 mermaid 自己往 body 插入错误图，统一由我们的占位块展示可读提示
          suppressErrorRendering: true
        })
        // 返回初始化后的实例
        return mermaid
      })
      .catch((error) => {
        // 加载失败清空缓存，下次内容变化时可重试
        mermaidLoader = null
        // 继续抛出由调用方统一降级
        throw error
      })
  }
  // 返回加载中的 Promise
  return mermaidLoader
}

/** 切换图表块展示视图并同步头部栏按钮文案。 */
export function applyMermaidView(block: HTMLElement, view: MermaidView): void {
  // 写入视图状态，CSS 依据该属性切换舞台与源码区显示
  block.dataset.mermaidView = view
  // 取头部栏切换按钮
  const toggle = block.querySelector<HTMLButtonElement>('.md-mermaid-toggle')
  // 有按钮时同步文案：当前显示图表则提示查看源码，反之提示查看图表
  if (toggle) toggle.textContent = view === 'diagram' ? '查看源码' : '查看图表'
}

/** 把图表块标记为渲染失败：保留源码、显示错误提示、隐藏切换按钮。 */
function markMermaidError(block: HTMLElement): void {
  // 状态置为失败
  block.dataset.mermaidState = 'error'
  // 回到源码视图，保证用户仍能看到内容
  applyMermaidView(block, 'source')
  // 显示错误提示
  const errorEl = block.querySelector<HTMLElement>('.md-mermaid-error')
  // 存在就取消隐藏
  if (errorEl) errorEl.hidden = false
  // 切换按钮保持隐藏
  const toggle = block.querySelector<HTMLButtonElement>('.md-mermaid-toggle')
  // 隐藏切换按钮
  if (toggle) toggle.hidden = true
}

/**
 * 渲染某个容器内所有待渲染的 Mermaid 图表块（幂等）。
 * 只处理 data-mermaid-state="pending" 的块；已渲染或已失败的块不会重复渲染，避免聊天页重绘时闪烁。
 */
export async function renderMermaidIn(root: HTMLElement | null | undefined): Promise<void> {
  // 容器不存在（例如空会话或页面已切走）直接返回
  if (!root) return
  // 找出所有待渲染图表块
  const blocks = Array.from(root.querySelectorAll<HTMLElement>('.md-mermaid[data-mermaid-state="pending"]'))
  // 没有待渲染块直接结束，不加载 mermaid
  if (blocks.length === 0) return
  // 先同步标记为渲染中，防止同一帧内多次触发时重复渲染同一块
  for (const block of blocks) block.dataset.mermaidState = 'rendering'
  // 懒加载 mermaid
  let mermaid: MermaidApi
  try {
    // 首次会真正加载依赖，之后复用单例
    mermaid = await loadMermaid()
  } catch {
    // 加载失败把所有块标记为失败（保留源码可读）
    for (const block of blocks) {
      // 容器仍挂载才更新
      if (block.isConnected) markMermaidError(block)
    }
    // 结束
    return
  }
  // 逐块顺序渲染：mermaid 内部共享解析器状态，并发渲染容易互相污染
  for (const block of blocks) {
    // 等待期间该 DOM 可能已被 v-html 替换，跳过失效节点
    if (!block.isConnected) continue
    // 取源码区 code 元素
    const codeEl = block.querySelector('pre code')
    // 读取 Mermaid 源码（textContent 已是转义后的原文，不会带 HTML 标签）
    const source = (codeEl?.textContent ?? '').trim()
    // 空源码直接判失败
    if (!source) {
      // 标记失败并保留源码区域
      markMermaidError(block)
      // 处理下一块
      continue
    }
    // 生成本次渲染唯一 ID
    const renderId = `${MERMAID_RENDER_ID_PREFIX}${++renderSequence}`
    try {
      // 调用 mermaid 渲染成 SVG 字符串
      const result = await mermaid.render(renderId, source)
      // 等待期间节点可能已被替换，失效节点直接清理临时产物后跳过
      if (!block.isConnected) {
        // 清理可能残留的临时节点
        document.getElementById(renderId)?.remove()
        // 跳过
        continue
      }
      // 取渲染舞台
      const stage = block.querySelector<HTMLElement>('.md-mermaid-stage')
      // 找不到舞台按失败处理
      if (!stage) {
        // 标记失败
        markMermaidError(block)
        // 处理下一块
        continue
      }
      // 注入 SVG（mermaid strict 模式已清洗内容）
      stage.innerHTML = result.svg
      // 舞台取消隐藏
      stage.hidden = false
      // 绑定交互函数（例如节点点击回调），mermaid 未返回时跳过
      result.bindFunctions?.(stage)
      // 状态置为完成
      block.dataset.mermaidState = 'done'
      // 默认展示渲染后的图表
      applyMermaidView(block, 'diagram')
      // 显示“查看源码/查看图表”切换按钮
      const toggle = block.querySelector<HTMLButtonElement>('.md-mermaid-toggle')
      // 存在就显示
      if (toggle) toggle.hidden = false
    } catch {
      // 清理 mermaid 渲染失败时可能残留在 body 的临时节点
      document.getElementById(renderId)?.remove()
      // 某些版本会把错误元素挂在 d+id 上，一并清理
      document.getElementById(`d${renderId}`)?.remove()
      // 节点仍挂载才更新失败态
      if (block.isConnected) markMermaidError(block)
    }
  }
}