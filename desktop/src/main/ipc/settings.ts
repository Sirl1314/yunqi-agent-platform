import { ipcMain } from 'electron'

// 阶段 3 接入：本地设置读写，敏感值走 safeStorage。
export function registerSettingsIpc(): void {
  ipcMain.handle('settings:get', () => ({
    apiBaseUrl: 'http://localhost:8000',
    model: 'deepseek-chat'
  }))
  ipcMain.handle('settings:set', () => ({ ok: true }))
}