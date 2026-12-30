/**
 * 本地用量日志仓储：每次模型调用写入本地 SQLite 供离线统计。
 * 平台试用 Token 账本只统计云端网关调用（由云端直接扣减）；BYOK 直连只保留本地记录，不上报云端。
 * reported 字段保留用于标记历史 pending 记录是否已归档，避免旧版本遗留队列继续上报污染平台账本。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

/** 本地用量日志记录。 */
export interface UsageLogRecord {
  /** 本地日志 ID */
  id: string
  /** 所属租户 */
  tenantId: string
  /** 所属用户 */
  userId: string
  /** 关联会话 ID，可空 */
  conversationId: string | null
  /** 模型 ID */
  model: string
  /** 输入 token */
  promptTokens: number
  /** 输出 token */
  completionTokens: number
  /** 总 token */
  tokens: number
  /** 调用耗时（毫秒） */
  latencyMs: number
  /** 上报云端用的幂等键 */
  idempotencyKey: string
  /** 是否已上报云端 */
  reported: boolean
  /** 创建时间 */
  createdAt: string
}

/** 数据库行结构（snake_case）。 */
interface UsageLogRow {
  // 主键
  id: string
  // 所属租户
  tenant_id: string
  // 所属用户
  user_id: string
  // 会话 ID
  conversation_id: string | null
  // 模型
  model: string
  // 输入 token
  prompt_tokens: number
  // 输出 token
  completion_tokens: number
  // 总 token
  tokens: number
  // 耗时
  latency_ms: number
  // 幂等键
  idempotency_key: string
  // 已上报标记 0/1
  reported: number
  // 创建时间
  created_at: string
}

/** 行转记录。 */
function toRecord(row: UsageLogRow): UsageLogRecord {
  // 字段逐一映射
  return {
    id: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    conversationId: row.conversation_id,
    model: row.model,
    promptTokens: Number(row.prompt_tokens),
    completionTokens: Number(row.completion_tokens),
    tokens: Number(row.tokens),
    latencyMs: Number(row.latency_ms),
    idempotencyKey: row.idempotency_key,
    reported: Number(row.reported) === 1,
    createdAt: row.created_at
  }
}

/** 追加一条本地用量日志，返回新记录。 */
export function addUsageLog(
  db: DatabaseSync,
  input: {
    tenantId: string
    userId: string
    conversationId?: string | null
    model: string
    promptTokens: number
    completionTokens: number
    latencyMs: number
    meta?: Record<string, unknown>
    /** 是否已由云端计量（例如云端网关调用），置 true 时不进入待上报队列 */
    reported?: boolean
  }
): UsageLogRecord {
  // 本地日志主键
  const id = randomUUID()
  // 上报幂等键直接用日志 ID，重试多次也只扣一次
  const idempotencyKey = `local-${id}`
  // 当前时间
  const now = new Date().toISOString()
  // 总 token
  const tokens = Math.max(0, input.promptTokens) + Math.max(0, input.completionTokens)
  // 云端网关等已计量调用直接标记已上报，避免后续补报造成重复扣额度
  const reported = input.reported === true
  // 写入日志行
  db.prepare(
    `INSERT INTO usage_logs (
       id, tenant_id, user_id, conversation_id, model, prompt_tokens, completion_tokens,
       tokens, latency_ms, idempotency_key, reported, meta_json, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.tenantId,
    input.userId,
    input.conversationId ?? null,
    input.model,
    input.promptTokens,
    input.completionTokens,
    tokens,
    input.latencyMs,
    idempotencyKey,
    reported ? 1 : 0,
    JSON.stringify(input.meta ?? {}),
    now
  )
  // 返回新记录
  return {
    id,
    tenantId: input.tenantId,
    userId: input.userId,
    conversationId: input.conversationId ?? null,
    model: input.model,
    promptTokens: input.promptTokens,
    completionTokens: input.completionTokens,
    tokens,
    latencyMs: input.latencyMs,
    idempotencyKey,
    reported,
    createdAt: now
  }
}

/** 列出当前账号尚未上报成功的用量日志（按时间正序，最多 200 条）。 */
export function listPendingUsageLogs(
  db: DatabaseSync,
  tenantId: string,
  userId: string
): UsageLogRecord[] {
  // 强制带 tenant_id + user_id，只处理自己账号的待上报队列
  const rows = db
    .prepare(
      `SELECT id, tenant_id, user_id, conversation_id, model, prompt_tokens, completion_tokens,
              tokens, latency_ms, idempotency_key, reported, created_at
       FROM usage_logs
       WHERE tenant_id = ? AND user_id = ? AND reported = 0
       ORDER BY created_at ASC, rowid ASC
       LIMIT 200`
    )
    .all(tenantId, userId) as unknown as UsageLogRow[]
  // 映射成记录
  return rows.map(toRecord)
}

/** 标记某条日志已成功上报云端（带归属条件防越权）。 */
export function markUsageLogReported(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  id: string
): void {
  // 只更新属于当前账号的日志
  db.prepare(
    'UPDATE usage_logs SET reported = 1 WHERE id = ? AND tenant_id = ? AND user_id = ?'
  ).run(id, tenantId, userId)
}