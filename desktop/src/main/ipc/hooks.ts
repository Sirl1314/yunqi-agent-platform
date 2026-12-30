/**
 * 生命周期 Hooks IPC（阶段 16C）：
 * - hooks:list / hooks:save / hooks:delete；
 * - 每个入口先校验登录，读取与写入均强制按 tenant_id + user_id 隔离；
 * - 列表同时返回用户配置与 Skill 插件声明的 Hook，插件项只读并展示未生效原因。
 */
import { app, ipcMain } from 'electron'
import type { HookConfigInput, HookListResult } from '@shared/models'
import { readSession } from '../auth/session-store'
import { openDatabase } from '../local-db/client'
import { deleteUserHook, saveUserHook } from '../local-db/repositories'
import { loadHookCatalog } from '../agent/hook-engine'

/** 鉴权并打开当前租户本地库；未登录返回 null。 */
function requireUserDb(): {
  db: ReturnType<typeof openDatabase>
  scope: { tenantId: string; userId: string }
} | null {
  // 读取本地登录会话
  const session = readSession()
  // 未登录直接拒绝
  if (!session) return null
  // 打开当前租户本地库
  const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
  // 返回库与账号作用域
  return { db, scope: { tenantId: session.tenantId, userId: session.userId } }
}

/** 读取当前账号完整 Hook 清单供界面展示。 */
function buildListResult(db: ReturnType<typeof openDatabase>, scope: { tenantId: string; userId: string }): HookListResult {
  // 加载用户 + 插件 Hook 视图
  const catalog = loadHookCatalog(db, scope)
  // 返回成功列表
  return { ok: true, hooks: catalog.views }
}

/** 注册生命周期 Hooks 相关 IPC（hooks:*）。 */
export function registerHooksIpc(): void {
  // 列出当前账号全部 Hook
  ipcMain.handle('hooks:list', (): HookListResult => {
    // 鉴权并拿库
    const ctx = requireUserDb()
    // 未登录返回可读错误与空列表
    if (!ctx) return { ok: false, message: '请先登录后再查看生命周期 Hooks', hooks: [] }
    try {
      // 读取并返回清单
      return buildListResult(ctx.db, ctx.scope)
    } catch (error) {
      // 查询失败转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '读取生命周期 Hooks 失败', hooks: [] }
    }
  })

  // 新增或更新一条用户 Hook
  ipcMain.handle('hooks:save', (_event, payload: HookConfigInput): HookListResult => {
    // 鉴权并拿库
    const ctx = requireUserDb()
    // 未登录拒绝
    if (!ctx) return { ok: false, message: '请先登录后再保存生命周期 Hook', hooks: [] }
    try {
      // 插件声明的 Hook 是只读项，禁止通过用户接口改写
      if (typeof payload?.id === 'string' && payload.id.startsWith('skill:')) {
        return { ok: false, message: '插件声明的 Hook 为只读项，请在插件 manifest 中维护', hooks: loadHookCatalog(ctx.db, ctx.scope).views }
      }
      // 写入或更新用户 Hook
      const saved = saveUserHook(ctx.db, ctx.scope, payload ?? { name: '', event: 'PreToolUse', command: '' })
      // 返回最新完整清单
      return {
        ok: true,
        message: `已保存 Hook：${saved.name}`,
        hooks: loadHookCatalog(ctx.db, ctx.scope).views
      }
    } catch (error) {
      // 保存失败时尝试读取最新列表，读取失败则返回空列表，避免异常继续上抛
      let hooks: HookListResult['hooks'] = []
      try {
        hooks = loadHookCatalog(ctx.db, ctx.scope).views
      } catch {
        hooks = []
      }
      // 返回可读错误与当前列表
      return {
        ok: false,
        message: error instanceof Error ? error.message : '保存生命周期 Hook 失败',
        hooks
      }
    }
  })

  // 删除一条用户 Hook
  ipcMain.handle('hooks:delete', (_event, id: string): HookListResult => {
    // 鉴权并拿库
    const ctx = requireUserDb()
    // 未登录拒绝
    if (!ctx) return { ok: false, message: '请先登录后再删除生命周期 Hook', hooks: [] }
    try {
      // 插件 Hook 不允许删除
      if (typeof id === 'string' && id.startsWith('skill:')) {
        return { ok: false, message: '插件声明的 Hook 为只读项，无法删除', hooks: loadHookCatalog(ctx.db, ctx.scope).views }
      }
      // 强制同租户同用户删除
      const deleted = deleteUserHook(ctx.db, ctx.scope, String(id ?? ''))
      // 删除失败返回提示
      if (!deleted) return { ok: false, message: 'Hook 不存在或无权删除', hooks: loadHookCatalog(ctx.db, ctx.scope).views }
      // 删除成功返回最新清单
      return { ok: true, message: 'Hook 已删除', hooks: loadHookCatalog(ctx.db, ctx.scope).views }
    } catch (error) {
      // 删除失败时尝试读取最新列表，读取失败则返回空列表
      let hooks: HookListResult['hooks'] = []
      try {
        hooks = loadHookCatalog(ctx.db, ctx.scope).views
      } catch {
        hooks = []
      }
      // 返回可读错误与当前列表
      return {
        ok: false,
        message: error instanceof Error ? error.message : '删除生命周期 Hook 失败',
        hooks
      }
    }
  })
}