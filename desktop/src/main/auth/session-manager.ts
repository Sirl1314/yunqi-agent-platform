/**
 * 桌面端云端会话管理（单一事实来源）：
 * 1. 读取本地加密会话，按 access token 过期时间决定是否提前续期；
 * 2. 多个 IPC / 请求同时发现令牌失效时共用同一次刷新（单飞），避免刷新令牌旋转后被并发重复使用；
 * 3. 云端明确判定刷新令牌失效（401 或账号/租户不可用）时清理本地会话，并广播 auth:session-expired 通知渲染层回登录态；
 * 4. 提供 forceRefreshSession 给云端客户端在业务接口收到 401 时强制续期重试。
 */
import { BrowserWindow } from 'electron'
import { CLOUD_BASE_URL } from '../cloud-config'
import { CloudApiError, CloudClient, type CloudTokenResponse } from '../cloud-client/http'
import type { SessionView, TenantMembershipView } from '@shared/models'
import { clearSession, readSession, writeSession, type Session } from './session-store'

/** 刷新令牌前的缓冲时间（毫秒），避免临界点用了即将过期的令牌。 */
const REFRESH_BUFFER_MS = 30 * 1000

/** 会话失效时推送给渲染层的 IPC 通道名（preload 按同一常量名监听）。 */
export const SESSION_EXPIRED_CHANNEL = 'auth:session-expired'

/** 阶段 61：后台校准会话成功后推送给渲染层的 IPC 通道名（preload 按同一常量名监听）。 */
export const SESSION_UPDATED_CHANNEL = 'auth:session-updated'

/** 正在进行中的刷新任务：并发调用共用同一个 Promise。 */
let refreshInFlight: Promise<Session | null> | null = null

/** 云端成员关系下划线结构转成共享视图（下划线 → 驼峰）。 */
function toMembershipView(item: {
  tenant_id: string
  tenant_name: string
  role: string
  status: string
  membership_id: string
}): TenantMembershipView {
  // 逐字段映射，保持与渲染层视图一致
  return {
    tenantId: item.tenant_id,
    tenantName: item.tenant_name,
    role: item.role,
    status: item.status,
    membershipId: item.membership_id
  }
}

/** 从云端令牌响应提取成员关系列表（缺失回退空数组）。 */
function toMembershipList(resp: CloudTokenResponse): TenantMembershipView[] {
  // 仅当响应字段为数组时映射，否则给空数组
  return Array.isArray(resp.memberships) ? resp.memberships.map(toMembershipView) : []
}

/**
 * 判断刷新失败是否属于「会话已失效」并返回给界面的提示文案：
 * - 401：刷新令牌无效/过期/被吊销（含跨环境旧会话）；
 * - 403 且业务码为 ACCOUNT_DISABLED / TENANT_SUSPENDED：账号停用或租户停用，也必须退出登录态。
 * 网络异常、5xx 等返回 null，保留本地会话，等云端恢复后还能继续用。
 */
function resolveSessionInvalidMessage(error: unknown): string | null {
  // 只处理云端返回的结构化错误
  if (!(error instanceof CloudApiError)) return null
  // 401 一律视为登录失效
  if (error.status === 401) return '登录已失效，请重新登录'
  // 账号停用/租户停用：云端拒绝续期，清会话并带上云端可读原因
  if (error.code === 'ACCOUNT_DISABLED' || error.code === 'TENANT_SUSPENDED') {
    return error.message || '账号当前不可用，请重新登录'
  }
  // 其余错误保留会话
  return null
}

/** 广播会话失效事件给所有存活窗口，让渲染层立即清登录态并弹出登录框。 */
function broadcastSessionExpired(message: string): void {
  // 遍历全部窗口
  for (const win of BrowserWindow.getAllWindows()) {
    // 跳过已销毁窗口
    if (win.isDestroyed()) continue
    // 推送失效文案
    win.webContents.send(SESSION_EXPIRED_CHANNEL, { message })
  }
}

/** 阶段 61：广播会话资料更新事件给所有存活窗口，让侧栏/账号菜单/权限门控同步为云端最新值。 */
export function broadcastSessionUpdated(session: SessionView): void {
  // 遍历全部窗口
  for (const win of BrowserWindow.getAllWindows()) {
    // 跳过已销毁窗口
    if (win.isDestroyed()) continue
    // 推送最新脱敏会话（载荷结构与 AuthSessionUpdatedEvent 一致）
    win.webContents.send(SESSION_UPDATED_CHANNEL, { session })
  }
}

