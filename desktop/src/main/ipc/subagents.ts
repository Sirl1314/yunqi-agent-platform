/**
 * 自定义子 Agent 定义 IPC（阶段 16D）：
 * - subagents:list / save / delete；
 * - 所有入口都校验登录态，并只用当前登录账号的 tenant_id + user_id 读写，禁止跨账号操作。
 */
import { app, ipcMain } from 'electron'
import type {
  SubagentConfigInput,
  SubagentConfigListResult,
  SubagentConfigMutationResult
} from '@shared/models'
import { readSession } from '../auth/session-store'
import { openDatabase } from '../local-db/client'
import {
  createSubagentConfig,
  deleteSubagentConfig,
  getSubagentConfig,
  listSubagentConfigs,
  updateSubagentConfig
} from '../local-db/repositories'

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

/** 注册子 Agent 定义相关 IPC。 */
export function registerSubagentsIpc(): void {
  // 列出当前账号的全部子 Agent 定义
  ipcMain.handle('subagents:list', (): SubagentConfigListResult => {
    // 校验登录
    const ctx = currentContext()
    // 未登录返回空列表与可读提示
    if (!ctx) return { ok: false, message: '请先登录后再查看子 Agent 定义', subagents: [] }
    try {
      // 按租户 + 用户查询
      return { ok: true, subagents: listSubagentConfigs(ctx.db, ctx.scope) }
    } catch (err) {
      // 数据库异常转可读提示
      return { ok: false, message: err instanceof Error ? err.message : '读取子 Agent 定义失败', subagents: [] }
    }
  })

  // 新建或更新子 Agent 定义
  ipcMain.handle(
    'subagents:save',
    (_event, payload?: SubagentConfigInput): SubagentConfigMutationResult => {
      // 校验登录
      const ctx = currentContext()
      // 未登录拒绝
      if (!ctx) return { ok: false, message: '请先登录后再保存子 Agent 定义' }
      // 入参必须存在
      if (!payload || typeof payload !== 'object') return { ok: false, message: '缺少子 Agent 配置' }
      try {
        // 带 ID 走更新，否则新建
        const id = typeof payload.id === 'string' ? payload.id.trim() : ''
        if (id) {
          // 更新前先确认配置归属当前账号
          const existing = getSubagentConfig(ctx.db, ctx.scope, id)
          // 不存在或越权拒绝
          if (!existing) return { ok: false, message: '子 Agent 定义不存在或无权修改' }
          // 执行更新
          const subagent = updateSubagentConfig(ctx.db, ctx.scope, id, payload)
          // 更新失败说明并发删除
          if (!subagent) return { ok: false, message: '子 Agent 定义不存在或无权修改' }
          // 返回更新结果
          return { ok: true, subagent }
        }
        // 新建定义
        const subagent = createSubagentConfig(ctx.db, ctx.scope, payload)
        // 返回新建结果
        return { ok: true, subagent }
      } catch (err) {
        // 输入校验或数据库异常转可读提示
        return { ok: false, message: err instanceof Error ? err.message : '保存子 Agent 定义失败' }
      }
    }
  )

  // 删除子 Agent 定义
  ipcMain.handle(
    'subagents:delete',
    (_event, payload?: { id?: string }): SubagentConfigMutationResult => {
      // 校验登录
      const ctx = currentContext()
      // 未登录拒绝
      if (!ctx) return { ok: false, message: '请先登录后再删除子 Agent 定义' }
      // 参数校验
      const id = typeof payload?.id === 'string' ? payload.id.trim() : ''
      // 缺少 ID 拒绝
      if (!id) return { ok: false, message: '缺少子 Agent 定义 ID' }
      try {
        // 按租户 + 用户删除
        const deleted = deleteSubagentConfig(ctx.db, ctx.scope, id)
        // 没删到说明不存在或越权
        if (!deleted) return { ok: false, message: '子 Agent 定义不存在或无权删除' }
        // 删除成功
        return { ok: true }
      } catch (err) {
        // 异常转可读提示
        return { ok: false, message: err instanceof Error ? err.message : '删除子 Agent 定义失败' }
      }
    }
  )
}