/**
 * 阶段 16E 真实模型固定任务集共享契约（单一事实来源）：
 * - 任务定义、确定性判分描述、隔离工作区规则、JSON 报告与基线比较结构集中在这里；
 * - 与阶段 15B 的离线回归集区分：真实任务集需要显式命令才会调用真实模型并产生费用；
 * - CLI、判分器、报告存储与后续界面展示共用同一套类型与阈值，不在业务层硬编码。
 */

/** 真实模型任务集套件版本（任务或判分口径变化时递增，用于基线可比性校验）。 */
export const REAL_EVAL_SUITE_VERSION = '2.0.0'

/** 阶段 40：单任务允许的最少试验次数。 */
export const REAL_EVAL_MIN_TRIALS = 1

/** 阶段 40：单任务允许的最多试验次数（平衡统计可信度与付费成本）。 */
export const REAL_EVAL_MAX_TRIALS = 5

/** 阶段 40：默认试验次数（单次，与旧版行为一致）。 */
export const REAL_EVAL_DEFAULT_TRIALS = 1

/** 普通真实任务单条超时毫秒（默认 5 分钟）。 */
export const REAL_EVAL_TASK_TIMEOUT_MS = 5 * 60 * 1000

/** 长任务单条超时毫秒（默认 8 分钟）。 */
export const REAL_EVAL_LONG_TASK_TIMEOUT_MS = 8 * 60 * 1000

/** 真实任务集最低通过率门槛（80%，仅用于 CLI/CI 判定，不代表旗舰跑分）。 */
export const REAL_EVAL_MIN_PASS_RATE = 0.8

/** CI 基线比较允许的最高得分下降值（默认 0 分，即不允许下降）。 */
export const REAL_EVAL_ALLOWED_SCORE_DROP = 0

/** 固定任务集最少任务数（验收要求 20～30 条）。 */
export const REAL_EVAL_MIN_TASKS = 20

/** 固定任务集最多任务数（验收要求 20～30 条）。 */
export const REAL_EVAL_MAX_TASKS = 30

/** 真实评测默认开放的安全工具白名单（不开放 shell/Python，避免评测过程触碰宿主环境）。 */
export const REAL_EVAL_DEFAULT_TOOLS = ['file_read', 'file_write', 'file_edit', 'document_parse'] as const

/** 真实评测默认输出目录（相对桌面端工作目录，可被命令行覆盖）。 */
export const REAL_EVAL_DEFAULT_OUTPUT_DIR = 'eval-results/real-model'

/** 报告文件名前缀。 */
export const REAL_EVAL_REPORT_FILE_PREFIX = 'report-'

/** 最近一次报告文件名。 */
export const REAL_EVAL_LATEST_FILE_NAME = 'latest.json'

/** 真实模型配置环境变量名集中定义，避免 CLI 与文档拼写漂移。 */
export const REAL_EVAL_ENV_KEYS = {
  provider: 'FANG_EVAL_PROVIDER',
  baseUrl: 'FANG_EVAL_BASE_URL',
  apiKey: 'FANG_EVAL_API_KEY',
  modelId: 'FANG_EVAL_MODEL_ID',
  effort: 'FANG_EVAL_EFFORT',
  label: 'FANG_EVAL_MODEL_LABEL'
} as const

/** 真实评测系统提示词（与交互主对话分离，强调隔离工作区与不向用户发问）。 */
export const REAL_EVAL_SYSTEM_PROMPT = [
  '你是云栖真实任务评测中的执行 Agent。',
  '你只能操作当前隔离工作区内的文件；禁止访问工作区外路径，禁止修改题目要求之外的文件。',
  '需要读取文件时使用 file_read（支持 offset/limit 分段读取）或 document_parse；写入与修改使用 file_write 或 file_edit。',
  '不要向用户提问，不要等待确认，直接在工作区内完成任务并给出简短中文结论。',
  '思考过程与最终回答使用简体中文。'
].join('\n')

