/**
 * 阶段 17B：长期记忆本地语义召回与衰减纯函数模块。
 * - 不调用任何远程 embedding 服务，使用中文二元组 + ASCII 词袋特征向量做余弦相似度；
 * - 结合置信度、重要度、时间衰减、访问强化与项目级优先级做混合排序；
 * - 提供近重复判断与冲突检测（否定极性变化、数值变化、相反词），供仓储层取消歧义；
 * - 所有函数无副作用、可离线单测，参数阈值集中来自 AGENT_RUNTIME_LIMITS。
 */
import type { MemoryItemView } from '@shared/models'
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'

/** 记忆衰减最小倍率：时间再久也保留基础权重，衰减只是排序偏置而非过滤器。 */
export const MEMORY_DECAY_MIN_FACTOR = 0.35
/** 单日毫秒数，用于把时间差换算为天数。 */
export const MS_PER_DAY = 24 * 60 * 60 * 1000

/** 把数值收敛到 0~1。 */
export function clamp01(value: number): number {
  // 非有限数按 0 处理
  if (!Number.isFinite(value)) return 0
  // 限制上下界
  return Math.max(0, Math.min(1, value))
}

/** 把文本规范化为小写、去空白与标点，用于精确匹配和去重。 */
export function normalizeForDedupe(text: string): string {
  // 转小写后去掉所有空白与常见中英文标点
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s，。！？；：、,.!?;:'"“”‘’（）()【】\[\]—\-_/\\]+/g, '')
}

/** 判断两条记忆是否构成近重复：完全相同，或短串包含于长串且长度占比 >= 70%。 */
export function isNearDuplicateMemory(a: string, b: string): boolean {
  // 规范化两条文本
  const left = normalizeForDedupe(a)
  // 规范化第二条
  const right = normalizeForDedupe(b)
  // 空内容不算重复
  if (!left || !right) return false
  // 完全一致视为重复
  if (left === right) return true
  // 找出较短与较长文本
  const shorter = left.length <= right.length ? left : right
  // 较长文本
  const longer = left.length <= right.length ? right : left
  // 短串过短时避免误判
  if (shorter.length < 6) return false
  // 高占比包含关系视为近重复
  return longer.includes(shorter) && shorter.length / longer.length >= 0.7
}

/** 把文本切成检索特征词：中文按连续片段切二元组，英文/数字按单词切分。 */
export function tokenizeMemoryText(text: string): string[] {
  // 规范化小写并保留中文、字母数字与空格作为分隔
  const normalized = String(text ?? '')
    .toLowerCase()
    .replace(/[^\u4e00-\u9fff a-z0-9]+/g, ' ')
  // 结果词列表
  const tokens: string[] = []
  // 提取所有中文连续片段
  for (const run of normalized.match(/[\u4e00-\u9fff]+/g) ?? []) {
    // 单字片段直接保留
    if (run.length === 1) {
      // 收集单字
      tokens.push(run)
      // 继续下一个片段
      continue
    }
    // 连续片段切二元组，兼顾召回与区分度
    for (let index = 0; index < run.length - 1; index += 1) {
      // 收集当前二元组
      tokens.push(run.slice(index, index + 2))
    }
  }
  // 提取英文与数字词（长度至少 2，避免噪声）
  for (const word of normalized.match(/[a-z0-9]{2,}/g) ?? []) {
    // 收集英文/数字词
    tokens.push(word)
  }
  // 返回特征词
  return tokens
}

/** 把词列表转成带权词频向量；标签词权重更高，避免只靠正文漏召回。 */
export function buildMemoryVector(content: string, tags: string[] = []): Map<string, number> {
  // 特征向量表
  const vector = new Map<string, number>()
  // 累加正文特征
  for (const token of tokenizeMemoryText(content)) {
    // 正文词权重 1
    vector.set(token, (vector.get(token) ?? 0) + 1)
  }
  // 累加标签特征
  for (const tag of tags) {
    // 标签切词
    for (const token of tokenizeMemoryText(tag)) {
      // 标签词权重 2，提升标签召回
      vector.set(token, (vector.get(token) ?? 0) + 2)
    }
  }
  // 返回向量
  return vector
}

