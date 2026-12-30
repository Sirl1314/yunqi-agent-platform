/**
 * 用户长期记忆仓储（阶段 7 通用 Agent 增强；阶段 17B 记忆系统化升级）：
 * - 记忆按租户 + 用户 + 项目作用域隔离：project_id='' 为账号级，非空为项目级；
 * - 召回支持账号级 + 当前项目级合并、项目级覆盖账号级冲突、本地语义向量 + 衰减/访问强化排序；
 * - 写入统一做去重合并/冲突替代/容量归档，并写入 memory_audits 审计，不跨作用域覆盖；
 * - 所有查询、更新、删除强制带 tenant_id + user_id。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { MemoryAuditView, MemoryItemView, MemorySourceKind, MemoryStatus } from '@shared/models'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'
import {
  computeMemoryStrength,
  detectMemoryConflict,
  isNearDuplicateMemory,
  memorySimilarity,
  normalizeForDedupe,
  preferProjectOverrides,
  rankMemoriesForQuery
} from '../memory-ranking'
import { MemoryEmbeddingService } from '../memory-embedding'

/** 记忆作用域：必须同时带租户与用户；projectId 非空表示当前项目上下文。 */
export interface MemoryScope {
  // 租户 ID
  tenantId: string
  // 用户 ID
  userId: string
  // 当前项目 ID；用于项目级写入与“账号级 + 项目级”召回
  projectId?: string
}

/** 写入记忆时的可选元数据。 */
export interface MemoryWriteOptions {
  // 来源类型
  sourceKind?: MemorySourceKind
  // 来源会话 ID
  sourceConversationId?: string
  // 置信度 0~1
  confidence?: number
  // 重要度 0~1
  importance?: number
  // 写入原因，进入审计详情
  reason?: string
}

/** 新增记忆的详细结果。 */
export interface MemoryAddResult {
  // 最终保留的记忆视图
  item: MemoryItemView
  // 本次实际动作
  action: 'created' | 'updated' | 'duplicate' | 'superseded'
  // 被本次替代的旧记忆 ID 列表
  supersededIds: string[]
}

/** 数据库里的记忆行结构。 */
interface MemoryRow {
  // 记忆主键
  id: string
  // 记忆正文
  content: string
  // 标签 JSON 字符串
  tags: string
  // 项目作用域
  project_id: string
  // 来源会话 ID
  source_conversation_id: string
  // 来源类型
  source_kind: string
  // 置信度
  confidence: number
  // 重要度
  importance: number
  // 最近使用时间
  last_used_at: string
  // 访问次数
  use_count: number
  // 状态
  status: string
  // 替代它的记忆 ID
  superseded_by: string
  // 替代时间
  superseded_at: string
  // 阶段 20D：语义向量 JSON 字符串（空串表示未计算）
  embedding: string
  // 阶段 20D：向量对应模型名
  embedding_model: string
  // 创建时间
  created_at: string
  // 更新时间
  updated_at: string
  // 关联项目名称（读取时联表补充）
  project_name?: string
  // 关联来源会话标题（读取时联表补充）
  source_conversation_title?: string
}

/** 记忆查询公共 SELECT：联表补项目名与来源会话标题，不改变隔离条件。 */
const MEMORY_SELECT = `
  SELECT m.id, m.content, m.tags, m.project_id, m.source_conversation_id, m.source_kind,
         m.confidence, m.importance, m.last_used_at, m.use_count, m.status,
         m.superseded_by, m.superseded_at, m.embedding, m.embedding_model, m.created_at, m.updated_at,
         COALESCE(p.name, '') AS project_name,
         COALESCE(c.title, '') AS source_conversation_title
  FROM user_memories m
  LEFT JOIN projects p ON p.id = m.project_id AND p.tenant_id = m.tenant_id AND p.user_id = m.user_id
  LEFT JOIN conversations c ON c.id = m.source_conversation_id AND c.tenant_id = m.tenant_id AND c.user_id = m.user_id
`

/** 允许的记忆来源类型集合。 */
const SOURCE_KINDS: MemorySourceKind[] = ['manual', 'tool', 'auto', 'import']
/** 允许的记忆状态集合。 */
const MEMORY_STATUSES: MemoryStatus[] = ['active', 'superseded', 'archived']

/** 把任意来源值归一化为合法来源类型。 */
function normalizeSourceKind(value: unknown, fallback: MemorySourceKind = 'manual'): MemorySourceKind {
  // 命中已知枚举才接受
  return SOURCE_KINDS.includes(value as MemorySourceKind) ? (value as MemorySourceKind) : fallback
}

/** 把任意状态值归一化为合法记忆状态。 */
function normalizeStatus(value: unknown): MemoryStatus {
  // 命中已知枚举才接受
  return MEMORY_STATUSES.includes(value as MemoryStatus) ? (value as MemoryStatus) : 'active'
}

/** 把数值限制到 0~1；非法值使用兜底值。 */
function normalizeUnitValue(value: unknown, fallback: number): number {
  // 转数字
  const numeric = Number(value)
  // 非法值走兜底
  if (!Number.isFinite(numeric)) return fallback
  // 限制在 0~1
  return Math.max(0, Math.min(1, numeric))
}

/** 解析标签 JSON，失败返回空数组。 */
function parseTags(raw: string): string[] {
  // 尝试解析 JSON
  try {
    // 解析数组
    const parsed = JSON.parse(raw || '[]')
    // 只保留字符串
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    // 非法 JSON 按空标签处理
    return []
  }
}

