/**
 * 上下文预算与压缩（阶段 7 通用 Agent 增强）：
 * - 按中英文粗略估算 token，避免历史消息无限增长撑爆模型上下文；
 * - 超出预算时保留最近消息，把更早消息压成摘要注入系统提示词；
 * - 单个工具输出过大时截断后再回填模型，完整结果仍保留在本地审计表。
 */
import type { AgentMessage } from './runtime'
// 复用共享的上下文预算推导规则，保证主进程与设置页展示使用同一套计算
import { DEFAULT_MESSAGE_TOKEN_BUDGET } from '../../shared/model-context'
// 复用集中维护的运行时上限（工具输出截断长度等）
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
// 阶段 21S：联网搜索结果需要用同一套搜索工具识别规则做结构化裁剪
import { isWebSearchToolName } from './search-policy'
// 阶段 21S：搜索裁剪后仍使用统一不可信内容包装，保留提示词注入防护
import { wrapUntrustedContent } from './security/untrusted-content'
// 重新导出历史预算函数，保持原有调用方从本模块引入的路径不变
export {
  DEFAULT_MESSAGE_TOKEN_BUDGET,
  deriveMessageTokenBudget,
  resolveMessageTokenBudget
} from '../../shared/model-context'

/** 显式字符截断工具 truncateToolOutput 的默认上限（仅兼容旧调用；主链路已改为按模型上下文 token 预算动态塑形）。 */
export const DEFAULT_TOOL_OUTPUT_MAX_CHARS = AGENT_RUNTIME_LIMITS.toolOutputRawSafetyMaxChars

/** 上下文压缩选项。 */
export interface ContextBudgetOptions {
  /** 历史消息可用 token 预算。 */
  maxTokens: number
  /** 至少保留的最近消息条数（默认 2，保证当前问题不丢）。 */
  minKeepMessages?: number
  /** 早期对话摘要最大字符数（默认 1800）。 */
  summaryMaxChars?: number
}

/** 压缩后结果。 */
export interface ContextBudgetResult {
  /** 压缩后真正传给模型的消息列表。 */
  messages: AgentMessage[]
  /** 被压缩掉的历史摘要；没有压缩时为空串。 */
  summary: string
  /** 是否发生了压缩。 */
  compacted: boolean
  /** 被压缩掉的消息条数。 */
  droppedCount: number
  /** 被压缩掉的早期消息原文；智能摘要模式下用于生成更完整的模型摘要。 */
  droppedMessages: AgentMessage[]
  /** 压缩后估算 token 数。 */
  estimatedTokens: number
}

/** 智能摘要系统提示词：阶段 21S 改为固定结构化字段，强制保留目标、约束、最新纠正与未完成事项。 */
export const COMPACTION_SUMMARY_SYSTEM_PROMPT = [
  '你是对话历史压缩器。请把下面被裁剪的早期对话整理成简洁、准确的简体中文结构化摘要。',
  '必须严格按以下字段输出，每个字段没有内容时写“无”，不得省略字段名：',
  '【用户目标与当前请求】保留用户最初目标和最新仍在进行的请求。',
  '【必须遵守的约束】保留用户明确说过的限制、偏好、禁止事项与验收条件。',
  '【已确认事实与决定】只记录原文明确确认的事实、来源与决定；用户最新纠正优先并覆盖早期错误结论。',
  '【产物与文件路径】保留已生成或修改的文件、报告、图片路径；所有 .agent-data 下的数据文件路径与所在工具来源必须完整保留，后续任务可继续用 file_read 或 run_python_script 读取。',
  '【未完成事项】保留未完成步骤、待办和下一步。',
  '【失败方案与原因】记录已失败或不推荐的路径，避免重复踩坑。',
  '只记录原文明确出现的信息，不要编造；不要输出与当前任务无关的寒暄；输出不超过 1400 字，使用短标题与项目符号，不要 Markdown 代码块。'
].join('\n')

/** 阶段 21S：超长文本裁剪时保留开头目标与结尾最新内容，避免只截尾部丢掉最初目标。 */
export function clipTextWithHeadTail(text: string, maxChars: number, headRatio = 0.4): string {
  // 未超限原样返回
  if (text.length <= maxChars) return text
  // 省略标记
  const marker = '\n…（中间较早内容已省略）…\n'
  // 可用内容预算
  const available = Math.max(0, maxChars - marker.length)
  // 开头保留字符数（默认 40%，防止用户最初目标被丢）
  const headChars = Math.floor(available * Math.min(1, Math.max(0, headRatio)))
  // 结尾保留字符数
  const tailChars = Math.max(0, available - headChars)
  // 拼接开头、省略标记与结尾
  return `${text.slice(0, headChars)}${marker}${tailChars > 0 ? text.slice(-tailChars) : ''}`
}

/** 粗略估算一段文本的 token 数：中文按 1 字 1 token，英文按 4 字符 1 token。 */
export function estimateTextTokens(text: string): number {
  // 空文本记 0
  if (!text) return 0
  // 统计中日韩文字与中文标点
  const cjk = (text.match(/[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/g) ?? []).length
  // 其余字符按四分之一 token 估算
  const rest = Math.max(0, text.length - cjk)
  // 至少记 1 token，避免数学上变成 0
  return Math.max(1, Math.ceil(cjk + rest / 4))
}

/** 估算单条消息占用 token：正文 + 每张图片固定估算 1200 token + 少量角色开销。 */
export function estimateMessageTokens(message: AgentMessage): number {
  // 图片按张数计固定视觉开销
  const imageTokens = (message.images?.length ?? 0) * 1200
  // 正文 token + 图片 token + 消息封装开销
  return estimateTextTokens(message.content) + imageTokens + 8
}

/** 估算整段对话历史占用 token：所有消息正文、图片与角色开销之和。 */
export function estimateConversationTokens(messages: AgentMessage[]): number {
  // 逐条累计估算值
  return messages.reduce((total, message) => total + estimateMessageTokens(message), 0)
}

/** 把被丢弃的早期消息转成给模型压缩用的文本输入；支持在旧摘要基础上增量压缩。 */
export function buildCompactionSummaryInput(
  previousSummary: string,
  dropped: AgentMessage[],
  maxChars: number = 20000
): string {
  // 逐条组装角色标记与正文，每条最多保留 2000 字，避免摘要输入本身过大
  const lines = dropped.map((message) => {
    // 合并空白，保持输入紧凑
    const text = message.content.replace(/\s+/g, ' ').trim()
    // 控制单条长度
    const clipped = text.length > 2000 ? `${text.slice(0, 2000)}…` : text
    // 角色中文标签
    const role = message.role === 'user' ? '用户' : message.role === 'assistant' ? '助手' : message.role
    // 图片说明
    const imageNote = (message.images?.length ?? 0) > 0 ? `（含 ${message.images!.length} 张图片）` : ''
    // 返回一行记录
    return `【${role}】${imageNote}${clipped || '（无正文）'}`
  })
  // 拼接本次新增的早期消息
  const transcript = lines.join('\n')
  // 超出预算时保留更靠近当前时间的一段，前面的旧内容由旧摘要兜底
  const clippedTranscript =
    transcript.length > maxChars ? `…（更早的新增记录已省略）\n${transcript.slice(-maxChars)}` : transcript
  // 有旧摘要时先放旧摘要，再附新增记录
  const previous = previousSummary.trim()
  // 返回模型压缩输入
  return previous
    ? `已有早期对话摘要：\n${previous}\n\n需要合并的新增早期对话：\n${clippedTranscript}`
    : `需要压缩的早期对话：\n${clippedTranscript}`
}

/** 运行中模型摘要输入构造器：把 AI SDK 模型消息格式的早期消息整理为可读对话记录，与旧摘要合并后交给当前模型压缩。 */
export function buildModelCompactionSummaryInput(
  previousSummary: string,
  dropped: unknown[],
  maxChars: number = 20000
): string {
  // 逐条组装角色标记与正文，每条最多保留 2000 字，避免摘要输入本身过大
  const lines = dropped.map((message) => {
    // 合并空白，保持输入紧凑
    const text = extractModelMessageText(message).replace(/\s+/g, ' ').trim()
    // 控制单条长度
    const clipped = text.length > 2000 ? `${text.slice(0, 2000)}…` : text
    // 角色中文标签（tool 工具结果单独标识）
    const role = modelMessageRole(message)
    // 中文角色名
    const label = role === 'user' ? '用户' : role === 'assistant' ? '助手' : role === 'tool' ? '工具' : '系统'
    // 返回一行记录
    return `【${label}】${clipped || '（无正文）'}`
  })
  // 拼接本次新掉出的早期消息
  const transcript = lines.join('\n')
  // 超出预算时保留更靠近当前时间的一段，前面的旧内容由旧摘要兜底
  const clippedTranscript =
    transcript.length > maxChars ? `…（更早的新增记录已省略）\n${transcript.slice(-maxChars)}` : transcript
  // 有旧摘要时先放旧摘要，再附新增记录
  const previous = previousSummary.trim()
  // 返回模型压缩输入
  return previous
    ? `已有早期对话摘要：\n${previous}\n\n需要合并的新增早期对话：\n${clippedTranscript}`
    : `需要压缩的早期对话：\n${clippedTranscript}`
}

/** 把被丢弃的早期消息压成可读摘要，每条只保留开头片段。 */
function summarizeDroppedMessages(dropped: AgentMessage[], maxChars: number): string {
  // 逐条摘要行
  const lines: string[] = []
  // 遍历被丢弃的消息
  for (const message of dropped) {
    // 合并空白字符，避免摘要里出现大段换行
    const text = message.content.replace(/\s+/g, ' ').trim()
    // 无正文且无图片的消息跳过
    if (!text && (message.images?.length ?? 0) === 0) continue
    // 角色中文标签
    const role = message.role === 'user' ? '用户' : message.role === 'assistant' ? '助手' : message.role
    // 正文截断到 180 字符
    const snippet = text.length > 180 ? `${text.slice(0, 180)}…` : text
    // 图片数量说明
    const imageNote = (message.images?.length ?? 0) > 0 ? `（含 ${message.images!.length} 张图片）` : ''
    // 追加一行摘要
    lines.push(`- ${role}${imageNote}：${snippet}`)
  }
  // 拼接为完整摘要
  let summary = lines.join('\n')
  // 阶段 21S：超出上限时保留开头目标与结尾最新内容，避免只截尾部丢掉最初用户目标
  if (summary.length > maxChars) {
    summary = clipTextWithHeadTail(summary, maxChars, 0.4)
  }
  // 返回摘要
  return summary
}

/**
 * 按 token 预算压缩历史消息：
 * - 从最新消息往前累计 token，直到预算用尽；
 * - 至少保留最近 minKeepMessages 条，当前问题不丢；
 * - 更早消息压成摘要，由调用方追加到系统提示词。
 */
export function compactMessages(
  messages: AgentMessage[],
  options: ContextBudgetOptions
): ContextBudgetResult {
  // 把预算收敛为合法正整数
  const budget = Math.max(1000, Math.floor(options.maxTokens || DEFAULT_MESSAGE_TOKEN_BUDGET))
  // 至少保留最近两条（当前用户消息与上一轮上下文）
  const minKeep = Math.max(1, Math.floor(options.minKeepMessages ?? 2))
  // 摘要字符上限
  const summaryMaxChars = Math.max(200, Math.floor(options.summaryMaxChars ?? 1800))
  // 空消息直接返回
  if (messages.length === 0) {
    return { messages: [], summary: '', compacted: false, droppedCount: 0, droppedMessages: [], estimatedTokens: 0 }
  }
  // 从末尾开始保留消息的起点下标
  let startIndex = messages.length
  // 已保留消息的估算 token 总数
  let usedTokens = 0
  // 从最新消息往前遍历
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    // 当前消息估算 token
    const cost = estimateMessageTokens(messages[index])
    // 已保留条数
    const keptCount = messages.length - startIndex
    // 达到最少保留条数后，再超预算就停止保留更早消息
    if (keptCount >= minKeep && usedTokens + cost > budget) break
    // 保留当前消息
    startIndex = index
    // 累计 token
    usedTokens += cost
  }
  // 全部消息都能放下：不压缩
  if (startIndex === 0) {
    // 返回原始消息与估算 token
    return {
      messages,
      summary: '',
      compacted: false,
      droppedCount: 0,
      droppedMessages: [],
      estimatedTokens: usedTokens
    }
  }
  // 被丢弃的早期消息
  const dropped = messages.slice(0, startIndex)
  // 保留的最近消息
  const kept = messages.slice(startIndex)
  // 生成早期摘要
  const summary = summarizeDroppedMessages(dropped, summaryMaxChars)
  // 返回压缩结果
  return {
    messages: kept,
    summary,
    compacted: true,
    droppedCount: dropped.length,
    droppedMessages: dropped,
    estimatedTokens: usedTokens
  }
}

