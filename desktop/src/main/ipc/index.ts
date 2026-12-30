import { app, ipcMain } from 'electron'
import { registerAgentIpc } from './agent'
import { registerAuthIpc } from './auth'
import { registerLocalDbIpc } from './localdb'
import { registerMcpIpc } from './mcp'
import { registerModelsIpc } from './models'
import { registerSkillIpc } from './skill'
import { registerSettingsIpc } from './settings'
import { registerUsageIpc } from './usage'
import { registerUsersIpc } from './users'
// 工作区相关 IPC（阶段 5F：工作区目录切换与文件浏览）
import { registerWorkspaceIpc } from './workspace'
// 项目相关 IPC（阶段 5F 修订：项目列表、创建、更新、删除与打开工作目录）
import { registerProjectsIpc } from './projects'
// 附件选择 IPC（阶段 5F 修订：上传文件或图片、添加文件夹）
import { registerAttachmentsIpc } from './attachments'
// 市场与在线导入 IPC（阶段 5G：官方市场、第三方市场源、链接/Git/本地包/JSON 导入）
import { registerMarketIpc } from './market'
// 长期记忆 IPC（阶段 7：memory:list/save/delete/clear）
import { registerMemoryIpc } from './memories'
// 工具级权限规则 IPC（阶段 7：permissionRules:list/save/delete）
import { registerPermissionRulesIpc } from './permission-rules'
// 定时任务 IPC（阶段 8：scheduler:list/save/delete/toggle/runNow/runs）
import { registerSchedulerIpc } from './scheduler'
// 自定义智能体配置 IPC（阶段 13：agents:list/save/delete）
import { registerAgentsIpc } from './agents'
// 自定义子 Agent 定义 IPC（阶段 16D：subagents:list/save/delete）
import { registerSubagentsIpc } from './subagents'
// 管理员云端模型配置 IPC（阶段 13 补强十三：渠道管理与试用额度）
import { registerAdminLlmIpc } from './admin-llm'
// 文件修改历史 IPC（阶段 14B：diff 列表与回滚）
import { registerFileHistoryIpc } from './file-history'
// 任务产物工作台 IPC（阶段 14D：工作区产物列表、预览、定位与导出）
import { registerArtifactIpc } from './artifacts'
// Agent 性能评测 IPC（阶段 14E：真实运行指标汇总与验收）
import { registerEvalIpc } from './eval'
// 阶段 40：助手回答用户反馈 IPC（feedback:set / feedback:list）
import { registerFeedbackIpc } from './feedback'
// 生命周期 Hooks IPC（阶段 16C：hooks:list/save/delete）
import { registerHooksIpc } from './hooks'
// 组织管理 IPC（阶段 21G：平台管理员视角）
import { registerOrgIpc } from './org'
// 阶段 23：右侧工作台内置浏览器 IPC（browser:*）
import { registerBrowserIpc } from './browser'
// 阶段 27：平台运营、信息中心与官方智能体 IPC
import { registerPlatformOpsIpc } from './platform-ops'
// 阶段 30：桌面端自助更新 IPC（updater:getState/check/quitAndInstall/setAutoCheck）
import { registerUpdaterIpc } from './updater'
// 阶段 32：对话摘要（概览）IPC（conversation:overview / conversation:stopBackgroundShell）
import { registerConversationOverviewIpc } from './conversation-overview'
// 阶段 33：主对话多智能体路由设置、审计与专家解绑 IPC
import { registerMultiAgentIpc } from './multi-agent'
// 阶段 46：员工培训中心 IPC
import { registerTrainingIpc } from './training'
// 阶段 57：资料库 IPC
import { registerLibraryIpc } from './library'
// 阶段 70：本地运行日志 IPC（logs:report/getInfo/openDir/exportBundle）
import { registerLogsIpc } from './logs'
// 主窗口引用：主题切换时同步窗口底色，避免深色模式拖动边框露出浅色底
import { getMainWindowRef } from '../window-ref'
// 窗口主题同步工具：同步窗口底色与原生主题（标题栏、右键菜单、滚动条跟随应用主题）
import { applyWindowTheme, parseWindowThemeMode } from '../window-theme'

/** 构造开机自启注册参数：开发环境需要带上应用目录参数，打包后直接启动可执行文件。 */
function getAutoLaunchOptions(): { path: string; args: string[] } {
  // 打包后直接使用当前可执行文件
  if (app.isPackaged) return { path: process.execPath, args: [] }
  // 开发环境用 electron.exe 启动当前项目目录
  return { path: process.execPath, args: [app.getAppPath()] }
}

/** 读取当前开机自启状态：必须用与写入时一致的 path/args 校验，避免开发环境读不到。 */
function readAutoLaunchEnabled(): boolean {
  // 取当前启动参数
  const options = getAutoLaunchOptions()
  // 查询系统登录项状态
  return app.getLoginItemSettings(options).openAtLogin
}

