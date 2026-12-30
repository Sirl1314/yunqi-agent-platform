/**
 * 阶段 16E 真实评测基线比较：
 * - 对比当前报告与基线报告的得分、通过率、分类得分与任务级回归；
 * - 套件版本不同或结构异常时标记不可比并让 CI 门禁失败；
 * - 不使用模型判断，完全基于 JSON 报告的确定性比较。
 */
import type {
  RealEvalBaselineCompareOptions,
  RealEvalBaselineComparison,
  RealEvalCategory,
  RealEvalReport
} from '../../shared/agent-real-eval'
import { REAL_EVAL_ALLOWED_SCORE_DROP } from '../../shared/agent-real-eval'

/** 四舍五入到一位小数，避免浮点误差影响报告展示。 */
function round1(value: number): number {
  // 保留一位小数
  return Math.round(value * 10) / 10
}

/** 比较当前报告与基线报告，返回 CI 门禁结论。 */
export function compareRealEvalBaseline(
  current: RealEvalReport,
  baseline: RealEvalReport | null | undefined,
  options: RealEvalBaselineCompareOptions = {}
): RealEvalBaselineComparison {
  // 没有基线时跳过对比，不阻断当前运行
  if (!baseline) {
    return {
      hasBaseline: false,
      comparable: true,
      currentScore: current.score,
      regressions: [],
      improvements: [],
      categoryDeltas: [],
      passed: true,
      notes: ['未提供基线报告，已跳过基线对比']
    }
  }
  // 套件版本不一致时不可比，直接判门禁失败
  if (!baseline || baseline.suiteVersion !== current.suiteVersion) {
    return {
      hasBaseline: true,
      comparable: false,
      baselineGeneratedAt: baseline?.generatedAt,
      baselineScore: baseline?.score,
      currentScore: current.score,
      regressions: [],
      improvements: [],
      categoryDeltas: [],
      passed: false,
      notes: [
        `套件版本不一致：当前 ${current.suiteVersion}，基线 ${baseline?.suiteVersion ?? '未知'}，请重新生成基线`
      ]
    }
  }
  // 阶段 40：数据集版本不一致时不可比（任务内容已变，分数差异无法归因）
  if (
    typeof current.datasetVersion === 'string' &&
    typeof baseline.datasetVersion === 'string' &&
    current.datasetVersion !== baseline.datasetVersion
  ) {
    return {
      hasBaseline: true,
      comparable: false,
      baselineGeneratedAt: baseline.generatedAt,
      baselineScore: baseline.score,
      currentScore: current.score,
      regressions: [],
      improvements: [],
      categoryDeltas: [],
      passed: false,
      datasetVersion: current.datasetVersion,
      baselineDatasetVersion: baseline.datasetVersion,
      notes: [
        `数据集版本不一致：当前 ${current.datasetVersion}，基线 ${baseline.datasetVersion}，请重新生成基线`
      ]
    }
  }
  // 允许的分数下降值
  const allowedDrop = options.allowedScoreDrop ?? REAL_EVAL_ALLOWED_SCORE_DROP
  // 允许的回归任务数
  const allowedRegressions = options.allowedRegressions ?? 0
  // 阶段 40：允许的 pass^k 下降值（默认不允许下降）
  const allowedPassAllDrop = options.allowedPassAllRateDrop ?? 0
  // 基线任务结果索引
  const baselineItems = new Map(baseline.items.map((item) => [item.id, item]))
  // 当前任务结果索引
  const currentItems = new Map(current.items.map((item) => [item.id, item]))
  // 从通过变为失败的任务
  const regressions: string[] = []
  // 从失败变为通过的任务
  const improvements: string[] = []
  // 仅出现在当前报告的新任务
  const addedTasks: string[] = []
  // 仅出现在基线但本次未运行的任务
  const removedTasks: string[] = []
  // 逐条对比当前任务
  for (const item of current.items) {
    // 基线中缺失的任务视为新增
    const baselineItem = baselineItems.get(item.id)
    if (!baselineItem) {
      addedTasks.push(item.id)
      continue
    }
    // 通过 -> 失败记为回归
    if (baselineItem.passed && !item.passed) regressions.push(item.id)
    // 失败 -> 通过记为改进
    if (!baselineItem.passed && item.passed) improvements.push(item.id)
  }
  // 检查基线中是否有本次未运行的任务
  for (const item of baseline.items) {
    if (!currentItems.has(item.id)) removedTasks.push(item.id)
  }
  // 基线分类得分映射
  const baselineCategoryMap = new Map<RealEvalCategory, number>(baseline.categories.map((item) => [item.category, item.score]))
  // 逐分类计算分差
  const categoryDeltas = current.categories.map((item) => ({
    category: item.category,
    label: item.label,
    delta: round1(item.score - (baselineCategoryMap.get(item.category) ?? 0))
  }))
  // 分数变化
  const scoreDelta = round1(current.score - baseline.score)
  // 通过率变化
  const passRateDelta = round1((current.passRate - baseline.passRate) * 100) / 100
  // 阶段 40：基线 pass^k（旧报告没有该字段时回退到 passRate）
  const baselinePassAllRate =
    typeof baseline.passAllRate === 'number' ? baseline.passAllRate : baseline.passRate
  // 阶段 40：pass^k 变化
  const passAllRateDelta = round1((current.passAllRate - baselinePassAllRate) * 100) / 100
  // 门禁说明
  const notes: string[] = []
  // 分数下降超过允许值
  if (scoreDelta < -allowedDrop) notes.push(`总分下降 ${Math.abs(scoreDelta)} 分，超过允许下降 ${allowedDrop} 分`)
  // 阶段 40：pass^k 下降超过允许值（可靠性退化）
  if (passAllRateDelta < -allowedPassAllDrop - 0.0001) {
    notes.push(
      `可靠性下降：pass^k 从 ${baselinePassAllRate} 降至 ${current.passAllRate}，超过允许下降 ${allowedPassAllDrop}`
    )
  }
  // 回归任务超过允许数量
  if (regressions.length > allowedRegressions) notes.push(`新增 ${regressions.length} 条回归任务：${regressions.join('、')}`)
  // 记录新增与缺失任务，提示可比性风险
  if (addedTasks.length > 0) notes.push(`基线中不存在的新任务：${addedTasks.join('、')}`)
  if (removedTasks.length > 0) notes.push(`本次未运行的基线任务：${removedTasks.join('、')}`)
  // 任务集合不一致时不算完全可比（但保留分数比较结果）
  const comparable = addedTasks.length === 0 && removedTasks.length === 0
  // 门禁需要任务集合可比且无明显退化
  const failedPrefixes = ['总分下降', '新增', '可靠性下降']
  const passed =
    comparable && notes.every((note) => !failedPrefixes.some((prefix) => note.startsWith(prefix)))
  return {
    hasBaseline: true,
    comparable,
    baselineGeneratedAt: baseline.generatedAt,
    baselineScore: baseline.score,
    currentScore: current.score,
    scoreDelta,
    passRateDelta,
    // 阶段 40：pass^k 基线与变化
    baselinePassAllRate,
    passAllRateDelta,
    // 阶段 40：数据集版本
    datasetVersion: current.datasetVersion,
    baselineDatasetVersion: baseline.datasetVersion,
    regressions,
    improvements,
    categoryDeltas,
    passed,
    notes: notes.length > 0 ? notes : ['与基线相比无退化']
  }
}