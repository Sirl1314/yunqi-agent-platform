/**
 * 自定义智能体配置仓储（阶段 13）：
 * - 全部读写强制带 tenant_id + user_id，租户内不同账号互相不可见；
 * - tools 存 MCP 工具白名单（serverId:originalName），空数组表示允许全部；
 * - skills 存 Skill 名称白名单，空数组表示允许全部。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AgentConfigInput, AgentConfigView } from '@shared/models'
// 阶段 37：读取搜索预算的全局安全上限，入库时做范围约束
import { AGENT_RUNTIME_LIMITS } from '@shared/agent-runtime-limits'

/** 数据库里的智能体配置行（snake_case）。 */
interface AgentConfigRow {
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
  // 系统提示词
  system_prompt: string
  // 兼容旧列的模型快照
  model: string
  // 绑定的模型配置 ID
  profile_id: string
  // 采样温度
  temperature: number
  // MCP 工具白名单 JSON
  tools_json: string
  // Skill 名称白名单 JSON
  skills_json: string
  // 阶段 27：来源 local / official
  source?: string
  // 阶段 27：来源官方智能体云端 ID
  cloud_agent_id?: string
  // 阶段 33：路由与专长卡片字段（老库默认值兜底）
  domain?: string
  // 阶段 33：是否允许自动路由召回（1/0）
  routing_enabled?: number
  // 阶段 33：接管策略
  routing_handoff_policy?: string
  // 阶段 33：同分优先级
  routing_priority?: number
  // 阶段 33：别名 JSON
  routing_aliases_json?: string
  // 阶段 33：典型说法 JSON
  routing_examples_json?: string
  // 阶段 33：反例 JSON
  routing_negative_examples_json?: string
  // 阶段 33：适用场景
  routing_when_to_use?: string
  // 阶段 33：不适用场景
  routing_when_not_to_use?: string
  // 阶段 37：智能体声明的单轮联网搜索次数上限（NULL 表示跟随模式默认）
  search_max_calls?: number | null
  // 创建时间
  created_at: string
  // 更新时间
  updated_at: string
}

/** 阶段 33：统一的查询列清单，保证所有读取路径字段一致。 */
const AGENT_CONFIG_COLUMNS = `id, tenant_id, user_id, name, description, system_prompt, model, profile_id, temperature,
  tools_json, skills_json, source, cloud_agent_id, domain, routing_enabled, routing_handoff_policy, routing_priority,
  routing_aliases_json, routing_examples_json, routing_negative_examples_json, routing_when_to_use, routing_when_not_to_use,
  search_max_calls, created_at, updated_at`

/** 解析 JSON 字符串数组，非法内容回退为空数组。 */
function parseStringArray(raw: string | undefined): string[] {
  // 空值按空数组处理
  if (!raw) return []
  try {
    // 解析并只保留字符串项
    const parsed = JSON.parse(raw)
    // 非数组忽略
    if (!Array.isArray(parsed)) return []
    // 去重并去掉空串
    return [...new Set(parsed.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim()))]
  } catch {
    // 损坏数据回退为空数组
    return []
  }
}

