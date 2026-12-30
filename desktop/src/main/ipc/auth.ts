import { app, ipcMain } from 'electron'
import type { AuthResult, LoginCodeInput, LoginInput, PasswordResetResult, TenantMembershipView } from '@shared/models'
import { clearSession, readSession, writeSession, type Session } from '../auth/session-store'
// 阶段 32 修复：会话刷新/失效通知统一收敛到 session-manager（单飞刷新 + 广播 auth:session-expired）
// 阶段 61：补充引入会话资料更新广播，用于启动后台校准完成后同步渲染层
import { broadcastSessionUpdated, ensureValidSession } from '../auth/session-manager'
// 保留原有导出路径：其他主进程模块继续从 './auth' 引入 ensureValidSession
export { ensureValidSession } from '../auth/session-manager'
import { readAvatar } from '../profile/profile-store'
import { CloudClient, type CloudTenantMembership, type CloudTokenResponse } from '../cloud-client/http'
// 阶段 32 修复：所有带登录态的云端调用改用会话型客户端（动态令牌 + 401 自动续期重试一次）
import { createSessionCloudClient } from '../cloud-client/session-client'
import { closeDatabase, openDatabase } from '../local-db/client'
import { listMcpConfigs } from '../local-db/repositories/mcp'
import { mcpManager } from '../mcp/manager'
import { prewarmMcpTools } from '../agent/tools/mcp-tools'
// 阶段 23：登出/切换租户时关闭全部会话浏览器，避免上一账号页面与登录态残留
import { browserWorkspaceManager } from '../agent/browser/browser-workspace'

/** 阶段 21R：在后台预热当前租户已启用的 MCP 服务连接，避免首次发消息时串行冷启动。 */
function prewarmMcpForSession(session: Session): void {
  try {
    // 打开当前租户本地库读取 MCP 配置（openDatabase 会复用已打开的连接）
    const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
    // 读取该租户/用户作用域下全部 MCP 配置
    const configs = listMcpConfigs(db, { tenantId: session.tenantId, userId: session.userId })
    // 不阻塞登录/恢复流程，后台并发建立连接
    prewarmMcpTools(mcpManager, configs)
  } catch (error) {
    // 预热失败只记日志，不影响登录与聊天主流程
    console.error('[mcp] 预热当前会话 MCP 服务失败:', error)
  }
}

// 阶段 30：云端地址集中到 cloud-config（支持运行时/构建时环境变量覆盖，更新源与它同源）
import { CLOUD_BASE_URL } from '../cloud-config'
// 保持原有导出路径不变，其他模块继续从 './auth' 引入 CLOUD_BASE_URL
export { CLOUD_BASE_URL }

/** 阶段 21B：把云端成员关系映射成渲染层视图（下划线 → 驼峰）。 */
function toMembershipView(item: CloudTenantMembership): TenantMembershipView {
  return {
    tenantId: item.tenant_id,
    tenantName: item.tenant_name,
    role: item.role,
    status: item.status,
    membershipId: item.membership_id
  }
}

/** 把内存会话转成给渲染层的脱敏结果，令牌不外传。 */
function toAuthResult(session: Session): AuthResult {
  return {
    ok: true,
    session: {
      tenantId: session.tenantId,
      // 租户名称随会话返回，界面各处展示同一份
      tenantName: session.tenantName,
      userId: session.userId,
      name: session.name,
      // 角色与权限点下发给渲染层，仅用于界面门控
      role: session.role || '',
      permissions: session.permissions || [],
      // 带上该账号的本地头像，侧栏和设置页用同一份
      avatarDataUrl: readAvatar(session.userId),
      // 阶段 21B：可访问租户列表（切换器数据来源）
      memberships: session.memberships || []
    }
  }
}

/** 阶段 21B：从云端令牌响应提取成员关系列表（缺失回退空数组）。 */
function toMembershipList(resp: CloudTokenResponse): TenantMembershipView[] {
  return Array.isArray(resp.memberships) ? resp.memberships.map(toMembershipView) : []
}