export function registerIpcHandlers(): void {
  ipcMain.handle('system:ping', () => ({
    ok: true,
    at: new Date().toISOString()
  }))
  // 读取开机自动启动状态
  ipcMain.handle('system:getAutoLaunch', () => ({
    // 返回系统真实状态
    openAtLogin: readAutoLaunchEnabled()
  }))
  // 开启或关闭开机自动启动
  ipcMain.handle('system:setAutoLaunch', (_event, enabled: unknown) => {
    // 参数必须是布尔值，避免渲染层误传字符串
    if (typeof enabled !== 'boolean') throw new Error('开机自启参数无效')
    // 取启动参数
    const options = getAutoLaunchOptions()
    // 写入系统登录项
    app.setLoginItemSettings({ openAtLogin: enabled, ...options })
    // 回读系统状态，保证界面展示与实际一致
    return { openAtLogin: readAutoLaunchEnabled() }
  })
  // 渲染层主题切换时同步主窗口底色与原生主题：深色模式拖动边框不再露出浅色窗口背景，Windows 原生标题栏/菜单/滚动条跟随应用主题
  ipcMain.handle('system:setTheme', (_event, payload: unknown) => {
    // 从负载中安全读取 dark 布尔值，参数异常时按浅色处理
    const dark = (payload as { dark?: unknown } | undefined)?.dark === true
    // 读取可选的完整主题模式（light/dark/system），非法值返回 null 交由 applyWindowTheme 按 dark 推断
    const mode = parseWindowThemeMode((payload as { mode?: unknown } | undefined)?.mode)
    // 更新主窗口底色与原生主题
    applyWindowTheme(getMainWindowRef(), dark, mode)
    // 返回统一成功结果
    return { ok: true }
  })

  // 注册登录、恢复会话、登出
  registerAuthIpc()
  // 注册本地会话与消息 IPC（localdb:*），入口统一鉴权
  registerLocalDbIpc()
  registerAgentIpc()
  registerMcpIpc()
  // 注册模型配置 IPC
  registerModelsIpc()
  registerSkillIpc()
  registerSettingsIpc()
  // 注册用量汇总与本地用量补报 IPC（usage:*）
  registerUsageIpc()
  // 注册个人资料（头像+昵称）IPC
  registerUsersIpc()
  // 注册会话工作区 IPC（workspace:*）
  registerWorkspaceIpc()
  // 注册项目 IPC（projects:*）
  registerProjectsIpc()
  // 注册附件选择 IPC（attachments:*）
  registerAttachmentsIpc()
  // 注册市场与在线导入 IPC（market:*）
  registerMarketIpc()
  // 注册长期记忆 IPC（memory:*）
  registerMemoryIpc()
  // 注册工具权限规则 IPC（permissionRules:*）
  registerPermissionRulesIpc()
  // 注册定时任务 IPC（scheduler:*）
  registerSchedulerIpc()
  // 注册自定义智能体配置 IPC（agents:*）
  registerAgentsIpc()
  // 阶段 16D：注册自定义子 Agent 定义 IPC（subagents:*）
  registerSubagentsIpc()
  // 注册管理员云端模型配置 IPC（adminLlm:*）
  registerAdminLlmIpc()
  // 注册文件修改历史 IPC（fileHistory:*）
  registerFileHistoryIpc()
  // 注册任务产物工作台 IPC（artifacts:*）
  registerArtifactIpc()
  // 注册 Agent 性能评测 IPC（eval:*）
  // 阶段 16C：生命周期 Hooks 管理 IPC
  registerHooksIpc()
  // 阶段 21G：组织管理 IPC（org:*，平台管理员视角）
  registerOrgIpc()
  // 阶段 23：右侧工作台内置浏览器（browser:*，按会话共享 WebContentsView）
  registerBrowserIpc()
  registerEvalIpc()
  // 阶段 40：注册助手回答用户反馈 IPC
  registerFeedbackIpc()
  // 阶段 27：注册 Token 发放、信息中心/公告与官方智能体 IPC
  registerPlatformOpsIpc()
  // 阶段 30：注册桌面端自助更新 IPC（状态查询、手动检查、重启安装、自动检查开关）
  registerUpdaterIpc()
  // 阶段 32：注册对话摘要（概览）IPC（聚合面板数据与停止后台命令会话）
  registerConversationOverviewIpc()
  // 阶段 33：注册主对话多智能体路由设置、审计与专家解绑 IPC
  registerMultiAgentIpc()
  // 阶段 46：注册员工培训中心 IPC
  registerTrainingIpc()
  // 阶段 57：注册资料库 IPC
  registerLibraryIpc()
  // 阶段 70：注册本地运行日志 IPC
  registerLogsIpc()
}