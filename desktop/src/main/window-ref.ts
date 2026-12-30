/**
 * 阶段 23：主窗口引用单一事实来源。
 * - 主进程入口创建窗口后登记，IPC/浏览器工作台管理器读取，避免循环依赖 main/index.ts 与 ipc/*。
 */
import type { BrowserWindow } from 'electron'

// 当前主窗口引用（未创建或已销毁时为 null）
let mainWindowRef: BrowserWindow | null = null

/** 登记主窗口引用（创建窗口后调用；传 null 表示窗口关闭）。 */
export function setMainWindowRef(window: BrowserWindow | null): void {
  // 保存引用
  mainWindowRef = window
}

/** 获取当前未销毁的主窗口；不存在时返回 null。 */
export function getMainWindowRef(): BrowserWindow | null {
  // 已销毁窗口视为不可用
  if (mainWindowRef && mainWindowRef.isDestroyed()) return null
  // 返回当前主窗口
  return mainWindowRef
}