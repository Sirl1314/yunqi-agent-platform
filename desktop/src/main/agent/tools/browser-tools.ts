/**
 * 内置浏览器工具（阶段 14C，阶段 17A 完整能力升级）：
 * - 基础：browser_open / browser_snapshot / browser_click / browser_type / browser_close；
 * - 多标签：browser_tabs（list/new/switch/close）；
 * - 复杂交互：browser_form（文本/下拉/复选/单选/提交）、browser_upload（工作区文件）、browser_click 坐标点击；
 * - 等待与观测：browser_wait（正文/元素/URL/网络空闲）、browser_network_log、browser_dialog、browser_downloads；
 * - 截图与视觉定位：browser_screenshot 保存 PNG 到工作区并返回带 rect/center 的元素列表；
 * - 驱动可注入（Electron 无头 BrowserWindow 或测试假驱动），工具层统一参数校验、沙盒边界与结果结构。
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ToolDefinition, ToolExecutionContext } from '../tool-registry'
import type { BrowserDriver, BrowserElementSnapshot, BrowserPageSnapshot, BrowserTabInfo } from '../browser/browser-driver'
import type { WorkspaceSandbox } from '../workspace/sandbox'
import { evaluateProtectedPath } from '../security/protected-path'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'
import {
  clampBrowserRetryMs,
  clampBrowserWaitMs,
  clampBrowserWaitTimeoutMs,
  clampDownloadWaitTimeoutMs
} from '../browser/browser-utils'

/** 浏览器工具选项。 */
export interface BrowserToolsOptions {
  // 浏览器驱动实现
  driver: BrowserDriver
  // 当前会话工作区沙盒；截图写入与文件上传需要它校验路径边界
  sandbox?: WorkspaceSandbox
}

/** 把参数收敛为对象。 */
function asObject(args: unknown): Record<string, unknown> {
  // 非对象按空对象处理
  return args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
}

/** 读取可选毫秒参数并限制范围。 */
function readWaitMs(value: unknown, fallback = AGENT_RUNTIME_LIMITS.browserDefaultWaitMs): number {
  // 使用共享收敛函数
  return clampBrowserWaitMs(value, AGENT_RUNTIME_LIMITS.browserMaxWaitMs, fallback)
}

/** 把快照包装成模型易读的工具结果。 */
function formatSnapshot(snapshot: BrowserPageSnapshot): Record<string, unknown> {
  // 返回统一结构
  return {
    ok: true,
    tab_id: snapshot.tabId,
    title: snapshot.title,
    url: snapshot.url,
    text: snapshot.text,
    truncated: snapshot.truncated,
    tabs: snapshot.tabs,
    frames: snapshot.frames,
    pending_dialog: snapshot.pendingDialog ?? null,
    elements: snapshot.elements,
    // 阶段 21R：页面可见图片候选地址，供原图直存工具选择
    images: snapshot.images ?? [],
    hint: snapshot.pendingDialog
      ? `页面弹出 ${snapshot.pendingDialog.type} 弹窗「${snapshot.pendingDialog.message}」，请先调用 browser_dialog 处理。`
      : snapshot.elements.length > 0
        ? '可交互元素已带 ref；需要点击/输入/填表时把对应 ref 传给 browser_click / browser_type / browser_form；画布等无 DOM 目标可使用元素 center 坐标调用 browser_click。保存页面图片请优先把 images[].src 传给 browser_save_image 直接下载原图，不要为保存图片新开标签页再截图。'
        : '当前页面没有检测到可交互元素，可直接阅读 text 或换一个地址；保存页面图片请优先把 images[].src 传给 browser_save_image 下载原图。'
  }
}

/** 校验工具是否已绑定工作区沙盒。 */
function requireSandbox(options: BrowserToolsOptions): WorkspaceSandbox | null {
  // 未绑定时返回 null，由调用方返回可读错误
  return options.sandbox ?? null
}

/** 解析并校验工作区路径：边界、授权、受保护路径都通过后返回绝对路径与相对路径。 */
function resolveSafePath(
  sandbox: WorkspaceSandbox,
  input: string,
  callId: string | undefined
): { absPath: string; relativePath: string } | { error: string } {
  // 空路径拒绝
  if (!input) return { error: '缺少路径参数' }
  try {
    // 沙盒解析路径与越界状态
    const info = sandbox.resolve(input)
    // 工作区外路径必须已获得本次或持久授权
    if (!sandbox.isAllowed(callId, info.absPath)) return { error: `目标路径超出工作区且未获得授权：${info.absPath}` }
    // 阶段 16B：禁止触碰 .git/.env/密钥等受保护路径
    const protectedResult = evaluateProtectedPath(info.absPath, sandbox.root)
    // 命中受保护路径直接拒绝
    if (protectedResult.protected) return { error: protectedResult.reason ?? '受保护路径禁止访问' }
    // 校验通过返回路径信息
    return { absPath: info.absPath, relativePath: info.relativePath.replace(/\\/g, '/') }
  } catch (error) {
    // 解析异常转可读错误
    return { error: error instanceof Error ? error.message : '路径解析失败' }
  }
}

