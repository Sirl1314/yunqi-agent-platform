/**
 * 自定义子 Agent 定义仓储（阶段 16D）：
 * - 全部读写强制带 tenant_id + user_id，租户内不同账号互相不可见；
 * - 名称在同一账号下唯一，便于主 Agent 通过名称引用；
 * - 工具白名单按模式归一化：只读模式拒绝写类内置工具，写模式允许全部内置工具与只读 MCP。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SubagentConfigInput, SubagentConfigView } from '@shared/models'
import {
  normalizeSubagentMode,
  normalizeSubagentPermissionMode,
  resolveSubagentToolWhitelist
} from '../../../shared/subagent-config'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'

/** 数据库中的子 Agent 定义行（snake_case）。 */
interface SubagentConfigRow {
  // 主键
  id: string
  // 所属租户
  tenant_id: string
  // 所属用户
  user_id: string
  // 名称
  name: string
  // 描述
  description: string
  // 专用系统提示词
  system_prompt: string
  // 绑定的模型配置 ID
  profile_id: string
  // 运行模式
  mode: string
  // 权限模式
  permission_mode: string
  // 采样温度
  temperature: number
  // 工具白名单 JSON
  tools_json: string
  // 创建时间
  created_at: string
  // 更新时间
  updated_at: string
}

/** 解析工具白名单 JSON，损坏数据回退空数组。 */
function parseToolList(raw: string | undefined): string[] {
  // 空值直接按空数组
  if (!raw) return []
  try {
    // 解析 JSON
    const parsed = JSON.parse(raw)
    // 非数组视为损坏
    if (!Array.isArray(parsed)) return []
    // 只保留非空字符串并去重
    return [...new Set(parsed.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim()))]
  } catch {
    // 解析失败回退空数组
    return []
  }
}

/** 把数据库行转成共享视图，并对旧数据/损坏数据做模式与白名单归一化。 */
function toSubagentConfigView(row: SubagentConfigRow): SubagentConfigView {
  // 归一化模式，非法值回退只读
  const mode = normalizeSubagentMode(row.mode)
  // 返回共享视图
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? '',
    systemPrompt: row.system_prompt ?? '',
    profileId: row.profile_id ?? '',
    mode,
    permissionMode: normalizeSubagentPermissionMode(row.permission_mode),
    temperature: Number.isFinite(Number(row.temperature)) ? Number(row.temperature) : 0.7,
    tools: resolveSubagentToolWhitelist(mode, parseToolList(row.tools_json)),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

/** 清洗文本输入并截断到最大长度。 */
function cleanText(value: unknown, maxLength: number): string {
  // 非字符串按空串处理
  if (typeof value !== 'string') return ''
  // 去首尾空白后截断
  return value.trim().slice(0, maxLength)
}

/** 把温度限制在 0~1，非法值回退 0.7。 */
function clampTemperature(value: unknown): number {
  // 转数字
  const num = Number(value)
  // 非有限数字回退默认值
  if (!Number.isFinite(num)) return 0.7
  // 限制区间并保留两位小数
  return Math.round(Math.min(1, Math.max(0, num)) * 100) / 100
}

/** 列出当前账号的全部子 Agent 定义，最近更新在前。 */
export function listSubagentConfigs(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string }
): SubagentConfigView[] {
  // 强制按租户 + 用户过滤
  const rows = db
    .prepare(
      `SELECT id, tenant_id, user_id, name, description, system_prompt, profile_id, mode, permission_mode,
              temperature, tools_json, created_at, updated_at
       FROM subagent_configs
       WHERE tenant_id = ? AND user_id = ?
       ORDER BY updated_at DESC, rowid DESC`
    )
    .all(scope.tenantId, scope.userId) as unknown as SubagentConfigRow[]
  // 转共享视图
  return rows.map(toSubagentConfigView)
}

