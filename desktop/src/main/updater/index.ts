/**
 * 阶段 30：桌面端自助更新服务（electron-updater + 自建云端 generic 更新源）。
 *
 * 设计要点（对应 docs/06 阶段 30 记录）：
 * 1. 更新源与云端 API 同源：`<cloud-origin>/updates/desktop/win`，nginx 静态托管 latest.yml 与 NSIS 安装包；
 * 2. 默认开启后台静默检查（启动后延迟 + 每 4 小时）并自动下载，差量补丁由 electron-updater 按 blockmap 自动完成；
 * 3. 下载完成后不强行打断用户：正常退出应用时自动安装；「立即重启更新」前检查是否有正在运行的 Agent 任务；
 * 4. 安全：支持 HTTP/HTTPS 自建更新源（无域名内测可直接 HTTP），安装包 sha512 由 electron-updater 校验；
 * 5. 渲染层只消费推送的状态快照（单一事实来源），开发模式返回 unsupported，不伪造可用更新。
 */
import { app, BrowserWindow } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { autoUpdater } from 'electron-updater'
import type { ProgressInfo, UpdateInfo } from 'electron-updater'
import { UPDATE_FEED_URL } from '../cloud-config'
import {
  UPDATER_CONFIG,
  clampPercent,
  createInitialUpdaterState,
  describeUpdaterError,
  normalizeReleaseNotes,
  parseUpdaterPrefs,
  validateUpdateFeedUrl,
  type UpdaterInstallResult,
  type UpdaterPrefs,
  type UpdaterState
} from '../../shared/updater'

/** 更新器运行上下文：由 main/index.ts 注入，避免 updater 直接依赖 Agent 调度模块形成环。 */
interface UpdaterRuntime {
  /** 判断当前是否有正在运行的 Agent 任务（流式对话 / 后台子 Agent / 定时任务） */
  isBusy: () => boolean
}

/** 更新偏好文件名（保存在 userData 根目录，跨账号共享同一台机器的更新设置） */
const PREFS_FILE_NAME = 'updater-prefs.json'

/** 运行上下文（未初始化时为空） */
let runtime: UpdaterRuntime | null = null

/** 当前状态快照（主进程唯一事实来源） */
let state: UpdaterState | null = null

/** 首次静默检查定时器 */
let firstCheckTimer: NodeJS.Timeout | null = null

/** 周期静默检查定时器 */
let cycleCheckTimer: NodeJS.Timeout | null = null

/** 最近一次手动检查的时间戳，用于冷却防连点 */
let lastManualCheckAt = 0

/** electron-updater 事件是否已经绑定（只绑定一次） */
let eventsWired = false

/** 更新源校验失败原因（null 表示校验通过） */
let feedError: string | null = null

/** 更新偏好文件绝对路径 */
function prefsFilePath(): string {
  // 固定放在用户数据目录根下
  return join(app.getPath('userData'), PREFS_FILE_NAME)
}

/** 读取更新偏好：文件不存在或损坏时回退默认（自动检查开启）。 */
function readPrefs(): UpdaterPrefs {
  try {
    // 读取文件内容交给纯函数解析
    return parseUpdaterPrefs(readFileSync(prefsFilePath(), 'utf-8'))
  } catch {
    // 首次启动或读取失败按默认值处理
    return parseUpdaterPrefs(null)
  }
}

/** 写入更新偏好：失败只记日志，不影响当前会话使用。 */
function writePrefs(prefs: UpdaterPrefs): void {
  try {
    // 以 UTF-8 JSON 覆盖写入
    writeFileSync(prefsFilePath(), JSON.stringify(prefs, null, 2), 'utf-8')
  } catch (error) {
    // 偏好写入失败不阻断功能
    console.error('[updater] 写入更新偏好失败:', error)
  }
}

/** 把当前状态推送给所有存活窗口（关于页与全局提示共用这份推送）。 */
function broadcastState(): void {
  // 没有状态快照时不推送
  if (!state) return
  // 遍历全部窗口
  for (const win of BrowserWindow.getAllWindows()) {
    // 跳过已销毁窗口
    if (win.isDestroyed()) continue
    // 发送状态快照
    win.webContents.send('updater:state', state)
  }
}