/** 阶段 20D：解析持久化向量 JSON，失败或维度异常返回空数组。 */
function parseEmbedding(raw: string, expectedDimension: number): number[] {
  // 空串直接返回空数组
  if (!raw) return []
  // 尝试解析
  try {
    // 解析数组
    const parsed = JSON.parse(raw)
    // 必须是数组且维度与配置一致
    if (!Array.isArray(parsed) || parsed.length !== expectedDimension) return []
    // 全为有限数值才接受
    return parsed.every((value) => typeof value === 'number' && Number.isFinite(value)) ? (parsed as number[]) : []
  } catch {
    // 非法 JSON 视为未计算
    return []
  }
}

/** 把数据库行转成共享视图，并计算当前衰减强度。 */
function toMemoryView(row: MemoryRow, nowMs = Date.now()): MemoryItemView {
  // 解析标签
  const tags = parseTags(row.tags)
  // 归一化置信度
  const confidence = normalizeUnitValue(row.confidence, 0.8)
  // 归一化重要度
  const importance = normalizeUnitValue(row.importance, 0.5)
  // 构造视图草稿
  const view: MemoryItemView = {
    id: row.id,
    content: row.content,
    tags,
    projectId: row.project_id ?? '',
    projectName: row.project_name || undefined,
    sourceConversationId: row.source_conversation_id ?? '',
    sourceConversationTitle: row.source_conversation_title || undefined,
    sourceKind: normalizeSourceKind(row.source_kind),
    confidence,
    importance,
    lastUsedAt: row.last_used_at ?? '',
    useCount: Math.max(0, Math.floor(Number(row.use_count) || 0)),
    strength: 0,
    status: normalizeStatus(row.status),
    supersededBy: row.superseded_by ?? '',
    supersededAt: row.superseded_at ?? '',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
  // 计算当前强度
  view.strength = computeMemoryStrength(view, nowMs)
  // 返回视图
  return view
}

/** 规范化记忆正文：去首尾空白，空串抛错，长度按集中配置截断。 */
export function normalizeMemoryContent(content: string | undefined): string {
  // 去空白并按配置截断
  const next = String(content ?? '')
    .trim()
    .slice(0, AGENT_RUNTIME_LIMITS.memoryMaxContentChars)
  // 空内容不能保存
  if (!next) throw new Error('记忆内容不能为空')
  // 返回规范正文
  return next
}

/** 规范化标签列表：去空白、去重、数量与长度按集中配置限制。 */
export function normalizeMemoryTags(tags: string[] | undefined): string[] {
  // 非数组按空数组处理
  if (!Array.isArray(tags)) return []
  // 结果集合
  const result: string[] = []
  // 遍历原始标签
  for (const raw of tags) {
    // 去空白并按配置截断
    const tag = String(raw ?? '')
      .trim()
      .slice(0, AGENT_RUNTIME_LIMITS.memoryMaxTagChars)
    // 空标签或重复标签跳过
    if (!tag || result.includes(tag)) continue
    // 收集标签
    result.push(tag)
    // 达到数量上限停止
    if (result.length >= AGENT_RUNTIME_LIMITS.memoryMaxTags) break
  }
  // 返回标签数组
  return result
}

/** 合并两组标签，保持原有顺序并去重。 */
function mergeTags(left: string[], right: string[]): string[] {
  // 合并后统一规范化
  return normalizeMemoryTags([...left, ...right])
}

/** 解析作用域里的项目 ID。 */
function scopeProjectId(scope: MemoryScope): string {
  // 去空白，空串代表账号级
  return String(scope.projectId ?? '').trim()
}

/** 在事务中执行写入，异常自动回滚。 */
function runInTransaction<T>(db: DatabaseSync, work: () => T): T {
  // 开启事务
  db.exec('BEGIN')
  try {
    // 执行实际写入
    const result = work()
    // 提交事务
    db.exec('COMMIT')
    // 返回结果
    return result
  } catch (error) {
    // 回滚事务
    db.exec('ROLLBACK')
    // 继续抛出错误让上层转可读提示
    throw error
  }
}

/** 写入一条记忆审计并裁剪旧审计，保证单账号审计数量可控。 */
function writeMemoryAudit(db: DatabaseSync, scope: MemoryScope, memoryId: string, action: string, detail: string, nowIso: string): void {
  // 插入审计记录
  db.prepare(
    `INSERT INTO memory_audits (id, tenant_id, user_id, memory_id, action, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(randomUUID(), scope.tenantId, scope.userId, memoryId, action, detail.slice(0, 500), nowIso)
  // 裁剪超过上限的最旧审计
  db.prepare(
    `DELETE FROM memory_audits
     WHERE tenant_id = ? AND user_id = ?
       AND id NOT IN (
         SELECT id FROM memory_audits
         WHERE tenant_id = ? AND user_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?
       )`
  ).run(
    scope.tenantId,
    scope.userId,
    scope.tenantId,
    scope.userId,
    AGENT_RUNTIME_LIMITS.memoryMaxAudits
  )
}

/** 查询当前作用域可见的活跃记忆：账号级，若带 projectId 则再并入该项目级。 */
function loadVisibleActiveMemories(db: DatabaseSync, scope: MemoryScope): MemoryItemView[] {
  // 当前项目 ID
  const projectId = scopeProjectId(scope)
  // 构造参数
  const params: string[] = [scope.tenantId, scope.userId]
  // 基础隔离条件
  let sql = `${MEMORY_SELECT} WHERE m.tenant_id = ? AND m.user_id = ? AND m.status = 'active'`
  // 有项目则合并账号级 + 项目级
  if (projectId) {
    // 账号级或当前项目
    sql += ` AND (m.project_id = '' OR m.project_id = ?)`
    // 追加项目 ID
    params.push(projectId)
  } else {
    // 无项目只看账号级
    sql += ` AND m.project_id = ''`
  }
  // 按更新时间倒序取回
  sql += ` ORDER BY m.updated_at DESC, m.rowid DESC LIMIT ?`
  // 追加最大条数
  params.push(String(AGENT_RUNTIME_LIMITS.memoryListMaxLimit))
  // 执行查询并映射
  const rows = db.prepare(sql).all(...params) as unknown as MemoryRow[]
  // 返回视图列表
  return rows.map((row) => toMemoryView(row))
}

/** 查询同一写入作用域内的活跃记忆，用于去重、冲突与容量判断。 */
function loadSameScopeActiveMemories(db: DatabaseSync, scope: MemoryScope, projectId: string, excludeId = ''): MemoryItemView[] {
  // 基础查询
  let sql = `${MEMORY_SELECT} WHERE m.tenant_id = ? AND m.user_id = ? AND m.project_id = ? AND m.status = 'active'`
  // 参数
  const params: string[] = [scope.tenantId, scope.userId, projectId]
  // 需要排除自身时追加条件
  if (excludeId) {
    // 排除指定 ID
    sql += ` AND m.id != ?`
    // 追加参数
    params.push(excludeId)
  }
  // 按更新时间倒序
  sql += ` ORDER BY m.updated_at DESC, m.rowid DESC LIMIT ?`
  // 追加查询上限
  params.push(String(AGENT_RUNTIME_LIMITS.memoryMaxActivePerScope))
  // 查询并映射
  return (db.prepare(sql).all(...params) as unknown as MemoryRow[]).map((row) => toMemoryView(row))
}

/** 按 ID 读取当前账号的一条记忆；不存在或不属于当前账号返回 null。 */
export function getMemoryById(db: DatabaseSync, scope: MemoryScope, id: string): MemoryItemView | null {
  // 记忆 ID 去空白
  const memoryId = String(id ?? '').trim()
  // 空 ID 直接返回 null
  if (!memoryId) return null
  // 强制租户 + 用户隔离查询
  const row = db
    .prepare(`${MEMORY_SELECT} WHERE m.id = ? AND m.tenant_id = ? AND m.user_id = ?`)
    .get(memoryId, scope.tenantId, scope.userId) as unknown as MemoryRow | undefined
  // 不存在返回 null
  if (!row) return null
  // 返回视图
  return toMemoryView(row)
}

/** 列出当前作用域可见的活跃长期记忆（账号级 + 当前项目级），按更新时间倒序。 */
export function listMemories(db: DatabaseSync, scope: MemoryScope, limit = 50): MemoryItemView[] {
  // 条数收敛到 1~集中配置上限
  const safeLimit = Math.max(1, Math.min(AGENT_RUNTIME_LIMITS.memoryListMaxLimit, Math.floor(limit)))
  // 当前项目 ID
  const projectId = scopeProjectId(scope)
  // 构造隔离条件与参数
  const params: string[] = [scope.tenantId, scope.userId]
  // 基础 SQL
  let sql = `${MEMORY_SELECT} WHERE m.tenant_id = ? AND m.user_id = ? AND m.status = 'active'`
  // 有项目时包含账号级与项目级
  if (projectId) {
    // 可见范围
    sql += ` AND (m.project_id = '' OR m.project_id = ?)`
    // 项目参数
    params.push(projectId)
  } else {
    // 无项目时只看账号级
    sql += ` AND m.project_id = ''`
  }
  // 排序与条数
  sql += ` ORDER BY m.updated_at DESC, m.rowid DESC LIMIT ?`
  // 追加条数
  params.push(String(safeLimit))
  // 执行查询
  const rows = db.prepare(sql).all(...params) as unknown as MemoryRow[]
  // 映射视图
  return rows.map((row) => toMemoryView(row))
}

/** 列出当前账号的全部记忆（管理页使用）：可按项目筛选、是否包含历史状态与条数上限。 */
export function listAllMemories(
  db: DatabaseSync,
  scope: MemoryScope,
  options: {
    // 项目筛选：undefined 全部、'account' 仅账号级、其他为项目 ID
    projectId?: string
    // 是否只返回活跃记忆
    activeOnly?: boolean
    // 最大条数
    limit?: number
  } = {}
): MemoryItemView[] {
  // 条数上限
  const limit = Math.max(1, Math.min(AGENT_RUNTIME_LIMITS.memoryListMaxLimit, Math.floor(options.limit ?? AGENT_RUNTIME_LIMITS.memoryListMaxLimit)))
  // 参数
  const params: string[] = [scope.tenantId, scope.userId]
  // 基础条件
  let sql = `${MEMORY_SELECT} WHERE m.tenant_id = ? AND m.user_id = ?`
  // 只返回活跃记忆
  if (options.activeOnly) {
    // 过滤状态
    sql += ` AND m.status = 'active'`
  }
  // 项目筛选
  if (options.projectId === 'account') {
    // 仅账号级
    sql += ` AND m.project_id = ''`
  } else if (typeof options.projectId === 'string' && options.projectId.trim()) {
    // 仅指定项目
    sql += ` AND m.project_id = ?`
    // 追加项目 ID
    params.push(options.projectId.trim())
  }
  // 活跃记忆优先，其余按更新时间倒序
  sql += ` ORDER BY CASE WHEN m.status = 'active' THEN 0 ELSE 1 END, m.updated_at DESC, m.rowid DESC LIMIT ?`
  // 追加条数
  params.push(String(limit))
  // 执行查询
  const rows = db.prepare(sql).all(...params) as unknown as MemoryRow[]
  // 映射视图
  return rows.map((row) => toMemoryView(row))
}

/** 阶段 20D：批量补算候选记忆缺失/过期的语义向量并回写数据库。 */
async function ensureEmbeddingsForScope(
  db: DatabaseSync,
  scope: MemoryScope,
  candidates: MemoryItemView[],
  storedVectors: Map<string, { vector: number[]; model: string }>
): Promise<void> {
  // 取 embedding 服务
  const service = MemoryEmbeddingService.get()
  // 取 provider（词法降级时直接返回）
  const provider = await service.getProvider()
  // 词法降级无需补算
  if (provider.kind === 'lexical') return
  // 收集缺失或模型过期的候选
  const toCompute: Array<{ id: string; text: string }> = []
  // 遍历候选
  for (const item of candidates) {
    // 已存向量且模型匹配则跳过
    const stored = storedVectors.get(item.id)
    // 有效已存向量跳过
    if (stored && stored.vector.length > 0 && stored.model === provider.modelName) continue
    // 正文截断到配置上限后参与编码
    const text = item.content.slice(0, AGENT_RUNTIME_LIMITS.memoryEmbeddingMaxChars)
    // 空文本跳过
    if (!text.trim()) continue
    // 记录待计算
    toCompute.push({ id: item.id, text })
  }
  // 无待计算直接返回
  if (toCompute.length === 0) return
  // 分批编码（按集中配置的批大小）
  const batchSize = Math.max(1, AGENT_RUNTIME_LIMITS.memoryEmbeddingBatchSize)
  // 逐批处理
  for (let offset = 0; offset < toCompute.length; offset += batchSize) {
    // 当前批次
    const batch = toCompute.slice(offset, offset + batchSize)
    // 批量编码（失败返回 null，跳过本批）
    const result = await service.embedForStorage(batch.map((item) => item.text))
    // 编码失败跳过本批
    if (!result) continue
    // 预编译回写语句
    const update = db.prepare(
      `UPDATE user_memories SET embedding = ?, embedding_model = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    )
    // 逐条回写数据库并更新内存映射
    for (let index = 0; index < batch.length; index += 1) {
      // 该条向量
      const vector = result.vectors[index]
      // 防御性检查
      if (!vector) continue
      // 序列化向量 JSON
      const json = JSON.stringify(Array.from(vector))
      // 回写数据库（强制租户 + 用户隔离）
      update.run(json, result.model, batch[index].id, scope.tenantId, scope.userId)
      // 同步内存映射供本次排序使用
      storedVectors.set(batch[index].id, { vector: Array.from(vector), model: result.model })
    }
  }
}

