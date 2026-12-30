/**
 * Skill 包安全扫描：扩展名白名单、路径穿越、解压大小/文件数上限、硬编码密钥检测。
 * 文件夹导入与 ZIP 导入都先落到临时目录，再统一走这里的目录扫描。
 */
import { lstat, readdir, readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'

/** 目录扫描结果。 */
export interface SkillScanResult {
  /** 是否通过全部检查。 */
  ok: boolean
  /** 发现的问题列表。 */
  issues: string[]
  /** 文件总数（含子目录）。 */
  fileCount: number
  /** 文件总字节数。 */
  totalBytes: number
}

/** 单个文件上限 10MB。 */
export const MAX_SKILL_FILE_BYTES = 10 * 1024 * 1024
/** 整个包总大小上限 50MB。 */
export const MAX_SKILL_TOTAL_BYTES = 50 * 1024 * 1024
/** 文件数量上限 500。 */
export const MAX_SKILL_FILES = 500

/** 允许的文本/资源扩展名。 */
export const ALLOWED_SKILL_EXTENSIONS = new Set([
  '.md',
  '.json',
  '.txt',
  '.yaml',
  '.yml',
  '.csv',
  '.py',
  '.sh',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg'
])

/** 文本扩展名，参与密钥扫描。 */
const TEXT_EXTENSIONS = new Set(['.md', '.json', '.txt', '.yaml', '.yml', '.csv', '.py', '.sh', '.svg'])

/** 硬编码密钥规则。 */
const SECRET_RULES: Array<{ label: string; pattern: RegExp }> = [
  // OpenAI 风格 sk- 密钥
  { label: '疑似硬编码 API Key（sk-）', pattern: /sk-[A-Za-z0-9_-]{12,}/ },
  // 腾讯云 AKID 密钥
  { label: '疑似硬编码腾讯云 AKID', pattern: /AKID[A-Za-z0-9]{12,}/ },
  // AWS Access Key
  { label: '疑似硬编码 AWS Access Key', pattern: /AKIA[0-9A-Z]{16}/ },
  // 通用口令/密钥赋值
  {
    label: '疑似硬编码口令/密钥赋值',
    pattern: /(?:password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?[A-Za-z0-9_\-/+=]{8,}/i
  }
]

/** 校验 ZIP 内相对路径是否安全：禁止绝对路径、盘符、反斜杠穿越与 .. 段。 */
export function isSafeSkillRelativePath(relativePath: string): boolean {
  // 空路径不允许
  if (!relativePath) return false
  // 禁止绝对路径与盘符
  if (relativePath.startsWith('/') || /^[A-Za-z]:/.test(relativePath)) return false
  // 统一分隔符后检查每一段
  const parts = relativePath.replace(/\\/g, '/').split('/')
  // 任一段为空（连续斜杠）、. 或 .. 都拒绝
  return parts.every((part) => part !== '' && part !== '.' && part !== '..')
}

/** 扫描文本内容中的硬编码密钥，返回问题列表。 */
export function scanSkillText(text: string, fileLabel: string): string[] {
  // 汇总问题
  const issues: string[] = []
  // 逐条规则检测
  for (const rule of SECRET_RULES) {
    // 命中就记录文件与规则
    if (rule.pattern.test(text)) issues.push(`${fileLabel}：${rule.label}`)
  }
  // 返回问题
  return issues
}

/** 判断目录项是否为应忽略的系统垃圾文件/目录（隐藏项、macOS AppleDouble、Windows 缩略图缓存等）。 */
export function isIgnoredSkillEntryName(name: string): boolean {
  // 隐藏文件/目录（含 .git、.DS_Store、macOS ._ 开头资源分叉）与常见系统垃圾直接跳过
  return name.startsWith('.') || name === '__MACOSX' || name === 'Thumbs.db' || name === 'desktop.ini'
}

/** 递归扫描一个 Skill 目录，校验扩展名、大小、数量、符号链接与密钥。 */
export async function scanSkillDirectory(dir: string): Promise<SkillScanResult> {
  // 收集问题
  const issues: string[] = []
  // 文件计数
  let fileCount = 0
  // 总字节数
  let totalBytes = 0
  /** 递归遍历子目录。 */
  async function walk(current: string, relativePrefix: string): Promise<void> {
    // 读取目录项
    let entries: string[]
    try {
      entries = await readdir(current)
    } catch {
      // 目录不可读记为问题
      issues.push(`无法读取目录：${relativePrefix || '.'}`)
      return
    }
    // 逐项处理
    for (const entry of entries) {
      // 跳过隐藏项与系统垃圾文件/目录，避免 macOS/Windows 打包残留导致整个 Skill 被拒
      if (isIgnoredSkillEntryName(entry)) continue
      // 相对路径使用 / 统一展示
      const relativePath = relativePrefix ? `${relativePrefix}/${entry}` : entry
      // 完整路径
      const fullPath = join(current, entry)
      // 读取 stat（不跟随符号链接）
      const stat = await lstat(fullPath)
      // 符号链接直接拒绝
      if (stat.isSymbolicLink()) {
        issues.push(`禁止符号链接：${relativePath}`)
        continue
      }
      // 子目录递归
      if (stat.isDirectory()) {
        await walk(fullPath, relativePath)
        continue
      }
      // 非普通文件跳过
      if (!stat.isFile()) continue
      // 文件数累加并检查上限
      fileCount += 1
      if (fileCount > MAX_SKILL_FILES) {
        issues.push(`文件数量超过上限（${MAX_SKILL_FILES}）`)
        return
      }
      // 单文件大小检查
      if (stat.size > MAX_SKILL_FILE_BYTES) {
        issues.push(`文件过大：${relativePath}`)
        continue
      }
      // 总大小累加并检查上限
      totalBytes += stat.size
      if (totalBytes > MAX_SKILL_TOTAL_BYTES) {
        issues.push(`解压总大小超过上限（50MB）`)
        return
      }
      // 扩展名校验
      const ext = extname(entry).toLowerCase()
      if (!ALLOWED_SKILL_EXTENSIONS.has(ext)) {
        issues.push(`不允许的文件类型：${relativePath}`)
        continue
      }
      // 文本文件做密钥扫描
      if (TEXT_EXTENSIONS.has(ext)) {
        try {
          // 读取文本
          const text = await readFile(fullPath, 'utf8')
          // 检测密钥
          issues.push(...scanSkillText(text, relativePath))
        } catch {
          // 读取失败记录问题
          issues.push(`文件无法读取：${relativePath}`)
        }
      }
    }
  }
  // 从根目录开始遍历
  await walk(dir, '')
  // 返回汇总结果
  return { ok: issues.length === 0, issues, fileCount, totalBytes }
}