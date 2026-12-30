/**
 * 生命周期 Hooks 仓储（阶段 16C）：
 * - 用户配置的 Hook 按 tenant_id + user_id 隔离存储在本地 SQLite 的 agent_hooks 表；
 * - 命令与参数分列保存，执行时直接 spawn 不经过 shell 拼接，降低命令注入面；
 * - 所有读写强制带租户与用户条件，越权访问返回空或失败。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { HookConfigInput, HookConfigView, LifecycleHookEvent } from '@shared/models'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'

/** Hook 作用域：租户 + 用户。 */
export interface AgentHookScope {
  // 所属租户
  tenantId: string
  // 所属用户
  userId: string
}

/** 数据库里的用户 Hook 行。 */
interface AgentHookRow {
  // 主键
  id: string
  // 名称
  name: string
  // 触发事件
  event: string
  // 匹配规则
  matcher: string
  // 可执行命令
  command: string
  // 参数 JSON 数组
  args_json: string
  // 超时毫秒
  timeout_ms: number
  // 是否启用
  enabled: number
  // 补充说明
  description: string
  // 创建时间
  created_at: string
  // 更新时间
  updated_at: string
}

/** 支持的生命周期事件集合，用于运行时校验。 */
const LIFECYCLE_EVENTS = new Set<LifecycleHookEvent>([
  // 工具调用前
  'PreToolUse',
  // 工具调用后
  'PostToolUse',
  // 主 Agent 准备收尾
  'Stop',
  // 上下文压缩前
  'PreCompact',
  // 子 Agent 启动前
  'SubagentStart',
  // 子 Agent 结束后
  'SubagentStop'
])

/** 判断字符串是否为合法生命周期事件。 */
export function isLifecycleHookEvent(value: unknown): value is LifecycleHookEvent {
  // 必须是集合内的事件名
  return typeof value === 'string' && LIFECYCLE_EVENTS.has(value as LifecycleHookEvent)
}

/** 解析参数 JSON，失败回退空数组。 */
function parseArgs(raw: string): string[] {
  // 空串直接返回空数组
  if (!raw) return []
  // 尝试解析
  try {
    // 解析 JSON 值
    const parsed = JSON.parse(raw) as unknown
    // 只接受字符串数组，逐项转字符串并过滤空参数
    if (Array.isArray(parsed)) return parsed.map((item) => String(item)).filter((item) => item.length > 0)
  } catch {
    // 坏数据回退空数组
  }
  // 非法结构回退空数组
  return []
}

