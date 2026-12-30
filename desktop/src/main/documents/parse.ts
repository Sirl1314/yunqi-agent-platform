/**
 * 通用文档解析（阶段 14A）：
 * - PDF / DOCX / XLSX / PPTX 直接在主进程提取文本，避免模型自己写脚本解析耗时；
 * - 纯文本类文件按 UTF-8 读取，超长统一截断到安全上限；
 * - 扫描版 PDF 或图片文件尝试调用本机 tesseract OCR，工具不可用时返回明确警告；
 * - 所有解析结果带类型、页数/工作表数与警告信息，供附件上下文与 document_parse 工具复用。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, extname } from 'node:path'
// PDF 直接读取内部解析模块，避开 pdf-parse 入口文件自带测试数据的副作用
import pdfParse from 'pdf-parse/lib/pdf-parse.js'
// Word 文本提取
import mammoth from 'mammoth'
// Excel 工作表解析
import * as XLSX from 'xlsx'
// PPTX 文本提取（v4 提供具名工厂函数）
import { getTextExtractor } from 'office-text-extractor'
// 创建可复用的 Office 文本提取器实例（内部注册 PPTX 等解析方法）
const officeTextExtractor = getTextExtractor()
// 本机 OCR 工具封装
import { isOcrToolAvailable, ocrImageFile, ocrPdfFile } from './ocr'
// 阶段 15B：扩展名识别与文本截断抽到纯工具模块，供解析器与离线回归集共用
import { detectDocumentKind, MAX_DOCUMENT_TEXT_CHARS, truncateDocumentText } from './parse-utils'
// 类型从纯工具模块引入并重新导出，保持既有调用方路径不变
import type { ParsedDocumentKind } from './parse-utils'
// 重新导出纯工具，兼容历史从 parse.ts 引入的调用方
export { detectDocumentKind, MAX_DOCUMENT_TEXT_CHARS, truncateDocumentText }

/** 纯文本文件读取上限（字节），超过直接截断并提示。 */
export const MAX_PLAIN_TEXT_BYTES = 2 * 1024 * 1024
/** PDF 提取文本少于该字符数时视为疑似扫描件，尝试 OCR。 */
const MIN_PDF_TEXT_CHARS_FOR_OCR = 30

/** 统一文档解析结果。 */
export interface ParsedDocument {
  // 文件名
  fileName: string
  // 推断出的 MIME 类型
  mimeType: string
  // 解析类型
  kind: ParsedDocumentKind
  // 提取出的纯文本（已按上限截断）
  text: string
  // 页数（PDF/PPTX 可能提供）
  pages?: number
  // 工作表数量或名称（Excel）
  sheets?: string[]
  // 是否发生过截断
  truncated?: boolean
  // 是否使用了 OCR
  ocrUsed?: boolean
  // 解析方式描述
  method?: string
  // 非致命警告（如扫描件无 OCR 工具、内容截断等）
  warnings?: string[]
  // 文件大小（字节）
  sizeBytes?: number
}

/** 解析类型到 MIME 的映射。 */
const MIME_BY_KIND: Record<ParsedDocumentKind, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  text: 'text/plain',
  image: 'image/png',
  unknown: 'application/octet-stream'
}

