/**
 * 阶段 27：平台运营与信息中心 IPC。
 * 覆盖 Token 流水/发放、信息中心公告与个人通知、官方智能体只读列表与只读材质化。
 * 所有入口先校验登录；平台级操作额外校验对应 platform.* 权限，云端接口仍做二次强校验。
 */
import { app, ipcMain } from 'electron'
import type {
  AnnouncementAdminResult,
  AnnouncementView,
  NotificationCenterView,
  NotificationSummaryView,
  OfficialAgentAdminResult,
  OfficialAgentAdminView,
  OfficialAgentInput,
  OfficialAgentListResult,
  OfficialAgentView,
  OfficialAgentStartResult,
  PlatformUsageLedgerRecord,
  TokenGrantHistoryResult,
  TokenGrantRecipientsView,
  TokenGrantRequest,
  TokenGrantResult
} from '@shared/models'
import { ensureValidSession } from './auth'
import {
  type CloudAnnouncementRecord,
  type CloudOfficialAgentAdminView,
  type CloudOfficialAgentPayload,
  type CloudOfficialAgentView,
  type CloudTokenGrantBatch,
  type CloudTokenGrantRecipients,
  type CloudUserNotificationRecord
} from '../cloud-client/http'
import type { CloudClient } from '../cloud-client/http'
// 阶段 32 修复：统一用会话型客户端（动态令牌 + 401 自动续期重试一次）
import { createSessionCloudClient } from '../cloud-client/session-client'
import { openDatabase } from '../local-db/client'
// 阶段 27 修复：官方智能体本机只读副本材质化与同步抽成共享模块，start / 保存 / 对话前共用
import {
  hasOfficialAgentCopy,
  materializeOfficialAgentConfig,
  sourceFromAdmin,
  sourceFromRuntime
} from '../official-agents/sync'

/** 把云端额度流水转成共享视图。 */
function mapLedger(raw: {
  id: string
  type: string
  amount: number
  meter: string
  ref_id?: string | null
  meta?: Record<string, unknown> | null
  created_at: string
}): PlatformUsageLedgerRecord {
  // 字段一一映射
  return {
    id: raw.id,
    type: raw.type,
    amount: raw.amount,
    meter: raw.meter,
    refId: raw.ref_id ?? null,
    meta: raw.meta ?? null,
    createdAt: raw.created_at
  }
}

/** 把云端公告转成共享视图。 */
function mapAnnouncement(raw: CloudAnnouncementRecord): AnnouncementView {
  // 字段一一映射
  return {
    id: raw.id,
    title: raw.title,
    content: raw.content,
    level: raw.level,
    audienceType: raw.audience_type,
    audienceLabel: raw.audience_label || '',
    pinned: Boolean(raw.pinned),
    showOnLogin: Boolean(raw.show_on_login),
    publisherName: raw.publisher_name || '',
    publishedAt: raw.published_at ?? null,
    expiresAt: raw.expires_at ?? null,
    read: Boolean(raw.read),
    readCount: Number(raw.read_count || 0)
  }
}

/** 把云端个人通知转成共享视图。 */
function mapNotification(raw: CloudUserNotificationRecord) {
  // 字段一一映射
  return {
    id: raw.id,
    kind: raw.kind,
    title: raw.title,
    content: raw.content,
    read: Boolean(raw.read),
    createdAt: raw.created_at
  }
}

