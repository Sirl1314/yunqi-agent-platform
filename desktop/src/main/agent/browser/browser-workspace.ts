/**
 * 阶段 23：按会话共享的内置浏览器工作台管理器（单一事实来源）。
 * - 替代原先“每次 Agent 运行新建、结束关闭”的临时驱动：同一会话的 Agent 工具与右侧浏览器面板共用同一个驱动；
 * - 浏览器标签页通过 WebContentsView 嵌入主窗口侧栏，切换会话时挂起旧会话视图、切回时恢复；
 * - 所有入口在 IPC 层先做登录 + 会话归属校验，再把已校验的工作区上下文传进来。
 */
import { join } from 'node:path'
import type { BrowserWindow, Rectangle } from 'electron'
import { ElectronBrowserDriver } from './electron-browser-driver'
import type { BrowserTabInfo } from './browser-driver'
import { getMainWindowRef } from '../../window-ref'
import {
  createEmptyBrowserPanelState,
  type BrowserPanelActionResult,
  type BrowserPanelBounds,
  type BrowserPanelState,
  type BrowserPanelTab
} from '../../../shared/browser-panel'

/** 已校验归属的会话工作区上下文（由 resolveConversationWorkspace 返回）。 */
export interface BrowserWorkspaceContext {
  // 会话 ID
  conversationId: string
  // 当前登录租户 ID
  tenantId: string
  // 当前登录用户 ID
  userId: string
  // 会话工作区根目录
  root: string
}

/** 单个会话的浏览器会话记录。 */
interface BrowserWorkspaceSession {
  // 复合键：租户 + 用户 + 会话
  key: string
  // 归属上下文
  context: BrowserWorkspaceContext
  // 共享浏览器驱动
  driver: ElectronBrowserDriver
}

/** 会话复合键：租户 + 用户 + 会话，防止跨账号串用浏览器。 */
function buildSessionKey(context: BrowserWorkspaceContext): string {
  // 用冒号分隔三段 ID
  return `${context.tenantId}:${context.userId}:${context.conversationId}`
}

/** 把驱动标签信息转换为侧栏面板标签结构。 */
function toPanelTab(tab: BrowserTabInfo): BrowserPanelTab {
  // 补齐布尔字段默认值
  return {
    tabId: tab.tabId,
    title: tab.title,
    url: tab.url,
    active: tab.active,
    loading: tab.loading,
    canGoBack: tab.canGoBack === true,
    canGoForward: tab.canGoForward === true
  }
}

/** 会话级浏览器管理器（主进程单例）。 */
class BrowserWorkspaceManager {
  // 全部活跃会话：复合键 -> 会话记录
  private readonly sessions = new Map<string, BrowserWorkspaceSession>()
  // 当前显示在侧栏的会话键（null 表示没有会话视图可见）
  private activeKey: string | null = null

  /** 确保会话已有共享驱动；创建时绑定主窗口与状态回调。 */
  ensureSession(context: BrowserWorkspaceContext): BrowserWorkspaceSession {
    // 计算复合键
    const key = buildSessionKey(context)
    // 已有会话直接复用
    const existing = this.sessions.get(key)
    // 命中已有会话时更新上下文并移到 Map 末尾（最近使用）
    if (existing) {
      // 更新工作区根目录（会话切换工作区后下载目录随之变化）
      existing.context = context
      // 先删除再重新插入，维持最近使用顺序供淘汰策略使用
      this.sessions.delete(key)
      // 重新插入到末尾
      this.sessions.set(key, existing)
      // 返回已有记录
      return existing
    }
    // 取当前主窗口作为嵌入宿主；窗口不存在时驱动自动退回隐藏宿主
    const hostWindow = getMainWindowRef() ?? undefined
    // 创建共享浏览器驱动：标签页以 WebContentsView 嵌入主窗口侧栏，运行结束不关闭
    const driver = new ElectronBrowserDriver({
      hostWindow,
      workspaceRoot: context.root,
      downloadDir: join(context.root, '.browser', 'downloads'),
      onStateChange: (tabs) => {
        // 状态变化时推送最新快照到主窗口渲染层
        this.pushState(key, tabs)
      }
    })
    // 组装会话记录
    const session: BrowserWorkspaceSession = { key, context, driver }
    // 写入映射
    this.sessions.set(key, session)
    // 控制会话总数，避免长期运行残留过多 Chromium 分区
    this.pruneSessions(key)
    // 返回新会话
    return session
  }

  /** 只读取已有会话状态，不主动创建浏览器驱动。 */
  getState(context: BrowserWorkspaceContext): BrowserPanelState {
    // 计算会话键
    const key = buildSessionKey(context)
    // 查会话记录
    const session = this.sessions.get(key)
    // 无记录返回空状态
    if (!session) return createEmptyBrowserPanelState(context.conversationId)
    // 用驱动标签生成状态
    return this.buildState(session, session.driver.listTabs())
  }

