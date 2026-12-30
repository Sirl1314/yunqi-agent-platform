/**
 * 阶段 18B：Agent Trace 本地仓储。
 * 读写全部强制 tenant_id + user_id 隔离；保存时先写 trace 主记录，再重建该 trace 的 span，
 * 并清理超出集中上限的历史 trace，避免本地库无限增长。
 */
import type { DatabaseSync } from 'node:sqlite'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'
import type {
  AgentTraceDetail,
  AgentTraceSpanKind,
  AgentTraceSpanStatus,
  AgentTraceSpanView,
  AgentTraceStatus,
  AgentTraceSummary
} from '../../../shared/models'

/** 数据库 trace 行结构。 */
interface TraceRow {
  // trace 主键
  id: string
  // 会话 ID
  conversation_id: string
  // 助手消息 ID
  message_id: string
  // 状态
  status: string
  // 开始时间
  started_at: string
  // 结束时间
  ended_at: string
  // 总耗时
  duration_ms: number
  // span 数量
  span_count: number
  // 失败 span 数量
  error_span_count: number
  // 根属性 JSON
  attributes_json: string
}

/** 数据库 span 行结构。 */
interface SpanRow {
  // span 主键
  id: string
  // 所属 trace
  trace_id: string
  // 父 span
  parent_span_id: string
  // 名称
  name: string
  // 类型
  kind: string
  // 状态
  status: string
  // 开始时间
  started_at: string
  // 结束时间
  ended_at: string
  // 耗时毫秒
  duration_ms: number
  // 属性 JSON
  attributes_json: string
  // 错误摘要
  error: string
}

/** 仓储查询作用域（强制租户 + 用户隔离）。 */
export interface TraceScope {
  /** 租户 ID。 */
  tenantId: string
  /** 用户 ID。 */
  userId: string
}

/** 安全解析 JSON 对象，失败返回空对象。 */
function parseObject(raw: string): Record<string, unknown> {
  // 尝试解析
  try {
    // 解析结果
    const parsed = JSON.parse(raw) as unknown
    // 仅接受普通对象
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    // 其他类型返回空对象
    return {}
  } catch {
    // 解析失败返回空对象
    return {}
  }
}

/** 归一化 trace 状态枚举。 */
function normalizeTraceStatus(value: string): AgentTraceStatus {
  // 已完成
  if (value === 'completed') return 'completed'
  // 出错
  if (value === 'error') return 'error'
  // 中止
  if (value === 'aborted') return 'aborted'
  // 其余按运行中
  return 'running'
}

/** 归一化 span 类型枚举。 */
function normalizeSpanKind(value: string): AgentTraceSpanKind {
  // 合法类型集合
  const kinds: AgentTraceSpanKind[] = ['agent', 'model', 'tool', 'permission', 'compaction', 'reasoning']
  // 命中就返回，否则回退 agent
  return kinds.includes(value as AgentTraceSpanKind) ? (value as AgentTraceSpanKind) : 'agent'
}

/** 归一化 span 状态枚举。 */
function normalizeSpanStatus(value: string): AgentTraceSpanStatus {
  // 成功
  if (value === 'ok') return 'ok'
  // 失败
  if (value === 'error') return 'error'
  // 其余未设置
  return 'unset'
}

/** trace 行转摘要视图。 */
function toSummary(row: TraceRow): AgentTraceSummary {
  // 返回摘要
  return {
    traceId: row.id,
    conversationId: row.conversation_id,
    messageId: row.message_id,
    status: normalizeTraceStatus(row.status),
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: Number(row.duration_ms) || 0,
    spanCount: Number(row.span_count) || 0,
    errorSpanCount: Number(row.error_span_count) || 0,
    attributes: parseObject(row.attributes_json)
  }
}