/** 把云端官方智能体能力与基础字段转成共享只读视图。 */
function mapOfficialAgent(raw: CloudOfficialAgentView | CloudOfficialAgentAdminView): OfficialAgentView {
  // 能力映射函数
  const mapCaps = (list: CloudOfficialAgentView['mcp_capabilities']) =>
    (list || []).map((cap) => ({
      itemType: cap.item_type,
      itemId: cap.item_id,
      name: cap.name,
      publisher: cap.publisher || '',
      subscriptionType: cap.subscription_type || 'free',
      durationDays: cap.duration_days ?? null,
      totalCalls: cap.total_calls ?? null,
      subscribed: Boolean(cap.subscribed)
    }))
  // 返回统一公开字段
  return {
    id: raw.id,
    name: raw.name,
    icon: raw.icon || '🤖',
    description: raw.description || '',
    promptPreview: 'prompt_preview' in raw ? raw.prompt_preview : '',
    modelId: raw.model_id || '',
    modelName: raw.model_name || '跟随当前模型',
    temperature: Number(raw.temperature ?? 0.7),
    capabilityNotes: raw.capability_notes || '',
    mcpCapabilities: mapCaps(raw.mcp_capabilities),
    skillCapabilities: mapCaps(raw.skill_capabilities),
    ready: 'ready' in raw ? raw.ready !== false : true,
    missingCapabilities: 'missing_capabilities' in raw ? raw.missing_capabilities || [] : [],
    publisherName: raw.publisher_name || '',
    publishedAt: raw.published_at ?? null,
    updatedAt: raw.updated_at ?? null
  }
}

/** 把云端管理端完整配置转成共享管理视图。 */
function mapOfficialAgentAdmin(raw: CloudOfficialAgentAdminView): OfficialAgentAdminView {
  // 先复用公开字段
  const base = mapOfficialAgent(raw)
  // 补充管理端字段
  return {
    ...base,
    systemPrompt: raw.system_prompt || '',
    mcpItemIds: raw.mcp_item_ids || [],
    skillItemIds: raw.skill_item_ids || [],
    // 透传云端标记的失效引用，编辑弹窗据此自动移除并提示
    missingMcpItemIds: raw.missing_mcp_item_ids || [],
    missingSkillItemIds: raw.missing_skill_item_ids || [],
    status: raw.status || 'published'
  }
}

/** 取当前有效登录会话；未登录返回 null。 */
async function currentSession() {
  // 走统一会话刷新
  return await ensureValidSession()
}

/** 校验会话具备指定平台权限，缺少时抛出可读错误。 */
function requirePermission(session: Awaited<ReturnType<typeof ensureValidSession>>, permission: string, message: string) {
  // 未登录
  if (!session) throw new Error('请先登录后再操作')
  // 权限不在会话权限点集合中
  if (!(session.permissions || []).includes(permission)) throw new Error(message)
  // 返回非空会话
  return session
}

/** 取云端客户端（带当前 accessToken）。 */
function cloudFor(session: NonNullable<Awaited<ReturnType<typeof ensureValidSession>>>): CloudClient {
  // 每次调用创建会话型客户端，请求前动态取最新令牌，401 自动续期重试；
  // 入参 session 由调用方先做登录与权限门控，这里不再重复使用
  return createSessionCloudClient()
}

