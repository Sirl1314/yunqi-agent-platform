/**
 * 阶段 25：官方市场订阅的「按任务完成」计次运行时。
 *
 * 规则：
 * - 每个 Agent 任务创建独立 taskId，并通过 AsyncLocalStorage 透传到 MCP / Skill 工具；
 * - 任务内首次使用某官方条目先向云端预占一次；同一任务重复使用同一条目不重复预占；
 * - 单次工具调用失败且该条目在本任务尚未成功使用过时释放预占；
 * - 任务正常完成统一提交扣 1 次 / 条目；失败、取消释放；所以同一任务内 MCP 调 10 次也只扣 1 次。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { CloudClient } from '../cloud-client/http'
// 阶段 32 修复：统一用会话型客户端（动态令牌 + 401 自动续期重试一次）
import { createSessionCloudClient } from '../cloud-client/session-client'
import { ensureValidSession } from '../ipc/auth'

/** 单次 Agent 任务的订阅计次会话。 */
export interface TaskUsageSession {
  /** 任务唯一 ID，透传云端作为计次幂等键。 */
  taskId: string
  /** 发起用户所属租户 ID。 */
  tenantId: string
  /** 发起用户 ID。 */
  userId: string
  /** 本任务是否向云端发起过预占（避免没有用任何官方条目也请求结算）。 */
  hasReservations: boolean
  /** 本任务内已成功使用过的条目键集合（itemType:itemId），用于避免失败调用误释放。 */
  succeededItems: Set<string>
}

/** 当前异步调用链绑定的任务计次会话。 */
const taskUsageStorage = new AsyncLocalStorage<TaskUsageSession>()

/** 生成条目计次键。 */
function itemKey(itemType: 'mcp' | 'skill', itemId: string): string {
  // 类型 + 原始云端条目 ID 唯一
  return `${itemType}:${itemId}`
}

/** 创建一个新的任务计次会话（每个用户请求一次 Agent 运行创建一个）。 */
export function createTaskUsageSession(tenantId: string, userId: string): TaskUsageSession {
  // 随机任务 ID，保证跨设备/重启不冲突
  return {
    taskId: randomUUID(),
    tenantId,
    userId,
    hasReservations: false,
    succeededItems: new Set<string>()
  }
}

/** 在任务计次会话上下文中执行异步函数，让内部工具调用能通过 ALS 拿到当前任务。 */
export function runWithTaskUsageSession<T>(session: TaskUsageSession, fn: () => Promise<T>): Promise<T> {
  // 绑定异步上下文
  return taskUsageStorage.run(session, fn)
}

/** 取当前异步调用链的任务会话；非 Agent 任务上下文返回 undefined。 */
export function currentTaskUsageSession(): TaskUsageSession | undefined {
  // 读取 ALS 存储
  return taskUsageStorage.getStore()
}

/** 取当前登录账号的云端客户端；未登录返回 null。 */
async function createCloudClient(): Promise<CloudClient | null> {
  // 确保会话有效
  const session = await ensureValidSession()
  // 未登录或令牌失效
  if (!session) return null
  // 返回会话型云端客户端
  return createSessionCloudClient()
}

/** 标记本任务已成功使用某官方条目（后续失败调用不会释放这条预占）。 */
export function markTaskItemSucceeded(itemType: 'mcp' | 'skill', itemId: string): void {
  // 取当前任务会话
  const session = currentTaskUsageSession()
  // 非 Agent 任务上下文直接忽略
  if (!session) return
  // 记录成功使用
  session.succeededItems.add(itemKey(itemType, itemId))
}

/** 判断本任务是否已成功使用某官方条目。 */
function hasSucceeded(itemType: 'mcp' | 'skill', itemId: string): boolean {
  // 取当前任务会话
  const session = currentTaskUsageSession()
  // 没有上下文视为未成功
  if (!session) return false
  // 查询集合
  return session.succeededItems.has(itemKey(itemType, itemId))
}

/**
 * 使用官方市场条目前的订阅预占。
 * 非市场来源（marketItemId 为空）或非 Agent 任务上下文（测试/管理接口预热）直接放行。
 */
export async function reserveSubscriptionUse(
  itemType: 'mcp' | 'skill',
  marketItemId: string | undefined
): Promise<{ ok: boolean; error?: string }> {
  // 没有市场条目绑定或没有任务上下文，不参与订阅扣次
  if (!marketItemId) return { ok: true }
  const session = currentTaskUsageSession()
  if (!session) return { ok: true }
  // 本任务已经成功使用过该条目，直接放行（同任务不重复预占）
  if (hasSucceeded(itemType, marketItemId)) return { ok: true }
  try {
    // 创建云端客户端
    const client = await createCloudClient()
    // 未登录时拒绝使用官方订阅条目，避免绕过计次
    if (!client) return { ok: false, error: '请先登录后再使用官方市场条目' }
    // 云端预占（同任务同条目的重复调用由云端幂等处理）
    await client.reserveMarketUsage(itemType, marketItemId, session.taskId)
    // 标记已发生预占，任务收尾需要结算
    session.hasReservations = true
    return { ok: true }
  } catch (error) {
    // 云端拒绝（未订阅/待审批/已到期/次数用完等）返回可读错误给模型与用户
    return { ok: false, error: error instanceof Error ? error.message : '官方市场订阅校验失败' }
  }
}

/** 单次工具调用失败时释放预占；若该条目在本任务已成功使用过则保留。 */
export async function releaseSubscriptionUse(itemType: 'mcp' | 'skill', marketItemId: string | undefined): Promise<void> {
  // 没有市场条目绑定或没有上下文，不处理
  if (!marketItemId) return
  const session = currentTaskUsageSession()
  if (!session || !session.hasReservations) return
  // 本任务已成功使用过该条目，保留预占等待任务完成结算
  if (hasSucceeded(itemType, marketItemId)) return
  try {
    // 调云端释放接口
    const client = await createCloudClient()
    if (client) await client.releaseMarketUsage(itemType, marketItemId, session.taskId)
  } catch {
    // 释放失败由云端预占超时兜底清理，不阻断对话
  }
}

/** 任务收尾结算：成功提交扣次，失败/取消释放；仅当本任务真正预占过才请求云端。 */
export async function settleTaskUsageSession(session: TaskUsageSession, success: boolean): Promise<void> {
  // 没有任何预占无需请求云端
  if (!session.hasReservations) return
  // 标记已提交，避免重复结算
  session.hasReservations = false
  try {
    // 调云端统一结算
    const client = await createCloudClient()
    if (client) await client.settleMarketTask(session.taskId, success)
  } catch (error) {
    // 结算失败由云端预占超时兜底释放；记录日志便于排查
    console.warn('[market-subscription] 任务结算上报失败', error)
  }
}