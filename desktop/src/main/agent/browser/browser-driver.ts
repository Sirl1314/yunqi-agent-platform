/**
 * 内置浏览器驱动接口（阶段 14C，阶段 17A 扩展）：
 * - 抽象多标签页、页面快照、点击/输入/复杂表单、上传下载、截图、等待、弹窗与网络日志；
 * - Electron 实现见 electron-browser-driver.ts，工具层只依赖本接口；
 * - 阶段 17A 新增能力全部使用可选方法，保证旧驱动与旧测试兼容。
 */

/** 元素在视口中的矩形区域（像素）。 */
export interface BrowserElementRect {
  // 左上角横坐标
  x: number
  // 左上角纵坐标
  y: number
  // 元素宽度
  width: number
  // 元素高度
  height: number
}

/** 元素中心点坐标，供视觉定位后坐标点击使用。 */
export interface BrowserElementCenter {
  // 中心点横坐标
  x: number
  // 中心点纵坐标
  y: number
}

/** 页面可交互元素描述。 */
export interface BrowserElementSnapshot {
  // 本次快照内的元素引用 ID，例如 e1、e2
  ref: string
  // 元素标签名（小写）
  tag: string
  // 元素类型（button/submit/text/file 等）
  type?: string
  // 可读文案或 aria-label
  label: string
  // 链接地址（仅 a 标签）
  href?: string
  // 输入框占位文案
  placeholder?: string
  // 当前值（输入框/下拉框/文本域）
  value?: string
  // 当前是否勾选（checkbox/radio）
  checked?: boolean
  // 是否禁用
  disabled?: boolean
  // 所属 iframe 序号（0 表示主文档）
  frame?: number
  // 所属 iframe 地址（主文档为空）
  frameUrl?: string
  // 元素在所属视口中的矩形区域
  rect?: BrowserElementRect
  // 元素中心点坐标
  center?: BrowserElementCenter
}

/** 浏览器标签页信息。 */
export interface BrowserTabInfo {
  // 标签页唯一 ID
  tabId: string
  // 页面标题
  title: string
  // 页面地址
  url: string
  // 是否为当前活动标签页
  active: boolean
  // 是否仍在加载
  loading: boolean
  // 阶段 23：是否可以后退（侧边栏浏览器按钮状态）
  canGoBack?: boolean
  // 阶段 23：是否可以前进
  canGoForward?: boolean
}

/** 页面内嵌框架信息。 */
export interface BrowserFrameInfo {
  // 框架序号（0 为主文档）
  index: number
  // 框架地址
  url: string
  // 框架标题
  title: string
}

/** 页面弹窗（alert/confirm/prompt/beforeunload）记录。 */
export interface BrowserDialogInfo {
  // 弹窗唯一 ID，例如 d1
  id: string
  // 弹窗类型
  type: string
  // 弹窗文案
  message: string
  // prompt 默认输入值
  defaultPrompt?: string
  // 触发弹窗的页面地址
  url?: string
  // 打开时间（Unix 毫秒）
  openedAt: number
  // 是否已处理
  handled: boolean
  // 处理结果：是否接受
  accepted?: boolean
}

/** 网络请求日志条目。 */
export interface BrowserNetworkEntry {
  // 请求 ID
  id: string
  // HTTP 方法
  method: string
  // 请求地址
  url: string
  // 响应状态码（完成响应后才有）
  status?: number
  // 资源类型（document/xhr/fetch/image 等）
  resourceType?: string
  // 请求开始时间（Unix 毫秒）
  startedAt: number
  // 请求耗时毫秒
  durationMs?: number
  // 是否加载失败
  failed?: boolean
  // 失败原因
  error?: string
}

/** 下载记录条目。 */
export interface BrowserDownloadInfo {
  // 下载唯一 ID
  id: string
  // 建议文件名
  filename: string
  // 保存到工作区的相对路径（下载完成前为空）
  relativePath?: string
  // 保存到工作区的绝对路径（下载完成前为空）
  path?: string
  // 来源地址
  url: string
  // 下载状态
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted'
  // 已接收字节数
  receivedBytes: number
  // 总字节数（未知时为 0）
  totalBytes: number
  // 开始时间（Unix 毫秒）
  startedAt: number
}

/** 页面图片候选（阶段 21R：供 browser_save_image 直接保存原图，不必截图）。 */
export interface BrowserImageSnapshot {
  // 图片真实地址（已解析为绝对 URL）
  src: string
  // alt 文案
  alt: string
  // 显示宽度（像素，四舍五入）
  width: number
  // 显示高度（像素，四舍五入）
  height: number
  // 所属 iframe 序号（0 表示主文档）
  frame?: number
}

/** 页面快照结果。 */
export interface BrowserPageSnapshot {
  // 当前页面标题
  title: string
  // 当前页面地址
  url: string
  // 可见正文（已按字符上限截断）
  text: string
  // 可交互元素列表
  elements: BrowserElementSnapshot[]
  // 正文是否被截断
  truncated: boolean
  // 当前活动标签页 ID（阶段 17A）
  tabId?: string
  // 当前全部标签页列表（阶段 17A）
  tabs?: BrowserTabInfo[]
  // 页面内嵌框架列表（阶段 17A）
  frames?: BrowserFrameInfo[]
  // 当前未处理弹窗（阶段 17A）
  pendingDialog?: BrowserDialogInfo | null
  // 页面可见图片候选列表（阶段 21R）
  images?: BrowserImageSnapshot[]
}

/** 复杂表单字段操作描述。 */
export interface BrowserFormField {
  // 目标元素引用
  ref: string
  // 文本值（输入框/文本域/contenteditable/下拉框单值）
  value?: string
  // 下拉框多选值（按 option value 或文案匹配）
  selected?: string[]
  // 复选框/单选框目标勾选状态
  checked?: boolean
  // 是否在该字段后触发 Enter / 表单提交
  submit?: boolean
}

