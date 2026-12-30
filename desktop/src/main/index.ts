import { app, BrowserWindow, protocol, screen, shell } from 'electron'
import { join } from 'node:path'
import { registerIpcHandlers } from './ipc'
// 阶段 23：产物 HTML 预览自定义协议与共享协议名
import { registerArtifactPreviewProtocol } from './artifact-protocol'
import { ARTIFACT_PREVIEW_SCHEME } from '../shared/artifact-preview'
// 阶段 23：主窗口引用登记与共享浏览器管理器退出清理
import { setMainWindowRef } from './window-ref'
import { browserWorkspaceManager } from './agent/browser/browser-workspace'
// 定时任务调度服务（阶段 8：启动恢复中断任务并周期扫描到期任务）
import { hasRunningScheduledTasks, startScheduler, stopScheduler } from './agent/scheduler/service'
// 阶段 30：桌面端自助更新服务（启动后台检查更新、退出前清理定时器）
import { initUpdater, stopUpdater } from './updater'
// 阶段 32 修复：注册云端网关带鉴权 fetch（动态注入最新登录令牌，401 自动续期重试一次）
import { registerCloudGatewayFetch } from './models/factory'
import { createCloudGatewayAuthorizedFetch } from './cloud-client/cloud-gateway-fetch'
// 阶段 30：判断当前是否有流式对话在运行，用于重启安装前的忙闲检查
import { hasActiveAgentStreams } from './ipc/agent'
// 阶段 30：判断当前是否有后台子 Agent 在运行，用于重启安装前的忙闲检查
import { countActiveBackgroundRuns } from './agent/subagent-background'
// 阶段 19C：后台命令会话管理器（应用退出时统一终止受管进程树）
import { backgroundShellManager } from './agent/tools/background-shell'
// 阶段 20A：应用退出时清理命令快照备份临时目录
import { cleanupSnapshotTmpRoot } from './agent/workspace-snapshot'
// 阶段 20B：应用退出时中止后台子 Agent 并把 running 记录标记为 interrupted
import { shutdownBackgroundManager } from './agent/subagent-background'
import { MemoryEmbeddingService } from './local-db/memory-embedding'
// 阶段 70：主进程本地运行日志（console 落盘、未捕获异常记录）
import { initLogger } from './logger'
// 窗口底色跟随系统/用户主题，避免深色模式拖动边框时露出浅色窗口背景
import { initialWindowBackgroundColor } from './window-theme'

// 阶段 70：节点启动最早期初始化日志服务，保证后续所有 console.* 与异常都能写入本地日志文件
initLogger()

let mainWindow: BrowserWindow | null = null

// 阶段 23：必须在 app ready 之前声明产物预览协议为安全标准协议，iframe 才能按自定义源加载并执行页面脚本
protocol.registerSchemesAsPrivileged([
  {
    scheme: ARTIFACT_PREVIEW_SCHEME,
    privileges: {
      // 按标准 URL 解析，便于路径分段与相对资源解析
      standard: true,
      // 视为安全上下文，避免被混合内容策略拦截
      secure: true,
      // 允许 iframe 内 fetch/XHR 等按同协议加载资源
      supportFetchAPI: true,
      // 允许自定义协议资源作为子资源被加载
      corsEnabled: true,
      // 不绕过页面自身 CSP，保持安全边界
      bypassCSP: false
    }
  }
])

