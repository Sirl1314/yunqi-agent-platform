/**
 * 专家候选召回器（阶段 33）：
 * - 词法召回：名称/别名精确命中 + 示例/摘要/场景字符二元组相似度 + 反例降权；
 * - 语义召回：由主进程注入本地 embedding 函数（失败/未加载自动跳过）；
 * - 融合：RRF（倒数排名融合）合并两路排序，输出 TopK 候选与候选分差。
 * 召回是零 Token 的确定性步骤，可完全离线单测。
 */
import type { MultiAgentSettings } from '../../../shared/multi-agent-config'
import type { SpecialistCard } from './types'

/** 单条召回结果。 */
export interface RetrievalHit {
  /** 命中的专家卡片 */
  card: SpecialistCard
  /** 词法得分 0~1 */
  lexicalScore: number
  /** 语义得分 0~1（未启用或失败为 0） */
  semanticScore: number
  /** 融合后排序得分 0~1 */
  score: number
}

/** embedding 注入函数：接收文本数组返回等长向量数组；不可用返回 null。 */
export type EmbedTextsFn = (texts: string[]) => Promise<number[][] | null>

/** 把文本归一化：转小写、去掉空白与常见标点，便于中文精确包含判断。 */
function normalizeText(text: string): string {
  // 小写并去掉所有非字母数字与汉字字符
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

/** 把文本切成字符二元组集合（中文短句相似度更稳定）。 */
function bigrams(normalized: string): Set<string> {
  // 结果集合
  const set = new Set<string>()
  // 长度不足 2 时用整串兜底
  if (normalized.length < 2) {
    // 非空才加入
    if (normalized) set.add(normalized)
    return set
  }
  // 逐个相邻两字组成二元组
  for (let index = 0; index < normalized.length - 1; index += 1) {
    // 截取相邻两个字符
    set.add(normalized.slice(index, index + 2))
  }
  // 返回集合
  return set
}

/** 计算两个文本的 Dice 系数（二元组集合重叠度），范围 0~1。 */
export function diceSimilarity(a: string, b: string): number {
  // 归一化后计算
  const left = bigrams(normalizeText(a))
  // 右侧二元组
  const right = bigrams(normalizeText(b))
  // 空集合不相似
  if (left.size === 0 || right.size === 0) return 0
  // 统计交集数量
  let overlap = 0
  for (const gram of left) {
    // 命中则累加
    if (right.has(gram)) overlap += 1
  }
  // Dice 公式：2*交集 / (|A|+|B|)
  return (2 * overlap) / (left.size + right.size)
}

/** 把专家卡片拼成用于 embedding 的短文本。 */
function cardEmbeddingText(card: SpecialistCard): string {
  // 合并名称、别名、业务域、摘要、场景与示例，限制长度
  return [
    card.name,
    card.aliases.join(' '),
    card.domain,
    card.summary,
    card.whenToUse.join(' '),
    card.examples.join(' ')
  ]
    .filter(Boolean)
    .join('；')
    .slice(0, 600)
}

/** 计算两个等长向量的余弦相似度并映射到 0~1，非法向量返回 0。 */
function cosineSimilarity(a: number[], b: number[]): number {
  // 长度不同或为空时视为不可比
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0
  // 点积
  let dot = 0
  // 左向量模平方
  let leftNorm = 0
  // 右向量模平方
  let rightNorm = 0
  // 逐维累加
  for (let index = 0; index < a.length; index += 1) {
    // 读取分量并兜底为 0
    const x = Number(a[index]) || 0
    // 右侧分量
    const y = Number(b[index]) || 0
    // 累加点积
    dot += x * y
    // 累加左模
    leftNorm += x * x
    // 累加右模
    rightNorm += y * y
  }
  // 零向量返回 0
  if (leftNorm === 0 || rightNorm === 0) return 0
  // 余弦值从 [-1,1] 线性映射到 [0,1]
  return Math.max(0, Math.min(1, (dot / Math.sqrt(leftNorm * rightNorm) + 1) / 2))
}

/** 计算单张卡片的词法得分（0~1）。 */
export function scoreLexical(query: string, card: SpecialistCard): number {
  // 归一化用户问题
  const q = normalizeText(query)
  // 空问题直接 0 分
  if (!q) return 0
  // 归一化名称
  const name = normalizeText(card.name)
  // 名称精确包含（长度 ≥2）给最高分
  let nameScore = 0
  if (name.length >= 2 && q.includes(name)) {
    // 名称命中权重最高
    nameScore = 0.96
  } else if (name) {
    // 否则按二元组相似度给中低分
    nameScore = diceSimilarity(query, card.name) * 0.55
  }
  // 别名最高命中分
  let aliasScore = 0
  for (const alias of card.aliases) {
    // 归一化别名
    const normalizedAlias = normalizeText(alias)
    // 过短别名不参与精确包含，避免单字误触
    if (normalizedAlias.length < 2) continue
    // 精确包含给高分
    if (q.includes(normalizedAlias)) {
      // 较名称略低一点
      aliasScore = Math.max(aliasScore, 0.94)
    } else {
      // 否则按相似度加分
      aliasScore = Math.max(aliasScore, diceSimilarity(query, alias) * 0.6)
    }
  }
  // 业务域命中分
  const domain = normalizeText(card.domain)
  // 业务域长度 ≥2 且被问题包含时给 0.45
  const domainScore = domain.length >= 2 && q.includes(domain) ? 0.45 : domain ? diceSimilarity(query, card.domain) * 0.25 : 0
  // 示例最高分：单个示例相似度过低时会被阈值过滤
  let exampleScore = 0
  for (const example of card.examples) {
    // 示例命中按字符相似度计分
    exampleScore = Math.max(exampleScore, diceSimilarity(query, example) * 0.85)
    // 示例短句被问题直接包含时给更高分
    const normalizedExample = normalizeText(example)
    // 至少 4 字才做包含，避免短词误命中
    if (normalizedExample.length >= 4 && q.includes(normalizedExample)) exampleScore = Math.max(exampleScore, 0.9)
  }
  // 摘要与场景相似度（较低权重）
  let contextScore = diceSimilarity(query, card.summary) * 0.45
  // 适用场景逐条比较取最高
  for (const scene of card.whenToUse) {
    // 场景匹配权重介于示例与摘要之间
    contextScore = Math.max(contextScore, diceSimilarity(query, scene) * 0.6)
  }
  // 取各维度最高分作为基础词法分
  let score = Math.max(nameScore, aliasScore, domainScore, exampleScore, contextScore)
  // 反例降权：命中不适用反例时扣分，降低边界误触发
  for (const negative of card.negativeExamples) {
    // 反例被直接包含或高度相似就扣分
    const normalizedNegative = normalizeText(negative)
    // 至少 3 字才做包含匹配
    const hit = (normalizedNegative.length >= 3 && q.includes(normalizedNegative)) || diceSimilarity(query, negative) >= 0.6
    // 命中扣 0.3，最低扣到 0
    if (hit) score = Math.max(0, score - 0.3)
  }
  // 收敛到 0~1 并返回
  return Math.max(0, Math.min(1, score))
}

/** 一次召回的结果与候选分差。 */
export interface RecallResult {
  /** TopK 候选命中 */
  hits: RetrievalHit[]
  /** 第一候选与第二候选融合分差（只有一个候选时为第一候选分数） */
  margin: number
  /** 是否使用了语义召回 */
  semanticUsed: boolean
}

/** 召回 TopK 候选专家：词法 + 可选语义 RRF 融合。 */
export async function recallSpecialists(
  query: string,
  cards: SpecialistCard[],
  options: {
    // 共享路由设置
    settings: Pick<MultiAgentSettings, 'candidateTopK' | 'lexicalRecallEnabled' | 'embeddingRecallEnabled'>
    // 可选语义向量函数（主进程注入本地 embedding）
    embedTexts?: EmbedTextsFn
    // 取消信号
    signal?: AbortSignal
  }
): Promise<RecallResult> {
  // 去掉首尾空白；空问题不召回
  const trimmed = query.trim()
  // 没有专家或空问题直接返回空结果
  if (!trimmed || cards.length === 0) return { hits: [], margin: 0, semanticUsed: false }
  // 计算每张卡片的词法分（关闭词法召回时全部记 0）
  const lexicalScores = new Map<string, number>()
  for (const card of cards) {
    // 只有开启词法召回且卡片就绪才计分
    lexicalScores.set(card.id, options.settings.lexicalRecallEnabled ? scoreLexical(trimmed, card) : 0)
  }
  // 语义分缓存，默认全部 0
  const semanticScores = new Map<string, number>()
  // 是否实际使用语义召回
  let semanticUsed = false
  // 开启语义召回且注入了 embedding 函数时尝试计算
  if (options.settings.embeddingRecallEnabled && options.embedTexts && !options.signal?.aborted) {
    try {
      // 一次性批量编码问题与所有卡片描述
      const vectors = await options.embedTexts([trimmed, ...cards.map(cardEmbeddingText)])
      // 向量数量必须匹配（1 条问题 + N 条卡片）
      if (Array.isArray(vectors) && vectors.length === cards.length + 1) {
        // 问题向量
        const queryVector = vectors[0]
        // 逐卡片计算余弦相似度
        cards.forEach((card, index) => {
          // 第 index+1 条是卡片向量
          semanticScores.set(card.id, cosineSimilarity(queryVector, vectors[index + 1]))
        })
        // 标记语义召回已生效
        semanticUsed = true
      }
    } catch {
      // 语义召回失败不阻塞路由，自动降级为纯词法召回
      semanticUsed = false
    }
  }
  // 词法排序（按分数降序、优先级降序、名称稳定排序）
  const lexicalRanked = [...cards].sort((a, b) => {
    // 分数差
    const diff = (lexicalScores.get(b.id) ?? 0) - (lexicalScores.get(a.id) ?? 0)
    // 分数不同直接按分数排
    if (Math.abs(diff) > 1e-9) return diff
    // 同分按优先级降序
    if (b.priority !== a.priority) return b.priority - a.priority
    // 最后按名称稳定排序
    return a.name.localeCompare(b.name)
  })
  // 语义排序（未启用时沿用空排序）
  const semanticRanked = semanticUsed
    ? [...cards].sort((a, b) => (semanticScores.get(b.id) ?? 0) - (semanticScores.get(a.id) ?? 0))
    : []
  // 词法名次映射
  const lexicalRank = new Map<string, number>()
  // 语义名次映射
  const semanticRank = new Map<string, number>()
  // 逐项写入词法名次（从 1 开始）
  lexicalRanked.forEach((card, index) => lexicalRank.set(card.id, index + 1))
  // 逐项写入语义名次
  semanticRanked.forEach((card, index) => semanticRank.set(card.id, index + 1))
  // RRF 常数 k 固定为 60（标准取值）
  const rrfK = 60
  // 计算每个候选的融合分
  const hits: RetrievalHit[] = cards
    .map((card) => {
      // 词法分
      const lexicalScore = lexicalScores.get(card.id) ?? 0
      // 语义分
      const semanticScore = semanticScores.get(card.id) ?? 0
      // 两路 RRF 累加
      let rrf = 1 / (rrfK + (lexicalRank.get(card.id) ?? cards.length + 1))
      // 语义启用时叠加语义 RRF
      if (semanticUsed) rrf += 1 / (rrfK + (semanticRank.get(card.id) ?? cards.length + 1))
      // 单路满分配 1 / (rrfK + 1)，双路满分接近 2 倍，用最大值归一化到 0~1
      const maxRrf = semanticUsed ? 2 / (rrfK + 1) : 1 / (rrfK + 1)
      // 归一化融合分
      const score = Math.min(1, rrf / maxRrf)
      // 返回命中对象
      return { card, lexicalScore, semanticScore, score }
    })
    // 过滤掉词法与语义都没有任何信号的候选（分数过低）
    .filter((hit) => hit.lexicalScore > 0.05 || hit.semanticScore > 0.05)
    // 按融合分降序、词法分降序、优先级降序排序
    .sort((a, b) => {
      // 融合分差
      if (Math.abs(b.score - a.score) > 1e-9) return b.score - a.score
      // 融合分相同看词法分
      if (Math.abs(b.lexicalScore - a.lexicalScore) > 1e-9) return b.lexicalScore - a.lexicalScore
      // 再看优先级
      if (b.card.priority !== a.card.priority) return b.card.priority - a.card.priority
      // 最后名称稳定排序
      return a.card.name.localeCompare(b.card.name)
    })
    // 截取 TopK
    .slice(0, Math.max(1, options.settings.candidateTopK))
  // 计算第一与第二候选分差：使用可比较的相关度（词法/语义最大分），不能用仅反映名次的 RRF 归一化分，
// 否则多候选时 RRF 分差恒定只有约 0.02，会让 PolicyGate 的 minMargin 永远无法通过
  const relevanceOf = (hit: RetrievalHit): number => Math.max(hit.lexicalScore, hit.semanticScore)
  const margin =
    hits.length === 0
      ? 0
      : hits.length === 1
        ? hits[0].score
        : Math.max(0, relevanceOf(hits[0]) - relevanceOf(hits[1]))
  // 返回结果
  return { hits, margin, semanticUsed }
}

/** 把召回命中转成审计用候选快照。 */
export function toCandidateSummaries(hits: RetrievalHit[]): Array<{ agentId: string; agentName: string; score: number; source: string; domain: string }> {
  // 逐项映射为共享视图结构
  return hits.map((hit) => ({
    agentId: hit.card.id,
    agentName: hit.card.name,
    score: Math.round(hit.score * 1000) / 1000,
    source: hit.card.source,
    domain: hit.card.domain
  }))
}