/** 按查询语义召回当前作用域可见记忆；可选更新访问时间与次数。 */
export async function recallMemories(
  db: DatabaseSync,
  scope: MemoryScope,
  query: string,
  options: {
    // 返回条数
    limit?: number
    // 是否过滤无关结果
    requireRelevance?: boolean
    // 最小相似度
    minSimilarity?: number
    // 是否更新访问统计
    trackUsage?: boolean
    // 当前时间毫秒（测试注入）
    nowMs?: number
  } = {}
): Promise<MemoryItemView[]> {
  // 当前时间
  const nowMs = options.nowMs ?? Date.now()
  // 读取可见活跃记忆
  let candidates = loadVisibleActiveMemories(db, scope)
  // 有项目上下文时剔除被项目级覆盖的账号级条目
  if (scopeProjectId(scope)) candidates = preferProjectOverrides(candidates)
  // 阶段 20D：加载持久化向量（解析并校验维度与模型）
  const storedVectors = new Map<string, { vector: number[]; model: string }>()
  // 读取原始行的向量信息（视图不携带向量，需按 ID 单独查询行）
  {
    // 预编译行查询
    const rowQuery = db.prepare(
      `SELECT id, embedding, embedding_model FROM user_memories
       WHERE tenant_id = ? AND user_id = ? AND status = 'active'`
    )
    // 查询当前作用域全部活跃行
    const rows = rowQuery.all(scope.tenantId, scope.userId) as unknown as Array<{
      id: string
      embedding: string
      embedding_model: string
    }>
    // 构造 ID -> 行 映射
    const rowById = new Map(rows.map((row) => [row.id, row]))
    // 逐候选解析向量
    for (const item of candidates) {
      // 该候选行
      const row = rowById.get(item.id)
      // 无行跳过
      if (!row) continue
      // 解析向量
      const vector = parseEmbedding(row.embedding, AGENT_RUNTIME_LIMITS.memoryEmbeddingDimension)
      // 有效向量才记录
      if (vector.length > 0) {
        // 记录向量与模型
        storedVectors.set(item.id, { vector, model: row.embedding_model })
      }
    }
  }
  // 阶段 20D：惰性补算缺失/过期向量（本地模型不可用时自动跳过）
  await ensureEmbeddingsForScope(db, scope, candidates, storedVectors)
  // 语义分映射（模型不可用时为 null，纯词法排序）
  let semanticScores: Map<string, number> | null = null
  // 尝试计算语义相似度
  try {
    // 取 embedding 服务计算候选与查询的语义分
    semanticScores = await MemoryEmbeddingService.get().scoreCandidates(
      // 构造候选上下文（含已存向量）
      candidates.map((item) => ({
        id: item.id,
        content: item.content,
        tags: item.tags,
        storedVector: storedVectors.get(item.id)?.vector,
        storedModel: storedVectors.get(item.id)?.model
      })),
      query
    )
  } catch (error) {
    // 语义计算失败静默降级词法，不影响召回主链路
    semanticScores = null
  }
  // 按查询排序（语义分存在时混合词法）
  const ranked = rankMemoriesForQuery(candidates, query, {
    nowMs,
    limit: options.limit ?? AGENT_RUNTIME_LIMITS.memoryPromptMaxItems,
    requireRelevance: options.requireRelevance === true,
    minSimilarity: options.minSimilarity,
    projectId: scopeProjectId(scope),
    semanticScores: semanticScores ?? undefined
  })
  // 需要更新访问统计且命中结果非空
  if (options.trackUsage !== false && ranked.length > 0) {
    // 当前 ISO 时间
    const nowIso = new Date(nowMs).toISOString()
    // 预编译更新语句
    const update = db.prepare(
      `UPDATE user_memories SET last_used_at = ?, use_count = use_count + 1
       WHERE id = ? AND tenant_id = ? AND user_id = ? AND status = 'active'`
    )
    // 逐条更新访问统计
    for (const item of ranked) {
      // 更新数据库
      update.run(nowIso, item.id, scope.tenantId, scope.userId)
      // 同步内存视图便于本次直接使用
      item.lastUsedAt = nowIso
      // 访问次数加一
      item.useCount += 1
      // 重新计算强度
      item.strength = computeMemoryStrength(item, nowMs)
    }
  }
  // 返回命中项
  return ranked
}

