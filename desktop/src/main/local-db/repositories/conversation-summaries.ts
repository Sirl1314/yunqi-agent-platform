/**
 * 会话历史压缩摘要缓存仓储（阶段 13 补强八）：
 * - 智能摘要模式按会话缓存已压缩到的消息数量与摘要正文，后续轮次只增量压缩新增的早期消息；
 * - 所有读写强制带 tenant_id + user_id，写入前校验会话归属，防止跨账号读写。
 */
import type { DatabaseSync } from 'node:sqlite'

/** 摘要缓存作用域：租户 + 用户。 */
export interface ConversationSummaryScope {
  // 租户 ID
  tenantId: string
  // 用户 ID
  userId: string
}

/** 数据库里的摘要缓存行。 */
interface ConversationSummaryRow {
  // 会话 ID
  conversation_id: string
  // 已压缩的消息数量（从会话最早消息开始计数）
  summarized_count: number
  // 摘要正文
  summary: string
  // 最近更新时间
  updated_at: string
}

/** 摘要缓存记录。 */
export interface ConversationSummaryRecord {
  // 会话 ID
  conversationId: string
  // 已压缩的消息数量
  summarizedCount: number
  // 摘要正文
  summary: string
  // 最近更新时间
  updatedAt: string
}

/** 读取指定会话的摘要缓存；不存在返回 null。 */
export function getConversationSummary(
  db: DatabaseSync,
  scope: ConversationSummaryScope,
  conversationId: string
): ConversationSummaryRecord | null {
  // 带租户与用户条件查询，避免读到其他账号缓存
  const row = db
    .prepare(
      `SELECT conversation_id, summarized_count, summary, updated_at
       FROM conversation_context_summaries
       WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?`
    )
    .get(conversationId, scope.tenantId, scope.userId) as unknown as ConversationSummaryRow | undefined
  // 查不到返回 null
  if (!row) return null
  // 转成对外记录
  return {
    conversationId: row.conversation_id,
    summarizedCount: Number(row.summarized_count) || 0,
    summary: row.summary || '',
    updatedAt: row.updated_at || ''
  }
}

/** 保存或更新指定会话的摘要缓存；会话不属于当前账号时直接忽略。 */
export function saveConversationSummary(
  db: DatabaseSync,
  scope: ConversationSummaryScope,
  conversationId: string,
  summarizedCount: number,
  summary: string
): boolean {
  // 先校验会话归属，防止往别人的会话写缓存
  const owned = db
    .prepare('SELECT id FROM conversations WHERE id = ? AND tenant_id = ? AND user_id = ?')
    .get(conversationId, scope.tenantId, scope.userId) as { id: string } | undefined
  // 不存在或不属于当前账号时拒绝写入
  if (!owned) return false
  // 规范化已压缩数量为非负整数
  const count = Math.max(0, Math.floor(Number(summarizedCount) || 0))
  // 摘要限制 4000 字，避免缓存膨胀
  const text = String(summary ?? '').trim().slice(0, 4000)
  // 当前时间 ISO
  const now = new Date().toISOString()
  // 按会话主键 upsert，同时带账号隔离条件
  db.prepare(
    `INSERT INTO conversation_context_summaries (
       conversation_id, tenant_id, user_id, summarized_count, summary, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(conversation_id) DO UPDATE SET
       summarized_count = excluded.summarized_count,
       summary = excluded.summary,
       updated_at = excluded.updated_at
     WHERE conversation_context_summaries.tenant_id = excluded.tenant_id
       AND conversation_context_summaries.user_id = excluded.user_id`
  ).run(conversationId, scope.tenantId, scope.userId, count, text, now)
  // 写入成功
  return true
}