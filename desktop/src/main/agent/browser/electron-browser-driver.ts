/**
 * Electron 内置无头浏览器驱动（阶段 14C，阶段 17A 扩展）：
 * - 复用 Electron 自带 Chromium，无需额外安装 Playwright/Puppeteer；
 * - 阶段 17A 支持多标签页、iframe 快照、复杂表单、文件上传、下载、截图、等待元素/网络、弹窗与网络日志；
 * - 仅允许 http/https，禁用 Node 集成、窗口弹窗与所有权限请求；每个驱动实例使用独立临时 partition；
 * - 所有页面操作支持阶段 16A 取消信号，元素操作具备阶段 17A 短暂重试能力。
 */
import { BrowserWindow, WebContentsView, net, session, type DownloadItem, type Rectangle, type WebFrameMain } from 'electron'
import { mkdirSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'
import type {
  BrowserDialogInfo,
  BrowserDownloadInfo,
  BrowserDriver,
  BrowserElementRect,
  BrowserElementSnapshot,
  BrowserFetchedImage,
  BrowserFormField,
  BrowserFormOptions,
  BrowserFrameInfo,
  BrowserImageSnapshot,
  BrowserNetworkEntry,
  BrowserPageSnapshot,
  BrowserScreenshotResult,
  BrowserTabInfo,
  BrowserWaitCondition,
  BrowserWaitResult
} from './browser-driver'
import {
  buildUniqueDownloadPath,
  clampBrowserRetryMs,
  clampBrowserWaitMs,
  clampBrowserWaitTimeoutMs,
  normalizeBrowserUrl,
  sanitizeDownloadFilename
} from './browser-utils'

/** 重新导出 URL 规范化函数，兼容既有调用方。 */
export { normalizeBrowserUrl }

/** 页面正文默认最大字符数（统一从共享配置读取）。 */
const DEFAULT_PAGE_TEXT_CHARS = AGENT_RUNTIME_LIMITS.browserSnapshotDefaultChars
/** 默认等待页面动态渲染的毫秒数。 */
const DEFAULT_WAIT_MS = AGENT_RUNTIME_LIMITS.browserDefaultWaitMs
/** 单个标签页最多采集的 iframe 数量，避免嵌套框架拖垮快照。 */
const MAX_FRAMES_PER_SNAPSHOT = 8

/** Electron 浏览器驱动构造选项。 */
export interface ElectronBrowserDriverOptions {
  // 下载保存目录；未传时使用系统临时目录下的独立目录
  downloadDir?: string
  // 当前会话工作区根目录，用于把下载路径换算成相对路径
  workspaceRoot?: string
  // 阶段 23：侧边工作台宿主窗口；传入时标签页用 WebContentsView 嵌入该窗口，不传时创建隐藏宿主窗口做无界面浏览
  hostWindow?: BrowserWindow
  // 阶段 23：标签页/标题/加载状态变化回调，用于同步右侧浏览器面板
  onStateChange?: (tabs: BrowserTabInfo[]) => void
}

/** 单个标签页的运行状态。 */
interface BrowserTabState {
  // 标签页唯一 ID
  id: string
  // 阶段 23：WebContentsView 标签页视图（嵌入主窗口侧栏或隐藏宿主窗口）
  view: WebContentsView
  // 最近一次页面标题（WebContentsView 没有窗口标题，需要自己缓存）
  title: string
  // 是否已附加 CDP 调试器
  debuggerAttached: boolean
  // 网络日志条目（按时间顺序）
  networkEntries: BrowserNetworkEntry[]
  // 请求 ID 到日志条目的映射
  networkByRequestId: Map<string, BrowserNetworkEntry>
  // 正在进行的请求：requestId -> 开始时间
  inflight: Map<string, number>
  // 最近一次网络活动时间
  lastNetworkActivityAt: number
  // 弹窗记录
  dialogs: BrowserDialogInfo[]
  // 当前未处理弹窗
  pendingDialog: BrowserDialogInfo | null
  // 弹窗打开时唤醒等待页面脚本返回的 Promise，避免 alert 阻塞脚本导致工具超时
  dialogWaiters: Set<() => void>
  // 快照 ref 到所属 frame 的映射
  refFrames: Map<string, WebFrameMain>
  // 最近一次快照的 frame 列表
  frames: BrowserFrameInfo[]
}

/** 生成标准 AbortError，区分取消与页面错误。 */
function createAbortError(): Error {
  // 新建错误并设置标准 name
  const error = new Error('浏览器操作已取消')
  // 统一 name，便于统一执行契约识别
  error.name = 'AbortError'
  // 返回错误
  return error
}

/** 如果信号已取消则立即抛出 AbortError。 */
function throwIfAborted(signal?: AbortSignal): void {
  // 只有明确取消才抛错
  if (signal?.aborted) throw createAbortError()
}

/** 等待指定毫秒，支持取消信号立即中断等待。 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  // 已取消直接拒绝
  if (signal?.aborted) return Promise.reject(createAbortError())
  // 不需要等待时立即完成
  if (ms <= 0) return Promise.resolve()
  // 返回可取消的定时等待
  return new Promise((resolve, reject) => {
    // 启动定时器
    const timer = setTimeout(() => {
      // 完成后解绑取消监听
      signal?.removeEventListener('abort', onAbort)
      // 正常结束等待
      resolve()
    }, ms)
    // 取消时清理定时器并拒绝
    const onAbort = (): void => {
      // 清理未触发的定时器
      clearTimeout(timer)
      // 以 AbortError 结束等待
      reject(createAbortError())
    }
    // 绑定取消信号
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 让任意 Promise 支持取消竞争，避免页面脚本或加载调用忽略信号时主循环继续等待。 */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal, onAbort?: () => void): Promise<T> {
  // 已取消时先执行资源清理回调，再返回中止错误
  if (signal?.aborted) {
    // 触发清理，例如停止页面加载
    onAbort?.()
    // 返回 AbortError
    return Promise.reject(createAbortError())
  }
  // 没有信号直接返回原 Promise
  if (!signal) return promise
  // 返回竞争 Promise，确保取消后立即恢复
  return new Promise<T>((resolve, reject) => {
    // 是否已经结算
    let settled = false
    // 取消回调
    const abortHandler = (): void => {
      // 已结算则不重复处理
      if (settled) return
      // 标记结算
      settled = true
      // 执行资源清理回调
      onAbort?.()
      // 以 AbortError 拒绝
      reject(createAbortError())
    }
    // 监听取消信号
    signal.addEventListener('abort', abortHandler, { once: true })
    // 等待原 Promise 完成
    promise.then(
      (value) => {
        // 已结算则忽略后续结果
        if (settled) return
        // 标记结算并移除监听
        settled = true
        signal.removeEventListener('abort', abortHandler)
        // 返回真实结果
        resolve(value)
      },
      (error) => {
        // 已结算则忽略后续错误
        if (settled) return
        // 标记结算并移除监听
        settled = true
        signal.removeEventListener('abort', abortHandler)
        // 透传原始异常
        reject(error)
      }
    )
  })
}

/** 在页面内执行的快照脚本：提取正文、可交互元素、可见图片候选、视口矩形与表单状态并打上 data-fang-ref 标记。 */
function buildSnapshotScript(maxChars: number, maxElements: number, startIndex: number, maxImages: number): string {
  // 返回自执行页面脚本
  return `(() => {
    // 正文最大字符数
    const maxChars = ${Number(maxChars)};
    // 本次最多采集元素数
    const maxElements = ${Number(maxElements)};
    // 本次最多采集图片候选数
    const maxImages = ${Number(maxImages)};
    // 元素引用起始序号
    let index = ${Number(startIndex)};
    // 判断元素是否可见
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    // 清洗空白字符
    const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    // 清掉本框架旧的引用标记，避免旧 ref 残留
    document.querySelectorAll('[data-fang-ref]').forEach((el) => el.removeAttribute('data-fang-ref'));
    // 可交互元素选择器（含文件输入框与 ARIA 角色）
    const selector = 'a,button,input,textarea,select,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="combobox"],[role="menuitem"],[role="tab"],[contenteditable="true"]';
    // 遍历候选元素
    const nodes = Array.from(document.querySelectorAll(selector)).filter((el) => {
      // 文件输入框经常被隐藏，仍需要纳入上传目标
      const isFile = el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'file';
      // 非文件输入框必须可见，且所有元素都不能禁用
      return !el.disabled && (isFile || visible(el));
    });
    // 输出元素列表
    const elements = [];
    // 逐个创建引用
    for (const el of nodes) {
      // 超出预算停止
      if (elements.length >= maxElements) break;
      // 序号递增
      index += 1;
      // 生成引用 ID
      const ref = 'e' + index;
      // 写入页面便于后续定位
      el.setAttribute('data-fang-ref', ref);
      // 标签名转小写
      const tag = el.tagName.toLowerCase();
      // 原始 type
      const rawType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : (el.getAttribute('role') || '');
      // 隐藏输入框不暴露给模型（文件输入框除外）
      if (tag === 'input' && (rawType === 'hidden')) continue;
      // 下拉框当前选中项文案
      const selectedText = tag === 'select' && el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].textContent : '';
      // 可读文案优先级：aria-label > title > 文本 > 选中项 > 值 > name > placeholder > alt
      const label = clean(el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || selectedText || el.value || el.getAttribute('name') || el.getAttribute('placeholder') || el.getAttribute('alt') || '').slice(0, 100);
      // 链接地址
      const href = tag === 'a' ? (el.href || '') : '';
      // 输入提示
      const placeholder = clean(el.getAttribute('placeholder') || '').slice(0, 80);
      // 元素矩形
      const rect = el.getBoundingClientRect();
      // 只有存在尺寸时才输出矩形与中心点
      const hasRect = rect.width > 0 && rect.height > 0;
      // 当前值（输入框/文本域/下拉框）
      const value = tag === 'input' || tag === 'textarea' || tag === 'select' ? clean(el.value).slice(0, 200) : '';
      // 是否勾选
      const checked = tag === 'input' && (rawType === 'checkbox' || rawType === 'radio') ? !!el.checked : undefined;
      // 组装元素描述
      const item = { ref, tag, type: rawType, label, href, placeholder };
      // 有值才附带 value，减少输出体积
      if (value) item.value = value;
      // 勾选状态仅对选择控件输出
      if (checked !== undefined) item.checked = checked;
      // 矩形与中心点用于视觉定位
      if (hasRect) {
        item.rect = { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
        item.center = { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
      }
      // 未实际纳入时回退序号（跳过 hidden 时保持引用连续）
      if (tag === 'input' && rawType === 'hidden') { index -= 1; continue; }
      // 推入结果
      elements.push(item);
    }
    // 可见图片候选：供模型用 browser_save_image 直接保存原图地址
    const images = [];
    // 遍历页面里的 img 元素
    for (const el of Array.from(document.querySelectorAll('img'))) {
      // 达到图片预算后停止
      if (images.length >= maxImages) break;
      // 跳过不可见或无有效地址的图片
      if (!visible(el)) continue;
      // 读取真实图片地址（优先 currentSrc，兼容 srcset 选择结果）
      const src = String(el.currentSrc || el.src || '').trim();
      // 无地址跳过
      if (!src) continue;
      // 读取显示尺寸
      const rect = el.getBoundingClientRect();
      // 只保留 http/https 地址，过滤 data/blob 等无法直接下载的临时地址
      if (!/^https?:\\/\\//i.test(src)) continue;
      // 组装图片候选描述
      images.push({
        src,
        alt: clean(el.getAttribute('alt') || el.getAttribute('title') || '').slice(0, 120),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      });
    }
    // 读取正文
    const rawText = String((document.body && document.body.innerText) || '');
    // 压缩多余空白
    const text = rawText.replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
    // 是否超长
    const truncated = text.length > maxChars;
    // 返回当前框架快照
    return {
      title: document.title || '',
      url: location.href,
      text: truncated ? text.slice(0, maxChars) + '\\n\\n[页面正文过长，已截断]' : text,
      elements,
      images,
      truncated,
      nextIndex: index
    };
  })()`
}

