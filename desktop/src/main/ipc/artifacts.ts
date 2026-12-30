/**
 * 任务产物工作台 IPC（阶段 14D）：
 * - 列出当前会话工作区内生成的任务产物与上传文件；
 * - 安全读取单个文件用于应用内预览（文本/图片），所有路径必须位于会话工作区内；
 * - 支持在系统文件管理器中定位、另存导出到用户选择位置；
 * - 所有入口都校验登录态与会话归属，禁止跨账号访问。
 */
import { app, dialog, ipcMain, shell } from 'electron'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { resolveConversationWorkspace } from './conversation-workspace'
import { isInsideWorkspaceRoot } from '../agent/workspace/sandbox'
import { parseDocument } from '../documents/parse'
import { FileHistoryStore, buildSimpleLineDiff } from '../agent/file-history'
// 产物存在性修复：消息产物卡片按工作区真实文件存在性过滤，批量校验相对路径
import { collectExistingArtifactPaths } from '../artifact-files'
// 阶段 23：产物预览共享路径判定与自定义协议地址构造
import { buildArtifactPreviewUrl, isHtmlArtifactPath, isMarkdownArtifactPath } from '@shared/artifact-preview'
// 编码质检：源码/文本预览统一做编码识别与双重编码乱码自动修复
import { decodeTextBuffer } from '@shared/text-encoding'
import type {
  ArtifactBatchExportResult,
  ArtifactCompareResult,
  ArtifactItemView,
  ArtifactReadResult,
  ArtifactVersionView,
  ArtifactVersionsResult
} from '@shared/models'

/** 单次列表最多返回的产物数量，避免超大工作区拖慢界面。 */
const MAX_ARTIFACT_FILES = 500
/** 递归扫描最大深度。 */
const MAX_SCAN_DEPTH = 6
/** 文本预览最大读取字节数（超出截断提示）。 */
const MAX_TEXT_PREVIEW_BYTES = 512 * 1024
/** 图片预览最大文件字节数，避免把超大图片读进内存。 */
const MAX_IMAGE_PREVIEW_BYTES = 12 * 1024 * 1024
/** 阶段 17E：PDF 应用内预览最大字节数。 */
const MAX_PDF_PREVIEW_BYTES = 20 * 1024 * 1024
/** 阶段 23：HTML 渲染预览最大文件字节数（小于协议处理器 16MB 上限，留出余量）。 */
const MAX_HTML_PREVIEW_BYTES = 14 * 1024 * 1024
/** 阶段 17E：支持在线提取文本预览的现代 Office 扩展名。 */
const OFFICE_PREVIEW_EXTS = new Set(['.docx', '.xlsx', '.pptx'])
/** 扫描时跳过的目录名。 */
const SKIPPED_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', '.idea', '.vscode', '.next', 'dist', 'build'])
/** 图片扩展名。 */
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg'])
/** 纯文本扩展名。 */
const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.log', '.xml', '.yaml', '.yml', '.toml', '.ini',
  '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.vue', '.py', '.sh', '.ps1', '.bat', '.sql'
])
/** 文档扩展名。 */
const DOCUMENT_EXTS = new Set(['.pdf', '.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt'])
/** 压缩包扩展名。 */
const ARCHIVE_EXTS = new Set(['.zip', '.rar', '.7z', '.tar', '.gz'])

/** 推断产物分类。 */
function resolveArtifactKind(ext: string): ArtifactItemView['kind'] {
  // 图片
  if (IMAGE_EXTS.has(ext)) return 'image'
  // 常见文本与代码
  if (TEXT_EXTS.has(ext)) return 'text'
  // 办公文档
  if (DOCUMENT_EXTS.has(ext)) return 'document'
  // 压缩包
  if (ARCHIVE_EXTS.has(ext)) return 'archive'
  // 其他二进制
  return 'other'
}

/** 判断扩展名是否支持应用内预览。 */
function isPreviewableExt(ext: string): boolean {
  // 图片、文本、PDF 与现代 Office 文档可应用内预览
  return IMAGE_EXTS.has(ext) || TEXT_EXTS.has(ext) || ext === '.pdf' || OFFICE_PREVIEW_EXTS.has(ext)
}