/** 计算两个词频向量的余弦相似度，范围 0~1。 */
export function featureCosineSimilarity(left: Map<string, number>, right: Map<string, number>): number {
  // 任一向量为空相似度为 0
  if (left.size === 0 || right.size === 0) return 0
  // 点积
  let dot = 0
  // 左向量模长平方
  let leftNorm = 0
  // 右向量模长平方
  let rightNorm = 0
  // 遍历左向量
  for (const [token, weight] of left) {
    // 点积只累加共同词
    dot += weight * (right.get(token) ?? 0)
    // 累加左模长
    leftNorm += weight * weight
  }
  // 遍历右向量
  for (const weight of right.values()) {
    // 累加右模长
    rightNorm += weight * weight
  }
  // 零向量保护
  if (leftNorm === 0 || rightNorm === 0) return 0
  // 余弦相似度
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm))
}

/** 计算记忆正文与查询的余弦相似度；标签参与向量构建。 */
export function memorySimilarity(content: string, tags: string[], query: string): number {
  // 空查询无相似度
  if (!String(query ?? '').trim()) return 0
  // 构建记忆向量
  const memoryVector = buildMemoryVector(content, tags)
  // 构建查询向量
  const queryVector = buildMemoryVector(query, [])
  // 返回相似度
  return featureCosineSimilarity(memoryVector, queryVector)
}

/** 提取文本里的阿拉伯数字集合，用于识别“预算 300 万 -> 500 万”这类数值冲突。 */
export function extractNumbers(text: string): string[] {
  // 匹配整数或小数
  const matches = String(text ?? '').match(/\d+(?:\.\d+)?/g) ?? []
  // 去重并返回
  return [...new Set(matches)]
}

