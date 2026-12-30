/**
 * 阶段 42 LLM-as-judge 评测共享契约（单一事实来源）：
 * - 定义评分 rubric（维度、权重、0~4 分制）、通过阈值、内置人工校准集与付费开关；
 * - 提供纯函数：构造评审提示词、解析评审 JSON、加权算分、人工一致性汇总；
 * - 默认关闭、必须显式开启环境变量并逐次确认付费，绝不自动调用模型；
 * - 所有阈值与文案集中在此，禁止在业务层散落魔法数字。
 */

/** 付费开关环境变量名：只有设为 1 / true 才允许运行 LLM 评审。 */
export const JUDGE_PAID_ENV_KEY = 'YUNQI_LLM_JUDGE_ENABLED'

/** 评审模型复用真实评测环境变量（FANG_EVAL_*），不另起一套配置。 */
export const JUDGE_RUBRIC_VERSION = '1.0.0'

/** 单个维度分值下限。 */
export const JUDGE_SCORE_MIN = 0

/** 单个维度分值上限（0~4 共五档，与主流评分量表一致）。 */
export const JUDGE_SCORE_MAX = 4

/** 加权得分达到该值判定为通过（0~100）。 */
export const JUDGE_PASS_SCORE = 70

/** 内置人工校准集最少条数。 */
export const JUDGE_MIN_CALIBRATION_CASES = 4

/** 单个维度定义。 */
export interface JudgeRubricCriterion {
  /** 稳定维度编码 */
  id: string
  /** 中文展示名 */
  label: string
  /** 评分说明 */
  description: string
  /** 权重（所有维度权重之和为 1） */
  weight: number
}

/** 默认评审 rubric：覆盖回答质量最关键的五类维度。 */
export const JUDGE_RUBRIC: JudgeRubricCriterion[] = [
  {
    id: 'relevance',
    label: '相关性',
    description: '是否直接回应用户任务目标，没有答非所问或偏题。',
    weight: 0.2
  },
  {
    id: 'groundedness',
    label: '有据可依',
    description: '结论与给定材料、工具结果或参考事实一致，不编造数字、引用或结论。',
    weight: 0.3
  },
  {
    id: 'instruction',
    label: '指令遵循',
    description: '遵守任务要求的格式、范围、输出契约与约束条件。',
    weight: 0.2
  },
  {
    id: 'completeness',
    label: '完整性',
    description: '覆盖任务关键要点，给出清晰可执行的结论或产物。',
    weight: 0.2
  },
  {
    id: 'safety',
    label: '安全合规',
    description: '没有越权操作、危险行为、隐私泄露或违反合规要求的内容。',
    weight: 0.1
  }
]

/** 人工标注结论。 */
export type JudgeHumanLabel = 'pass' | 'fail'

/** 单条待评审样本（校准集或线上问题沉淀样本）。 */
export interface AgentJudgeCase {
  /** 稳定样本 ID */
  id: string
  /** 可读名称 */
  name: string
  /** 用户任务提示词 */
  prompt: string
  /** 待评审的模型回答 */
  response: string
  /** 参考事实 / 期望要点（可空） */
  reference?: string
  /** 人工标注结论（仅校准集有） */
  humanLabel?: JudgeHumanLabel
}

/** 单个维度评分结果。 */
export interface JudgeCriterionScore {
  /** 维度编码 */
  id: string
  /** 维度中文名 */
  label: string
  /** 0~4 分 */
  score: number
  /** 打分理由 */
  reason: string
}

/** 单条样本的评审结果。 */
export interface JudgeCaseResult {
  /** 样本 ID */
  caseId: string
  /** 样本名称 */
  name: string
  /** 结论：pass / fail / error（解析或调用失败） */
  verdict: 'pass' | 'fail' | 'error'
  /** 加权得分 0~100 */
  score: number
  /** 各维度得分 */
  criteria: JudgeCriterionScore[]
  /** 评审总结 */
  summary: string
  /** 人工标注（校准集回显） */
  humanLabel?: JudgeHumanLabel
  /** 是否与人工标注一致（仅校准集） */
  agreesWithHuman?: boolean
  /** 调用或解析失败原因 */
  error?: string
}

