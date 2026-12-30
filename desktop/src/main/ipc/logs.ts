/**
 * 阶段 70：桌面端本地运行日志 IPC（logs:*）。
 * - logs:report：渲染层错误上报，只写本地诊断日志，不读写任何业务数据，登录前也允许写入；
 * - logs:getInfo / logs:openDir / logs:exportBundle：会读取日志目录或弹出保存框，入口统一做登录校验。
 */
import { BrowserWindow, ipcMain } from 'electron'
import { readSession } from '../auth/session-store'
import {
  exportDiagnosticBundle,
  getLoggerInfo,
  openLogDirectory,
  writeRendererLog
} from '../logger'

/** 注册本地运行日志相关 IPC 通道。 */
export function registerLogsIpc(): void {
  // 渲染层日志 / 全局异常上报：允许未登录写入，便于排查登录页或启动阶段的问题
  ipcMain.handle('logs:report', (_event, payload: unknown) => writeRendererLog(payload))
  // 读取日志目录与文件列表（设置页运行日志区块展示）
  ipcMain.handle('logs:getInfo', () => {
    // 读当前登录会话
    const session = readSession()
    // 未登录返回可读错误
    if (!session) return { ok: false, message: '请先登录后再查看运行日志' }
    // 已登录返回日志目录与文件清单
    return getLoggerInfo()
  })
  // 用系统文件管理器打开日志目录
  ipcMain.handle('logs:openDir', async () => {
    // 读当前登录会话
    const session = readSession()
    // 未登录返回可读错误
    if (!session) return { ok: false, message: '请先登录后再打开日志目录' }
    // 调用主进程日志服务打开目录
    return openLogDirectory()
  })
  // 导出诊断包到用户选择的位置
  ipcMain.handle('logs:exportBundle', async (event) => {
    // 读当前登录会话
    const session = readSession()
    // 未登录返回可读错误
    if (!session) return { ok: false, message: '请先登录后再导出诊断包' }
    // 从发起调用的渲染层找到当前窗口，作为保存框父窗口
    const parentWindow = BrowserWindow.fromWebContents(event.sender)
    // 调用主进程日志服务弹出保存框并写入文件
    return exportDiagnosticBundle(parentWindow)
  })
}