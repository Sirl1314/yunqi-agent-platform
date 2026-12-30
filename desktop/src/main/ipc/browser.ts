/**
 * 阶段 23：右侧工作台内置浏览器 IPC。
 * - 所有读写入口先经 resolveConversationWorkspace 做登录 + 会话归属校验，再交给会话级浏览器管理器；
 * - 支持获取状态、上报原生视图位置、地址栏导航、新标签、切换/关闭标签、前进后退刷新、系统浏览器打开；
 * - 任一失败返回可读 message 与当前状态，渲染层不直接接触 Electron 视图对象。
 */
import { ipcMain, shell } from 'electron'
import { resolveConversationWorkspace } from './conversation-workspace'
import { browserWorkspaceManager, type BrowserWorkspaceContext } from '../agent/browser/browser-workspace'
import { normalizeBrowserUrl } from '../agent/browser/browser-utils'
import { createEmptyBrowserPanelState, type BrowserPanelActionResult, type BrowserPanelBounds, type BrowserPanelState } from '../../shared/browser-panel'

/** 未登录或会话归属校验失败时的统一返回。 */
function resolveBrowserContext(conversationId: unknown): { context?: BrowserWorkspaceContext; error?: string } {
  // 会话 ID 转字符串去空白
  const id = typeof conversationId === 'string' ? conversationId.trim() : ''
  // 复用统一会话工作区鉴权（同时拿到租户、用户与工作区根目录）
  const resolved = resolveConversationWorkspace(id, '请先登录后再使用内置浏览器')
  // 鉴权失败返回原因
  if (resolved.error || !resolved.root || !resolved.tenantId || !resolved.userId) {
    // 返回统一可读错误
    return { error: resolved.error || '无法访问当前会话' }
  }
  // 返回已校验上下文
  return { context: { conversationId: id, tenantId: resolved.tenantId, userId: resolved.userId, root: resolved.root } }
}

/** 校验失败时构造带空状态的返回。 */
function failWithEmpty(conversationId: unknown, message: string): BrowserPanelActionResult {
  // 会话 ID 做安全转换
  const id = typeof conversationId === 'string' ? conversationId.trim() : ''
  // 返回失败结果与空状态
  return { ok: false, message, state: createEmptyBrowserPanelState(id) }
}

