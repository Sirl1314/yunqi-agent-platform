/**
 * 会话附件落盘（阶段 5F 修订）：
 * - 发送消息时把用户通过系统文件框选中的文件/文件夹复制到当前会话工作区的 uploads 目录；
 * - 项目会话的工作区是项目目录，普通会话是会话自己的目录/默认目录（由调用方保证）；
 * - 限制附件数量、单文件大小、文件夹文件数与总字节数，避免误选大目录拖垮主进程；
 * - 失败时回滚本次已复制的文件，返回可读错误提示。
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync
} from 'node:fs'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ChatAttachmentInput, ChatAttachmentKind, ChatAttachmentView } from '@shared/models'
import type { AgentImageInput } from './runtime'
// 判断图片落盘路径是否仍在工作区内，防止历史消息里的附件路径被篡改后读取外部文件
import { isPathWithin } from '../security/workspace-paths'
// 阶段 14A：主进程内置文档解析，上传 PDF/Office 时直接提取文本注入上下文
import { formatParsedDocumentContext, parseDocument } from '../documents/parse'

/** 单次消息最多携带的附件数量。 */
const MAX_ATTACHMENTS = 10
/** 单个文件最大字节数（50 MB）。 */
const MAX_FILE_BYTES = 50 * 1024 * 1024
/** 单个文件夹最多复制文件数。 */
const MAX_FOLDER_FILES = 100
/** 单次上传总字节上限（100 MB）。 */
const MAX_TOTAL_BYTES = 100 * 1024 * 1024
/** 单张图片作为视觉输入时的最大字节数（10 MB），超过则跳过视觉输入改由本地工具处理。 */
const MAX_VISION_IMAGE_BYTES = 10 * 1024 * 1024

/** 可作为视觉输入传给多模态模型的图片 MIME 白名单（SVG/ICO/TIFF 等厂商不接受的不在此列）。 */
const VISION_IMAGE_MIME: Record<string, string> = {
  // PNG 图片
  '.png': 'image/png',
  // JPEG 图片
  '.jpg': 'image/jpeg',
  // 另一种 JPEG 扩展名
  '.jpeg': 'image/jpeg',
  // WebP 图片
  '.webp': 'image/webp',
  // GIF 图片
  '.gif': 'image/gif',
  // BMP 图片
  '.bmp': 'image/bmp'
}

/** 常见图片扩展名（用于标记附件类型）。 */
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

/** 落盘结果：成功返回附件视图列表，失败返回可读原因。 */
export type MaterializeAttachmentsResult =
  | { ok: true; attachments: ChatAttachmentView[] }
  | { ok: false; message: string }

/** 把 Windows 反斜杠统一成正斜杠，方便写入消息与模型上下文。 */
function toPosixPath(value: string): string {
  // 统一分隔符
  return value.split(sep).join('/')
}

/** 判断扩展名是否图片。 */
function isImageFile(fileName: string): boolean {
  // 扩展名转小写后查表
  return IMAGE_EXTENSIONS.has(extname(fileName).toLowerCase())
}

/** 清洗文件名，去掉 Windows 非法字符与首尾空白/点，避免路径穿越。 */
function sanitizeBaseName(rawName: string): string {
  // 先只取 basename 去掉任何目录部分
  const base = basename(rawName || '').trim()
  // 替换非法字符与控制字符
  const cleaned = base.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^\.+|\.+$/g, '').trim()
  // 空名兜底
  return cleaned || 'attachment'
}

/** 在目标目录里为新建文件/文件夹生成不重名的路径。 */
function uniqueDestination(directory: string, name: string): string {
  // 首个候选直接用原名
  let candidate = join(directory, name)
  // 不存在直接返回
  if (!existsSync(candidate)) return candidate
  // 拆出文件名与扩展名
  const ext = extname(name)
  const stem = basename(name, ext)
  // 依次追加序号，直到找到不冲突的名字
  for (let index = 2; index < 1000; index += 1) {
    candidate = join(directory, `${stem} (${index})${ext}`)
    // 找到空位即返回
    if (!existsSync(candidate)) return candidate
  }
  // 极端情况用时间戳兜底
  return join(directory, `${stem}-${Date.now()}${ext}`)
}