/** 按关键词/语义搜索当前账号记忆（memory_search 与旧调用共用）。 */
export async function searchMemories(db: DatabaseSync, scope: MemoryScope, query: string, limit = 20): Promise<MemoryItemView[]> {
  // 查询去空白
  const keyword = String(query ?? '').trim()
  // 空查询时按强度与最近更新召回，不做相关性过滤
  if (!keyword) {
    // 返回最近可见记忆并记录使用
    return recallMemories(db, scope, '', { limit, requireRelevance: false, trackUsage: true })
  }
  // 非空查询启用相关性过滤
  return recallMemories(db, scope, keyword, { limit, requireRelevance: true, trackUsage: true })
}

/** 为系统提示词召回记忆：先排序，再按字符预算装入，只对实际注入的条目记录使用。 */
export async function recallMemoriesForPrompt(
  db: DatabaseSync,
  scope: MemoryScope,
  query: string,
  options: {
    // 最多条数
    limit?: number
    // 提示词总字符预算
    maxChars?: number
    // 当前时间毫秒
    nowMs?: number
  } = {}
): Promise<MemoryItemView[]> {
  // 最多条数
  const limit = options.limit ?? AGENT_RUNTIME_LIMITS.memoryPromptMaxItems
  // 字符预算
  const maxChars = options.maxChars ?? AGENT_RUNTIME_LIMITS.memoryPromptMaxChars
  // 阶段 21S：有查询词时强制相关性过滤，避免低相关记忆挤占小模型上下文；空查询才退化为按强度/最近召回
  const candidates = await recallMemories(db, scope, query, {
    limit,
    requireRelevance: Boolean(String(query ?? '').trim()),
    trackUsage: false,
    nowMs: options.nowMs
  })
  // 实际装入提示词的条目
  const selected: MemoryItemView[] = []
  // 逐条试装，确保不超过总预算
  for (const item of candidates) {
    // 追加后的候选列表
    const next = [...selected, item]
    // 生成提示词检查是否被预算截断
    const prompt = buildMemoriesPrompt(next, maxChars)
    // 已被截断则停止继续添加（保留已装入项）
    if (prompt.includes('更多记忆已省略')) break
    // 接受当前条目
    selected.push(item)
  }
  // 至少保留一条时，即使被截断也保留最高分记忆
  if (selected.length === 0 && candidates.length > 0) selected.push(candidates[0])
  // 对实际注入的条目更新访问统计
  if (selected.length > 0) {
    // 当前时间
    const nowMs = options.nowMs ?? Date.now()
    // 当前 ISO 时间
    const nowIso = new Date(nowMs).toISOString()
    // 更新语句
    const update = db.prepare(
      `UPDATE user_memories SET last_used_at = ?, use_count = use_count + 1
       WHERE id = ? AND tenant_id = ? AND user_id = ? AND status = 'active'`
    )
    // 逐条更新
    for (const item of selected) {
      // 更新数据库记录
      update.run(nowIso, item.id, scope.tenantId, scope.userId)
      // 同步视图字段
      item.lastUsedAt = nowIso
      // 次数加一
      item.useCount += 1
      // 重算强度
      item.strength = computeMemoryStrength(item, nowMs)
    }
  }
  // 返回实际注入条目
  return selected
}