/** 合并更新状态字段并广播；状态尚未初始化时忽略。 */
function patchState(patch: Partial<UpdaterState>): void {
  // 没有状态不处理
  if (!state) return
  // 合并新字段生成新快照（保证引用变化触发渲染层更新）
  state = { ...state, ...patch }
  // 推送给渲染层
  broadcastState()
}

/** 把未知异常翻译成状态里的 errorMessage 并切到错误阶段。 */
function handleUpdaterError(error: unknown, extra?: Partial<UpdaterState>): void {
  // 输出技术日志便于排查（渲染层只看到中文提示）
  console.error('[updater] 更新失败:', error)
  // 写入错误阶段与可读原因
  patchState({
    phase: 'error',
    errorMessage: describeUpdaterError(error),
    percent: undefined,
    bytesPerSecond: undefined,
    ...extra
  })
}

/** 绑定 electron-updater 事件：把底层事件翻译成统一状态快照。 */
function wireUpdaterEvents(): void {
  // 只绑定一次
  if (eventsWired) return
  // 标记已绑定
  eventsWired = true
  // 发现更新后自动下载（主流桌面客户端默认行为：后台静默下载，不打扰用户）
  autoUpdater.autoDownload = true
  // 用户正常退出应用时自动安装已下载的更新
  autoUpdater.autoInstallOnAppQuit = true
  // 统一日志前缀，便于在开发日志中检索
  autoUpdater.logger = {
    // 普通信息
    info: (message?: unknown) => console.log('[updater]', message),
    // 警告信息
    warn: (message?: unknown) => console.warn('[updater]', message),
    // 错误信息
    error: (message?: unknown) => console.error('[updater]', message),
    // 调试信息
    debug: (message: string) => console.debug('[updater]', message)
  }
  // 开始检查更新
  autoUpdater.on('checking-for-update', () => {
    // 清掉上一次的失败提示
    patchState({ phase: 'checking', errorMessage: undefined })
  })
  // 发现新版本（随后会自动开始下载）
  autoUpdater.on('update-available', (info: UpdateInfo) => {
    // 记录新版本信息并进入下载阶段
    patchState({
      phase: 'downloading',
      latestVersion: info.version,
      releaseNotes: normalizeReleaseNotes((info as { releaseNotes?: unknown }).releaseNotes),
      releaseDate: String(info.releaseDate ?? ''),
      percent: 0,
      transferredBytes: 0,
      totalBytes: undefined,
      bytesPerSecond: undefined,
      errorMessage: undefined,
      checkedAt: Date.now()
    })
  })
  // 已是最新版本
  autoUpdater.on('update-not-available', () => {
    // 清掉新版本相关字段，避免界面残留旧信息
    patchState({
      phase: 'not-available',
      latestVersion: undefined,
      releaseNotes: undefined,
      releaseDate: undefined,
      percent: undefined,
      transferredBytes: undefined,
      totalBytes: undefined,
      bytesPerSecond: undefined,
      errorMessage: undefined,
      checkedAt: Date.now()
    })
  })
  // 下载进度变化
  autoUpdater.on('download-progress', (progress: ProgressInfo) => {
    // 写入百分比与速率
    patchState({
      phase: 'downloading',
      percent: clampPercent(progress.percent),
      transferredBytes: progress.transferred,
      totalBytes: progress.total,
      bytesPerSecond: progress.bytesPerSecond
    })
  })
  // 新版本下载完成
  autoUpdater.on('update-downloaded', (info: UpdateInfo) => {
    // 读取本次或之前记录的更新说明
    const notes = normalizeReleaseNotes((info as { releaseNotes?: unknown }).releaseNotes)
    // 进入已下载阶段，等待用户重启或退出应用时安装
    patchState({
      phase: 'downloaded',
      latestVersion: info.version,
      releaseNotes: notes || state?.releaseNotes || '',
      releaseDate: String(info.releaseDate ?? state?.releaseDate ?? ''),
      percent: 100,
      transferredBytes: state?.totalBytes,
      bytesPerSecond: undefined,
      errorMessage: undefined,
      checkedAt: Date.now()
    })
  })
  // 检查或下载异常
  autoUpdater.on('error', (error: Error) => {
    // 统一翻译为可读错误
    handleUpdaterError(error)
  })
  // 指定 generic 更新源（覆盖 app-update.yml 中打包时的占位地址）
  autoUpdater.setFeedURL({ provider: 'generic', url: state?.feedUrl || UPDATE_FEED_URL })
}

