/**
 * 阶段 23：产物预览自定义协议处理器（fang-artifact://）。
 * - 仅服务当前登录用户自己会话工作区内的文件，复用 resolveConversationWorkspace 做登录+归属校验；
 * - HTML 产物加载到渲染层 sandbox iframe 后可以正常执行自身样式与脚本、加载同目录相对资源；
 * - 每个请求都重新鉴权与做目录边界校验，不暴露工作区外任意文件。
 */
import { protocol } from 'electron'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, resolve } from 'node:path'
import { injectHtmlPreviewBridge, parseArtifactPreviewUrl } from '../shared/artifact-preview'
// 编码质检：文本资源统一按 BOM/meta/UTF-8/GB18030 识别编码并自动修复双重编码乱码
import { decodeTextBuffer } from '../shared/text-encoding'
import { resolveConversationWorkspace } from './ipc/conversation-workspace'
import { isInsideWorkspaceRoot } from './agent/workspace/sandbox'

/** 单个预览资源最大字节数，避免大文件占满内存。 */
const MAX_PROTOCOL_FILE_BYTES = 16 * 1024 * 1024

/** 需要做文本编码识别/修复的扩展名集合（HTML 样式脚本与文本资料）。 */
const TEXT_ASSET_EXTS = new Set([
  '.html', '.htm', '.xhtml', '.css', '.js', '.mjs', '.json', '.txt', '.md', '.markdown', '.csv', '.xml', '.svg'
])

/** 常见预览资源 MIME 表；未命中时按二进制流返回。 */
const MIME_BY_EXT: Record<string, string> = {
  // HTML 与样式脚本
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xhtml': 'application/xhtml+xml; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  // 文本与数据
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.xml': 'application/xml; charset=utf-8',
  // 图片
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  // 字体与媒体
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  // 文档
  '.pdf': 'application/pdf'
}

/** 为资源路径推断响应 MIME。 */
function resolveMime(ext: string): string {
  // 查表命中返回对应类型
  return MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

/** 注册产物预览协议处理器（必须在 app ready 之后调用，scheme 已在应用启动前声明）。 */
export function registerArtifactPreviewProtocol(): void {
  // 处理全部 fang-artifact:// 请求
  protocol.handle('fang-artifact', async (request) => {
    // 解析协议地址中的会话 ID 与相对路径，格式非法直接 400
    const parsed = parseArtifactPreviewUrl(request.url)
    // 地址不合法
    if (!parsed) return new Response('Bad artifact url', { status: 400 })
    // 校验登录态与会话归属并解析会话工作区（不鉴权不读文件）
    const context = resolveConversationWorkspace(parsed.conversationId, '请先登录后再预览产物')
    // 鉴权失败按 403 返回，不泄漏文件是否存在
    if (context.error || !context.root) return new Response('Forbidden', { status: 403 })
    // 相对路径转系统分隔符并解析为绝对路径
    const absPath = resolve(context.root, parsed.relativePath.split('\\').join('/'))
    // 必须仍在会话工作区内，阻止目录穿越与符号链接逃逸
    if (!isInsideWorkspaceRoot(context.root, absPath)) return new Response('Forbidden', { status: 403 })
    // 文件不存在返回 404
    if (!existsSync(absPath)) return new Response('Not found', { status: 404 })
    try {
      // 读取文件信息
      const info = statSync(absPath)
      // 只允许普通文件
      if (!info.isFile()) return new Response('Not found', { status: 404 })
      // 超出大小上限拒绝，避免大文件拖垮渲染进程
      if (info.size > MAX_PROTOCOL_FILE_BYTES) return new Response('File too large', { status: 413 })
      // 读取完整字节，保证 HTML/脚本/样式可用
      const buffer = readFileSync(absPath)
      // 扩展名小写用于推断 MIME
      const ext = extname(absPath).toLowerCase()
      // 文本类资源先解码并自动修复双重编码乱码；二进制资源保持原始字节
      const decodedText = TEXT_ASSET_EXTS.has(ext) ? decodeTextBuffer(new Uint8Array(buffer)) : null
      // 预览 iframe 请求带 preview=1，需要给 HTML 注入尺寸测量桥
      const isPreviewRequest = new URL(request.url).searchParams.get('preview') === '1'
      // HTML 预览模式：基于修复后的 UTF-8 文本注入桥接脚本，原始文件不改动
      if (isPreviewRequest && decodedText && (ext === '.html' || ext === '.htm' || ext === '.xhtml')) {
        // 注入测量脚本（decodedText 已把 GBK 与双重编码乱码还原为正常文本）
        const injectedHtml = injectHtmlPreviewBridge(decodedText.text)
        // 返回带测量桥的 HTML 响应
        return new Response(injectedHtml, {
          status: 200,
          headers: {
            'content-type': resolveMime(ext),
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff'
          }
        })
      }
      // 文本类资源统一按修复后的 UTF-8 文本返回（CSS/JS/JSON/源码等同样受益）
      if (decodedText) {
        // 返回修复后的文本响应，禁止缓存
        return new Response(decodedText.text, {
          status: 200,
          headers: {
            'content-type': resolveMime(ext),
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff'
          }
        })
      }
      // 构造响应：禁止缓存，文件变化后刷新立即生效
      return new Response(new Uint8Array(buffer), {
        status: 200,
        headers: {
          'content-type': resolveMime(ext),
          'cache-control': 'no-store',
          // 预览资源只在应用内 iframe 消费，不跨源共享
          'x-content-type-options': 'nosniff'
        }
      })
    } catch {
      // 读取失败返回 500，不泄漏路径细节
      return new Response('Read failed', { status: 500 })
    }
  })
}