/**
 * 阶段 20D：本地语义 embedding 提供者与混合召回服务。
 * - 设计参考 Mem0（embedding 语义召回 + 冲突解决）与 Letta/MemGPT（recall memory 用 embedding 检索）：
 *   语义召回是长期记忆区别于静态规则文件的核心能力；
 * - 企业级约束：记忆数据不出本机，使用 @huggingface/transformers 在本地跑 ONNX 模型（默认 bge-small-zh-v1.5）；
 * - 降级链路：模型未下载/加载失败/被禁用时回退词法向量，召回功能永不中断；
 * - 规模取舍：单账号活跃记忆 <= 200 条（集中配置），SQLite 存向量 JSON + 内存暴力余弦即可，
 *   不需要 Qdrant/FAISS 这类向量数据库（Mem0 用向量库是面向百万级记忆）。
 */
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'

/** embedding 提供者类型标识。 */
export type EmbeddingProviderKind = 'local-onnx' | 'lexical' | 'mock'

/** embedding 提供者接口：输出 L2 归一化向量，维度必须与配置一致。 */
export interface MemoryEmbeddingProvider {
  /** 提供者类型。 */
  readonly kind: EmbeddingProviderKind
  /** 模型名（词法降级为固定标识）。 */
  readonly modelName: string
  /** 向量维度。 */
  readonly dimension: number
  /** 是否可用（本地模型已加载或词法降级常可用）。 */
  isAvailable(): boolean
  /** 批量编码文本为 L2 归一化向量；失败时抛错由服务层捕获降级。 */
  embedTexts(texts: string[]): Promise<number[][]>
}

/** 词法降级提供者：把二元组/词袋特征映射成稀疏向量空间（永远可用）。 */
export class LexicalEmbeddingProvider implements MemoryEmbeddingProvider {
  /** 类型标识。 */
  readonly kind: EmbeddingProviderKind = 'lexical'
  /** 词法降级没有真实模型名。 */
  readonly modelName = 'lexical-bigram-v1'
  /** 词法向量维度不固定，用 0 表示稀疏无固定维度（余弦比较走独立函数）。 */
  readonly dimension = 0

  /** 词法提供者永远可用。 */
  isAvailable(): boolean {
    // 返回可用
    return true
  }

  /** 词法提供者不产出数值向量，调用方必须走词法相似度函数。 */
  async embedTexts(): Promise<number[][]> {
    // 抛错防止误用
    throw new Error('lexical provider 不产出固定维度向量，请使用词法相似度函数')
  }
}

/** L2 归一化一个向量，模长为 0 时原样返回防止除零。 */
export function l2Normalize(vector: number[]): number[] {
  // 计算模长平方
  let squared = 0
  // 累加各维平方
  for (const value of vector) {
    // 累加
    squared += value * value
  }
  // 模长
  const norm = Math.sqrt(squared)
  // 零向量保护
  if (norm === 0 || !Number.isFinite(norm)) return vector
  // 逐维除以模长
  return vector.map((value) => value / norm)
}

/** 计算两个向量的余弦相似度（调用前需已归一化或函数内部再归一化均可）。 */
export function cosineSimilarity(left: number[], right: number[]): number {
  // 维度不一致返回 0
  if (left.length === 0 || left.length !== right.length) return 0
  // 归一化两端
  const leftNorm = l2Normalize(left)
  // 归一化右端
  const rightNorm = l2Normalize(right)
  // 点积
  let dot = 0
  // 累加点积
  for (let index = 0; index < leftNorm.length; index += 1) {
    // 点积累加
    dot += leftNorm[index] * rightNorm[index]
  }
  // 归一化后余弦即点积
  return Math.max(-1, Math.min(1, dot))
}