/** 后台自动检查入口：仅在开启自动检查、打包版、更新源有效且当前空闲时触发。 */
async function maybeAutoCheck(): Promise<void> {
  // 状态或上下文缺失时不处理
  if (!state || !runtime) return
  // 关闭自动检查时不触发
  if (!state.autoCheck) return
  // 开发模式不检查
  if (!state.packaged) return
  // 更新源配置错误时不重复请求
  if (feedError) return
  // 正在检查、下载或已下载就绪时不重复触发
  if (state.phase === 'checking' || state.phase === 'downloading' || state.phase === 'downloaded') return
  // 走统一检查流程
  await runUpdateCheck()
}

/** 真正调用 electron-updater 检查更新，并把异常收口成错误状态。 */
async function runUpdateCheck(): Promise<UpdaterState | null> {
  // 状态缺失直接返回
  if (!state) return null
  // 更新源无效时直接展示配置错误，不发请求
  if (feedError) {
    // 写入错误阶段
    patchState({ phase: 'error', errorMessage: feedError })
    // 返回最新状态
    return state
  }
  // 进入检查中
  patchState({ phase: 'checking', errorMessage: undefined })
  try {
    // 检查更新（autoDownload=true 时发现新版本会自动开始下载）
    await autoUpdater.checkForUpdates()
  } catch (error) {
    // 统一收口成可读错误状态
    handleUpdaterError(error)
  }
  // 返回检查后的状态快照
  return state
}

/**
 * 初始化更新器（应用 ready 且注册完 IPC 之后调用一次）。
 * @param options.isBusy 判断当前是否有正在运行的 Agent 任务
 */
export function initUpdater(options: UpdaterRuntime): void {
  // 已初始化则跳过，保证幂等
  if (runtime) return
  // 保存运行上下文
  runtime = options
  // 读取用户偏好
  const prefs = readPrefs()
  // 是否打包安装版
  const packaged = app.isPackaged
  // 当前版本号取自打包的 package.json
  const currentVersion = app.getVersion()
  // 先构造初始状态
  state = createInitialUpdaterState({
    currentVersion,
    packaged,
    autoCheck: prefs.autoCheck,
    feedUrl: UPDATE_FEED_URL
  })
  // 开发模式：不接入真实更新源，仅保留状态供关于页展示
  if (!packaged) return
  // 校验更新源地址（支持 HTTP/HTTPS，单机公网 IP 无域名内测部署直接走 HTTP）
  const checked = validateUpdateFeedUrl(UPDATE_FEED_URL)
  // 校验失败：记录原因并进入错误阶段，关于页会提示具体配置问题
  if (!checked.ok) {
    // 保存失败原因
    feedError = checked.reason
    // 写入错误状态（同步给稍后打开的窗口，由 getUpdaterState 读取）
    state = { ...state, phase: 'error', errorMessage: checked.reason }
    // 无需绑定事件与定时器
    return
  }
  // 校验通过：把规范化地址写回状态
  state = { ...state, feedUrl: checked.url }
  // 绑定 electron-updater 事件与更新源
  wireUpdaterEvents()
  // 启动后延迟做首次静默检查
  firstCheckTimer = setTimeout(() => {
    // 触发后台检查（不阻塞启动流程）
    void maybeAutoCheck()
  }, UPDATER_CONFIG.initialCheckDelayMs)
  // 不阻止应用退出
  firstCheckTimer.unref?.()
  // 启动周期静默检查
  cycleCheckTimer = setInterval(() => {
    // 周期到达后检查一次
    void maybeAutoCheck()
  }, UPDATER_CONFIG.checkIntervalMs)
  // 不阻止应用退出
  cycleCheckTimer.unref?.()
}