  /** 用驱动标签列表构造对外状态（状态回调路径也可复用，避免重复 listTabs）。 */
  private buildState(session: BrowserWorkspaceSession, tabs: BrowserTabInfo[]): BrowserPanelState {
    // 转换标签结构
    const panelTabs = tabs.map(toPanelTab)
    // 活动标签 ID
    const active = panelTabs.find((tab) => tab.active)?.tabId ?? null
    // 返回状态快照
    return { conversationId: session.context.conversationId, tabs: panelTabs, activeTabId: active }
  }

  /** 驱动状态变化时推送到主窗口渲染层（browser:state 事件）。 */
  private pushState(key: string, tabs: BrowserTabInfo[]): void {
    // 查会话记录
    const session = this.sessions.get(key)
    // 会话已销毁则忽略
    if (!session) return
    // 取主窗口
    const win = getMainWindowRef()
    // 主窗口不可用则忽略
    if (!win) return
    // 组装最新状态
    const state = this.buildState(session, tabs)
    try {
      // 推送到渲染层浏览器面板
      win.webContents.send('browser:state', state)
    } catch {
      // 窗口正在销毁时忽略推送异常
    }
  }

  /** 让指定会话成为侧栏当前可见会话：挂起其他会话视图，恢复当前会话视图。 */
  private focusSession(session: BrowserWorkspaceSession): void {
    // 先挂起其他会话的原生视图，避免多个会话浏览器叠在主窗口上
    for (const [key, item] of this.sessions) {
      // 跳过目标会话
      if (key === session.key) continue
      // 挂起旧会话视图
      item.driver.suspendView()
    }
    // 记录当前活动会话
    this.activeKey = session.key
    // 恢复目标会话视图（只有已上报面板位置时才真正显示）
    session.driver.resumeView()
  }

  /** 隐藏全部会话的浏览器原生视图。 */
  private suspendAll(): void {
    // 遍历全部会话
    for (const item of this.sessions.values()) {
      // 挂起视图
      item.driver.suspendView()
    }
    // 清空活动会话标记
    this.activeKey = null
  }

  /** 阶段 23：渲染层上报浏览器内容区位置/尺寸；传 null 表示新标签页覆盖层或侧栏收起。 */
  setPanelBounds(context: BrowserWorkspaceContext, bounds: BrowserPanelBounds | null): BrowserPanelState {
    // 计算会话键
    const key = buildSessionKey(context)
    // 非法或空的区域：隐藏全部原生视图，露出 DOM 新标签页/空状态
    if (!bounds) {
      this.suspendAll()
      // 返回当前会话状态
      return this.getState(context)
    }
    // 确保会话存在
    const session = this.ensureSession(context)
    // 聚焦该会话
    this.focusSession(session)
    // 转换为 Electron Rectangle（DIP 整数）
    const rect: Rectangle = {
      x: Math.max(0, Math.round(bounds.x)),
      y: Math.max(0, Math.round(bounds.y)),
      width: Math.max(1, Math.round(bounds.width)),
      height: Math.max(1, Math.round(bounds.height))
    }
    // 更新原生视图位置尺寸并显示
    session.driver.setPanelBounds(rect)
    // 返回最新状态
    return this.getState(context)
  }

  /** 阶段 23：侧栏地址栏导航（当前标签内跳转，无标签时新建）。 */
  async navigate(context: BrowserWorkspaceContext, url: string): Promise<BrowserPanelActionResult> {
    // 确保会话存在并聚焦
    const session = this.ensureSession(context)
    // 聚焦当前会话视图
    this.focusSession(session)
    try {
      // 手动导航不额外等待动态渲染，页面事件会持续推送状态
      await session.driver.navigate(url, 0)
      // 返回成功与最新状态
      return { ok: true, state: this.buildState(session, session.driver.listTabs()) }
    } catch (error) {
      // 转换可读错误
      return { ok: false, message: error instanceof Error ? error.message : '打开网页失败', state: this.buildState(session, session.driver.listTabs()) }
    }
  }

  /** 阶段 23：新建标签页并打开地址（侧栏“+”新标签页提交时调用）。 */
  async newTab(context: BrowserWorkspaceContext, url: string): Promise<BrowserPanelActionResult> {
    // 确保会话存在并聚焦
    const session = this.ensureSession(context)
    // 聚焦当前会话视图
    this.focusSession(session)
    try {
      // 新建标签并加载
      await session.driver.newTab(url, 0)
      // 返回成功与最新状态
      return { ok: true, state: this.buildState(session, session.driver.listTabs()) }
    } catch (error) {
      // 转换可读错误
      return { ok: false, message: error instanceof Error ? error.message : '新建标签页失败', state: this.buildState(session, session.driver.listTabs()) }
    }
  }