/** 标记旧记忆被新记忆替代，并写入审计。 */
function markSuperseded(db: DatabaseSync, scope: MemoryScope, oldItem: MemoryItemView, newId: string, reason: string, nowIso: string): void {
  // 更新旧记忆状态
  db.prepare(
    `UPDATE user_memories
     SET status = 'superseded', superseded_by = ?, superseded_at = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ? AND user_id = ?`
  ).run(newId, nowIso, nowIso, oldItem.id, scope.tenantId, scope.userId)
  // 写入替代审计
  writeMemoryAudit(db, scope, oldItem.id, 'supersede', `被新记忆替代（${reason}）：${oldItem.content.slice(0, 80)}`, nowIso)
}

/** 归档超容量时最弱的活跃记忆并写入审计。 */
function archiveWeakestMemories(db: DatabaseSync, scope: MemoryScope, projectId: string, needArchive: number, nowIso: string): void {
  // 需要归档时读取同作用域活跃记忆
  if (needArchive <= 0) return
  // 读取活跃记忆
  const active = loadSameScopeActiveMemories(db, scope, projectId)
  // 按强度升序，最弱的优先归档
  active.sort((left, right) => left.strength - right.strength || left.updatedAt.localeCompare(right.updatedAt))
  // 逐条归档
  for (const item of active.slice(0, needArchive)) {
    // 标记归档
    db.prepare(
      `UPDATE user_memories SET status = 'archived', updated_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ? AND status = 'active'`
    ).run(nowIso, item.id, scope.tenantId, scope.userId)
    // 写入归档审计
    writeMemoryAudit(db, scope, item.id, 'archive', `超出活跃记忆容量上限（${AGENT_RUNTIME_LIMITS.memoryMaxActivePerScope}），归档最弱记忆：${item.content.slice(0, 60)}`, nowIso)
  }
}