/** 在指定 frame 内查找 data-fang-ref 对应元素并执行动作的通用脚本包装。 */
function buildRefScript(ref: string, action: string): string {
  // 把 ref 安全序列化后注入
  const safeRef = JSON.stringify(ref)
  // 返回自执行脚本
  return `(() => {
    // 查找元素
    const el = document.querySelector('[data-fang-ref=' + ${safeRef} + ']');
    // 找不到返回 missing
    if (!el) return { status: 'missing' };
    // 禁用元素返回 disabled
    if (el.disabled) return { status: 'disabled' };
    // 可见性判断
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    const isVisible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    // 执行具体动作
    ${action}
  })()`
}

/** 把元素引用映射到所属 frame，找不到时退回主框架。 */
function resolveRefFrame(tab: BrowserTabState, ref: string): WebFrameMain {
  // 优先使用最近一次快照记录的 frame
  const mapped = tab.refFrames.get(ref)
  // 仍未被销毁则返回
  if (mapped && !mapped.isDestroyed()) return mapped
  // 回退主框架
  return tab.view.webContents.mainFrame
}

/** 在 CDP 节点树里按 data-fang-ref 查找文件输入框节点，返回 nodeId 或 backendNodeId。 */
function findFileInputNode(
  node: Record<string, unknown> | undefined,
  ref: string
): { nodeId?: number; backendNodeId?: number } | null {
  // 空节点直接返回
  if (!node) return null
  // 读取属性数组（成对出现：name, value）
  const attrs = node.attributes
  // 检查当前节点属性
  if (Array.isArray(attrs)) {
    // 每两个元素是一组属性名与值
    for (let i = 0; i + 1 < attrs.length; i += 2) {
      // 命中引用且为 input 节点
      if (attrs[i] === 'data-fang-ref' && attrs[i + 1] === ref) {
        // 优先返回 nodeId
        if (typeof node.nodeId === 'number' && node.nodeId > 0) return { nodeId: node.nodeId }
        // 没有 nodeId 时返回 backendNodeId
        if (typeof node.backendNodeId === 'number' && node.backendNodeId > 0) return { backendNodeId: node.backendNodeId }
      }
    }
  }
  // 递归子节点与 shadowRoots
  const children = [
    ...(Array.isArray(node.children) ? node.children : []),
    ...(Array.isArray(node.shadowRoots) ? node.shadowRoots : [])
  ] as Array<Record<string, unknown>>
  // 逐个向下查找
  for (const child of children) {
    // 命中直接返回
    const found = findFileInputNode(child, ref)
    // 找到即返回
    if (found) return found
  }
  // 穿透 iframe 内容文档
  if (node.contentDocument && typeof node.contentDocument === 'object') {
    // 在子文档中继续查找
    return findFileInputNode(node.contentDocument as Record<string, unknown>, ref)
  }
  // 未找到
  return null
}

/** 阶段 21R：图片扩展名到 MIME 的映射，用于服务端未返回 image/* 时兜底判断。 */
const IMAGE_EXTENSION_MIME: Record<string, string> = {
  // JPG 与 JPEG 共用 image/jpeg
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  avif: 'image/avif'
}

/** 从 URL 路径提取小写扩展名（不含点，无扩展名返回空串）。 */
function imageExtensionFromUrl(rawUrl: string): string {
  try {
    // 解析 URL 后只看 pathname，避免查询串干扰
    const pathname = new URL(rawUrl).pathname
    // 取最后一段文件名
    const base = pathname.split('/').pop() || ''
    // 找最后一个点
    const dot = base.lastIndexOf('.')
    // 无扩展名返回空
    if (dot < 0) return ''
    // 返回小写扩展名（限制长度避免异常）
    return base.slice(dot + 1).toLowerCase().slice(0, 8)
  } catch {
    // URL 解析失败按无扩展名处理
    return ''
  }
}

/** 根据扩展名推断图片 MIME；不是已知图片扩展名返回空串。 */
function mimeFromImageExtension(ext: string): string {
  // 查映射表
  return IMAGE_EXTENSION_MIME[ext] || ''
}

/** 根据 MIME 取默认扩展名，找不到时回退 .img。 */
function extensionFromImageMime(mime: string): string {
  // 反向查找映射表
  const found = Object.entries(IMAGE_EXTENSION_MIME).find(([, value]) => value === mime && value !== 'image/jpeg')
  // 已知类型返回对应扩展名
  if (found) return found[0]
  // JPEG 单独处理避免命中 jpg/jpeg 不确定
  if (mime === 'image/jpeg') return 'jpg'
  // 未知图片类型仍是图片但要给一个通用后缀
  return 'img'
}

/** 从原图地址与 MIME 推导安全文件名，保留原始扩展名与清晰命名。 */
function deriveImageFilename(rawUrl: string, mime: string): string {
  // 尝试从 URL 文件名取名字
  let candidate = ''
  try {
    // 取 pathname 最后一段并解码
    candidate = decodeURIComponent(new URL(rawUrl).pathname.split('/').pop() || '')
  } catch {
    // URL 异常时使用空名走兜底
    candidate = ''
  }
  // 清洗非法字符并限制长度
  let safe = sanitizeDownloadFilename(candidate || `image-${Date.now()}.${extensionFromImageMime(mime)}`)
  // 无扩展名时按 MIME 补上
  if (!/\.[a-z0-9]{2,8}$/i.test(safe)) safe = `${safe}.${extensionFromImageMime(mime)}`
  // 返回最终文件名
  return safe
}

/** 基于 Electron WebContentsView 的浏览器驱动（阶段 23 由隐藏 BrowserWindow 改造为可嵌入侧栏的视图）。 */
export class ElectronBrowserDriver implements BrowserDriver {
  // 全部标签页：tabId -> 状态
  private readonly tabs = new Map<string, BrowserTabState>()
  // 当前活动标签页 ID
  private activeTabId: string | null = null
  // 临时会话分区名
  private readonly partition: string
  // 下载保存目录
  private readonly downloadDir: string
  // 会话工作区根目录
  private readonly workspaceRoot?: string
  // 下载记录
  private readonly downloadRecords: BrowserDownloadInfo[] = []
  // 下载序号
  private downloadSeq = 0
  // 阶段 51：原图下载串行队列，避免多个并发 browser_save_image 同时占用同一临时会话的下载资源
  private fetchImageQueue: Promise<void> = Promise.resolve()
  // 标签页序号
  private tabSeq = 0
  // 阶段 23：承载 WebContentsView 的宿主窗口（主窗口侧栏或隐藏测试窗口）
  private readonly hostWindow: BrowserWindow
  // 宿主窗口是否由本驱动创建（关闭驱动时需要销毁）
  private readonly ownsHostWindow: boolean
  // 是否嵌入主窗口侧栏（true 时默认隐藏，等待渲染层上报面板位置后才显示）
  private readonly embedded: boolean
  // 状态变化回调（同步浏览器面板）
  private readonly onStateChange?: (tabs: BrowserTabInfo[]) => void
  // 侧栏内容区矩形（相对主窗口内容区）；null 表示当前不显示原生视图
  private panelBounds: Rectangle | null = null
  // 面板是否处于可见状态（切换会话时由管理器挂起旧会话视图）
  private panelVisible = false

  /** 创建驱动并初始化临时会话、下载监听与权限限制。 */
  constructor(options: ElectronBrowserDriverOptions = {}) {
    // 非 persist 前缀的 partition 只在内存中保存，运行结束自动销毁
    this.partition = `fang-browser-${randomUUID()}`
    // 记录工作区根目录（用于下载相对路径）
    this.workspaceRoot = options.workspaceRoot
    // 下载目录默认放系统临时目录，传入时使用调用方指定目录
    this.downloadDir = options.downloadDir ?? join(tmpdir(), `fang-browser-downloads-${randomUUID()}`)
    // 确保下载目录存在
    mkdirSync(this.downloadDir, { recursive: true })
    // 阶段 23：是否嵌入主窗口侧栏
    this.embedded = Boolean(options.hostWindow)
    // 宿主窗口使用调用方传入的主窗口；未传时创建隐藏窗口作为无界面浏览宿主
    this.hostWindow =
      options.hostWindow ??
      new BrowserWindow({
        show: false,
        width: AGENT_RUNTIME_LIMITS.browserScreenshotMaxWidthPx,
        height: AGENT_RUNTIME_LIMITS.browserScreenshotMaxHeightPx
      })
    // 只有自己创建的宿主窗口才在 close 时销毁
    this.ownsHostWindow = !options.hostWindow
    // 记录状态回调
    this.onStateChange = options.onStateChange
    // 无界面宿主默认把活动标签铺满，保证截图/交互可用；嵌入式等待侧栏上报 bounds
    if (!this.embedded) {
      // 默认视口大小
      this.panelBounds = { x: 0, y: 0, width: 1280, height: 900 }
      // 无界面模式默认可见（宿主窗口本身隐藏）
      this.panelVisible = true
    }
    try {
      // 取临时会话
      const browserSession = session.fromPartition(this.partition)
      // 拒绝网页请求的所有权限（摄像头、麦克风、定位、通知等）
      browserSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
      // 监听下载事件并保存到工作区下载目录
      browserSession.on('will-download', (_event, item) => this.onWillDownload(item))
    } catch {
      // 测试环境或 session 未就绪时忽略，窗口创建时仍会按 webPreferences 隔离
    }
  }

  /** 处理页面触发下载：落盘到下载目录、更新进度并保留记录。 */
  private onWillDownload(item: DownloadItem): void {
    // 生成下载 ID
    this.downloadSeq += 1
    // 拼接唯一 ID
    const id = `dl-${this.downloadSeq}`
    // 清洗并去重目标路径
    const dest = buildUniqueDownloadPath(this.downloadDir, item.getFilename())
    // 指定 Electron 保存路径，禁止默认弹保存框
    item.setSavePath(dest)
    // 组装下载记录
    const entry: BrowserDownloadInfo = {
      id,
      filename: basename(dest),
      path: dest,
      relativePath: this.workspaceRoot ? relative(this.workspaceRoot, dest).replace(/\\/g, '/') : undefined,
      url: item.getURL(),
      state: 'progressing',
      receivedBytes: 0,
      totalBytes: item.getTotalBytes(),
      startedAt: Date.now()
    }
    // 加入记录并限制最大条数
    this.downloadRecords.push(entry)
    // 超出上限时移除最旧记录
    if (this.downloadRecords.length > AGENT_RUNTIME_LIMITS.browserMaxDownloads) this.downloadRecords.shift()
    // 下载进度更新
    item.on('updated', (_event, state) => {
      // 更新已接收字节数
      entry.receivedBytes = item.getReceivedBytes()
      // 总字节数可能开始时未知，持续刷新
      entry.totalBytes = item.getTotalBytes()
      // 中断状态同步到记录
      if (state === 'interrupted') entry.state = 'interrupted'
    })
    // 下载结束
    item.once('done', (_event, state) => {
      // 更新已接收字节数
      entry.receivedBytes = item.getReceivedBytes()
      // 更新总字节数
      entry.totalBytes = item.getTotalBytes()
      // 映射 Electron 状态
      entry.state = state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted'
      // 未完成时清掉路径提示
      if (entry.state !== 'completed') entry.relativePath = undefined
    })
  }

