/**
 * 阶段 16E 真实评测 JSON 报告读写：
 * - 每次运行写出带时间戳的报告文件，并更新 latest.json 便于查看；
 * - 支持读取基线报告与原子写入基线文件；
 * - 写文件前校验基本结构，避免把损坏报告带入后续基线比较。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { RealEvalReport } from '../../shared/agent-real-eval'
import { REAL_EVAL_LATEST_FILE_NAME, REAL_EVAL_REPORT_FILE_PREFIX } from '../../shared/agent-real-eval'

/** 写出报告后的路径结果。 */
export interface WrittenRealEvalReport {
  // 带时间戳的独立报告路径
  reportPath: string
  // 最近一次报告路径
  latestPath: string
}

/** 基础校验：判断未知值是否像一份真实评测报告。 */
export function isRealEvalReport(value: unknown): value is RealEvalReport {
  // 必须是对象
  if (!value || typeof value !== 'object') return false
  // 类型转换便于读取字段
  const report = value as Partial<RealEvalReport>
  // 关键字段类型检查
  return (
    typeof report.id === 'string' &&
    typeof report.suiteVersion === 'string' &&
    typeof report.generatedAt === 'string' &&
    typeof report.total === 'number' &&
    typeof report.passed === 'number' &&
    typeof report.score === 'number' &&
    typeof report.passRate === 'number' &&
    Array.isArray(report.items) &&
    Array.isArray(report.categories) &&
    Boolean(report.model) &&
    typeof report.model?.modelId === 'string' &&
    Boolean(report.baseline) &&
    typeof report.baseline?.passed === 'boolean'
  )
}

/** 把 ISO 时间转成适合文件名的片段。 */
function timestampForFile(iso: string): string {
  // 替换冒号与点，去掉毫秒末尾 Z
  return iso.replace(/[:.]/g, '-').replace(/Z$/, '')
}

/** 写出报告文件和 latest.json，返回两个路径。 */
export function writeRealEvalReport(report: RealEvalReport, outputDir: string): WrittenRealEvalReport {
  // 确保输出目录存在
  mkdirSync(outputDir, { recursive: true })
  // 构造带时间戳的报告文件名（加入报告 ID 前 8 位避免同秒冲突）
  const fileName = `${REAL_EVAL_REPORT_FILE_PREFIX}${timestampForFile(report.generatedAt)}-${report.id.slice(0, 8)}.json`
  // 独立报告路径
  const reportPath = join(outputDir, fileName)
  // 最近报告路径
  const latestPath = join(outputDir, REAL_EVAL_LATEST_FILE_NAME)
  // 序列化报告
  const content = `${JSON.stringify(report, null, 2)}\n`
  // 写入独立报告
  writeFileSync(reportPath, content, 'utf8')
  // 更新 latest.json
  writeFileSync(latestPath, content, 'utf8')
  // 返回路径
  return { reportPath, latestPath }
}

/** 读取并校验一份报告 JSON 文件，失败时抛出可读错误。 */
export function readRealEvalReport(filePath: string): RealEvalReport {
  // 文件必须存在
  if (!existsSync(filePath)) throw new Error(`报告文件不存在：${filePath}`)
  // 读取文本
  const text = readFileSync(filePath, 'utf8')
  // 解析 JSON
  let parsed: unknown
  try {
    // 解析
    parsed = JSON.parse(text) as unknown
  } catch (error) {
    // 解析失败给出明确提示
    throw new Error(`报告文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  // 结构校验
  if (!isRealEvalReport(parsed)) throw new Error(`报告文件结构不合法：${filePath}`)
  // 返回报告
  return parsed
}

/** 原子写入基线报告（先写临时文件再重命名，避免写一半留下坏基线）。 */
export function writeRealEvalBaseline(report: RealEvalReport, baselinePath: string): void {
  // 确保基线目录存在
  mkdirSync(dirname(baselinePath), { recursive: true })
  // 临时文件路径
  const tempPath = `${baselinePath}.tmp-${process.pid}-${Date.now()}`
  // 写入临时文件
  writeFileSync(tempPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  // 原子替换目标基线
  renameSync(tempPath, baselinePath)
}