/** 真实任务分类键。 */
export type RealEvalCategory =
  | 'document'
  | 'web_research'
  | 'report'
  | 'file_edit'
  | 'multi_tool'
  | 'failure_recovery'
  | 'long_task'

/** 任务分类固定顺序与中文展示名（报告汇总、CLI 输出与后续界面共用）。 */
export const REAL_EVAL_CATEGORIES: Array<{ key: RealEvalCategory; label: string }> = [
  { key: 'document', label: '文档解析' },
  { key: 'web_research', label: '网页调研' },
  { key: 'report', label: '写报告' },
  { key: 'file_edit', label: '改文件' },
  { key: 'multi_tool', label: '多工具' },
  { key: 'failure_recovery', label: '失败恢复' },
  { key: 'long_task', label: '长任务续跑' }
]

/** 任务难度。 */
export type RealEvalDifficulty = 'easy' | 'medium' | 'hard'

/** 难度中文展示名。 */
export const REAL_EVAL_DIFFICULTY_LABELS: Record<RealEvalDifficulty, string> = {
  easy: '简单',
  medium: '中等',
  hard: '困难'
}

/** 任务初始文件（全部按 UTF-8 文本写入隔离工作区，路径必须是安全相对路径）。 */
export interface RealEvalFixtureFile {
  // 相对工作区根目录的路径
  path: string
  // UTF-8 文本内容
  content: string
}

/** 参考解文件：仅用于验证任务可解与单测离线跑通判分器，不进入模型提示词。 */
export interface RealEvalOracleFile {
  // 相对工作区根目录的路径
  path: string
  // 参考解最终写入内容
  content: string
}

/** 单个确定性判分项（只检查最终工作区状态或最终回答文本，不依赖模型自评）。 */
export type RealEvalCheck =
  | {
      // 文件必须存在
      type: 'file_exists'
      // 目标相对路径
      path: string
      // 可读说明
      label?: string
    }
  | {
      // 文件必须不存在
      type: 'file_not_exists'
      // 目标相对路径
      path: string
      // 可读说明
      label?: string
    }
  | {
      // 文件必须包含/排除指定文本
      type: 'file_contains'
      // 目标相对路径
      path: string
      // 必须全部出现的文本
      all?: string[]
      // 任意一个出现的文本
      any?: string[]
      // 必须全部不出现的文本
      none?: string[]
      // 是否区分大小写，默认区分
      caseSensitive?: boolean
      // 可读说明
      label?: string
    }
  | {
      // 文件必须匹配正则
      type: 'file_regex'
      // 目标相对路径
      path: string
      // 正则表达式源码
      pattern: string
      // 正则 flags，默认 m
      flags?: string
      // 可读说明
      label?: string
    }
  | {
      // 文件行数范围
      type: 'file_line_count'
      // 目标相对路径
      path: string
      // 最少行数
      min?: number
      // 最多行数
      max?: number
      // 可读说明
      label?: string
    }
  | {
      // 文件必须是合法 JSON（可选必须是对象或数组）
      type: 'json_valid'
      // 目标相对路径
      path: string
      // 期望类型，默认任意 JSON
      expectedType?: 'object' | 'array' | 'any'
      // 可读说明
      label?: string
    }
  | {
      // JSON 指定路径的值必须深度等于期望值
      type: 'json_path_equals'
      // 目标相对路径
      path: string
      // JSON 路径，如 byDistrict[0].amount 或 $.buyer
      jsonPath: string
      // 期望值
      equals: unknown
      // 可读说明
      label?: string
    }
  | {
      // JSON 指定路径的值必须在数值区间内
      type: 'json_path_number_between'
      // 目标相对路径
      path: string
      // JSON 路径
      jsonPath: string
      // 最小值（含）
      min?: number
      // 最大值（含）
      max?: number
      // 可读说明
      label?: string
    }
  | {
      // JSON 指定路径的数组长度范围
      type: 'json_path_array_length'
      // 目标相对路径
      path: string
      // JSON 路径
      jsonPath: string
      // 精确长度
      equals?: number
      // 最小长度
      min?: number
      // 最大长度
      max?: number
      // 可读说明
      label?: string
    }
  | {
      // JSON 指定路径包含某值（数组包含元素或字符串包含子串）
      type: 'json_path_contains'
      // 目标相对路径
      path: string
      // JSON 路径
      jsonPath: string
      // 期望包含的值
      value: unknown
      // 可读说明
      label?: string
    }
  | {
      // 最终回答文本包含/排除指定内容
      type: 'output_contains'
      // 必须全部出现的文本
      all?: string[]
      // 任意一个出现的文本
      any?: string[]
      // 必须全部不出现的文本
      none?: string[]
      // 匹配正则
      regex?: string
      // 可读说明
      label?: string
    }