/** 判断文本是否带否定极性词。 */
export function hasNegationPolarity(text: string): boolean {
  // 中英文常见否定/禁止表达
  return /(不[要再是用会能]?|别|勿|禁止|避免|无需|不用|没有|未|非|never|not|don't|avoid)/i.test(String(text ?? ''))
}

/** 常见相反词对：只在一方出现另一方的反义词时视为冲突信号。 */
const OPPOSITE_PAIRS: Array<[string, string]> = [
  ['喜欢', '讨厌'],
  ['偏好', '排斥'],
  ['允许', '禁止'],
  ['开启', '关闭'],
  ['必须', '无需'],
  ['接受', '拒绝'],
  ['优先', '不要']
]

/** 记忆冲突检测结果。 */
export interface MemoryConflictResult {
  /** 是否判定为冲突 */
  conflict: boolean
  /** 两条记忆的特征相似度 */
  similarity: number
  /** 冲突原因；未冲突为空串 */
  reason: string
}

/** 检测新旧记忆是否冲突：高相似 + 否定极性变化 / 数值变化 / 相反词。 */
export function detectMemoryConflict(oldContent: string, newContent: string, oldTags: string[] = [], newTags: string[] = []): MemoryConflictResult {
  // 计算特征相似度
  const similarity = memorySimilarity(oldContent, oldTags, newContent)
  // 低于冲突相似度阈值不判冲突
  if (similarity < AGENT_RUNTIME_LIMITS.memoryConflictSimilarityThreshold) {
    // 返回不冲突
    return { conflict: false, similarity, reason: '' }
  }
  // 旧文本否定极性
  const oldNegated = hasNegationPolarity(oldContent)
  // 新文本否定极性
  const newNegated = hasNegationPolarity(newContent)
  // 否定极性发生翻转视为冲突
  if (oldNegated !== newNegated) {
    // 返回冲突及原因
    return { conflict: true, similarity, reason: '否定极性变化' }
  }
  // 新旧数字集合
  const oldNumbers = extractNumbers(oldContent)
  // 新数字集合
  const newNumbers = extractNumbers(newContent)
  // 双方都有数字且集合不同视为数值冲突
  if (oldNumbers.length > 0 && newNumbers.length > 0) {
    // 判断数字集合是否完全一致
    const sameNumbers = oldNumbers.length === newNumbers.length && oldNumbers.every((item) => newNumbers.includes(item))
    // 不一致则冲突
    if (!sameNumbers) {
      // 返回冲突及原因
      return { conflict: true, similarity, reason: '数值变化' }
    }
  }
  // 检查常见相反词对
  for (const [left, right] of OPPOSITE_PAIRS) {
    // 旧文本含左词且新文本含右词
    const leftToRight = oldContent.includes(left) && newContent.includes(right) && !oldContent.includes(right)
    // 旧文本含右词且新文本含左词
    const rightToLeft = oldContent.includes(right) && newContent.includes(left) && !oldContent.includes(left)
    // 任一方向成立即冲突
    if (leftToRight || rightToLeft) {
      // 返回冲突及原因
      return { conflict: true, similarity, reason: '相反偏好' }
    }
  }
  // 未命中冲突规则
  return { conflict: false, similarity, reason: '' }
}

/** 把 ISO 时间解析成毫秒；空串或非法值返回 0。 */
export function parseMemoryTime(iso: string): number {
  // 空串直接返回 0
  if (!iso) return 0
  // 解析时间戳
  const value = Date.parse(iso)
  // 非法时间返回 0
  return Number.isFinite(value) ? value : 0
}

/** 计算记忆当前有效强度：置信度 × 重要度 × 时间衰减 + 访问强化，结果 0~1。 */
export function computeMemoryStrength(
  memory: Pick<MemoryItemView, 'confidence' | 'importance' | 'lastUsedAt' | 'useCount' | 'updatedAt' | 'createdAt'>,
  nowMs = Date.now()
): number {
  // 置信度收敛到 0~1
  const confidence = clamp01(memory.confidence)
  // 重要度收敛到 0~1
  const importance = clamp01(memory.importance)
  // 基础权重：置信度为主，重要度提供最多 40% 调节
  const base = confidence * (0.6 + 0.4 * importance)
  // 最近活跃时间优先取使用时间，其次更新时间，再次创建时间
  const referenceMs = parseMemoryTime(memory.lastUsedAt) || parseMemoryTime(memory.updatedAt) || parseMemoryTime(memory.createdAt) || nowMs
  // 计算距今天数，负数按 0
  const days = Math.max(0, (nowMs - referenceMs) / MS_PER_DAY)
  // 指数衰减：第 0 天为 1，半衰期后约 0.63，最低保留 0.35
  const decay = MEMORY_DECAY_MIN_FACTOR + (1 - MEMORY_DECAY_MIN_FACTOR) * Math.exp(-days / AGENT_RUNTIME_LIMITS.memoryDecayHalfLifeDays)
  // 访问强化加分，按次数累计并封顶
  const usageBoost = Math.min(AGENT_RUNTIME_LIMITS.memoryUsageMaxBoost, Math.max(0, memory.useCount) * AGENT_RUNTIME_LIMITS.memoryUsageBoostPerUse)
  // 合成并收敛到 0~1
  return clamp01(base * decay + usageBoost)
}

/** 单条记忆对查询的排序结果。 */
export interface MemoryRankScore {
  /** 综合得分，越大越靠前 */
  score: number
  /** 文本特征相似度 0~1 */
  similarity: number
  /** 是否直接包含查询串或命中标签 */
  directMatch: boolean
  /** 当前强度 0~1 */
  strength: number
}

/** 计算单条记忆与查询的综合得分：相似度 65% + 强度 35% + 项目级加分。 */
export function scoreMemoryForQuery(
  item: MemoryItemView,
  query: string,
  nowMs = Date.now(),
  scopeProjectId = '',
  semanticSimilarity?: number
): MemoryRankScore {
  // 规范化查询
  const normalizedQuery = normalizeForDedupe(query)
  // 规范化正文
  const normalizedContent = normalizeForDedupe(item.content)
  // 查询是否为空
  const hasQuery = normalizedQuery.length > 0
  // 直接包含查询串视为直接命中
  const contentContains = hasQuery && normalizedContent.includes(normalizedQuery)
  // 任一标签包含查询串视为直接命中
  const tagContains = hasQuery && item.tags.some((tag) => normalizeForDedupe(tag).includes(normalizedQuery))
  // 直接命中标记
  const directMatch = contentContains || tagContains
  // 计算词法特征相似度
  const lexical = hasQuery ? memorySimilarity(item.content, item.tags, query) : 0
  // 阶段 20D：有语义分时与词法分加权混合；无语义分退化为纯词法
  const semanticWeight = typeof semanticSimilarity === 'number' && Number.isFinite(semanticSimilarity)
    ? AGENT_RUNTIME_LIMITS.memoryEmbeddingWeight
    : 0
  // 混合相似度
  const similarity = semanticWeight > 0
    ? semanticWeight * (semanticSimilarity as number) + (1 - semanticWeight) * lexical
    : lexical
  // 计算当前强度
  const strength = computeMemoryStrength(item, nowMs)
  // 项目级记忆在当前项目下小幅加分
  const projectBoost = scopeProjectId && item.projectId === scopeProjectId ? AGENT_RUNTIME_LIMITS.memoryProjectBoost : 0
  // 直接命中给固定保底相似度，弥补短查询特征不足
  const effectiveSimilarity = directMatch ? Math.max(similarity, 0.35) : similarity
  // 综合得分：查询相关性与长期强度混合
  const score = hasQuery ? effectiveSimilarity * 0.65 + strength * 0.35 + projectBoost : strength + projectBoost
  // 返回评分明细
  return { score, similarity: effectiveSimilarity, directMatch, strength }
}

/** 排序候选条目；requireRelevance 为 true 时过滤与查询无关的条目。 */
export function rankMemoriesForQuery(
  items: MemoryItemView[],
  query: string,
  options: {
    // 当前时间毫秒
    nowMs?: number
    // 最多返回条数
    limit?: number
    // 是否过滤无关结果（memory_search 使用 true，系统提示词注入使用 false）
    requireRelevance?: boolean
    // 相关性阈值，默认来自集中配置
    minSimilarity?: number
    // 当前项目 ID，用于项目级排序加分
    projectId?: string
    // 阶段 20D：记忆 ID -> 语义相似度映射（缺失项自动退化为纯词法）
    semanticScores?: Map<string, number>
  } = {}
): MemoryItemView[] {
  // 当前时间
  const nowMs = options.nowMs ?? Date.now()
  // 条数上限
  const limit = Math.max(1, Math.floor(options.limit ?? AGENT_RUNTIME_LIMITS.memoryPromptMaxItems))
  // 过滤非活跃记忆并评分
  const scored = items
    // 只保留活跃记忆
    .filter((item) => item.status === 'active')
    // 计算每条记忆得分
    .map((item) => ({ item, ...scoreMemoryForQuery(item, query, nowMs, options.projectId ?? '', options.semanticScores?.get(item.id)) }))
    // 非空查询且要求相关性时过滤无关项
    .filter((entry) => {
      // 不需要相关性过滤或查询为空时保留全部
      if (!options.requireRelevance || !String(query ?? '').trim()) return true
      // 直接命中或相似度达到阈值才保留
      return entry.directMatch || entry.similarity >= (options.minSimilarity ?? AGENT_RUNTIME_LIMITS.memorySearchMinSimilarity)
    })
    // 得分高者在前，同分按更新时间倒序
    .sort((left, right) => right.score - left.score || parseMemoryTime(right.item.updatedAt) - parseMemoryTime(left.item.updatedAt))
  // 截取前 limit 条
  return scored.slice(0, limit).map((entry) => entry.item)
}

/** 从可见记忆中剔除被项目级冲突/重复覆盖的账号级条目，保证同一项目只注入更具体的一条。 */
export function preferProjectOverrides(items: MemoryItemView[]): MemoryItemView[] {
  // 拆出项目级与账号级记忆
  const projectItems = items.filter((item) => item.projectId)
  // 账号级记忆
  const accountItems = items.filter((item) => !item.projectId)
  // 保留未被项目级覆盖的账号级记忆
  const keptAccount = accountItems.filter((accountItem) => {
    // 检查是否存在同内容/冲突的项目级记忆
    return !projectItems.some((projectItem) => {
      // 近重复视为覆盖
      if (isNearDuplicateMemory(accountItem.content, projectItem.content)) return true
      // 高相似且检测到冲突视为覆盖
      const conflict = detectMemoryConflict(accountItem.content, projectItem.content, accountItem.tags, projectItem.tags)
      // 冲突则覆盖
      return conflict.conflict
    })
  })
  // 项目级记忆 + 保留的账号级记忆
  return [...projectItems, ...keptAccount]
}