/** 把早期对话摘要包装成系统提示词段落；无摘要返回空串。 */
export function buildCompactionPrompt(summary: string): string {
  // 空摘要不追加
  if (!summary.trim()) return ''
  // 明确说明摘要来自系统压缩，避免模型当成用户新指令
  return `早期对话摘要（系统自动压缩生成，仅用于保持上下文连续性）：\n${summary.trim()}`
}

/** 工具输出落盘与数据表信息（由 loop 在业务结果完整写入 .agent-data 后传入）。 */
export interface ToolOutputSpillInfo {
  /** 完整结果在工作区内的相对路径，使用正斜杠；空或未传表示未落盘。 */
  relativePath?: string
  /** 自动生成的 CSV 表格相对路径（对象数组结果存在时提供）。 */
  tablePath?: string
  /** 原始业务数据字符数。 */
  originalChars?: number
  /** 记录条数（对象数组行数）。 */
  recordCount?: number
  /** 记录字段名列表。 */
  fields?: string[]
}

/** 工具输出塑形选项：按模型真实上下文窗口推导 token 预算，不再使用固定字符上限。 */
export interface ToolOutputShapeOptions extends ToolOutputSpillInfo {
  /** 当前会话历史消息可用 token 预算（由 loop 的 contextTokenBudget 传入）。 */
  contextTokenBudget?: number
  /** 模型真实上下文窗口 token 数（用于没有历史预算时的兜底推导）。 */
  modelContextWindowTokens?: number
  /** 显式覆盖单条工具结果 token 预算（测试或工具级特殊策略使用）。 */
  maxTokens?: number
}

/** 计算单条工具结果允许回填模型的 token 预算。 */
export function resolveToolOutputTokenBudget(options: {
  contextTokenBudget?: number
  modelContextWindowTokens?: number
  isError?: boolean
  maxTokens?: number
} = {}): number {
  // 显式覆盖优先，至少保留 256 token 防止调用方误传极端小值
  const explicit = Number(options.maxTokens)
  // 合法正数直接返回
  if (Number.isFinite(explicit) && explicit > 0) return Math.max(256, Math.round(explicit))
  // 失败结果使用集中配置的较小预算，避免错误堆栈吃掉上下文
  if (options.isError) return AGENT_RUNTIME_LIMITS.toolOutputErrorMaxTokens
  // 优先使用当前会话实际历史预算
  const contextBudget = Number(options.contextTokenBudget)
  // 其次使用模型真实窗口的 80% 作为基准
  const windowTokens = Number(options.modelContextWindowTokens)
  // 基准 token 数
  let baseTokens: number = AGENT_RUNTIME_LIMITS.toolOutputFallbackContextTokens
  // 有有效历史预算时直接使用
  if (Number.isFinite(contextBudget) && contextBudget > 0) baseTokens = contextBudget
  // 没有历史预算但有模型窗口时按窗口 80% 推导
  else if (Number.isFinite(windowTokens) && windowTokens > 0) baseTokens = Math.floor(windowTokens * 0.8)
  // 按集中比例计算并保证不低于最小预算（1M 模型约 160K token，128K 模型约 19K token，32K 模型约 5K token）
  return Math.max(
    AGENT_RUNTIME_LIMITS.toolOutputMinTokens,
    Math.floor(baseTokens * AGENT_RUNTIME_LIMITS.toolOutputWindowRatio)
  )
}

/** 把任意值安全序列化为用于 token 估算的文本。 */
function serializeForTokenEstimate(value: unknown): string {
  // 字符串直接返回
  if (typeof value === 'string') return value
  // 对象优先 JSON 序列化
  try {
    // JSON.stringify 可能返回 undefined
    return JSON.stringify(value ?? null) ?? String(value ?? '')
  } catch {
    // 循环引用等异常兜底为普通字符串
    return String(value ?? '')
  }
}

/** 估算任意工具结果回填后的 token 数。 */
function estimateToolValueTokens(value: unknown): number {
  // 统一走中英文混合 token 估算
  return estimateTextTokens(serializeForTokenEstimate(value))
}