/** 登录或注册成功后统一收尾：关闭旧连接、落盘令牌、开本地库、返回脱敏会话。 */
async function completeAuth(resp: CloudTokenResponse): Promise<AuthResult> {
  // 阶段 74：新登录前关闭旧会话遗留的 MCP 连接，避免复用上一账号或已过期令牌的连接
  await mcpManager.closeAll()
  // 把令牌加密落盘，记录过期时间用于自动刷新
  writeSession({
    accessToken: resp.access_token,
    refreshToken: resp.refresh_token,
    tenantId: resp.tenant_id,
    // 落盘租户名称，下次启动无需联网就能显示
    tenantName: resp.tenant_name || '',
    userId: resp.user_id,
    name: resp.name,
    // 登录/注册响应带角色与权限点，落盘供管理员入口门控
    role: resp.role || '',
    permissions: Array.isArray(resp.permissions) ? resp.permissions : [],
    // 阶段 21B：租户列表随会话落盘
    memberships: toMembershipList(resp),
    expiresAt: Date.now() + resp.expires_in * 1000
  })
  // 初始化该租户的本地库：userData/tenants/<tenant_id>/app.db + 建表
  openDatabase({ userDataDir: app.getPath('userData'), tenantId: resp.tenant_id })
  // 阶段 21R：后台预热该租户已启用的 MCP 连接，提前抵消首次发消息冷启动延迟
  prewarmMcpForSession({
    accessToken: resp.access_token,
    refreshToken: resp.refresh_token,
    tenantId: resp.tenant_id,
    tenantName: resp.tenant_name || '',
    userId: resp.user_id,
    name: resp.name,
    role: resp.role || '',
    permissions: Array.isArray(resp.permissions) ? resp.permissions : [],
    memberships: toMembershipList(resp),
    expiresAt: Date.now() + resp.expires_in * 1000
  })
  // 返回脱敏会话
  return {
    ok: true,
    session: {
      tenantId: resp.tenant_id,
      // 租户名称随登录/注册结果返回，界面各处展示同一份
      tenantName: resp.tenant_name || '',
      userId: resp.user_id,
      name: resp.name,
      // 登录/注册响应同步返回角色权限，渲染层据此显示管理员入口
      role: resp.role || '',
      permissions: Array.isArray(resp.permissions) ? resp.permissions : [],
      // 带上该账号的本地头像，侧栏和设置页用同一份
      avatarDataUrl: readAvatar(resp.user_id),
      // 阶段 21B：可访问租户列表
      memberships: toMembershipList(resp)
    }
  }
}

/** 用云端 /users/me 的最新昵称与租户名校准本地会话；失败时沿用本地缓存，保证离线可用。 */
export async function syncSessionName(session: Session): Promise<Session> {
  try {
    // 阶段 32 修复：用会话型客户端请求 /users/me，访问令牌被云端判无效时会自动续期重试一次
    const client = createSessionCloudClient()
    // 取云端最新资料
    const me = await client.getMe()
    // 写回前重新读磁盘会话：期间可能已续期换了令牌或换了账号，必须以磁盘最新值为准，避免旧令牌覆盖新令牌
    const latest = readSession()
    // 会话已被清理（失效）或已换账号时不再写回，返回当前磁盘状态或原会话
    if (!latest || latest.userId !== session.userId) return latest ?? session
    // 云端昵称与本地缓存不一致时才需要更新
    const nextName = me.name && me.name !== latest.name ? me.name : latest.name
    // 云端租户名与本地缓存不一致时才需要更新（旧会话文件可能为空）
    const nextTenantName = me.tenant_name && me.tenant_name !== latest.tenantName ? me.tenant_name : latest.tenantName
    // 云端角色与权限点，与本地缓存比对
    const nextRole = me.role && me.role !== latest.role ? me.role : latest.role
    // 云端权限点列表，缺失时沿用本地
    const nextPermissions = Array.isArray(me.permissions) ? me.permissions : latest.permissions || []
    // 比较权限点集合是否有变化（排序后比对，避免顺序差异导致无意义写盘）
    const permissionsChanged =
      JSON.stringify([...nextPermissions].sort()) !== JSON.stringify([...(latest.permissions || [])].sort())
    // 昵称、租户名或角色权限任一有变化才回写
    if (
      nextName !== latest.name ||
      nextTenantName !== latest.tenantName ||
      nextRole !== latest.role ||
      permissionsChanged
    ) {
      // 在磁盘最新会话（含最新令牌）基础上更新展示字段
      const updated: Session = {
        ...latest,
        name: nextName,
        tenantName: nextTenantName,
        role: nextRole,
        permissions: nextPermissions
      }
      // 写回本地会话，下次启动侧栏直接显示新昵称与租户名
      writeSession(updated)
      // 返回更新后的会话
      return updated
    }
    // 无变化返回磁盘最新会话（可能已刷新过令牌）
    return latest
  } catch {
    // 云端不可达或令牌异常时不影响界面展示，沿用本地最新缓存（若已被判定失效清理则返回原会话，由调用方再判空）
  }
  // 无需更新或更新失败时返回磁盘最新会话，磁盘已清空则回退原会话
  return readSession() ?? session
}