/** 把数据库行映射成共享视图。 */
function toHookConfigView(row: AgentHookRow): HookConfigView {
  // 逐字段映射，来源固定为用户配置
  return {
    id: row.id,
    name: row.name,
    event: isLifecycleHookEvent(row.event) ? row.event : 'PreToolUse',
    matcher: row.matcher,
    command: row.command,
    args: parseArgs(row.args_json),
    timeoutMs: Number(row.timeout_ms) || AGENT_RUNTIME_LIMITS.hookDefaultTimeoutMs,
    enabled: Number(row.enabled) === 1,
    source: 'user',
    description: row.description,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

/** 规范化标题：去空白、限长，空值使用事件名兜底。 */
function normalizeHookName(name: string | undefined, event: LifecycleHookEvent): string {
  // 去空白并截断
  const trimmed = (name ?? '').trim().slice(0, 80)
  // 空值使用事件名兜底
  return trimmed || event
}

/** 规范化命令：去空白、最多 500 字符，空值抛错。 */
function normalizeHookCommand(command: string | undefined): string {
  // 去空白并截断
  const trimmed = (command ?? '').trim().slice(0, 500)
  // 空命令直接拒绝
  if (!trimmed) throw new Error('Hook 命令不能为空')
  // 返回规范命令
  return trimmed
}

/** 规范化参数数组：最多 32 个，每项最多 1000 字符。 */
function normalizeHookArgs(args: unknown): string[] {
  // 非数组回退空数组
  if (!Array.isArray(args)) return []
  // 逐项转字符串、截断并过滤空项
  return args
    .map((item) => String(item ?? '').slice(0, 1000))
    .filter((item) => item.length > 0)
    .slice(0, 32)
}

/** 规范化超时毫秒：限制在合理区间，非法值回退默认值。 */
function normalizeHookTimeout(timeoutMs: unknown): number {
  // 非数字回退默认值
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) return AGENT_RUNTIME_LIMITS.hookDefaultTimeoutMs
  // 夹在最小值与最大允许值之间
  return Math.min(
    AGENT_RUNTIME_LIMITS.hookMaxTimeoutMs,
    Math.max(500, Math.round(timeoutMs))
  )
}

/** 列出当前账号的全部用户 Hook。 */
export function listUserHooks(db: DatabaseSync, scope: AgentHookScope): HookConfigView[] {
  // 强制按租户 + 用户过滤，按事件和创建顺序稳定返回
  const rows = db
    .prepare(
      `SELECT id, name, event, matcher, command, args_json, timeout_ms, enabled, description, created_at, updated_at
       FROM agent_hooks
       WHERE tenant_id = ? AND user_id = ?
       ORDER BY event ASC, created_at ASC, rowid ASC`
    )
    .all(scope.tenantId, scope.userId) as unknown as AgentHookRow[]
  // 映射为共享视图
  return rows.map(toHookConfigView)
}

/** 新增或更新一个用户 Hook。 */
export function saveUserHook(
  db: DatabaseSync,
  scope: AgentHookScope,
  input: HookConfigInput
): HookConfigView {
  // 校验事件合法
  if (!isLifecycleHookEvent(input?.event)) throw new Error('不支持的 Hook 事件')
  // 规范事件名
  const event = input.event
  // 规范名称
  const name = normalizeHookName(input.name, event)
  // 规范命令
  const command = normalizeHookCommand(input.command)
  // 规范匹配规则
  const matcher = (input.matcher ?? '').trim().slice(0, 200)
  // 规范参数
  const args = normalizeHookArgs(input.args)
  // 规范超时
  const timeoutMs = normalizeHookTimeout(input.timeoutMs)
  // 是否启用，默认启用
  const enabled = input.enabled !== false
  // 规范说明
  const description = (input.description ?? '').trim().slice(0, 500)
  // 当前时间
  const now = new Date().toISOString()
  // 编辑已有 Hook 时传了 ID
  const editingId = (input.id ?? '').trim()
  // 如果传了 ID 则查当前账号下是否存在
  if (editingId) {
    // 只查当前租户 + 当前用户，同时带出创建时间供回显
    const existing = db
      .prepare('SELECT id, created_at FROM agent_hooks WHERE id = ? AND tenant_id = ? AND user_id = ?')
      .get(editingId, scope.tenantId, scope.userId) as unknown as { id?: string; created_at?: string } | undefined
    // 不存在或不属于当前账号直接报错，防止越权改别人配置
    if (!existing) throw new Error('Hook 不存在或无权修改')
    // 更新已有记录
    db.prepare(
      `UPDATE agent_hooks
       SET name = ?, event = ?, matcher = ?, command = ?, args_json = ?, timeout_ms = ?, enabled = ?, description = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    ).run(
      name,
      event,
      matcher,
      command,
      JSON.stringify(args),
      timeoutMs,
      enabled ? 1 : 0,
      description,
      now,
      editingId,
      scope.tenantId,
      scope.userId
    )
    // 读回更新后的记录返回
    return {
      id: editingId,
      name,
      event,
      matcher,
      command,
      args,
      timeoutMs,
      enabled,
      source: 'user',
      description,
      createdAt: existing.created_at || now,
      updatedAt: now
    }
  }
  // 新建前检查当前账号 Hook 总数上限
  const countRow = db
    .prepare('SELECT COUNT(*) AS count FROM agent_hooks WHERE tenant_id = ? AND user_id = ?')
    .get(scope.tenantId, scope.userId) as unknown as { count?: number } | undefined
  // 超过上限拒绝继续新增，避免一次工具调用启动过多进程
  if (Number(countRow?.count ?? 0) >= AGENT_RUNTIME_LIMITS.hookMaxUserDefinitions) {
    throw new Error(`生命周期 Hook 数量已达上限（${AGENT_RUNTIME_LIMITS.hookMaxUserDefinitions}）`)
  }
  // 生成新 ID
  const id = randomUUID()
  // 插入新记录
  db.prepare(
    `INSERT INTO agent_hooks
     (id, tenant_id, user_id, name, event, matcher, command, args_json, timeout_ms, enabled, description, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    scope.tenantId,
    scope.userId,
    name,
    event,
    matcher,
    command,
    JSON.stringify(args),
    timeoutMs,
    enabled ? 1 : 0,
    description,
    now,
    now
  )
  // 返回新记录视图
  return {
    id,
    name,
    event,
    matcher,
    command,
    args,
    timeoutMs,
    enabled,
    source: 'user',
    description,
    createdAt: now,
    updatedAt: now
  }
}

/** 删除当前账号的一个用户 Hook；不存在或不属于当前账号返回 false。 */
export function deleteUserHook(db: DatabaseSync, scope: AgentHookScope, id: string): boolean {
  // 去掉 ID 空白
  const hookId = (id ?? '').trim()
  // 空 ID 直接失败
  if (!hookId) return false
  // 强制同租户同用户删除
  const result = db
    .prepare('DELETE FROM agent_hooks WHERE id = ? AND tenant_id = ? AND user_id = ?')
    .run(hookId, scope.tenantId, scope.userId)
  // 有影响行表示删除成功
  return Number(result.changes ?? 0) > 0
}