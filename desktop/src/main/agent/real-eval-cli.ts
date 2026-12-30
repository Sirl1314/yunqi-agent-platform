/**
 * 阶段 16E 真实模型任务集 CLI 入口：
 * - 只有显式 --confirm-paid 才会创建真实模型适配器并产生费用；缺省直接拒绝；
 * - 运行前先校验模型环境变量与基线文件，避免参数错误时白跑付费任务；
 * - 运行后写出 JSON 报告、更新基线（可选），并在存在回归或通过率不达标时返回非零退出码；
 * - 所有路径来自命令行参数或共享常量，不写死模型名、密钥或用户目录。
 */
import { join, resolve } from 'node:path'
import type { RealEvalAgentAdapter, RealEvalReport } from '../../shared/agent-real-eval'
import { REAL_EVAL_DEFAULT_OUTPUT_DIR, REAL_EVAL_MIN_PASS_RATE } from '../../shared/agent-real-eval'
import { createAiSdkRealEvalAdapter } from './real-eval-adapter'
import type { RealEvalCliModelConfig } from './real-eval-cli-config'
import {
  getRealEvalCliHelpText,
  preflightRealEvalCli
} from './real-eval-cli-config'
import { readRealEvalReport, writeRealEvalBaseline, writeRealEvalReport } from './real-eval-report'
import { runRealEvalSuite } from './real-eval-suite'
import { createRealEvalRunRoot } from './real-eval-workspace'
import { REAL_EVAL_TASKS } from './real-eval-tasks'

/** CLI 依赖注入选项（便于离线测试参数校验，不触发真实模型）。 */
export interface RealEvalCliDependencies {
  // 自定义适配器工厂（测试用；生产使用 AI SDK 适配器）
  createAdapter?: (config: RealEvalCliModelConfig) => RealEvalAgentAdapter
  // 输出函数（默认写 stdout）
  writeOutput?: (text: string) => void
}

/** 默认输出到控制台。 */
function defaultWriteOutput(text: string): void {
  // 写到标准输出
  process.stdout.write(text)
}