/** span 行转视图。 */
function toSpan(row: SpanRow): AgentTraceSpanView {
  // 返回 span 视图
  return {
    id: row.id,
    traceId: row.trace_id,
    parentSpanId: row.parent_span_id,
    name: row.name,
    kind: normalizeSpanKind(row.kind),
    status: normalizeSpanStatus(row.status),
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: Number(row.duration_ms) || 0,
    attributes: parseObject(row.attributes_json),
    error: row.error
  }
}

/** 保存（插入或更新）一条 Trace 及其全部 Span，并清理超限历史记录。 */
export function saveAgentTrace(db: DatabaseSync, scope: TraceScope, trace: AgentTraceDetail): void {
  // 必须有 trace ID 与消息 ID（无消息 ID 的早期失败不落库）
  if (!trace.traceId || !trace.messageId) return
  // 当前时间
  const now = new Date().toISOString()
  // 根属性 JSON
  const attributesJson = JSON.stringify(trace.attributes ?? {})
  // 查询是否已存在
  const existing = db
    .prepare('SELECT id FROM agent_traces WHERE id = ? AND tenant_id = ? AND user_id = ?')
    .get(trace.traceId, scope.tenantId, scope.userId) as { id: string } | undefined
  if (existing) {
    // 更新主记录
    db.prepare(
      `UPDATE agent_traces
       SET conversation_id = ?, message_id = ?, status = ?, started_at = ?, ended_at = ?,
           duration_ms = ?, span_count = ?, error_span_count = ?, attributes_json = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    ).run(
      trace.conversationId,
      trace.messageId,
      trace.status,
      trace.startedAt,
      trace.endedAt,
      Math.max(0, Math.round(trace.durationMs)),
      Math.max(0, trace.spanCount),
      Math.max(0, trace.errorSpanCount),
      attributesJson,
      now,
      trace.traceId,
      scope.tenantId,
      scope.userId
    )
  } else {
    // 同一消息若已有旧 trace（例如异常重启重跑），先清理旧记录保证 message_id 唯一
    const byMessage = db
      .prepare('SELECT id FROM agent_traces WHERE message_id = ? AND tenant_id = ? AND user_id = ?')
      .get(trace.messageId, scope.tenantId, scope.userId) as { id: string } | undefined
    if (byMessage && byMessage.id !== trace.traceId) {
      // 删除旧 span 与旧 trace
      db.prepare('DELETE FROM agent_spans WHERE trace_id = ? AND tenant_id = ? AND user_id = ?').run(
        byMessage.id,
        scope.tenantId,
        scope.userId
      )
      db.prepare('DELETE FROM agent_traces WHERE id = ? AND tenant_id = ? AND user_id = ?').run(
        byMessage.id,
        scope.tenantId,
        scope.userId
      )
    }
    // 插入主记录
    db.prepare(
      `INSERT INTO agent_traces
       (id, tenant_id, user_id, conversation_id, message_id, status, started_at, ended_at,
        duration_ms, span_count, error_span_count, attributes_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      trace.traceId,
      scope.tenantId,
      scope.userId,
      trace.conversationId,
      trace.messageId,
      trace.status,
      trace.startedAt,
      trace.endedAt,
      Math.max(0, Math.round(trace.durationMs)),
      Math.max(0, trace.spanCount),
      Math.max(0, trace.errorSpanCount),
      attributesJson,
      now,
      now
    )
  }
  // 重建 span 明细：先删旧数据再批量插入
  db.prepare('DELETE FROM agent_spans WHERE trace_id = ? AND tenant_id = ? AND user_id = ?').run(
    trace.traceId,
    scope.tenantId,
    scope.userId
  )
  // 预编译插入语句
  const insertSpan = db.prepare(
    `INSERT INTO agent_spans
     (id, trace_id, tenant_id, user_id, parent_span_id, name, kind, status, started_at, ended_at,
      duration_ms, attributes_json, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  // 限制最多写入集中上限数量的 span
  for (const span of trace.spans.slice(0, AGENT_RUNTIME_LIMITS.traceMaxSpans)) {
    // 单条写入
    insertSpan.run(
      span.id,
      trace.traceId,
      scope.tenantId,
      scope.userId,
      span.parentSpanId,
      span.name,
      span.kind,
      span.status,
      span.startedAt,
      span.endedAt,
      Math.max(0, Math.round(span.durationMs)),
      JSON.stringify(span.attributes ?? {}),
      span.error ?? '',
      now
    )
  }
  // 清理当前账号超出上限的最旧 trace 及其 span
  const overflow = db
    .prepare(
      `SELECT id FROM agent_traces
       WHERE tenant_id = ? AND user_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT -1 OFFSET ?`
    )
    .all(scope.tenantId, scope.userId, AGENT_RUNTIME_LIMITS.traceMaxStored) as Array<{ id: string }>
  for (const row of overflow) {
    // 删除过期 span
    db.prepare('DELETE FROM agent_spans WHERE trace_id = ? AND tenant_id = ? AND user_id = ?').run(
      row.id,
      scope.tenantId,
      scope.userId
    )
    // 删除过期 trace
    db.prepare('DELETE FROM agent_traces WHERE id = ? AND tenant_id = ? AND user_id = ?').run(
      row.id,
      scope.tenantId,
      scope.userId
    )
  }
}

/** 列出当前账号最近的 Trace 摘要，可按会话过滤。 */
export function listAgentTraces(
  db: DatabaseSync,
  scope: TraceScope,
  options?: { conversationId?: string; limit?: number }
): AgentTraceSummary[] {
  // 限制条数范围
  const limit = Math.max(1, Math.min(200, Math.round(options?.limit ?? AGENT_RUNTIME_LIMITS.traceListLimit)))
  // 按会话过滤与否走不同语句
  const rows = options?.conversationId
    ? (db
        .prepare(
          `SELECT id, conversation_id, message_id, status, started_at, ended_at, duration_ms,
                  span_count, error_span_count, attributes_json
           FROM agent_traces
           WHERE tenant_id = ? AND user_id = ? AND conversation_id = ?
           ORDER BY started_at DESC, rowid DESC
           LIMIT ?`
        )
        .all(scope.tenantId, scope.userId, options.conversationId, limit) as unknown as TraceRow[])
    : (db
        .prepare(
          `SELECT id, conversation_id, message_id, status, started_at, ended_at, duration_ms,
                  span_count, error_span_count, attributes_json
           FROM agent_traces
           WHERE tenant_id = ? AND user_id = ?
           ORDER BY started_at DESC, rowid DESC
           LIMIT ?`
        )
        .all(scope.tenantId, scope.userId, limit) as unknown as TraceRow[])
  // 转视图返回
  return rows.map(toSummary)
}

/** 按 traceId 读取详情（含全部 span），不存在或不属于当前账号返回 null。 */
export function getAgentTrace(db: DatabaseSync, scope: TraceScope, traceId: string): AgentTraceDetail | null {
  // 读主记录
  const row = db
    .prepare(
      `SELECT id, conversation_id, message_id, status, started_at, ended_at, duration_ms,
              span_count, error_span_count, attributes_json
       FROM agent_traces
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    )
    .get(traceId, scope.tenantId, scope.userId) as unknown as TraceRow | undefined
  // 不存在返回 null
  if (!row) return null
  // 读 span 列表，按开始时间与 rowid 稳定排序
  const spans = db
    .prepare(
      `SELECT id, trace_id, parent_span_id, name, kind, status, started_at, ended_at,
              duration_ms, attributes_json, error
       FROM agent_spans
       WHERE trace_id = ? AND tenant_id = ? AND user_id = ?
       ORDER BY started_at ASC, rowid ASC`
    )
    .all(traceId, scope.tenantId, scope.userId) as unknown as SpanRow[]
  // 组装详情
  const summary = toSummary(row)
  return {
    ...summary,
    spans: spans.map(toSpan)
  }
}