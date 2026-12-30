/**
 * Skill 包仓储：按 tenant_id + user_id 隔离读写本地 SQLite 的 skill_packages 表。
 * 管理的 Skill 目录统一放在 userData/tenants/<tenant_id>/users/<user_id>/skills/<name>/。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { McpTrustLevel } from '@shared/models'
import type { SkillManifest } from '../../agent/skills/loader'

/** 数据库行结构（snake_case）。 */
interface SkillPackageRow {
  // 主键
  id: string
  // 租户 ID
  tenant_id: string
  // 用户 ID
  user_id: string
  // Skill 名称
  name: string
  // 版本号
  version: string
  // 描述
  description: string
  // manifest 对象 JSON
  manifest_json: string
  // 本机安装目录
  dir_path: string
  // 是否启用
  enabled: number
  // 信任等级
  trust_level: string
  // 来源标识
  source: string
  // 阶段 25：官方市场条目 ID
  market_item_id: string
  // 创建时间
  created_at: string
  // 更新时间
  updated_at: string
}

/** 主进程内部使用的完整 Skill 记录（含本机目录与解析后的 manifest）。 */
export interface SkillPackageRecord {
  // 主键
  id: string
  // 租户 ID
  tenantId: string
  // 用户 ID
  userId: string
  // 名称
  name: string
  // 版本
  version: string
  // 描述
  description: string
  // manifest 内容
  manifest: Record<string, unknown>
  // 本机目录
  dirPath: string
  // 是否启用
  enabled: boolean
  // 信任等级
  trustLevel: McpTrustLevel
  // 来源
  source: string
  // 阶段 25：官方市场条目 ID（用于订阅校验与计次）
  marketItemId: string
  // 创建时间
  createdAt: string
  // 更新时间
  updatedAt: string
}

/** 新增或替换 Skill 包的入参。 */
export interface SkillPackageInput {
  // 名称
  name: string
  // 版本
  version: string
  // 描述
  description: string
  // manifest 内容
  manifest: Record<string, unknown>
  // 安装目录
  dirPath: string
  // 是否启用
  enabled: boolean
  // 信任等级
  trustLevel: McpTrustLevel
  // 来源
  source: string
  // 阶段 25：官方市场条目 ID（可选，安装后回写）
  marketItemId?: string
}

/** 解析 manifest JSON，失败回退空对象。 */
function parseManifest(raw: string): Record<string, unknown> {
  // 空串回退空对象
  if (!raw) return {}
  // 尝试解析
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // 坏数据回退空对象
  }
  return {}
}

/** 校验并收敛信任等级。 */
function normalizeTrust(value: string): McpTrustLevel {
  // 官方
  if (value === 'official') return 'official'
  // 审核第三方
  if (value === 'verified') return 'verified'
  // 其余按社区
  return 'community'
}

/** 数据库行转内部记录。 */
function toRecord(row: SkillPackageRow): SkillPackageRecord {
  // 逐字段映射
  return {
    id: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    name: row.name,
    version: row.version,
    description: row.description,
    manifest: parseManifest(row.manifest_json),
    dirPath: row.dir_path,
    enabled: Number(row.enabled) === 1,
    trustLevel: normalizeTrust(row.trust_level),
    source: row.source || 'manual',
    // 阶段 25：官方市场条目 ID
    marketItemId: row.market_item_id || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

/** 列出当前账号下全部 Skill 包，按创建时间倒序。 */
export function listSkillPackages(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string }
): SkillPackageRecord[] {
  // 只查当前租户 + 当前用户
  const rows = db
    .prepare(
      `SELECT id, tenant_id, user_id, name, version, description, manifest_json, dir_path,
              enabled, trust_level, source, market_item_id, created_at, updated_at
       FROM skill_packages
       WHERE tenant_id = ? AND user_id = ?
       ORDER BY created_at DESC, rowid DESC`
    )
    .all(scope.tenantId, scope.userId) as unknown as SkillPackageRow[]
  // 逐行转换
  return rows.map(toRecord)
}

/** 按 ID 或名称读取当前账号的一条 Skill 包。 */
export function getSkillPackage(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string; id?: string; name?: string }
): SkillPackageRecord | null {
  // 优先按 ID 查询
  let row: SkillPackageRow | undefined
  // 有 ID 用 ID
  if (scope.id) {
    row = db
      .prepare(
        `SELECT id, tenant_id, user_id, name, version, description, manifest_json, dir_path,
                enabled, trust_level, source, market_item_id, created_at, updated_at
         FROM skill_packages
         WHERE id = ? AND tenant_id = ? AND user_id = ?`
      )
      .get(scope.id, scope.tenantId, scope.userId) as unknown as SkillPackageRow | undefined
  } else if (scope.name) {
    // 否则按名称查
    row = db
      .prepare(
        `SELECT id, tenant_id, user_id, name, version, description, manifest_json, dir_path,
                enabled, trust_level, source, market_item_id, created_at, updated_at
         FROM skill_packages
         WHERE name = ? AND tenant_id = ? AND user_id = ?`
      )
      .get(scope.name, scope.tenantId, scope.userId) as unknown as SkillPackageRow | undefined
  }
  // 不存在返回 null
  if (!row) return null
  // 转内部记录
  return toRecord(row)
}