/** 新增一条长期记忆并返回详细动作结果（去重合并/冲突替代/容量归档/审计）。 */
export function addMemoryDetailed(db: DatabaseSync, scope: MemoryScope, input: { content: string; tags?: string[]; projectId?: string } & MemoryWriteOptions): MemoryAddResult {
  // 规范化正文
  const content = normalizeMemoryContent(input.content)
  // 规范化标签
  const tags = normalizeMemoryTags(input.tags)
  // 解析写入作用域的项目 ID：入参优先，其次 scope
  const targetProjectId = String(input.projectId ?? scopeProjectId(scope)).trim()
  // 来源类型
  const sourceKind = normalizeSourceKind(input.sourceKind)
  // 来源会话 ID
  const sourceConversationId = String(input.sourceConversationId ?? '').trim()
  // 置信度
  const confidence = normalizeUnitValue(input.confidence, 0.8)
  // 重要度
  const importance = normalizeUnitValue(input.importance, 0.5)
  // 写入原因
  const reason = String(input.reason ?? '').trim()
  // 当前时间
  const nowIso = new Date().toISOString()
  // 事务内完成查重、冲突与写入
  return runInTransaction(db, () => {
    // 读取同作用域活跃记忆
    const existing = loadSameScopeActiveMemories(db, scope, targetProjectId)
    // 寻找精确/近重复记忆
    let duplicate: MemoryItemView | null = null
    // 精确重复优先标记
    let exactDuplicate = false
    // 最佳相似度
    let bestSimilarity = -1
    // 遍历已有记录
    for (const item of existing) {
      // 规范化比较
      if (normalizeForDedupe(item.content) === normalizeForDedupe(content)) {
        // 记录精确重复
        duplicate = item
        // 标记精确重复
        exactDuplicate = true
        // 精确重复直接结束查找
        break
      }
      // 计算特征相似度
      const similarity = memorySimilarity(item.content, item.tags, content)
      // 近重复或高相似视为重复候选
      if (isNearDuplicateMemory(item.content, content) || similarity >= AGENT_RUNTIME_LIMITS.memoryDuplicateSimilarityThreshold) {
        // 取更相似的一条
        if (similarity > bestSimilarity) {
          // 记录重复候选
          duplicate = item
          // 记录相似度
          bestSimilarity = similarity
        }
      }
    }
    // 命中重复则合并到已有记忆
    if (duplicate) {
      // 合并标签
      const mergedTags = mergeTags(duplicate.tags, tags)
      // 置信度取较高值
      const mergedConfidence = Math.max(duplicate.confidence, confidence)
      // 仅当内容更完整或标签/置信度有变化时更新
      const nextContent = !exactDuplicate && content.length > duplicate.content.length ? content : duplicate.content
      // 判断是否有实际变化
      const changed =
        nextContent !== duplicate.content ||
        JSON.stringify(mergedTags) !== JSON.stringify(duplicate.tags) ||
        mergedConfidence !== duplicate.confidence ||
        importance > duplicate.importance
      // 有变化则更新并记录审计
      if (changed) {
        // 更新已有记忆
        db.prepare(
          `UPDATE user_memories
           SET content = ?, tags = ?, confidence = ?, importance = MAX(importance, ?), updated_at = ?
           WHERE id = ? AND tenant_id = ? AND user_id = ?`
        ).run(nextContent, JSON.stringify(mergedTags), mergedConfidence, importance, nowIso, duplicate.id, scope.tenantId, scope.userId)
        // 写入合并审计
        writeMemoryAudit(db, scope, duplicate.id, 'update', `近重复合并（${reason || '写入去重'}）：${duplicate.content.slice(0, 60)} -> ${nextContent.slice(0, 60)}`, nowIso)
      }
      // 重新读取最新视图
      const latest = getMemoryById(db, scope, duplicate.id) ?? duplicate
      // 返回合并结果
      return { item: latest, action: changed ? 'updated' : 'duplicate', supersededIds: [] }
    }
    // 检测与同作用域已有记忆的冲突
    const conflictIds: string[] = []
    // 冲突原因
    let conflictReason = ''
    // 遍历已有记忆
    for (const item of existing) {
      // 检测冲突
      const conflict = detectMemoryConflict(item.content, content, item.tags, tags)
      // 冲突则记录
      if (conflict.conflict) {
        // 收集冲突 ID
        conflictIds.push(item.id)
        // 记录第一条冲突原因
        if (!conflictReason) conflictReason = conflict.reason
      }
    }
    // 容量判断：超过活跃上限则先归档最弱条目
    const activeLimit = AGENT_RUNTIME_LIMITS.memoryMaxActivePerScope
    // 需要腾出的槽位数（冲突条目会被替代，因此从活跃数中扣除）
    const effectiveActiveCount = existing.length - conflictIds.length
    // 超出上限则归档
    if (effectiveActiveCount >= activeLimit) archiveWeakestMemories(db, scope, targetProjectId, effectiveActiveCount - activeLimit + 1, nowIso)
    // 生成新记忆 ID
    const id = randomUUID()
    // 插入新记录
    db.prepare(
      `INSERT INTO user_memories (
         id, tenant_id, user_id, content, tags, project_id, source_conversation_id, source_kind,
         confidence, importance, last_used_at, use_count, status, superseded_by, superseded_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, 'active', '', '', ?, ?)`
    ).run(
      id,
      scope.tenantId,
      scope.userId,
      content,
      JSON.stringify(tags),
      targetProjectId,
      sourceConversationId,
      sourceKind,
      confidence,
      importance,
      nowIso,
      nowIso
    )
    // 将被冲突的新记忆替代的旧条目设为 superseded
    for (const oldId of conflictIds) {
      // 找到旧视图用于正文摘要
      const oldItem = existing.find((item) => item.id === oldId)
      // 存在则标记替代
      if (oldItem) markSuperseded(db, scope, oldItem, id, conflictReason || reason || '冲突替代', nowIso)
    }
    // 写入新记忆创建审计
    const scopeLabel = targetProjectId ? `项目级(${targetProjectId})` : '账号级'
    // 审计详情
    const createDetail = [
      `来源：${sourceKind}`,
      `范围：${scopeLabel}`,
      `置信度：${confidence.toFixed(2)}`,
      conflictIds.length ? `替代 ${conflictIds.length} 条冲突记忆（${conflictReason || '冲突替代'}）` : '',
      reason ? `原因：${reason}` : ''
    ]
      .filter(Boolean)
      .join('；')
    // 写入审计
    writeMemoryAudit(db, scope, id, 'create', createDetail, nowIso)
    // 读取新记录视图
    const created = getMemoryById(db, scope, id)
    // 理论上必然存在
    if (!created) throw new Error('保存记忆失败')
    // 返回结果
    return { item: created, action: conflictIds.length ? 'superseded' : 'created', supersededIds: conflictIds }
  })
}