/** 本地 ONNX 模型提供者：懒加载 @huggingface/transformers，加载或推理失败后标记不可用。 */
export class TransformersEmbeddingProvider implements MemoryEmbeddingProvider {
  /** 类型标识。 */
  readonly kind: EmbeddingProviderKind = 'local-onnx'
  /** 模型名。 */
  readonly modelName: string
  /** 向量维度。 */
  readonly dimension: number
  /** 模型缓存目录（下载与转换后的本地缓存位置）。 */
  private readonly cacheDir: string
  /** 懒加载的 feature-extraction pipeline。 */
  private extractor: unknown = null
  /** 初始化 promise 单飞，避免并发重复加载。 */
  private initPromise: Promise<unknown> | null = null
  /** 加载失败后置为 true，本次进程内不再重试。 */
  private failed = false

  /** 构造本地模型提供者。 */
  constructor(options: { modelName: string; dimension: number; cacheDir: string }) {
    // 记录模型名
    this.modelName = options.modelName
    // 记录维度
    this.dimension = options.dimension
    // 记录缓存目录
    this.cacheDir = options.cacheDir
  }

  /** 是否可用：未失败且（已加载或尚未尝试加载）。 */
  isAvailable(): boolean {
    // 失败返回 false
    return !this.failed
  }

  /** 模型是否已就绪（pipeline 加载完成），未就绪时调用方软降级词法。 */
  isReady(): boolean {
    // 已加载为就绪
    return this.extractor !== null
  }

  /** 懒加载 pipeline，并发调用共享同一个 promise。 */
  private async ensureExtractor(): Promise<unknown> {
    // 已加载直接返回
    if (this.extractor) return this.extractor
    // 复用单飞 promise
    if (!this.initPromise) {
      // 初始化 promise
      this.initPromise = (async () => {
        // 动态引入 transformers，避免启动路径强制依赖
        const transformers = await import('@huggingface/transformers')
        // 设置本地缓存目录，模型只落到用户数据目录
        transformers.env.cacheDir = this.cacheDir
        // 允许首次从 HuggingFace 下载模型（失败由调用方降级词法）
        transformers.env.allowRemoteModels = true
        // 创建特征提取 pipeline，量化精度平衡速度与体积
        this.extractor = await transformers.pipeline('feature-extraction', this.modelName, {
          dtype: 'q8'
        })
        // 返回加载完成的 pipeline
        return this.extractor
      })().catch((error) => {
        // 标记失败并清空单飞，后续调用直接走降级
        this.failed = true
        // 重新抛出错误
        throw error
      })
    }
    // 等待初始化
    return this.initPromise
  }

  /** 后台预热：主进程启动时触发下载/加载，不阻塞对话；失败静默标记降级。 */
  prewarm(): void {
    // 已就绪或已失败不再处理
    if (this.extractor || this.failed) return
    // 触发加载并静默吞掉错误（失败已由 ensureExtractor 标记）
    void this.ensureExtractor().catch(() => {
      // 失败状态已在 ensureExtractor 内标记，这里仅避免未处理拒绝
    })
  }

  /** 批量编码文本；模型未就绪或失败抛错（服务层统一捕获后本次降级词法）。 */
  async embedTexts(texts: string[]): Promise<number[][]> {
    // 空列表直接返回
    if (texts.length === 0) return []
    // 已失败直接抛错
    if (this.failed) throw new Error(`embedding 模型 ${this.modelName} 不可用`)
    // 模型尚未就绪时快速失败，避免阻塞对话等待下载
    if (!this.extractor) throw new Error(`embedding 模型 ${this.modelName} 预热中`)
    // 取已加载 pipeline
    const extractor = this.extractor as {
      // 特征提取调用签名
      (inputs: string[], options: { pooling: string; normalize: boolean }): Promise<{ data: number[] }[]>
    }
    // 调用 pipeline，mean pooling 并归一化
    const outputs = await extractor(texts, { pooling: 'mean', normalize: true })
    // 逐条转出向量
    const vectors = outputs.map((output) => Array.from(output.data))
    // 校验维度与配置一致，模型换版本导致维度漂移时明确报错
    for (const vector of vectors) {
      // 维度不符抛错
      if (vector.length !== this.dimension) {
        // 抛出可读错误
        throw new Error(`embedding 输出维度 ${vector.length} 与配置 ${this.dimension} 不一致`)
      }
    }
    // 返回向量列表
    return vectors
  }
}