/** 判断值是否为普通键值对象（排除 null、数组）。 */
function isPlainObjectValue(value: unknown): value is Record<string, unknown> {
  // 非空对象且不是数组
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 在 token 预算内截取字符串前缀（用于 file_read 分块和长文本兜底）。 */
function fitStringPrefixByTokens(text: string, maxTokens: number): string {
  // 空文本直接返回
  if (!text) return ''
  // 非法小预算返回空串
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return ''
  // 全部内容在预算内原样返回
  if (estimateTextTokens(text) <= maxTokens) return text
  // 二分查找最大可容纳字符长度
  let low = 0
  // 上界为文本长度
  let high = text.length
  // 循环收缩区间
  while (low < high) {
    // 取中点并向上取整
    const mid = Math.ceil((low + high) / 2)
    // 前 mid 个字符是否在预算内
    if (estimateTextTokens(text.slice(0, mid)) <= maxTokens) low = mid
    // 超出预算收缩右边界
    else high = mid - 1
  }
  // 返回预算内的前缀
  return text.slice(0, low)
}

/** 在 token 预算内保留文本开头与结尾（兼容旧测试与长错误信息兜底）。 */
function truncateTextToTokenBudget(text: string, maxTokens: number, spillNote: string): string {
  // 未超预算原样返回
  if (estimateTextTokens(text) <= maxTokens) return text
  // 截断说明本身也计入预算，先构造完整提示
  const buildMarker = (originLength: number) =>
    `\n[输出已按当前模型 token 预算截断：原始长度 ${originLength} 字符，已保留开头与结尾；${spillNote}]\n`
  // 先用原始长度估算标记开销
  const marker = buildMarker(text.length)
  // 可用正文 token 预算
  const available = Math.max(32, maxTokens - estimateTextTokens(marker))
  // 二分查找头尾合计可保留的字符数
  let low = 0
  // 上界为文本总长度
  let high = text.length
  // 循环找到满足预算的最大字符保留量
  while (low < high) {
    // 取中点
    const mid = Math.ceil((low + high) / 2)
    // 开头占 65%，避免结果头部字段丢失
    const headChars = Math.floor(mid * 0.65)
    // 结尾占剩余部分
    const tailChars = Math.max(0, mid - headChars)
    // 拼接候选文本
    const candidate = `${text.slice(0, headChars)}${text.slice(-tailChars)}`
    // 判断候选是否在正文预算内
    if (estimateTextTokens(candidate) <= available) low = mid
    // 超出收缩上界
    else high = mid - 1
  }
  // 最终开头字符数
  const headChars = Math.floor(low * 0.65)
  // 最终结尾字符数
  const tailChars = Math.max(0, low - headChars)
  // 以实际保留后的标记重建最终文本
  return `${text.slice(0, headChars)}${buildMarker(text.length)}${tailChars > 0 ? text.slice(-tailChars) : ''}`
}

/** 构造工作区中间数据文件的引用说明，附在回填结果里供模型后续读取与分析。 */
function buildDataFileReference(spill?: ToolOutputSpillInfo): Record<string, unknown> | null {
  // 没有落盘路径时不附加引用
  const relativePath = spill?.relativePath?.trim() ?? ''
  // 无路径返回 null
  if (!relativePath) return null
  // 组装统一结构
  return {
    // 完整原始 JSON/文本数据文件路径
    path: relativePath,
    // 存在表格视图时一并给出 CSV 路径
    ...(spill?.tablePath?.trim() ? { tablePath: spill.tablePath.trim() } : {}),
    // 原始字符数
    ...(typeof spill?.originalChars === 'number' ? { originalChars: spill.originalChars } : {}),
    // 记录条数
    ...(typeof spill?.recordCount === 'number' ? { recordCount: spill.recordCount } : {}),
    // 字段名列表
    ...(Array.isArray(spill?.fields) && spill.fields.length > 0 ? { fields: spill.fields } : {}),
    // 给模型的读取与统计分析指引
    note:
      '完整原始业务数据已保存到工作区文件，禁止凭空猜测或丢弃记录。读取明细用 file_read（支持 offset/limit 与 charOffset/maxChars 分块无损读取）；统计分析、筛选聚合优先用 run_python_script 读取该 JSON/CSV 文件，不要依赖上下文里的片段凭记忆计算。'
  }
}

/** 生成落盘提示文案。 */
function buildSpillNote(spill?: ToolOutputSpillInfo): string {
  // 读取相对路径
  const relativePath = spill?.relativePath?.trim() ?? ''
  // 有路径提示模型读取完整文件
  if (relativePath) return `完整结果已保存到工作区文件 ${relativePath}，可用 file_read 分页读取或用 run_python_script 分析`
  // 没有路径时说明体积限制
  return '如需完整记录请缩小查询范围或分页重新调用，不要重复同一调用'
}

/** 校验对象数组是否所有行字段集合完全一致（保证列式表格可无损还原）。 */
function hasConsistentObjectFields(rows: unknown[]): rows is Array<Record<string, unknown>> {
  // 少于一行无法构成表格
  if (rows.length === 0) return false
  // 第一行必须是普通对象
  if (!isPlainObjectValue(rows[0])) return false
  // 第一行字段列表
  const firstKeys = Object.keys(rows[0])
  // 逐行校验
  for (const row of rows) {
    // 非普通对象直接失败
    if (!isPlainObjectValue(row)) return false
    // 键数量不一致直接失败
    const keys = Object.keys(row)
    // 数量不同说明字段集合不同
    if (keys.length !== firstKeys.length) return false
    // 每个字段都必须存在
    for (const key of firstKeys) {
      // 缺少字段直接失败
      if (!Object.prototype.hasOwnProperty.call(row, key)) return false
    }
  }
  // 全部一致
  return true
}

/** 把字段一致的对象数组转换为可无损还原的列式表格（常量抽取 + 字典编码 + 全量行保留）。 */
export function buildLosslessTable(rows: Array<Record<string, unknown>>): Record<string, unknown> {
  // 全部字段名（按第一行顺序）
  const fields = Object.keys(rows[0] ?? {})
  // 所有行相同的常量列
  const constants: Record<string, unknown> = {}
  // 需要保存的行列字段
  const variableFields: string[] = []
  // 逐字段判断是否常量
  for (const field of fields) {
    // 第一行值作为基准
    const firstValue = rows[0]?.[field]
    // 基准的稳定 JSON 表示
    const firstKey = serializeForTokenEstimate(firstValue)
    // 是否所有行一致
    let same = true
    // 从第二行开始比较
    for (let index = 1; index < rows.length; index += 1) {
      // 任意一行不同即非常量
      if (serializeForTokenEstimate(rows[index]?.[field]) !== firstKey) {
        // 标记不同并停止
        same = false
        // 跳出内层循环
        break
      }
    }
    // 常量列放入 constants
    if (same) constants[field] = firstValue
    // 变量列保留到 rows 中
    else variableFields.push(field)
  }
  // 低基数字段的字典表
  const dictionaries: Record<string, unknown[]> = {}
  // 每个字段对应的字典索引映射（仅字典字段使用）
  const dictionaryIndex: Record<string, Map<string, number>> = {}
  // 判断哪些变量列适合字典编码（值全部为原始标量且不同取值足够少）
  for (const field of variableFields) {
    // 唯一值数组
    const uniqueValues: unknown[] = []
    // 唯一值到索引的映射
    const lookup = new Map<string, number>()
    // 是否全部是适合字典编码的标量
    let scalarOnly = true
    // 遍历所有行
    for (const row of rows) {
      // 当前值
      const value = row[field]
      // 对象或数组不进入字典，避免索引语义混乱
      if (value !== null && typeof value === 'object') {
        // 标记不适用
        scalarOnly = false
        // 停止扫描
        break
      }
      // 稳定键
      const key = serializeForTokenEstimate(value)
      // 首次出现登记
      if (!lookup.has(key)) {
        // 新索引
        lookup.set(key, uniqueValues.length)
        // 保存唯一值
        uniqueValues.push(value)
      }
    }
    // 低基数阈值取 64 且必须显著少于总行数
    if (scalarOnly && uniqueValues.length > 0 && uniqueValues.length <= 64 && uniqueValues.length < rows.length) {
      // 保存字典
      dictionaries[field] = uniqueValues
      // 保存索引映射供编码
      dictionaryIndex[field] = lookup
    }
  }
  // 组装每一行的紧凑数组
  const encodedRows = rows.map((row) =>
    variableFields.map((field) => {
      // 当前值
      const value = row[field]
      // 字典字段编码为唯一值索引
      if (dictionaryIndex[field]) return dictionaryIndex[field].get(serializeForTokenEstimate(value)) ?? 0
      // 非字典字段原样保存值
      return value
    })
  )
  // 返回表格对象（保留全部记录与全部字段的取值）
  return {
    // 格式标记，便于模型与后续解析器识别
    _format: 'table',
    // 记录行数
    rowCount: rows.length,
    // 变量列顺序
    fields: variableFields,
    // 常量字段（所有行相同）
    ...(Object.keys(constants).length > 0 ? { constants } : {}),
    // 字典字段的唯一值表
    ...(Object.keys(dictionaries).length > 0 ? { dictionaries } : {}),
    // 全量行数据（与 fields 顺序一一对应）
    rows: encodedRows,
    // 解码说明
    _note: '无损列式表格：constants 为所有行相同的常量字段；dictionaries[字段] 是取值字典，rows 中对应数字是字典索引；其余列直接为原值；补齐 constants 与解码字典即可还原每条完整记录。'
  }
}

/** 递归把一致对象数组无损转为列式表格（其他标量与对象字段原样保留）。 */
function convertObjectArraysToTables(value: unknown, depth = 0): unknown {
  // 限制递归深度，避免极端深层结构带来开销
  if (depth > 8) return value
  // 数组分支
  if (Array.isArray(value)) {
    // 字段一致的对象数组转为无损表格
    if (value.length >= 2 && hasConsistentObjectFields(value)) return buildLosslessTable(value)
    // 非对象数组递归处理其元素中可能嵌套的结构
    return value.map((item) => convertObjectArraysToTables(item, depth + 1))
  }
  // 普通对象分支
  if (isPlainObjectValue(value)) {
    // 新建对象保持原键顺序
    const output: Record<string, unknown> = {}
    // 逐键处理
    for (const key of Object.keys(value)) {
      // 递归转换子值
      output[key] = convertObjectArraysToTables(value[key], depth + 1)
    }
    // 返回转换后的对象
    return output
  }
  // 基础类型原样返回
  return value
}

/** 递归收集载荷中的对象数组（用于 CSV 自动生成与主表识别）。 */
export function collectObjectArrays(value: unknown, maxTables = 3, depth = 0, path = ''): Array<{ path: string; rows: Array<Record<string, unknown>> }> {
  // 结果数组
  const hits: Array<{ path: string; rows: Array<Record<string, unknown>> }> = []
  // 达到数量上限或递归深度上限即停止
  if (hits.length >= maxTables || depth > 8) return hits
  // 数组分支
  if (Array.isArray(value)) {
    // 至少一条普通对象记录时视为对象数组
    if (value.length > 0 && value.every((item) => isPlainObjectValue(item))) {
      // 收集当前数组
      hits.push({ path: path || '$', rows: value as Array<Record<string, unknown>> })
    }
    // 继续向下查找嵌套数组（深度优先前先判断已达到上限）
    for (let index = 0; index < Math.min(value.length, 20); index += 1) {
      // 达到上限停止
      if (hits.length >= maxTables) break
      // 递归子元素
      hits.push(...collectObjectArrays(value[index], maxTables - hits.length, depth + 1, `${path}[${index}]`))
    }
    // 返回当前结果
    return hits
  }
  // 对象分支
  if (isPlainObjectValue(value)) {
    // 逐键递归
    for (const key of Object.keys(value)) {
      // 达到上限停止
      if (hits.length >= maxTables) break
      // 递归子属性
      hits.push(...collectObjectArrays(value[key], maxTables - hits.length, depth + 1, path ? `${path}.${key}` : key))
    }
  }
  // 返回收集结果
  return hits
}

/** 查找载荷中第一个对象数组（供数据文件与摘要使用）。 */
export function findPrimaryObjectArray(value: unknown): { path: string; rows: Array<Record<string, unknown>> } | null {
  // 收集前 1 个即可
  return collectObjectArrays(value, 1)[0] ?? null
}

/** 从文本中提取所有 .agent-data 数据文件引用（供历史压缩与摘要保留）。 */
export function extractDataArtifactReferences(text: string): string[] {
  // 非文本直接返回空
  if (!text) return []
  // 匹配工作区中间数据目录下的 JSON/CSV/TXT 相对路径（兼容 JSON 转义后的引号）
  const matches = text.match(/\.agent-data\/[A-Za-z0-9._\-\/]+\.(?:json|csv|txt)/g) ?? []
  // 去重并限制数量
  return [...new Set(matches)].slice(0, 12)
}

/** 摘要模式下对长字符串做提示性裁剪（业务数组记录不丢，完整内容在数据文件中）。 */
function clipSummaryString(text: string, maxChars = 800): string {
  // 未超长原样返回
  if (text.length <= maxChars) return text
  // 保留开头并说明省略数量
  return `${text.slice(0, maxChars)}…[字符串较长已压缩 ${text.length - maxChars} 字符，完整内容见数据文件]`
}

/** 递归生成载荷摘要：保留所有标量字段与元数据，数组只预览少量行并明确记录数与字段。 */
function summarizePayloadNode(value: unknown, previewRows: number, depth = 0): unknown {
  // 深度保护
  if (depth > 8) return clipSummaryString(serializeForTokenEstimate(value), 300)
  // 数组分支
  if (Array.isArray(value)) {
    // 空数组原样保留
    if (value.length === 0) return []
    // 对象数组生成带总数与字段的预览摘要
    if (value.every((item) => isPlainObjectValue(item))) {
      // 字段集合（取并集）
      const fields: string[] = []
      // 当前已见字段集合
      const seen = new Set<string>()
      // 遍历前若干行收集字段
      for (const row of value) {
        // 遍历行字段
        for (const key of Object.keys(row)) {
          // 首次出现追加
          if (!seen.has(key)) {
            seen.add(key)
            fields.push(key)
          }
        }
        // 字段已很多时停止扫描，避免额外开销
        if (fields.length > 200) break
      }
      // 预览行限制在 previewRows 内
      const preview = previewRows > 0 ? value.slice(0, previewRows).map((row) => summarizePayloadNode(row, previewRows, depth + 1)) : []
      // 返回摘要对象，不删除总条数与字段
      return {
        _format: 'array_summary',
        rowCount: value.length,
        fields,
        ...(preview.length > 0 ? { previewRows: preview } : {}),
        rowsOmitted: Math.max(0, value.length - preview.length),
        _note: '为控制上下文仅展示部分预览行；完整记录保存在 _dataFile 指向的工作区 JSON/CSV 文件，请用 file_read 分页读取或用 run_python_script 统计分析，禁止凭预览样本猜全量数据。'
      }
    }
    // 非对象数组：超长时只保留部分预览与总数
    if (value.length > previewRows) {
      // 预览项
      const preview = value.slice(0, Math.max(0, previewRows))
      // 返回摘要
      return { _format: 'array_summary', rowCount: value.length, preview, rowsOmitted: value.length - preview.length, _note: '完整数组见 _dataFile 对应文件' }
    }
    // 未超预览行数原样递归
    return value.map((item) => summarizePayloadNode(item, previewRows, depth + 1))
  }
  // 对象分支
  if (isPlainObjectValue(value)) {
    // 输出对象
    const output: Record<string, unknown> = {}
    // 递归处理每个字段
    for (const key of Object.keys(value)) {
      // 保存摘要后的字段
      output[key] = summarizePayloadNode(value[key], previewRows, depth + 1)
    }
    // 返回对象
    return output
  }
  // 字符串裁剪过长值
  if (typeof value === 'string') return clipSummaryString(value)
  // 数字/布尔/null 原样保留
  return value
}

/** 识别 MCP 不可信包装结构，返回外层、内部 JSON 载荷与来源。 */
interface WrappedToolPayload {
  // 外层 { ok, data } 对象
  outer: Record<string, unknown>
  // 外层 data 对象
  data: Record<string, unknown>
  // 不可信来源
  source: string
  // 包装内部载荷（JSON 解析成功时为对象/数组，否则为文本）
  payload: unknown
  // 内部是否为可解析 JSON
  isJson: boolean
}

/** 从工具结果中提取标准 MCP 不可信包装的内部载荷。 */
function extractWrappedToolPayload(value: unknown): WrappedToolPayload | null {
  // 只处理普通对象
  if (!isPlainObjectValue(value)) return null
  // 读取 data 字段
  const data = isPlainObjectValue(value.data) ? value.data : null
  // 没有 data 或 content 不是字符串则不是标准包装
  if (!data || typeof data.content !== 'string') return null
  // 提取不可信边界内部文本
  const extracted = extractUntrustedInnerText(data.content)
  // 未命中包装结构返回 null
  if (!extracted) return null
  // 默认按文本处理
  let payload: unknown = extracted.body
  // 是否 JSON
  let isJson = false
  // 尝试解析内部 JSON
  try {
    // 解析成功则使用结构化载荷
    payload = JSON.parse(extracted.body.trim())
    // 标记为 JSON
    isJson = true
  } catch {
    // 解析失败保留原始文本
    payload = extracted.body
  }
  // 返回包装信息
  return { outer: value, data, source: extracted.source, payload, isJson }
}

/** 把塑形后的载荷放回原结构：MCP 包装重新加不可信边界，直接返回对象时附加数据文件引用。 */
function finalizeShapedPayload(
  wrapped: WrappedToolPayload | null,
  payload: unknown,
  dataFile: Record<string, unknown> | null
): unknown {
  // MCP 包装分支
  if (wrapped) {
    // 载荷文本：字符串直接用，对象/数组用紧凑 JSON
    const body = typeof payload === 'string' ? payload : serializeForTokenEstimate(payload)
    // 重新用统一不可信边界包装（保留高防爆上限，不裁剪业务数据）
    const rewrapped = wrapUntrustedContent('mcp_tool_result', wrapped.source, body, {
      maxChars: AGENT_RUNTIME_LIMITS.toolOutputRawSafetyMaxChars
    })
    // 组装新的 data：替换 content 并附加数据文件引用
    const nextData = { ...wrapped.data, content: rewrapped, ...(dataFile ? { _dataFile: dataFile } : {}) }
    // 返回新外层对象，保留其余元数据
    return { ...wrapped.outer, data: nextData }
  }
  // 直接对象：附加 _dataFile 字段（不覆盖已有业务字段前的检查）
  if (isPlainObjectValue(payload)) return dataFile ? { ...payload, _dataFile: dataFile } : payload
  // 直接数组：包装成带 rowCount 的结构，避免数组丢失顶层元数据
  if (Array.isArray(payload)) {
    // 返回包装对象
    return dataFile ? { _dataFile: dataFile, rowCount: payload.length, items: payload } : payload
  }
  // 基础类型原样返回
  return payload
}

/** 对 file_read 结果做无损 token 分块：只在字符边界切块并给出下一段偏移，不删内容。 */
function shapeFileReadOutput(value: unknown, tokenBudget: number): unknown {
  // 只处理标准 { ok, data } 结构
  if (!isPlainObjectValue(value)) return value
  // 读取 data
  const data = isPlainObjectValue(value.data) ? value.data : null
  // 不是文件内容结构时原样返回
  if (!data || typeof data.content !== 'string') return value
  // 整体在预算内原样返回，不破坏原字段
  if (estimateToolValueTokens(value) <= tokenBudget) return value
  // 文件正文
  const content = data.content
  // 原始文件总字符数
  const totalChars = typeof data.totalChars === 'number' && data.totalChars > 0 ? data.totalChars : content.length
  // 当前内容在文件中的起始字符偏移
  const startOffset = typeof data.charOffset === 'number' ? data.charOffset : typeof data.startCharOffset === 'number' ? data.startCharOffset : 0
  // 计算不含正文时的元数据 token 开销，预留提示字段空间
  const overheadTokens = estimateToolValueTokens({ ...value, data: { ...data, content: '', _readNotice: '占位预留说明文字'.repeat(4) } })
  // 本次正文可用的 token 预算
  const contentBudget = Math.max(256, tokenBudget - overheadTokens)
  // 在预算内截取前缀
  let prefix = fitStringPrefixByTokens(content, contentBudget)
  // 尽量在换行边界切分，便于模型理解
  if (prefix.length > 0 && prefix.length < content.length) {
    // 找到最后一个换行位置
    const lastNewline = prefix.lastIndexOf('\n')
    // 换行位置在可行范围内时切到换行后，避免半行截断
    if (lastNewline >= Math.floor(prefix.length * 0.7)) prefix = prefix.slice(0, lastNewline + 1)
  }
  // 下一段字符偏移
  const nextCharOffset = startOffset + prefix.length
  // 是否还有后续内容
  const hasMore = nextCharOffset < totalChars
  // 提示模型继续分块读取
  const notice = `本次已返回 ${prefix.length} 字符（文件共 ${totalChars} 字符）；请用 file_read 传 charOffset=${nextCharOffset} 继续读取后续内容，完整内容未丢失。`
  // 组装更新后的 data
  const nextData: Record<string, unknown> = {
    ...data,
    content: prefix,
    charOffset: startOffset,
    startCharOffset: startOffset,
    totalChars,
    charsRead: prefix.length,
    truncated: hasMore,
    nextCharOffset: hasMore ? nextCharOffset : null,
    ...(hasMore ? { _readNotice: notice } : {})
  }
  // 返回新对象
  return { ...value, data: nextData }
}

/**
 * 阶段 21S 增强：工具结果回填模型前的统一无损塑形入口。
 * - 联网搜索保留 top N 结构化压缩；
 * - file_read 超预算时按字符边界分块并给出 nextCharOffset；
 * - 其他结果按模型真实上下文窗口动态计算的 token 预算决定：预算内原样返回 → 超预算转为无损列式表格 → 仍超预算则完整预览摘要 + .agent-data 文件引用，绝不删除数组记录。
 */
export function shapeToolOutputForModel(
  toolName: string,
  value: unknown,
  isError = false,
  options: ToolOutputShapeOptions = {}
): unknown {
  // 计算当前模型窗口对应的单条工具结果 token 预算
  const tokenBudget = resolveToolOutputTokenBudget({
    contextTokenBudget: options.contextTokenBudget,
    modelContextWindowTokens: options.modelContextWindowTokens,
    isError,
    maxTokens: options.maxTokens
  })
  // 搜索工具且成功时保留原有 top N 结构化压缩契约（显式 4500 字符，测试与搜索策略一致）
  if (!isError && isWebSearchToolName(toolName)) {
    // 处理 MCP 返回的 { ok, data: { content } } 包装结构
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      // 读取外层对象
      const outer = value as Record<string, unknown>
      // 读取 data 对象
      const data = outer.data && typeof outer.data === 'object' ? (outer.data as Record<string, unknown>) : null
      // 读取 content 正文字符串
      const content = data && typeof data.content === 'string' ? data.content : null
      // 命中标准不可信包装时做结构化压缩
      if (content) {
        // 提取包装内部文本
        const extracted = extractUntrustedInnerText(content)
        // 提取成功再压缩 JSON
        if (extracted) {
          // 压缩后的包装文本
          const compacted = compactSearchJsonText(extracted.source, extracted.body)
          // 压缩成功时替换 content 并原样返回外层结构
          if (compacted) return { ...outer, data: { ...data, content: compacted } }
        }
      }
      // 兼容直接返回 results 数组的搜索工具
      if (Array.isArray(outer.results)) {
        // 统一压缩为 JSON 文本
        const compacted = compactSearchJsonText('web_search', JSON.stringify(outer))
        // 压缩成功返回精简文本
        if (compacted) return compacted
      }
    }
    // 字符串返回且内含不可信包装时同样压缩
    if (typeof value === 'string') {
      // 提取包装正文
      const extracted = extractUntrustedInnerText(value)
      // 压缩内部 JSON
      if (extracted) {
        // 尝试结构化压缩
        const compacted = compactSearchJsonText(extracted.source, extracted.body)
        // 成功直接返回压缩文本
        if (compacted) return compacted
      }
    }
  }
  // file_read 走无损分块逻辑
  if (!isError && toolName === 'file_read') return shapeFileReadOutput(value, tokenBudget)
  // 生成数据文件引用（预算内也附加，便于后续历史压缩保留 .agent-data 入口）
  const dataFile = buildDataFileReference(options)
  // 预算内完整原样透传，不压缩数组、不折叠字段；仅附加 _dataFile 元信息（如有）
  if (estimateToolValueTokens(value) <= tokenBudget) {
    // 没有落盘引用时直接返回原值，零改写
    if (!dataFile) return value
    // 提取包装结构（如有）以便把引用加在合适层级
    const wrappedForFit = extractWrappedToolPayload(value)
    // 附加数据文件引用后的完整结果
    const withReference = finalizeShapedPayload(wrappedForFit, wrappedForFit ? wrappedForFit.payload : value, dataFile)
    // 附加引用后仍在预算内则直接返回
    if (estimateToolValueTokens(withReference) <= tokenBudget) return withReference
  }
  // 标准 MCP 包装结果
  const wrapped = extractWrappedToolPayload(value)
  // 顶层字符串且为不可信包装（部分搜索/MCP 工具直接返回包装文本）
  if (typeof value === 'string') {
    // 尝试提取不可信包装
    const extracted = extractUntrustedInnerText(value)
    // 命中包装时按内部载荷塑形后重新包装
    if (extracted) {
      // 默认内部为文本
      let innerPayload: unknown = extracted.body
      // 尝试解析 JSON
      try {
        // 解析成功用结构化载荷
        innerPayload = JSON.parse(extracted.body.trim())
      } catch {
        // 非 JSON 保持文本
        innerPayload = extracted.body
      }
      // 构造与对象包装同构的信息
      const wrappedInfo: WrappedToolPayload = { outer: {}, data: { content: value }, source: extracted.source, payload: innerPayload, isJson: true }
      // 文本载荷走 token 头尾截断后重新包装
      if (typeof innerPayload === 'string') {
        // 计算包装开销
        const wrapperOverhead = estimateTextTokens(`<untrusted_content kind="mcp_tool_result" source="${extracted.source}">\n\n</untrusted_content>\n${'来源说明'.repeat(30)}`)
        // 截断正文
        const clipped = truncateTextToTokenBudget(innerPayload, Math.max(256, tokenBudget - wrapperOverhead), buildSpillNote(options))
        // 重新包装返回
        return wrapUntrustedContent('mcp_tool_result', extracted.source, clipped, { maxChars: AGENT_RUNTIME_LIMITS.toolOutputRawSafetyMaxChars })
      }
      // 结构化载荷走表格/摘要逻辑
      const converted = convertObjectArraysToTables(innerPayload)
      // 表格候选
      const tableCandidate = finalizeShapedPayload(wrappedInfo, converted, dataFile)
      // 表格在预算内直接返回重新包装后的字符串
      if (estimateToolValueTokens(tableCandidate) <= tokenBudget) {
        // 取内部包装后的 content
        const nextData = isPlainObjectValue(tableCandidate) && isPlainObjectValue(tableCandidate.data) ? tableCandidate.data : null
        // 返回包装文本
        return nextData && typeof nextData.content === 'string' ? nextData.content : tableCandidate
      }
      // 摘要兜底
      for (const previewRows of [AGENT_RUNTIME_LIMITS.toolOutputPreviewRows, 12, 6, 3, 1, 0]) {
        // 生成摘要候选
        const summaryCandidate = finalizeShapedPayload(wrappedInfo, summarizePayloadNode(innerPayload, previewRows), dataFile)
        // 预算内采用
        if (estimateToolValueTokens(summaryCandidate) <= tokenBudget) {
          // 取内部包装内容
          const nextData = isPlainObjectValue(summaryCandidate) && isPlainObjectValue(summaryCandidate.data) ? summaryCandidate.data : null
          // 返回包装文本
          return nextData && typeof nextData.content === 'string' ? nextData.content : summaryCandidate
        }
      }
    }
    // 普通长文本走 token 预算头尾截断
    return truncateTextToTokenBudget(value, tokenBudget, buildSpillNote(options))
  }
  // 对象/数组结果：先尝试无损列式表格
  if (value && typeof value === 'object') {
    // 包装内部载荷或直接用外层值
    const payload = wrapped ? wrapped.payload : value
    // 非 JSON 包装文本走 token 截断后重新包装
    if (wrapped && !wrapped.isJson) {
      // 文本载荷截断
      const clipped = truncateTextToTokenBudget(String(payload ?? ''), Math.max(256, Math.floor(tokenBudget * 0.9)), buildSpillNote(options))
      // 重新包装返回
      return finalizeShapedPayload(wrapped, clipped, dataFile)
    }
    // 无损列式表格转换
    const tablePayload = convertObjectArraysToTables(payload)
    // 组装表格候选（并附加数据文件引用）
    const tableCandidate = finalizeShapedPayload(wrapped, tablePayload, dataFile)
    // 在预算内直接返回
    if (estimateToolValueTokens(tableCandidate) <= tokenBudget) return tableCandidate
    // 仍超预算：逐档减少预览行，保留元数据/字段/总数/文件引用
    for (const previewRows of [AGENT_RUNTIME_LIMITS.toolOutputPreviewRows, 12, 6, 3, 1, 0]) {
      // 生成摘要候选
      const summaryCandidate = finalizeShapedPayload(wrapped, summarizePayloadNode(payload, previewRows), dataFile)
      // 找到预算内的预览档位直接返回
      if (estimateToolValueTokens(summaryCandidate) <= tokenBudget) return summaryCandidate
    }
    // 极端情况仍超预算：生成摘要文本并按 token 预算头尾截断，保证不超出上下文
    return truncateTextToTokenBudget(serializeForTokenEstimate(summarizePayloadNode(payload, 0)), tokenBudget, buildSpillNote(options))
  }
  // 其他基础类型走头尾截断兜底
  return truncateTextToTokenBudget(serializeForTokenEstimate(value), tokenBudget, buildSpillNote(options))
}