/** 新增一条长期记忆（兼容旧调用），返回最终记忆视图。 */
export function addMemory(db: DatabaseSync, scope: MemoryScope, input: { content: string; tags?: string[]; projectId?: string } & MemoryWriteOptions): MemoryItemView {
  // 调用详细实现并返回视图
  return addMemoryDetailed(db, scope, input).item
}

/** 更新指定记忆的内容/标签/元数据，并把同作用域内冲突或被覆盖的其它记忆标记为 superseded。 */
export function updateMemory(
  db: DatabaseSync,
  scope: MemoryScope,
  id: string,
  input: { content?: string; tags?: string[]; confidence?: number; importance?: number } & MemoryWriteOptions
): MemoryItemView | null {
  // 记忆 ID 去空白
  const memoryId = String(id ?? '').trim()
  // 空 ID 直接返回
  if (!memoryId) return null
  // 读取旧记忆（校验归属）
  const old = getMemoryById(db, scope, memoryId)
  // 不存在或不属于当前账号返回 null
  if (!old) return null
  // 只允许更新活跃记忆
  if (old.status !== 'active') return old
  // 新正文：传入则规范化，否则保留旧正文
  const nextContent = input.content !== undefined ? normalizeMemoryContent(input.content) : old.content
  // 新标签：传入则规范化，否则保留旧标签
  const nextTags = input.tags !== undefined ? normalizeMemoryTags(input.tags) : old.tags
  // 新置信度
  const nextConfidence = input.confidence !== undefined ? normalizeUnitValue(input.confidence, old.confidence) : old.confidence
  // 新重要度
  const nextImportance = input.importance !== undefined ? normalizeUnitValue(input.importance, old.importance) : old.importance
  // 来源会话：传入则覆盖
  const nextConversationId = input.sourceConversationId?.trim() || old.sourceConversationId
  // 当前时间
  const nowIso = new Date().toISOString()
  // 原因
  const reason = String(input.reason ?? '').trim()
  // 事务内更新与冲突处理
  return runInTransaction(db, () => {
    // 更新主记录；阶段 20D：正文变化时清空旧向量，让下次召回惰性重算
    const contentChanged = nextContent !== old.content
    // 内容变化时清空 embedding 与 embedding_model
    db.prepare(
      `UPDATE user_memories
       SET content = ?, tags = ?, confidence = ?, importance = ?, source_conversation_id = ?,
           embedding = CASE WHEN ? = 1 THEN '' ELSE embedding END,
           embedding_model = CASE WHEN ? = 1 THEN '' ELSE embedding_model END,
           updated_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    ).run(
      nextContent,
      JSON.stringify(nextTags),
      nextConfidence,
      nextImportance,
      nextConversationId,
      contentChanged ? 1 : 0,
      contentChanged ? 1 : 0,
      nowIso,
      memoryId,
      scope.tenantId,
      scope.userId
    )
    // 写入更新审计
    writeMemoryAudit(db, scope, memoryId, 'update', `更新记忆（${reason || '显式更新'}）：${old.content.slice(0, 60)} -> ${nextContent.slice(0, 60)}`, nowIso)
    // 读取同作用域其它活跃记忆
    const others = loadSameScopeActiveMemories(db, scope, old.projectId, memoryId)
    // 检测冲突或近重复，标记被新版本覆盖
    for (const other of others) {
      // 近重复直接视为被覆盖
      const nearDuplicate = isNearDuplicateMemory(other.content, nextContent) || memorySimilarity(other.content, other.tags, nextContent) >= AGENT_RUNTIME_LIMITS.memoryDuplicateSimilarityThreshold
      // 冲突检测
      const conflict = detectMemoryConflict(other.content, nextContent, other.tags, nextTags)
      // 命中任一规则则替代旧条目
      if (nearDuplicate || conflict.conflict) {
        // 标记替代并写审计
        markSuperseded(db, scope, other, memoryId, conflict.conflict ? conflict.reason : '更新后覆盖近重复记忆', nowIso)
      }
    }
    // 返回最新视图
    return getMemoryById(db, scope, memoryId)
  })
}

/** 删除当前账号的一条长期记忆，并写入删除审计；不存在或不属于当前账号返回 false。 */
export function deleteMemory(db: DatabaseSync, scope: MemoryScope, id: string): boolean {
  // 记忆 ID 去空白
  const memoryId = String(id ?? '').trim()
  // 空 ID 直接失败
  if (!memoryId) return false
  // 读取旧记忆用于审计
  const old = getMemoryById(db, scope, memoryId)
  // 不属于当前账号直接失败
  if (!old) return false
  // 当前时间
  const nowIso = new Date().toISOString()
  // 事务内删除与审计
  return runInTransaction(db, () => {
    // 强制同租户同用户才能删除
    const result = db.prepare('DELETE FROM user_memories WHERE id = ? AND tenant_id = ? AND user_id = ?').run(memoryId, scope.tenantId, scope.userId)
    // 影响行数大于 0 表示删除成功
    const deleted = Number(result.changes ?? 0) > 0
    // 删除成功写审计
    if (deleted) writeMemoryAudit(db, scope, memoryId, 'forget', `删除记忆：${old.content.slice(0, 90)}`, nowIso)
    // 返回结果
    return deleted
  })
}

/** 清空当前账号的全部长期记忆（含账号级与项目级），返回删除条数并写入清空审计。 */
export function clearMemories(db: DatabaseSync, scope: MemoryScope): number {
  // 当前时间
  const nowIso = new Date().toISOString()
  // 事务内删除与审计
  return runInTransaction(db, () => {
    // 强制同租户同用户才能清空
    const result = db.prepare('DELETE FROM user_memories WHERE tenant_id = ? AND user_id = ?').run(scope.tenantId, scope.userId)
    // 删除条数
    const removed = Number(result.changes ?? 0)
    // 写入清空审计
    if (removed > 0) writeMemoryAudit(db, scope, '', 'clear_all', `清空当前账号全部记忆，共 ${removed} 条`, nowIso)
    // 返回删除条数
    return removed
  })
}

/** 列出当前账号最近的记忆写入审计。 */
export function listMemoryAudits(db: DatabaseSync, scope: MemoryScope, limit: number = AGENT_RUNTIME_LIMITS.memoryDefaultAuditList): MemoryAuditView[] {
  // 条数收敛到 1~审计上限
  const safeLimit = Math.max(1, Math.min(AGENT_RUNTIME_LIMITS.memoryMaxAudits, Math.floor(limit)))
  // 查询当前账号审计
  const rows = db
    .prepare(
      `SELECT id, memory_id, action, detail, created_at
       FROM memory_audits
       WHERE tenant_id = ? AND user_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`
    )
    .all(scope.tenantId, scope.userId, safeLimit) as unknown as Array<{
    id: string
    memory_id: string
    action: string
    detail: string
    created_at: string
  }>
  // 映射共享视图
  return rows.map((row) => ({
    id: row.id,
    memoryId: row.memory_id,
    action: row.action,
    detail: row.detail,
    createdAt: row.created_at
  }))
}

/** 把记忆列表拼成系统提示词段落；无记忆返回空串，超出字符预算时明确标注省略。 */
export function buildMemoriesPrompt(
  items: MemoryItemView[],
  maxChars: number = AGENT_RUNTIME_LIMITS.memoryPromptMaxChars
): string {
  // 无条件返回空串
  if (items.length === 0) return ''
  // 单条最大字符数
  const itemMaxChars = AGENT_RUNTIME_LIMITS.memoryPromptMaxItemChars
  // 逐条生成列表行
  const lines = items.map((item) => {
    // 标签展示
    const tags = item.tags.length > 0 ? `【${item.tags.join('、')}】` : ''
    // 单条记忆按配置截断
    const content = item.content.length > itemMaxChars ? `${item.content.slice(0, itemMaxChars)}…` : item.content
    // 项目级记忆加范围标识，帮助模型区分适用范围
    const scopeLabel = item.projectId ? `[项目记忆] ` : ''
    // 生成一行
    return `- ${scopeLabel}${tags}${content}`
  })
  // 拼接正文
  let body = lines.join('\n')
  // 超长截断该文本部分并标注省略
  if (body.length > maxChars) body = `${body.slice(0, Math.max(0, maxChars - 14))}\n…（更多记忆已省略）`
  // 明确记忆用途与边界
  return `用户长期记忆（用户此前明确要求记住的事实或偏好，可作为参考；与当前用户指令冲突时以当前指令为准）：\n${body}`
}