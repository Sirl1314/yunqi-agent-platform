/**
 * 路由与纠错审计封装（阶段 33）：
 * 把路由决策、用户手动纠错（“不是这个”/退出自动匹配）统一写入 agent_route_decisions，
 * 供设置页最近路由记录、纠错复盘与后续离线评测使用；全部强制租户 + 用户隔离。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { AgentRouteDecisionView, RouteAuditListResult } from '@shared/models'
import {
  insertRouteDecision,
  listDelegations,
  listRouteDecisions
} from '../../local-db/repositories'
import type { RouteDecision } from './types'

/** 账号作用域。 */
interface AccountScope {
  // 租户 ID
  tenantId: string
  // 用户 ID
  userId: string
}

/** 写入一次路由决策审计，返回记录 ID。 */
export function recordRouteAudit(
  db: DatabaseSync,
  scope: AccountScope,
  params: {
    // 会话 ID
    conversationId: string
    // 触发消息 ID（可空）
    messageId?: string
    // 路由模式
    mode: string
    // 路由决策
    decision: RouteDecision
  }
): string {
  // 调用仓储写入，字段与决策一一对应
  return insertRouteDecision(db, scope, {
    conversationId: params.conversationId,
    messageId: params.messageId,
    decision: params.decision.decision,
    agentId: params.decision.agentId,
    mode: params.mode,
    confidence: params.decision.confidence,
    margin: params.decision.margin,
    reason: params.decision.reason,
    routerKind: params.decision.routerKind,
    candidates: params.decision.candidates,
    latencyMs: params.decision.latencyMs,
    promptTokens: params.decision.promptTokens,
    completionTokens: params.decision.completionTokens
  })
}

/** 写入用户手动纠错审计（退出自动匹配 / 点击“不是这个”），供后续评测调优。 */
export function recordCorrectionAudit(
  db: DatabaseSync,
  scope: AccountScope,
  params: {
    // 会话 ID
    conversationId: string
    // 被纠正的专家 ID
    agentId: string
    // 用户纠错原因（固定可读文案）
    reason: string
  }
): string {
  // 写入 correction 决策，routerKind 标记 user_correction
  return insertRouteDecision(db, scope, {
    conversationId: params.conversationId,
    decision: 'correction',
    agentId: params.agentId,
    mode: 'manual',
    confidence: 0,
    margin: 0,
    reason: params.reason,
    routerKind: 'user_correction',
    candidates: []
  })
}

/** 读取最近路由决策与委派记录（设置页审计列表使用）。 */
export function listRouteAudit(
  db: DatabaseSync,
  scope: AccountScope,
  options: { conversationId?: string; limit?: number } = {}
): RouteAuditListResult {
  try {
    // 读取最近决策
    const decisions: AgentRouteDecisionView[] = listRouteDecisions(db, scope, options)
    // 读取最近委派
    const delegations = listDelegations(db, scope, options)
    // 返回合并结果
    return { ok: true, decisions, delegations }
  } catch (error) {
    // 查询异常转可读错误
    return {
      ok: false,
      message: error instanceof Error ? error.message : '读取路由记录失败',
      decisions: [],
      delegations: []
    }
  }
}