/** 把数据库行转成共享视图。 */
function toAgentConfigView(row: AgentConfigRow): AgentConfigView {
  // 字段逐一映射，避免泄漏内部列名
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? '',
    systemPrompt: row.system_prompt ?? '',
    profileId: row.profile_id ?? '',
    temperature: Number.isFinite(Number(row.temperature)) ? Number(row.temperature) : 0.7,
    tools: parseStringArray(row.tools_json),
    skills: parseStringArray(row.skills_json),
    source: row.source === 'official' ? 'official' : 'local',
    cloudAgentId: row.cloud_agent_id || '',
    // 阶段 33：路由与专长字段（老库缺列时给出安全默认值）
    domain: cleanText(row.domain, 40),
    // 默认允许参与路由召回
    routingEnabled: row.routing_enabled === undefined ? true : Number(row.routing_enabled) !== 0,
    // 接管策略只接受三种合法枚举，其余回退 auto
    routingHandoffPolicy:
      row.routing_handoff_policy === 'delegate_only' || row.routing_handoff_policy === 'manual'
        ? row.routing_handoff_policy
        : 'auto',
    // 优先级转整数，非法回退 0
    routingPriority: Number.isFinite(Number(row.routing_priority)) ? Math.round(Number(row.routing_priority)) : 0,
    // 别名、示例与反例逐项解析为字符串数组
    routingAliases: parseStringArray(row.routing_aliases_json),
    // 典型说法列表
    routingExamples: parseStringArray(row.routing_examples_json),
    // 反例边界列表
    routingNegativeExamples: parseStringArray(row.routing_negative_examples_json),
    // 适用场景说明
    routingWhenToUse: cleanText(row.routing_when_to_use, 400),
    // 不适用场景说明
    routingWhenNotToUse: cleanText(row.routing_when_not_to_use, 400),
    // 阶段 37：智能体声明的联网搜索次数上限（NULL/非法值转 null 表示跟随模式默认）
    searchMaxCalls: normalizeSearchMaxCalls(row.search_max_calls),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

/** 阶段 37：归一化智能体声明的搜索预算：留空/非法值返回 null（跟随模式默认），否则取整并限制在 0 ~ 安全上限。 */
function normalizeSearchMaxCalls(value: unknown): number | null {
  // 未配置或空串视为跟随模式默认
  if (value === null || value === undefined || value === '') return null
  // 转数字
  const num = Number(value)
  // 非有限数字同样视为未声明
  if (!Number.isFinite(num)) return null
  // 取整并限制在 0 ~ 全局安全上限之间
  return Math.max(0, Math.min(AGENT_RUNTIME_LIMITS.searchSafetyCeiling, Math.round(num)))
}

/** 清洗名称与描述等输入文本，限制长度防止异常超长内容。 */
function cleanText(value: unknown, maxLength: number): string {
  // 非字符串按空串处理
  if (typeof value !== 'string') return ''
  // 去首尾空白并截断
  return value.trim().slice(0, maxLength)
}

/** 清洗字符串数组（去空、去重）。 */
function cleanStringList(value: unknown): string[] {
  // 非数组按空数组处理
  if (!Array.isArray(value)) return []
  // 逐项转字符串并过滤空值
  const cleaned = value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item !== '')
  // 去重后返回
  return [...new Set(cleaned)]
}

/** 阶段 33：归一化接管策略枚举，非法值回退 fallback。 */
function cleanHandoffPolicy(value: unknown, fallback: 'auto' | 'delegate_only' | 'manual'): 'auto' | 'delegate_only' | 'manual' {
  // 只接受三种合法策略
  if (value === 'auto' || value === 'delegate_only' || value === 'manual') return value
  // 其他情况回退
  return fallback
}

/** 阶段 33：把智能体入参里可选的字符串字段转成清洗后的值，未传时沿用旧值。 */
function cleanOptionalText(value: unknown, fallback: string, maxLength: number): string {
  // 未传（undefined）表示不修改
  if (value === undefined) return fallback
  // 传入则按文本清洗
  return cleanText(value, maxLength)
}

/** 阶段 33：把智能体入参里的数组字段转成清洗后的列表，未传时沿用旧列表。 */
function cleanOptionalList(value: unknown, fallback: string[]): string[] {
  // 未传表示不修改既有配置
  if (value === undefined) return fallback
  // 传入则去空去重
  return cleanStringList(value)
}

