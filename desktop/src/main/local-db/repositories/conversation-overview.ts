/**
 * 阶段 32：对话摘要（概览）仓储。
 * - 记录并读取“本次会话用到的长期记忆”引用：提示词召回 / 工具检索 / 工具保存；
 * - 引用记录按租户 + 用户 + 会话隔离，查询时联表 user_memories 取最新正文与标签；
 * - 写入失败静默降级，不影响对话主链路。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { ConversationOverviewMemory } from '@shared/models'

/** 会话记忆引用的作用域：租户 + 用户 + 会话，全部来自主进程可信上下文。 */
export interface ConversationMemoryRefScope {
  /** 所属租户 ID */
  tenantId: string
  /** 所属用户 ID */
  userId: string
  /** 所属会话 ID */
  conversationId: string
}

/** 记忆引用方式：提示词召回 / 工具检索 / 工具保存。 */
export type ConversationMemoryRefSource = 'recall' | 'search' | 'save'

/** 数据库里的会话记忆引用联表行结构（snake_case）。 */
interface ConversationMemoryRefRow {
  // 记忆 ID
  memory_id: string
  // 引用方式
  source: string
  // 首次引用时间
  created_at: string
  // 记忆正文
  content: string
  // 记忆标签 JSON 字符串
  tags: string
}

/** 把引用方式收敛为合法枚举，未知值按提示词召回处理。 */
function normalizeRefSource(value: string): ConversationMemoryRefSource {
  // 工具检索
  if (value === 'search') return 'search'
  // 工具保存
  if (value === 'save') return 'save'
  // 其余按提示词召回
  return 'recall'
}

/** 解析记忆标签 JSON，失败返回空数组。 */
function parseTags(raw: string): string[] {
  // 空串直接返回空数组
  if (!raw) return []
  try {
    // 解析 JSON 数组
    const parsed = JSON.parse(raw) as unknown
    // 只接受字符串数组
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    // 解析失败视为无标签
    return []
  }
}

/**
 * 记录本次会话引用过的长期记忆（同一会话内同一记忆只保留首次引用记录）。
 * 传入空会话 ID 或空记忆列表时直接返回；单条写入失败不影响其他条目。
 */
export function recordConversationMemoryRefs(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  conversationId: string,
  memoryIds: string[],
  source: ConversationMemoryRefSource
): void {
  // 会话 ID 去空白
  const cid = String(conversationId ?? '').trim()
  // 缺少会话 ID 或记忆列表为空时不记录
  if (!cid || !Array.isArray(memoryIds) || memoryIds.length === 0) return
  // 写入时间统一取当前时间
  const nowIso = new Date().toISOString()
  // 预编译插入语句：主键冲突（同会话同记忆已记录）直接忽略，保留首次引用方式
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO conversation_memory_refs
       (tenant_id, user_id, conversation_id, memory_id, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
  // 逐条去重写入
  for (const rawId of memoryIds) {
    // 记忆 ID 规范化
    const memoryId = String(rawId ?? '').trim()
    // 空 ID 跳过
    if (!memoryId) continue
    try {
      // 写入引用记录
      stmt.run(scope.tenantId, scope.userId, cid, memoryId, source, nowIso)
    } catch {
      // 单条引用记录失败不影响对话主流程
    }
  }
}

/**
 * 列出指定会话引用过的长期记忆（联表 user_memories 取正文与标签）。
 * 已删除的记忆不再返回；按首次引用时间倒序排列。
 */
export function listConversationMemoryRefs(
  db: DatabaseSync,
  scope: ConversationMemoryRefScope
): ConversationOverviewMemory[] {
  // 三列作用域强制过滤，并校验记忆归属当前租户与用户
  const rows = db
    .prepare(
      `SELECT r.memory_id, r.source, r.created_at, m.content, m.tags
       FROM conversation_memory_refs r
       JOIN user_memories m
         ON m.id = r.memory_id AND m.tenant_id = r.tenant_id AND m.user_id = r.user_id
       WHERE r.tenant_id = ? AND r.user_id = ? AND r.conversation_id = ?
       ORDER BY r.created_at DESC, r.rowid DESC`
    )
    .all(scope.tenantId, scope.userId, scope.conversationId) as unknown as ConversationMemoryRefRow[]
  // 逐行转为面板视图
  return rows.map((row) => ({
    // 记忆 ID
    id: row.memory_id,
    // 记忆正文
    content: row.content,
    // 解析标签
    tags: parseTags(row.tags),
    // 引用方式
    source: normalizeRefSource(row.source),
    // 首次引用时间
    createdAt: row.created_at
  }))
}