/** 格式化毫秒耗时。 */
function formatDuration(ms: number): string {
  // 毫秒级直接显示
  if (ms < 1000) return `${Math.round(ms)}ms`
  // 秒级保留一位小数
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  // 分钟级
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`
}

/** 打印运行摘要与失败任务详情。 */
function formatReportSummary(report: RealEvalReport): string {
  // 输出行列表
  const lines: string[] = []
  // 汇总行
  lines.push('')
  lines.push('=== 真实模型任务集评测结果 ===')
  lines.push(
    `模型：${report.model.label}（${report.model.modelId}）  版本：${report.suiteVersion}  数据集：${report.datasetVersion ?? '—'}  任务数：${report.total}  试验：${report.trials ?? 1} 次/任务`
  )
  lines.push(
    `严格通过：${report.passed}/${report.total}  pass^k：${((report.passAllRate ?? report.passRate) * 100).toFixed(1)}%  pass@k：${((report.passAtLeastOnceRate ?? report.passRate) * 100).toFixed(1)}%  单次通过率：${(report.passRate * 100).toFixed(1)}%  总分：${report.score}  总耗时：${formatDuration(report.durationMs)}`
  )
  lines.push(
    `Token：总 ${report.totalTokens}（输入 ${report.promptTokens} / 输出 ${report.completionTokens}）  平均耗时：${formatDuration(report.avgDurationMs)}  P95：${formatDuration(report.p95DurationMs)}  轨迹违反：${report.trajectoryViolationCount ?? 0}`
  )
  // 分类汇总
  lines.push('')
  lines.push('分类汇总：')
  for (const category of report.categories) {
    lines.push(
      `  - ${category.label}：${category.passed}/${category.total} 通过，得分 ${category.score}，通过率 ${(category.passRate * 100).toFixed(1)}%`
    )
  }
  // 失败任务
  const failedItems = report.items.filter((item) => !item.passed)
  if (failedItems.length > 0) {
    lines.push('')
    lines.push('未通过任务：')
    for (const item of failedItems) {
      lines.push(`  - [${item.id}] ${item.name}：${item.detail}`)
    }
  }
  // 基线对比结论
  lines.push('')
  lines.push('基线对比：')
  if (!report.baseline.hasBaseline) {
    lines.push('  - 未提供基线，跳过对比')
  } else {
    lines.push(
      `  - ${report.baseline.passed ? '通过' : '未通过'}：当前 ${report.baseline.currentScore} / 基线 ${report.baseline.baselineScore ?? '—'}，分差 ${report.baseline.scoreDelta ?? 0}`
    )
    if (report.baseline.regressions.length > 0) lines.push(`  - 回归任务：${report.baseline.regressions.join('、')}`)
    if (report.baseline.improvements.length > 0) lines.push(`  - 改进任务：${report.baseline.improvements.join('、')}`)
    for (const note of report.baseline.notes) lines.push(`  - ${note}`)
  }
  // 返回完整文本
  return `${lines.join('\n')}\n`
}

/** 运行真实评测 CLI，返回进程退出码（0 成功；1 运行或门禁失败；2 参数/确认/配置错误）。 */
export async function runRealEvalCli(
  argv: string[],
  env: Record<string, string | undefined>,
  dependencies: RealEvalCliDependencies = {}
): Promise<number> {
  // 输出函数
  const writeOutput = dependencies.writeOutput ?? defaultWriteOutput
  // 统一预检：参数、付费确认与模型环境变量任一不通过都不会创建适配器
  const preflight = preflightRealEvalCli(argv, env)
  // 未通过时直接输出预检信息并返回对应退出码
  if (!preflight.ok) {
    writeOutput(preflight.message)
    return preflight.exitCode
  }
  // 取出预检后的选项与模型配置
  const { options, modelConfig } = preflight
  // 报告输出目录
  const outputDir = resolve(options.outputDir ?? join(process.cwd(), REAL_EVAL_DEFAULT_OUTPUT_DIR))
  // 基线文件（先读取校验，避免白跑付费任务）
  let baselineReport: RealEvalReport | null = null
  if (options.baselinePath) {
    try {
      baselineReport = readRealEvalReport(resolve(options.baselinePath))
    } catch (error) {
      writeOutput(`基线文件错误：${error instanceof Error ? error.message : String(error)}\n`)
      return 2
    }
  }
  // 校验任务过滤 ID，避免发出付费调用后才发现拼错
  if (options.taskIds.length > 0) {
    // 全部任务 ID 集合
    const knownIds = new Set(REAL_EVAL_TASKS.map((task) => task.id))
    // 找出未知 ID
    const unknownIds = options.taskIds.filter((id) => !knownIds.has(id))
    // 有未知 ID 直接退出
    if (unknownIds.length > 0) {
      writeOutput(`未知任务 ID：${unknownIds.join('、')}\n`)
      return 2
    }
  }
  // 保留模式创建可见的临时目录
  const workspaceRunRoot = options.keepWorkspaces ? createRealEvalRunRoot() : undefined
  // 运行前说明，提醒会产生费用
  writeOutput(
    `即将调用真实模型运行 ${options.taskIds.length > 0 ? `${options.taskIds.length} 条指定任务` : `${REAL_EVAL_TASKS.length} 条任务`}：${modelConfig.modelInfo.label}（${modelConfig.modelInfo.modelId}）\n报告目录：${outputDir}\n基线：${options.baselinePath ? resolve(options.baselinePath) : '未提供'}\n`
  )
  // 创建真实模型适配器
  const adapter =
    dependencies.createAdapter?.(modelConfig) ??
    createAiSdkRealEvalAdapter({ clientConfig: modelConfig.clientConfig, effort: modelConfig.effort })
  // 运行任务集
  let report: RealEvalReport
  try {
    report = await runRealEvalSuite({
      adapter,
      model: modelConfig.modelInfo,
      taskIds: options.taskIds,
      // 阶段 40：把 --trials 传入运行器（默认 1 次）
      trials: options.trials,
      keepWorkspaces: options.keepWorkspaces,
      workspaceRunRoot,
      baselineReport,
      onItemComplete: (item, index, total) => {
        // 实时输出每条任务结果
        writeOutput(
          `[${index}/${total}] ${item.passed ? '通过' : '失败'} ${item.id}（${item.trials > 1 ? `试验 ${item.passedTrials}/${item.trials}，` : ''}${item.score} 分，${formatDuration(item.durationMs)}${item.attempts > 1 ? `，续跑 ${item.attempts} 次` : ''}）\n`
        )
      }
    })
  } catch (error) {
    writeOutput(`运行失败：${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
  // 写出报告
  try {
    const written = writeRealEvalReport(report, outputDir)
    // 可选写入基线
    if (options.writeBaselinePath) writeRealEvalBaseline(report, resolve(options.writeBaselinePath))
    // 输出摘要
    writeOutput(formatReportSummary(report))
    writeOutput(`报告文件：${written.reportPath}\n最近报告：${written.latestPath}\n`)
    if (options.writeBaselinePath) writeOutput(`基线文件：${resolve(options.writeBaselinePath)}\n`)
    if (workspaceRunRoot) writeOutput(`保留的隔离工作区：${workspaceRunRoot}\n`)
  } catch (error) {
    writeOutput(`写出报告失败：${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
  // 门禁：基线回归或通过率低于最低门槛返回非零
  if (!report.baseline.passed) return 1
  if (report.passRate < REAL_EVAL_MIN_PASS_RATE) return 1
  return 0
}