/** 阶段 21S：把过长工具结果裁剪为“头 + 省略提示 + 尾”，避免只保留头部丢掉后续关键结果（显式字符上限测试与兼容工具）。 */
export function truncateToolOutput(
  value: unknown,
  maxChars: number = DEFAULT_TOOL_OUTPUT_MAX_CHARS,
  spill?: ToolOutputSpillInfo
): unknown {
  // 字符串直接按长度判断
  const text = typeof value === 'string' ? value : (() => {
    // 非字符串尝试 JSON 序列化
    try {
      return JSON.stringify(value ?? null)
    } catch {
      // 序列化失败退回 String
      return String(value)
    }
  })()
  // 未超过上限原样返回
  if (text.length <= maxChars) return value
  // 落盘路径（没有则提示模型缩小查询范围）
  const spillPath = spill?.relativePath?.trim() ?? ''
  // 根据是否落盘生成可操作提示
  const spillNote = spillPath
    ? `完整结果已保存到工作区文件 ${spillPath}，可用 file_read 读取`
    : '如需完整字段请缩小查询范围或分页重新调用，不要重复同一调用'
  // 截断提示包含完整原文长度，方便模型知道还有内容
  const marker = `\n[输出已截断：原始长度 ${text.length} 字符，保留开头与结尾；${spillNote}]\n`
  // 可用正文预算
  const available = Math.max(0, maxChars - marker.length)
  // 开头保留比例 65%，保证结果头部字段不丢
  const headChars = Math.floor(available * 0.65)
  // 结尾字符数
  const tailChars = Math.max(0, available - headChars)
  // 返回头尾拼接后的截断文本
  return `${text.slice(0, headChars)}${marker}${tailChars > 0 ? text.slice(-tailChars) : ''}`
}

