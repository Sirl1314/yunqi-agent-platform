/**
 * 固定回归集数据契约（阶段 15B，单一事实来源）：
 * - 主进程运行回归集与渲染层展示共用这里的报告类型；
 * - 回归集不调用真实模型与外部网络，只验证 Harness、工具链与存储契约；
 * - 回归集分数与生产遥测综合分分开展示，避免混为一个口径。
 */

/** 单条回归任务结果。 */
export interface AgentRegressionItemResult {
  // 任务稳定标识
  id: string
  // 任务展示名称
  name: string
  // 任务分类（文档/上下文/权限/恢复等）
  category: string
  // 任务说明
  description: string
  // 是否通过
  passed: boolean
  // 结果说明或失败原因
  detail: string
  // 单条耗时毫秒
  durationMs: number
}

/** 一次完整回归运行报告。 */
export interface AgentRegressionReport {
  // 报告 ID
  id: string
  // 生成时间 ISO
  generatedAt: string
  // 任务总数
  total: number
  // 通过数
  passed: number
  // 失败数
  failed: number
  // 通过率 0~1
  passRate: number
  // 百分制得分（通过率 * 100 四舍五入）
  score: number
  // 整体耗时毫秒
  durationMs: number
  // 是否全部通过
  allPassed: boolean
  // 各任务明细
  items: AgentRegressionItemResult[]
}

/** 最近两次回归报告状态。 */
export interface AgentRegressionState {
  // 最近一次报告；从未运行时为 null
  latest: AgentRegressionReport | null
  // 上一次报告；用于展示最近一次对比
  previous: AgentRegressionReport | null
}

/** 回归集整体最低通过分（产品验收门槛）。 */
export const AGENT_REGRESSION_PASS_SCORE = 90