/** 计算目录下的总文件数与总字节数，超过限制时抛错。 */
function measureFolder(folderPath: string): { files: number; bytes: number } {
  // 统计计数
  let files = 0
  let bytes = 0
  // 递归遍历
  const walk = (current: string): void => {
    // 读取目录项
    const entries = readdirSync(current, { withFileTypes: true })
    // 逐项统计
    for (const entry of entries) {
      // 拼接完整路径
      const fullPath = join(current, entry.name)
      // 符号链接不跟随，避免绕过或循环
      if (entry.isSymbolicLink()) continue
      // 子目录递归
      if (entry.isDirectory()) {
        walk(fullPath)
        continue
      }
      // 普通文件累计
      if (entry.isFile()) {
        files += 1
        // 文件过大或数量超限立即报错
        if (files > MAX_FOLDER_FILES) throw new Error(`文件夹「${basename(folderPath)}」文件数超过 ${MAX_FOLDER_FILES} 个限制`)
        bytes += lstatSync(fullPath).size
        // 总字节超限立即报错
        if (bytes > MAX_TOTAL_BYTES) throw new Error(`文件夹「${basename(folderPath)}」总大小超过 100 MB 限制`)
      }
    }
  }
  // 开始遍历
  walk(folderPath)
  // 返回统计结果
  return { files, bytes }
}

/** 递归复制文件夹（跳过符号链接），保持目录结构。 */
function copyFolderRecursive(source: string, destination: string): void {
  // 创建目标目录
  mkdirSync(destination, { recursive: true })
  // 遍历源目录
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    // 跳过符号链接
    if (entry.isSymbolicLink()) continue
    // 源与目标路径
    const sourcePath = join(source, entry.name)
    const destPath = join(destination, entry.name)
    // 子目录递归复制
    if (entry.isDirectory()) {
      copyFolderRecursive(sourcePath, destPath)
    } else if (entry.isFile()) {
      // 普通文件直接复制
      copyFileSync(sourcePath, destPath)
    }
  }
}

/**
 * 把用户选择的附件复制到当前会话工作区 uploads 目录。
 * @param workspaceRoot 当前会话工作区根目录绝对路径
 * @param inputs 渲染层传入的附件输入列表
 */