function createWindow(): void {
  // 读取主屏可用区域和系统缩放比例；Electron 的宽高用 DIP，物理像素要乘缩放比例
  const { workAreaSize, scaleFactor } = screen.getPrimaryDisplay()
  // 缩放比例异常时回退 1
  const safeScale = scaleFactor > 0 ? scaleFactor : 1
  // 目标物理尺寸是 1489×936，换算成 DIP 后才是 Electron 要填的宽高
  const targetWidth = Math.round(1489 / safeScale)
  // 高度同样按缩放换算
  const targetHeight = Math.round(936 / safeScale)
  // 不小于 960，同时给屏幕左右各留至少 40px 边距，避免顶满或超出
  const width = Math.max(960, Math.min(targetWidth, workAreaSize.width - 80))
  // 高度不小于 600，同时给屏幕上下留出边距
  const height = Math.max(600, Math.min(targetHeight, workAreaSize.height - 80))
  // 最小宽度放宽到 760，配合侧栏抽屉与聊天区自适应支持更窄窗口
  const minWidth = Math.min(760, width)
  // 最小高度放宽到 560
  const minHeight = Math.min(560, height)
  // 创建主窗口
  mainWindow = new BrowserWindow({
    // 按屏幕计算后的宽度
    width,
    // 按屏幕计算后的高度
    height,
    // 最小宽度
    minWidth,
    // 最小高度
    minHeight,
    // 启动时居中显示
    center: true,
    resizable: true,
    maximizable: true,
    // 窗口底色：启动时先跟随系统深浅色，渲染层加载后再按用户保存的主题同步更新
    backgroundColor: initialWindowBackgroundColor(),
    show: false,
    autoHideMenuBar: true,
    title: '云栖',
    // 窗口与任务栏图标：统一使用云栖品牌图标，开发态与打包态都从应用资源目录读取
    icon: join(app.getAppPath(), 'resources', 'icons', 'icon.png'),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  mainWindow.once('ready-to-show', () => mainWindow?.show())

  // 阶段 23：登记当前主窗口，供浏览器侧栏 WebContentsView 宿主与状态推送使用
  setMainWindowRef(mainWindow)
  // 主窗口关闭时清理引用，避免管理器向已销毁窗口挂载视图或发送消息
  mainWindow.on('closed', () => {
    // 清空全局窗口引用
    setMainWindowRef(null)
    // 清空本地引用
    mainWindow = null
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    // 阶段 23：HTML 产物预览等沙箱页面也可能触发 window.open，仅允许用系统浏览器打开 http/https 外链
    try {
      // 解析目标地址
      const target = new URL(details.url)
      // 只放行 http/https，阻止 file/javascript 等本地协议外链被系统错误拉起
      if (target.protocol === 'http:' || target.protocol === 'https:') void shell.openExternal(details.url)
    } catch {
      // 非法 URL 直接忽略
    }
    // 始终禁止在应用内新建窗口
    return { action: 'deny' }
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  // 阶段 32 修复：在任何模型调用之前注册云端网关带鉴权 fetch，保证长任务令牌到期能自动续期重试
  registerCloudGatewayFetch(createCloudGatewayAuthorizedFetch())
  // 阶段 23：注册产物预览协议处理器（鉴权 + 工作区边界校验）
  registerArtifactPreviewProtocol()
  registerIpcHandlers()
  // 阶段 20D：配置记忆语义 embedding 的本地模型缓存目录（模型只落到用户数据目录，不污染安装目录）
  MemoryEmbeddingService.get().configure({ cacheDir: join(app.getPath('userData'), 'embedding-cache') })
  // 阶段 20D：后台预热本地 embedding 模型（下载/加载不阻塞启动与对话，未就绪时召回自动词法降级）
  void MemoryEmbeddingService.get().prewarm()
  // 启动定时任务调度器：恢复上次退出遗留任务并开始周期扫描
  startScheduler(app.getPath('userData'))
  createWindow()
  // 阶段 30：初始化桌面端自助更新（打包版延迟静默检查 + 周期检查；开发模式仅暴露状态）
  initUpdater({
    // 任一 Agent 任务在运行都禁止立即重启安装，避免打断用户长任务
    isBusy: () => hasActiveAgentStreams() || countActiveBackgroundRuns() > 0 || hasRunningScheduledTasks()
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// 应用退出前停止调度器与本地数据库连接
app.on('before-quit', () => {
  // 阶段 23：关闭全部会话浏览器 WebContentsView，释放 Chromium 资源
  browserWorkspaceManager.disposeAll()
  // 停止定时扫描
  stopScheduler()
  // 阶段 30：清理更新检查定时器
  stopUpdater()
  // 阶段 19C：终止全部后台命令会话进程树，避免应用退出后遗留常驻进程
  backgroundShellManager.disposeAll()
  // 阶段 20A：清理命令快照备份临时目录，避免残留占用磁盘
  cleanupSnapshotTmpRoot()
  // 阶段 20B：中止后台子 Agent 并把 running 记录标记为 interrupted
  shutdownBackgroundManager(null)
})