/** 解析 PDF：优先直接提取文本，疑似扫描件时尝试 OCR。 */
async function parsePdf(filePath: string): Promise<Partial<ParsedDocument> & { text: string }> {
  // 读取完整文件缓冲
  const buffer = readFileSync(filePath)
  // 先用 pdf-parse 提取文本与页数
  let extracted = ''
  // 页数默认未知
  let pages: number | undefined
  // 解析警告列表
  const warnings: string[] = []
  try {
    // 调用 pdf-parse 提取文本
    const result = await pdfParse(buffer)
    // 去空白后的文本
    extracted = (result.text || '').trim()
    // 记录页数
    pages = typeof result.numpages === 'number' ? result.numpages : undefined
  } catch (error) {
    // 提取失败记录警告，后续再尝试 OCR
    warnings.push(`PDF 文本层提取失败：${error instanceof Error ? error.message : String(error)}`)
  }
  // 文本层内容不足，尝试调用本机 OCR 处理扫描件
  if (extracted.length < MIN_PDF_TEXT_CHARS_FOR_OCR) {
    // 检查 OCR 工具
    const availability = isOcrToolAvailable()
    // 有 OCR 工具就尝试识别
    if (availability.available) {
      try {
        // 把 PDF 转图片后逐页 OCR
        const ocr = await ocrPdfFile(filePath, 12)
        // OCR 有文本就采用
        if (ocr.text.trim()) {
          // 返回 OCR 结果
          return {
            text: ocr.text,
            pages: ocr.pages ?? pages,
            ocrUsed: true,
            method: 'ocr(tesseract)',
            warnings: [...warnings, ...ocr.warnings]
          }
        }
        // OCR 无文本记录警告
        warnings.push(...ocr.warnings, 'PDF 未提取到可识别文字')
      } catch (error) {
        // OCR 异常不阻断，保留警告
        warnings.push(`PDF OCR 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    } else {
      // 明确提示扫描件缺 OCR 工具
      warnings.push(`未提取到 PDF 文本层，疑似扫描件；${availability.reason || '本机缺少 OCR 工具'}`)
    }
  }
  // 返回文本层解析结果
  return { text: extracted, pages, method: 'pdf-parse', warnings }
}

/** 解析 Word .docx 文本。 */
async function parseDocx(filePath: string): Promise<Partial<ParsedDocument> & { text: string }> {
  // 用 mammoth 提取纯文本，不执行外部链接与宏
  const result = await mammoth.extractRawText({ path: filePath })
  // 收集转换提示
  const warnings = (result.messages || [])
    .filter((item) => item.type === 'warning')
    .slice(0, 5)
    .map((item) => item.message)
  // 返回结果
  return { text: result.value || '', method: 'mammoth', warnings }
}

/** 解析 Excel .xlsx / .xls，按工作表输出 CSV 文本。 */
async function parseXlsx(filePath: string): Promise<Partial<ParsedDocument> & { text: string }> {
  // 读取工作簿
  const workbook = XLSX.readFile(filePath, { cellDates: true, cellText: true })
  // 工作表名称列表
  const sheets = workbook.SheetNames
  // 每个工作表转 CSV 后拼接
  const parts: string[] = []
  // 遍历工作表
  for (const sheetName of sheets) {
    // 取工作表对象
    const sheet = workbook.Sheets[sheetName]
    // 空工作表跳过
    if (!sheet) continue
    // 转为 CSV 文本
    const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false })
    // 拼接工作表标题与内容
    if (csv.trim()) parts.push(`### 工作表：${sheetName}\n${csv.trim()}`)
  }
  // 返回文本与工作表列表
  return { text: parts.join('\n\n'), sheets, method: 'xlsx' }
}

/** 解析 PPTX 文本。 */
async function parsePptx(filePath: string): Promise<Partial<ParsedDocument> & { text: string }> {
  // office-text-extractor v4 按文件模式读取并提取幻灯片文字
  const text = await officeTextExtractor.extractText({ type: 'file', input: filePath })
  // 统计幻灯片数量（按常见分页标记粗略估算，仅作展示提示）
  return { text: text || '', method: 'office-text-extractor' }
}

/** 读取纯文本文件，超过字节上限时截断后解析。 */
async function parsePlainText(filePath: string): Promise<Partial<ParsedDocument> & { text: string }> {
  // 读取文件内容；大文件只读上限字节，避免内存暴涨
  const buffer = readFileSync(filePath)
  // 是否发生字节级截断
  const truncatedByBytes = buffer.length > MAX_PLAIN_TEXT_BYTES
  // 需要读取的部分
  const slice = truncatedByBytes ? buffer.subarray(0, MAX_PLAIN_TEXT_BYTES) : buffer
  // 按 UTF-8 解码
  const text = slice.toString('utf8')
  // 返回文本与警告
  return {
    text,
    method: 'utf8',
    truncated: truncatedByBytes,
    warnings: truncatedByBytes ? [`文件超过 ${Math.round(MAX_PLAIN_TEXT_BYTES / 1024 / 1024)}MB，已截断读取`] : []
  }
}

/** 解析图片：调用本机 tesseract 做 OCR，不可用时返回警告。 */
async function parseImage(filePath: string): Promise<Partial<ParsedDocument> & { text: string }> {
  // 检查 OCR 工具是否可用
  const availability = isOcrToolAvailable()
  // 不可用直接返回空文本和原因
  if (!availability.available) {
    return { text: '', method: 'ocr', warnings: [availability.reason || '本机缺少 OCR 工具'] }
  }
  // 调用 OCR
  const result = await ocrImageFile(filePath)
  // 返回 OCR 文本
  return { text: result.text, method: 'ocr(tesseract)', ocrUsed: true, warnings: result.warnings }
}

/**
 * 解析单个文档并返回统一结构。
 * 解析失败不抛异常，而是返回空文本与 warnings，便于附件管线继续处理其他文件。
 */
export async function parseDocument(filePath: string): Promise<ParsedDocument> {
  // 文件名与扩展名
  const fileName = basename(filePath)
  // 推断文档类型
  const kind = detectDocumentKind(filePath)
  // 文件大小
  let sizeBytes = 0
  // 读取文件信息
  try {
    sizeBytes = statSync(filePath).size
  } catch {
    // 不存在时返回可读警告
    return {
      fileName,
      mimeType: MIME_BY_KIND.unknown,
      kind: 'unknown',
      text: '',
      warnings: ['文件不存在或无法读取']
    }
  }
  // 解析主体
  let parsed: Partial<ParsedDocument> & { text: string }
  try {
    // 按类型分发
    if (kind === 'pdf') parsed = await parsePdf(filePath)
    else if (kind === 'docx') parsed = await parseDocx(filePath)
    else if (kind === 'xlsx') parsed = await parseXlsx(filePath)
    else if (kind === 'pptx') parsed = await parsePptx(filePath)
    else if (kind === 'text') parsed = await parsePlainText(filePath)
    else if (kind === 'image') parsed = await parseImage(filePath)
    else {
      // 不支持的格式返回提示
      parsed = {
        text: '',
        method: 'unsupported',
        warnings: [`暂不支持直接解析 ${extname(filePath) || '未知'} 格式，请使用对应工具或 MCP 处理`]
      }
    }
  } catch (error) {
    // 任何解析异常都转成警告结果，不向上抛
    parsed = {
      text: '',
      method: 'error',
      warnings: [`文档解析失败：${error instanceof Error ? error.message : String(error)}`]
    }
  }
  // 统一截断超长文本
  const truncated = truncateDocumentText(parsed.text || '')
  // 合并截断提示
  const warnings = [...(parsed.warnings ?? [])]
  // 截断时追加提示
  if (truncated.truncated) warnings.push(`文档内容超过 ${MAX_DOCUMENT_TEXT_CHARS} 字符，已截断`)
  // 返回统一结构
  return {
    fileName,
    mimeType: MIME_BY_KIND[kind],
    kind,
    text: truncated.text,
    pages: parsed.pages,
    sheets: parsed.sheets,
    truncated: truncated.truncated,
    ocrUsed: parsed.ocrUsed === true,
    method: parsed.method,
    warnings,
    sizeBytes
  }
}

/** 把解析结果格式化成适合注入模型上下文的文本块。 */
export function formatParsedDocumentContext(doc: ParsedDocument, relativePath: string): string {
  // 文档标题行
  const meta = [
    `文件：${doc.fileName}`,
    relativePath ? `工作区路径：${relativePath}` : '',
    `类型：${doc.kind}`,
    doc.pages ? `页数：${doc.pages}` : '',
    doc.sheets?.length ? `工作表：${doc.sheets.join('、')}` : '',
    doc.ocrUsed ? '方式：OCR' : '',
    `解析方式：${doc.method || 'unknown'}`
  ]
    .filter(Boolean)
    .join('；')
  // 警告文本
  const warningText = doc.warnings?.length ? `\n解析提示：${doc.warnings.join('；')}` : ''
  // 没有文本时告诉模型可以改用其它工具
  if (!doc.text.trim()) {
    return `<<<DOC ${doc.fileName}>>>\n${meta}${warningText}\n未提取到可用文本。`
  }
  // 返回带边界标记的文档块
  return `<<<DOC ${doc.fileName}>>>\n${meta}${warningText}\n--- 文档正文开始 ---\n${doc.text}\n--- 文档正文结束 ---\n<<<END DOC ${doc.fileName}>>>`
}