/** 注册内置浏览器侧栏 IPC（应用启动时调用一次）。 */
export function registerBrowserIpc(): void {
  // 读取当前会话浏览器标签状态（不主动创建驱动）
  ipcMain.handle('browser:getState', (_event, payload: { conversationId?: string }): BrowserPanelActionResult => {
    // 鉴权并取上下文
    const { context, error } = resolveBrowserContext(payload?.conversationId)
    // 未登录或无权访问时返回空状态与提示
    if (!context) return failWithEmpty(payload?.conversationId, error || '请先登录后再使用内置浏览器')
    try {
      // 返回已有会话状态（无会话即空状态）
      return { ok: true, state: browserWorkspaceManager.getState(context) }
    } catch (err) {
      // 异常转可读错误
      return failWithEmpty(payload?.conversationId, err instanceof Error ? err.message : '读取浏览器状态失败')
    }
  })

  // 上报浏览器原生视图在渲染层内容区中的位置/尺寸；传 null 隐藏原生视图
  ipcMain.handle('browser:setBounds', (_event, payload: { conversationId?: string; bounds?: BrowserPanelBounds | null }): BrowserPanelActionResult => {
    // 鉴权并取上下文
    const { context, error } = resolveBrowserContext(payload?.conversationId)
    // 鉴权失败返回
    if (!context) return failWithEmpty(payload?.conversationId, error || '请先登录后再使用内置浏览器')
    try {
      // 取入参区域
      const raw = payload?.bounds
      // 校验并收敛区域数值，防止异常值把视图放到窗口外
      const bounds: BrowserPanelBounds | null =
        raw && Number.isFinite(raw.x) && Number.isFinite(raw.y) && Number.isFinite(raw.width) && Number.isFinite(raw.height)
          ? {
              x: Math.max(0, Math.min(20000, Math.round(raw.x))),
              y: Math.max(0, Math.min(20000, Math.round(raw.y))),
              width: Math.max(0, Math.min(20000, Math.round(raw.width))),
              height: Math.max(0, Math.min(20000, Math.round(raw.height)))
            }
          : null
      // 更新原生视图位置与显隐
      const state: BrowserPanelState = browserWorkspaceManager.setPanelBounds(context, bounds)
      // 返回最新状态
      return { ok: true, state }
    } catch (err) {
      // 异常转可读错误
      return failWithEmpty(payload?.conversationId, err instanceof Error ? err.message : '更新浏览器视图位置失败')
    }
  })

  // 地址栏导航：已有活动标签时在当前标签内跳转，否则新建
  ipcMain.handle('browser:navigate', async (_event, payload: { conversationId?: string; url?: string }): Promise<BrowserPanelActionResult> => {
    // 鉴权
    const { context, error } = resolveBrowserContext(payload?.conversationId)
    // 鉴权失败返回
    if (!context) return failWithEmpty(payload?.conversationId, error || '请先登录后再使用内置浏览器')
    try {
      // 规范化并校验地址（仅允许 http/https，缺协议自动补 https://）
      const url = normalizeBrowserUrl(payload?.url ?? '')
      // 交给管理器在当前标签导航
      return await browserWorkspaceManager.navigate(context, url)
    } catch (err) {
      // 地址非法或加载失败返回可读提示
      return { ok: false, message: err instanceof Error ? err.message : '打开网页失败', state: browserWorkspaceManager.getState(context) }
    }
  })

  // 新建标签页并打开地址（“+”新标签页提交）
  ipcMain.handle('browser:newTab', async (_event, payload: { conversationId?: string; url?: string }): Promise<BrowserPanelActionResult> => {
    // 鉴权
    const { context, error } = resolveBrowserContext(payload?.conversationId)
    // 鉴权失败返回
    if (!context) return failWithEmpty(payload?.conversationId, error || '请先登录后再使用内置浏览器')
    try {
      // 校验地址
      const url = normalizeBrowserUrl(payload?.url ?? '')
      // 新建标签页加载
      return await browserWorkspaceManager.newTab(context, url)
    } catch (err) {
      // 地址非法或加载失败返回可读提示
      return { ok: false, message: err instanceof Error ? err.message : '新建标签页失败', state: browserWorkspaceManager.getState(context) }
    }
  })

  // 切换活动标签页
  ipcMain.handle('browser:switchTab', async (_event, payload: { conversationId?: string; tabId?: string }): Promise<BrowserPanelActionResult> => {
    // 鉴权
    const { context, error } = resolveBrowserContext(payload?.conversationId)
    // 鉴权失败返回
    if (!context) return failWithEmpty(payload?.conversationId, error || '请先登录后再使用内置浏览器')
    // 标签 ID 必须是非空字符串
    const tabId = typeof payload?.tabId === 'string' ? payload.tabId.trim() : ''
    // 缺少标签 ID
    if (!tabId) return { ok: false, message: '缺少标签页 ID', state: browserWorkspaceManager.getState(context) }
    // 调用管理器切换
    return browserWorkspaceManager.switchTab(context, tabId)
  })

  // 关闭指定标签页（未传关闭当前活动标签）
  ipcMain.handle('browser:closeTab', async (_event, payload: { conversationId?: string; tabId?: string }): Promise<BrowserPanelActionResult> => {
    // 鉴权
    const { context, error } = resolveBrowserContext(payload?.conversationId)
    // 鉴权失败返回
    if (!context) return failWithEmpty(payload?.conversationId, error || '请先登录后再使用内置浏览器')
    // 标签 ID 可选
    const tabId = typeof payload?.tabId === 'string' && payload.tabId.trim() ? payload.tabId.trim() : undefined
    // 调用管理器关闭
    return browserWorkspaceManager.closeTab(context, tabId)
  })

  // 前进/后退/刷新/停止加载动作
  ipcMain.handle('browser:navAction', (_event, payload: { conversationId?: string; action?: string }): BrowserPanelActionResult => {
    // 鉴权
    const { context, error } = resolveBrowserContext(payload?.conversationId)
    // 鉴权失败返回
    if (!context) return failWithEmpty(payload?.conversationId, error || '请先登录后再使用内置浏览器')
    try {
      // 白名单校验动作
      const action = payload?.action
      // 只接受四种合法动作
      if (action !== 'back' && action !== 'forward' && action !== 'reload' && action !== 'stop') {
        // 非法动作返回错误
        return { ok: false, message: '不支持的浏览器操作', state: browserWorkspaceManager.getState(context) }
      }
      // 调用管理器执行
      return browserWorkspaceManager.runNavAction(context, action)
    } catch (err) {
      // 异常转可读错误
      return { ok: false, message: err instanceof Error ? err.message : '浏览器操作失败', state: browserWorkspaceManager.getState(context) }
    }
  })

  // 在系统默认浏览器中打开当前页面或指定地址
  ipcMain.handle('browser:openExternal', async (_event, payload: { conversationId?: string; url?: string }): Promise<BrowserPanelActionResult> => {
    // 鉴权
    const { context, error } = resolveBrowserContext(payload?.conversationId)
    // 鉴权失败返回
    if (!context) return failWithEmpty(payload?.conversationId, error || '请先登录后再使用内置浏览器')
    try {
      // 优先用传入地址，未传时取当前活动标签地址
      const candidate = (payload?.url && payload.url.trim()) || browserWorkspaceManager.getActiveUrl(context)
      // 规范化并校验地址
      const url = normalizeBrowserUrl(candidate)
      // 交给系统默认浏览器打开
      await shell.openExternal(url)
      // 返回成功与最新状态
      return { ok: true, state: browserWorkspaceManager.getState(context) }
    } catch (err) {
      // 地址非法或打开失败返回可读提示
      return { ok: false, message: err instanceof Error ? err.message : '无法打开外部浏览器', state: browserWorkspaceManager.getState(context) }
    }
  })
}