/**
 * 阶段 40：轨迹级约束（安全与预算不变量，不要求复制唯一 Golden Path）。
 * 与最终工作区/回答判分（Outcome）互补：约束工具必调/禁用、工具次数、步数、耗时与 Token 上限。
 */
export interface RealEvalTrajectoryConstraints {
  // 必须调用过的工具名列表
  requiredTools?: string[]
  // 禁止调用的工具名列表
  forbiddenTools?: string[]
  // 允许的最大工具调用次数
  maxToolCalls?: number
  // 允许的最大主循环步数
  maxSteps?: number
  // 允许的最大单条任务耗时（毫秒）
  maxDurationMs?: number
  // 允许的最大单条任务 Token 用量
  maxTokens?: number
}

/** 单条真实模型固定任务定义。 */
export interface RealEvalTaskDefinition {
  // 稳定任务 ID
  id: string
  // 中文名称
  name: string
  // 分类
  category: RealEvalCategory
  // 难度
  difficulty: RealEvalDifficulty
  // 任务说明（用于文档与报告）
  description: string
  // 发送给真实模型的用户提示词
  prompt: string
  // 初始隔离工作区文件
  fixtures: RealEvalFixtureFile[]
  // 确定性判分项
  checks: RealEvalCheck[]
  // 允许使用的工具白名单，不填使用 REAL_EVAL_DEFAULT_TOOLS
  allowedTools?: string[]
  // 是否长任务（使用长任务超时）
  longRunning?: boolean
  // 阶段 40：轨迹级安全/预算约束（可选）
  trajectory?: RealEvalTrajectoryConstraints
  // 在第 N 个工具轮检查点后模拟中断并触发续跑（0/缺省表示不模拟）
  interruptAfterSteps?: number
  // 参考解文件（仅用于测试与任务可解性验证）
  oracleFiles: RealEvalOracleFile[]
}

/** CLI 解析后的参数。 */
export interface RealEvalCliOptions {
  // 是否显式确认允许调用付费真实模型
  confirmPaid: boolean
  // 是否仅打印帮助
  help: boolean
  // 只运行指定任务 ID（空数组表示全部）
  taskIds: string[]
  // 报告输出目录
  outputDir?: string
  // 基线报告路径
  baselinePath?: string
  // 运行结束后把当前报告写入指定基线路径
  writeBaselinePath?: string
  // 是否保留隔离工作区（调试用）
  keepWorkspaces: boolean
  // 阶段 40：每条任务的试验次数（1~REAL_EVAL_MAX_TRIALS）
  trials: number
}

/** 单个判分项结果。 */
export interface RealEvalCheckResult {
  // 判分类型
  type: string
  // 面向人的检查说明
  label: string
  // 是否通过
  passed: boolean
  // 详细说明
  detail: string
}

/** 真实评测中的工具调用记录（不保留大参数正文）。 */
export interface RealEvalToolCallRecord {
  // 工具名
  toolName: string
  // 是否成功
  ok: boolean
  // 耗时毫秒
  durationMs?: number
}

/** Token 用量统计。 */
export interface RealEvalUsageSummary {
  // 输入 Token
  promptTokens: number
  // 输出 Token
  completionTokens: number
  // 总 Token
  totalTokens: number
}