/** 阶段 21S：把 JSON 值安全转换成可截断的字符串，用于工具输出二次裁剪。 */
function stringifyToolPayload(value: unknown): string {
  // 字符串直接返回
  if (typeof value === 'string') return value
  // 对象尝试 JSON 序列化
  try {
    // 保留可读 JSON
    return JSON.stringify(value ?? null)
  } catch {
    // 序列化失败退回 String
    return String(value ?? '')
  }
}

/** 阶段 21S：从不可信内容包装文本里提取内部 JSON 文本。 */
function extractUntrustedInnerText(content: string): { source: string; body: string } | null {
  // 匹配带 source 属性的 untrusted_content 边界
  const matched = content.match(/<untrusted_content\b[^>]*source="([^"]*)"[^>]*>([\s\S]*?)<\/untrusted_content>/i)
  // 未命中说明不是标准包装文本
  if (!matched) return null
  // 还原被包装器转义过的闭合标签（搜索正文里可能偶然出现）
  const body = matched[2].replace(/&lt;\/untrusted_content&gt;/gi, '</untrusted_content>')
  // 返回来源与内部正文
  return { source: matched[1] || 'web_search', body }
}

/** 把搜索返回的单条图片项压成高信号字段（url + 可选标题），避免 include_images 返回的图片字段被整段丢弃。 */
function compactSearchImageEntry(raw: unknown): { url: string; title?: string } | null {
  // 图片项可能是字符串 URL，也可能是 { url, title | description } 对象
  const row = asRecord(raw)
  // 字符串直接作为 URL，对象优先读取 url 再兼容 image_url / src
  const rawUrl = typeof raw === 'string' ? raw : String(row?.url ?? row?.image_url ?? row?.src ?? '')
  // URL 合并空白并裁剪到集中配置上限
  const url = clipText(rawUrl, AGENT_RUNTIME_LIMITS.searchOutputImageUrlMaxChars)
  // 没有可用 URL 直接忽略该项
  if (!url) return null
  // 标题/描述优先取 title，其次 description，并裁剪到集中配置上限
  const title = clipText(String(row?.title ?? row?.description ?? ''), AGENT_RUNTIME_LIMITS.searchOutputImageTitleMaxChars)
  // 有标题才附带字段，减少 JSON 体积
  return title ? { url, title } : { url }
}