  /** 读取当前活动标签页；没有打开页面时抛出可读错误。 */
  private requireActiveTab(): BrowserTabState {
    // 取活动标签页
    const tab = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined
    // 没有或页面视图已销毁视为未打开
    if (!tab || tab.view.webContents.isDestroyed()) throw new Error('内置浏览器尚未打开任何页面，请先调用 browser_open')
    // 返回标签页
    return tab
  }

  /** 取指定标签页，未传时取当前活动标签页。 */
  private getTab(tabId?: string): BrowserTabState | undefined {
    // 传了 tabId 按 ID 取
    if (tabId) return this.tabs.get(tabId)
    // 未传取活动标签页
    return this.activeTabId ? this.tabs.get(this.activeTabId) : undefined
  }

  /** 把标签页转换为对外信息。 */
  private toTabInfo(tab: BrowserTabState): BrowserTabInfo {
    // 视图 webContents 销毁后无法读取标题和地址，按空值兜底
    const wc = tab.view.webContents
    // 是否已销毁
    const destroyed = wc.isDestroyed()
    // 读取导航历史状态（销毁时兜底 false）
    const history = destroyed ? null : wc.navigationHistory
    // 返回展示结构
    return {
      tabId: tab.id,
      title: destroyed ? '' : tab.title || wc.getTitle(),
      url: destroyed ? '' : wc.getURL(),
      active: tab.id === this.activeTabId,
      loading: destroyed ? false : wc.isLoading(),
      canGoBack: history ? history.canGoBack() : false,
      canGoForward: history ? history.canGoForward() : false
    }
  }

  /** 阶段 23：通知外部标签页状态变化（用于同步右侧浏览器面板）。 */
  private emitState(): void {
    // 未配置回调时直接返回
    if (!this.onStateChange) return
    try {
      // 传出最新标签列表
      this.onStateChange(this.listTabs())
    } catch {
      // 回调异常不影响浏览器操作
    }
  }

  /** 阶段 23：根据面板位置与活动标签同步原生视图显隐与尺寸。 */
  private syncPresentation(): void {
    // 宿主窗口销毁后不再操作
    if (this.hostWindow.isDestroyed()) return
    // 无界面宿主模式：活动标签铺满隐藏窗口以支持默认视口截图
    if (!this.embedded) {
      // 取无界面宿主内容尺寸
      const hostBounds = this.hostWindow.getContentBounds()
      // 遍历标签
      for (const tab of this.tabs.values()) {
        // 跳过已销毁视图
        if (tab.view.webContents.isDestroyed()) continue
        try {
          // 只有活动标签可见
          if (tab.id === this.activeTabId) {
            // 铺满隐藏宿主窗口
            tab.view.setBounds({ x: 0, y: 0, width: Math.max(1, hostBounds.width), height: Math.max(1, hostBounds.height) })
            // 显示活动视图
            tab.view.setVisible(true)
          } else {
            // 非活动标签隐藏
            tab.view.setVisible(false)
          }
        } catch {
          // 单个视图异常忽略
        }
      }
      // 结束无界面分支
      return
    }
    // 嵌入侧栏模式：仅当前活动标签且面板可见且有合法区域时显示
    const bounds = this.panelBounds
    // 判断是否可显示
    const canShow = this.panelVisible && bounds !== null && bounds.width > 0 && bounds.height > 0
    // 遍历全部标签
    for (const tab of this.tabs.values()) {
      // 跳过已销毁视图
      if (tab.view.webContents.isDestroyed()) continue
      try {
        // 只有活动标签可以显示
        if (canShow && tab.id === this.activeTabId && bounds) {
          // 先设置位置尺寸再显示，避免视图闪现在旧位置
          tab.view.setBounds(bounds)
          // 显示视图
          tab.view.setVisible(true)
        } else {
          // 其余标签隐藏
          tab.view.setVisible(false)
        }
      } catch {
        // 单个视图异常忽略
      }
    }
  }