  /** 阶段 23：切换活动标签页。 */
  async switchTab(context: BrowserWorkspaceContext, tabId: string): Promise<BrowserPanelActionResult> {
    // 查找已有会话（不主动创建）
    const session = this.sessions.get(buildSessionKey(context))
    // 无会话或标签不存在返回可读错误
    if (!session) return { ok: false, message: '内置浏览器尚未打开' }
    try {
      // 聚焦当前会话
      this.focusSession(session)
      // 调用驱动切换标签（内部同步视图显隐与状态事件）
      await session.driver.switchTab(tabId)
      // 返回最新状态
      return { ok: true, state: this.buildState(session, session.driver.listTabs()) }
    } catch (error) {
      // 返回可读错误
      return { ok: false, message: error instanceof Error ? error.message : '切换标签页失败', state: this.buildState(session, session.driver.listTabs()) }
    }
  }

  /** 阶段 23：关闭标签页（不传关闭当前活动标签）。 */
  async closeTab(context: BrowserWorkspaceContext, tabId?: string): Promise<BrowserPanelActionResult> {
    // 查找已有会话
    const session = this.sessions.get(buildSessionKey(context))
    // 无会话返回空状态
    if (!session) return { ok: true, state: createEmptyBrowserPanelState(context.conversationId) }
    try {
      // 关闭指定/活动标签
      await session.driver.closeTab(tabId)
      // 返回最新状态
      return { ok: true, state: this.buildState(session, session.driver.listTabs()) }
    } catch (error) {
      // 返回可读错误
      return { ok: false, message: error instanceof Error ? error.message : '关闭标签页失败', state: this.buildState(session, session.driver.listTabs()) }
    }
  }

  /** 阶段 23：后退/前进/刷新/停止加载统一动作入口。 */
  runNavAction(context: BrowserWorkspaceContext, action: 'back' | 'forward' | 'reload' | 'stop'): BrowserPanelActionResult {
    // 查找已有会话
    const session = this.sessions.get(buildSessionKey(context))
    // 无会话返回可读错误
    if (!session) return { ok: false, message: '内置浏览器尚未打开' }
    // 聚焦当前会话
    this.focusSession(session)
    // 按动作调用驱动
    if (action === 'back') session.driver.goBack()
    // 前进
    else if (action === 'forward') session.driver.goForward()
    // 刷新
    else if (action === 'reload') session.driver.reloadPage()
    // 停止
    else session.driver.stopLoading()
    // 返回最新状态
    return { ok: true, state: this.buildState(session, session.driver.listTabs()) }
  }

  /** 取指定会话当前活动标签地址（“在系统浏览器打开”未传 URL 时使用）。 */
  getActiveUrl(context: BrowserWorkspaceContext): string {
    // 查会话
    const session = this.sessions.get(buildSessionKey(context))
    // 无会话返回空
    if (!session) return ''
    // 找活动标签地址
    return session.driver.listTabs().find((tab) => tab.active)?.url ?? ''
  }

  /** 控制会话总数上限：超出时关闭最久未使用的非当前会话（Map 保持插入顺序，当前会话放最后）。 */
  private pruneSessions(keepKey: string): void {
    // 最多保留的会话浏览器数量（参数集中在此，避免散落魔法数字）
    const maxSessions = 8
    // 未超限直接返回
    if (this.sessions.size <= maxSessions) return
    // 遍历寻找可淘汰会话
    for (const [key, session] of this.sessions) {
      // 达到上限停止
      if (this.sessions.size <= maxSessions) break
      // 跳过当前会话
      if (key === keepKey) continue
      // 关闭淘汰会话浏览器
      void session.driver.close().catch(() => undefined)
      // 从映射移除
      this.sessions.delete(key)
      // 清理活动会话标记
      if (this.activeKey === key) this.activeKey = null
    }
  }

  /** 阶段 23：应用退出或退出登录时关闭全部会话浏览器并释放 Chromium 资源。 */
  disposeAll(): void {
    // 遍历全部会话
    for (const session of this.sessions.values()) {
      // 关闭驱动（失败不影响其余清理）
      void session.driver.close().catch(() => undefined)
    }
    // 清空映射
    this.sessions.clear()
    // 清空活动会话标记
    this.activeKey = null
  }

  /** 阶段 23：关闭指定会话的浏览器（删除会话时调用，失败静默）。 */
  disposeConversation(tenantId: string, userId: string, conversationId: string): void {
    // 计算复合键
    const key = `${tenantId}:${userId}:${conversationId}`
    // 查会话
    const session = this.sessions.get(key)
    // 不存在直接返回
    if (!session) return
    // 从映射移除
    this.sessions.delete(key)
    // 清理活动标记
    if (this.activeKey === key) this.activeKey = null
    // 关闭驱动
    void session.driver.close().catch(() => undefined)
  }
}

/** 全局唯一浏览器工作台管理器实例。 */
export const browserWorkspaceManager = new BrowserWorkspaceManager()