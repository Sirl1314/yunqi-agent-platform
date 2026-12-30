/**
 * 阶段 33：主对话多智能体路由 IPC：
 * - multiagent:getSettings / multiagent:updateSettings：设置页读写路由开关、模式、阈值；
 * - multiagent:audit：读取最近路由决策与专家委派记录；
 * - agent:unbind：退出当前会话专家绑定（自动匹配纠错/手动切回通用助手）并写纠错审计；
 * - agent:bind：手动把会话绑定到指定智能体（标记 manual，自动路由永不覆盖）。
 * 所有入口先校验登录态，数据读写强制 tenant_id + user_id 隔离。
 */
import { app, ipcMain } from 'electron'
import type {
  AgentConfigListResult,
  AgentUnbindResult,
  GeneralAgentConfigResult,
  GeneralAgentConfigUpdateInput,
  MultiAgentSettingsResult,
  MultiAgentSettingsUpdateInput,
  RouteAuditListResult
} from '@shared/models'
import { GENERAL_AGENT_DEFAULTS, hasTenantAdminAccess } from '@shared/general-agent-config'
import { readSession } from '../auth/session-store'
import { openDatabase } from '../local-db/client'
import {
  clearConversationAgent,
  getConversation,
  getGeneralAgentConfig,
  getMultiAgentSettings,
  getAgentConfig,
  setConversationAgent,
  updateGeneralAgentConfig,
  updateMultiAgentSettings
} from '../local-db/repositories'
import { recordCorrectionAudit, listRouteAudit } from '../agent/orchestration/route-audit'
import { syncOfficialAgentRuntime } from '../official-agents/sync'

/** 取当前登录账号上下文，未登录返回 null。 */
function currentContext(): {
  // 当前租户本地库
  db: ReturnType<typeof openDatabase>
  // 当前账号作用域
  scope: { tenantId: string; userId: string }
} | null {
  // 读取本地登录会话
  const session = readSession()
  // 未登录直接拒绝
  if (!session) return null
  // 打开当前租户库
  const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
  // 返回上下文
  return { db, scope: { tenantId: session.tenantId, userId: session.userId } }
}