/** 阶段 17E：解析当前会话的文件修改历史仓库（租户 + 用户 + 会话隔离）。 */
function resolveFileHistory(tenantId: string, userId: string, conversationId: string): FileHistoryStore {
  // 与文件编辑工具共用同一存储根目录，单一事实来源
  const baseDir = join(app.getPath('userData'), 'tenants', tenantId, 'users', userId, 'file-history')
  // 返回绑定当前会话的历史仓库
  return new FileHistoryStore(baseDir, conversationId)
}

/** 统一转换为 / 分隔的相对路径。 */
function toPosixPath(value: string): string {
  // 替换 Windows 反斜杠
  return value.split('\\').join('/')
}

/** 递归扫描工作区，返回产物列表（按修改时间倒序）。 */
async function scanArtifacts(root: string): Promise<ArtifactItemView[]> {
  // 结果数组
  const items: ArtifactItemView[] = []
  // 递归遍历目录
  const walk = async (dir: string, depth: number): Promise<void> => {
    // 超过最大深度或数量上限就停止继续深入
    if (depth > MAX_SCAN_DEPTH || items.length >= MAX_ARTIFACT_FILES) return
    // 读取目录项，失败按空目录处理
    let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }> = []
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    // 逐项处理
    for (const entry of entries) {
      // 达到上限提前结束
      if (items.length >= MAX_ARTIFACT_FILES) return
      // 跳过隐藏文件与常见依赖目录
      if (entry.name.startsWith('.')) continue
      // 目标绝对路径
      const fullPath = join(dir, entry.name)
      // 真实路径必须仍在工作区内，防止符号链接逃逸
      if (!isInsideWorkspaceRoot(root, fullPath)) continue
      // 目录递归
      if (entry.isDirectory()) {
        // 跳过依赖与构建目录
        if (SKIPPED_DIRS.has(entry.name)) continue
        // 继续深入
        await walk(fullPath, depth + 1)
        continue
      }
      // 只处理普通文件
      if (!entry.isFile()) continue
      // 读取文件元信息
      let info: { size: number; mtimeMs: number }
      try {
        const fileStat = await stat(fullPath)
        info = { size: fileStat.size, mtimeMs: fileStat.mtimeMs }
      } catch {
        continue
      }
      // 相对路径统一为 / 分隔
      const relativePath = toPosixPath(relative(root, fullPath))
      // 扩展名
      const extension = extname(entry.name).toLowerCase()
      // 推断分类与是否可预览
      const kind = resolveArtifactKind(extension)
      // 加入结果
      items.push({
        relativePath,
        name: entry.name,
        extension,
        size: info.size,
        modifiedAt: new Date(info.mtimeMs).toISOString(),
        kind,
        source: relativePath.startsWith('uploads/') ? 'upload' : 'output',
        previewable: isPreviewableExt(extension)
      })
    }
  }
  // 从根目录开始扫描
  await walk(root, 0)
  // 按修改时间倒序排列
  items.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt))
  // 返回结果
  return items
}

/** 把用户传入的相对路径解析为工作区内绝对路径。 */
function resolveArtifactPath(root: string, relativePath: string): { absPath?: string; error?: string } {
  // 相对路径去空白并拒绝绝对路径与空路径
  const input = (relativePath || '').trim()
  // 空路径拒绝
  if (!input) return { error: '缺少文件路径' }
  // 把 / 转为系统分隔符后解析
  const absPath = resolve(root, input)
  // 必须仍在工作区内
  if (!isInsideWorkspaceRoot(root, absPath)) return { error: '文件路径超出当前会话工作区' }
  // 文件必须存在
  if (!existsSync(absPath)) return { error: '文件不存在或已被移动' }
  // 返回绝对路径
  return { absPath }
}

