/**
 * 自定义智能体配置 IPC（阶段 13）：
 * - agents:list / save / delete；
 * - 所有入口都校验登录态，并只用当前登录账号的 tenant_id + user_id 读写，禁止跨账号操作。
 */
import { app, ipcMain } from 'electron'
import type {
  AgentConfigInput,
  AgentConfigListResult,
  AgentConfigMutationResult
} from '@shared/models'
import { readSession } from '../auth/session-store'
import { openDatabase } from '../local-db/client'
import {
  createAgentConfig,
  deleteAgentConfig,
  getAgentConfig,
  listAgentConfigs,
  listOfficialAgentConfigs,
  updateAgentConfig
} from '../local-db/repositories'
// 阶段 27 修复：列表加载时把官方智能体只读副本同步到云端最新版本
import { syncAllOfficialAgentCopies } from '../official-agents/sync'

/** 取当前登录账号上下文（未登录返回 null）。 */
function currentContext(): {
  db: ReturnType<typeof openDatabase>
  scope: { tenantId: string; userId: string }
} | null {
  // 读取本地登录会话
  const session = readSession()
  // 未登录直接拒绝
  if (!session) return null
  // 打开当前租户本地库
  const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
  // 返回上下文
  return { db, scope: { tenantId: session.tenantId, userId: session.userId } }
}

/** 注册智能体配置相关 IPC。 */
export function registerAgentsIpc(): void {
  // 列出当前账号的全部自定义智能体
  ipcMain.handle('agents:list', async (): Promise<AgentConfigListResult> => {
    // 校验登录
    const ctx = currentContext()
    // 未登录返回空列表与可读提示
    if (!ctx) return { ok: false, message: '请先登录后再查看智能体', agents: [], officialAgents: [] }
    try {
      // 阶段 27 修复：用云端最新版本覆盖同步当前账号已有的官方只读副本（失败保留旧缓存）
      await syncAllOfficialAgentCopies(ctx.db, ctx.scope)
      // 按租户 + 用户查询：自定义列表与官方只读副本分开返回，渲染层按用途使用
      return {
        ok: true,
        agents: listAgentConfigs(ctx.db, ctx.scope),
        officialAgents: listOfficialAgentConfigs(ctx.db, ctx.scope)
      }
    } catch (err) {
      // 数据库异常转可读提示
      return {
        ok: false,
        message: err instanceof Error ? err.message : '读取智能体失败',
        agents: [],
        officialAgents: []
      }
    }
  })

  // 新建或更新智能体配置
  ipcMain.handle(
    'agents:save',
    (_event, payload?: AgentConfigInput): AgentConfigMutationResult => {
      // 校验登录
      const ctx = currentContext()
      // 未登录拒绝
      if (!ctx) return { ok: false, message: '请先登录后再保存智能体' }
      // 入参必须存在
      if (!payload || typeof payload !== 'object') return { ok: false, message: '缺少智能体配置' }
      try {
        // 带 ID 走更新，否则新建
        const id = typeof payload.id === 'string' ? payload.id.trim() : ''
        if (id) {
          // 更新前先确认配置归属当前账号
          const existing = getAgentConfig(ctx.db, ctx.scope, id)
          // 不存在或越权拒绝
          if (!existing) return { ok: false, message: '智能体不存在或无权修改' }
          // 执行更新
          const agent = updateAgentConfig(ctx.db, ctx.scope, id, payload)
          // 更新失败说明并发删除
          if (!agent) return { ok: false, message: '智能体不存在或无权修改' }
          // 返回更新结果
          return { ok: true, agent }
        }
        // 新建智能体
        const agent = createAgentConfig(ctx.db, ctx.scope, payload)
        // 返回新建结果
        return { ok: true, agent }
      } catch (err) {
        // 输入校验或数据库异常转可读提示
        return { ok: false, message: err instanceof Error ? err.message : '保存智能体失败' }
      }
    }
  )

  // 删除智能体配置（绑定该智能体的会话回到默认智能体）
  ipcMain.handle(
    'agents:delete',
    (_event, payload?: { id?: string }): AgentConfigMutationResult => {
      // 校验登录
      const ctx = currentContext()
      // 未登录拒绝
      if (!ctx) return { ok: false, message: '请先登录后再删除智能体' }
      // 参数校验
      const id = typeof payload?.id === 'string' ? payload.id.trim() : ''
      // 缺少 ID 拒绝
      if (!id) return { ok: false, message: '缺少智能体 ID' }
      try {
        // 按租户 + 用户删除并解绑会话
        const deleted = deleteAgentConfig(ctx.db, ctx.scope, id)
        // 没删到说明不存在或越权
        if (!deleted) return { ok: false, message: '智能体不存在或无权删除' }
        // 删除成功
        return { ok: true }
      } catch (err) {
        // 异常转可读提示
        return { ok: false, message: err instanceof Error ? err.message : '删除智能体失败' }
      }
    }
  )
}