/** 阶段 33：把路由与专长字段归一成可直接写库的列值。 */
function normalizeRoutingColumns(
  input: AgentConfigInput,
  existing?: {
    domain: string
    routingEnabled: boolean
    routingHandoffPolicy: string
    routingPriority: number
    routingAliases: string[]
    routingExamples: string[]
    routingNegativeExamples: string[]
    routingWhenToUse: string
    routingWhenNotToUse: string
  }
): {
  domain: string
  routingEnabled: number
  routingHandoffPolicy: 'auto' | 'delegate_only' | 'manual'
  routingPriority: number
  routingAliases: string[]
  routingExamples: string[]
  routingNegativeExamples: string[]
  routingWhenToUse: string
  routingWhenNotToUse: string
} {
  // 业务域：未传沿用旧值，默认空串
  const domain = cleanOptionalText(input.domain, existing?.domain ?? '', 40)
  // 自动路由开关：未传沿用旧值，默认开启
  const routingEnabled = input.routingEnabled === undefined ? (existing?.routingEnabled ?? true) : input.routingEnabled !== false
  // 接管策略：未传沿用旧值，默认 auto
  const routingHandoffPolicy = cleanHandoffPolicy(
    input.routingHandoffPolicy,
    // 旧值不是合法枚举时也回退 auto
    existing && (existing.routingHandoffPolicy === 'delegate_only' || existing.routingHandoffPolicy === 'manual' || existing.routingHandoffPolicy === 'auto')
      ? (existing.routingHandoffPolicy as 'auto' | 'delegate_only' | 'manual')
      : 'auto'
  )
  // 优先级：未传沿用旧值；限制在 -100 ~ 100 防止极端排序
  const rawPriority = input.routingPriority === undefined ? (existing?.routingPriority ?? 0) : Number(input.routingPriority)
  // 非有限数字回退 0
  const routingPriority = Number.isFinite(rawPriority) ? Math.max(-100, Math.min(100, Math.round(rawPriority))) : 0
  // 别名列表：最多 30 条，过长截断防止提示词膨胀
  const routingAliases = cleanOptionalList(input.routingAliases, existing?.routingAliases ?? []).slice(0, 30)
  // 典型说法：最多 30 条
  const routingExamples = cleanOptionalList(input.routingExamples, existing?.routingExamples ?? []).slice(0, 30)
  // 反例边界：最多 30 条
  const routingNegativeExamples = cleanOptionalList(input.routingNegativeExamples, existing?.routingNegativeExamples ?? []).slice(0, 30)
  // 适用场景说明
  const routingWhenToUse = cleanOptionalText(input.routingWhenToUse, existing?.routingWhenToUse ?? '', 400)
  // 不适用场景说明
  const routingWhenNotToUse = cleanOptionalText(input.routingWhenNotToUse, existing?.routingWhenNotToUse ?? '', 400)
  // 返回完整列值
  return {
    domain,
    routingEnabled: routingEnabled ? 1 : 0,
    routingHandoffPolicy,
    routingPriority,
    routingAliases,
    routingExamples,
    routingNegativeExamples,
    routingWhenToUse,
    routingWhenNotToUse
  }
}

/** 列出当前账号的全部自定义智能体，按最近更新倒序。 */
export function listAgentConfigs(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string }
): AgentConfigView[] {
  // 按租户 + 用户过滤，最近更新的排前面
  const rows = db
    .prepare(
      `SELECT ${AGENT_CONFIG_COLUMNS}
       FROM agent_configs
       WHERE tenant_id = ? AND user_id = ? AND source = 'local'
       ORDER BY updated_at DESC, rowid DESC`
    )
    .all(scope.tenantId, scope.userId) as unknown as AgentConfigRow[]
  // 转共享视图
  return rows.map(toAgentConfigView)
}

/**
 * 阶段 27 修复：列出当前账号的官方智能体只读运行副本（source = 'official'）。
 * 官方智能体通过「开始对话」材质化到本机，会话与草稿会绑定其固定主键；
 * 渲染层必须拿到这些只读配置才能解析当前智能体条带与绑定模型，因此单独暴露只读列表，
 * 不混入自定义智能体管理列表，避免管理页把它们当成可编辑卡片。
 */
export function listOfficialAgentConfigs(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string }
): AgentConfigView[] {
  // 按租户 + 用户过滤，仅取官方只读副本，最近更新的排前面
  const rows = db
    .prepare(
      `SELECT ${AGENT_CONFIG_COLUMNS}
       FROM agent_configs
       WHERE tenant_id = ? AND user_id = ? AND source = 'official'
       ORDER BY updated_at DESC, rowid DESC`
    )
    .all(scope.tenantId, scope.userId) as unknown as AgentConfigRow[]
  // 转共享视图
  return rows.map(toAgentConfigView)
}

