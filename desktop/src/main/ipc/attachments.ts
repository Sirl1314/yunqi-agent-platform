/**
 * 附件选择 IPC（阶段 5F 修订）：
 * - attachments:pickFiles 打开系统文件选择框（多选），返回所选文件路径与基础信息；
 * - attachments:pickFolder 打开系统目录选择框，返回所选文件夹；
 * - 只负责“挑文件”，真正复制到会话工作区 uploads 在 agent:stream 发送消息时完成；
 * - 两个入口都先校验登录态，避免未登录读取本地会话或弹出系统框。
 */
import { app, clipboard, dialog, ipcMain } from 'electron'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import type {
  AttachmentDescribeResult,
  AttachmentPickResult,
  AttachmentPreviewResult,
  ChatAttachmentInput
} from '@shared/models'
import { readSession } from '../auth/session-store'
import { openDatabase } from '../local-db/client'
import { ensureConversationWorkspace } from '../agent/workspace/service'
import { isPathWithin } from '../security/workspace-paths'

/** 图片扩展名集合，用于标记附件类型（与主进程附件落盘逻辑保持一致）。 */
const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.svg',
  '.ico',
  '.tif',
  '.tiff',
  '.avif'
])

/** 图片扩展名对应的 MIME 类型，用于把本地图片读成 dataURL 给渲染层预览。 */
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif'
}

/** 预览图片最大字节数（8 MB），避免把超大图读进内存撑爆 IPC。 */
const MAX_PREVIEW_BYTES = 8 * 1024 * 1024

/** 从系统剪贴板粘贴的图片最大字节数（20 MB），避免超大截图写盘与后续预览失败。 */
const MAX_CLIPBOARD_IMAGE_BYTES = 20 * 1024 * 1024

/** 剪贴板临时图片保留时长（24 小时），过期文件在下次粘贴时顺带清理。 */
const CLIPBOARD_IMAGE_TTL_MS = 24 * 60 * 60 * 1000

/** 生成不与现有文件冲突的剪贴板图片文件名（带本地时间戳，统一 PNG）。 */
function buildClipboardImageName(directory: string): string {
  // 取当前本地时间，拼出可读的日期时间戳
  const now = new Date()
  // 两位补零工具，保证时间戳长度固定
  const pad = (value: number): string => String(value).padStart(2, '0')
  // 基础时间戳：年月日-时分秒
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  // 首个候选文件名
  let candidate = `粘贴图片-${stamp}.png`
  // 重名序号从 2 开始递增
  let index = 2
  // 同一秒多次粘贴时追加序号，避免覆盖前一张
  while (existsSync(join(directory, candidate))) {
    // 生成本次候选文件名
    candidate = `粘贴图片-${stamp}-${index}.png`
    // 序号递增
    index += 1
  }
  // 返回最终文件名
  return candidate
}

/** 清理超过保留时长的剪贴板临时图片，失败静默不影响本次粘贴。 */
function cleanupOldClipboardImages(directory: string): void {
  // 清理动作整体容错
  try {
    // 当前时间戳，用于判断是否过期
    const now = Date.now()
    // 遍历临时目录内文件
    for (const name of readdirSync(directory)) {
      // 只清理本功能生成的图片文件
      if (!name.startsWith('粘贴图片-') || !name.toLowerCase().endsWith('.png')) continue
      // 拼接完整路径
      const fullPath = join(directory, name)
      // 读取文件时间并判断是否超期
      try {
        // 超过保留时长才删除
        if (now - statSync(fullPath).mtimeMs > CLIPBOARD_IMAGE_TTL_MS) unlinkSync(fullPath)
      } catch {
        // 单个文件清理失败跳过
      }
    }
  } catch {
    // 目录不存在或读取失败时忽略
  }
}

/** 把图片绝对路径读成 dataURL 预览；非图片、超限或读取失败返回可读错误。 */
function readImageAsDataUrl(filePath: string): AttachmentPreviewResult {
  try {
    // 读取真实路径，避免符号链接指向意料之外的位置
    const real = realpathSync(filePath)
    // 必须是普通文件
    const info = lstatSync(real)
    // 非文件拒绝
    if (!info.isFile()) return { ok: false, message: '不是可预览的图片文件' }
    // 按扩展名取 MIME
    const mime = IMAGE_MIME_BY_EXT[extname(real).toLowerCase()]
    // 不支持的图片格式拒绝
    if (!mime) return { ok: false, message: '该图片格式暂不支持预览' }
    // 超过大小上限拒绝
    if (info.size > MAX_PREVIEW_BYTES) return { ok: false, message: '图片超过 8 MB，暂不支持预览' }
    // 读取文件字节并转 base64 dataURL
    const base64 = readFileSync(real).toString('base64')
    // 返回可直接给 img src 使用的地址
    return { ok: true, dataUrl: `data:${mime};base64,${base64}` }
  } catch (error) {
    // 读取失败返回可读原因
    return { ok: false, message: error instanceof Error ? error.message : '读取图片失败' }
  }
}

