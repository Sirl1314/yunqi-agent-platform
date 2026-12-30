/**
 * 阶段 30：桌面端自助更新 IPC。
 * 只做参数校验与转发，真实状态机在 main/updater/index.ts 中维护。
 */
import { ipcMain } from 'electron'
import {
  checkForUpdatesNow,
  getUpdaterState,
  quitAndInstallUpdate,
  setAutoCheck
} from '../updater'

/** 注册桌面端更新相关 IPC 通道。 */
export function registerUpdaterIpc(): void {
  // 读取当前更新状态快照（关于页与全局提示共用）
  ipcMain.handle('updater:getState', () => getUpdaterState())
  // 手动检查更新（发现新版本会自动后台下载）
  ipcMain.handle('updater:check', () => checkForUpdatesNow())
  // 立即重启并安装已下载的新版本
  ipcMain.handle('updater:quitAndInstall', () => quitAndInstallUpdate())
  // 打开或关闭后台自动检查更新
  ipcMain.handle('updater:setAutoCheck', (_event, enabled: unknown) => {
    // 参数必须是布尔值，避免渲染层误传字符串
    if (typeof enabled !== 'boolean') throw new Error('自动检查更新参数无效')
    // 写入偏好并返回最新状态
    return setAutoCheck(enabled)
  })
}