/** 真正执行一次刷新：成功写回新会话；会话失效才清会话并通知渲染层；网络失败保留原会话。 */
async function refreshSession(stale: Session): Promise<Session | null> {
  try {
    // 用刷新令牌换新令牌（刷新接口本身不需要 access token）
    const client = new CloudClient({ baseUrl: CLOUD_BASE_URL })
    // 调云端刷新接口
    const resp = await client.refresh(stale.refreshToken)
    // 用新令牌组装会话
    const renewed: Session = {
      accessToken: resp.access_token,
      refreshToken: resp.refresh_token,
      tenantId: resp.tenant_id,
      // 刷新时同步更新租户名称
      tenantName: resp.tenant_name || stale.tenantName,
      userId: resp.user_id,
      name: resp.name,
      // 刷新时同步角色权限，旧值兜底
      role: resp.role || stale.role || '',
      permissions: Array.isArray(resp.permissions) ? resp.permissions : stale.permissions || [],
      // 阶段 21B：刷新响应带租户列表时同步，旧值兜底
      memberships: toMembershipList(resp).length > 0 ? toMembershipList(resp) : stale.memberships || [],
      expiresAt: Date.now() + resp.expires_in * 1000
    }
    // 刷新期间可能已被登出或换了账号，写回前核对文件里还是不是发起刷新时的那份会话
    const latest = readSession()
    // 文件已不存在说明被登出，不写回
    if (!latest) return null
    // 刷新令牌变了说明期间重新登录/刷新过，直接以文件里的新会话为准
    if (latest.refreshToken !== stale.refreshToken) return latest
    // 写回新会话
    writeSession(renewed)
    // 返回新会话
    return renewed
  } catch (err) {
    // 判断是否属于会话已失效（401 / 账号停用 / 租户停用）
    const invalidMessage = resolveSessionInvalidMessage(err)
    // 只有会话失效才清本地会话
    if (invalidMessage) {
      // 再次核对令牌没被别处更新，避免误删刚写入的新会话
      const latest = readSession()
      // 仍是同一份会话才清除
      if (latest && latest.refreshToken === stale.refreshToken) {
        // 删除本地会话文件
        clearSession()
        // 通知渲染层清空界面登录态并弹出登录框
        broadcastSessionExpired(invalidMessage)
      }
    }
    // 网络失败、云端未启动等情况保留本地会话；会话失效时返回 null
    return null
  }
}

/** 启动或复用唯一的刷新任务，保证任意时刻只有一次刷新在途。 */
function startRefresh(stale: Session): Promise<Session | null> {
  // 已有刷新在途直接复用，避免旋转后的刷新令牌被重复使用
  if (refreshInFlight) return refreshInFlight
  // 发起唯一一次刷新，结束后释放在途标记
  refreshInFlight = refreshSession(stale).finally(() => {
    // 释放标记，下一次需要时再重新发起
    refreshInFlight = null
  })
  // 返回在途任务
  return refreshInFlight
}

/**
 * 取一个仍然有效的会话：access 没过期直接用，快过期或已过期就用 refresh 换新。
 * 并发调用共用同一次刷新；只有云端明确判定会话失效才清会话，网络异常保留本地会话。
 */
export async function ensureValidSession(): Promise<Session | null> {
  // 读本地会话
  const session = readSession()
  // 没登录直接返回空
  if (!session) return null
  // 距过期还有缓冲时间就继续用，无需联网
  if (session.expiresAt > Date.now() + REFRESH_BUFFER_MS) return session
  // 到期或临界：走单飞刷新
  return startRefresh(session)
}

/**
 * 业务接口收到 401 后强制续期一次：
 * - 若别的并发请求已经把本地会话刷新成新令牌（与 staleAccessToken 不同），直接复用新会话，不重复刷新；
 * - 否则与到期刷新共用同一次单飞刷新；
 * - 返回 null 表示会话已失效（本地已清理并通知渲染层）。
 */
export async function forceRefreshSession(staleAccessToken?: string | null): Promise<Session | null> {
  // 读当前会话
  const current = readSession()
  // 会话已被清理（已登出或另一路刷新判定失效）返回 null
  if (!current) return null
  // 已被其他请求刷新过：直接返回最新会话
  if (staleAccessToken && current.accessToken !== staleAccessToken) return current
  // 走单飞刷新
  return startRefresh(current)
}