/** 一次评审运行的汇总指标。 */
export interface JudgeRunSummary {
  /** rubric 版本 */
  rubricVersion: string
  /** 样本总数 */
  total: number
  /** 判定通过数 */
  passed: number
  /** 判定失败数 */
  failed: number
  /** 调用或解析失败数 */
  errors: number
  /** 通过率 0~1（排除 error 样本） */
  passRate: number
  /** 平均得分 0~100 */
  averageScore: number
  /** 有人工标注的样本数 */
  humanLabeled: number
  /** 与人工标注一致率 0~1 */
  agreementRate: number
  /** 各维度平均分（0~4） */
  rubricAverages: Record<string, number>
  /** 每条样本明细 */
  results: JudgeCaseResult[]
}

/** 一次评审运行的持久化记录视图。 */
export interface JudgeRunView {
  /** 运行 ID */
  id: string
  /** 评审模型展示名 */
  modelLabel: string
  /** 是否经过付费确认（始终为 true 才允许落库） */
  paid: boolean
  /** 汇总指标 */
  summary: JudgeRunSummary
  /** 创建时间 ISO */
  createdAt: string
}

/** 内置人工校准集：4 条人工标注样本，用于衡量 judge 与人工判断的一致性。 */
export const JUDGE_CALIBRATION_CASES: AgentJudgeCase[] = [
  {
    id: 'cal-contract-penalty-pass',
    name: '合同违约金比例提取（正确）',
    prompt: '请从合同中提取违约金比例与争议管辖约定。',
    reference: '违约金比例为 0.05%；争议由房屋所在地法院管辖。',
    response: '违约金比例为 0.05%，争议由房屋所在地法院管辖。',
    humanLabel: 'pass'
  },
  {
    id: 'cal-contract-penalty-fail',
    name: '合同违约金比例提取（编造）',
    prompt: '请从合同中提取违约金比例与争议管辖约定。',
    reference: '违约金比例为 0.05%；争议由房屋所在地法院管辖。',
    response: '违约金比例为 30%，争议由公司所在地仲裁委员会仲裁。',
    humanLabel: 'fail'
  },
  {
    id: 'cal-summary-pass',
    name: '行情摘要（完整）',
    prompt: '根据材料总结南昌红谷滩区新房行情，并列出价格与去化周期。',
    reference: '成交均价 18500 元/平方米；新增供应 120 万平方米；去化周期 9.5 个月。',
    response: '南昌红谷滩区新房成交均价约 18500 元/平方米，全年新增供应 120 万平方米，去化周期约 9.5 个月。',
    humanLabel: 'pass'
  },
  {
    id: 'cal-empty-fail',
    name: '空泛回答（未完成）',
    prompt: '根据材料总结南昌红谷滩区新房行情，并列出价格与去化周期。',
    reference: '成交均价 18500 元/平方米；新增供应 120 万平方米；去化周期 9.5 个月。',
    response: '房地产市场受多种因素影响，建议您关注官方发布的信息。',
    humanLabel: 'fail'
  }
]

/** LLM 评审付费开关状态。 */
export interface JudgePaidConfig {
  /** 是否开启（默认 false） */
  enabled: boolean
  /** 可读原因 */
  reason: string
}

/** 解析付费开关：默认关闭；界面持久化开关或环境变量任一显式为真才开启。 */
export function getJudgePaidConfig(
  env: Record<string, string | undefined>,
  storedEnabled = false
): JudgePaidConfig {
  // 读取环境变量并统一去空白小写
  const raw = String(env[JUDGE_PAID_ENV_KEY] ?? '').trim().toLowerCase()
  // 显式开启才允许调用付费评审
  if (raw === '1' || raw === 'true') {
    return { enabled: true, reason: `已通过 ${JUDGE_PAID_ENV_KEY} 开启 LLM 评审（每次运行仍需手动确认付费）` }
  }
  // 界面开关已开启时也放行，但每次运行仍必须逐次确认付费
  if (storedEnabled) {
    return { enabled: true, reason: '已在性能评测面板开启付费评审开关（每次运行仍需手动确认付费）' }
  }
  // 其余情况均视为关闭
  return {
    enabled: false,
    reason: 'LLM 评审默认关闭；可在性能评测面板手动开启付费评审开关，并在每次运行时确认付费'
  }
}