/** 阶段 61：判断两份会话的展示/权限字段是否有差异（昵称、租户名、角色、权限集合）。 */
function isSessionDisplayChanged(before: Session, after: Session): boolean {
  // 昵称、租户名或角色任一变化都判定需要刷新界面
  if (before.name !== after.name || before.tenantName !== after.tenantName || before.role !== after.role) return true
  // 权限点按集合比对（排序后序列化，避免顺序差异造成误判）
  const sortJoin = (list?: string[]): string => JSON.stringify([...(list || [])].sort())
  // 返回权限集合是否变化
  return sortJoin(before.permissions) !== sortJoin(after.permissions)
}

/**
 * 阶段 61：启动会话后台校准。
 * 令牌续期与 /users/me 资料同步都可能有网络等待，必须放到后台，不能阻塞 auth:restore 首屏返回；
 * 会话被判定失效时由 session-manager 广播 auth:session-expired，资料有变化则广播 auth:session-updated，
 * 让侧栏、账号菜单、设置页、权限门控读取同一份最新数据。
 */
function scheduleSessionBackgroundSync(initial: Session): void {
  // 后台异步执行：不 await，任何异常都不影响已渲染界面
  void (async () => {
    try {
      // 取有效会话：令牌未过期直接返回；过期则触发单飞续期（受 HTTP 超时约束）
      const valid = await ensureValidSession()
      // 返回空表示会话已失效（已广播）或云端网络异常（保留本地会话），两种情况都无需继续校准
      if (!valid) return
      // 用云端 /users/me 校准展示名与权限（内部失败自动沿用本地缓存）
      await syncSessionName(valid)
      // 校准期间可能已登出或换了账号/租户，重新读磁盘最新会话核对
      const latest = readSession()
      // 磁盘已无会话或账号/租户已变化时丢弃本次校准结果，避免串号覆盖
      if (!latest || latest.userId !== initial.userId || latest.tenantId !== initial.tenantId) return
      // 展示/权限字段没有变化时无需通知渲染层
      if (!isSessionDisplayChanged(initial, latest)) return
      // 转成脱敏会话视图
      const view = toAuthResult(latest).session
      // 有会话视图才广播更新
      if (view) broadcastSessionUpdated(view)
    } catch {
      // 后台校准失败只影响本次刷新，界面继续使用本地缓存
    }
  })()
}