/** 判断文件名是否图片。 */
function isImageName(fileName: string): boolean {
  // 扩展名转小写后查表
  return IMAGE_EXTENSIONS.has(extname(fileName).toLowerCase())
}

/** 注册附件选择相关 IPC。 */
export function registerAttachmentsIpc(): void {
  // 多选文件/图片
  ipcMain.handle('attachments:pickFiles', async (): Promise<AttachmentPickResult> => {
    // 入口登录校验
    const session = readSession()
    // 未登录拒绝
    if (!session) return { ok: false, message: '请先登录后再上传文件' }
    try {
      // 打开系统文件选择框，允许多选
      const result = await dialog.showOpenDialog({
        // 对话框标题
        title: '上传文件或图片',
        // 打开按钮文案
        buttonLabel: '添加',
        // 允许选择文件且多选
        properties: ['openFile', 'multiSelections'],
        // 不限制扩展名，所有文件均可选（图片也会在列表里正常显示）
        filters: [{ name: '所有文件', extensions: ['*'] }]
      })
      // 用户取消返回取消标记
      if (result.canceled || result.filePaths.length === 0) return { ok: true, cancelled: true, files: [] }
      // 逐个读取文件信息
      const files: ChatAttachmentInput[] = []
      for (const filePath of result.filePaths) {
        try {
          // 读取文件 stat，确保是普通文件
          const stat = statSync(filePath)
          // 目录或特殊文件跳过
          if (!stat.isFile()) continue
          // 文件名
          const name = basename(filePath)
          // 组装附件输入
          files.push({
            name,
            path: filePath,
            kind: isImageName(name) ? 'image' : 'file',
            size: stat.size
          })
        } catch {
          // 单个文件读取失败不影响其他文件选择
        }
      }
      // 没有任何可用文件时给出提示
      if (files.length === 0) return { ok: false, message: '没有可用的文件' }
      // 返回选择结果
      return { ok: true, files }
    } catch (error) {
      // 系统对话框异常转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '选择文件失败' }
    }
  })

  // 选择单个文件夹
  ipcMain.handle('attachments:pickFolder', async (): Promise<AttachmentPickResult> => {
    // 入口登录校验
    const session = readSession()
    // 未登录拒绝
    if (!session) return { ok: false, message: '请先登录后再添加文件夹' }
    try {
      // 打开系统目录选择框
      const result = await dialog.showOpenDialog({
        // 对话框标题
        title: '添加文件夹',
        // 打开按钮文案
        buttonLabel: '添加',
        // 只允许选择单个目录
        properties: ['openDirectory']
      })
      // 用户取消返回取消标记
      if (result.canceled || result.filePaths.length === 0) return { ok: true, cancelled: true, files: [] }
      // 取第一个目录路径
      const folderPath = result.filePaths[0]
      // 取文件夹名
      const name = basename(folderPath)
      // 返回单个文件夹附件
      return {
        ok: true,
        files: [
          {
            name,
            path: folderPath,
            kind: 'folder'
          }
        ]
      }
    } catch (error) {
      // 系统对话框异常转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '选择文件夹失败' }
    }
  })

  // 拖拽/粘贴得到的本地绝对路径识别为附件（主进程 stat 判断图片/文件/文件夹）
  ipcMain.handle(
    'attachments:describePaths',
    (_event, payload?: { paths?: unknown }): AttachmentDescribeResult => {
      // 入口登录校验
      const session = readSession()
      // 未登录拒绝
      if (!session) return { ok: false, message: '请先登录后再上传文件' }
      // 入参路径列表
      const paths = Array.isArray(payload?.paths)
        ? payload!.paths.filter((item): item is string => typeof item === 'string')
        : []
      // 空列表返回空结果
      if (paths.length === 0) return { ok: true, files: [] }
      // 识别结果
      const files: ChatAttachmentInput[] = []
      // 逐条校验并识别
      for (const rawPath of paths.slice(0, 50)) {
        try {
          // 去空白
          const filePath = rawPath.trim()
          // 必须是非空绝对路径
          if (!filePath || !isAbsolute(filePath)) continue
          // 解析规范绝对路径
          const resolved = resolve(filePath)
          // 不存在直接跳过
          if (!existsSync(resolved)) continue
          // 不跟随符号链接读取信息
          const stat = lstatSync(resolved)
          // 文件名
          const name = basename(resolved)
          // 目录按文件夹处理
          if (stat.isDirectory()) {
            files.push({ name, path: resolved, kind: 'folder', size: 0 })
            continue
          }
          // 普通文件按扩展名区分图片与普通文件
          if (stat.isFile()) {
            files.push({
              name,
              path: resolved,
              kind: isImageName(name) ? 'image' : 'file',
              size: stat.size
            })
          }
        } catch {
          // 单个路径异常不影响其他文件
        }
      }
      // 一个有效文件都没有时给出提示
      if (files.length === 0) return { ok: false, message: '没有可上传的文件', files: [] }
      // 返回识别结果
      return { ok: true, files }
    }
  )

  // 读取待发送的本地图片预览（仅图片、限制大小，登录后可用）
  ipcMain.handle(
    'attachments:previewLocal',
    (_event, payload?: { path?: string }): AttachmentPreviewResult => {
      // 入口登录校验
      const session = readSession()
      // 未登录拒绝
      if (!session) return { ok: false, message: '请先登录后再预览图片' }
      // 取路径
      const filePath = typeof payload?.path === 'string' ? payload.path.trim() : ''
      // 必须为绝对路径
      if (!filePath || !isAbsolute(filePath)) return { ok: false, message: '图片路径无效' }
      // 读取并返回 dataURL
      return readImageAsDataUrl(resolve(filePath))
    }
  )

  // 把系统剪贴板里的图片（如截图/复制的图片）保存为临时 PNG，返回可发送的图片附件
  ipcMain.handle('attachments:pasteClipboardImage', (): AttachmentPickResult => {
    // 入口登录校验，未登录不允许读取剪贴板或写临时文件
    const session = readSession()
    // 未登录拒绝
    if (!session) return { ok: false, message: '请先登录后再粘贴图片' }
    try {
      // 读取剪贴板中的位图内容（纯文本粘贴时为空图）
      const image = clipboard.readImage()
      // 剪贴板没有图片时返回取消标记，由渲染层继续走普通文本粘贴
      if (image.isEmpty()) return { ok: true, cancelled: true, files: [] }
      // 统一转成 PNG 字节，确保格式与预览/模型视觉输入兼容
      const png = image.toPNG()
      // 空数据按无图片处理
      if (png.length === 0) return { ok: true, cancelled: true, files: [] }
      // 超大图片拒绝，避免写盘和后续预览失败
      if (png.length > MAX_CLIPBOARD_IMAGE_BYTES) return { ok: false, message: '粘贴的图片超过 20 MB，请压缩后再粘贴' }
      // 剪贴板临时目录：仅存放待发送图片，正式发送时再复制进会话工作区 uploads
      const directory = join(app.getPath('temp'), 'yunqi-clipboard-images')
      // 目录不存在时自动创建
      mkdirSync(directory, { recursive: true })
      // 顺带清理过期的临时图片
      cleanupOldClipboardImages(directory)
      // 生成不重名的中文文件名
      const name = buildClipboardImageName(directory)
      // 临时文件绝对路径
      const filePath = join(directory, name)
      // 写入 PNG 字节
      writeFileSync(filePath, png)
      // 返回与文件选择框一致的附件入参，渲染层无需区分来源
      return {
        ok: true,
        files: [{ name, path: filePath, kind: 'image', size: png.length }]
      }
    } catch (error) {
      // 异常转可读失败提示
      return { ok: false, message: error instanceof Error ? error.message : '粘贴图片失败' }
    }
  })

  // 读取会话工作区内已落库图片的预览（按当前账号校验会话归属与工作区边界）
  ipcMain.handle(
    'attachments:previewMessage',
    (
      _event,
      payload?: { conversationId?: string; relativePath?: string }
    ): AttachmentPreviewResult => {
      // 入口登录校验
      const session = readSession()
      // 未登录拒绝
      if (!session) return { ok: false, message: '请先登录后再查看图片' }
      // 取会话 ID 与相对路径
      const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId : ''
      const relativePath = typeof payload?.relativePath === 'string' ? payload.relativePath : ''
      // 参数校验
      if (!conversationId || !relativePath) return { ok: false, message: '缺少图片信息' }
      // 相对路径不允许绝对路径或盘符
      if (isAbsolute(relativePath) || /^[A-Za-z]:/.test(relativePath)) {
        return { ok: false, message: '图片路径无效' }
      }
      try {
        // 打开当前租户库
        const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
        // 当前账号作用域
        const scope = { tenantId: session.tenantId, userId: session.userId, conversationId }
        // 确保工作区存在（同时校验会话归属当前账号）
        const root = ensureConversationWorkspace(db, app.getPath('userData'), scope)
        // 真实工作区根目录
        const rootReal = realpathSync(resolve(root))
        // 目标绝对路径
        const target = resolve(rootReal, relativePath)
        // 字面路径必须留在工作区内
        if (!isPathWithin(rootReal, target)) return { ok: false, message: '图片路径超出工作区范围' }
        // 真实文件路径也必须留在工作区内，防止符号链接逃逸
        const realTarget = realpathSync(target)
        // 二次边界校验
        if (!isPathWithin(rootReal, realTarget)) return { ok: false, message: '图片路径超出工作区范围' }
        // 读取并返回 dataURL
        return readImageAsDataUrl(realTarget)
      } catch (error) {
        // 异常统一转可读提示
        return { ok: false, message: error instanceof Error ? error.message : '读取图片失败' }
      }
    }
  )
}