/** 按 ID 取当前账号的智能体配置，不存在或不属于当前账号返回 null。 */
export function getAgentConfig(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  id: string
): AgentConfigView | null {
  // 空 ID 直接返回
  if (!id) return null
  // 带租户 + 用户条件查询
  const row = db
    .prepare(
      `SELECT ${AGENT_CONFIG_COLUMNS}
       FROM agent_configs
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    )
    .get(id, scope.tenantId, scope.userId) as unknown as AgentConfigRow | undefined
  // 查不到返回 null
  return row ? toAgentConfigView(row) : null
}

/** 新建自定义智能体。 */
export function createAgentConfig(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  input: AgentConfigInput
): AgentConfigView {
  // 名称必填
  const name = cleanText(input.name, 40)
  // 名称为空直接报错
  if (!name) throw new Error('请填写智能体名称')
  // 生成主键
  const id = randomUUID()
  // 当前时间
  const now = new Date().toISOString()
  // 温度限制在 0~1 之间
  const temperature = clampTemperature(input.temperature)
  // 工具白名单
  const tools = cleanStringList(input.tools)
  // 技能白名单
  const skills = cleanStringList(input.skills)
  // 阶段 33：路由与专长字段归一化
  const routing = normalizeRoutingColumns(input)
  // 阶段 37：新建时归一化声明的联网搜索预算（留空跟随模式默认）
  const searchMaxCalls = normalizeSearchMaxCalls(input.searchMaxCalls)
  // 插入记录（含路由与专长卡片字段与搜索预算声明）
  db.prepare(
    `INSERT INTO agent_configs (id, tenant_id, user_id, name, description, system_prompt, model, profile_id, temperature,
                                tools_json, skills_json, domain, routing_enabled, routing_handoff_policy, routing_priority,
                                routing_aliases_json, routing_examples_json, routing_negative_examples_json,
                                routing_when_to_use, routing_when_not_to_use, search_max_calls, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    scope.tenantId,
    scope.userId,
    name,
    cleanText(input.description, 200),
    cleanText(input.systemPrompt, 8000),
    cleanText(input.profileId, 80),
    temperature,
    JSON.stringify(tools),
    JSON.stringify(skills),
    routing.domain,
    routing.routingEnabled,
    routing.routingHandoffPolicy,
    routing.routingPriority,
    JSON.stringify(routing.routingAliases),
    JSON.stringify(routing.routingExamples),
    JSON.stringify(routing.routingNegativeExamples),
    routing.routingWhenToUse,
    routing.routingWhenNotToUse,
    searchMaxCalls,
    now,
    now
  )
  // 返回刚创建的视图
  const created = getAgentConfig(db, scope, id)
  // 理论上一定存在，不存在抛错
  if (!created) throw new Error('创建智能体失败')
  return created
}

/** 更新当前账号的自定义智能体；不存在或不属于当前账号返回 null。 */
export function updateAgentConfig(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  id: string,
  input: AgentConfigInput
): AgentConfigView | null {
  // 先确认归属
  const existing = getAgentConfig(db, scope, id)
  // 不存在直接返回
  if (!existing) return null
  // 阶段 27：官方智能体只读，禁止通过本地 IPC 修改
  if (existing.source === 'official') throw new Error('官方智能体为只读，不能编辑')
  // 名称必填
  const name = cleanText(input.name, 40)
  // 名称为空直接报错
  if (!name) throw new Error('请填写智能体名称')
  // 当前时间
  const now = new Date().toISOString()
  // 温度限制在 0~1 之间
  const temperature = clampTemperature(input.temperature)
  // 工具白名单
  const tools = cleanStringList(input.tools)
  // 技能白名单
  const skills = cleanStringList(input.skills)
  // 阶段 33：未传的路由字段沿用现有配置，避免旧编辑表单保存时清空路由卡片
  const routing = normalizeRoutingColumns(input, {
    domain: existing.domain ?? '',
    routingEnabled: existing.routingEnabled !== false,
    routingHandoffPolicy: existing.routingHandoffPolicy ?? 'auto',
    routingPriority: existing.routingPriority ?? 0,
    routingAliases: existing.routingAliases ?? [],
    routingExamples: existing.routingExamples ?? [],
    routingNegativeExamples: existing.routingNegativeExamples ?? [],
    routingWhenToUse: existing.routingWhenToUse ?? '',
    routingWhenNotToUse: existing.routingWhenNotToUse ?? ''
  })
  // 阶段 37：未传搜索预算沿用旧值；传 null 清除为跟随模式默认；传数字则归一化后写入
  const searchMaxCalls =
    input.searchMaxCalls === undefined ? (existing.searchMaxCalls ?? null) : normalizeSearchMaxCalls(input.searchMaxCalls)
  // 带归属条件更新（含路由与专长字段与搜索预算声明）
  const result = db
    .prepare(
      `UPDATE agent_configs
       SET name = ?, description = ?, system_prompt = ?, profile_id = ?, temperature = ?, tools_json = ?, skills_json = ?,
           domain = ?, routing_enabled = ?, routing_handoff_policy = ?, routing_priority = ?,
           routing_aliases_json = ?, routing_examples_json = ?, routing_negative_examples_json = ?,
           routing_when_to_use = ?, routing_when_not_to_use = ?, search_max_calls = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    )
    .run(
      name,
      cleanText(input.description, 200),
      cleanText(input.systemPrompt, 8000),
      cleanText(input.profileId, 80),
      temperature,
      JSON.stringify(tools),
      JSON.stringify(skills),
      routing.domain,
      routing.routingEnabled,
      routing.routingHandoffPolicy,
      routing.routingPriority,
      JSON.stringify(routing.routingAliases),
      JSON.stringify(routing.routingExamples),
      JSON.stringify(routing.routingNegativeExamples),
      routing.routingWhenToUse,
      routing.routingWhenNotToUse,
      searchMaxCalls,
      now,
      id,
      scope.tenantId,
      scope.userId
    )
  // 没改到行说明不存在或越权
  if (Number(result.changes) === 0) return null
  // 返回更新后的视图
  return getAgentConfig(db, scope, id)
}

/**
 * 删除当前账号的自定义智能体；删除时把绑定该智能体的会话 agent_id 清空，
 * 会话聊天记录保留并回到默认通用智能体。
 */
export function deleteAgentConfig(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  id: string
): boolean {
  // 先确认归属
  const existing = getAgentConfig(db, scope, id)
  // 不存在直接返回 false
  if (!existing) return false
  // 阶段 27：官方智能体只读，禁止通过本地 IPC 删除
  if (existing.source === 'official') throw new Error('官方智能体为只读，不能删除')
  // 事务内删除配置并解绑会话
  db.exec('BEGIN')
  try {
    // 解绑该账号下绑定此智能体的会话
    db.prepare(
      `UPDATE conversations
       SET agent_id = NULL, agent_binding_source = '', agent_binding_reason = '', agent_bound_at = NULL
       WHERE agent_id = ? AND tenant_id = ? AND user_id = ?`
    ).run(id, scope.tenantId, scope.userId)
    // 删除智能体配置
    db.prepare('DELETE FROM agent_configs WHERE id = ? AND tenant_id = ? AND user_id = ?').run(
      id,
      scope.tenantId,
      scope.userId
    )
    // 提交事务
    db.exec('COMMIT')
  } catch (err) {
    // 出错回滚
    db.exec('ROLLBACK')
    // 继续抛出由上层处理
    throw err
  }
  // 删除成功
  return true
}

/**
 * 云端官方智能体已删除或已下架时，清理当前账号本机对应的只读副本并解绑会话（系统自动清理专用）。
 * 与 deleteAgentConfig 不同，此函数允许删除 source='official' 的只读副本。
 */
export function deleteOfficialAgentCopy(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  cloudAgentId: string
): boolean {
  // 官方副本固定主键规则：official:<cloudAgentId>:<userId>
  const localId = `official:${cloudAgentId}:${scope.userId}`
  // 先查本机副本，确认确实存在且属于官方来源
  const existing = getAgentConfig(db, scope, localId)
  // 不存在或不是官方副本时不做任何修改
  if (!existing || existing.source !== 'official') return false
  // 事务内解绑会话并删除副本
  db.exec('BEGIN')
  try {
    // 绑定该官方副本的会话回到默认智能体，聊天记录保留
    db.prepare(
      `UPDATE conversations
       SET agent_id = NULL, agent_binding_source = '', agent_binding_reason = '', agent_bound_at = NULL
       WHERE agent_id = ? AND tenant_id = ? AND user_id = ?`
    ).run(localId, scope.tenantId, scope.userId)
    // 删除本机只读副本本身
    db.prepare('DELETE FROM agent_configs WHERE id = ? AND tenant_id = ? AND user_id = ?').run(
      localId,
      scope.tenantId,
      scope.userId
    )
    // 提交事务
    db.exec('COMMIT')
  } catch (err) {
    // 出错回滚，避免会话解绑了副本还在
    db.exec('ROLLBACK')
    // 继续抛出交给上层
    throw err
  }
  // 清理成功
  return true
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

/** 阶段 27：官方智能体只读材质化参数。 */
export interface OfficialAgentMaterializeInput {
  /** 云端官方智能体 ID */
  cloudAgentId: string
  /** 名称 */
  name: string
  /** 简介 */
  description: string
  /** 系统提示词 */
  systemPrompt: string
  /** 解析后的本地模型配置 ID，空串跟随当前模型 */
  profileId: string
  /** 采样温度 */
  temperature: number
  /** MCP 工具白名单（serverId:toolName） */
  tools: string[]
  /** Skill 名称白名单 */
  skills: string[]
  /** 阶段 33：业务域（可选） */
  domain?: string
  /** 阶段 33：接管策略（官方默认 delegate_only，避免未验证就自动接管） */
  routingHandoffPolicy?: 'auto' | 'delegate_only' | 'manual'
  /** 阶段 33：别名 */
  routingAliases?: string[]
  /** 阶段 33：典型说法 */
  routingExamples?: string[]
  /** 阶段 33：反例 */
  routingNegativeExamples?: string[]
  /** 阶段 33：适用场景 */
  routingWhenToUse?: string
  /** 阶段 33：不适用场景 */
  routingWhenNotToUse?: string
}

/**
 * 阶段 27：把官方智能体材质化为当前账号的只读本机运行配置。
 * 固定主键 official:<cloudId>:<userId>，重复开始对话时覆盖同步最新配置；
 * source 固定为 official，本地 IPC 更新/删除都会被仓储拒绝。
 */
export function upsertOfficialAgentConfig(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  input: OfficialAgentMaterializeInput
): AgentConfigView {
  // 固定主键：同一账号同一官方智能体始终复用一条只读缓存
  const id = `official:${input.cloudAgentId}:${scope.userId}`
  // 当前时间
  const now = new Date().toISOString()
  // 检查是否已存在（读完整视图以便保留未传的路由字段）
  const existing = getAgentConfig(db, scope, id)
  // 阶段 33：官方老响应缺路由字段时默认 delegate_only
  // 阶段 36 修复：官方智能体云端未提供接管策略字段，官方智能体默认按 auto 材质化，由注册表按名称/简介存在性及策略守卫决定是否允许接管
  const routing = normalizeRoutingColumns(
    {
      // 占位必填字段，normalizeRoutingColumns 只读取路由相关字段
      name: input.name,
      // 业务域
      domain: input.domain,
      // 官方默认开启召回
      routingEnabled: existing ? existing.routingEnabled !== false : true,
      // 接管策略：云端显式传入优先，其次沿用旧值，最后默认 auto
      routingHandoffPolicy: input.routingHandoffPolicy ?? existing?.routingHandoffPolicy ?? 'auto',
      // 别名
      routingAliases: input.routingAliases,
      // 典型说法
      routingExamples: input.routingExamples,
      // 反例
      routingNegativeExamples: input.routingNegativeExamples,
      // 适用场景
      routingWhenToUse: input.routingWhenToUse,
      // 不适用场景
      routingWhenNotToUse: input.routingWhenNotToUse
    },
    existing
      ? {
          domain: existing.domain ?? '',
          routingEnabled: existing.routingEnabled !== false,
          routingHandoffPolicy: existing.routingHandoffPolicy ?? 'auto',
          routingPriority: existing.routingPriority ?? 0,
          routingAliases: existing.routingAliases ?? [],
          routingExamples: existing.routingExamples ?? [],
          routingNegativeExamples: existing.routingNegativeExamples ?? [],
          routingWhenToUse: existing.routingWhenToUse ?? '',
          routingWhenNotToUse: existing.routingWhenNotToUse ?? ''
        }
      : undefined
  )
  // 已存在则覆盖同步最新内容
  if (existing) {
    // 覆盖只读配置，保留 id/created_at 与同分优先级（官方路由优先级不在云端响应时沿用旧值）
    db.prepare(
      `UPDATE agent_configs
       SET name = ?, description = ?, system_prompt = ?, profile_id = ?, temperature = ?, tools_json = ?, skills_json = ?,
           source = 'official', cloud_agent_id = ?, domain = ?, routing_handoff_policy = ?,
           routing_aliases_json = ?, routing_examples_json = ?, routing_negative_examples_json = ?,
           routing_when_to_use = ?, routing_when_not_to_use = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    ).run(
      cleanText(input.name, 80),
      cleanText(input.description, 200),
      cleanText(input.systemPrompt, 12000),
      cleanText(input.profileId, 120),
      clampTemperature(input.temperature),
      JSON.stringify(cleanStringList(input.tools)),
      JSON.stringify(cleanStringList(input.skills)),
      cleanText(input.cloudAgentId, 64),
      routing.domain,
      routing.routingHandoffPolicy,
      JSON.stringify(routing.routingAliases),
      JSON.stringify(routing.routingExamples),
      JSON.stringify(routing.routingNegativeExamples),
      routing.routingWhenToUse,
      routing.routingWhenNotToUse,
      now,
      id,
      scope.tenantId,
      scope.userId
    )
  } else {
    // 首次使用时插入只读配置（含路由字段，默认 delegate_only）
    db.prepare(
      `INSERT INTO agent_configs (id, tenant_id, user_id, name, description, system_prompt, model, profile_id, temperature,
                                  tools_json, skills_json, source, cloud_agent_id, domain, routing_enabled, routing_handoff_policy,
                                  routing_priority, routing_aliases_json, routing_examples_json, routing_negative_examples_json,
                                  routing_when_to_use, routing_when_not_to_use, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, 'official', ?, ?, 1, ?, 0, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      scope.tenantId,
      scope.userId,
      cleanText(input.name, 80),
      cleanText(input.description, 200),
      cleanText(input.systemPrompt, 12000),
      cleanText(input.profileId, 120),
      clampTemperature(input.temperature),
      JSON.stringify(cleanStringList(input.tools)),
      JSON.stringify(cleanStringList(input.skills)),
      cleanText(input.cloudAgentId, 64),
      routing.domain,
      routing.routingHandoffPolicy,
      JSON.stringify(routing.routingAliases),
      JSON.stringify(routing.routingExamples),
      JSON.stringify(routing.routingNegativeExamples),
      routing.routingWhenToUse,
      routing.routingWhenNotToUse,
      now,
      now
    )
  }
  // 回读完整视图
  const saved = getAgentConfig(db, scope, id)
  // 理论上一定存在
  if (!saved) throw new Error('同步官方智能体失败')
  // 返回只读配置
  return saved
}