export function materializeAttachments(
  workspaceRoot: string,
  inputs: ChatAttachmentInput[] | undefined
): MaterializeAttachmentsResult {
  // 没有附件直接成功
  if (!inputs || inputs.length === 0) return { ok: true, attachments: [] }
  // 数量上限校验
  if (inputs.length > MAX_ATTACHMENTS) {
    return { ok: false, message: `一次最多上传 ${MAX_ATTACHMENTS} 个附件` }
  }
  // 解析工作区真实路径，防止软链接绕过
  const rootAbs = resolve(workspaceRoot)
  let rootReal = rootAbs
  try {
    // 工作区应已存在（调用方 ensureConversationWorkspace 已创建）
    rootReal = realpathSync(rootAbs)
  } catch {
    // 记录目标不存在时退回字面路径
    return { ok: false, message: '当前会话工作区不存在，无法保存附件' }
  }
  // 附件统一放到 uploads 子目录
  const uploadsDir = join(rootReal, 'uploads')
  // 本次新建的路径，失败时用于回滚
  const createdPaths: string[] = []
  // 成功落盘的附件信息
  const attachments: ChatAttachmentView[] = []
  // 累计总字节
  let totalBytes = 0
  try {
    // 创建 uploads 目录
    mkdirSync(uploadsDir, { recursive: true })
    // 逐个处理附件
    for (const raw of inputs) {
      // 入参基本校验
      if (!raw || typeof raw.path !== 'string' || !raw.path.trim()) {
        throw new Error('附件路径无效')
      }
      // 必须是绝对路径（系统文件框返回的路径）
      if (!isAbsolute(raw.path)) throw new Error('附件路径必须是绝对路径')
      // 解析绝对路径并检查存在
      const sourceAbs = resolve(raw.path)
      if (!existsSync(sourceAbs)) throw new Error(`附件不存在：${raw.name || sourceAbs}`)
      // 不跟随符号链接的 stat 信息
      const stat = lstatSync(sourceAbs)
      // 只接受普通文件与目录
      if (!stat.isFile() && !stat.isDirectory()) throw new Error(`不支持的附件类型：${raw.name || sourceAbs}`)
      // 真实路径用于防止复制目录链接到工作区外（这里源在外部，仅保证可读）
      const sourceReal = realpathSync(sourceAbs)
      // 去掉危险字符后的落盘名
      const safeName = sanitizeBaseName(raw.name || basename(sourceReal))
      // 目录按文件夹处理
      if (stat.isDirectory()) {
        // 先统计并校验文件夹限制
        const measured = measureFolder(sourceReal)
        // 累计总大小不能超限
        totalBytes += measured.bytes
        if (totalBytes > MAX_TOTAL_BYTES) throw new Error('本轮上传附件总大小超过 100 MB 限制')
        // 生成不重名目标目录
        const destDir = uniqueDestination(uploadsDir, safeName)
        // 复制目录
        copyFolderRecursive(sourceReal, destDir)
        // 记录新建路径用于失败回滚
        createdPaths.push(destDir)
        // 计算相对工作区的路径
        const relativePath = toPosixPath(relative(rootReal, destDir))
        // 记录已落盘附件
        attachments.push({
          name: safeName,
          relativePath,
          kind: 'folder',
          size: measured.bytes
        })
        continue
      }
      // 普通文件大小校验
      if (stat.size > MAX_FILE_BYTES) {
        throw new Error(`文件「${safeName}」超过 50 MB 限制`)
      }
      // 累计总大小校验
      totalBytes += stat.size
      if (totalBytes > MAX_TOTAL_BYTES) throw new Error('本轮上传附件总大小超过 100 MB 限制')
      // 生成不重名目标文件
      const destFile = uniqueDestination(uploadsDir, safeName)
      // 复制文件
      copyFileSync(sourceReal, destFile)
      // 记录新建路径用于失败回滚
      createdPaths.push(destFile)
      // 根据扩展名判定附件类型
      const kind: ChatAttachmentKind = isImageFile(safeName) ? 'image' : 'file'
      // 计算相对工作区的路径
      const relativePath = toPosixPath(relative(rootReal, destFile))
      // 记录已落盘附件
      attachments.push({
        name: safeName,
        relativePath,
        kind,
        size: stat.size
      })
    }
    // 全部处理成功
    return { ok: true, attachments }
  } catch (error) {
    // 任一附件失败就回滚本次已复制的文件/文件夹，避免留下半截附件
    for (const created of createdPaths) {
      try {
        rmSync(created, { recursive: true, force: true })
      } catch {
        // 回滚单个路径失败不覆盖原始错误
      }
    }
    // 返回可读失败提示
    return {
      ok: false,
      message: error instanceof Error ? error.message : '保存附件失败'
    }
  }
}

