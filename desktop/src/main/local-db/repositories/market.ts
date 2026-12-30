/**
 * 市场安装审计仓储（阶段 5G）：
 * 记录市场条目安装、在线导入、社区来源启停确认等动作，按 tenant_id + user_id 隔离。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { MarketAuditRecord, McpTrustLevel } from '@shared/models'

/** 数据库行结构（snake_case）。 */
interface MarketAuditRow {
  // 主键
  id: string
  // 条目类型
  item_type: string
  // 条目 ID
  item_id: string
  // 条目名称
  name: string
  // 版本号
  version: string
  // 来源
  source: string
  // 信任等级
  trust_level: string
  // 动作
  action: string
  // 决策
  decision: string
  // 详情
  detail: string
  // 创建时间
  created_at: string
}

/** 写入市场审计的入参。 */
export interface MarketAuditInput {
  // 条目类型：mcp / skill
  itemType: string
  // 条目 ID
  itemId: string
  // 条目名称
  name: string
  // 版本号
  version: string
  // 来源标识
  source: string
  // 信任等级
  trustLevel: McpTrustLevel
  // 动作
  action: string
  // 决策
  decision: string
  // 详情
  detail?: string
}

/** 把数据库信任等级收敛成枚举。 */
function normalizeTrust(value: string): McpTrustLevel {
  // 官方
  if (value === 'official') return 'official'
  // 审核第三方
  if (value === 'verified') return 'verified'
  // 其余按社区
  return 'community'
}

/** 追加一条市场审计记录。 */
export function addMarketAudit(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  input: MarketAuditInput
): void {
  // 插入新记录，时间统一用 ISO 字符串
  db.prepare(
    `INSERT INTO market_install_history
     (id, tenant_id, user_id, item_type, item_id, name, version, source, trust_level, action, decision, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    // 记录主键
    randomUUID(),
    // 租户隔离字段
    scope.tenantId,
    // 用户隔离字段
    scope.userId,
    // 条目类型
    input.itemType,
    // 条目 ID
    input.itemId,
    // 条目名称
    input.name,
    // 版本号
    input.version,
    // 来源
    input.source,
    // 信任等级
    normalizeTrust(input.trustLevel),
    // 动作
    input.action,
    // 决策
    input.decision,
    // 详情
    input.detail ?? '',
    // 创建时间
    new Date().toISOString()
  )
}

/** 列出当前账号最近的市场审计记录，按时间倒序。 */
export function listMarketAudits(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  limit = 50
): MarketAuditRecord[] {
  // 限制条数范围，防止一次读取过多
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)))
  // 只查当前租户与用户
  const rows = db
    .prepare(
      `SELECT id, item_type, item_id, name, version, source, trust_level, action, decision, detail, created_at
       FROM market_install_history
       WHERE tenant_id = ? AND user_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`
    )
    .all(scope.tenantId, scope.userId, safeLimit) as unknown as MarketAuditRow[]
  // 逐行映射成共享视图
  return rows.map((row) => ({
    // 记录 ID
    id: row.id,
    // 条目类型
    itemType: row.item_type,
    // 条目 ID
    itemId: row.item_id,
    // 条目名称
    name: row.name,
    // 版本号
    version: row.version,
    // 来源
    source: row.source,
    // 信任等级
    trustLevel: normalizeTrust(row.trust_level),
    // 动作
    action: row.action,
    // 决策
    decision: row.decision,
    // 详情
    detail: row.detail,
    // 创建时间
    createdAt: row.created_at
  }))
}