/** 单条候选记忆的语义分上下文。 */
export interface EmbeddingCandidate {
  /** 记忆 ID。 */
  id: string
  /** 记忆正文。 */
  content: string
  /** 标签列表。 */
  tags: string[]
  /** 已持久化的向量（无则为空数组）。 */
  storedVector?: number[]
  /** 持久化向量对应的模型名（与当前模型不一致视为过期）。 */
  storedModel?: string
}

/** embedding 服务：单例聚合提供者、集中配置、依赖注入（测试注入 mock）。 */
export class MemoryEmbeddingService {
  /** 全局单例。 */
  private static instance: MemoryEmbeddingService | null = null

  /** 取全局单例。 */
  static get(): MemoryEmbeddingService {
    // 不存在则创建
    if (!MemoryEmbeddingService.instance) MemoryEmbeddingService.instance = new MemoryEmbeddingService()
    // 返回单例
    return MemoryEmbeddingService.instance
  }

  /** 测试用：重置单例。 */
  static reset(): void {
    // 清空单例
    MemoryEmbeddingService.instance = null
  }

  /** 当前 provider（测试注入或懒创建）。 */
  private provider: MemoryEmbeddingProvider | null = null
  /** 创建 provider 的单飞 promise。 */
  private createPromise: Promise<MemoryEmbeddingProvider> | null = null
  /** 配置：模型缓存目录（由主进程初始化时注入）。 */
  private cacheDir = ''

  /** 注入缓存目录（主进程启动时调用）。 */
  configure(options: { cacheDir?: string }): void {
    // 记录缓存目录
    this.cacheDir = options.cacheDir ?? this.cacheDir
  }

  /** 测试用：直接注入 provider，绕过懒加载。 */
  injectProvider(provider: MemoryEmbeddingProvider): void {
    // 替换 provider 并清空单飞
    this.provider = provider
    // 清空创建 promise
    this.createPromise = null
  }

  /** 获取当前 provider：embedding 功能被禁用时返回词法降级；本地模型创建失败不阻塞调用。 */
  async getProvider(): Promise<MemoryEmbeddingProvider> {
    // 已有 provider 直接返回
    if (this.provider) return this.provider
    // 单飞创建
    if (!this.createPromise) {
      // 创建 promise
      this.createPromise = (async () => {
        // 功能被禁用时直接词法降级
        if (!AGENT_RUNTIME_LIMITS.memoryEmbeddingEnabled) {
          // 返回词法提供者
          this.provider = new LexicalEmbeddingProvider()
          // 返回
          return this.provider
        }
        // 创建本地模型提供者（模型下载由 prewarm 后台触发，此处不阻塞）
        this.provider = new TransformersEmbeddingProvider({
          // 模型名集中配置
          modelName: AGENT_RUNTIME_LIMITS.memoryEmbeddingModel,
          // 维度集中配置
          dimension: AGENT_RUNTIME_LIMITS.memoryEmbeddingDimension,
          // 缓存目录
          cacheDir: this.cacheDir
        })
        // 返回最终 provider
        return this.provider
      })()
    }
    // 等待结果
    return this.createPromise
  }

  /** 后台预热：主进程启动时调用，模型下载/加载不阻塞对话，就绪后自动生效。 */
  async prewarm(): Promise<void> {
    // 取 provider
    const provider = await this.getProvider()
    // 仅本地模型需要预热
    if (provider instanceof TransformersEmbeddingProvider) {
      // 触发后台加载
      provider.prewarm()
    }
  }