/** 停止更新器定时器（应用退出前调用）。 */
export function stopUpdater(): void {
  // 清理首次检查定时器
  if (firstCheckTimer) clearTimeout(firstCheckTimer)
  // 清理周期检查定时器
  if (cycleCheckTimer) clearInterval(cycleCheckTimer)
  // 重置引用
  firstCheckTimer = null
  cycleCheckTimer = null
}

/** 读取当前更新状态快照（未初始化时返回基于当前环境的兜底状态）。 */
export function getUpdaterState(): UpdaterState {
  // 已初始化直接返回内存快照
  if (state) return state
  // 兜底：按当前版本与环境构造，避免 IPC 调用拿到 null
  return createInitialUpdaterState({
    currentVersion: app.getVersion(),
    packaged: app.isPackaged,
    autoCheck: readPrefs().autoCheck,
    feedUrl: UPDATE_FEED_URL
  })
}

/** 手动检查更新（关于页「检查更新」按钮调用），返回最新状态快照。 */
export async function checkForUpdatesNow(): Promise<UpdaterState> {
  // 确保状态存在
  if (!state) {
    // 返回兜底状态
    return getUpdaterState()
  }
  // 开发模式直接返回当前状态（关于页按 unsupported 展示说明）
  if (!state.packaged) return state
  // 更新源配置错误时直接把原因带回界面
  if (feedError) {
    // 写入错误阶段并广播
    patchState({ phase: 'error', errorMessage: feedError })
    // 返回状态
    return state
  }
  // 正在下载或已下载就绪时不再重复请求，直接返回当前状态
  if (state.phase === 'downloading' || state.phase === 'downloaded') return state
  // 正在检查时直接返回，避免并发检查
  if (state.phase === 'checking') return state
  // 手动检查冷却：短时间内连点只走一次请求
  const now = Date.now()
  // 冷却期内直接返回当前状态
  if (now - lastManualCheckAt < UPDATER_CONFIG.manualCheckCooldownMs) return state
  // 记录本次手动检查时间
  lastManualCheckAt = now
  // 执行检查并返回最新状态
  return (await runUpdateCheck()) ?? state
}

/** 打开或关闭后台自动检查更新，返回最新状态快照。 */
export function setAutoCheck(enabled: boolean): UpdaterState {
  // 取当前偏好并覆盖开关
  const nextPrefs: UpdaterPrefs = { ...readPrefs(), autoCheck: enabled }
  // 落盘保存
  writePrefs(nextPrefs)
  // 同步到状态快照并广播
  patchState({ autoCheck: enabled })
  // 返回最新状态
  return getUpdaterState()
}

/**
 * 立即重启并安装已下载的新版本。
 * 有 Agent 任务正在运行时拒绝执行，避免打断长任务；此时用户正常退出应用仍会自动安装。
 */
export function quitAndInstallUpdate(): UpdaterInstallResult {
  // 状态缺失按未就绪处理
  if (!state) return { ok: false, reason: 'not-ready', message: '更新状态尚未就绪，请稍后重试' }
  // 开发模式不支持
  if (!state.packaged) return { ok: false, reason: 'unsupported', message: '当前为开发模式，不支持重启安装更新' }
  // 必须已经下载完成才能安装
  if (state.phase !== 'downloaded') return { ok: false, reason: 'not-ready', message: '当前没有已下载完成的更新' }
  // 有任务在运行时禁止立即重启，提示用户稍后或正常退出
  if (runtime?.isBusy()) {
    return {
      ok: false,
      reason: 'busy',
      message: '有任务正在运行，请等待任务结束后再重启更新；也可以正常退出应用，退出时会自动安装'
    }
  }
  // 延迟启动安装流程：先让 IPC 结果返回渲染层，再关闭窗口执行安装
  setTimeout(() => {
    try {
      // 静默安装并在安装完成后自动启动新版本
      autoUpdater.quitAndInstall(true, true)
    } catch (error) {
      // 启动安装失败时记录日志并回到可重试状态
      console.error('[updater] 启动安装失败:', error)
      patchState({ errorMessage: describeUpdaterError(error) })
    }
  }, 80).unref?.()
  // 告诉渲染层重启流程已开始
  return { ok: true }
}