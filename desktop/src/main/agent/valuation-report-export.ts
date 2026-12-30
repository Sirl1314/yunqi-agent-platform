/**
 * 估价报告自动导出（主进程落盘 + Electron PDF 渲染）：
 * - MCP generate_valuation_report 成功后，由主循环调用本模块；
 * - 把 report.markdown 写入会话工作区（.md），并用隐藏 BrowserWindow + printToPDF 生成同版式 PDF；
 * - 生成的文件路径回传主循环，由产物提取链路统一展示在消息流与产物面板；
 * - 不依赖外部 Python/Chromium：Electron 自带 Chromium，中文字体使用系统字体；
 * - 任何失败只返回或抛出可捕获错误，由主循环降级处理，不影响对话主流程。
 */
import { BrowserWindow } from 'electron'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
import {
  buildReportBaseName,
  buildValuationReportHtml,
  extractValuationReport
} from '../../shared/valuation-report-export'

/** 导出成功后的工作区相对路径（统一正斜杠）。 */
export interface ValuationReportExportResult {
  /** 报告编号 */
  reportNo: string
  /** 楼盘名称 */
  projectName: string
  /** Markdown 产物相对路径 */
  markdownPath: string
  /** PDF 产物相对路径 */
  pdfPath: string
}

/** 为工作区文件生成不覆盖已有文件的路径（同名追加 -2、-3）。 */
function buildUniqueWorkspaceFile(workspaceRoot: string, baseName: string, extension: string): { absolutePath: string; relativePath: string } {
  // 首选文件名
  let fileName = `${baseName}${extension}`
  // 首选绝对路径
  let absolutePath = join(workspaceRoot, fileName)
  // 同名文件已存在时追加序号，避免覆盖历史报告
  let index = 2
  // 循环直到找到未占用文件名
  while (existsSync(absolutePath)) {
    // 追加序号
    fileName = `${baseName}-${index}${extension}`
    // 重新计算路径
    absolutePath = join(workspaceRoot, fileName)
    // 序号递增
    index += 1
  }
  // 返回绝对路径与工作区相对路径（统一正斜杠）
  return { absolutePath, relativePath: fileName }
}

/** 用隐藏窗口把报告 HTML 渲染为 PDF，带超时保护，结束后销毁窗口与临时目录。 */
async function renderReportPdf(html: string, timeoutMs: number): Promise<Buffer> {
  // 临时目录存放本次打印用 HTML，避免在工作区留下中间文件
  const tempDir = mkdtempSync(join(tmpdir(), 'yunqi-valuation-report-'))
  // 临时 HTML 路径
  const htmlPath = join(tempDir, 'report.html')
  // 写入 A4 版式 HTML
  writeFileSync(htmlPath, html, 'utf8')
  // 隐藏浏览器窗口：不弹窗、不执行脚本，仅做排版与打印
  const win = new BrowserWindow({
    show: false,
    width: 900,
    height: 1200,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      javascript: false,
      backgroundThrottling: false
    }
  })
  // 超时定时器句柄
  let timer: NodeJS.Timeout | undefined
  try {
    // 加载本地报告 HTML
    await win.loadFile(htmlPath)
    // 构造超时保护 Promise，避免 printToPDF 异常卡死主循环
    const timeoutPromise = new Promise<never>((_, reject) => {
      // 到点抛出明确超时错误
      timer = setTimeout(() => reject(new Error(`估价报告 PDF 渲染超时（${timeoutMs}ms）`)), timeoutMs)
    })
    // 打印 PDF：打印背景色并优先遵循 CSS @page 页面尺寸与边距
    const pdf = await Promise.race([
      win.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true }),
      timeoutPromise
    ])
    // 返回 PDF 字节
    return pdf
  } finally {
    // 清理超时定时器
    if (timer) clearTimeout(timer)
    // 销毁隐藏窗口，释放渲染进程资源
    if (!win.isDestroyed()) win.destroy()
    // 清理临时目录
    rmSync(tempDir, { recursive: true, force: true })
  }
}

/**
 * 把一次 generate_valuation_report 成功结果导出为工作区 Markdown + PDF 产物。
 * 返回 null 表示结果里没有可导出的报告正文（非报告工具结果或解析失败）。
 */
export async function exportValuationReportArtifacts(
  workspaceRoot: string,
  resultValue: unknown
): Promise<ValuationReportExportResult | null> {
  // 工作区根目录必须存在
  if (!workspaceRoot) return null
  // 从工具结果中解析报告正文与编号
  const report = extractValuationReport(resultValue)
  // 解析不到报告正文直接跳过
  if (!report) return null
  // 确保工作区根目录可写
  mkdirSync(workspaceRoot, { recursive: true })
  // 产物基础文件名：估价报告_<报告编号>
  const baseName = buildReportBaseName(report)
  // 写入 Markdown 正文（文件名唯一，不覆盖历史报告）
  const mdFile = buildUniqueWorkspaceFile(workspaceRoot, baseName, '.md')
  // Markdown 文件内容
  writeFileSync(mdFile.absolutePath, report.markdown, 'utf8')
  // 同步生成 HTML 版式
  const html = buildValuationReportHtml(report.markdown)
  // 渲染 PDF（带超时）
  const pdfBuffer = await renderReportPdf(html, AGENT_RUNTIME_LIMITS.valuationReportPdfTimeoutMs)
  // 写入 PDF（沿用 Markdown 同名基础名；若同名 PDF 已存在则追加序号）
  const pdfFile = buildUniqueWorkspaceFile(workspaceRoot, mdFile.relativePath.replace(/\.md$/i, ''), '.pdf')
  // 写入 PDF 字节
  writeFileSync(pdfFile.absolutePath, pdfBuffer)
  // 返回产物相对路径与元信息
  return {
    reportNo: report.reportNo,
    projectName: report.projectName,
    markdownPath: mdFile.relativePath,
    pdfPath: pdfFile.relativePath
  }
}