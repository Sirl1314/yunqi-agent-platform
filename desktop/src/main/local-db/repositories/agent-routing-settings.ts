/**
 * 智能体路由设置仓储（阶段 33）：
 * 每个账号一行 JSON，读取时与共享默认值归一化合并，写入时只覆盖传入字段；
 * 主进程路由与设置页读写同一份数据，保证单一事实来源。
 */
import type { DatabaseSync } from 'node:sqlite'
import { MULTI_AGENT_DEFAULTS, normalizeMultiAgentSettings, type MultiAgentSettings } from '../../../shared/multi-agent-config'

/** 账号作用域：租户 + 用户。 */
interface AccountScope {
  // 租户 ID
  tenantId: string
  // 用户 ID
  userId: string
}

/** 读取当前账号的路由设置；没有保存过时返回默认值。 */
export function getMultiAgentSettings(db: DatabaseSync, scope: AccountScope): MultiAgentSettings {
  // 查询当前账号唯一设置行
  const row = db
    .prepare('SELECT settings_json FROM agent_routing_settings WHERE tenant_id = ? AND user_id = ?')
    .get(scope.tenantId, scope.userId) as { settings_json?: string } | undefined
  // 没有记录直接使用共享默认值
  if (!row?.settings_json) return { ...MULTI_AGENT_DEFAULTS }
  try {
    // 解析 JSON 并与默认值归一合并
    return normalizeMultiAgentSettings(JSON.parse(row.settings_json))
  } catch {
    // 损坏 JSON 回退默认值，不影响对话
    return { ...MULTI_AGENT_DEFAULTS }
  }
}

/** 局部更新当前账号的路由设置并返回归一化后的完整设置。 */
export function updateMultiAgentSettings(
  db: DatabaseSync,
  scope: AccountScope,
  patch: Partial<MultiAgentSettings>
): MultiAgentSettings {
  // 先读取现有设置（已归一化）
  const current = getMultiAgentSettings(db, scope)
  // 只覆盖调用方实际传入的字段，未传字段保持原值
  const merged: Record<string, unknown> = { ...current }
  // 遍历补丁字段逐项写入
  for (const key of Object.keys(patch) as Array<keyof MultiAgentSettings>) {
    // 未传（undefined）的字段跳过，避免误重置
    if (patch[key] !== undefined) merged[key] = patch[key]
  }
  // 归一化确保阈值/枚举/范围全部合法
  const next = normalizeMultiAgentSettings(merged)
  // 当前时间
  const now = new Date().toISOString()
  // UPSERT 当前账号唯一设置行
  db.prepare(
    `INSERT INTO agent_routing_settings (tenant_id, user_id, settings_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(tenant_id, user_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`
  ).run(scope.tenantId, scope.userId, JSON.stringify(next), now)
  // 返回更新后的完整设置
  return next
}