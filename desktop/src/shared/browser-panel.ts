/**
 * 阶段 23：内置浏览器侧边工作台共享类型（主进程 preload 与渲染层共用）。
 */

/** 右侧工作台浏览器标签页展示信息。 */
export interface BrowserPanelTab {
  // 标签页唯一 ID
  tabId: string
  // 页面标题（未加载完成为空）
  title: string
  // 当前地址
  url: string
  // 是否为活动标签页
  active: boolean
  // 是否正在加载
  loading: boolean
  // 是否可以后退
  canGoBack: boolean
  // 是否可以前进
  canGoForward: boolean
}

/** 某个会话的内置浏览器状态快照。 */
export interface BrowserPanelState {
  // 所属会话 ID
  conversationId: string
  // 全部标签页
  tabs: BrowserPanelTab[]
  // 当前活动标签页 ID
  activeTabId: string | null
}

/** 浏览器原生视图在渲染窗口内容区中的矩形（DIP，相对主窗口内容区左上角）。 */
export interface BrowserPanelBounds {
  x: number
  y: number
  width: number
  height: number
}

/** 浏览器面板操作统一返回结构。 */
export interface BrowserPanelActionResult {
  // 是否成功
  ok: boolean
  // 失败或无权限时的可读提示
  message?: string
  // 操作后的最新状态
  state?: BrowserPanelState
}

/** 创建空浏览器状态（无会话或无标签页时使用）。 */
export function createEmptyBrowserPanelState(conversationId = ''): BrowserPanelState {
  // 返回空标签列表
  return { conversationId, tabs: [], activeTabId: null }
}