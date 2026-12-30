/**
 * 主对话路由审计仓储（阶段 33）：
 * 每条路由决策都按 tenant_id + user_id 隔离落库，供设置页最近路由记录、
 * 误匹配纠错复盘与离线评测使用；不保存系统提示词等敏感内部内容。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AgentRouteDecisionView, RouteCandidateSummary } from '@shared/models'

/** 数据库中的路由审计行（snake_case）。 */
interface RouteDecisionRow {
  // 主键
  id: string
  // 会话 ID
  conversation_id: string
  // 触发消息 ID
  message_id: string
  // 决策结果
  decision: string
  // 命中专家 ID
  agent_id: string
  // 路由模式快照
  mode: string
  // 置信度
  confidence: number
  // 候选分差
  margin: number
  // 可读原因
  reason: string
  // 路由来源
  router_kind: string
  // 候选快照 JSON
  candidates_json: string
  // 路由耗时毫秒
  latency_ms: number
  // 输入 token
  prompt_tokens: number
  // 输出 token
  completion_tokens: number
  // 创建时间
  created_at: string
}

/** 写入路由审计的入参。 */
export interface RouteDecisionInput {
  // 所属会话 ID
  conversationId: string
  // 触发消息 ID（可空）
  messageId?: string
  // 决策结果
  decision: 'explicit' | 'general' | 'handoff' | 'delegate' | 'fallback' | 'correction'
  // 命中或尝试命中的专家 ID
  agentId?: string
  // 路由模式
  mode: string
  // 置信度
  confidence?: number
  // 候选分差
  margin?: number
  // 可读原因
  reason?: string
  // 路由来源
  routerKind: string
  // 候选快照
  candidates?: RouteCandidateSummary[]
  // 路由耗时
  latencyMs?: number
  // 输入 token
  promptTokens?: number
  // 输出 token
  completionTokens?: number
}

/** 安全解析候选快照 JSON，损坏时返回空数组。 */
function parseCandidates(raw: string | undefined): RouteCandidateSummary[] {
  // 空值直接返回空数组
  if (!raw) return []
  try {
    // 解析 JSON
    const parsed = JSON.parse(raw)
    // 只接受数组
    return Array.isArray(parsed) ? (parsed as RouteCandidateSummary[]) : []
  } catch {
    // 损坏内容不影响列表展示
    return []
  }
}

/** 把数据库行转成共享视图。 */
function toRouteDecisionView(row: RouteDecisionRow): AgentRouteDecisionView {
  // 字段逐一映射，避免泄漏内部列名
  return {
    id: row.id,
    conversationId: row.conversation_id,
    messageId: row.message_id ?? '',
    decision: row.decision,
    agentId: row.agent_id ?? '',
    mode: row.mode,
    confidence: Number(row.confidence) || 0,
    margin: Number(row.margin) || 0,
    reason: row.reason ?? '',
    routerKind: row.router_kind ?? '',
    candidates: parseCandidates(row.candidates_json),
    latencyMs: Number(row.latency_ms) || 0,
    promptTokens: Number(row.prompt_tokens) || 0,
    completionTokens: Number(row.completion_tokens) || 0,
    createdAt: row.created_at
  }
}

/** 插入一条路由决策审计并返回记录 ID。 */
export function insertRouteDecision(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  input: RouteDecisionInput
): string {
  // 生成记录 ID
  const id = randomUUID()
  // 当前时间 ISO
  const now = new Date().toISOString()
  // 插入记录，所有字段参数化写入
  db.prepare(
    `INSERT INTO agent_route_decisions (
       id, tenant_id, user_id, conversation_id, message_id, decision, agent_id, mode, confidence, margin,
       reason, router_kind, candidates_json, latency_ms, prompt_tokens, completion_tokens, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    // 强制带租户隔离
    scope.tenantId,
    // 强制带用户隔离
    scope.userId,
    input.conversationId,
    input.messageId ?? '',
    input.decision,
    input.agentId ?? '',
    input.mode,
    Number.isFinite(Number(input.confidence)) ? Number(input.confidence) : 0,
    Number.isFinite(Number(input.margin)) ? Number(input.margin) : 0,
    (input.reason ?? '').slice(0, 500),
    input.routerKind,
    JSON.stringify((input.candidates ?? []).slice(0, 20)),
    Math.max(0, Math.round(input.latencyMs ?? 0)),
    Math.max(0, Math.round(input.promptTokens ?? 0)),
    Math.max(0, Math.round(input.completionTokens ?? 0)),
    now
  )
  // 返回新记录 ID
  return id
}

/** 列出当前账号最近的路由决策（可按会话过滤），按时间倒序。 */
export function listRouteDecisions(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  options: { conversationId?: string; limit?: number } = {}
): AgentRouteDecisionView[] {
  // 限制单次返回条数，避免设置页拉取过多
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 200)
  // 条件：租户 + 用户；会话过滤可选
  const conversationId = (options.conversationId ?? '').trim()
  // 按条件选择查询语句
  const sql = conversationId
    ? `SELECT id, conversation_id, message_id, decision, agent_id, mode, confidence, margin, reason, router_kind,
              candidates_json, latency_ms, prompt_tokens, completion_tokens, created_at
       FROM agent_route_decisions
       WHERE tenant_id = ? AND user_id = ? AND conversation_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT ?`
    : `SELECT id, conversation_id, message_id, decision, agent_id, mode, confidence, margin, reason, router_kind,
              candidates_json, latency_ms, prompt_tokens, completion_tokens, created_at
       FROM agent_route_decisions
       WHERE tenant_id = ? AND user_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT ?`
  // 执行查询并绑定对应参数
  const rows = (conversationId
    ? db.prepare(sql).all(scope.tenantId, scope.userId, conversationId, limit)
    : db.prepare(sql).all(scope.tenantId, scope.userId, limit)) as unknown as RouteDecisionRow[]
  // 转共享视图
  return rows.map(toRouteDecisionView)
}