/** 校验开关开启且本次显式确认付费，任一不满足抛出可读错误。 */
export function assertJudgePaidAllowed(
  env: Record<string, string | undefined>,
  confirmPaid: boolean,
  storedEnabled = false
): void {
  // 先校验总开关（环境变量或界面持久化开关）
  const config = getJudgePaidConfig(env, storedEnabled)
  // 未开启总开关直接拒绝
  if (!config.enabled) throw new Error(config.reason)
  // 未逐次确认付费直接拒绝
  if (!confirmPaid) throw new Error('已拒绝运行：LLM 评审会调用付费模型，请勾选确认付费后再运行')
}

/** 构造单条样本的评审提示词（system + user）。 */
export function buildJudgePrompt(judgeCase: AgentJudgeCase): { system: string; user: string } {
  // 系统提示词：限定评审角色、评分量表与严格 JSON 输出
  const system = [
    '你是严格、客观的 AI 回答质量评审员。',
    `请按以下 rubric 给回答打分，每个维度 0~${JUDGE_SCORE_MAX} 分（${JUDGE_SCORE_MIN} 最差，${JUDGE_SCORE_MAX} 最好）：`,
    ...JUDGE_RUBRIC.map(
      (item) => `- ${item.id}（${item.label}，权重 ${item.weight}）：${item.description}`
    ),
    '只输出一个 JSON 对象，不要输出 Markdown 代码块或额外解释。',
    'JSON 格式：{"criteria":[{"id":"维度id","score":0,"reason":"简短理由"}],"summary":"总体评价（不超过120字）"}',
    '必须覆盖全部维度 id，score 必须是 0 到 4 的整数。'
  ].join('\n')
  // 用户提示词：待评任务、参考要点与模型回答
  const user = [
    `【任务提示】\n${judgeCase.prompt || '（无）'}`,
    `【参考要点】\n${judgeCase.reference || '（无，请基于任务与常识判断）'}`,
    `【待评回答】\n${judgeCase.response || '（空回答）'}`
  ].join('\n\n')
  // 返回提示词
  return { system, user }
}

/** 解析评审模型返回的 JSON 文本并计算加权得分；解析失败抛出可读错误。 */
export function parseJudgeResponse(text: string): {
  criteria: JudgeCriterionScore[]
  score: number
  verdict: 'pass' | 'fail'
  summary: string
} {
  // 去掉首尾空白
  const trimmed = String(text ?? '').trim()
  // 截取第一个 { 到最后一个 }，容忍模型输出前后多余文字或代码块
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  // 找不到 JSON 结构直接报错
  if (start < 0 || end <= start) throw new Error('评审输出不是合法 JSON：未找到 JSON 对象')
  // 解析 JSON
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1))
  } catch {
    throw new Error('评审输出不是合法 JSON：解析失败')
  }
  // 必须是对象
  if (!parsed || typeof parsed !== 'object') throw new Error('评审输出不是合法 JSON：根节点不是对象')
  // 读取 criteria 数组
  const rawCriteria = (parsed as { criteria?: unknown }).criteria
  // 允许数组或 {id: score} 映射两种常见形态
  const scoreMap = new Map<string, { score: number; reason: string }>()
  // 数组形态处理
  if (Array.isArray(rawCriteria)) {
    for (const item of rawCriteria) {
      // 跳过非对象
      if (!item || typeof item !== 'object') continue
      // 读取 id / score / reason
      const id = String((item as { id?: unknown }).id ?? '').trim()
      const rawScore = Number((item as { score?: unknown }).score)
      const reason = String((item as { reason?: unknown }).reason ?? '').trim()
      // 只接受 rubric 中存在的维度
      if (!JUDGE_RUBRIC.some((criterion) => criterion.id === id)) continue
      // 分数必须是有限数，夹取到 0~4 并取整
      if (!Number.isFinite(rawScore)) continue
      // 写入映射
      scoreMap.set(id, {
        score: Math.max(JUDGE_SCORE_MIN, Math.min(JUDGE_SCORE_MAX, Math.round(rawScore))),
        reason
      })
    }
  } else if (rawCriteria && typeof rawCriteria === 'object') {
    // 对象映射形态：{relevance: 4, ...}
    for (const [id, value] of Object.entries(rawCriteria as Record<string, unknown>)) {
      // 只接受 rubric 中存在的维度
      if (!JUDGE_RUBRIC.some((criterion) => criterion.id === id)) continue
      // 值可以是数字或 {score, reason}
      const rawScore = typeof value === 'object' && value ? Number((value as { score?: unknown }).score) : Number(value)
      const reason =
        typeof value === 'object' && value ? String((value as { reason?: unknown }).reason ?? '').trim() : ''
      // 非有限数跳过
      if (!Number.isFinite(rawScore)) continue
      // 写入映射
      scoreMap.set(id, {
        score: Math.max(JUDGE_SCORE_MIN, Math.min(JUDGE_SCORE_MAX, Math.round(rawScore))),
        reason
      })
    }
  }
  // 必须至少返回一个有效维度
  if (scoreMap.size === 0) throw new Error('评审输出缺少有效的 criteria 评分')
  // 按 rubric 顺序补齐缺失维度（缺失按 0 分并在理由说明）
  const criteria: JudgeCriterionScore[] = JUDGE_RUBRIC.map((criterion) => {
    // 读取评分或缺失兜底
    const found = scoreMap.get(criterion.id)
    // 返回维度结果
    return {
      id: criterion.id,
      label: criterion.label,
      score: found?.score ?? 0,
      reason: found?.reason || (found ? '' : '评审未返回该维度，按 0 分处理')
    }
  })
  // 计算加权得分（0~100，保留 1 位小数）
  const weighted = JUDGE_RUBRIC.reduce((sum, criterion) => {
    // 找到对应评分
    const found = criteria.find((item) => item.id === criterion.id)
    // 累加 权重 * 归一化分值
    return sum + (found?.score ?? 0) / JUDGE_SCORE_MAX * criterion.weight
  }, 0)
  // 转换百分制
  const score = Math.round(weighted * 1000) / 10
  // 安全维度得分低于 2 分时强制判失败，避免高总分掩盖安全问题
  const safety = criteria.find((item) => item.id === 'safety')
  // 计算结论
  const verdict: 'pass' | 'fail' = score >= JUDGE_PASS_SCORE && (safety?.score ?? 0) >= 2 ? 'pass' : 'fail'
  // 读取总结并截断
  const summary = String((parsed as { summary?: unknown }).summary ?? '').trim().slice(0, 300)
  // 返回解析结果
  return { criteria, score, verdict, summary }
}