/** 复杂表单填写选项。 */
export interface BrowserFormOptions {
  // 填写后额外等待毫秒数
  waitMs?: number
  // 元素缺失时重试毫秒数
  retryMs?: number
  // 全部字段填写完后是否提交表单
  submit?: boolean
}

/** 等待条件。 */
export interface BrowserWaitCondition {
  // 等待正文包含指定文本
  text?: string
  // 等待指定元素引用变为可见
  ref?: string
  // 等待 URL 包含指定子串
  urlContains?: string
  // 等待网络空闲
  networkIdle?: boolean
  // 超时毫秒
  timeoutMs?: number
  // 轮询间隔毫秒
  pollMs?: number
}

/** 等待结果。 */
export interface BrowserWaitResult {
  // 是否在超时前满足条件
  matched: boolean
  // 实际等待耗时
  elapsedMs: number
  // 未满足的说明
  reason?: string
  // 当前页面地址
  url?: string
  // 当前页面标题
  title?: string
}

/** 页面截图结果（由工具层负责写入工作区文件）。 */
export interface BrowserScreenshotResult {
  // PNG 图片字节
  image: Buffer
  // 图片宽度（像素）
  width: number
  // 图片高度（像素）
  height: number
  // 是否整页截图
  fullPage: boolean
}

/** 原图下载结果（阶段 21R：保留服务端原始字节与分辨率，不经过渲染截图）。 */
export interface BrowserFetchedImage {
  // 原图字节
  bytes: Uint8Array
  // 响应 MIME 类型
  mime: string
  // 跟随重定向后的最终地址
  finalUrl: string
  // 从 URL 或 MIME 推导的文件名
  filename: string
}

/** 浏览器驱动接口；所有异步操作均支持阶段 16A 的取消信号。 */
export interface BrowserDriver {
  /** 打开指定 http/https 地址并等待页面加载。 */
  open(url: string, waitMs?: number, signal?: AbortSignal): Promise<BrowserPageSnapshot>
  /** 读取当前页面快照；未打开页面时返回 null。 */
  snapshot(maxChars?: number, signal?: AbortSignal): Promise<BrowserPageSnapshot | null>
  /** 点击快照里的元素引用。 */
  click(ref: string, waitMs?: number, signal?: AbortSignal, retryMs?: number): Promise<BrowserPageSnapshot>
  /** 向快照里的输入元素填入文本，可选触发回车提交。 */
  type(ref: string, text: string, submit?: boolean, waitMs?: number, signal?: AbortSignal, retryMs?: number): Promise<BrowserPageSnapshot>
  /** 关闭浏览器窗口并释放资源。 */
  close(signal?: AbortSignal): Promise<void>
  /** 新建标签页并打开地址（阶段 17A，可选）。 */
  newTab?(url: string, waitMs?: number, signal?: AbortSignal): Promise<BrowserPageSnapshot>
  /** 列出全部标签页（阶段 17A，可选）。 */
  listTabs?(): BrowserTabInfo[]
  /** 切换到指定标签页并返回其快照（阶段 17A，可选）。 */
  switchTab?(tabId: string, signal?: AbortSignal): Promise<BrowserPageSnapshot>
  /** 关闭指定标签页，未传时关闭当前标签页（阶段 17A，可选）。 */
  closeTab?(tabId?: string, signal?: AbortSignal): Promise<BrowserTabInfo[]>
  /** 按坐标点击页面（用于画布/图片等视觉定位目标，阶段 17A，可选）。 */
  clickAt?(x: number, y: number, waitMs?: number, signal?: AbortSignal): Promise<BrowserPageSnapshot>
  /** 批量填写复杂表单字段（阶段 17A，可选）。 */
  formFill?(fields: BrowserFormField[], options?: BrowserFormOptions, signal?: AbortSignal): Promise<BrowserPageSnapshot>
  /** 向文件输入框上传工作区文件（阶段 17A，可选）。 */
  upload?(ref: string, filePaths: string[], waitMs?: number, signal?: AbortSignal): Promise<BrowserPageSnapshot>
  /** 等待指定条件满足（阶段 17A，可选）。 */
  wait?(condition: BrowserWaitCondition, signal?: AbortSignal): Promise<BrowserWaitResult>
  /** 截取当前页面 PNG（阶段 17A，可选）。 */
  screenshot?(fullPage?: boolean, signal?: AbortSignal): Promise<BrowserScreenshotResult>
  /** 通过浏览器会话直接下载网络图片原始字节（阶段 21R，可选）。 */
  fetchImage?(url: string, options?: { referer?: string; signal?: AbortSignal }): Promise<BrowserFetchedImage>
  /** 读取当前标签页网络日志（阶段 17A，可选）。 */
  networkLog?(): BrowserNetworkEntry[]
  /** 清空当前标签页网络日志（阶段 17A，可选）。 */
  clearNetworkLog?(): void
  /** 读取当前标签页弹窗记录（阶段 17A，可选）。 */
  dialogs?(): BrowserDialogInfo[]
  /** 处理当前页面的待处理弹窗（阶段 17A，可选）。 */
  handleDialog?(dialogId: string | undefined, accept: boolean, promptText?: string, signal?: AbortSignal): Promise<BrowserDialogInfo>
  /** 读取下载记录（阶段 17A，可选）。 */
  downloads?(): BrowserDownloadInfo[]
  /** 等待下载完成（阶段 17A，可选）。 */
  waitForDownload?(downloadId: string | undefined, timeoutMs?: number, signal?: AbortSignal): Promise<BrowserDownloadInfo>
}