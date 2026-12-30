/**
 * 工具细粒度权限规则 IPC（阶段 7 通用 Agent 增强）：
 * - permissionRules:list / save / delete；
 * - 规则按当前登录租户 + 用户隔离，未登录返回可读错误；
 * - 供设置页查看、添加与删除「始终允许/始终拒绝」工具规则。
 */
import { app, ipcMain } from 'electron'
import type { DatabaseSync } from 'node:sqlite'
import type { PermissionRuleListResult } from '@shared/models'
import { readSession } from '../auth/session-store'
import { openDatabase } from '../local-db/client'
import { addPermissionRule, deletePermissionRule, listPermissionRules } from '../local-db/repositories'

/** 鉴权并打开当前租户本地库；未登录返回 null。 */
function requireUserDb(): { db: DatabaseSync; tenantId: string; userId: string } | null {
  // 读本地登录会话
  const session = readSession()
  // 未登录直接拒绝
  if (!session) return null
  // 打开当前租户本地库
  const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
  // 返回库与账号身份
  return { db, tenantId: session.tenantId, userId: session.userId }
}

/** 注册权限规则相关 IPC（permissionRules:*）。 */
export function registerPermissionRulesIpc(): void {
  // 列出当前账号全部规则
  ipcMain.handle('permissionRules:list', (): PermissionRuleListResult => {
    // 鉴权并拿库
    const ctx = requireUserDb()
    // 未登录返回空列表
    if (!ctx) return { ok: false, message: '请先登录后再查看权限规则', rules: [] }
    try {
      // 按租户 + 用户读取
      const rules = listPermissionRules(ctx.db, { tenantId: ctx.tenantId, userId: ctx.userId })
      // 返回结果
      return { ok: true, rules }
    } catch (error) {
      // 查询失败转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '读取权限规则失败', rules: [] }
    }
  })

  // 新增或更新一条规则
  ipcMain.handle(
    'permissionRules:save',
    (_event, payload: { toolName?: string; pattern?: string; decision?: 'allow' | 'deny' }): PermissionRuleListResult => {
      // 鉴权并拿库
      const ctx = requireUserDb()
      // 未登录拒绝
      if (!ctx) return { ok: false, message: '请先登录后再保存权限规则' }
      try {
        // 写入或更新规则
        const rule = addPermissionRule(ctx.db, { tenantId: ctx.tenantId, userId: ctx.userId }, {
          toolName: String(payload?.toolName ?? ''),
          pattern: String(payload?.pattern ?? ''),
          decision: payload?.decision === 'deny' ? 'deny' : 'allow'
        })
        // 重新读取完整列表返回，便于界面刷新
        const rules = listPermissionRules(ctx.db, { tenantId: ctx.tenantId, userId: ctx.userId })
        // 返回结果
        return { ok: true, rules, message: `已保存规则：${rule.toolName}${rule.pattern ? `（${rule.pattern}）` : ''}` }
      } catch (error) {
        // 保存失败转可读提示
        return { ok: false, message: error instanceof Error ? error.message : '保存权限规则失败' }
      }
    }
  )

  // 删除一条规则
  ipcMain.handle('permissionRules:delete', (_event, id: string): PermissionRuleListResult => {
    // 鉴权并拿库
    const ctx = requireUserDb()
    // 未登录拒绝
    if (!ctx) return { ok: false, message: '请先登录后再删除权限规则' }
    // 强制同租户同用户删除
    const deleted = deletePermissionRule(ctx.db, { tenantId: ctx.tenantId, userId: ctx.userId }, String(id ?? ''))
    // 删除失败直接返回
    if (!deleted) return { ok: false, message: '规则不存在或无权删除' }
    // 删除成功返回最新列表
    const rules = listPermissionRules(ctx.db, { tenantId: ctx.tenantId, userId: ctx.userId })
    // 返回结果
    return { ok: true, rules, message: '规则已删除' }
  })
}