  /**
   * 阶段 23：更新侧栏浏览器内容区矩形；传 null 隐藏原生视图（新标签页 DOM 覆盖层或面板收起时）。
   * 仅嵌入式（传入 hostWindow）生效。
   */
  setPanelBounds(bounds: Rectangle | null): void {
    // 传 null 或非法尺寸视为隐藏
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
      // 清除区域
      this.panelBounds = null
      // 隐藏视图
      this.panelVisible = false
    } else {
      // 规范化矩形，至少 1 像素
      this.panelBounds = {
        x: Math.max(0, Math.round(bounds.x)),
        y: Math.max(0, Math.round(bounds.y)),
        width: Math.max(1, Math.round(bounds.width)),
        height: Math.max(1, Math.round(bounds.height))
      }
      // 标记面板可见
      this.panelVisible = true
    }
    // 重新同步视图显隐与位置
    this.syncPresentation()
  }

  /** 阶段 23：切换会话时挂起当前会话的浏览器视图（保留标签与面板位置）。 */
  suspendView(): void {
    // 标记隐藏
    this.panelVisible = false
    // 同步隐藏原生视图
    this.syncPresentation()
  }

  /** 阶段 23：切回该会话时恢复浏览器视图显示。 */
  resumeView(): void {
    // 已有面板位置时恢复可见
    this.panelVisible = this.panelBounds !== null
    // 同步显示原生视图
    this.syncPresentation()
  }

  /** 列出全部标签页。 */
  listTabs(): BrowserTabInfo[] {
    // 按创建顺序输出
    return [...this.tabs.values()].map((tab) => this.toTabInfo(tab))
  }

  /** 如果当前页面有未处理弹窗，阻止新操作并提示先处理弹窗。 */
  private assertNoPendingDialog(tab: BrowserTabState): void {
    // 无弹窗直接放行
    if (!tab.pendingDialog) return
    // 抛出带弹窗信息的可读错误
    throw new Error(
      `页面弹出了 ${tab.pendingDialog.type} 弹窗「${tab.pendingDialog.message}」（ID: ${tab.pendingDialog.id}），请先调用 browser_dialog 选择 accept 或 dismiss`
    )
  }

  /** 附加 CDP 调试器并开启网络与页面事件监听；失败时降级但不影响基本浏览。 */
  private async ensureDebugger(tab: BrowserTabState): Promise<void> {
    // 已附加直接返回
    if (tab.debuggerAttached) return
    // 页面视图销毁或缺少调试器时返回
    if (tab.view.webContents.isDestroyed()) return
    // 取调试器
    const dbg = tab.view.webContents.debugger
    try {
      // 未附加时先附加
      if (!dbg.isAttached()) dbg.attach('1.3')
    } catch {
      // 已附加或环境不支持时按当前状态处理
      if (!dbg.isAttached()) return
    }
    // 标记已附加
    tab.debuggerAttached = true
    // 监听 CDP 事件
    dbg.on('message', (_event, method, params) => this.onCdpMessage(tab, String(method), params as Record<string, unknown>))
    // 调试器被分离时重置标记
    dbg.on('detach', () => {
      // 标记未附加
      tab.debuggerAttached = false
    })
    // 开启网络、页面与 DOM 域
    for (const domain of ['Network.enable', 'Page.enable', 'DOM.enable']) {
      // 不等待 sendCommand：隐藏窗口在首次导航前没有可用渲染目标，await 会一直挂起
      void dbg.sendCommand(domain).catch(() => {
        // 单个域开启失败不影响其他能力；命令会在页面创建后自动执行
      })
    }
  }

  /** 处理 CDP 事件：网络日志与 JS 弹窗。 */
  private onCdpMessage(tab: BrowserTabState, method: string, params: Record<string, unknown>): void {
    // 当前时间
    const now = Date.now()
    // 请求开始
    if (method === 'Network.requestWillBeSent') {
      // 请求 ID
      const requestId = String(params.requestId || '')
      // 请求对象
      const request = (params.request || {}) as Record<string, unknown>
      // 地址
      const url = String(request.url || '')
      // 忽略 data/blob 等非 http 资源，避免日志膨胀
      if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) return
      // 组装日志条目
      const entry: BrowserNetworkEntry = {
        id: requestId,
        method: String(request.method || 'GET'),
        url,
        resourceType: typeof params.type === 'string' ? params.type : undefined,
        startedAt: now
      }
      // 追加日志并限制最大条数
      tab.networkEntries.push(entry)
      // 超出上限时移除最旧条目
      if (tab.networkEntries.length > AGENT_RUNTIME_LIMITS.browserMaxNetworkEntries) tab.networkEntries.shift()
      // 记录进行中的请求
      tab.inflight.set(requestId, now)
      // 更新最近网络活动时间
      tab.lastNetworkActivityAt = now
      // 记录 requestId 到日志条目的映射
      tab.networkByRequestId.set(requestId, entry)
      return
    }
    // 响应头到达
    if (method === 'Network.responseReceived') {
      // 请求 ID
      const requestId = String(params.requestId || '')
      // 查对应条目
      const entry = this.findNetworkEntry(tab, requestId)
      // 响应对象
      const response = (params.response || {}) as Record<string, unknown>
      // 写入状态码
      if (entry && typeof response.status === 'number') entry.status = response.status
      // 写入资源类型
      if (entry && typeof params.type === 'string') entry.resourceType = params.type
      // 更新最近网络活动时间
      tab.lastNetworkActivityAt = now
      return
    }
    // 请求完成
    if (method === 'Network.loadingFinished') {
      // 请求 ID
      const requestId = String(params.requestId || '')
      // 查对应条目
      const entry = this.findNetworkEntry(tab, requestId)
      // 计算耗时
      if (entry) entry.durationMs = Math.max(0, now - entry.startedAt)
      // 移除进行中标记
      tab.inflight.delete(requestId)
      // 清理映射
      tab.networkByRequestId.delete(requestId)
      // 更新最近网络活动时间
      tab.lastNetworkActivityAt = now
      return
    }
    // 请求失败
    if (method === 'Network.loadingFailed') {
      // 请求 ID
      const requestId = String(params.requestId || '')
      // 查对应条目
      const entry = this.findNetworkEntry(tab, requestId)
      // 记录失败状态与原因
      if (entry) {
        entry.failed = true
        entry.error = typeof params.errorText === 'string' ? params.errorText : '请求失败'
        entry.durationMs = Math.max(0, now - entry.startedAt)
      }
      // 移除进行中标记
      tab.inflight.delete(requestId)
      // 清理映射
      tab.networkByRequestId.delete(requestId)
      // 更新最近网络活动时间
      tab.lastNetworkActivityAt = now
      return
    }
    // JS 弹窗即将打开
    if (method === 'Page.javascriptDialogOpening') {
      // 生成弹窗记录
      const dialog: BrowserDialogInfo = {
        id: `d${tab.dialogs.length + 1}`,
        type: String(params.type || 'alert'),
        message: String(params.message || ''),
        defaultPrompt: typeof params.defaultPrompt === 'string' ? params.defaultPrompt : undefined,
        url: typeof params.url === 'string' ? params.url : undefined,
        openedAt: now,
        handled: false
      }
      // 追加记录并限制最大条数
      tab.dialogs.push(dialog)
      // 超出上限时移除最旧记录
      if (tab.dialogs.length > AGENT_RUNTIME_LIMITS.browserMaxDialogs) tab.dialogs.shift()
      // 记录当前待处理弹窗
      tab.pendingDialog = dialog
      // 唤醒所有正在等待页面脚本的调用，让模型先处理弹窗
      for (const waiter of tab.dialogWaiters) waiter()
    }
  }

  /** 组装未处理弹窗的可读错误文案。 */
  private buildDialogError(tab: BrowserTabState): Error {
    // 取当前弹窗
    const dialog = tab.pendingDialog
    // 无弹窗时返回通用错误
    if (!dialog) return new Error('页面弹窗状态异常，请调用 browser_dialog 查看')
    // 返回带 ID 与处理建议的错误
    return new Error(`页面弹出了 ${dialog.type} 弹窗「${dialog.message}」（ID: ${dialog.id}），请先调用 browser_dialog 选择 accept 或 dismiss`)
  }

  /** 让页面脚本执行与弹窗事件竞速：alert/confirm 阻塞脚本时立即返回可读错误而不是等到工具超时。 */
  private raceDialog<T>(tab: BrowserTabState, promise: Promise<T>): Promise<T> {
    // 已有待处理弹窗时立即失败
    if (tab.pendingDialog) return Promise.reject(this.buildDialogError(tab))
    // 返回竞速 Promise
    return new Promise<T>((resolve, reject) => {
      // 是否已经结算
      let settled = false
      // 弹窗事件回调
      const onDialog = (): void => {
        // 已结算则忽略
        if (settled) return
        // 标记结算
        settled = true
        // 移除监听
        tab.dialogWaiters.delete(onDialog)
        // 以可读错误结束
        reject(this.buildDialogError(tab))
      }
      // 注册弹窗监听
      tab.dialogWaiters.add(onDialog)
      // 等待原始脚本完成
      promise.then(
        (value) => {
          // 已结算则忽略
          if (settled) return
          // 标记结算
          settled = true
          // 移除监听
          tab.dialogWaiters.delete(onDialog)
          // 返回脚本结果
          resolve(value)
        },
        (error) => {
          // 已结算则忽略
          if (settled) return
          // 标记结算
          settled = true
          // 移除监听
          tab.dialogWaiters.delete(onDialog)
          // 透传原错误
          reject(error)
        }
      )
    })
  }

  /** 按请求 ID 在日志中查找条目（优先取最近一条）。 */
  private findNetworkEntry(tab: BrowserTabState, requestId: string): BrowserNetworkEntry | undefined {
    // 映射命中直接返回
    const mapped = tab.networkByRequestId.get(requestId)
    // 命中即返回
    if (mapped) return mapped
    // 回退从尾部扫描
    for (let i = tab.networkEntries.length - 1; i >= 0; i -= 1) {
      // ID 相同即返回
      if (tab.networkEntries[i].id === requestId) return tab.networkEntries[i]
    }
    // 未找到
    return undefined
  }

  /** 阶段 23：创建 WebContentsView 标签页（不加载地址），挂到宿主窗口并设为活动标签。 */
  private createTabView(): BrowserTabState {
    // 超过标签页上限时拒绝
    if (this.tabs.size >= AGENT_RUNTIME_LIMITS.browserMaxTabs) {
      throw new Error(`内置浏览器最多同时打开 ${AGENT_RUNTIME_LIMITS.browserMaxTabs} 个标签页，请先关闭不用的标签页`)
    }
    // 宿主窗口已销毁时给出可读错误
    if (this.hostWindow.isDestroyed()) throw new Error('内置浏览器宿主窗口已关闭')
    // 生成标签页 ID
    this.tabSeq += 1
    // 拼出唯一 ID
    const id = `tab-${this.tabSeq}`
    // 创建 WebContentsView，禁用 Node 集成并开启沙箱与上下文隔离
    const view = new WebContentsView({
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        partition: this.partition
      }
    })
    // 白色背景，避免页面加载前透出聊天界面
    view.setBackgroundColor('#ffffff')
    // 初始隐藏，加载 URL 前由 syncPresentation 按状态显示
    view.setVisible(false)
    // 挂到宿主窗口内容视图顶层（嵌入主窗口时在侧栏占位区域上方）
    this.hostWindow.contentView.addChildView(view)
    // 组装标签页状态
    const tab: BrowserTabState = {
      id,
      view,
      title: '',
      debuggerAttached: false,
      networkEntries: [],
      networkByRequestId: new Map(),
      inflight: new Map(),
      lastNetworkActivityAt: Date.now(),
      dialogs: [],
      pendingDialog: null,
      dialogWaiters: new Set(),
      refFrames: new Map(),
      frames: []
    }
    // 取页面 webContents 便于绑定事件
    const wc = view.webContents
    // 禁用页面弹窗与新开窗口（agent 驱动安全策略与旧版保持一致）
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    // 禁止页面跳转到非 http/https 协议
    wc.on('will-navigate', (event, targetUrl) => {
      try {
        // 校验目标协议
        normalizeBrowserUrl(targetUrl)
      } catch {
        // 非法目标直接阻止
        event.preventDefault()
      }
    })
    // 页面标题变化时缓存并同步侧栏标签标题
    wc.on('page-title-updated', (_event, title) => {
      // 记录最新标题
      tab.title = title || ''
      // 通知外部刷新标签栏
      this.emitState()
    })
    // 开始加载：同步 loading 状态
    wc.on('did-start-loading', () => this.emitState())
    // 结束加载：同步 loading 状态与导航按钮
    wc.on('did-stop-loading', () => this.emitState())
    // 主文档跳转完成：同步地址栏与前进后退状态
    wc.on('did-navigate', (_event, url) => {
      // 更新标题兜底（部分站点不触发 page-title-updated）
      tab.title = wc.getTitle() || tab.title
      // 同步面板
      this.emitState()
    })
    // 同文档跳转（hash/history API）：同步地址栏
    wc.on('did-navigate-in-page', () => this.emitState())
    // 加载失败也同步 loading 结束状态
    wc.on('did-fail-load', () => this.emitState())
    // 页面视图被外部销毁时清理状态
    wc.once('destroyed', () => this.handleTabDestroyed(id))
    // 保存标签页
    this.tabs.set(id, tab)
    // 设置为活动标签页
    this.activeTabId = id
    // 同步视图显示（新标签等待 loadTab 导航）
    this.syncPresentation()
    // 通知外部新建标签
    this.emitState()
    // 返回标签页
    return tab
  }

  /** 阶段 23：处理标签页 webContents 被销毁后的清理与活动标签切换。 */
  private handleTabDestroyed(tabId: string): void {
    // 已由 destroyTab 主动清理则不再重复处理
    if (!this.tabs.has(tabId)) return
    // 移除标签记录
    this.tabs.delete(tabId)
    // 活动标签被关闭时切换到最后一个剩余标签
    if (this.activeTabId === tabId) {
      // 取剩余最后一个标签 ID
      const remaining = [...this.tabs.keys()]
      // 设置新的活动标签或空
      this.activeTabId = remaining.length > 0 ? remaining[remaining.length - 1] : null
    }
    // 同步视图显隐
    this.syncPresentation()
    // 通知外部状态变化
    this.emitState()
  }

  /** 阶段 23：把标签页视图从宿主窗口安全移除并关闭 webContents。 */
  private disposeTabView(tab: BrowserTabState): void {
    try {
      // 从宿主窗口内容视图移除，避免残留不可见视图占用内存
      if (!this.hostWindow.isDestroyed()) this.hostWindow.contentView.removeChildView(tab.view)
    } catch {
      // 移除异常忽略
    }
    try {
      // 关闭页面 webContents 释放 Chromium 进程资源
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close()
    } catch {
      // 关闭异常忽略
    }
  }

  /** 在指定标签页加载 URL 并等待加载完成。 */
  private async loadTab(tab: BrowserTabState, url: string, waitMs: number, signal?: AbortSignal): Promise<BrowserPageSnapshot> {
    // 进入前检查取消
    throwIfAborted(signal)
    // 规范化 URL
    const safeUrl = normalizeBrowserUrl(url)
    // 确保调试器已附加以捕获网络与弹窗
    await this.ensureDebugger(tab)
    // 取消时停止当前页面网络加载
    const stopLoading = (): void => {
      // 窗口未销毁时停止加载
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.stop()
    }
    try {
      // 等待加载完成并支持取消
      await raceAbort(tab.view.webContents.loadURL(safeUrl), signal, stopLoading)
      // 更新最近网络活动时间，作为网络空闲计时起点
      tab.lastNetworkActivityAt = Date.now()
      // 等待动态内容渲染
      await sleep(clampBrowserWaitMs(waitMs, AGENT_RUNTIME_LIMITS.browserOpenMaxWaitMs), signal)
      // 加载完成同步一次面板状态（地址栏/标题/前进后退）
      this.emitState()
      // 返回页面快照
      return await this.readSnapshot(tab, undefined, signal)
    } catch (error) {
      // 用户取消时关闭该标签页，避免后台页面继续加载
      if (signal?.aborted) this.destroyTab(tab.id)
      // 失败也同步一次状态，保证面板 loading 正确结束
      this.emitState()
      // 透传原始错误
      throw error
    }
  }

  /** 新建标签页并打开地址。 */
  async newTab(url: string, waitMs: number = DEFAULT_WAIT_MS, signal?: AbortSignal): Promise<BrowserPageSnapshot> {
    // 进入前检查取消
    throwIfAborted(signal)
    // 创建 WebContentsView 标签页
    const tab = this.createTabView()
    // 加载目标页面并返回快照
    return this.loadTab(tab, url, waitMs, signal)
  }

  /** 打开指定 URL：始终新建标签页并切换为活动页，保留旧标签便于对比和多页操作。 */
  async open(url: string, waitMs: number = DEFAULT_WAIT_MS, signal?: AbortSignal): Promise<BrowserPageSnapshot> {
    // 直接复用多标签实现
    return this.newTab(url, waitMs, signal)
  }

  /**
   * 阶段 23：侧边栏地址栏手动导航——已有活动标签时在当前标签内跳转，否则新建标签。
   * 手动操作默认不额外等待动态渲染（waitMs=0），立即返回，页面随后异步加载完成。
   */
  async navigate(url: string, waitMs: number = 0, signal?: AbortSignal): Promise<BrowserPageSnapshot> {
    // 进入前检查取消
    throwIfAborted(signal)
    // 取当前活动且未销毁的标签
    const active = this.getTab()
    // 有可用标签则复用，否则新建
    const tab = active && !active.view.webContents.isDestroyed() ? active : this.createTabView()
    // 在当前标签中加载地址
    return this.loadTab(tab, url, waitMs, signal)
  }

  /** 阶段 23：手动后退（侧边栏浏览器工具栏调用）。 */
  goBack(): BrowserTabInfo[] {
    // 取活动标签并确认可用
    const tab = this.getTab()
    // 无可后退时直接返回当前状态
    if (!tab || tab.view.webContents.isDestroyed() || !tab.view.webContents.navigationHistory.canGoBack()) return this.listTabs()
    // 执行后退
    tab.view.webContents.navigationHistory.goBack()
    // 同步状态
    this.emitState()
    // 返回最新标签列表
    return this.listTabs()
  }

  /** 阶段 23：手动前进（侧边栏浏览器工具栏调用）。 */
  goForward(): BrowserTabInfo[] {
    // 取活动标签并确认可用
    const tab = this.getTab()
    // 无可前进时直接返回当前状态
    if (!tab || tab.view.webContents.isDestroyed() || !tab.view.webContents.navigationHistory.canGoForward()) return this.listTabs()
    // 执行前进
    tab.view.webContents.navigationHistory.goForward()
    // 同步状态
    this.emitState()
    // 返回最新标签列表
    return this.listTabs()
  }

  /** 阶段 23：手动刷新当前页面。 */
  reloadPage(): BrowserTabInfo[] {
    // 取活动标签并确认可用
    const tab = this.getTab()
    // 无标签直接返回
    if (!tab || tab.view.webContents.isDestroyed()) return this.listTabs()
    // 重新加载当前地址
    tab.view.webContents.reload()
    // 同步 loading 状态
    this.emitState()
    // 返回最新标签列表
    return this.listTabs()
  }

  /** 阶段 23：手动停止加载。 */
  stopLoading(): BrowserTabInfo[] {
    // 取活动标签并确认可用
    const tab = this.getTab()
    // 无标签直接返回
    if (!tab || tab.view.webContents.isDestroyed()) return this.listTabs()
    // 停止网络加载
    tab.view.webContents.stop()
    // 同步状态
    this.emitState()
    // 返回最新标签列表
    return this.listTabs()
  }

  /** 读取指定标签页的页面快照，支持主文档与 iframe。 */
  private async readSnapshot(
    tab: BrowserTabState,
    maxChars: number = DEFAULT_PAGE_TEXT_CHARS,
    signal?: AbortSignal
  ): Promise<BrowserPageSnapshot> {
    // 进入前检查取消
    throwIfAborted(signal)
    // 窗口已销毁时报错
    if (tab.view.webContents.isDestroyed()) throw new Error('内置浏览器标签页已关闭')
    // 有未处理弹窗时阻止读取，避免页面脚本被阻塞
    this.assertNoPendingDialog(tab)
    // 限制最大字符数范围
    const limit = Math.max(
      AGENT_RUNTIME_LIMITS.browserSnapshotMinChars,
      Math.min(AGENT_RUNTIME_LIMITS.browserSnapshotMaxChars, Math.floor(maxChars))
    )
    // 收集页面框架：主文档在前，其余框架在后并按上限截断
    const allFrames = tab.view.webContents.mainFrame.framesInSubtree.filter((frame) => !frame.isDestroyed())
    // 去重并保留顺序
    const seen = new Set<number>()
    // 去重后的框架列表
    const frameList: WebFrameMain[] = []
    // 遍历框架
    for (const frame of allFrames) {
      // 跳过重复节点
      if (seen.has(frame.frameTreeNodeId)) continue
      // 标记已见
      seen.add(frame.frameTreeNodeId)
      // 加入列表
      frameList.push(frame)
      // 达到上限停止
      if (frameList.length >= MAX_FRAMES_PER_SNAPSHOT) break
    }
    // 清空旧引用映射
    tab.refFrames = new Map()
    // 本次收集的元素
    const elements: BrowserElementSnapshot[] = []
    // 本次收集的框架信息
    const frameInfos: BrowserFrameInfo[] = []
    // 主文档正文
    let mainText = ''
    // 主文档标题
    let mainTitle = ''
    // 主文档地址
    let mainUrl = ''
    // 主文档是否截断
    let mainTruncated = false
    // 已采集元素数
    let nextIndex = 0
    // 剩余正文字符预算
    let remainingChars = limit
    // 阶段 21R：跨框架共享的图片候选预算
    let remainingImages: number = AGENT_RUNTIME_LIMITS.browserMaxImages
    // 阶段 21R：本次快照聚合的可见图片候选
    const images: BrowserImageSnapshot[] = []
    // 逐个框架执行快照脚本
    for (let frameIndex = 0; frameIndex < frameList.length; frameIndex += 1) {
      // 当前框架
      const frame = frameList[frameIndex]
      // 每个框架至少留出一定正文预算，避免被主文档耗尽
      const frameChars = frameIndex === 0 ? Math.max(0, remainingChars) : Math.max(0, Math.min(remainingChars, 4000))
      // 计算最多可采集元素数
      const frameElements = Math.max(0, AGENT_RUNTIME_LIMITS.browserMaxElements - nextIndex)
      // 计算本框架可采集图片候选数
      const frameImages = Math.max(0, remainingImages)
      // 执行页面脚本并支持取消，同时与弹窗事件竞速
      const raw = (await this.raceDialog(
        tab,
        raceAbort(frame.executeJavaScript(buildSnapshotScript(frameChars, frameElements, nextIndex, frameImages), true), signal)
      )) as {
        title?: string
        url?: string
        text?: string
        elements?: Array<Record<string, unknown>>
        images?: Array<Record<string, unknown>>
        truncated?: boolean
        nextIndex?: number
      }
      // 读取返回的下一个元素序号
      nextIndex = typeof raw?.nextIndex === 'number' ? raw.nextIndex : nextIndex
      // 记录框架信息
      frameInfos.push({
        index: frameIndex,
        url: String(raw?.url || frame.url || ''),
        title: String(raw?.title || '')
      })
      // 主框架记录标题、地址与正文
      if (frameIndex === 0) {
        mainTitle = String(raw?.title || '')
        mainUrl = String(raw?.url || '')
        mainText = String(raw?.text || '')
        mainTruncated = raw?.truncated === true
        // 扣减正文预算
        remainingChars = Math.max(0, remainingChars - mainText.length)
      } else {
        // 子框架正文追加框架标记
        const childText = String(raw?.text || '')
        // 子框架标记
        const childBlock = `\n\n[iframe ${frameIndex}: ${frameInfos[frameIndex].url}]\n${childText}`
        // 只有还有预算时追加
        if (remainingChars > 0 && childBlock.trim()) {
          // 截断到剩余预算
          const clipped = childBlock.slice(0, remainingChars)
          // 追加到正文
          mainText += clipped
          // 扣减预算
          remainingChars = Math.max(0, remainingChars - clipped.length)
          // 子框架被截断时标记整体截断
          if (clipped.length < childBlock.length) mainTruncated = true
        }
      }
      // 收集框架元素并补充归属信息
      for (const item of Array.isArray(raw?.elements) ? raw.elements : []) {
        // 读取 ref
        const ref = String(item.ref || '')
        // 空 ref 跳过
        if (!ref) continue
        // 记录 ref 所属框架
        tab.refFrames.set(ref, frame)
        // 规范化元素结构并附带框架归属
        elements.push({
          ref,
          tag: String(item.tag || ''),
          type: typeof item.type === 'string' ? item.type : undefined,
          label: String(item.label || ''),
          href: typeof item.href === 'string' ? item.href : undefined,
          placeholder: typeof item.placeholder === 'string' ? item.placeholder : undefined,
          value: typeof item.value === 'string' ? item.value : undefined,
          checked: typeof item.checked === 'boolean' ? item.checked : undefined,
          frame: frameIndex > 0 ? frameIndex : undefined,
          frameUrl: frameIndex > 0 ? frameInfos[frameIndex].url : undefined,
          rect: (item.rect as BrowserElementRect | undefined) ?? undefined,
          center: (item.center as { x: number; y: number } | undefined) ?? undefined
        })
      }
      // 阶段 21R：聚合本框架图片候选并补充框架归属
      for (const item of Array.isArray(raw?.images) ? raw.images : []) {
        // 达到总图片预算后停止
        if (images.length >= AGENT_RUNTIME_LIMITS.browserMaxImages) break;
        // 读取并校验图片地址
        const src = typeof item.src === 'string' ? item.src.trim() : '';
        // 空地址跳过
        if (!src) continue;
        // 记录图片候选
        images.push({
          src,
          alt: typeof item.alt === 'string' ? item.alt : '',
          width: typeof item.width === 'number' ? item.width : 0,
          height: typeof item.height === 'number' ? item.height : 0,
          frame: frameIndex > 0 ? frameIndex : undefined
        });
      }
      // 扣减图片预算
      remainingImages = Math.max(0, remainingImages - Math.max(0, Array.isArray(raw?.images) ? raw.images.length : 0))
      // 预算耗尽停止扫描后续框架
      if (nextIndex >= AGENT_RUNTIME_LIMITS.browserMaxElements) break
    }
    // 保存框架列表
    tab.frames = frameInfos
    // 返回统一结果
    return {
      title: mainTitle,
      url: mainUrl,
      text: mainText.trim(),
      elements,
      images,
      truncated: mainTruncated,
      tabId: tab.id,
      tabs: this.listTabs(),
      frames: frameInfos,
      pendingDialog: tab.pendingDialog
    }
  }

  /** 读取当前活动标签页快照。 */
  async snapshot(maxChars?: number, signal?: AbortSignal): Promise<BrowserPageSnapshot | null> {
    // 进入前检查取消
    throwIfAborted(signal)
    // 没有打开页面返回 null
    const tab = this.getTab()
    // 无标签页返回 null
    if (!tab || tab.view.webContents.isDestroyed()) return null
    // 读取快照
    return this.readSnapshot(tab, maxChars ?? DEFAULT_PAGE_TEXT_CHARS, signal)
  }

  /** 在指定框架内带重试地执行元素脚本，元素暂时缺失时轮询等待。 */
  private async executeWithRefRetry(
    tab: BrowserTabState,
    ref: string,
    action: string,
    retryMs: number,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    // 规范化重试毫秒
    const retry = clampBrowserRetryMs(retryMs)
    // 截止时间
    const deadline = Date.now() + retry
    // 循环直到找到或超时
    while (true) {
      // 进入前检查取消
      throwIfAborted(signal)
      // 解析 ref 所属框架
      const frame = resolveRefFrame(tab, ref)
      // 执行动作脚本（支持取消并与弹窗竞速）
      const result = (await this.raceDialog(
        tab,
        raceAbort(frame.executeJavaScript(buildRefScript(ref, action), true), signal)
      )) as Record<string, unknown>
      // 找到元素返回结果
      if (result?.status !== 'missing') return result
      // 超过截止时间返回缺失
      if (Date.now() >= deadline) return result
      // 等待下一次重试
      await sleep(Math.min(100, Math.max(0, deadline - Date.now())), signal)
    }
  }

  /** 点击快照中指定引用元素，支持短暂重试。 */
  async click(ref: string, waitMs = DEFAULT_WAIT_MS, signal?: AbortSignal, retryMs?: number): Promise<BrowserPageSnapshot> {
    // 进入前检查取消
    throwIfAborted(signal)
    // 校验 ref 格式，避免注入任意选择器
    if (!/^e\d+$/.test(ref)) throw new Error('无效的元素引用 ref，请先调用 browser_snapshot 获取')
    // 取活动标签页
    const tab = this.requireActiveTab()
    // 有弹窗时阻止操作
    this.assertNoPendingDialog(tab)
    // 点击脚本：滚动到视口中央并触发点击
    const action = `el.scrollIntoView({ block: 'center' });
      el.click();
      return { status: 'ok' };`
    // 执行带重试的点击
    const result = await this.executeWithRefRetry(tab, ref, action, retryMs ?? AGENT_RUNTIME_LIMITS.browserDefaultRetryMs, signal)
    // 元素禁用时提示
    if (result?.status === 'disabled') throw new Error(`元素 ${ref} 当前被禁用，无法点击`)
    // 元素缺失时提示重新快照
    if (result?.status !== 'ok') throw new Error(`未找到元素 ${ref}，页面可能已变化，请重新调用 browser_snapshot`)
    // 等待页面响应或跳转
    await sleep(clampBrowserWaitMs(waitMs, AGENT_RUNTIME_LIMITS.browserMaxWaitMs), signal)
    // 返回最新快照
    return this.readSnapshot(tab, undefined, signal)
  }

  /** 按坐标点击页面，供 canvas/图片等无法用 DOM ref 定位的视觉目标使用。 */
  async clickAt(x: number, y: number, waitMs = DEFAULT_WAIT_MS, signal?: AbortSignal): Promise<BrowserPageSnapshot> {
    // 进入前检查取消
    throwIfAborted(signal)
    // 取活动标签页
    const tab = this.requireActiveTab()
    // 有弹窗时阻止操作
    this.assertNoPendingDialog(tab)
    // 校验坐标有限
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('无效的点击坐标')
    // 取整并限制非负
    const px = Math.max(0, Math.round(x))
    // 取整并限制非负
    const py = Math.max(0, Math.round(y))
    // 发送鼠标移动事件
    tab.view.webContents.sendInputEvent({ type: 'mouseMove', x: px, y: py })
    // 发送鼠标按下事件
    tab.view.webContents.sendInputEvent({ type: 'mouseDown', x: px, y: py, button: 'left', clickCount: 1 })
    // 发送鼠标抬起事件
    tab.view.webContents.sendInputEvent({ type: 'mouseUp', x: px, y: py, button: 'left', clickCount: 1 })
    // 等待页面响应
    await sleep(clampBrowserWaitMs(waitMs, AGENT_RUNTIME_LIMITS.browserMaxWaitMs), signal)
    // 返回最新快照
    return this.readSnapshot(tab, undefined, signal)
  }

  /** 在指定框架的输入元素上填入文本，可选提交表单；支持短暂重试。 */
  async type(
    ref: string,
    text: string,
    submit = false,
    waitMs = DEFAULT_WAIT_MS,
    signal?: AbortSignal,
    retryMs?: number
  ): Promise<BrowserPageSnapshot> {
    // 进入前检查取消
    throwIfAborted(signal)
    // 校验 ref 格式
    if (!/^e\d+$/.test(ref)) throw new Error('无效的元素引用 ref，请先调用 browser_snapshot 获取')
    // 取活动标签页
    const tab = this.requireActiveTab()
    // 有弹窗时阻止操作
    this.assertNoPendingDialog(tab)
    // 把文本安全序列化
    const safeText = JSON.stringify(text)
    // 是否提交
    const submitFlag = submit ? 'true' : 'false'
    // 输入脚本：兼容 input/textarea/contenteditable/select
    const action = `const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      el.scrollIntoView({ block: 'center' });
      el.focus();
      if (tag === 'select') {
        const wanted = String(${safeText});
        const option = Array.from(el.options).find((opt) => opt.value === wanted || String(opt.textContent || '').trim() === wanted);
        if (!option) return { status: 'error', message: '下拉框未找到匹配选项：' + wanted };
        el.value = option.value;
      } else if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
        return { status: 'error', message: '复选框/单选框请使用 browser_form 的 checked 字段' };
      } else if (tag === 'input' && type === 'file') {
        return { status: 'error', message: '文件输入框请使用 browser_upload' };
      } else if (el.isContentEditable) {
        el.innerText = ${safeText};
      } else {
        const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, ${safeText}); else el.value = ${safeText};
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      if (${submitFlag}) {
        const form = el.closest('form');
        const keyInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true };
        el.dispatchEvent(new KeyboardEvent('keydown', keyInit));
        el.dispatchEvent(new KeyboardEvent('keypress', keyInit));
        el.dispatchEvent(new KeyboardEvent('keyup', keyInit));
        if (form && typeof form.requestSubmit === 'function') form.requestSubmit();
      }
      return { status: 'ok' };`
    // 带重试执行输入
    const result = await this.executeWithRefRetry(tab, ref, action, retryMs ?? AGENT_RUNTIME_LIMITS.browserDefaultRetryMs, signal)
    // 禁用元素提示
    if (result?.status === 'disabled') throw new Error(`输入元素 ${ref} 当前被禁用，无法填写`)
    // 业务校验错误透传
    if (result?.status === 'error') throw new Error(String(result.message || '填写页面输入框失败'))
    // 缺失提示
    if (result?.status !== 'ok') throw new Error(`未找到输入元素 ${ref}，请重新调用 browser_snapshot`)
    // 等待输入响应或提交跳转
    await sleep(clampBrowserWaitMs(waitMs, AGENT_RUNTIME_LIMITS.browserMaxWaitMs), signal)
    // 返回最新快照
    return this.readSnapshot(tab, undefined, signal)
  }

  /** 批量填写复杂表单字段：支持文本框、文本域、下拉框、复选框/单选框与提交。 */
  async formFill(fields: BrowserFormField[], options: BrowserFormOptions = {}, signal?: AbortSignal): Promise<BrowserPageSnapshot> {
    // 进入前检查取消
    throwIfAborted(signal)
    // 取活动标签页
    const tab = this.requireActiveTab()
    // 有弹窗时阻止操作
    this.assertNoPendingDialog(tab)
    // 字段数量上限校验
    if (!Array.isArray(fields) || fields.length === 0) throw new Error('缺少 fields 表单字段')
    // 超过上限直接拒绝
    if (fields.length > AGENT_RUNTIME_LIMITS.browserMaxFormFields) {
      throw new Error(`单次最多填写 ${AGENT_RUNTIME_LIMITS.browserMaxFormFields} 个表单字段`)
    }
    // 逐个字段填写
    for (const field of fields) {
      // 校验 ref
      if (!field?.ref || !/^e\d+$/.test(field.ref)) throw new Error('表单字段 ref 无效，请先调用 browser_snapshot')
      // 序列化字段配置
      const payload = JSON.stringify({
        value: field.value,
        selected: field.selected,
        checked: field.checked,
        submit: field.submit === true
      })
      // 单字段脚本
      const action = `const payload = ${payload};
        const tag = el.tagName.toLowerCase();
        const type = (el.getAttribute('type') || '').toLowerCase();
        el.scrollIntoView({ block: 'center' });
        el.focus();
        if (tag === 'select') {
          const wanted = payload.selected ?? (typeof payload.value === 'string' ? [payload.value] : []);
          const matched = [];
          for (const opt of Array.from(el.options)) {
            if (wanted.some((item) => item === opt.value || item === String(opt.textContent || '').trim())) matched.push(opt);
          }
          if (wanted.length > 0 && matched.length === 0) return { status: 'error', message: '下拉框未找到匹配选项：' + wanted.join('、') };
          for (const opt of Array.from(el.options)) opt.selected = matched.includes(opt);
        } else if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
          if (typeof payload.checked !== 'boolean') return { status: 'error', message: '复选框/单选框需要提供 checked 布尔值' };
          if (!!el.checked !== payload.checked) el.click();
        } else if (tag === 'input' && type === 'file') {
          return { status: 'error', message: '文件输入框请使用 browser_upload' };
        } else if (el.isContentEditable) {
          el.innerText = String(payload.value ?? '');
        } else {
          const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(el, String(payload.value ?? '')); else el.value = String(payload.value ?? '');
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        if (payload.submit) {
          const form = el.closest('form');
          const keyInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true };
          el.dispatchEvent(new KeyboardEvent('keydown', keyInit));
          el.dispatchEvent(new KeyboardEvent('keypress', keyInit));
          el.dispatchEvent(new KeyboardEvent('keyup', keyInit));
          if (form && typeof form.requestSubmit === 'function') form.requestSubmit();
        }
        return { status: 'ok' };`
      // 带重试执行单字段填写
      const result = await this.executeWithRefRetry(tab, field.ref, action, options.retryMs ?? AGENT_RUNTIME_LIMITS.browserDefaultRetryMs, signal)
      // 禁用提示
      if (result?.status === 'disabled') throw new Error(`表单字段 ${field.ref} 被禁用，无法填写`)
      // 业务错误透传
      if (result?.status === 'error') throw new Error(String(result.message || '填写表单字段失败'))
      // 缺失提示
      if (result?.status !== 'ok') throw new Error(`未找到表单字段 ${field.ref}，请重新调用 browser_snapshot`)
    }
    // 全局提交：在最后一个字段所在框架触发表单提交
    if (options.submit === true) {
      // 取最后一个字段
      const last = fields[fields.length - 1]
      // 解析所在框架
      const frame = resolveRefFrame(tab, last.ref)
      // 找到最近表单并提交（与弹窗竞速，避免提交后弹窗阻塞）
      await this.raceDialog(
        tab,
        raceAbort(
          frame.executeJavaScript(
            `(() => {
            const el = document.querySelector('[data-fang-ref=' + ${JSON.stringify(last.ref)} + ']');
            const form = el && el.closest('form');
            if (form && typeof form.requestSubmit === 'function') { form.requestSubmit(); return true; }
            return false;
          })()`,
            true
          ),
          signal
        )
      )
    }
    // 等待页面响应或提交跳转
    await sleep(clampBrowserWaitMs(options.waitMs, AGENT_RUNTIME_LIMITS.browserMaxWaitMs), signal)
    // 返回最新快照
    return this.readSnapshot(tab, undefined, signal)
  }

  /** 向文件输入框上传工作区文件，通过 CDP DOM.setFileInputFiles 完成。 */
  async upload(ref: string, filePaths: string[], waitMs = DEFAULT_WAIT_MS, signal?: AbortSignal): Promise<BrowserPageSnapshot> {
    // 进入前检查取消
    throwIfAborted(signal)
    // 校验 ref 格式
    if (!/^e\d+$/.test(ref)) throw new Error('无效的元素引用 ref，请先调用 browser_snapshot 获取')
    // 校验文件列表
    if (!Array.isArray(filePaths) || filePaths.length === 0) throw new Error('缺少要上传的文件路径')
    // 取活动标签页
    const tab = this.requireActiveTab()
    // 有弹窗时阻止操作
    this.assertNoPendingDialog(tab)
    // 确保调试器已附加
    await this.ensureDebugger(tab)
    // 取调试器
    const dbg = tab.view.webContents.debugger
    // 调试器不可用时给出可读错误
    if (!dbg.isAttached()) throw new Error('当前环境无法使用文件上传（调试器未附加）')
    // 获取完整 DOM 节点树（含 iframe 与 shadow DOM）
    const doc = (await raceAbort(dbg.sendCommand('DOM.getDocument', { depth: -1, pierce: true }), signal)) as {
      root?: Record<string, unknown>
    }
    // 查找对应 ref 的文件输入框节点
    const found = findFileInputNode(doc?.root, ref)
    // 未找到时提示重新快照
    if (!found) throw new Error(`未找到文件输入元素 ${ref}，请确认它是 input[type=file] 并重新调用 browser_snapshot`)
    // 组装 CDP 参数
    const params: Record<string, unknown> = { files: filePaths }
    // 优先使用 nodeId
    if (found.nodeId) params.nodeId = found.nodeId
    // 否则使用 backendNodeId
    else params.backendNodeId = found.backendNodeId
    // 设置文件并等待 CDP 返回
    await raceAbort(dbg.sendCommand('DOM.setFileInputFiles', params), signal)
    // 等待页面响应
    await sleep(clampBrowserWaitMs(waitMs, AGENT_RUNTIME_LIMITS.browserMaxWaitMs), signal)
    // 返回最新快照
    return this.readSnapshot(tab, undefined, signal)
  }

  /** 等待正文、元素、URL 或网络空闲条件满足。 */
  async wait(condition: BrowserWaitCondition, signal?: AbortSignal): Promise<BrowserWaitResult> {
    // 进入前检查取消
    throwIfAborted(signal)
    // 取活动标签页
    const tab = this.requireActiveTab()
    // 有弹窗时阻止等待
    this.assertNoPendingDialog(tab)
    // 确保调试器已附加，网络空闲才能看到进行中请求
    await this.ensureDebugger(tab)
    // 超时毫秒
    const timeoutMs = clampBrowserWaitTimeoutMs(condition.timeoutMs)
    // 开始时间
    const started = Date.now()
    // 截止时间
    const deadline = started + timeoutMs
    // 轮询间隔
    const pollMs = Math.max(50, Math.min(1000, Math.floor(Number(condition.pollMs) || AGENT_RUNTIME_LIMITS.browserWaitPollMs)))
    // 未满足原因
    let reason = ''
    // 循环轮询
    while (true) {
      // 进入前检查取消
      throwIfAborted(signal)
      // 当前未满足的条件说明
      const unmet: string[] = []
      // 当前页面地址
      const currentUrl = tab.view.webContents.getURL()
      // 当前页面标题
      const currentTitle = tab.title || tab.view.webContents.getTitle()
      // 检查 URL 条件
      if (condition.urlContains && !currentUrl.includes(condition.urlContains)) unmet.push(`URL 未包含「${condition.urlContains}」`)
      // 检查正文条件
      if (condition.text) {
        // 在全部框架查找正文
        const found = await this.textExistsInFrames(tab, condition.text, signal)
        // 未找到记录原因
        if (!found) unmet.push(`正文未出现「${condition.text}」`)
      }
      // 检查元素引用可见条件
      if (condition.ref) {
        // 校验 ref
        if (!/^e\d+$/.test(condition.ref)) throw new Error('无效的元素引用 ref，请先调用 browser_snapshot 获取')
        // 在所属框架检查可见性
        const frame = resolveRefFrame(tab, condition.ref)
        // 执行可见性脚本（与弹窗竞速）
        const visible = (await this.raceDialog(
          tab,
          raceAbort(
            frame.executeJavaScript(
              `(() => { const el = document.querySelector('[data-fang-ref=' + ${JSON.stringify(condition.ref)} + ']'); if (!el) return false; const r = el.getBoundingClientRect(); const s = window.getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; })()`,
              true
            ),
            signal
          )
        )) as boolean
        // 不可见记录原因
        if (!visible) unmet.push(`元素 ${condition.ref} 尚未可见`)
      }
      // 检查网络空闲条件
      if (condition.networkIdle) {
        // 页面仍在加载、有在途请求或静默时间不足都算未空闲
        const idle =
          !tab.view.webContents.isLoading() &&
          tab.inflight.size === 0 &&
          Date.now() - tab.lastNetworkActivityAt >= AGENT_RUNTIME_LIMITS.browserNetworkIdleQuietMs
        // 未空闲记录原因
        if (!idle) unmet.push(`网络尚未空闲（在途请求 ${tab.inflight.size}）`)
      }
      // 没有任何条件视为直接满足
      if (unmet.length === 0) {
        return { matched: true, elapsedMs: Date.now() - started, url: currentUrl, title: currentTitle }
      }
      // 记录最近一次原因
      reason = unmet.join('；')
      // 超时返回未匹配
      if (Date.now() >= deadline) {
        return { matched: false, elapsedMs: Date.now() - started, reason, url: currentUrl, title: currentTitle }
      }
      // 等待下一次轮询
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())), signal)
    }
  }

  /** 在所有框架中查找正文是否包含指定文本。 */
  private async textExistsInFrames(tab: BrowserTabState, text: string, signal?: AbortSignal): Promise<boolean> {
    // 取全部框架
    const frames = tab.view.webContents.mainFrame.framesInSubtree.filter((frame) => !frame.isDestroyed())
    // 逐个检查
    for (const frame of frames) {
      try {
        // 执行文本查找脚本（与弹窗竞速）
        const found = (await this.raceDialog(
          tab,
          raceAbort(
            frame.executeJavaScript(
              `String((document.body && document.body.innerText) || '').includes(${JSON.stringify(text)})`,
              true
            ),
            signal
          )
        )) as boolean
        // 任一框架找到即满足
        if (found) return true
      } catch {
        // 框架已跳转或销毁时跳过
      }
    }
    // 全部未找到
    return false
  }

  /** 截图当前活动标签页，返回 PNG 字节与像素尺寸。 */
  async screenshot(fullPage = false, signal?: AbortSignal): Promise<BrowserScreenshotResult> {
    // 进入前检查取消
    throwIfAborted(signal)
    // 取活动标签页
    const tab = this.requireActiveTab()
    // 有弹窗时阻止截图
    this.assertNoPendingDialog(tab)
    // 确保调试器已附加
    await this.ensureDebugger(tab)
    // 取调试器
    const dbg = tab.view.webContents.debugger
    // 视口截图直接走 Electron capturePage：隐藏窗口下稳定可重复调用，避免 CDP 二次截图挂起
    if (!fullPage) {
      // 截取当前视口并返回 PNG
      return this.captureViewport(tab, signal)
    }
    // 先读取布局尺寸
    let width = 0
    // 高度
    let height = 0
    // 尝试通过页面脚本读取视口与内容尺寸
    try {
      // 读取尺寸信息（与弹窗竞速）
      const metrics = (await this.raceDialog(
        tab,
        raceAbort(
          tab.view.webContents.executeJavaScript(
            `({ viewportWidth: window.innerWidth, viewportHeight: window.innerHeight, contentWidth: Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0), contentHeight: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0) })`,
            true
          ),
          signal
        )
      )) as { viewportWidth?: number; viewportHeight?: number; contentWidth?: number; contentHeight?: number }
      // 整页截图取内容宽度
      width = Math.max(1, Math.round(metrics.contentWidth || metrics.viewportWidth || 1280))
      // 整页截图取内容高度
      height = Math.max(1, Math.round(metrics.contentHeight || metrics.viewportHeight || 900))
    } catch {
      // 页面脚本失败时使用窗口尺寸兜底
      const bounds = tab.view.getBounds()
      // 兜底宽度
      width = Math.max(1, bounds.width)
      // 兜底高度
      height = Math.max(1, bounds.height)
    }
    // 限制最大宽度与最大高度，等比缩放
    const scale = Math.min(
      1,
      AGENT_RUNTIME_LIMITS.browserScreenshotMaxWidthPx / width,
      AGENT_RUNTIME_LIMITS.browserScreenshotMaxHeightPx / height
    )
    // 实际输出宽度
    width = Math.max(1, Math.round(width * scale))
    // 实际输出高度
    height = Math.max(1, Math.round(height * scale))
    // 优先走 CDP 整页截图，附加超时防止隐藏窗口在无新帧时永久挂起
    if (dbg.isAttached()) {
      // 超时计时器
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        // 发送截图命令并与超时竞速
        const shot = (await raceAbort(
          Promise.race([
            dbg.sendCommand('Page.captureScreenshot', {
              format: 'png',
              fromSurface: true,
              captureBeyondViewport: true,
              clip: { x: 0, y: 0, width: Math.round(width / scale), height: Math.round(height / scale), scale }
            }),
            new Promise<never>((_, reject) => {
              // 超时后拒绝，触发 capturePage 降级
              timer = setTimeout(() => reject(new Error('cdp screenshot timeout')), AGENT_RUNTIME_LIMITS.browserScreenshotCdpTimeoutMs)
            })
          ]),
          signal
        )) as { data?: string }
        // 有数据则返回
        if (shot?.data) {
          return { image: Buffer.from(shot.data, 'base64'), width, height, fullPage: true }
        }
      } catch {
        // CDP 截图失败或超时时降级到 capturePage
      } finally {
        // 清理超时计时器，避免保持事件循环
        if (timer) clearTimeout(timer)
      }
    }
    // 降级：Electron capturePage 只截当前视口
    return this.captureViewport(tab, signal)
  }

  /** 截取当前视口；隐藏窗口首次绘制可能返回空图，短暂重试直到拿到有效图像。 */
  private async captureViewport(tab: BrowserTabState, signal?: AbortSignal): Promise<BrowserScreenshotResult> {
    // 重试截止时间
    const deadline = Date.now() + AGENT_RUNTIME_LIMITS.browserScreenshotCdpTimeoutMs
    // 循环直到拿到非空画面或超时
    while (true) {
      // 进入前检查取消
      throwIfAborted(signal)
      // 请求 Electron 截取当前视口
      const image = await raceAbort(tab.view.webContents.capturePage(), signal)
      // 取图像实际像素尺寸
      const size = image.getSize()
      // 尺寸有效且图像非空才返回
      if (size.width > 0 && size.height > 0 && !image.isEmpty()) {
        // 按共享上限等比缩放，防止高分屏截图超过预算
        const scale = Math.min(
          1,
          AGENT_RUNTIME_LIMITS.browserScreenshotMaxWidthPx / size.width,
          AGENT_RUNTIME_LIMITS.browserScreenshotMaxHeightPx / size.height
        )
        // 输出宽度
        const width = Math.max(1, Math.round(size.width * scale))
        // 输出高度
        const height = Math.max(1, Math.round(size.height * scale))
        // 需要缩小时生成新图像
        const finalImage = scale < 1 ? image.resize({ width, height }) : image
        // 返回 PNG 字节
        return { image: finalImage.toPNG(), width, height, fullPage: false }
      }
      // 超过截止时间仍为空则报可读错误
      if (Date.now() >= deadline) throw new Error('页面截图为空，请等待页面渲染完成后重试')
      // 等待一次重绘后重试
      await sleep(100, signal)
    }
  }

  /** 阶段 51：对外入口先把并发原图下载排队串行化，避免多个 browser_save_image 同时挤占同一临时会话。 */
  async fetchImage(url: string, options: { referer?: string; signal?: AbortSignal } = {}): Promise<BrowserFetchedImage> {
    // 取出队尾 Promise，作为当前请求的前置等待
    const previous = this.fetchImageQueue
    // 释放函数引用，由当前任务完成时调用
    let release: () => void = () => {}
    // 创建新的队尾 Promise，后续请求会等待它
    this.fetchImageQueue = new Promise<void>((resolve) => {
      // 记录释放函数
      release = resolve
    })
    // 等待前一个原图下载完成（无论成功或失败）
    await previous
    try {
      // 串行执行真正的下载逻辑
      return await this.downloadImage(url, options)
    } finally {
      // 释放队列，唤醒下一个等待的下载请求
      release()
    }
  }

  /** 阶段 21R：通过浏览器临时会话直接下载原图字节，复用 cookies 与登录态并保留原始画质。 */
  private async downloadImage(url: string, options: { referer?: string; signal?: AbortSignal } = {}): Promise<BrowserFetchedImage> {
    // 进入前检查取消
    throwIfAborted(options.signal)
    // 规范化并校验只允许 http/https
    const normalizedUrl = normalizeBrowserUrl(url)
    // 取与网页相同的临时浏览器会话，携带页面 cookies
    const browserSession = session.fromPartition(this.partition)
    // 未显式指定来源页时，默认使用当前活动标签页地址作为来源页
    let referer = options.referer || ''
    // 读取当前活动标签页
    const activeTab = this.getTab()
    // 标签页仍存在时取当前页面 URL
    if (!referer && activeTab && !activeTab.view.webContents.isDestroyed()) referer = activeTab.view.webContents.getURL()
    // 阶段 51 修复：Chromium 的 fetch/net.fetch 禁止直接传 Referer 原始请求头（会返回 net::ERR_BLOCKED_BY_CLIENT）；改为标准 referrer 选项，并校验只允许 http/https 地址
    let validReferer = ''
    try {
      // 解析来源页地址
      const parsedReferer = new URL(referer)
      // 仅接受 http/https，避免非法协议污染请求配置
      if (parsedReferer.protocol === 'http:' || parsedReferer.protocol === 'https:') validReferer = parsedReferer.toString()
    } catch {
      // 来源页为空或非法时不附带 referrer
      validReferer = ''
    }
    // 构造标准 fetch 请求参数；有合法来源页时使用 unsafe-url 保留完整地址以兼容防盗链校验
    const requestInit: RequestInit = {
      // 只读 GET 下载原图
      method: 'GET',
      // 透传取消信号
      signal: options.signal,
      // 有合法来源页时按标准 referrer 字段传递
      ...(validReferer ? { referrer: validReferer, referrerPolicy: 'unsafe-url' as const } : {})
    }
    // 发起 GET 请求并支持取消
    let response: Response
    try {
      // 优先走与页面共享 cookies 的临时会话下载
      response = await raceAbort(browserSession.fetch(normalizedUrl, requestInit), options.signal)
    } catch (error) {
      // 用户/任务主动取消时直接透传，不触发重试
      throwIfAborted(options.signal)
      // 读取原始错误文本，仅对 Chromium 客户端拦截错误做兜底重试
      const message = error instanceof Error ? error.message : String(error)
      // 非临时会话拦截错误保持原样抛出
      if (!message.includes('ERR_BLOCKED_BY_CLIENT')) throw error
      // 短暂等待让临时会话释放网络请求槽位
      await sleep(120, options.signal)
      // 兜底改用 Electron 默认网络栈下载，绕过临时会话偶发客户端拦截
      response = await raceAbort(net.fetch(normalizedUrl, requestInit), options.signal)
    }
    // 非 2xx 返回可读 HTTP 错误
    if (!response.ok) {
      // 抛出带状态码错误
      throw new Error(`下载原图失败：HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`)
    }
    // 解析响应 MIME（去掉 charset 等参数）
    const rawContentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    // 最终地址可能经过重定向
    const finalUrl = response.url || normalizedUrl
    // 从最终地址提取扩展名
    const ext = imageExtensionFromUrl(finalUrl)
    // 优先信任 image/* 响应头，其次按扩展名兜底判断 octet-stream 等场景
    const mime = rawContentType.startsWith('image/') ? rawContentType : mimeFromImageExtension(ext)
    // 既不是 image/* 也不是已知图片扩展名时拒绝保存
    if (!mime) {
      // 给出可读错误与快照提示
      throw new Error(`目标地址不是图片（Content-Type: ${rawContentType || '未知'}）；请传入图片直链或页面快照 images 列表中的 src`)
    }
    // 读取响应头里的体积上限
    const maxBytes = AGENT_RUNTIME_LIMITS.browserMaxImageBytes
    // content-length 存在时提前拦截超大文件
    const declaredBytes = Number(response.headers.get('content-length') || '0')
    // 超过上限直接拒绝
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      // 抛出体积错误
      throw new Error(`图片超过大小上限（${Math.round(maxBytes / 1024 / 1024)}MB）`)
    }
    // 读取原始字节并支持取消
    const buffer = new Uint8Array(await raceAbort(response.arrayBuffer(), options.signal))
    // 空响应体视为失败
    if (buffer.byteLength === 0) throw new Error('下载到的原图内容为空')
    // 实际字节仍可能超过上限，再检查一次
    if (buffer.byteLength > maxBytes) {
      // 抛出体积错误
      throw new Error(`图片超过大小上限（${Math.round(maxBytes / 1024 / 1024)}MB）`)
    }
    // 推导保存文件名
    const filename = deriveImageFilename(finalUrl, mime)
    // 返回原始字节与元数据，由工具层写入工作区
    return { bytes: buffer, mime, finalUrl, filename }
  }

  /** 读取当前标签页网络日志。 */
  networkLog(): BrowserNetworkEntry[] {
    // 取活动标签页
    const tab = this.getTab()
    // 无标签页返回空
    if (!tab) return []
    // 返回浅拷贝，避免调用方修改内部数组
    return tab.networkEntries.map((item) => ({ ...item }))
  }

  /** 清空当前标签页网络日志。 */
  clearNetworkLog(): void {
    // 取活动标签页
    const tab = this.getTab()
    // 无标签页直接返回
    if (!tab) return
    // 清空日志、请求映射与进行中映射
    tab.networkEntries = []
    // 清空请求映射
    tab.networkByRequestId.clear()
    // 清空在途请求
    tab.inflight.clear()
  }

  /** 读取当前标签页弹窗记录。 */
  dialogs(): BrowserDialogInfo[] {
    // 取活动标签页
    const tab = this.getTab()
    // 无标签页返回空
    if (!tab) return []
    // 返回浅拷贝
    return tab.dialogs.map((item) => ({ ...item }))
  }

  /** 处理当前待处理弹窗。 */
  async handleDialog(dialogId: string | undefined, accept: boolean, promptText?: string, signal?: AbortSignal): Promise<BrowserDialogInfo> {
    // 进入前检查取消
    throwIfAborted(signal)
    // 取活动标签页
    const tab = this.requireActiveTab()
    // 取待处理弹窗
    const dialog = tab.pendingDialog
    // 没有待处理弹窗时报错
    if (!dialog) throw new Error('当前页面没有待处理弹窗，可调用 browser_dialog action=list 查看历史记录')
    // 指定了 ID 但不匹配时报错
    if (dialogId && dialog.id !== dialogId) throw new Error(`未找到待处理弹窗 ${dialogId}，当前待处理弹窗为 ${dialog.id}`)
    // 取调试器
    const dbg = tab.view.webContents.debugger
    // 调试器不可用时报错
    if (!dbg.isAttached()) throw new Error('当前环境无法处理页面弹窗（调试器未附加）')
    // 发送处理命令
    await raceAbort(
      dbg.sendCommand('Page.handleJavaScriptDialog', {
        accept,
        promptText: accept && typeof promptText === 'string' ? promptText : undefined
      }),
      signal
    )
    // 标记已处理
    dialog.handled = true
    // 记录处理结果
    dialog.accepted = accept
    // 清空待处理引用
    tab.pendingDialog = null
    // 返回弹窗信息
    return { ...dialog }
  }

  /** 读取下载记录。 */
  downloads(): BrowserDownloadInfo[] {
    // 返回浅拷贝
    return this.downloadRecords.map((item) => ({ ...item }))
  }

  /** 等待指定或最近一次下载结束。 */
  async waitForDownload(downloadId: string | undefined, timeoutMs?: number, signal?: AbortSignal): Promise<BrowserDownloadInfo> {
    // 进入前检查取消
    throwIfAborted(signal)
    // 查找目标下载记录
    const target = downloadId ? this.downloadRecords.find((item) => item.id === downloadId) : this.downloadRecords[this.downloadRecords.length - 1]
    // 没有记录时报错
    if (!target) throw new Error(downloadId ? `未找到下载 ${downloadId}` : '当前没有下载任务')
    // 超时毫秒
    const timeout = Number.isFinite(Number(timeoutMs)) ? Math.max(0, Math.min(AGENT_RUNTIME_LIMITS.browserWaitMaxMs, Math.floor(Number(timeoutMs)))) : AGENT_RUNTIME_LIMITS.browserWaitDefaultMs
    // 截止时间
    const deadline = Date.now() + timeout
    // 轮询直到完成或超时
    while (target.state === 'progressing') {
      // 进入前检查取消
      throwIfAborted(signal)
      // 超时返回当前进度
      if (Date.now() >= deadline) throw new Error(`等待下载超时，当前已接收 ${target.receivedBytes}/${target.totalBytes || '未知'} 字节`)
      // 短暂等待
      await sleep(100, signal)
    }
    // 返回快照
    return { ...target }
  }

  /** 切换到指定标签页并返回快照。 */
  async switchTab(tabId: string, signal?: AbortSignal): Promise<BrowserPageSnapshot> {
    // 进入前检查取消
    throwIfAborted(signal)
    // 查找标签页
    const tab = this.tabs.get(tabId)
    // 不存在时报错
    if (!tab || tab.view.webContents.isDestroyed()) throw new Error(`标签页不存在或已关闭：${tabId}`)
    // 设为活动标签页
    this.activeTabId = tabId
    // 切换原生视图显隐到新活动标签
    this.syncPresentation()
    // 通知外部更新活动标签
    this.emitState()
    // 读取并返回快照
    return this.readSnapshot(tab, undefined, signal)
  }

  /** 销毁指定标签页。 */
  private destroyTab(tabId: string): void {
    // 查找标签页
    const tab = this.tabs.get(tabId)
    // 不存在直接返回
    if (!tab) return
    // 从映射移除（先移除避免 destroyed 事件重复清理）
    this.tabs.delete(tabId)
    // 活动标签被关闭时切换
    if (this.activeTabId === tabId) {
      // 剩余标签 ID 列表
      const remaining = [...this.tabs.keys()]
      // 设置新的活动标签页
      this.activeTabId = remaining.length > 0 ? remaining[remaining.length - 1] : null
    }
    // 移除视图并关闭页面 webContents
    this.disposeTabView(tab)
    // 同步新活动标签的显隐
    this.syncPresentation()
    // 通知外部标签已关闭
    this.emitState()
  }

  /** 关闭指定标签页，未传时关闭当前标签页。 */
  async closeTab(tabId?: string, signal?: AbortSignal): Promise<BrowserTabInfo[]> {
    // 进入前检查取消
    throwIfAborted(signal)
    // 确定目标 ID
    const targetId = tabId ?? this.activeTabId
    // 没有目标直接返回列表
    if (!targetId) return []
    // 目标不存在时报错
    if (!this.tabs.has(targetId)) throw new Error(`标签页不存在或已关闭：${targetId}`)
    // 销毁标签页
    this.destroyTab(targetId)
    // 返回剩余标签页
    return this.listTabs()
  }

  /** 关闭全部浏览器标签与宿主资源。 */
  async close(_signal?: AbortSignal): Promise<void> {
    // 逐个销毁标签页
    for (const id of [...this.tabs.keys()]) {
      // 销毁单个标签页
      this.destroyTab(id)
    }
    // 清空活动标签页
    this.activeTabId = null
    // 清空面板区域引用
    this.panelBounds = null
    // 隐藏面板
    this.panelVisible = false
    // 自己创建的隐藏宿主窗口在关闭时销毁，主窗口宿主不能销毁
    if (this.ownsHostWindow && !this.hostWindow.isDestroyed()) this.hostWindow.destroy()
    // 通知外部状态清空
    this.emitState()
  }
}