/** 登录、恢复会话、登出等 IPC（阶段 21L：自助注册已关闭，移除 auth:register，账号由管理员创建）。 */
export function registerAuthIpc(): void {
  // 登录：用手机号或邮箱 + 密码换令牌，成功后落盘
  ipcMain.handle('auth:login', async (_event, payload: LoginInput): Promise<AuthResult> => {
    try {
      // 用当前云端地址建客户端
      const client = new CloudClient({ baseUrl: CLOUD_BASE_URL })
      // 调云端登录接口
      const resp = await client.login({
        account: payload.account,
        password: payload.password,
        deviceName: payload.deviceName
      })
      // 统一收尾：关闭旧连接、落盘、开库、返回脱敏会话
      return await completeAuth(resp)
    } catch (err) {
      // 登录失败把云端错误透传给界面
      return { ok: false, message: err instanceof Error ? err.message : '登录失败' }
    }
  })

  // 阶段 28：验证码登录——申请邮箱登录验证码（无需登录态）
  ipcMain.handle('auth:sendLoginCode', async (_event, payload: { email: string }): Promise<PasswordResetResult> => {
    try {
      // 调云端发送登录验证码邮件
      const resp = await new CloudClient({ baseUrl: CLOUD_BASE_URL }).requestLoginCode(String(payload?.email || '').trim())
      // 返回云端统一提示
      return { ok: true, message: resp.message }
    } catch (err) {
      // 云端错误（未配置邮件/格式不合法等）透传界面
      return { ok: false, message: err instanceof Error ? err.message : '验证码发送失败' }
    }
  })

  // 阶段 28：验证码登录——邮箱 + 验证码换令牌（无需登录态）
  ipcMain.handle('auth:loginWithCode', async (_event, payload: LoginCodeInput): Promise<AuthResult> => {
    try {
      // 用当前云端地址建客户端
      const client = new CloudClient({ baseUrl: CLOUD_BASE_URL })
      // 调云端验证码登录接口
      const resp = await client.loginWithCode({
        email: String(payload?.email || '').trim(),
        code: String(payload?.code || '').trim(),
        deviceName: payload?.deviceName
      })
      // 统一收尾：关闭旧连接、落盘、开库、返回脱敏会话
      return await completeAuth(resp)
    } catch (err) {
      // 登录失败把云端错误透传给界面
      return { ok: false, message: err instanceof Error ? err.message : '登录失败' }
    }
  })

  // 阶段 28：忘记密码——发送邮箱验证码（无需登录态）
  ipcMain.handle('auth:forgotPassword', async (_event, payload: { email: string }): Promise<PasswordResetResult> => {
    try {
      // 调云端发送验证码邮件
      const resp = await new CloudClient({ baseUrl: CLOUD_BASE_URL }).forgotPassword(String(payload?.email || '').trim())
      // 返回云端统一提示
      return { ok: true, message: resp.message }
    } catch (err) {
      // 云端错误（未配置邮件/格式不合法等）透传界面
      return { ok: false, message: err instanceof Error ? err.message : '验证码发送失败' }
    }
  })

  // 阶段 28：忘记密码——凭邮箱验证码重置密码（无需登录态）
  ipcMain.handle(
    'auth:resetPassword',
    async (_event, payload: { email: string; code: string; newPassword: string }): Promise<PasswordResetResult> => {
      try {
        // 调云端校验验证码并重置密码
        const resp = await new CloudClient({ baseUrl: CLOUD_BASE_URL }).resetPassword({
          email: String(payload?.email || '').trim(),
          code: String(payload?.code || '').trim(),
          newPassword: String(payload?.newPassword || '')
        })
        // 返回成功提示
        return { ok: true, message: resp.message }
      } catch (err) {
        // 验证码错误/过期/次数过多等透传界面
        return { ok: false, message: err instanceof Error ? err.message : '重置密码失败' }
      }
    }
  )

  // 阶段 28：登录后修改密码（需登录态；保留当前设备登录，其他设备强制退出）
  ipcMain.handle(
    'auth:changePassword',
    async (_event, payload: { oldPassword: string; newPassword: string }): Promise<PasswordResetResult> => {
      // 先校验登录态并刷新过期访问令牌
      const session = await ensureValidSession()
      // 未登录直接返回可读错误
      if (!session) return { ok: false, message: '请先登录后再修改密码' }
      try {
        // 阶段 32 修复：改用会话型客户端，自动携带并刷新当前登录令牌（原实现漏传 accessToken 会必然 401）
        const client = createSessionCloudClient()
        // 调云端校验旧密码并更新为新密码
        const resp = await client.changePassword({
          oldPassword: String(payload?.oldPassword || ''),
          newPassword: String(payload?.newPassword || ''),
          // 带上当前设备刷新令牌，云端保留当前设备登录
          refreshToken: session.refreshToken
        })
        // 返回成功提示
        return { ok: true, message: resp.message }
      } catch (err) {
        // 旧密码错误/新密码过短等云端错误透传界面
        return { ok: false, message: err instanceof Error ? err.message : '修改密码失败' }
      }
    }
  )

  // 恢复会话：阶段 61 起首屏只读本地缓存会话，云端续期与资料校准放后台，避免云端卡死时白屏
  ipcMain.handle('auth:restore', async (): Promise<AuthResult> => {
    // 读本地已登录会话（加密落盘，不触发任何网络请求）
    const session = readSession()
    // 没登录直接返回失败
    if (!session) return { ok: false, message: '未登录' }
    // 打开该租户的本地库，保证后续读写可用
    openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
    // 阶段 21R：恢复会话后后台预热已启用 MCP，避免首次发消息等待冷启动
    prewarmMcpForSession(session)
    // 阶段 61：令牌续期与云端资料校准放后台执行，不阻塞首屏渲染
    scheduleSessionBackgroundSync(session)
    // 立即返回本地缓存会话，渲染层可马上渲染页面
    return toAuthResult(session)
  })

  // 登出：通知云端吊销令牌，再清本地
  ipcMain.handle('auth:logout', async (): Promise<AuthResult> => {
    // 读当前会话，拿到刷新令牌去云端登出
    const session = readSession()
    if (session) {
      try {
        // 通知云端吊销刷新令牌
        const client = new CloudClient({ baseUrl: CLOUD_BASE_URL })
        await client.logout(session.refreshToken)
      } catch {
        // 云端登出失败也不阻塞，本地照样清
      }
      // 关闭该租户的本地库，释放文件句柄
      closeDatabase(session.tenantId)
      // 阶段 21R：登出同时关闭旧账号 MCP 连接，防止换号登录后复用上一账号的连接
      await mcpManager.closeAll()
      // 阶段 23：关闭全部内置浏览器会话，防止上一账号标签页与页面状态泄露
      browserWorkspaceManager.disposeAll()
    }
    // 清掉本地会话文件
    clearSession()
    return { ok: true }
  })

  // 阶段 21B：切换激活租户——云端校验成员关系后换新租户上下文令牌，本地切库
  ipcMain.handle('auth:switchTenant', async (_event, tenantId: string): Promise<AuthResult> => {
    // 先确保当前会话有效（过期自动刷新）
    const session = await ensureValidSession()
    if (!session) return { ok: false, message: '未登录' }
    // 已经在目标租户则直接返回当前会话
    if (session.tenantId === tenantId) return toAuthResult(session)
    try {
      // 阶段 32 修复：改用会话型客户端，自动携带并刷新当前登录令牌
      const client = createSessionCloudClient()
      // 带访问令牌调云端切换接口
      const resp = await client.switchTenant(tenantId)
      // 组装新会话（令牌换成新租户上下文）
      const next: Session = {
        accessToken: resp.access_token,
        refreshToken: resp.refresh_token,
        tenantId: resp.tenant_id,
        tenantName: resp.tenant_name || '',
        userId: resp.user_id,
        name: resp.name,
        role: resp.role || '',
        permissions: Array.isArray(resp.permissions) ? resp.permissions : [],
        // 租户列表取新响应，缺失回退旧列表
        memberships: toMembershipList(resp).length > 0 ? toMembershipList(resp) : session.memberships || [],
        expiresAt: Date.now() + resp.expires_in * 1000
      }
      // 关闭旧租户本地库，写会话，再开新租户本地库
      closeDatabase(session.tenantId)
      // 阶段 21R：切租户前关闭旧租户 MCP 连接，避免新租户复用旧租户工具连接
      await mcpManager.closeAll()
      // 阶段 23：切租户前关闭旧租户内置浏览器会话，避免跨租户页面残留
      browserWorkspaceManager.disposeAll()
      // 写入新会话后打开新租户本地库
      writeSession(next)
      openDatabase({ userDataDir: app.getPath('userData'), tenantId: next.tenantId })
      // 阶段 21R：后台预热新租户已启用的 MCP 服务
      prewarmMcpForSession(next)
      // 返回脱敏会话
      return toAuthResult(next)
    } catch (err) {
      // 切换失败把云端错误透传（如 403 不是成员）
      return { ok: false, message: err instanceof Error ? err.message : '切换租户失败' }
    }
  })

  // 阶段 21B：接受租户邀请——云端转 active 后更新本地列表
  ipcMain.handle('auth:acceptInvitation', async (_event, membershipId: string): Promise<AuthResult> => {
    // 先确保当前会话有效
    const session = await ensureValidSession()
    if (!session) return { ok: false, message: '未登录' }
    try {
      // 阶段 32 修复：改用会话型客户端，自动携带并刷新当前登录令牌
      const client = createSessionCloudClient()
      // 调云端接受接口
      const accepted = await client.acceptMembership(membershipId)
      // 写回前重读磁盘最新会话，保留期间可能已经续期换新的令牌，避免旧令牌覆盖新令牌
      const latest = readSession() ?? session
      // 本地列表里把对应项状态更新为 active
      const memberships = (latest.memberships || []).map((item) =>
        item.membershipId === membershipId
          ? { ...item, status: 'active', role: accepted.role || item.role, tenantName: accepted.tenant_name || item.tenantName }
          : item
      )
      // 在磁盘最新会话基础上写回成员关系
      writeSession({ ...latest, memberships })
      // 返回脱敏会话
      return toAuthResult({ ...latest, memberships })
    } catch (err) {
      // 接受失败透传云端错误
      return { ok: false, message: err instanceof Error ? err.message : '接受邀请失败' }
    }
  })
}