/** 把搜索返回的未知扩展字段值裁剪为有界结构：保留标量/少量数组项/少量对象键，深层值序列化后按字符上限截断。 */
function compactExtraSearchFieldValue(value: unknown, depth = 0): unknown {
  // 字符串按集中上限裁剪，合并多余空白
  if (typeof value === 'string') return clipText(value, AGENT_RUNTIME_LIMITS.searchOutputExtraFieldValueMaxChars)
  // 数字、布尔、null 原样保留
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  // 数组：限制条数并递归裁剪
  if (Array.isArray(value)) {
    // 超过两层嵌套直接序列化裁剪成字符串，避免深层结构撑爆预算
    if (depth >= 2) return clipText(JSON.stringify(value), AGENT_RUNTIME_LIMITS.searchOutputExtraFieldValueMaxChars)
    // 只保留前 N 项并递归处理每一项
    return value
      .slice(0, AGENT_RUNTIME_LIMITS.searchOutputExtraFieldMaxItems)
      .map((item) => compactExtraSearchFieldValue(item, depth + 1))
  }
  // 对象：限制键数量并递归裁剪
  if (value && typeof value === 'object') {
    // 超过两层嵌套直接序列化裁剪成字符串
    if (depth >= 2) return clipText(JSON.stringify(value), AGENT_RUNTIME_LIMITS.searchOutputExtraFieldValueMaxChars)
    // 收集裁剪后的对象字段
    const output: Record<string, unknown> = {}
    // 只遍历前 N 个键
    for (const key of Object.keys(value as Record<string, unknown>).slice(0, AGENT_RUNTIME_LIMITS.searchOutputExtraFieldMaxKeys)) {
      // 逐键递归裁剪
      output[key] = compactExtraSearchFieldValue((value as Record<string, unknown>)[key], depth + 1)
    }
    // 返回裁剪后的对象
    return output
  }
  // 其余类型（undefined/function/symbol）转字符串裁剪
  return clipText(String(value ?? ''), AGENT_RUNTIME_LIMITS.searchOutputExtraFieldValueMaxChars)
}

/** 提取搜索 JSON 中除核心字段外的未知顶层字段并按总字符预算裁剪，未保留的字段名记入 _omittedFields 供模型缩小查询。 */
function compactSearchExtraFields(record: Record<string, unknown>): { fields: Record<string, unknown>; omitted: string[] } {
  // 已由搜索压缩逻辑专门处理的字段集合
  const handled = new Set(['query', 'answer', 'images', 'results'])
  // 保留的扩展字段
  const fields: Record<string, unknown> = {}
  // 因超出预算未保留的扩展字段名
  const omitted: string[] = []
  // 已占用字符数
  let usedChars = 0
  // 按原始字段顺序遍历
  for (const key of Object.keys(record)) {
    // 核心字段跳过
    if (handled.has(key)) continue
    // 字段值裁剪为有界结构
    const compacted = compactExtraSearchFieldValue(record[key])
    // 估算该字段序列化后的体积
    let fieldChars = 0
    // 序列化失败按 0 处理，后续仍会加入并受总长度兜底约束
    try {
      // 含键名的紧凑 JSON 长度
      fieldChars = JSON.stringify({ [key]: compacted }).length
    } catch {
      // 序列化异常按超预算处理
      fieldChars = Number.MAX_SAFE_INTEGER
    }
    // 超出扩展字段总预算：只记录字段名，不再保留字段值
    if (usedChars + fieldChars > AGENT_RUNTIME_LIMITS.searchOutputExtraFieldsMaxChars) {
      // 保存被省略字段名
      omitted.push(key)
      // 继续尝试后续较小字段
      continue
    }
    // 预算内保留字段
    fields[key] = compacted
    // 累加已用字符数
    usedChars += fieldChars
  }
  // 返回保留的字段与省略字段名
  return { fields, omitted }
}

/** 修复：把搜索 JSON 压缩为“查询 + 回答摘要 + 图片链接 + 高信号扩展字段 + 前 N 条标题/URL/片段”，再重新包回不可信边界，未知顶层字段不再整字段丢弃。 */
function compactSearchJsonText(source: string, rawText: string): string | null {
  // 尝试解析 JSON
  let parsed: unknown
  try {
    // 去掉可能存在的截断尾巴后再解析
    parsed = JSON.parse(rawText.trim())
  } catch {
    // 解析失败不做结构化处理，走通用裁剪
    return null
  }
  // 只处理对象载荷
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  // 读取对象字段
  const record = parsed as Record<string, unknown>
  // 原始结果数组
  const rawResults = Array.isArray(record.results) ? record.results : []
  // 原始图片数组（Tavily include_images=true 时返回字符串或 { url, title } 列表）
  const rawImages = Array.isArray(record.images) ? record.images : []
  // 图片项逐个裁剪字段并限制条数，保留高信号图片链接而不是整字段丢弃
  const compactImages = rawImages
    .map((item) => compactSearchImageEntry(item))
    .filter((item): item is { url: string; title?: string } => item !== null)
    .slice(0, AGENT_RUNTIME_LIMITS.searchOutputMaxImages)
  // 未知顶层扩展字段（citations、videos、knowledge_graph 等）按统一有界策略保留
  const { fields: extraFields, omitted: omittedExtraFields } = compactSearchExtraFields(record)
  // 是否有扩展字段需要保留
  const hasExtraFields = Object.keys(extraFields).length > 0 || omittedExtraFields.length > 0
  // 回答摘要限制长度
  const answer = typeof record.answer === 'string' ? clipText(record.answer, AGENT_RUNTIME_LIMITS.searchOutputAnswerMaxChars) : ''
  // 查询词限制长度
  const query = typeof record.query === 'string' ? clipText(record.query, 300) : ''
  // 结果摘要按档位逐步压缩（先保图片与 top N 结果，避免超长时在包装阶段被头截断破坏 JSON）
  const snippetCaps = [AGENT_RUNTIME_LIMITS.searchOutputSnippetMaxChars, 240, 160, 100, 60, 30, 0]
  // 图片条数候选档位：先全部保留，仍超长时再逐档减少（去重避免重复尝试）
  const imageCountCaps = compactImages.length > 0
    ? [...new Set([compactImages.length, Math.min(compactImages.length, 5), Math.min(compactImages.length, 3), 1])]
    : [0]
  // 扩展字段候选档位：优先保留扩展字段，极端超长时才降级为仅列字段名
  const extraAttempts = hasExtraFields
    ? [
        { fields: extraFields, omitted: omittedExtraFields },
        { fields: {}, omitted: [...Object.keys(extraFields), ...omittedExtraFields] }
      ]
    : [{ fields: {}, omitted: [] }]
  // 记录最后一组候选，极端情况兜底返回
  let lastWrapped = ''
  // 先尝试保留扩展字段，再尝试降级
  for (const extraAttempt of extraAttempts) {
    // 逐档尝试，命中集中字符上限即返回
    for (const imageCount of imageCountCaps) {
      // 当前档位的图片列表
      const images = compactImages.slice(0, imageCount)
      // 摘要长度逐档压缩
      for (const snippetCap of snippetCaps) {
        // 压缩结果数组（标题/URL 限制长度，正文按当前档位截断）
        const compactResults = rawResults
          .slice(0, AGENT_RUNTIME_LIMITS.searchOutputMaxResults)
          .map((item) => {
            // 非对象结果跳过
            if (!item || typeof item !== 'object') return null
            // 转成记录读取字段
            const row = item as Record<string, unknown>
            // 标题限制长度
            const title = clipText(String(row.title ?? ''), 140)
            // URL 只保留必要长度
            const url = clipText(String(row.url ?? ''), 500)
            // 正文片段按当前档位限制长度，避免整页正文进入上下文
            const snippet = snippetCap > 0 ? clipText(String(row.content ?? row.snippet ?? row.description ?? ''), snippetCap) : ''
            // 返回精简条目
            return { title, url, snippet }
          })
          .filter(Boolean)
        // 组装紧凑载荷：images、扩展字段放在 results 之前，超长截断时优先保留高信号字段
        const compactPayload = {
          query,
          ...(answer ? { answer } : {}),
          ...(images.length > 0 ? { images } : {}),
          ...extraAttempt.fields,
          ...(extraAttempt.omitted.length > 0 ? { _omittedFields: extraAttempt.omitted } : {}),
          results: compactResults
        }
        // 重新用统一不可信边界包装，保持安全声明和 source 信息
        lastWrapped = wrapUntrustedContent('mcp_tool_result', source, JSON.stringify(compactPayload), {
          // 搜索回填总长度受集中配置约束
          maxChars: AGENT_RUNTIME_LIMITS.searchOutputMaxChars
        })
        // 未超上限说明 JSON 完整，直接返回
        if (lastWrapped.length <= AGENT_RUNTIME_LIMITS.searchOutputMaxChars) return lastWrapped
      }
    }
  }
  // 全部档位仍超限（极端超长图片 URL 等）：返回最后一组候选，由包装器按安全上限截断
  return lastWrapped
}