/** 注册任务产物工作台 IPC。 */
export function registerArtifactIpc(): void {
  // 列出当前会话的产物文件
  ipcMain.handle('artifacts:list', async (_event, payload: { conversationId?: string }) => {
    // 校验权限并解析工作区
    const context = resolveConversationWorkspace(payload?.conversationId ?? '', '请先登录后再查看任务产物')
    // 失败返回原因
    if (context.error || !context.root) return { ok: false, message: context.error || '读取工作区失败', items: [] }
    try {
      // 扫描文件
      const items = await scanArtifacts(context.root)
      // 返回列表与工作区目录
      return { ok: true, items, workspaceRoot: context.root }
    } catch (error) {
      // 扫描失败返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '扫描工作区失败', items: [] }
    }
  })

  // 产物存在性修复：批量查询消息产物相对路径在当前会话工作区中是否仍然存在
  ipcMain.handle('artifacts:existing', (_event, payload: { conversationId?: string; relativePaths?: string[] }) => {
    // 校验登录态与会话归属并解析当前会话工作区根目录
    const context = resolveConversationWorkspace(payload?.conversationId ?? '', '请先登录后再查看任务产物')
    // 未登录、无权限或工作区解析失败时返回可读错误与空列表
    if (context.error || !context.root) return { ok: false, message: context.error || '读取工作区失败', paths: [] }
    // 只接受字符串数组，其他形态按空候选处理
    const candidates = Array.isArray(payload?.relativePaths) ? payload.relativePaths : []
    // 校验工作区边界与真实文件存在性，返回规范化后的相对路径
    const paths = collectExistingArtifactPaths(context.root, candidates)
    // 返回仍然存在的产物路径列表
    return { ok: true, paths }
  })

  // 读取单个产物用于预览（阶段 17E：支持 PDF 与 Office 文本预览）
  ipcMain.handle('artifacts:read', async (_event, payload: { conversationId?: string; relativePath?: string }): Promise<ArtifactReadResult> => {
    // 校验权限并解析工作区
    const context = resolveConversationWorkspace(payload?.conversationId ?? '', '请先登录后再查看任务产物')
    // 失败返回原因
    if (context.error || !context.root) return { ok: false, message: context.error || '读取工作区失败' }
    // 解析文件绝对路径并校验边界
    const resolved = resolveArtifactPath(context.root, payload?.relativePath ?? '')
    // 路径非法或文件不存在
    if (resolved.error || !resolved.absPath) return { ok: false, message: resolved.error || '文件不存在' }
    try {
      // 读取文件元信息
      const info = statSync(resolved.absPath)
      // 目录不支持预览
      if (!info.isFile()) return { ok: false, message: '该路径不是文件' }
      // 扩展名
      const ext = extname(resolved.absPath).toLowerCase()
      // 图片预览
      if (IMAGE_EXTS.has(ext)) {
        // 超大图片不读入内存
        if (info.size > MAX_IMAGE_PREVIEW_BYTES) return { ok: false, message: '图片过大，无法在应用内预览，请导出后查看' }
        // 读取二进制转 dataURL
        const buffer = readFileSync(resolved.absPath)
        // 简单映射常见 MIME
        const mime = ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : ext === '.svg' ? 'image/svg+xml' : 'image/bmp'
        // 返回图片 dataURL
        return { ok: true, previewKind: 'image', dataUrl: `data:${mime};base64,${buffer.toString('base64')}`, size: info.size }
      }
      // 阶段 23：HTML 产物返回可安全渲染的自定义协议地址 + 源码内容
      if (isHtmlArtifactPath(resolved.absPath)) {
        // 过大 HTML 不进入应用内渲染，避免占用过多内存
        if (info.size > MAX_HTML_PREVIEW_BYTES) return { ok: false, message: 'HTML 文件过大，无法在应用内预览，请导出后用系统浏览器打开', size: info.size }
        // 读取源码用于“源码”视图（超过预览上限时截断）
        const buffer = readFileSync(resolved.absPath)
        // 先按编码设置做识别与双重编码乱码修复，再判断是否截断
        const decoded = decodeTextBuffer(new Uint8Array(buffer))
        // 是否截断源码
        const truncated = decoded.text.length > MAX_TEXT_PREVIEW_BYTES
        // 取源码前段（使用修复后的正常文字）
        const content = decoded.text.slice(0, MAX_TEXT_PREVIEW_BYTES)
        // 构造带文件修改时间版本参数的渲染地址，文件变化后自动刷新
        const previewUrl = buildArtifactPreviewUrl(payload?.conversationId ?? '', payload?.relativePath ?? '', Math.round(info.mtimeMs), true)
        // 返回 HTML 预览结果（附带编码修复提示，便于界面如实告知用户）
        return { ok: true, previewKind: 'html', content, previewUrl, truncated, size: info.size, ...(decoded.notice ? { previewNotice: decoded.notice } : {}) }
      }
      // 阶段 23：Markdown 产物单独标记，渲染层用安全 Markdown 渲染器展示可读预览
      if (isMarkdownArtifactPath(resolved.absPath)) {
        // 读取源码（最多上限+1）
        const buffer = readFileSync(resolved.absPath)
        // 按编码设置识别并修复双重编码乱码
        const decoded = decodeTextBuffer(new Uint8Array(buffer))
        // 是否截断
        const truncated = decoded.text.length > MAX_TEXT_PREVIEW_BYTES
        // 截取前 N 字符
        const content = decoded.text.slice(0, MAX_TEXT_PREVIEW_BYTES)
        // 返回 Markdown 预览（附带编码提示）
        return { ok: true, previewKind: 'markdown', content, truncated, size: info.size, ...(decoded.notice ? { previewNotice: decoded.notice } : {}) }
      }
      // 文本预览
      if (TEXT_EXTS.has(ext)) {
        // 读取字节（最多上限+1，判断是否截断）
        const buffer = readFileSync(resolved.absPath)
        // 按编码设置识别并修复双重编码乱码
        const decoded = decodeTextBuffer(new Uint8Array(buffer))
        // 是否截断
        const truncated = decoded.text.length > MAX_TEXT_PREVIEW_BYTES
        // 截取前 N 字符
        const content = decoded.text.slice(0, MAX_TEXT_PREVIEW_BYTES)
        // 返回文本（附带编码提示）
        return { ok: true, previewKind: 'text', content, truncated, size: info.size, ...(decoded.notice ? { previewNotice: decoded.notice } : {}) }
      }
      // 阶段 17E：PDF 在线预览（dataURL 交给内置 PDF 查看器）
      if (ext === '.pdf') {
        // 超过预览上限不读入内存
        if (info.size > MAX_PDF_PREVIEW_BYTES) return { ok: false, message: 'PDF 过大（超过 20MB），请导出后用系统应用打开', size: info.size }
        // 读取二进制并转 dataURL
        const buffer = readFileSync(resolved.absPath)
        // 返回 PDF 预览
        return { ok: true, previewKind: 'pdf', dataUrl: `data:application/pdf;base64,${buffer.toString('base64')}`, size: info.size }
      }
      // 阶段 17E：现代 Office 文档转为纯文本在线预览（不执行宏与外部链接）
      if (OFFICE_PREVIEW_EXTS.has(ext)) {
        // 复用统一文档解析管线提取文本
        const parsed = await parseDocument(resolved.absPath)
        // 解析警告列表（可能为空）
        const warnings = parsed.warnings ?? []
        // 提取不到正文时返回可读提示
        if (!parsed.text.trim()) return { ok: false, message: warnings.join('；') || '该文档未提取到可预览文本', size: info.size }
        // 拼接解析警告作为底部提示
        const warningText = warnings.length > 0 ? `\n\n提示：${warnings.join('；')}` : ''
        // 返回 Office 文本预览
        return { ok: true, previewKind: 'office', content: `${parsed.text}${warningText}`, truncated: parsed.truncated === true, size: info.size }
      }
      // 其他格式不内嵌预览（旧版 .doc/.xls/.ppt 等）
      return { ok: false, message: '该格式暂不支持应用内预览，可导出后用系统应用打开', size: info.size }
    } catch (error) {
      // 读取失败返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '读取文件失败' }
    }
  })

  // 在系统文件管理器中显示文件或打开工作区目录
  ipcMain.handle('artifacts:reveal', (_event, payload: { conversationId?: string; relativePath?: string }) => {
    // 校验权限并解析工作区
    const context = resolveConversationWorkspace(payload?.conversationId ?? '', '请先登录后再查看任务产物')
    // 失败返回原因
    if (context.error || !context.root) return { ok: false, message: context.error || '读取工作区失败' }
    // 未指定文件时直接打开工作区根目录
    if (!payload?.relativePath) {
      // 打开目录
      void shell.openPath(context.root)
      // 返回成功
      return { ok: true }
    }
    // 解析文件路径
    const resolved = resolveArtifactPath(context.root, payload.relativePath)
    // 路径非法
    if (resolved.error || !resolved.absPath) return { ok: false, message: resolved.error || '文件不存在' }
    // 在系统文件管理器中定位该文件
    shell.showItemInFolder(resolved.absPath)
    // 返回成功
    return { ok: true }
  })

  // 另存导出产物到用户选择的位置
  ipcMain.handle('artifacts:export', async (_event, payload: { conversationId?: string; relativePath?: string }) => {
    // 校验权限并解析工作区
    const context = resolveConversationWorkspace(payload?.conversationId ?? '', '请先登录后再查看任务产物')
    // 失败返回原因
    if (context.error || !context.root) return { ok: false, message: context.error || '读取工作区失败' }
    // 解析源文件路径
    const resolved = resolveArtifactPath(context.root, payload?.relativePath ?? '')
    // 路径非法
    if (resolved.error || !resolved.absPath) return { ok: false, message: resolved.error || '文件不存在' }
    try {
      // 弹出系统另存对话框，默认文件名为原文件名
      const result = await dialog.showSaveDialog({ defaultPath: basename(resolved.absPath) })
      // 用户取消返回 cancelled
      if (result.canceled || !result.filePath) return { ok: false, cancelled: true }
      // 复制到目标路径（用 fs 同步复制保持简单可靠）
      const { copyFileSync } = await import('node:fs')
      copyFileSync(resolved.absPath, result.filePath)
      // 返回导出路径
      return { ok: true, filePath: result.filePath }
    } catch (error) {
      // 复制失败返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '导出文件失败' }
    }
  })

  // 阶段 17E：列出指定产物文件的版本记录（基于内置文件工具历史，按会话隔离）
  ipcMain.handle('artifacts:versions', (_event, payload: { conversationId?: string; relativePath?: string }): ArtifactVersionsResult => {
    // 校验权限并解析工作区
    const context = resolveConversationWorkspace(payload?.conversationId ?? '', '请先登录后再查看任务产物')
    // 失败返回原因
    if (context.error || !context.root || !context.tenantId || !context.userId) return { ok: false, message: context.error || '读取工作区失败', items: [] }
    try {
      // 获取当前会话的文件历史仓库
      const history = resolveFileHistory(context.tenantId, context.userId, payload?.conversationId ?? '')
      // 目标相对路径（为空表示返回全部）
      const target = (payload?.relativePath ?? '').trim().split('\\').join('/')
      // 过滤并转换为版本视图
      const items: ArtifactVersionView[] = history.list()
        .filter((item) => !target || item.path.split('\\').join('/') === target)
        .map((item) => ({
          id: item.id,
          path: item.path,
          operation: item.operation,
          beforeExisted: item.beforeExisted,
          addedLines: item.addedLines,
          removedLines: item.removedLines,
          diff: item.diff,
          createdAt: item.createdAt,
          reverted: item.reverted
        }))
      // 返回版本列表
      return { ok: true, items }
    } catch (error) {
      // 读取失败返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '读取版本历史失败', items: [] }
    }
  })

  // 阶段 17E：对比两条版本快照（选择变更前/后正文生成 diff）
  ipcMain.handle('artifacts:compare', (_event, payload: {
    conversationId?: string
    leftChangeId?: string
    leftSide?: 'before' | 'after'
    rightChangeId?: string
    rightSide?: 'before' | 'after'
  }): ArtifactCompareResult => {
    // 校验权限并解析工作区
    const context = resolveConversationWorkspace(payload?.conversationId ?? '', '请先登录后再查看任务产物')
    // 失败返回原因
    if (context.error || !context.tenantId || !context.userId) return { ok: false, message: context.error || '读取工作区失败' }
    try {
      // 获取当前会话的文件历史仓库
      const history = resolveFileHistory(context.tenantId, context.userId, payload?.conversationId ?? '')
      // 读取左侧快照
      const left = history.getSnapshots(payload?.leftChangeId ?? '')
      // 读取右侧快照
      const right = history.getSnapshots(payload?.rightChangeId ?? '')
      // 任意一侧不存在返回提示
      if (!left || !right) return { ok: false, message: '指定的版本记录不存在或已过期' }
      // 按选择取左右正文（before 可能为 null 代表文件不存在）
      const leftContent = payload?.leftSide === 'after' ? left.afterContent : left.beforeContent
      // 右侧正文
      const rightContent = payload?.rightSide === 'after' ? right.afterContent : (right.beforeContent ?? '')
      // 生成简单行级 diff
      const result = buildSimpleLineDiff(leftContent ?? '', rightContent)
      // 返回对比结果
      return { ok: true, diff: result.diff, addedLines: result.addedLines, removedLines: result.removedLines }
    } catch (error) {
      // 对比失败返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '版本对比失败' }
    }
  })

  // 阶段 17E：批量导出选中产物到用户选择的目录（保持相对目录结构）
  ipcMain.handle('artifacts:exportBatch', async (_event, payload: { conversationId?: string; relativePaths?: string[] }): Promise<ArtifactBatchExportResult> => {
    // 校验权限并解析工作区
    const context = resolveConversationWorkspace(payload?.conversationId ?? '', '请先登录后再查看任务产物')
    // 失败返回原因
    if (context.error || !context.root) return { ok: false, message: context.error || '读取工作区失败' }
    // 去重并过滤空路径
    const paths = Array.from(new Set((payload?.relativePaths ?? []).map((item) => (item || '').trim()).filter(Boolean)))
    // 未选择文件拒绝
    if (paths.length === 0) return { ok: false, message: '请先选择要导出的产物' }
    try {
      // 弹出目录选择框
      const result = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: '选择批量导出目录' })
      // 用户取消返回 cancelled
      if (result.canceled || result.filePaths.length === 0) return { ok: false, cancelled: true }
      // 目标根目录
      const targetRoot = result.filePaths[0]
      // 成功数量
      let exportedCount = 0
      // 失败列表
      const failed: Array<{ path: string; message: string }> = []
      // 逐个复制
      for (const relativePath of paths) {
        // 校验源路径在工作区内
        const resolved = resolveArtifactPath(context.root, relativePath)
        // 非法路径记录失败
        if (resolved.error || !resolved.absPath) {
          failed.push({ path: relativePath, message: resolved.error || '文件不存在' })
          continue
        }
        try {
          // 防止相对路径越界到目标目录外
          const dest = resolve(targetRoot, relativePath)
          // 目标必须在导出目录内
          if (!isInsideWorkspaceRoot(targetRoot, dest)) {
            failed.push({ path: relativePath, message: '导出路径非法' })
            continue
          }
          // 递归创建目标子目录
          mkdirSync(dirname(dest), { recursive: true })
          // 复制文件
          copyFileSync(resolved.absPath, dest)
          // 计数加一
          exportedCount += 1
        } catch (error) {
          // 单个文件失败不影响其余文件
          failed.push({ path: relativePath, message: error instanceof Error ? error.message : '复制失败' })
        }
      }
      // 返回批量导出汇总
      return { ok: exportedCount > 0, exportedCount, targetDir: targetRoot, failed, message: exportedCount === 0 ? '没有文件导出成功' : undefined }
    } catch (error) {
      // 导出失败返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '批量导出失败' }
    }
  })
}