/** 检查驱动是否实现了阶段 17A 的可选能力。 */
function requireDriverMethod<T>(value: T | undefined, label: string): T | { error: string } {
  // 未实现时返回可读错误
  if (typeof value !== 'function') return { error: `当前浏览器驱动不支持${label}` }
  // 已实现返回方法引用
  return value
}

/** 把异常转成工具错误结果。 */
function toErrorResult(error: unknown, fallback: string): { ok: false; error: string } {
  // 优先使用错误对象消息
  return { ok: false, error: error instanceof Error ? error.message : fallback }
}

/** 创建内置浏览器工具列表。 */
export function createBrowserTools(options: BrowserToolsOptions): ToolDefinition[] {
  // 共享超时取集中配置
  const timeoutMs = AGENT_RUNTIME_LIMITS.browserTimeoutMs
  // 返回全部浏览器工具
  return [
    {
      name: 'browser_open',
      description:
        '用桌面端内置无头浏览器新建标签页打开 http/https 网页，返回标签页列表、页面标题、可见正文（含 iframe）、弹窗状态和带 ref/坐标的可交互元素。用于搜索、查网页、填写表单或点击页面按钮；只读查询优先用 web_search，需要真实网页交互时用本工具。',
      source: 'local',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '要打开的 http/https 地址' },
          wait_ms: { type: 'integer', description: '页面加载后额外等待毫秒数，默认 600，最大 8000' }
        },
        required: ['url'],
        additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      timeoutMs,
      execute: async (args: unknown, context?: ToolExecutionContext) => {
        // 取参数
        const data = asObject(args)
        // 读取 URL
        const url = typeof data.url === 'string' ? data.url.trim() : ''
        // 空 URL 报错
        if (!url) return { ok: false, error: '缺少 url 参数' }
        try {
          // 打开新标签页并返回快照，透传取消信号
          return formatSnapshot(await options.driver.open(url, readWaitMs(data.wait_ms), context?.signal))
        } catch (error) {
          // 异常转可读错误
          return toErrorResult(error, '打开网页失败')
        }
      }
    },
    {
      name: 'browser_snapshot',
      description:
        '读取内置浏览器当前活动标签页的最新正文、iframe 信息、网络弹窗状态与可交互元素 ref/坐标。页面变化、等待加载或不确定元素是否存在时调用；多标签页列表也随快照返回。',
      source: 'local',
      inputSchema: {
        type: 'object',
        properties: {
          max_chars: { type: 'integer', description: '最多返回的正文长度，默认 20000，范围 1000~60000' }
        },
        additionalProperties: false
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      timeoutMs,
      execute: async (args: unknown, context?: ToolExecutionContext) => {
        // 取参数
        const data = asObject(args)
        // 解析正文上限
        const raw = Number(data.max_chars)
        // 默认值取集中配置并限制在上下限内
        const maxChars = Number.isFinite(raw)
          ? Math.max(
              AGENT_RUNTIME_LIMITS.browserSnapshotMinChars,
              Math.min(AGENT_RUNTIME_LIMITS.browserSnapshotMaxChars, Math.floor(raw))
            )
          : AGENT_RUNTIME_LIMITS.browserSnapshotDefaultChars
        try {
          // 读取快照，透传取消信号
          const snapshot = await options.driver.snapshot(maxChars, context?.signal)
          // 未打开页面时提示
          if (!snapshot) return { ok: false, error: '内置浏览器当前没有打开页面，请先调用 browser_open' }
          // 返回快照
          return formatSnapshot(snapshot)
        } catch (error) {
          // 异常转可读错误
          return toErrorResult(error, '读取页面快照失败')
        }
      }
    },
    {
      name: 'browser_tabs',
      description:
        `管理内置浏览器多个标签页：list 列出全部标签页；new 新建标签页并打开 url；switch 切换活动标签页；close 关闭指定或当前标签页。单个浏览器最多同时保留 ${AGENT_RUNTIME_LIMITS.browserMaxTabs} 个标签页；保存网页图片请直接用 browser_save_image，不要为每张图片新开标签页。切换后可用 browser_snapshot 查看页面。`,
      source: 'local',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'new', 'switch', 'close'], description: '操作类型' },
          url: { type: 'string', description: 'action=new 时要打开的 http/https 地址' },
          tab_id: { type: 'string', description: 'action=switch/close 时的标签页 ID，close 不传则关闭当前标签页' }
        },
        required: ['action'],
        additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      timeoutMs,
      execute: async (args: unknown, context?: ToolExecutionContext) => {
        // 取参数
        const data = asObject(args)
        // 操作类型
        const action = typeof data.action === 'string' ? data.action.trim() : ''
        try {
          // 列出标签页
          if (action === 'list') {
            // 驱动未实现时返回错误
            const listTabs = requireDriverMethod(options.driver.listTabs?.bind(options.driver), '多标签页')
            // 检查错误结果
            if (typeof listTabs !== 'function') return listTabs
            // 返回列表
            return { ok: true, tabs: listTabs() }
          }
          // 新建标签页
          if (action === 'new') {
            // 校验 URL
            const url = typeof data.url === 'string' ? data.url.trim() : ''
            // 缺少 URL 报错
            if (!url) return { ok: false, error: 'action=new 需要提供 url 参数' }
            // 校验方法存在
            const newTab = requireDriverMethod(options.driver.newTab?.bind(options.driver), '新建标签页')
            // 检查错误结果
            if (typeof newTab !== 'function') return newTab
            // 新建并返回快照
            return formatSnapshot(await newTab(url, AGENT_RUNTIME_LIMITS.browserDefaultWaitMs, context?.signal))
          }
          // 切换标签页
          if (action === 'switch') {
            // 读取 tab_id
            const tabId = typeof data.tab_id === 'string' ? data.tab_id.trim() : ''
            // 缺少 tab_id 报错
            if (!tabId) return { ok: false, error: 'action=switch 需要提供 tab_id 参数' }
            // 校验方法存在
            const switchTab = requireDriverMethod(options.driver.switchTab?.bind(options.driver), '切换标签页')
            // 检查错误结果
            if (typeof switchTab !== 'function') return switchTab
            // 切换并返回快照
            return formatSnapshot(await switchTab(tabId, context?.signal))
          }
          // 关闭标签页
          if (action === 'close') {
            // 校验方法存在
            const closeTab = requireDriverMethod(options.driver.closeTab?.bind(options.driver), '关闭标签页')
            // 检查错误结果
            if (typeof closeTab !== 'function') return closeTab
            // 可选 tab_id
            const tabId = typeof data.tab_id === 'string' && data.tab_id.trim() ? data.tab_id.trim() : undefined
            // 关闭并返回剩余标签页
            const tabs = await closeTab(tabId, context?.signal)
            // 返回结果
            return { ok: true, tabs, message: '标签页已关闭' }
          }
          // 非法操作
          return { ok: false, error: 'action 只能是 list/new/switch/close' }
        } catch (error) {
          // 异常转可读错误
          return toErrorResult(error, '管理标签页失败')
        }
      }
    },
    {
      name: 'browser_click',
      description:
        '点击内置浏览器当前页面：传 ref 点击快照元素（元素暂未出现时默认短暂重试），或传 x/y 坐标点击画布/图片等视觉目标（坐标可取 browser_screenshot 返回的 center）。点击后返回最新页面快照。会产生页面操作，需要用户确认。',
      source: 'local',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: '元素引用，例如 e3；与 x/y 二选一' },
          x: { type: 'number', description: '按坐标点击时的横坐标（像素）' },
          y: { type: 'number', description: '按坐标点击时的纵坐标（像素）' },
          wait_ms: { type: 'integer', description: '点击后等待毫秒数，默认 600，最大 8000' },
          retry_ms: { type: 'integer', description: '元素暂未出现时的重试毫秒数，默认 1500，最大 5000' }
        },
        additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      timeoutMs,
      execute: async (args: unknown, context?: ToolExecutionContext) => {
        // 取参数
        const data = asObject(args)
        // 读取 ref
        const ref = typeof data.ref === 'string' ? data.ref.trim() : ''
        // 读取坐标
        const x = Number(data.x)
        // 读取坐标
        const y = Number(data.y)
        // 读取等待时间
        const waitMs = readWaitMs(data.wait_ms)
        try {
          // 有 ref 优先按元素点击
          if (ref) {
            // 校验方法存在
            const click = requireDriverMethod(options.driver.click?.bind(options.driver), '点击元素')
            // 检查错误结果
            if (typeof click !== 'function') return click
            // 点击并返回最新快照
            return formatSnapshot(await click(ref, waitMs, context?.signal, clampBrowserRetryMs(data.retry_ms)))
          }
          // 坐标点击
          if (Number.isFinite(x) && Number.isFinite(y)) {
            // 校验方法存在
            const clickAt = requireDriverMethod(options.driver.clickAt?.bind(options.driver), '坐标点击')
            // 检查错误结果
            if (typeof clickAt !== 'function') return clickAt
            // 坐标点击并返回快照
            return formatSnapshot(await clickAt(x, y, waitMs, context?.signal))
          }
          // 两种定位方式都没提供
          return { ok: false, error: '需要提供 ref 或同时提供 x、y 坐标' }
        } catch (error) {
          // 异常转可读错误
          return toErrorResult(error, '点击页面元素失败')
        }
      }
    },
    {
      name: 'browser_type',
      description:
        '向内建浏览器当前页面里指定 ref 的输入框/文本域/contenteditable/下拉框填写文本；submit=true 时触发回车与表单提交，并返回最新页面快照。元素暂未出现时默认短暂重试；复选框/文件框请分别使用 browser_form / browser_upload。填写表单会产生页面操作，需要用户确认。',
      source: 'local',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: '输入元素引用，例如 e2' },
          text: { type: 'string', description: '要填写的内容' },
          submit: { type: 'boolean', description: '是否提交表单或触发回车，默认 false' },
          wait_ms: { type: 'integer', description: '输入后等待毫秒数，默认 600，最大 8000' },
          retry_ms: { type: 'integer', description: '元素暂未出现时的重试毫秒数，默认 1500，最大 5000' }
        },
        required: ['ref', 'text'],
        additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      timeoutMs,
      execute: async (args: unknown, context?: ToolExecutionContext) => {
        // 取参数
        const data = asObject(args)
        // 读取 ref
        const ref = typeof data.ref === 'string' ? data.ref.trim() : ''
        // 读取文本（保留空格）
        const text = typeof data.text === 'string' ? data.text : ''
        // 空 ref 报错
        if (!ref) return { ok: false, error: '缺少 ref 参数' }
        // 文本上限防止一次塞入过大内容
        if (text.length > AGENT_RUNTIME_LIMITS.browserMaxTypeChars) {
          return { ok: false, error: `输入文本过长（上限 ${AGENT_RUNTIME_LIMITS.browserMaxTypeChars} 字符）` }
        }
        try {
          // 输入并返回最新快照，透传取消信号
          return formatSnapshot(
            await options.driver.type(
              ref,
              text,
              data.submit === true,
              readWaitMs(data.wait_ms),
              context?.signal,
              clampBrowserRetryMs(data.retry_ms)
            )
          )
        } catch (error) {
          // 异常转可读错误
          return toErrorResult(error, '填写页面输入框失败')
        }
      }
    },
    {
      name: 'browser_form',
      description:
        '一次填写复杂表单的多个字段：fields 每项包含 ref，以及 value（文本/下拉单值）、selected（下拉多选值数组）、checked（复选框/单选框布尔值）、submit（该字段后提交）；支持文本框、文本域、contenteditable、select、checkbox、radio，也支持顶层 submit=true 在全部填写后提交表单。会修改页面，需要用户确认。',
      source: 'local',
      inputSchema: {
        type: 'object',
        properties: {
          fields: {
            type: 'array',
            description: '表单字段列表，最多 20 项',
            items: {
              type: 'object',
              properties: {
                ref: { type: 'string', description: '元素引用' },
                value: { type: 'string', description: '文本值或下拉框单值' },
                selected: { type: 'array', items: { type: 'string' }, description: '下拉框多选值（value 或文案）' },
                checked: { type: 'boolean', description: '复选框/单选框目标勾选状态' },
                submit: { type: 'boolean', description: '该字段填写后是否触发提交' }
              },
              required: ['ref'],
              additionalProperties: false
            }
          },
          submit: { type: 'boolean', description: '全部字段填写后是否提交表单，默认 false' },
          wait_ms: { type: 'integer', description: '填写后等待毫秒数，默认 600，最大 8000' },
          retry_ms: { type: 'integer', description: '元素暂未出现时的重试毫秒数，默认 1500，最大 5000' }
        },
        required: ['fields'],
        additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      timeoutMs,
      execute: async (args: unknown, context?: ToolExecutionContext) => {
        // 取参数
        const data = asObject(args)
        // 读取字段列表
        const rawFields = Array.isArray(data.fields) ? data.fields : []
        // 字段数量校验
        if (rawFields.length === 0) return { ok: false, error: '缺少 fields 表单字段' }
        // 超过上限拒绝
        if (rawFields.length > AGENT_RUNTIME_LIMITS.browserMaxFormFields) {
          return { ok: false, error: `单次最多填写 ${AGENT_RUNTIME_LIMITS.browserMaxFormFields} 个表单字段` }
        }
        // 规范化字段
        const fields = rawFields.map((item) => {
          // 每项必须是对象
          const field = asObject(item)
          // 返回标准结构
          return {
            ref: typeof field.ref === 'string' ? field.ref.trim() : '',
            value: typeof field.value === 'string' ? field.value : undefined,
            selected: Array.isArray(field.selected)
              ? field.selected.filter((value): value is string => typeof value === 'string')
              : undefined,
            checked: typeof field.checked === 'boolean' ? field.checked : undefined,
            submit: field.submit === true
          }
        })
        // 校验每个字段都有 ref
        if (fields.some((field) => !field.ref)) return { ok: false, error: 'fields 中每一项都需要 ref' }
        // 校验驱动能力
        const formFill = requireDriverMethod(options.driver.formFill?.bind(options.driver), '复杂表单填写')
        // 检查错误结果
        if (typeof formFill !== 'function') return formFill
        try {
          // 执行批量填写并返回快照
          return formatSnapshot(
            await formFill(
              fields,
              {
                waitMs: readWaitMs(data.wait_ms),
                retryMs: clampBrowserRetryMs(data.retry_ms),
                submit: data.submit === true
              },
              context?.signal
            )
          )
        } catch (error) {
          // 异常转可读错误
          return toErrorResult(error, '填写复杂表单失败')
        }
      }
    },
    {
      name: 'browser_upload',
      description:
        '向页面里的文件输入框（input[type=file]）上传当前工作区内文件：paths 必须是工作区相对路径或已授权路径，上传前受工作区沙盒与受保护路径校验。会上传本地文件到网页，需要用户确认。',
      source: 'local',
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: '文件输入框元素引用（browser_snapshot 返回的 type=file 元素）' },
          paths: { type: 'array', items: { type: 'string' }, description: '要上传的工作区文件路径列表，最多 10 个' },
          wait_ms: { type: 'integer', description: '上传后等待毫秒数，默认 600，最大 8000' }
        },
        required: ['ref', 'paths'],
        additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      timeoutMs,
      execute: async (args: unknown, context?: ToolExecutionContext) => {
        // 取参数
        const data = asObject(args)
        // 读取 ref
        const ref = typeof data.ref === 'string' ? data.ref.trim() : ''
        // 读取路径列表
        const rawPaths = Array.isArray(data.paths)
          ? data.paths.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
          : []
        // 校验参数
        if (!ref) return { ok: false, error: '缺少 ref 参数' }
        // 校验路径数量
        if (rawPaths.length === 0) return { ok: false, error: '缺少 paths 文件路径列表' }
        // 超过数量上限拒绝
        if (rawPaths.length > AGENT_RUNTIME_LIMITS.browserMaxUploadFiles) {
          return { ok: false, error: `单次最多上传 ${AGENT_RUNTIME_LIMITS.browserMaxUploadFiles} 个文件` }
        }
        // 校验沙盒
        const sandbox = requireSandbox(options)
        // 未绑定沙盒返回错误
        if (!sandbox) return { ok: false, error: '当前会话未绑定工作区，无法上传文件' }
        // 校验驱动能力
        const upload = requireDriverMethod(options.driver.upload?.bind(options.driver), '文件上传')
        // 检查错误结果
        if (typeof upload !== 'function') return upload
        // 解析全部文件路径
        const resolved: string[] = []
        // 逐个校验
        for (const item of rawPaths) {
          // 沙盒与授权校验
          const checked = resolveSafePath(sandbox, item, context?.callId)
          // 失败返回错误
          if ('error' in checked) return { ok: false, error: checked.error }
          // 文件必须存在
          if (!existsSync(checked.absPath)) return { ok: false, error: `上传文件不存在：${item}` }
          // 读取文件信息
          const stat = statSync(checked.absPath)
          // 只允许普通文件
          if (!stat.isFile()) return { ok: false, error: `只能上传普通文件：${item}` }
          // 单文件大小限制
          if (stat.size > AGENT_RUNTIME_LIMITS.browserMaxUploadBytes) {
            return { ok: false, error: `文件过大（上限 ${Math.floor(AGENT_RUNTIME_LIMITS.browserMaxUploadBytes / 1024 / 1024)}MB）：${item}` }
          }
          // 加入最终列表
          resolved.push(checked.absPath)
        }
        try {
          // 执行上传并返回快照
          const snapshot = await upload(ref, resolved, readWaitMs(data.wait_ms), context?.signal)
          // 附带上传文件数量
          return { ...formatSnapshot(snapshot), uploaded_count: resolved.length }
        } catch (error) {
          // 异常转可读错误
          return toErrorResult(error, '上传文件失败')
        }
      }
    },
    {
      name: 'browser_wait',
      description:
        '等待当前页面满足条件：text（正文包含文本，含 iframe）、ref（元素变为可见）、url_contains（URL 包含子串）、network_idle（无在途请求且静默 500ms）。可组合多个条件（需同时满足），默认等待 5 秒、最大 15 秒。',
      source: 'local',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '等待正文出现的文本' },
          ref: { type: 'string', description: '等待变为可见的元素引用' },
          url_contains: { type: 'string', description: '等待 URL 包含的子串' },
          network_idle: { type: 'boolean', description: '是否等待网络空闲' },
          timeout_ms: { type: 'integer', description: '等待超时毫秒数，默认 5000，最大 15000' }
        },
        additionalProperties: false
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      timeoutMs,
      execute: async (args: unknown, context?: ToolExecutionContext) => {
        // 取参数
        const data = asObject(args)
        // 读取文本条件
        const text = typeof data.text === 'string' && data.text ? data.text : undefined
        // 读取元素条件
        const ref = typeof data.ref === 'string' && data.ref.trim() ? data.ref.trim() : undefined
        // 读取 URL 条件
        const urlContains = typeof data.url_contains === 'string' && data.url_contains ? data.url_contains : undefined
        // 读取网络空闲条件
        const networkIdle = data.network_idle === true
        // 至少要有一个条件
        if (!text && !ref && !urlContains && !networkIdle) {
          return { ok: false, error: '至少需要提供 text、ref、url_contains、network_idle 中的一个条件' }
        }
        // 校验驱动能力
        const wait = requireDriverMethod(options.driver.wait?.bind(options.driver), '页面条件等待')
        // 检查错误结果
        if (typeof wait !== 'function') return wait
        try {
          // 等待条件满足
          const result = await wait(
            {
              text,
              ref,
              urlContains,
              networkIdle,
              timeoutMs: clampBrowserWaitTimeoutMs(data.timeout_ms)
            },
            context?.signal
          )
          // 返回等待结果
          return {
            ok: true,
            matched: result.matched,
            elapsed_ms: result.elapsedMs,
            url: result.url,
            title: result.title,
            reason: result.reason,
            hint: result.matched ? '等待条件已满足，可继续调用 browser_snapshot 查看最新页面。' : '等待超时，可检查页面文本/网络日志或改用其他定位方式。'
          }
        } catch (error) {
          // 异常转可读错误
          return toErrorResult(error, '等待页面条件失败')
        }
      }
    },
    {
      name: 'browser_save_image',
      description:
        '通过内置浏览器会话直接下载网络图片的原图字节并保存到工作区（默认 images/原始文件名），保留服务端原始分辨率和画质，不经过页面截图、不带黑边。用于保存网页照片、案例图、报告配图等；优先传入 browser_snapshot 返回的 images[].src 或已知图片直链。保存后系统会自动作为图片产物展示在聊天消息下方；只有确实需要观察页面布局或做视觉定位时才用 browser_screenshot，不要新开图片标签页再截图。',
      source: 'local',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '要保存的图片原图地址（http/https，通常来自页面快照 images[].src）' },
          path: { type: 'string', description: '可选保存路径（工作区相对路径）；不传默认保存到 images/原始文件名，重名自动追加序号' }
        },
        required: ['url'],
        additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      timeoutMs,
      execute: async (args: unknown, context?: ToolExecutionContext) => {
        // 取参数
        const data = asObject(args)
        // 读取原图地址
        const url = typeof data.url === 'string' ? data.url.trim() : ''
        // 缺少地址返回可读错误
        if (!url) return { ok: false, error: '缺少 url 参数：请传入图片原图地址' }
        // 读取可选保存路径
        const requestedPath = typeof data.path === 'string' ? data.path.trim() : ''
        // 校验工作区沙盒
        const sandbox = requireSandbox(options)
        // 未绑定沙盒返回错误
        if (!sandbox) return { ok: false, error: '当前会话未绑定工作区，无法保存图片' }
        // 校验驱动支持原图下载能力
        const fetchImage = requireDriverMethod(options.driver.fetchImage?.bind(options.driver), '原图下载')
        // 检查错误结果
        if (typeof fetchImage !== 'function') return fetchImage
        try {
          // 通过浏览器会话下载原始图片字节
          const fetched = await fetchImage(url, { signal: context?.signal })
          // 计算默认保存相对路径（images/原始文件名）
          let targetInput = requestedPath
          // 未指定路径时自动生成不重名文件名
          if (!targetInput) {
            // 默认图片目录绝对路径
            const imagesDir = join(sandbox.root, 'images')
            // 原始文件名
            const filename = fetched.filename
            // 拆分扩展名与主名
            const dot = filename.lastIndexOf('.')
            // 主名
            const stem = dot > 0 ? filename.slice(0, dot) : filename
            // 扩展名（含点）
            const ext = dot > 0 ? filename.slice(dot) : ''
            // 初始候选文件名
            let candidate = filename
            // 序号从 1 开始，重名时追加
            let index = 1
            // 循环直到不存在同名文件
            while (existsSync(join(imagesDir, candidate))) {
              // 生成带序号的新文件名
              candidate = `${stem} (${index})${ext}`
              // 序号递增
              index += 1
            }
            // 拼成工作区相对路径
            targetInput = `images/${candidate}`
          }
          // 校验路径安全（边界、授权、受保护路径）
          const checked = resolveSafePath(sandbox, targetInput, context?.callId)
          // 校验失败返回
          if ('error' in checked) return { ok: false, error: checked.error }
          // 确保父目录存在
          mkdirSync(dirname(checked.absPath), { recursive: true })
          // 写入原始字节，不做二次压缩或转码
          writeFileSync(checked.absPath, Buffer.from(fetched.bytes))
          // 返回保存结果与元数据
          return {
            ok: true,
            path: checked.relativePath,
            absolute_path: checked.absPath,
            // 统一显式产物契约：声明本次保存的图片产物，供 harness 自动登记并内联展示在聊天消息中
            artifacts: [checked.relativePath],
            mime: fetched.mime,
            bytes: fetched.bytes.byteLength,
            source_url: fetched.finalUrl,
            // 提示模型已自动展示，避免重复保存
            hint: '原图已按服务端原始字节保存并作为图片产物自动展示；无需再截图或另存副本。'
          }
        } catch (error) {
          // 异常转可读错误
          return toErrorResult(error, '保存网络原图失败')
        }
      }
    },
    {
      name: 'browser_screenshot',
      description:
        '截取当前页面为 PNG 并保存到工作区（默认 .browser/screenshots/screenshot-时间戳.png），支持 full_page=true 整页截图；返回保存路径、像素尺寸以及带 rect/center 的元素视觉定位列表，便于对 canvas/图片等无法用 DOM 定位的目标做坐标点击，或页面本身没有可下载原图时需要留档画面。保存截图需要用户确认。如果只是要保存网页上的照片/配图，请优先用 browser_save_image 直接下载原图，不要打开图片地址再截图。截图会自动作为图片产物展示在聊天消息下方；如果截图只是用来观察页面、后面还要保存最终图片，不要把同一张图重复截图或另存一份到其他目录。',
      source: 'local',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '保存到工作区的相对路径，默认 .browser/screenshots/screenshot-<时间戳>.png' },
          full_page: { type: 'boolean', description: '是否截取整页，默认 false 仅当前视口' }
        },
        additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      timeoutMs,
      execute: async (args: unknown, context?: ToolExecutionContext) => {
        // 取参数
        const data = asObject(args)
        // 读取保存路径
        const requestedPath = typeof data.path === 'string' ? data.path.trim() : ''
        // 是否整页
        const fullPage = data.full_page === true
        // 校验沙盒
        const sandbox = requireSandbox(options)
        // 未绑定沙盒返回错误
        if (!sandbox) return { ok: false, error: '当前会话未绑定工作区，无法保存截图' }
        // 校验驱动能力
        const screenshot = requireDriverMethod(options.driver.screenshot?.bind(options.driver), '页面截图')
        // 检查错误结果
        if (typeof screenshot !== 'function') return screenshot
        try {
          // 截取页面
          const shot = await screenshot(fullPage, context?.signal)
          // 计算默认保存路径
          const targetInput = requestedPath || `.browser/screenshots/screenshot-${Date.now()}.png`
          // 校验路径安全
          const checked = resolveSafePath(sandbox, targetInput, context?.callId)
          // 校验失败返回
          if ('error' in checked) return { ok: false, error: checked.error }
          // 确保父目录存在
          mkdirSync(dirname(checked.absPath), { recursive: true })
          // 写入 PNG 文件
          writeFileSync(checked.absPath, shot.image)
          // 重新读取最新快照以返回元素坐标
          let elements: BrowserElementSnapshot[] = []
          try {
            // 读取快照
            const snapshot = await options.driver.snapshot(AGENT_RUNTIME_LIMITS.browserSnapshotDefaultChars, context?.signal)
            // 取元素列表
            elements = snapshot?.elements ?? []
          } catch {
            // 快照失败不影响截图保存结果
          }
          // 返回截图与视觉定位信息
          return {
            ok: true,
            path: checked.relativePath,
            absolute_path: checked.absPath,
            width: shot.width,
            height: shot.height,
            full_page: shot.fullPage,
            bytes: shot.image.length,
            elements: elements.map((element) => ({
              ref: element.ref,
              tag: element.tag,
              label: element.label,
              rect: element.rect,
              center: element.center,
              frame: element.frame
            })),
            hint: '截图已保存。可结合图片查看工具/视觉能力判断目标位置，再取元素 center 坐标调用 browser_click(x, y)，或直接使用 ref 点击/填写。'
          }
        } catch (error) {
          // 异常转可读错误
          return toErrorResult(error, '页面截图失败')
        }
      }
    },
    {
      name: 'browser_network_log',
      description:
        '读取当前标签页的网络请求日志，包含方法、URL、状态码、资源类型、耗时与失败原因；可按 filter_url 过滤子串、only_failed 只看失败请求，clear=true 在读取后清空日志。用于排查页面加载失败、接口报错或等待异步请求完成。',
      source: 'local',
      inputSchema: {
        type: 'object',
        properties: {
          filter_url: { type: 'string', description: '只保留 URL 包含该子串的请求' },
          only_failed: { type: 'boolean', description: '是否只返回失败请求（网络失败或状态码 >= 400）' },
          limit: { type: 'integer', description: '最多返回最近多少条，默认 50，最大 300' },
          clear: { type: 'boolean', description: '读取后是否清空日志，默认 false' }
        },
        additionalProperties: false
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      timeoutMs,
      execute: async (args: unknown, context?: ToolExecutionContext) => {
        // 取参数
        const data = asObject(args)
        // 过滤子串
        const filterUrl = typeof data.filter_url === 'string' ? data.filter_url.trim() : ''
        // 是否只看失败
        const onlyFailed = data.only_failed === true
        // 读取驱动方法
        const networkLog = requireDriverMethod(options.driver.networkLog?.bind(options.driver), '网络日志')
        // 检查错误结果
        if (typeof networkLog !== 'function') return networkLog
        try {
          // 取全部日志
          const entries = networkLog()
          // 按 URL 过滤
          let filtered = filterUrl ? entries.filter((entry) => entry.url.includes(filterUrl)) : entries
          // 只看失败或状态码错误
          if (onlyFailed) {
            filtered = filtered.filter((entry) => entry.failed === true || (typeof entry.status === 'number' && entry.status >= 400))
          }
          // 读取返回条数上限
          const rawLimit = Number(data.limit)
          // 默认 50，限制在 1~最大条数
          const limit = Number.isFinite(rawLimit)
            ? Math.max(1, Math.min(AGENT_RUNTIME_LIMITS.browserMaxNetworkEntries, Math.floor(rawLimit)))
            : 50
          // 取最近 N 条
          const selected = filtered.slice(-limit)
          // 需要时清空日志
          if (data.clear === true) options.driver.clearNetworkLog?.()
          // 返回结果
          return {
            ok: true,
            total: filtered.length,
            returned: selected.length,
            entries: selected,
            hint: selected.length === 0 ? '暂无匹配的网络请求日志。' : '可结合状态码、duration_ms 与 failed/error 判断请求是否正常。'
          }
        } catch (error) {
          // 异常转可读错误
          return toErrorResult(error, '读取网络日志失败')
        }
      }
    },
    {
      name: 'browser_dialog',
      description:
        '查看或处理当前页面弹窗（alert/confirm/prompt/beforeunload）：action=list 查看记录与待处理弹窗；accept 接受弹窗（prompt 可传 prompt_text 作为输入值）；dismiss 取消弹窗。页面有未处理弹窗时其他操作会被阻塞，需先处理。接受/取消弹窗需要用户确认。',
      source: 'local',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'accept', 'dismiss'], description: '操作类型' },
          dialog_id: { type: 'string', description: '要处理的弹窗 ID，省略时处理当前待处理弹窗' },
          prompt_text: { type: 'string', description: 'prompt 弹窗接受时输入的文本' }
        },
        required: ['action'],
        additionalProperties: false
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      timeoutMs,
      execute: async (args: unknown, context?: ToolExecutionContext) => {
        // 取参数
        const data = asObject(args)
        // 操作类型
        const action = typeof data.action === 'string' ? data.action.trim() : ''
        // 读取弹窗记录方法
        const dialogs = requireDriverMethod(options.driver.dialogs?.bind(options.driver), '页面弹窗')
        // 检查错误结果
        if (typeof dialogs !== 'function') return dialogs
        try {
          // 查看记录
          if (action === 'list') {
            // 返回记录列表
            return { ok: true, dialogs: dialogs(), hint: 'pending 弹窗会阻塞页面操作，请使用 accept 或 dismiss 处理。' }
          }
          // 接受或取消
          if (action === 'accept' || action === 'dismiss') {
            // 校验处理方法
            const handleDialog = requireDriverMethod(options.driver.handleDialog?.bind(options.driver), '处理页面弹窗')
            // 检查错误结果
            if (typeof handleDialog !== 'function') return handleDialog
            // 读取弹窗 ID
            const dialogId = typeof data.dialog_id === 'string' && data.dialog_id.trim() ? data.dialog_id.trim() : undefined
            // 读取 prompt 输入
            const promptText = typeof data.prompt_text === 'string' ? data.prompt_text : undefined
            // 处理弹窗
            const handled = await handleDialog(dialogId, action === 'accept', promptText, context?.signal)
            // 返回处理结果与最新记录
            return {
              ok: true,
              dialog: handled,
              dialogs: dialogs(),
              hint: `弹窗已${action === 'accept' ? '接受' : '取消'}，可调用 browser_snapshot 查看页面最新状态。`
            }
          }
          // 非法操作
          return { ok: false, error: 'action 只能是 list/accept/dismiss' }
        } catch (error) {
          // 异常转可读错误
          return toErrorResult(error, '处理页面弹窗失败')
        }
      }
    },
    {
      name: 'browser_downloads',
      description:
        '查看内置浏览器下载记录，或 wait=true 等待指定/最近一次下载完成；返回文件名、工作区相对路径、下载状态与字节进度。下载文件自动保存到当前工作区 .browser/downloads 目录，后续可用文件工具读取。',
      source: 'local',
      inputSchema: {
        type: 'object',
        properties: {
          wait: { type: 'boolean', description: '是否等待下载结束，默认 false' },
          download_id: { type: 'string', description: '要等待的下载 ID，省略时等待最近一次下载' },
          timeout_ms: { type: 'integer', description: '等待下载超时毫秒数，默认 5000，最大 15000' }
        },
        additionalProperties: false
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      timeoutMs,
      execute: async (args: unknown, context?: ToolExecutionContext) => {
        // 取参数
        const data = asObject(args)
        // 读取下载记录方法
        const downloads = requireDriverMethod(options.driver.downloads?.bind(options.driver), '下载记录')
        // 检查错误结果
        if (typeof downloads !== 'function') return downloads
        try {
          // 需要等待时调用等待方法
          if (data.wait === true) {
            // 校验等待方法
            const waitForDownload = requireDriverMethod(options.driver.waitForDownload?.bind(options.driver), '等待下载')
            // 检查错误结果
            if (typeof waitForDownload !== 'function') return waitForDownload
            // 读取下载 ID
            const downloadId = typeof data.download_id === 'string' && data.download_id.trim() ? data.download_id.trim() : undefined
            // 等待下载结束
            const download = await waitForDownload(downloadId, clampDownloadWaitTimeoutMs(data.timeout_ms), context?.signal)
            // 返回最新记录
            return {
              ok: true,
              download,
              downloads: downloads(),
              hint: download.state === 'completed' ? '下载已完成，可使用文件工具读取对应路径。' : `下载状态：${download.state}`
            }
          }
          // 直接返回列表
          const list = downloads()
          // 返回结果
          return {
            ok: true,
            downloads: list,
            hint: list.length === 0 ? '当前没有下载记录。' : '可传 wait=true 等待进行中的下载完成。'
          }
        } catch (error) {
          // 异常转可读错误
          return toErrorResult(error, '读取下载记录失败')
        }
      }
    },
    {
      name: 'browser_close',
      description: '关闭内置浏览器的全部标签页并释放窗口资源。任务结束或不再需要网页交互时调用。',
      source: 'local',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      timeoutMs,
      execute: async (_args: unknown, context?: ToolExecutionContext) => {
        try {
          // 关闭驱动，透传取消信号占位以保持接口一致
          await options.driver.close(context?.signal)
          // 返回成功
          return { ok: true, message: '内置浏览器页面已关闭' }
        } catch (error) {
          // 异常转可读错误
          return toErrorResult(error, '关闭浏览器失败')
        }
      }
    }
  ]
}