/** 阶段 21S：估算工具 schema 列表占用 token，用于把系统提示词与工具定义计入上下文预算。 */
export function estimateToolSchemaTokens(
  tools: Array<{ name: string; description?: string; inputSchema?: unknown }>
): number {
  // 没有工具不占预算
  if (!tools || tools.length === 0) return 0
  // 只序列化名称、描述与参数 schema，避免函数等不可序列化字段干扰
  const payload = tools.map((item) => ({
    name: item.name,
    description: item.description ?? '',
    inputSchema: item.inputSchema ?? null
  }))
  // 用同一套文本估算规则计算 token
  try {
    // JSON 序列化后估算
    return estimateTextTokens(JSON.stringify(payload))
  } catch {
    // 序列化失败按工具数量给保守估算
    return tools.length * 200
  }
}

/** 运行中模型消息压缩结果（阶段 15：AI SDK ModelMessage 版本）。 */
export interface ModelContextBudgetResult {
  // 压缩后保留的最近消息
  messages: unknown[]
  // 被压缩早期消息的本地摘要
  summary: string
  // 是否发生压缩
  compacted: boolean
  // 被压缩掉的消息条数
  droppedCount: number
  // 被压缩掉的早期原始消息（模型消息格式），供运行中智能摘要模式生成结构化模型摘要
  droppedMessages?: unknown[]
  // 保留消息的估算 token 数
  estimatedTokens: number
}

/** 读取任意对象的字段，非对象返回 null。 */
function asRecord(value: unknown): Record<string, unknown> | null {
  // 仅对象且非数组可用
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/** 截断单段文本并合并空白，用于摘要输入。 */
function clipText(text: string, maxChars: number): string {
  // 合并连续空白
  const compact = text.replace(/\s+/g, ' ').trim()
  // 空串直接返回
  if (!compact) return ''
  // 超长截断并加省略号
  return compact.length > maxChars ? `${compact.slice(0, maxChars)}…` : compact
}

/** 把 JSON 值转成短文本，用于工具调用入参与结果摘要。 */
function stringifyForSummary(value: unknown, maxChars: number): string {
  // 字符串直接截断
  if (typeof value === 'string') return clipText(value, maxChars)
  // 其他值序列化
  try {
    // JSON 序列化后截断
    return clipText(JSON.stringify(value ?? ''), maxChars)
  } catch {
    // 循环引用等序列化失败退回字符串
    return clipText(String(value ?? ''), maxChars)
  }
}

/** 从一条 AI SDK ModelMessage 提取可读文本（正文、工具调用、工具结果、图片占位）。 */
export function extractModelMessageText(message: unknown): string {
  // 纯字符串消息直接返回
  if (typeof message === 'string') return message
  // 读取消息对象
  const record = asRecord(message)
  // 非对象无内容
  if (!record) return ''
  // 读取 content 字段
  const content = record.content
  // 字符串正文
  if (typeof content === 'string') return content
  // 数组形式的内容片段
  if (Array.isArray(content)) {
    // 逐个片段转文本
    const parts = content.map((part) => {
      // 字符串片段直接使用
      if (typeof part === 'string') return part
      // 读取片段对象
      const item = asRecord(part)
      // 非对象跳过
      if (!item) return ''
      // 片段类型
      const type = String(item.type ?? '')
      // 普通文本
      if (type === 'text') return String(item.text ?? '')
      // 思考文本不进入摘要，避免浪费预算
      if (type === 'reasoning') return ''
      // 图片只保留占位说明
      if (type === 'image' || type === 'file') return '[图片或文件]'
      // 工具调用：工具名 + 入参
      if (type === 'tool-call') {
        // 工具名
        const toolName = String(item.toolName ?? 'unknown')
        // 入参摘要
        const input = stringifyForSummary(item.input, 400)
        // 返回可读描述
        return `调用工具 ${toolName}，参数 ${input}`
      }
      // 工具结果：工具名 + 输出
      if (type === 'tool-result') {
        // 工具名
        const toolName = String(item.toolName ?? 'unknown')
        // 原始输出对象
        const rawOutput = item.output ?? item.result
        // 输出摘要
        const output = stringifyForSummary(rawOutput, 600)
        // 提取输出中引用的 .agent-data 数据文件，避免摘要后丢失数据入口
        const dataRefs = extractDataArtifactReferences(stringifyToolOutputRaw(rawOutput)).slice(0, 6)
        // 返回可读描述；存在数据文件时明确附带路径
        return `工具 ${toolName} 返回 ${output}${dataRefs.length > 0 ? `（完整数据文件：${dataRefs.join('、')}）` : ''}`
      }
      // 其他片段序列化兜底
      return stringifyForSummary(item, 300)
    })
    // 过滤空片段并拼接
    return parts.filter(Boolean).join(' ')
  }
  // 没有可读正文时序列化整个消息兜底
  return stringifyForSummary(record, 800)
}

/** 估算一条 AI SDK ModelMessage 占用 token（正文与工具载荷 + 固定消息开销）。 */
export function estimateModelMessageTokens(message: unknown): number {
  // 提取可读文本后按统一口径估算
  return estimateTextTokens(extractModelMessageText(message)) + 8
}

/** 估算整段 AI SDK ModelMessage 数组占用 token。 */
export function estimateModelMessagesTokens(messages: unknown[]): number {
  // 逐条累计
  return messages.reduce<number>((total, message) => total + estimateModelMessageTokens(message), 0)
}

/** 读取一条模型消息的角色，非法值返回空串。 */
function modelMessageRole(message: unknown): string {
  // 读取对象里的 role 字段
  const record = asRecord(message)
  // 返回小写角色
  return String(record?.role ?? '').toLowerCase()
}

/**
 * 运行中动态压缩 AI SDK 消息数组：
 * - 从最新消息往前保留到预算用尽，至少保留最近 minKeepMessages 条（默认 2 条，保住当前工具调用与结果）；
 * - 不把 tool 结果消息单独留在开头，避免裁剪后出现孤立的工具结果；
 * - 被丢弃的早期消息压成本地提取式摘要，支持把旧摘要合并进新摘要。
 */
export function compactModelMessages(
  messages: unknown[],
  options: ContextBudgetOptions & { previousSummary?: string }
): ModelContextBudgetResult {
  // 预算下限 1000，避免极端配置导致全部消息被裁空
  const budget = Math.max(1000, Math.floor(options.maxTokens || DEFAULT_MESSAGE_TOKEN_BUDGET))
  // 至少保留最近 2 条，保证最近一次工具调用和工具结果成对保留
  const minKeep = Math.max(2, Math.floor(options.minKeepMessages ?? 2))
  // 摘要字符上限
  const summaryMaxChars = Math.max(200, Math.floor(options.summaryMaxChars ?? 1800))
  // 空数组直接返回
  if (messages.length === 0) {
    return { messages: [], summary: '', compacted: false, droppedCount: 0, estimatedTokens: 0 }
  }
  // 保留消息的起始下标
  let startIndex = messages.length
  // 已保留消息估算 token
  let usedTokens = 0
  // 从最新消息向前遍历
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    // 当前消息估算 token
    const cost = estimateModelMessageTokens(messages[index])
    // 当前已保留条数
    const keptCount = messages.length - startIndex
    // 达到最少保留条数后，再超预算就停止保留更早消息
    if (keptCount >= minKeep && usedTokens + cost > budget) break
    // 保留当前消息
    startIndex = index
    // 累计 token
    usedTokens += cost
  }
  // 没有裁掉任何消息：无需压缩
  if (startIndex === 0) {
    return { messages, summary: '', compacted: false, droppedCount: 0, droppedMessages: [], estimatedTokens: usedTokens }
  }
  // 如果裁剪起点是 tool 结果消息，向前补齐其 assistant 工具调用，避免孤立工具结果
  while (startIndex > 0 && modelMessageRole(messages[startIndex]) === 'tool') {
    // 向前移动一位，把对应的 assistant tool-call 一起保留
    startIndex -= 1
    // 重新累计估算 token，保持返回值准确
    usedTokens += estimateModelMessageTokens(messages[startIndex])
  }
  // 被丢弃的早期消息
  const dropped = messages.slice(0, startIndex)
  // 保留的最近消息
  const kept = messages.slice(startIndex)
  // 逐条生成早期消息摘要行
  const lines: string[] = []
  // 遍历被丢弃消息
  for (const message of dropped) {
    // 读取角色
    const role = modelMessageRole(message)
    // 角色中文标签
    const label = role === 'user' ? '用户' : role === 'assistant' ? '助手' : role === 'tool' ? '工具' : '系统'
    // 阶段 21S：单条历史消息也保留开头与结尾，避免长消息结论被截掉后摘要失真
    const text = clipTextWithHeadTail(extractModelMessageText(message), 600, 0.4)
    // 空内容跳过
    if (!text) continue
    // 追加摘要行
    lines.push(`- ${label}：${text}`)
  }
  // 旧摘要与新摘要合并
  const previous = (options.previousSummary ?? '').trim()
  // 组装完整摘要
  let summary = [previous, lines.join('\n')].filter(Boolean).join('\n')
  // 阶段 21S：超出上限时保留开头目标与结尾最新内容，避免只截尾部丢掉最初用户目标
  if (summary.length > summaryMaxChars) {
    summary = clipTextWithHeadTail(summary, summaryMaxChars, 0.35)
  }
  // 返回压缩结果
  return {
    messages: kept,
    summary,
    compacted: true,
    droppedCount: dropped.length,
    droppedMessages: dropped,
    estimatedTokens: estimateModelMessagesTokens(kept)
  }
}