/** 把字节数格式化成易读文本（B/KB/MB），用于模型上下文说明。 */
function formatAttachmentSize(bytes: number | undefined): string {
  // 缺失或非法值返回空串
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return ''
  // 小于 1KB 显示字节
  if (bytes < 1024) return `${bytes} B`
  // 小于 1MB 显示 KB
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  // 其余显示 MB
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * 读取消息里的图片附件，转成多模态模型可用的视觉输入。
 * 路径必须位于当前会话工作区内且指向真实文件；格式不支持、文件过大或读取失败时跳过该图，
 * 不阻断对话（文本文件与跳过图片仍可通过附件说明与本地工具处理）。
 */
export function loadImageAttachments(
  workspaceRoot: string,
  attachments: ChatAttachmentView[] | undefined
): AgentImageInput[] {
  // 没有附件直接返回空数组
  if (!attachments || attachments.length === 0) return []
  // 解析工作区真实根目录，作为路径边界基准
  let rootReal = resolve(workspaceRoot)
  try {
    // 取真实路径防止工作区本身是符号链接时校验失真
    rootReal = realpathSync(rootReal)
  } catch {
    // 工作区不存在时不读取任何图片
    return []
  }
  // 视觉输入结果列表
  const images: AgentImageInput[] = []
  // 逐项检查附件
  for (const item of attachments) {
    // 只处理图片类型且有相对路径的附件
    if (!item || item.kind !== 'image' || !item.relativePath) continue
    // 按扩展名取 MIME 类型，不支持的格式跳过
    const mediaType = VISION_IMAGE_MIME[extname(item.name || item.relativePath).toLowerCase()]
    // 不支持的图片格式不传给模型
    if (!mediaType) continue
    // 拼接候选绝对路径
    const candidate = resolve(rootReal, item.relativePath)
    // 字面路径必须仍在工作区内（防止 ../ 穿越）
    if (!isPathWithin(rootReal, candidate)) continue
    try {
      // 取真实路径防止符号链接逃逸到工作区外
      const realFile = realpathSync(candidate)
      // 真实路径必须仍在工作区内
      if (!isPathWithin(rootReal, realFile)) continue
      // 读取文件信息并校验是普通文件
      const stat = lstatSync(realFile)
      // 非普通文件跳过
      if (!stat.isFile()) continue
      // 超过单张视觉输入大小上限跳过（避免 base64 撑爆请求）
      if (stat.size > MAX_VISION_IMAGE_BYTES) continue
      // 读取图片字节作为视觉输入
      images.push({ name: item.name, mediaType, data: readFileSync(realFile) })
    } catch {
      // 文件不存在或读取失败时跳过该图，不影响其它附件
      continue
    }
  }
  // 返回可传给模型的视觉图片列表
  return images
}

/** 单次消息最多预解析的文档数量，避免一次上传过多文件导致首轮等待过久。 */
const MAX_PARSED_DOCUMENTS_PER_MESSAGE = 5
/** 单次消息预解析文档注入的总字符上限，避免挤爆模型上下文。 */
const MAX_TOTAL_DOCUMENT_CONTEXT_CHARS = 120_000

/** 附件预解析结果。 */
export interface AttachmentDocumentContext {
  // 可直接拼接到用户消息末尾的文档上下文块
  context: string
  // 成功解析的文档数量
  parsedCount: number
  // 每个文件的简要解析状态（供日志/调试）
  results: Array<{ name: string; ok: boolean; kind?: string; chars?: number; warnings?: string[] }>
}

/** 把一个附件的安全绝对路径解析出来；越界、符号链接逃逸或不存在返回 null。 */
function resolveAttachmentFile(workspaceRoot: string, relativePath: string): string | null {
  // 解析工作区真实根目录，作为路径边界基准
  let rootReal = resolve(workspaceRoot)
  try {
    // 取真实路径防止工作区本身是符号链接时校验失真
    rootReal = realpathSync(rootReal)
  } catch {
    // 工作区不存在时不读取任何附件
    return null
  }
  // 拼接候选绝对路径
  const candidate = resolve(rootReal, relativePath)
  // 字面路径必须仍在工作区内
  if (!isPathWithin(rootReal, candidate)) return null
  try {
    // 取真实路径防止符号链接逃逸
    const realFile = realpathSync(candidate)
    // 真实路径也必须在工作区内
    if (!isPathWithin(rootReal, realFile)) return null
    // 必须是普通文件
    if (!lstatSync(realFile).isFile()) return null
    // 返回安全路径
    return realFile
  } catch {
    // 文件不存在或读取失败
    return null
  }
}

/**
 * 阶段 14A：预解析本轮上传的非图片文档并生成可直接注入模型的上下文。
 * 图片继续走视觉输入；PDF/Word/Excel/PPT/纯文本在这里直接提取文本，避免模型临时写脚本解析。
 */
export async function extractAttachmentDocuments(
  workspaceRoot: string,
  attachments: ChatAttachmentView[] | undefined
): Promise<AttachmentDocumentContext> {
  // 空附件直接返回空上下文
  if (!attachments || attachments.length === 0) return { context: '', parsedCount: 0, results: [] }
  // 只处理普通文件，跳过图片（视觉输入）、文件夹
  const candidates = attachments
    .filter((item) => item && item.kind === 'file' && item.relativePath && !isImageFile(item.name || item.relativePath))
    .slice(0, MAX_PARSED_DOCUMENTS_PER_MESSAGE)
  // 没有可解析文档返回空
  if (candidates.length === 0) return { context: '', parsedCount: 0, results: [] }
  // 文档块列表
  const blocks: string[] = []
  // 每个文件解析状态
  const results: AttachmentDocumentContext['results'] = []
  // 累计注入字符数
  let totalChars = 0
  // 逐份解析，任何一份失败都不影响其他文件
  for (const item of candidates) {
    // 取安全路径
    const filePath = resolveAttachmentFile(workspaceRoot, item.relativePath || '')
    // 路径不安全或文件缺失时记录失败
    if (!filePath) {
      results.push({ name: item.name, ok: false, warnings: ['附件路径无效或文件不存在'] })
      continue
    }
    try {
      // 调用统一文档解析器
      const doc = await parseDocument(filePath)
      // 剩余可注入字符数
      const remaining = MAX_TOTAL_DOCUMENT_CONTEXT_CHARS - totalChars
      // 没有剩余预算时停止注入，但记录状态
      if (remaining <= 0) {
        results.push({ name: item.name, ok: false, kind: doc.kind, warnings: ['本轮文档文本总量已达上限，未注入'] })
        continue
      }
      // 生成文档上下文块
      let block = formatParsedDocumentContext(doc, item.relativePath || '')
      // 超预算时截断本块
      if (block.length > remaining) block = `${block.slice(0, remaining)}\n[本轮附件文本已达总上限，内容截断]`
      // 追加文档块
      blocks.push(block)
      // 累计字符数
      totalChars += block.length
      // 记录成功状态
      results.push({ name: item.name, ok: doc.text.trim().length > 0, kind: doc.kind, chars: doc.text.length, warnings: doc.warnings })
    } catch (error) {
      // 解析异常记录失败状态
      results.push({ name: item.name, ok: false, warnings: [error instanceof Error ? error.message : '文档解析失败'] })
    }
  }
  // 没有可用文档块返回空上下文
  if (blocks.length === 0) return { context: '', parsedCount: 0, results }
  // 包装成模型可识别的附件文档上下文
  const context = `\n\n[已预解析的上传文档]\n以下文档内容已由桌面端主进程直接提取，请直接基于正文回答，不要为了“读取文件”重复写脚本或调用命令；仅当提示内容被截断或缺少关键页时再用 document_parse 工具补读。\n${blocks.join('\n\n')}\n[上传文档内容结束]`
  // 返回上下文与统计
  return { context, parsedCount: results.filter((item) => item.ok).length, results }
}

/** 为模型构造附件上下文说明，列出已保存到工作区的相对路径，并附带已解析文档正文。 */
export function buildAttachmentContext(
  attachments: ChatAttachmentView[],
  visualImageNames?: Set<string>,
  documentContext?: string
): string {
  // 没有附件返回空串
  if (attachments.length === 0) return ''
  // 逐项描述类型、原名、相对路径与大小
  const lines = attachments.map((item) => {
    // 类型中文标签
    const label = item.kind === 'image' ? '图片' : item.kind === 'folder' ? '文件夹' : '文件'
    // 大小后缀
    const size = formatAttachmentSize(item.size)
    // 图片已作为视觉输入传给模型时明确说明，避免模型仍去读文件或声称看不到图片
    if (item.kind === 'image' && visualImageNames?.has(item.name)) {
      // 返回视觉图片说明
      return `- 图片「${item.name}」已作为图片视觉输入随本消息提供，可直接查看图片内容回答；同时已保存到当前会话工作区：${item.relativePath}${size ? `（${size}）` : ''}`
    }
    // 其他附件或未能作为视觉输入的图片走工作区相对路径说明
    return `- ${label}「${item.name}」已保存到当前会话工作区：${item.relativePath}${size ? `（${size}）` : ''}`
  })
  // 返回完整说明块；若已有预解析文档正文，则明确告诉模型无需重复用工具读取
  const body = `\n\n[用户上传的附件]\n${lines.join('\n')}\n请优先结合已随消息提供的图片内容与已预解析文档正文回答；对于未预解析的附件，可使用 local 工具按相对路径读取或处理；如果无法直接读取，请如实告知用户。`
  // 拼接文档上下文
  return documentContext ? `${body}${documentContext}` : body
}