/** 按 ID 取当前账号的子 Agent 定义，不存在或越权返回 null。 */
export function getSubagentConfig(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  id: string
): SubagentConfigView | null {
  // 空 ID 直接返回 null
  if (!id) return null
  // 带租户 + 用户条件查询
  const row = db
    .prepare(
      `SELECT id, tenant_id, user_id, name, description, system_prompt, profile_id, mode, permission_mode,
              temperature, tools_json, created_at, updated_at
       FROM subagent_configs
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    )
    .get(id, scope.tenantId, scope.userId) as unknown as SubagentConfigRow | undefined
  // 查不到返回 null
  return row ? toSubagentConfigView(row) : null
}

/** 按名称或 ID 查找当前账号的子 Agent 定义（名称匹配不区分大小写）。 */
export function findSubagentConfig(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  nameOrId: string
): SubagentConfigView | null {
  // 去掉首尾空白
  const query = typeof nameOrId === 'string' ? nameOrId.trim() : ''
  // 空查询返回 null
  if (!query) return null
  // 先按 ID 精确匹配
  const byId = getSubagentConfig(db, scope, query)
  // 命中直接返回
  if (byId) return byId
  // 再按名称不区分大小写匹配
  const row = db
    .prepare(
      `SELECT id, tenant_id, user_id, name, description, system_prompt, profile_id, mode, permission_mode,
              temperature, tools_json, created_at, updated_at
       FROM subagent_configs
       WHERE tenant_id = ? AND user_id = ? AND lower(name) = lower(?)
       LIMIT 1`
    )
    .get(scope.tenantId, scope.userId, query) as unknown as SubagentConfigRow | undefined
  // 返回匹配结果
  return row ? toSubagentConfigView(row) : null
}

/** 检查同账号下是否存在同名定义（排除指定 ID，编辑自身时用）。 */
function hasDuplicateName(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  name: string,
  excludeId = ''
): boolean {
  // 按小写名称查询同账号记录
  const row = db
    .prepare(
      `SELECT id FROM subagent_configs
       WHERE tenant_id = ? AND user_id = ? AND lower(name) = lower(?) AND id <> ?
       LIMIT 1`
    )
    .get(scope.tenantId, scope.userId, name, excludeId) as { id?: string } | undefined
  // 命中即重复
  return Boolean(row?.id)
}

/** 校验并归一化保存入参，返回可直接写库的字段。 */
function normalizeInput(input: SubagentConfigInput): {
  name: string
  description: string
  systemPrompt: string
  profileId: string
  mode: 'readonly' | 'write'
  permissionMode: 'inherit' | 'on_demand' | 'always_ask'
  temperature: number
  tools: string[]
} {
  // 名称必填并截断
  const name = cleanText(input.name, 40)
  // 名称为空直接报错
  if (!name) throw new Error('请填写子 Agent 名称')
  // 归一化运行模式
  const mode = normalizeSubagentMode(input.mode)
  // 归一化权限模式
  const permissionMode = normalizeSubagentPermissionMode(input.permissionMode)
  // 返回规范化结果
  return {
    name,
    description: cleanText(input.description, 200),
    systemPrompt: cleanText(input.systemPrompt, 8000),
    profileId: cleanText(input.profileId, 80),
    mode,
    permissionMode,
    temperature: clampTemperature(input.temperature),
    tools: resolveSubagentToolWhitelist(mode, input.tools)
  }
}

/** 新建子 Agent 定义。 */
export function createSubagentConfig(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  input: SubagentConfigInput
): SubagentConfigView {
  // 校验并归一化入参
  const data = normalizeInput(input)
  // 同账号重名拒绝，保证主 Agent 可按名称唯一引用
  if (hasDuplicateName(db, scope, data.name)) throw new Error(`已存在同名子 Agent「${data.name}」`)
  // 检查数量上限，防止无限创建拖慢每次子 Agent 列表与提示词注入
  const countRow = db
    .prepare('SELECT COUNT(*) AS total FROM subagent_configs WHERE tenant_id = ? AND user_id = ?')
    .get(scope.tenantId, scope.userId) as { total?: number } | undefined
  // 超出上限拒绝
  if (Number(countRow?.total ?? 0) >= AGENT_RUNTIME_LIMITS.subagentMaxDefinitions) {
    throw new Error(`子 Agent 定义数量已达上限（${AGENT_RUNTIME_LIMITS.subagentMaxDefinitions} 个）`)
  }
  // 生成主键
  const id = randomUUID()
  // 当前时间
  const now = new Date().toISOString()
  // 插入记录
  db.prepare(
    `INSERT INTO subagent_configs (id, tenant_id, user_id, name, description, system_prompt, profile_id, mode, permission_mode, temperature, tools_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    scope.tenantId,
    scope.userId,
    data.name,
    data.description,
    data.systemPrompt,
    data.profileId,
    data.mode,
    data.permissionMode,
    data.temperature,
    JSON.stringify(data.tools),
    now,
    now
  )
  // 回读新建记录
  const created = getSubagentConfig(db, scope, id)
  // 理论上一定存在
  if (!created) throw new Error('创建子 Agent 定义失败')
  // 返回结果
  return created
}

/** 更新当前账号的子 Agent 定义；不存在或越权返回 null。 */
export function updateSubagentConfig(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  id: string,
  input: SubagentConfigInput
): SubagentConfigView | null {
  // 先确认归属
  const existing = getSubagentConfig(db, scope, id)
  // 不存在直接返回 null
  if (!existing) return null
  // 校验并归一化入参
  const data = normalizeInput(input)
  // 排除自身后检查重名
  if (hasDuplicateName(db, scope, data.name, id)) throw new Error(`已存在同名子 Agent「${data.name}」`)
  // 当前时间
  const now = new Date().toISOString()
  // 带租户 + 用户条件更新
  const result = db
    .prepare(
      `UPDATE subagent_configs
       SET name = ?, description = ?, system_prompt = ?, profile_id = ?, mode = ?, permission_mode = ?, temperature = ?, tools_json = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    )
    .run(
      data.name,
      data.description,
      data.systemPrompt,
      data.profileId,
      data.mode,
      data.permissionMode,
      data.temperature,
      JSON.stringify(data.tools),
      now,
      id,
      scope.tenantId,
      scope.userId
    )
  // 没改到行说明并发删除或越权
  if (Number(result.changes) === 0) return null
  // 回读更新后的定义
  return getSubagentConfig(db, scope, id)
}

/** 删除当前账号的子 Agent 定义，不存在或越权返回 false。 */
export function deleteSubagentConfig(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  id: string
): boolean {
  // 带租户 + 用户条件删除
  const result = db
    .prepare('DELETE FROM subagent_configs WHERE id = ? AND tenant_id = ? AND user_id = ?')
    .run(id, scope.tenantId, scope.userId)
  // 有删除行即成功
  return Number(result.changes) > 0
}