/** 保存 Skill 包：同账号同名则更新并返回原记录与原目录，供替换安装使用。 */
export function saveSkillPackage(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  input: SkillPackageInput
): { record: SkillPackageRecord; previousDir: string | null; isUpdate: boolean } {
  // 名称不能为空
  const name = input.name.trim()
  // 必填校验
  if (!name) throw new Error('Skill 名称不能为空')
  // 查同名旧记录
  const existing = getSkillPackage(db, { ...scope, name })
  // 当前时间
  const now = new Date().toISOString()
  // manifest 序列化
  const manifestJson = JSON.stringify(input.manifest ?? {})
  // 阶段 25：安装时记录官方市场条目 ID，未传则保留旧值
  const marketItemId = (input.marketItemId ?? '').trim()
  // 社区来源默认不启用
  const enabled = input.trustLevel === 'community' ? false : input.enabled
  // 已有记录走 UPDATE
  if (existing) {
    db.prepare(
      `UPDATE skill_packages
       SET version = ?, description = ?, manifest_json = ?, dir_path = ?, enabled = ?,
           trust_level = ?, source = ?, market_item_id = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    ).run(
      input.version,
      input.description,
      manifestJson,
      input.dirPath,
      enabled ? 1 : 0,
      normalizeTrust(input.trustLevel),
      input.source || 'manual',
      // 未显式传入时沿用旧值，避免普通重新导入清掉官方绑定
      marketItemId || existing.marketItemId || '',
      now,
      existing.id,
      scope.tenantId,
      scope.userId
    )
    // 读回更新后的记录
    const updated = getSkillPackage(db, { ...scope, id: existing.id })
    if (!updated) throw new Error('Skill 保存失败')
    // 返回记录与旧目录
    return { record: updated, previousDir: existing.dirPath || null, isUpdate: true }
  }
  // 新增生成主键
  const id = randomUUID()
  // 插入记录
  db.prepare(
    `INSERT INTO skill_packages
     (id, tenant_id, user_id, name, version, description, manifest_json, dir_path,
      enabled, trust_level, source, market_item_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    scope.tenantId,
    scope.userId,
    name,
    input.version,
    input.description,
    manifestJson,
    input.dirPath,
    enabled ? 1 : 0,
    normalizeTrust(input.trustLevel),
    input.source || 'manual',
    marketItemId,
    now,
    now
  )
  // 读回新记录
  const created = getSkillPackage(db, { ...scope, id })
  if (!created) throw new Error('Skill 保存失败')
  // 返回新记录
  return { record: created, previousDir: null, isUpdate: false }
}

/** 启停当前账号的 Skill 包，返回受影响记录。 */
export function toggleSkillPackage(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string; id: string },
  enabled: boolean
): boolean {
  // 更新时强制带租户和用户条件
  const result = db
    .prepare(
      `UPDATE skill_packages SET enabled = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    )
    .run(enabled ? 1 : 0, new Date().toISOString(), scope.id, scope.tenantId, scope.userId)
  // 影响行数大于 0 表示成功
  return Number(result.changes) > 0
}

/** 删除当前账号的 Skill 包记录，返回被删记录供清理目录。 */
export function deleteSkillPackage(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string; id: string }
): SkillPackageRecord | null {
  // 先查归属记录
  const existing = getSkillPackage(db, { ...scope, id: scope.id })
  // 不存在或越权返回 null
  if (!existing) return null
  // 事务内删除 Skill 记录并清理智能体技能白名单中的同名悬浮项
  db.exec('BEGIN')
  try {
    // 删除记录（按租户 + 用户隔离）
    db.prepare('DELETE FROM skill_packages WHERE id = ? AND tenant_id = ? AND user_id = ?').run(
      scope.id,
      scope.tenantId,
      scope.userId
    )
    // 该账号下的智能体配置
    const rows = db
      .prepare('SELECT id, skills_json FROM agent_configs WHERE tenant_id = ? AND user_id = ?')
      .all(scope.tenantId, scope.userId) as Array<{ id: string; skills_json: string }>
    // 逐个检查技能白名单
    for (const row of rows) {
      // 解析失败或结构异常直接跳过
      let list: unknown
      try {
        list = JSON.parse(row.skills_json || '[]')
      } catch {
        continue
      }
      // 只处理数组
      if (!Array.isArray(list)) continue
      // 移除已删除 Skill 的名称，避免白名单非空但匹配不到任何技能导致技能被静默清空
      const next = list.filter((entry) => entry !== existing.name)
      // 没有变化就不写库
      if (next.length === list.length) continue
      // 写回清理后的技能白名单
      db.prepare(
        'UPDATE agent_configs SET skills_json = ? WHERE id = ? AND tenant_id = ? AND user_id = ?'
      ).run(JSON.stringify(next), row.id, scope.tenantId, scope.userId)
    }
    // 提交事务
    db.exec('COMMIT')
  } catch (err) {
    // 出错回滚，避免只删了记录没清引用
    db.exec('ROLLBACK')
    // 继续抛出交给上层
    throw err
  }
  // 返回被删记录
  return existing
}

/** 把内部记录转成渲染层视图。 */
export function toSkillPackageView(record: SkillPackageRecord) {
  // 不返回本机绝对目录
  return {
    id: record.id,
    name: record.name,
    version: record.version,
    description: record.description,
    enabled: record.enabled,
    trustLevel: record.trustLevel,
    source: record.source,
    createdAt: record.createdAt
  }
}

/** Skill 包的默认目录：userData/tenants/<tenant>/users/<user>/skills/<name>。 */
export function resolveSkillDir(
  userDataDir: string,
  scope: { tenantId: string; userId: string },
  skillName: string
): string {
  // 名称只允许小写字母/数字/连字符，天然防止路径穿越
  return `${userDataDir}/tenants/${scope.tenantId}/users/${scope.userId}/skills/${skillName}`
}