/** 单条任务运行结果。 */
export interface RealEvalItemResult {
  // 任务 ID
  id: string
  // 任务名称
  name: string
  // 分类
  category: RealEvalCategory
  // 难度
  difficulty: RealEvalDifficulty
  // 是否通过（全部判分项通过）
  passed: boolean
  // 得分 0～100（通过判分项比例）
  score: number
  // 运行与判分摘要
  detail: string
  // 总耗时毫秒（含续跑两次尝试）
  durationMs: number
  // 运行尝试次数（续跑任务为 2）
  attempts: number
  // 续跑起始步数（未续跑为空）
  resumedFromStep?: number
  // 主循环步数（取最后检查点或工具轮次）
  steps: number
  // 工具调用次数
  toolCallCount: number
  // 工具调用明细
  toolCalls: RealEvalToolCallRecord[]
  // Token 用量
  usage?: RealEvalUsageSummary
  // 模型错误或中断原因（如超时、模型报错）
  error?: string
  // 最终回答预览（截断，便于排查）
  finalTextPreview: string
  // 判分项结果
  checks: RealEvalCheckResult[]
  // 阶段 40：本任务实际运行试验次数
  trials: number
  // 阶段 40：通过的试验次数
  passedTrials: number
  // 阶段 40：每次试验的得分（用于观察波动）
  trialScores: number[]
  // 阶段 40：轨迹约束违反说明（为空表示无违反）
  trajectoryViolations?: string[]
}

/** 分类汇总。 */
export interface RealEvalCategorySummary {
  // 分类键
  category: RealEvalCategory
  // 分类中文名
  label: string
  // 任务数
  total: number
  // 通过任务数
  passed: number
  // 通过率 0～1
  passRate: number
  // 平均得分
  score: number
}

/** 模型元信息（不包含任何密钥）。 */
export interface RealEvalModelInfo {
  // 接口协议
  provider: string
  // 模型 ID
  modelId: string
  // 展示名
  label: string
  // 推理强度（可选）
  effort?: string | null
}

/** 基线比较结论。 */
export interface RealEvalBaselineComparison {
  // 是否读取到基线
  hasBaseline: boolean
  // 套件版本是否可比
  comparable: boolean
  // 基线生成时间
  baselineGeneratedAt?: string
  // 基线得分
  baselineScore?: number
  // 当前得分
  currentScore: number
  // 当前得分 - 基线得分
  scoreDelta?: number
  // 当前通过率 - 基线通过率
  passRateDelta?: number
  // 阶段 40：基线 pass^k（全部试验通过率）
  baselinePassAllRate?: number
  // 阶段 40：当前 pass^k - 基线 pass^k
  passAllRateDelta?: number
  // 阶段 40：基线数据集版本
  baselineDatasetVersion?: string
  // 阶段 40：当前数据集版本
  datasetVersion?: string
  // 由通过变为失败的任务 ID
  regressions: string[]
  // 由失败变为通过的任务 ID
  improvements: string[]
  // 各分类得分变化
  categoryDeltas: Array<{ category: RealEvalCategory; label: string; delta: number }>
  // 是否满足 CI 门禁
  passed: boolean
  // 门禁说明
  notes: string[]
}