/** 注册阶段 27 运营与信息中心 IPC。 */
export function registerPlatformOpsIpc(): void {
  // 当前账号额度流水明细
  ipcMain.handle('usage:ledger', async (): Promise<{ ok: boolean; message?: string; items: PlatformUsageLedgerRecord[] }> => {
    // 校验登录
    const session = await currentSession()
    // 未登录返回空
    if (!session) return { ok: false, message: '请先登录后查看额度流水', items: [] }
    try {
      // 调云端流水接口
      const rows = await cloudFor(session).getUsageLedger(100)
      // 转共享视图
      return { ok: true, items: rows.map(mapLedger) }
    } catch (error) {
      // 转可读错误
      return { ok: false, message: error instanceof Error ? error.message : '读取额度流水失败', items: [] }
    }
  })

  // 平台总管理员：Token 发放可选对象
  ipcMain.handle('tokens:recipients', async (): Promise<TokenGrantRecipientsView> => {
    // 校验登录
    const session = await currentSession()
    try {
      // 校验平台发放权限
      const valid = requirePermission(session, 'platform.token.grant', '只有平台总管理员可以发放 Token')
      // 调云端
      const raw = await cloudFor(valid).adminTokenRecipients()
      // 转 camelCase
      return {
        ok: true,
        tenants: raw.tenants.map((item) => ({ id: item.id, name: item.name, userCount: item.user_count })),
        users: raw.users.map((item) => ({
          id: item.id,
          name: item.name,
          account: item.account,
          tenantId: item.tenant_id,
          tenantName: item.tenant_name,
          status: item.status
        }))
      }
    } catch (error) {
      // 失败返回空集合
      return {
        ok: false,
        message: error instanceof Error ? error.message : '读取发放对象失败',
        tenants: [],
        users: []
      }
    }
  })

  // 平台总管理员：执行 Token 发放
  ipcMain.handle(
    'tokens:grant',
    async (_event, payload: TokenGrantRequest): Promise<TokenGrantResult> => {
      // 校验登录
      const session = await currentSession()
      try {
        // 校验平台发放权限
        const valid = requirePermission(session, 'platform.token.grant', '只有平台总管理员可以发放 Token')
        // 本地基础校验
        const amount = Number(payload?.amount)
        if (!Number.isInteger(amount) || amount <= 0 || amount > 1_000_000_000) {
          return { ok: false, message: 'Token 数量必须是 1 到 10 亿之间的整数' }
        }
        // 调云端
        const raw = await cloudFor(valid).adminGrantTokens({
          scope: payload.scope,
          tenant_id: payload.tenantId || null,
          user_id: payload.userId || null,
          amount,
          reason: payload.reason || ''
        })
        // 转共享结果
        return {
          ok: true,
          message: raw.message,
          batchId: raw.batch_id,
          scope: raw.scope,
          scopeLabel: raw.scope_label,
          amountPerUser: raw.amount_per_user,
          recipientCount: raw.recipient_count,
          totalAmount: raw.total_amount
        }
      } catch (error) {
        // 转可读错误
        return { ok: false, message: error instanceof Error ? error.message : '发放 Token 失败' }
      }
    }
  )

  // 平台总管理员：Token 发放历史
  ipcMain.handle('tokens:grants', async (): Promise<TokenGrantHistoryResult> => {
    // 校验登录
    const session = await currentSession()
    try {
      // 校验权限
      const valid = requirePermission(session, 'platform.token.grant', '只有平台总管理员可以查看发放历史')
      // 调云端
      const rows: CloudTokenGrantBatch[] = await cloudFor(valid).adminListTokenGrants(50)
      // 转 camelCase
      return {
        ok: true,
        items: rows.map((item) => ({
          id: item.id,
          grantedByName: item.granted_by_name || item.granted_by,
          scope: item.scope,
          scopeLabel: item.scope_label,
          amountPerUser: item.amount_per_user,
          recipientCount: item.recipient_count,
          totalAmount: item.total_amount,
          reason: item.reason,
          createdAt: item.created_at
        }))
      }
    } catch (error) {
      // 错误返回空列表
      return { ok: false, message: error instanceof Error ? error.message : '读取发放历史失败', items: [] }
    }
  })

  // 当前用户信息中心汇总（未读数 + 登录弹窗）
  ipcMain.handle('notifications:summary', async (): Promise<NotificationSummaryView> => {
    // 校验登录
    const session = await currentSession()
    // 未登录返回空
    if (!session) return { ok: false, message: '请先登录', unreadCount: 0, loginPopups: [] }
    try {
      // 调云端汇总
      const raw = await cloudFor(session).notificationSummary()
      // 转共享视图
      return {
        ok: true,
        unreadCount: raw.unread_count,
        loginPopups: raw.login_popups.map(mapAnnouncement)
      }
    } catch (error) {
      // 失败不阻塞主流程
      return { ok: false, message: error instanceof Error ? error.message : '读取消息失败', unreadCount: 0, loginPopups: [] }
    }
  })

  // 当前用户信息中心完整列表
  ipcMain.handle('notifications:center', async (): Promise<NotificationCenterView> => {
    // 校验登录
    const session = await currentSession()
    // 未登录返回空
    if (!session) return { ok: false, message: '请先登录', unreadCount: 0, announcements: [], notifications: [] }
    try {
      // 调云端列表
      const raw = await cloudFor(session).notificationCenter()
      // 转共享视图
      return {
        ok: true,
        unreadCount: raw.unread_count,
        announcements: raw.announcements.map(mapAnnouncement),
        notifications: raw.notifications.map(mapNotification)
      }
    } catch (error) {
      // 转可读错误
      return {
        ok: false,
        message: error instanceof Error ? error.message : '读取信息中心失败',
        unreadCount: 0,
        announcements: [],
        notifications: []
      }
    }
  })

  // 标记公告已读
  ipcMain.handle('notifications:readAnnouncement', async (_event, id: unknown) => {
    // 校验登录
    const session = await currentSession()
    try {
      // 参数校验
      if (!session || typeof id !== 'string' || !id) return { ok: false, message: '参数无效或未登录' }
      // 调云端
      await cloudFor(session).readAnnouncement(id)
      // 返回成功
      return { ok: true }
    } catch (error) {
      // 转错误
      return { ok: false, message: error instanceof Error ? error.message : '标记已读失败' }
    }
  })

  // 标记个人通知已读
  ipcMain.handle('notifications:readNotification', async (_event, id: unknown) => {
    // 校验登录
    const session = await currentSession()
    try {
      // 参数校验
      if (!session || typeof id !== 'string' || !id) return { ok: false, message: '参数无效或未登录' }
      // 调云端
      await cloudFor(session).readNotification(id)
      // 返回成功
      return { ok: true }
    } catch (error) {
      // 转错误
      return { ok: false, message: error instanceof Error ? error.message : '标记已读失败' }
    }
  })

  // 全部消息标记已读
  ipcMain.handle('notifications:readAll', async () => {
    // 校验登录
    const session = await currentSession()
    try {
      // 未登录拒绝
      if (!session) return { ok: false, message: '请先登录' }
      // 调云端
      await cloudFor(session).readAllNotifications()
      // 返回成功
      return { ok: true }
    } catch (error) {
      // 转错误
      return { ok: false, message: error instanceof Error ? error.message : '全部已读失败' }
    }
  })

  // 平台管理员：查看全部官方公告
  ipcMain.handle('announcements:list', async (): Promise<AnnouncementAdminResult> => {
    // 校验登录
    const session = await currentSession()
    try {
      // 校验公告管理权限
      const valid = requirePermission(session, 'platform.announcement.manage', '只有平台管理员可以管理官方公告')
      // 调云端
      const rows = await cloudFor(valid).adminListAnnouncements()
      // 转共享视图
      return { ok: true, message: 'ok', items: rows.map(mapAnnouncement) }
    } catch (error) {
      // 失败返回空
      return { ok: false, message: error instanceof Error ? error.message : '读取公告失败', items: [] }
    }
  })

  // 平台管理员：发布官方公告
  ipcMain.handle('announcements:create', async (_event, payload: Record<string, unknown>): Promise<AnnouncementAdminResult> => {
    // 校验登录
    const session = await currentSession()
    try {
      // 校验权限
      const valid = requirePermission(session, 'platform.announcement.manage', '只有平台管理员可以发布官方公告')
      // 调云端创建
      const raw = await cloudFor(valid).adminCreateAnnouncement({
        title: String(payload.title || '').trim(),
        content: String(payload.content || '').trim(),
        level: (payload.level as 'normal' | 'important' | 'warning') || 'normal',
        audience_type: (payload.audienceType as 'all' | 'tenant' | 'user') || 'all',
        audience_tenant_id: (payload.audienceTenantId as string) || null,
        audience_user_id: (payload.audienceUserId as string) || null,
        pinned: Boolean(payload.pinned),
        show_on_login: Boolean(payload.showOnLogin),
        expires_at: (payload.expiresAt as string) || null
      })
      // 返回新建公告
      return { ok: true, message: '官方公告已发布', item: mapAnnouncement(raw) }
    } catch (error) {
      // 转错误
      return { ok: false, message: error instanceof Error ? error.message : '发布公告失败' }
    }
  })

  // 平台管理员：删除官方公告
  ipcMain.handle('announcements:delete', async (_event, id: unknown) => {
    // 校验登录
    const session = await currentSession()
    try {
      // 校验权限
      const valid = requirePermission(session, 'platform.announcement.manage', '只有平台管理员可以删除官方公告')
      // 参数校验
      if (typeof id !== 'string' || !id) return { ok: false, message: '公告 ID 无效' }
      // 调云端删除
      await cloudFor(valid).adminDeleteAnnouncement(id)
      // 返回成功
      return { ok: true, message: '公告已删除' }
    } catch (error) {
      // 转错误
      return { ok: false, message: error instanceof Error ? error.message : '删除公告失败' }
    }
  })

  // 普通用户只读：官方智能体列表
  ipcMain.handle('officialAgents:list', async (): Promise<OfficialAgentListResult> => {
    // 校验登录
    const session = await currentSession()
    // 未登录返回空
    if (!session) return { ok: false, message: '请先登录后查看官方智能体', items: [] }
    try {
      // 调云端列表
      const rows = await cloudFor(session).listOfficialAgents()
      // 转共享视图
      return { ok: true, items: rows.map(mapOfficialAgent) }
    } catch (error) {
      // 云端不可达不阻塞页面，返回空
      return { ok: false, message: error instanceof Error ? error.message : '读取官方智能体失败', items: [] }
    }
  })

  // 普通用户只读：官方智能体详情
  ipcMain.handle('officialAgents:detail', async (_event, id: unknown) => {
    // 校验登录
    const session = await currentSession()
    try {
      // 参数校验
      if (!session || typeof id !== 'string' || !id) return { ok: false, message: '请先登录后查看' }
      // 调云端详情
      const raw = await cloudFor(session).getOfficialAgent(id)
      // 转公开视图
      return { ok: true, agent: mapOfficialAgent(raw) }
    } catch (error) {
      // 转错误
      return { ok: false, message: error instanceof Error ? error.message : '读取官方智能体详情失败' }
    }
  })

  // 平台管理员/开发者：管理端官方智能体列表
  ipcMain.handle('officialAgents:adminList', async (): Promise<OfficialAgentAdminResult> => {
    // 校验登录
    const session = await currentSession()
    try {
      // 校验官方内容管理权限
      const valid = requirePermission(session, 'platform.market.upload', '只有平台管理员或开发者可以管理官方智能体')
      // 调云端管理列表
      const rows = await cloudFor(valid).adminListOfficialAgents()
      // 转管理视图
      return { ok: true, message: 'ok', items: rows.map(mapOfficialAgentAdmin) }
    } catch (error) {
      // 失败返回空
      return { ok: false, message: error instanceof Error ? error.message : '读取官方智能体配置失败', items: [] }
    }
  })

  // 平台管理员/开发者：新建或更新官方智能体
  ipcMain.handle('officialAgents:save', async (_event, payload: OfficialAgentInput): Promise<OfficialAgentAdminResult> => {
    // 校验登录
    const session = await currentSession()
    try {
      // 校验权限
      const valid = requirePermission(session, 'platform.market.upload', '只有平台管理员或开发者可以发布官方智能体')
      // 基础校验
      if (!payload?.name?.trim() || !payload?.systemPrompt?.trim()) {
        return { ok: false, message: '请填写官方智能体名称和系统提示词' }
      }
      // 组装云端请求体
      const body: CloudOfficialAgentPayload = {
        name: payload.name.trim(),
        icon: payload.icon || '🤖',
        description: payload.description || '',
        system_prompt: payload.systemPrompt.trim(),
        model_id: payload.modelId || '',
        model_name: payload.modelName || '',
        temperature: Number(payload.temperature ?? 0.7),
        mcp_item_ids: payload.mcpItemIds || [],
        skill_item_ids: payload.skillItemIds || [],
        capability_notes: payload.capabilityNotes || '',
        status: payload.status || 'published'
      }
      // 有 id 走更新，否则新建
      const raw = payload.id
        ? await cloudFor(valid).adminUpdateOfficialAgent(payload.id, body)
        : await cloudFor(valid).adminCreateOfficialAgent(body)
      // 阶段 27 修复：管理员本机若已有该官方智能体的只读副本，保存后立即覆盖同步最新配置
      try {
        // 打开当前租户本机库
        const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: valid.tenantId })
        // 当前账号作用域
        const scope = { tenantId: valid.tenantId, userId: valid.userId }
        // 只同步已存在的本机副本，避免管理员只是编辑目录就额外创建副本
        if (raw.status === 'published' && hasOfficialAgentCopy(db, scope, raw.id)) {
          // 按管理端最新配置覆盖同步本机副本（缺失本机能力时忽略，下次开始对话/发消息会提示）
          await materializeOfficialAgentConfig(db, scope, sourceFromAdmin(raw))
        }
      } catch {
        // 本机副本同步失败不影响云端保存结果
      }
      // 按状态给出明确的发布/下架反馈，避免保存后看起来没有反应
      const message = raw.status === 'published'
        ? payload.id
          ? '已重新发布最新版本，用户端与已开始的会话将自动同步'
          : '官方智能体已发布，用户端将立即可见'
        : payload.id
          ? '已保存并下架，用户端不再展示该官方智能体'
          : '官方智能体已暂存下架'
      // 返回管理视图与明确反馈
      return { ok: true, message, item: mapOfficialAgentAdmin(raw) }
    } catch (error) {
      // 转错误
      return { ok: false, message: error instanceof Error ? error.message : '保存官方智能体失败' }
    }
  })

  // 平台管理员/开发者：删除官方智能体
  ipcMain.handle('officialAgents:delete', async (_event, id: unknown) => {
    // 校验登录
    const session = await currentSession()
    try {
      // 校验权限
      const valid = requirePermission(session, 'platform.market.upload', '只有平台管理员或开发者可以删除官方智能体')
      // 参数校验
      if (typeof id !== 'string' || !id) return { ok: false, message: '官方智能体 ID 无效' }
      // 调云端删除
      await cloudFor(valid).adminDeleteOfficialAgent(id)
      // 返回成功
      return { ok: true, message: '官方智能体已删除' }
    } catch (error) {
      // 转错误
      return { ok: false, message: error instanceof Error ? error.message : '删除官方智能体失败' }
    }
  })

  // 普通用户：开始官方智能体会话（方案 A：校验订阅 + 本机已安装，再材质化只读配置）
  ipcMain.handle('officialAgents:start', async (_event, id: unknown): Promise<OfficialAgentStartResult> => {
    // 校验登录
    const session = await currentSession()
    // 未登录拒绝
    if (!session) return { ok: false, message: '请先登录后再使用官方智能体' }
    // 参数校验
    if (typeof id !== 'string' || !id) return { ok: false, message: '官方智能体 ID 无效' }
    try {
      // 方案 A：云端校验订阅齐全后才返回完整运行配置（含完整提示词）
      const agent = await cloudFor(session).getOfficialAgentRuntime(id)
      // 二次兜底：任何所需能力未订阅都拦截
      if (!agent.ready) {
        const missing = agent.missing_capabilities || []
        return {
          ok: false,
          message: missing.length > 0 ? `请先订阅以下官方能力后再使用：${missing.join('、')}` : '请先完成该智能体所需能力的订阅'
        }
      }
      // 打开本机租户库
      const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
      // 当前账号作用域
      const scope = { tenantId: session.tenantId, userId: session.userId }
      // 材质化只读本机运行配置（复用共享同步模块，内部校验本机 MCP/Skill 安装并覆盖同步）
      const materialized = await materializeOfficialAgentConfig(db, scope, sourceFromRuntime(agent))
      // 本机缺失能力/MCP 连接失败时透传可读原因
      if (!materialized.ok) return { ok: false, message: materialized.message }
      // 返回本机只读配置 ID，供渲染层绑定新会话
      return {
        ok: true,
        message: '官方智能体已就绪',
        localAgentId: materialized.local.id,
        agentName: materialized.local.name
      }
    } catch (error) {
      // 转可读错误
      return { ok: false, message: error instanceof Error ? error.message : '准备官方智能体会话失败' }
    }
  })
}