/**
 * 工具级细粒度权限规则仓储（阶段 7 通用 Agent 增强）：
 * - 用户在普通工具确认里点「始终允许」时写入一条规则；
 * - 规则按租户 + 用户 + 工具名 + 参数前缀唯一；
 * - 所有读写强制带 tenant_id + user_id。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { PermissionRuleView } from '@shared/models'

/** 权限规则作用域。 */
export interface PermissionRuleScope {
  // 租户 ID
  tenantId: string
  // 用户 ID
  userId: string
}

/** 数据库里的权限规则行。 */
interface PermissionRuleRow {
  // 规则主键
  id: string
  // 工具名
  tool_name: string
  // 参数前缀
  pattern: string
  // 规则结论
  decision: string
  // 创建时间
  created_at: string
}

/** 把数据库行转成共享视图。 */
function toPermissionRuleView(row: PermissionRuleRow): PermissionRuleView {
  // 返回统一结构
  return {
    id: row.id,
    toolName: row.tool_name,
    pattern: row.pattern,
    decision: row.decision === 'deny' ? 'deny' : 'allow',
    createdAt: row.created_at
  }
}

/** 规范化工具名：去空白、最多 120 字，空串抛错。 */
function normalizeToolName(toolName: string | undefined): string {
  // 去空白并截断
  const next = (toolName ?? '').trim().slice(0, 120)
  // 空工具名不允许
  if (!next) throw new Error('工具名不能为空')
  // 返回规范工具名
  return next
}

/** 规范化参数前缀：去空白、最多 200 字，空串表示匹配工具全部调用。 */
function normalizePattern(pattern: string | undefined): string {
  // 去空白并截断
  return (pattern ?? '').trim().slice(0, 200)
}

/** 列出当前账号的全部工具权限规则。 */
export function listPermissionRules(
  db: DatabaseSync,
  scope: PermissionRuleScope
): PermissionRuleView[] {
  // 强制同租户同用户过滤
  const rows = db
    .prepare(
      `SELECT id, tool_name, pattern, decision, created_at
       FROM tool_permission_rules
       WHERE tenant_id = ? AND user_id = ?
       ORDER BY updated_at DESC, rowid DESC`
    )
    .all(scope.tenantId, scope.userId) as unknown as PermissionRuleRow[]
  // 映射成视图
  return rows.map(toPermissionRuleView)
}

/** 新增或更新一条规则：同工具同前缀已存在时更新结论与时间并返回已有记录。 */
export function addPermissionRule(
  db: DatabaseSync,
  scope: PermissionRuleScope,
  input: { toolName: string; pattern?: string; decision?: 'allow' | 'deny' }
): PermissionRuleView {
  // 规范工具名
  const toolName = normalizeToolName(input.toolName)
  // 规范参数前缀
  const pattern = normalizePattern(input.pattern)
  // 规范结论，默认允许
  const decision: 'allow' | 'deny' = input.decision === 'deny' ? 'deny' : 'allow'
  // 当前时间
  const now = new Date().toISOString()
  // 查询是否已有同工具同前缀规则
  const existing = db
    .prepare(
      `SELECT id, tool_name, pattern, decision, created_at
       FROM tool_permission_rules
       WHERE tenant_id = ? AND user_id = ? AND tool_name = ? AND pattern = ?`
    )
    .get(scope.tenantId, scope.userId, toolName, pattern) as unknown as PermissionRuleRow | undefined
  // 已存在则更新结论与时间
  if (existing) {
    // 更新规则结论
    db.prepare(
      `UPDATE tool_permission_rules
       SET decision = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    ).run(decision, now, existing.id, scope.tenantId, scope.userId)
    // 返回更新后的视图
    return { ...toPermissionRuleView(existing), decision }
  }
  // 生成规则 ID
  const id = randomUUID()
  // 插入新规则
  db.prepare(
    `INSERT INTO tool_permission_rules (id, tenant_id, user_id, tool_name, pattern, decision, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, scope.tenantId, scope.userId, toolName, pattern, decision, now, now)
  // 返回新规则视图
  return { id, toolName, pattern, decision, createdAt: now }
}

/** 删除一条规则；不存在或不属于当前账号返回 false。 */
export function deletePermissionRule(db: DatabaseSync, scope: PermissionRuleScope, id: string): boolean {
  // 规则 ID 去空白
  const ruleId = (id ?? '').trim()
  // 空 ID 直接失败
  if (!ruleId) return false
  // 强制同租户同用户删除
  const result = db
    .prepare('DELETE FROM tool_permission_rules WHERE id = ? AND tenant_id = ? AND user_id = ?')
    .run(ruleId, scope.tenantId, scope.userId)
  // 影响行数大于 0 表示删除成功
  return Number(result.changes ?? 0) > 0
}