/** 阶段 17D：旧工具输出微压缩结果。 */
export interface MicroCompactResult {
  /** 微压缩后的消息数组（不修改原数组） */
  messages: unknown[]
  /** 被微压缩的工具结果数量 */
  changedCount: number
  /** 估算节省的 token 数 */
  savedTokens: number
  /** 微压缩后估算 token */
  estimatedTokens: number
}

/** 把工具结果 output 转为原始文本，用于判断是否超出微压缩上限。 */
function stringifyToolOutputRaw(output: unknown): string {
  // 字符串直接使用
  if (typeof output === 'string') return output
  // AI SDK 新版文本输出结构 { type: 'text', value: string }
  const record = asRecord(output)
  // 文本结构直接取 value
  if (record && record.type === 'text' && typeof record.value === 'string') return record.value
  // 其他结构 JSON 序列化
  try {
    // JSON 文本
    return JSON.stringify(output ?? '')
  } catch {
    // 循环引用兜底
    return String(output ?? '')
  }
}

/** 生成截断后的工具结果 output，尽量保持原结构类型。 */
function buildClippedToolOutput(output: unknown, clippedText: string): unknown {
  // 原 output 是字符串时直接返回截断字符串
  if (typeof output === 'string') return clippedText
  // 原 output 是 { type: 'text', value } 时保留类型
  const record = asRecord(output)
  // 文本结构保留其他字段，仅替换 value
  if (record && record.type === 'text') return { ...record, value: clippedText }
  // 其他对象统一转为标准文本输出结构
  return { type: 'text', value: clippedText }
}

/**
 * 阶段 17D：微压缩较早工具输出（不调用模型、不丢弃消息）。
 * 保留最近 keepRecentToolOutputs 条工具结果完整，其余工具结果超过 maxChars 的部分截断，
 * 使上下文在进入昂贵的摘要压缩前先通过轻量裁剪降低占用。
 */
export function microCompactModelMessages(
  messages: unknown[],
  options: { keepRecentToolOutputs?: number; maxChars?: number } = {}
): MicroCompactResult {
  // 保留完整的最近工具输出条数，至少 0
  const keepRecent = Math.max(0, Math.floor(options.keepRecentToolOutputs ?? AGENT_RUNTIME_LIMITS.microCompactKeepRecentToolOutputs))
  // 旧工具输出保留字符上限
  const maxChars = Math.max(100, Math.floor(options.maxChars ?? AGENT_RUNTIME_LIMITS.microCompactOldToolOutputMaxChars))
  // 先找出所有工具消息下标
  const toolIndexes: number[] = []
  // 遍历消息收集下标
  for (let index = 0; index < messages.length; index += 1) {
    // 只处理 tool 角色消息
    if (modelMessageRole(messages[index]) === 'tool') toolIndexes.push(index)
  }
  // 需要微压缩的工具消息下标集合（排除最近若干条）
  const targetIndexes = new Set(toolIndexes.slice(0, Math.max(0, toolIndexes.length - keepRecent)))
  // 需要裁剪时逐条克隆并替换工具结果载荷
  let changedCount = 0
  // 估算节省 token
  let savedTokens = 0
  // 生成新消息数组
  const nextMessages = messages.map((message, index) => {
    // 非目标工具消息原样保留
    if (!targetIndexes.has(index)) return message
    // 读取消息对象
    const record = asRecord(message)
    // 非对象原样保留
    if (!record || !Array.isArray(record.content)) return message
    // 标记当前消息是否有改动
    let changed = false
    // 克隆内容数组并逐片段检查
    const nextContent = record.content.map((part) => {
      // 读取片段对象
      const partRecord = asRecord(part)
      // 非对象或非工具结果片段跳过
      if (!partRecord || partRecord.type !== 'tool-result') return part
      // 原始输出文本
      const rawOutput = partRecord.output ?? partRecord.result
      // 转文本判断长度
      const rawText = stringifyToolOutputRaw(rawOutput)
      // 未超上限不裁剪
      if (rawText.length <= maxChars) return part
      // 提取原始输出中引用的 .agent-data 文件路径（截断后也必须保留数据入口）
      const dataRefs = extractDataArtifactReferences(rawText)
      // 数据文件引用说明（存在时附加到压缩标记）
      const dataRefNote = dataRefs.length > 0 ? `；完整数据文件引用：${dataRefs.join('、')}（可用 file_read 或 run_python_script 继续读取）` : ''
      // 截断并标注（明确告知模型这是压缩后的旧输出，同时保留数据文件路径）
      const clippedText = `${rawText.slice(0, maxChars)}\n[旧工具输出已微压缩：原始长度 ${rawText.length} 字符，保留前 ${maxChars} 字符${dataRefNote}]`
      // 标记改动
      changed = true
      // 估算原始与压缩后 token 差（按单片段字符估算）
      savedTokens += Math.max(0, estimateTextTokens(rawText) - estimateTextTokens(clippedText))
      // 返回替换后的工具结果片段
      return { ...partRecord, output: buildClippedToolOutput(rawOutput, clippedText) }
    })
    // 无改动返回原消息
    if (!changed) return message
    // 计数加一
    changedCount += 1
    // 返回克隆后的消息
    return { ...record, content: nextContent }
  })
  // 返回微压缩结果（未改动时保持原引用）
  const finalMessages = changedCount > 0 ? nextMessages : messages
  // 返回结果
  return {
    messages: finalMessages,
    changedCount,
    savedTokens,
    estimatedTokens: estimateModelMessagesTokens(finalMessages)
  }
}

/** 阶段 17D：分层上下文压缩流水线选项。 */
export interface ContextCompactionPipelineOptions extends ContextBudgetOptions {
  /** 已存在的旧摘要，传入后合并到新摘要 */
  previousSummary?: string
  /** 微压缩保留完整的最近工具输出条数 */
  keepRecentToolOutputs?: number
  /** 微压缩旧工具输出字符上限 */
  oldToolOutputMaxChars?: number
}

/** 阶段 17D：分层上下文压缩流水线结果。 */
export interface ContextCompactionPipelineResult extends ModelContextBudgetResult {
  /** 是否执行了旧工具输出微压缩 */
  microCompacted: boolean
  /** 被微压缩的工具消息数 */
  microChangedCount: number
  /** 最终生效的压缩阶段 */
  stage: 'none' | 'micro' | 'summary'
}

/**
 * 阶段 17D：上下文分层压缩流水线。
 * 1. 未超预算：不处理；
 * 2. 超预算：先微压缩较早工具输出（保留最近工具输出完整）；
 * 3. 微压缩后仍超预算：再对早期消息执行摘要压缩。
 */
export function runContextCompactionPipeline(
  messages: unknown[],
  options: ContextCompactionPipelineOptions
): ContextCompactionPipelineResult {
  // 预算下限 1000
  const budget = Math.max(1000, Math.floor(options.maxTokens || DEFAULT_MESSAGE_TOKEN_BUDGET))
  // 空数组直接返回
  if (messages.length === 0) {
    return { messages: [], summary: '', compacted: false, droppedCount: 0, estimatedTokens: 0, microCompacted: false, microChangedCount: 0, stage: 'none' }
  }
  // 流水线入口原始估算
  const beforeTokens = estimateModelMessagesTokens(messages)
  // 未超预算直接返回（调用方也可以自行把握触发阈值）
  if (beforeTokens <= budget) {
    return { messages, summary: '', compacted: false, droppedCount: 0, estimatedTokens: beforeTokens, microCompacted: false, microChangedCount: 0, stage: 'none' }
  }
  // 第一步：轻量微压缩旧工具输出
  const micro = microCompactModelMessages(messages, {
    keepRecentToolOutputs: options.keepRecentToolOutputs,
    maxChars: options.oldToolOutputMaxChars
  })
  // 微压缩后已回到预算内则停止，避免不必要摘要
  if (micro.changedCount > 0 && micro.estimatedTokens <= budget) {
    return {
      messages: micro.messages,
      summary: '',
      compacted: true,
      droppedCount: 0,
      estimatedTokens: micro.estimatedTokens,
      microCompacted: true,
      microChangedCount: micro.changedCount,
      stage: 'micro'
    }
  }
  // 第二步：在微压缩结果上执行摘要压缩
  const summaryResult = compactModelMessages(micro.changedCount > 0 ? micro.messages : messages, {
    maxTokens: budget,
    minKeepMessages: options.minKeepMessages,
    summaryMaxChars: options.summaryMaxChars,
    previousSummary: options.previousSummary
  })
  // 摘要压缩成功时返回摘要阶段结果
  if (summaryResult.compacted) {
    return {
      ...summaryResult,
      microCompacted: micro.changedCount > 0,
      microChangedCount: micro.changedCount,
      stage: 'summary'
    }
  }
  // 摘要无法再裁但微压缩有效时，返回微压缩结果
  if (micro.changedCount > 0) {
    return {
      messages: micro.messages,
      summary: '',
      compacted: true,
      droppedCount: 0,
      estimatedTokens: micro.estimatedTokens,
      microCompacted: true,
      microChangedCount: micro.changedCount,
      stage: 'micro'
    }
  }
  // 两层都未产生变化
  return { ...summaryResult, microCompacted: false, microChangedCount: 0, stage: 'none' }
}