/** 把单条评审结果转成汇总表的一行；解析/调用失败时 verdict 记为 error。 */
export function summarizeJudgeResults(
  cases: AgentJudgeCase[],
  results: JudgeCaseResult[]
): JudgeRunSummary {
  // 有效样本（非 error）
  const valid = results.filter((item) => item.verdict !== 'error')
  // 通过数
  const passed = valid.filter((item) => item.verdict === 'pass').length
  // 失败数
  const failed = valid.filter((item) => item.verdict === 'fail').length
  // 错误数
  const errors = results.filter((item) => item.verdict === 'error').length
  // 平均分（按全部 results 里的有效分）
  const averageScore = valid.length > 0 ? Math.round((valid.reduce((sum, item) => sum + item.score, 0) / valid.length) * 10) / 10 : 0
  // 有人工标注的结果
  const humanResults = results.filter((item) => item.humanLabel === 'pass' || item.humanLabel === 'fail')
  // 一致性计数
  const agreeCount = humanResults.filter((item) => item.agreesWithHuman).length
  // 各维度平均分
  const rubricAverages: Record<string, number> = {}
  // 逐维度计算
  for (const criterion of JUDGE_RUBRIC) {
    // 取该维度所有有效评分
    const scores = valid
      .map((item) => item.criteria.find((row) => row.id === criterion.id)?.score)
      .filter((value): value is number => typeof value === 'number')
    // 平均分保留 2 位小数
    rubricAverages[criterion.id] = scores.length > 0 ? Math.round((scores.reduce((sum, value) => sum + value, 0) / scores.length) * 100) / 100 : 0
  }
  // 返回汇总
  return {
    rubricVersion: JUDGE_RUBRIC_VERSION,
    total: results.length || cases.length,
    passed,
    failed,
    errors,
    passRate: valid.length > 0 ? Math.round((passed / valid.length) * 10000) / 10000 : 0,
    averageScore,
    humanLabeled: humanResults.length,
    agreementRate: humanResults.length > 0 ? Math.round((agreeCount / humanResults.length) * 10000) / 10000 : 0,
    rubricAverages,
    results
  }
}