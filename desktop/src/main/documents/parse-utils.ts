/**
 * 文档解析纯工具（阶段 15B）：
 * - 与重依赖解析器分离，只保留扩展名识别与文本截断等纯逻辑；
 * - 主进程解析器与离线回归集共用，避免复制规则导致口径不一致。
 */
import { extname } from 'node:path'

/** 单份文档最多注入上下文的字符数，防止一份大文档挤爆模型窗口。 */
export const MAX_DOCUMENT_TEXT_CHARS = 80_000

/** 文档类型枚举。 */
export type ParsedDocumentKind = 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'text' | 'image' | 'unknown'

/** 扩展名到解析类型的映射。 */
const KIND_BY_EXTENSION: Record<string, ParsedDocumentKind> = {
  // PDF 文档
  '.pdf': 'pdf',
  // Word 文档
  '.docx': 'docx',
  // Excel 工作簿
  '.xlsx': 'xlsx',
  // 旧版 Excel 工作簿
  '.xls': 'xlsx',
  // PowerPoint 演示文稿
  '.pptx': 'pptx',
  // 纯文本类文件
  '.txt': 'text',
  // Markdown 文档
  '.md': 'text',
  // Markdown 长扩展名
  '.markdown': 'text',
  // CSV 表格文本
  '.csv': 'text',
  // TSV 表格文本
  '.tsv': 'text',
  // JSON 文本
  '.json': 'text',
  // JSON Lines 文本
  '.jsonl': 'text',
  // 日志文本
  '.log': 'text',
  // XML 文本
  '.xml': 'text',
  // YAML 文本
  '.yaml': 'text',
  // YML 文本
  '.yml': 'text',
  // HTML 文本
  '.html': 'text',
  // HTM 文本
  '.htm': 'text',
  // 图片类文件（走 OCR）
  '.png': 'image',
  // JPG 图片
  '.jpg': 'image',
  // JPEG 图片
  '.jpeg': 'image',
  // WebP 图片
  '.webp': 'image',
  // BMP 图片
  '.bmp': 'image',
  // TIFF 图片
  '.tif': 'image',
  // TIFF 长扩展名
  '.tiff': 'image'
}

/** 按扩展名推断文档类型。 */
export function detectDocumentKind(filePath: string): ParsedDocumentKind {
  // 扩展名转小写后查表，未知类型统一归为 unknown
  return KIND_BY_EXTENSION[extname(filePath).toLowerCase()] ?? 'unknown'
}

/** 按字符数截断文档文本，返回截断结果与是否截断。 */
export function truncateDocumentText(
  text: string,
  maxChars = MAX_DOCUMENT_TEXT_CHARS
): { text: string; truncated: boolean } {
  // 规范化换行并去掉空字符与首尾空白
  const normalized = text.replace(/\r\n?/g, '\n').replace(/\u0000/g, '').trim()
  // 未超过上限原样返回
  if (normalized.length <= maxChars) return { text: normalized, truncated: false }
  // 超长时截断并附可读说明，保留原长度供排查
  return {
    text: `${normalized.slice(0, maxChars)}\n\n[文档内容过长，已截断；原长度 ${normalized.length} 字符]`,
    truncated: true
  }
}