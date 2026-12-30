/**
 * 本机 OCR 适配器（阶段 14A）：
 * - 优先调用系统已安装的 tesseract 命令行识别图片文字；
 * - PDF 扫描件先用 pdftoppm 渲染成 PNG，再逐页 OCR；
 * - 不强制安装原生依赖，缺少工具时由调用方返回明确警告，避免把扫描件当空文档静默成功。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** OCR 检测结果。 */
export interface OcrAvailability {
  // 整体是否可用（tesseract 存在）
  available: boolean
  // 不可用原因
  reason?: string
  // 是否同时具备 PDF 转图片能力
  pdfAvailable?: boolean
}

/** 单次 OCR 结果。 */
export interface OcrResult {
  // 识别出的文本
  text: string
  // 处理的页数
  pages?: number
  // 非致命警告
  warnings: string[]
}

// 可用性缓存，避免每次解析都探测子进程
let availabilityCache: OcrAvailability | null = null

/** 探测命令是否可执行。 */
function commandExists(command: string, args: string[]): boolean {
  // 同步执行版本探测，短超时避免卡住主进程
  try {
    // windowsHide 避免弹出黑框
    const result = spawnSync(command, args, {
      timeout: 3000,
      windowsHide: true,
      encoding: 'utf8'
    })
    // 退出码 0 视为存在
    return result.status === 0
  } catch {
    // 启动异常视为不存在
    return false
  }
}

/** 检测本机 OCR 与 PDF 渲染工具是否可用（结果带缓存）。 */
export function isOcrToolAvailable(): OcrAvailability {
  // 命中缓存直接返回
  if (availabilityCache) return availabilityCache
  // 探测 tesseract
  const tesseract = commandExists('tesseract', ['--version'])
  // 探测 pdftoppm（poppler 工具）
  const pdftoppm = commandExists('pdftoppm', ['-v'])
  // 记录探测结果
  availabilityCache = tesseract
    ? { available: true, pdfAvailable: pdftoppm }
    : {
        available: false,
        reason: '本机未安装 tesseract，扫描件/图片 OCR 不可用；请安装 tesseract 或使用支持视觉输入的模型'
      }
  // 返回缓存结果
  return availabilityCache
}

/** 测试用：清空 OCR 可用性缓存。 */
export function resetOcrAvailabilityCache(): void {
  // 清空缓存
  availabilityCache = null
}

/** 执行外部命令并收集结果。 */
function runCommand(
  command: string,
  args: string[],
  timeoutMs = 120_000
): Promise<{ ok: boolean; stdout: string; stderr: string; error?: string }> {
  // 返回 Promise 包装子进程
  return new Promise((resolve) => {
    // 启动子进程
    let child
    try {
      // 不经过 shell，参数逐个传递
      child = spawn(command, args, { windowsHide: true })
    } catch (error) {
      // 启动失败返回可读原因
      resolve({ ok: false, stdout: '', stderr: '', error: error instanceof Error ? error.message : String(error) })
      return
    }
    // 累计标准输出
    let stdout = ''
    // 累计标准错误
    let stderr = ''
    // 是否已结束
    let finished = false
    // 超时定时器
    const timer = setTimeout(() => {
      // 标记结束并杀掉子进程
      finished = true
      child.kill()
      // 返回超时错误
      resolve({ ok: false, stdout, stderr, error: `${command} 执行超时` })
    }, timeoutMs)
    // 收集标准输出
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    // 收集标准错误
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    // 命令不存在等情况
    child.on('error', (error) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve({ ok: false, stdout, stderr, error: error.message })
    })
    // 进程退出
    child.on('close', (code) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve({ ok: code === 0, stdout, stderr, error: code === 0 ? undefined : stderr.trim() || `退出码 ${code}` })
    })
  })
}

/** 识别单张图片文字；优先 chi_sim+eng，缺少中文语言包时回退 eng。 */
export async function ocrImageFile(filePath: string): Promise<OcrResult> {
  // 先尝试中英混合识别
  const bilingual = await runCommand('tesseract', [filePath, 'stdout', '-l', 'chi_sim+eng', '--psm', '6'])
  // 成功且有输出直接返回
  if (bilingual.ok && bilingual.stdout.trim()) {
    return { text: bilingual.stdout.trim(), warnings: [] }
  }
  // 中文语言包缺失时回退英文识别
  const fallback = await runCommand('tesseract', [filePath, 'stdout', '-l', 'eng', '--psm', '6'])
  // 回退成功返回文本并提示语言包问题
  if (fallback.ok) {
    return {
      text: fallback.stdout.trim(),
      warnings: bilingual.ok ? [] : ['未安装 tesseract 中文语言包 chi_sim，OCR 结果可能缺少中文']
    }
  }
  // 两种识别都失败返回空文本与警告
  return { text: '', warnings: [`图片 OCR 失败：${fallback.error || bilingual.error || '未知错误'}`] }
}

/** 识别扫描版 PDF：先渲染成分页 PNG，再逐页 OCR 合并。 */
export async function ocrPdfFile(filePath: string, maxPages = 12): Promise<OcrResult> {
  // 检查 OCR 与 PDF 渲染工具是否可用
  const availability = isOcrToolAvailable()
  // tesseract 不可用直接返回
  if (!availability.available) {
    return { text: '', warnings: [availability.reason || '本机缺少 OCR 工具'] }
  }
  // pdftoppm 不可用时无法把 PDF 转图片
  if (!availability.pdfAvailable) {
    return { text: '', warnings: ['本机缺少 pdftoppm（poppler），无法对扫描版 PDF 做 OCR'] }
  }
  // 创建本次 OCR 的临时目录
  const tempDir = mkdtempSync(join(tmpdir(), 'fang-agent-ocr-'))
  // 临时图片前缀
  const prefix = join(tempDir, 'page')
  // 警告收集
  const warnings: string[] = []
  try {
    // 调用 pdftoppm 渲染 PNG（限制页数与分辨率，避免超时或内存暴涨）
    const render = await runCommand('pdftoppm', [
      '-png',
      '-r',
      '150',
      '-f',
      '1',
      '-l',
      String(Math.max(1, maxPages)),
      filePath,
      prefix
    ])
    // 渲染失败返回警告
    if (!render.ok) return { text: '', warnings: [`PDF 转图片失败：${render.error || '未知错误'}`] }
    // 读取生成的分页图片并按文件名排序
    const images = readdirSync(tempDir)
      .filter((name) => name.toLowerCase().endsWith('.png'))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    // 没有任何图片返回警告
    if (images.length === 0) return { text: '', warnings: ['PDF 未渲染出任何页面图片'] }
    // 提取每页文本
    const pageTexts: string[] = []
    // 逐页 OCR
    for (let index = 0; index < images.length; index += 1) {
      // 识别当前页
      const page = await ocrImageFile(join(tempDir, images[index]))
      // 收集警告
      warnings.push(...page.warnings)
      // 有文本时附页号
      if (page.text.trim()) pageTexts.push(`### 第 ${index + 1} 页\n${page.text.trim()}`)
    }
    // 返回合并文本与页数
    return { text: pageTexts.join('\n\n'), pages: images.length, warnings: [...new Set(warnings)] }
  } finally {
    // 无论成功失败都清理临时目录
    try {
      if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true })
    } catch {
      // 清理失败忽略
    }
  }
}