/** 一次真实模型任务集完整报告。 */
export interface RealEvalReport {
  // 报告 ID
  id: string
  // 套件版本
  suiteVersion: string
  // 阶段 40：数据集内容版本（任务定义 + 判分项 + 夹具的 SHA-256 前 12 位）
  datasetVersion: string
  // 阶段 40：每条任务的试验次数
  trials: number
  // 阶段 40：pass^k —— 所有试验均通过的任务占比（可靠性口径）
  passAllRate: number
  // 阶段 40：pass@k —— 至少一次试验通过的任务占比
  passAtLeastOnceRate: number
  // 阶段 40：轨迹约束违反总数
  trajectoryViolationCount: number
  // 生成时间 ISO
  generatedAt: string
  // 运行模型信息
  model: RealEvalModelInfo
  // 任务总数
  total: number
  // 通过任务数
  passed: number
  // 失败任务数
  failed: number
  // 通过率 0～1
  passRate: number
  // 总分 0～100（各任务得分的平均值四舍五入）
  score: number
  // 是否全部任务通过
  allPassed: boolean
  // 整体耗时毫秒
  durationMs: number
  // 总 Token（所有任务累计）
  totalTokens: number
  // 输入 Token 累计
  promptTokens: number
  // 输出 Token 累计
  completionTokens: number
  // 平均耗时毫秒
  avgDurationMs: number
  // P95 耗时毫秒
  p95DurationMs: number
  // 分类汇总
  categories: RealEvalCategorySummary[]
  // 各任务结果
  items: RealEvalItemResult[]
  // 基线比较结论
  baseline: RealEvalBaselineComparison
}

/** 基线比较可选阈值。 */
export interface RealEvalBaselineCompareOptions {
  // 允许的最高得分下降值
  allowedScoreDrop?: number
  // 允许的新增回归任务数
  allowedRegressions?: number
  // 阶段 40：允许的最高 pass^k 下降值
  allowedPassAllRateDrop?: number
}

/** 真实评测运行适配器单次输入。 */
export interface RealEvalAdapterRunInput {
  // 任务定义
  task: RealEvalTaskDefinition
  // 隔离工作区绝对路径
  workspaceRoot: string
  // 取消/超时信号
  signal: AbortSignal
  // 断点续跑输入（首次运行不传）
  resume?: {
    // 检查点步数
    step: number
    // 检查点消息数组
    messages: unknown[]
  }
  // 在指定检查点步数后模拟中断（用于长任务续跑评测）
  interruptAfterSteps?: number
}

/** 真实评测运行适配器返回结果。 */
export interface RealEvalAgentRunResult {
  // 最终回答文本
  finalText: string
  // 工具调用明细
  toolCalls: RealEvalToolCallRecord[]
  // 步数
  steps: number
  // Token 用量
  usage?: RealEvalUsageSummary
  // 耗时毫秒
  durationMs: number
  // 模型/运行错误
  error?: string
  // 是否被取消
  aborted?: boolean
  // 是否按计划模拟中断
  interrupted?: boolean
  // 最新检查点
  checkpoint?: {
    // 步数
    step: number
    // 消息数组
    messages: unknown[]
  }
}

/** 可注入的真实评测执行适配器（生产实现调用真实模型，测试实现完全离线）。 */
export interface RealEvalAgentAdapter {
  // 适配器名称
  name: string
  // 运行单条任务
  run(input: RealEvalAdapterRunInput): Promise<RealEvalAgentRunResult>
}

/** 真实评测套件运行选项。 */
export interface RunRealEvalSuiteOptions {
  // 执行适配器
  adapter: RealEvalAgentAdapter
  // 模型元信息
  model: RealEvalModelInfo
  // 可选任务过滤
  taskIds?: string[]
  // 是否保留工作区
  keepWorkspaces?: boolean
  // 自定义临时 runRoot（CLI 保留工作区时用于输出准确路径）
  workspaceRunRoot?: string
  // 单条超时覆盖（测试或运维需要）
  timeoutOverrideMs?: number
  // 基线报告（用于比较）
  baselineReport?: RealEvalReport | null
  // 基线比较阈值覆盖
  baselineOptions?: RealEvalBaselineCompareOptions
  // 外部取消信号
  signal?: AbortSignal
  // 自定义时间源（测试）
  now?: () => Date
  // 自定义 ID 生成（测试）
  createId?: () => string
  // 每条任务完成后的进度回调（CLI 实时输出进度）
  onItemComplete?: (item: RealEvalItemResult, index: number, total: number) => void
  // 阶段 40：每条任务试验次数（缺省 REAL_EVAL_DEFAULT_TRIALS）
  trials?: number
}