  /** 批量编码：走当前 provider，抛错时降级词法（返回空标记由调用方处理）。 */
  async embedTexts(texts: string[]): Promise<{ vectors: number[][]; kind: EmbeddingProviderKind }> {
    // 取 provider
    const provider = await this.getProvider()
    // 词法降级无法产出向量
    if (provider.kind === 'lexical') return { vectors: [], kind: 'lexical' }
    // 尝试编码
    try {
      // 编码并返回类型
      const vectors = await provider.embedTexts(texts)
      // 返回向量
      return { vectors, kind: provider.kind }
    } catch (error) {
      // 编码失败降级词法
      console.warn(`[memory-embedding] 编码失败，降级词法召回：${error instanceof Error ? error.message : String(error)}`)
      // 返回空向量
      return { vectors: [], kind: 'lexical' }
    }
  }

  /** 批量计算候选记忆与查询的语义相似度；返回 null 表示当前无语义能力。 */
  async scoreCandidates(
    candidates: Array<Pick<EmbeddingCandidate, 'id' | 'content' | 'tags' | 'storedVector' | 'storedModel'>>,
    query: string
  ): Promise<Map<string, number> | null> {
    // 查询为空无需语义分
    if (!String(query ?? '').trim()) return null
    // 取 provider
    const provider = await this.getProvider()
    // 词法降级返回 null
    if (provider.kind === 'lexical') return null
    // 结果映射
    const scores = new Map<string, number>()
    // 先编码查询
    const queryResult = await this.embedTexts([query])
    // 查询编码失败降级
    if (queryResult.kind === 'lexical' || queryResult.vectors.length === 0) return null
    // 查询向量
    const queryVector = queryResult.vectors[0]
    // 收集可复用的已存向量与需要编码的候选
    const toEncode: Array<{ index: number; text: string }> = []
    // 按索引保存已存向量
    const reused: Array<number[] | null> = []
    // 逐候选分类
    for (const candidate of candidates) {
      // 已存向量且模型匹配直接复用
      if (
        (candidate.storedVector?.length ?? 0) > 0 &&
        candidate.storedModel === provider.modelName
      ) {
        // 复用
        reused.push(candidate.storedVector!)
        // 下一候选
        continue
      }
      // 需要现场编码
      reused.push(null)
      // 记录编码文本
      toEncode.push({ index: reused.length - 1, text: candidate.content })
    }
    // 批量编码未命中缓存的候选
    if (toEncode.length > 0) {
      // 文本列表
      const texts = toEncode.map((item) => item.text)
      // 编码
      const result = await this.embedTexts(texts)
      // 编码成功时按索引回填
      if (result.kind !== 'lexical' && result.vectors.length === texts.length) {
        // 回填向量
        for (let offset = 0; offset < toEncode.length; offset += 1) {
          // 写入对应位置
          reused[toEncode[offset].index] = result.vectors[offset]
        }
      }
    }
    // 计算相似度
    for (let index = 0; index < candidates.length; index += 1) {
      // 该候选向量
      const vector = reused[index]
      // 无向量跳过
      if (!vector) continue
      // 计算余弦相似度
      scores.set(candidates[index].id, cosineSimilarity(queryVector, vector))
    }
    // 返回分数映射
    return scores.size > 0 ? scores : null
  }

  /** 批量编码记忆文本并返回向量（供写库时使用）；词法降级返回 null。 */
  async embedForStorage(texts: string[]): Promise<{ vectors: number[][]; model: string } | null> {
    // 取 provider
    const provider = await this.getProvider()
    // 词法降级返回 null
    if (provider.kind === 'lexical') return null
    // 编码
    const result = await this.embedTexts(texts)
    // 编码失败返回 null
    if (result.kind === 'lexical' || result.vectors.length !== texts.length) return null
    // 返回向量与模型名
    return { vectors: result.vectors, model: provider.modelName }
  }
}
