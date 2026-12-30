/**
 * 阶段 63：通用智能体配置仓储。
 * 每个账号一行 JSON，主进程注册表装配、提示词构建与设置页读写同一份数据（单一事实来源）。
 */
import type { DatabaseSync } from 'node:sqlite'
import {
  GENERAL_AGENT_DEFAULTS,
  normalizeGeneralAgentConfig,
  type GeneralAgentConfig
} from '../../../shared/general-agent-config'

/** 账号作用域：租户 + 用户。 */
interface AccountScope {
  // 租户 ID
  tenantId: string
  // 用户 ID
  userId: string
}

/** 读取当前账号的通用智能体配置；没有保存过时返回默认值。 */
export function getGeneralAgentConfig(db: DatabaseSync, scope: AccountScope): GeneralAgentConfig {
  try {
    // 查询当前账号唯一配置行
    const row = db
      .prepare('SELECT config_json FROM general_agent_settings WHERE tenant_id = ? AND user_id = ?')
      .get(scope.tenantId, scope.userId) as { config_json?: string } | undefined
    // 没有记录返回默认值副本
    if (!row?.config_json) return { ...GENERAL_AGENT_DEFAULTS }
    // 解析并归一化
    return normalizeGeneralAgentConfig(JSON.parse(row.config_json))
  } catch {
    // 表不存在或 JSON 损坏时回退默认值，不影响对话
    return { ...GENERAL_AGENT_DEFAULTS }
  }
}

/** 局部更新当前账号的通用智能体配置并返回归一化后的完整配置。 */
export function updateGeneralAgentConfig(
  db: DatabaseSync,
  scope: AccountScope,
  patch: Partial<GeneralAgentConfig>
): GeneralAgentConfig {
  // 先读取现有配置（已归一化）
  const current = getGeneralAgentConfig(db, scope)
  // 合并补丁（只覆盖调用方实际传入的字段）
  const merged: Record<string, unknown> = { ...current }
  // 逐字段写入
  for (const key of Object.keys(patch) as Array<keyof GeneralAgentConfig>) {
    // undefined 跳过，避免误重置
    if (patch[key] !== undefined) merged[key] = patch[key]
  }
  // 归一化确保全部字段合法
  const next = normalizeGeneralAgentConfig(merged)
  // 当前时间
  const now = new Date().toISOString()
  // UPSERT 当前账号唯一配置行
  db.prepare(
    `INSERT INTO general_agent_settings (tenant_id, user_id, config_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(tenant_id, user_id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`
  ).run(scope.tenantId, scope.userId, JSON.stringify(next), now)
  // 返回更新后的完整配置
  return next
}