/** 注册多智能体路由相关 IPC。 */
export function registerMultiAgentIpc(): void {
  // 读取当前账号的路由设置
  ipcMain.handle('multiagent:getSettings', (): MultiAgentSettingsResult => {
    // 校验登录态
    const ctx = currentContext()
    // 未登录返回可读错误
    if (!ctx) return { ok: false, message: '请先登录后再查看智能体路由设置' }
    try {
      // 读取归一化设置（没有保存过时返回共享默认值）
      return { ok: true, settings: getMultiAgentSettings(ctx.db, ctx.scope) }
    } catch (error) {
      // 数据库异常转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '读取智能体路由设置失败' }
    }
  })

  // 局部更新当前账号的路由设置
  ipcMain.handle('multiagent:updateSettings', (_event, payload?: MultiAgentSettingsUpdateInput): MultiAgentSettingsResult => {
    // 校验登录态
    const ctx = currentContext()
    // 未登录拒绝
    if (!ctx) return { ok: false, message: '请先登录后再修改智能体路由设置' }
    // 校验入参结构
    if (!payload || typeof payload !== 'object' || !payload.patch || typeof payload.patch !== 'object') {
      return { ok: false, message: '缺少路由设置补丁' }
    }
    try {
      // 只取 patch 字段交给仓储归一化保存
      const settings = updateMultiAgentSettings(ctx.db, ctx.scope, payload.patch)
      // 返回更新后的完整设置
      return { ok: true, settings }
    } catch (error) {
      // 异常转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '保存智能体路由设置失败' }
    }
  })

  // 读取当前账号的通用智能体配置（阶段 63）
  ipcMain.handle('multiagent:getGeneralConfig', (): GeneralAgentConfigResult => {
    // 读取本地登录会话
    const session = readSession()
    // 校验登录态
    const ctx = currentContext()
    // 未登录返回可读错误
    if (!ctx || !session) return { ok: false, message: '请先登录后再查看通用智能体配置' }
    try {
      // 以云端下发权限点判断是否租户管理员
      const isAdmin = hasTenantAdminAccess(session.permissions, session.role)
      // 返回配置与权限信息（管理工具包开关据此在界面启用）
      return {
        ok: true,
        config: getGeneralAgentConfig(ctx.db, ctx.scope),
        isTenantAdmin: isAdmin,
        role: session.role
      }
    } catch (error) {
      // 数据库异常转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '读取通用智能体配置失败' }
    }
  })

  // 局部更新当前账号的通用智能体配置（阶段 63）
  ipcMain.handle('multiagent:updateGeneralConfig', (_event, payload?: GeneralAgentConfigUpdateInput): GeneralAgentConfigResult => {
    // 读取本地登录会话
    const session = readSession()
    // 校验登录态
    const ctx = currentContext()
    // 未登录拒绝
    if (!ctx || !session) return { ok: false, message: '请先登录后再修改通用智能体配置' }
    // 校验入参结构
    if (!payload || typeof payload !== 'object' || !payload.patch || typeof payload.patch !== 'object') {
      return { ok: false, message: '缺少通用智能体配置补丁' }
    }
    try {
      // 是否租户管理员
      const isAdmin = hasTenantAdminAccess(session.permissions, session.role)
      // 非管理员试图开启平台管理工具包时拒绝并说明
      if (payload.patch.adminToolsEnabled === true && !isAdmin) {
        return { ok: false, message: '平台配置管理工具包仅租户管理员可开启，普通员工使用个人日常工具即可' }
      }
      // 只取 patch 字段交给仓储归一化保存
      const config = updateGeneralAgentConfig(ctx.db, ctx.scope, payload.patch)
      // 返回更新后的完整配置
      return { ok: true, config, isTenantAdmin: isAdmin, role: session.role }
    } catch (error) {
      // 异常转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '保存通用智能体配置失败' }
    }
  })

  // 读取最近路由审计与委派记录
  ipcMain.handle('multiagent:audit', (_event, payload?: { conversationId?: string; limit?: number }): RouteAuditListResult => {
    // 校验登录态
    const ctx = currentContext()
    // 未登录返回空列表与提示
    if (!ctx) return { ok: false, message: '请先登录后再查看路由记录', decisions: [], delegations: [] }
    try {
      // 解析可选过滤参数
      const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : ''
      // 限制最近条数
      const limit = Number.isFinite(Number(payload?.limit)) ? Number(payload?.limit) : 30
      // 调用审计读取
      return listRouteAudit(ctx.db, ctx.scope, { ...(conversationId ? { conversationId } : {}), limit })
    } catch (error) {
      // 异常转可读错误
      return {
        ok: false,
        message: error instanceof Error ? error.message : '读取路由记录失败',
        decisions: [],
        delegations: []
      }
    }
  })

  // 退出当前会话的专家绑定（回通用助手）
  ipcMain.handle('agent:unbind', (_event, payload?: { conversationId?: string }): AgentUnbindResult => {
    // 校验登录态
    const ctx = currentContext()
    // 未登录拒绝
    if (!ctx) return { ok: false, message: '请先登录后再操作' }
    // 读取会话 ID
    const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : ''
    // 缺少会话 ID 拒绝
    if (!conversationId) return { ok: false, message: '缺少会话 ID' }
    try {
      // 校验会话归属，防止解绑别人的会话
      const conversation = getConversation(ctx.db, ctx.scope.tenantId, ctx.scope.userId, conversationId)
      // 不存在或越权拒绝
      if (!conversation) return { ok: false, message: '会话不存在或无权访问' }
      // 记录被解绑的专家与原因，供纠错审计
      const previousAgentId = conversation.agentId || ''
      // 解绑会话智能体并清空绑定元数据
      clearConversationAgent(ctx.db, ctx.scope.tenantId, ctx.scope.userId, conversationId)
      // 只有自动匹配的会话才记用户纠错，手动退出不污染评测数据
      if (previousAgentId && conversation.agentBindingSource === 'auto') {
        // 写入纠错审计
        recordCorrectionAudit(ctx.db, ctx.scope, {
          conversationId,
          agentId: previousAgentId,
          reason: '用户退出自动匹配的专家，回到通用助手'
        })
      }
      // 返回成功
      return { ok: true }
    } catch (error) {
      // 异常转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '退出专家失败' }
    }
  })

  // 手动绑定会话到指定智能体（标记 manual）
  ipcMain.handle('agent:bind', async (_event, payload?: { conversationId?: string; agentId?: string }): Promise<AgentUnbindResult & { agent?: AgentConfigListResult['agents'][number] }> => {
    // 校验登录态
    const ctx = currentContext()
    // 未登录拒绝
    if (!ctx) return { ok: false, message: '请先登录后再操作' }
    // 读取参数
    const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : ''
    // 读取目标智能体 ID
    const agentId = typeof payload?.agentId === 'string' ? payload.agentId.trim() : ''
    // 参数校验
    if (!conversationId) return { ok: false, message: '缺少会话 ID' }
    // 目标智能体必填
    if (!agentId) return { ok: false, message: '缺少智能体 ID' }
    try {
      // 校验会话归属
      const conversation = getConversation(ctx.db, ctx.scope.tenantId, ctx.scope.userId, conversationId)
      // 不存在或越权拒绝
      if (!conversation) return { ok: false, message: '会话不存在或无权访问' }
      // 校验智能体存在且属于当前账号
      let agent = getAgentConfig(ctx.db, ctx.scope, agentId)
      // 不存在拒绝
      if (!agent) return { ok: false, message: '智能体不存在或无权访问' }
      // 官方智能体先同步云端最新配置与订阅门控
      if (agent.source === 'official' && agent.cloudAgentId) {
        // 同步官方运行时配置
        const synced = await syncOfficialAgentRuntime(ctx.db, ctx.scope, agent.cloudAgentId)
        // 订阅缺失/下架时阻断绑定
        if (!synced.ok) return { ok: false, message: synced.message }
        // 同步成功替换最新只读副本
        if (synced.local) agent = synced.local
      }
      // 手动绑定并标记来源 manual，自动路由后续不再覆盖
      setConversationAgent(ctx.db, ctx.scope.tenantId, ctx.scope.userId, conversationId, agent.id, { source: 'manual' })
      // 返回成功与新配置
      return { ok: true, agent }
    } catch (error) {
      // 异常转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '绑定智能体失败' }
    }
  })
}