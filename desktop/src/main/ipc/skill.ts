/**
 * Skill 包 IPC：列表、文件夹/ZIP 导入、启停、查看说明、删除。
 * 所有 handler 入口都校验登录态，并按 tenant_id + user_id 隔离数据。
 */
import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { join } from 'node:path'
import type { SkillDetailView, SkillImportResult, SkillPackageView } from '@shared/models'
import { readSession } from '../auth/session-store'
import { openDatabase } from '../local-db/client'
import {
  addMarketAudit,
  deleteSkillPackage,
  getSkillPackage,
  listSkillPackages,
  toggleSkillPackage
} from '../local-db/repositories'
import { loadSkill } from '../agent/skills/loader'
import {
  importSkillFromDirectory,
  importSkillFromZip,
  removeManagedSkillDir
} from '../agent/skills/importer'
import { toSkillPackageView } from '../local-db/repositories/skill-packages'
import { cleanupRemovedOfficialInstalls } from '../market/official-cleanup'

/** 读取当前登录账号作用域，未登录返回 null。 */
function currentScope(): { tenantId: string; userId: string } | null {
  // 读取本地登录会话
  const session = readSession()
  // 未登录返回空
  if (!session) return null
  // 返回租户与用户
  return { tenantId: session.tenantId, userId: session.userId }
}

/** 打开当前登录租户的本地库。 */
function currentContext(): {
  db: ReturnType<typeof openDatabase>
  scope: { tenantId: string; userId: string }
} | null {
  // 取作用域
  const scope = currentScope()
  // 未登录返回 null
  if (!scope) return null
  // 打开对应租户本地库
  const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: scope.tenantId })
  // 返回上下文
  return { db, scope }
}

/** 取当前聚焦窗口作为原生对话框父窗口。 */
function getParentWindow(): BrowserWindow | undefined {
  // 取聚焦窗口
  const focused = BrowserWindow.getFocusedWindow()
  // 存在则返回
  return focused ?? BrowserWindow.getAllWindows()[0]
}

/** 注册 Skill 相关 IPC。 */
export function registerSkillIpc(): void {
  // 列出当前账号的 Skill 包
  ipcMain.handle('skill:list', async (): Promise<SkillPackageView[]> => {
    // 校验登录
    const ctx = currentContext()
    if (!ctx) return []
    // 自动清理云端已删除官方条目的本机 Skill 副本（云端异常时静默跳过，不阻断列表）
    await cleanupRemovedOfficialInstalls(ctx.db, ctx.scope, app.getPath('userData'))
    // 查询并转视图
    return listSkillPackages(ctx.db, ctx.scope).map(toSkillPackageView)
  })

  // 从文件夹导入 Skill（社区来源默认关闭）
  ipcMain.handle('skill:importFolder', async (): Promise<SkillImportResult> => {
    // 校验登录
    const ctx = currentContext()
    if (!ctx) return { ok: false, message: '请先登录' }
    // 弹出目录选择框
    const parent = getParentWindow()
    const result = parent
      ? await dialog.showOpenDialog(parent, { title: '选择 Skill 文件夹', properties: ['openDirectory'] })
      : await dialog.showOpenDialog({ title: '选择 Skill 文件夹', properties: ['openDirectory'] })
    // 取消选择
    if (result.canceled || result.filePaths.length === 0) return { ok: false, message: '已取消选择' }
    // 导入文件夹
    return importSkillFromDirectory(
      ctx.db,
      ctx.scope,
      app.getPath('userData'),
      result.filePaths[0],
      { trustLevel: 'community', source: 'local-folder', enabled: false }
    )
  })

  // 从 ZIP 导入 Skill（社区来源默认关闭）
  ipcMain.handle('skill:importZip', async (): Promise<SkillImportResult> => {
    // 校验登录
    const ctx = currentContext()
    if (!ctx) return { ok: false, message: '请先登录' }
    // 弹出 ZIP 文件选择框
    const parent = getParentWindow()
    const options: Electron.OpenDialogOptions = {
      title: '选择 Skill 压缩包',
      properties: ['openFile'],
      filters: [{ name: 'Skill ZIP 包', extensions: ['zip'] }]
    }
    const result = parent
      ? await dialog.showOpenDialog(parent, options)
      : await dialog.showOpenDialog(options)
    // 取消选择
    if (result.canceled || result.filePaths.length === 0) return { ok: false, message: '已取消选择' }
    // 导入 ZIP
    return importSkillFromZip(ctx.db, ctx.scope, app.getPath('userData'), result.filePaths[0], {
      trustLevel: 'community',
      source: 'local-zip',
      enabled: false
    })
  })

  // 启停 Skill
  ipcMain.handle('skill:toggle', (_event, payload: unknown): { ok: boolean; message?: string } => {
    // 校验登录
    const ctx = currentContext()
    if (!ctx) return { ok: false, message: '请先登录' }
    // 解析参数
    const data = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
    // 记录 ID
    const id = typeof data.id === 'string' ? data.id : ''
    // 是否启用
    const enabled = data.enabled === true
    // 是否已确认社区来源权限预览
    const confirmed = data.confirmed === true
    // 参数校验
    if (!id) return { ok: false, message: '缺少 Skill ID' }
    // 先查原记录，用于社区来源启用确认与审计
    const existing = getSkillPackage(ctx.db, { ...ctx.scope, id })
    // 不存在或越权
    if (!existing) return { ok: false, message: 'Skill 不存在或无权限' }
    // 社区来源启用前必须确认权限预览
    if (enabled && existing.trustLevel === 'community' && !confirmed) {
      return { ok: false, message: '社区来源需先确认权限预览后再启用' }
    }
    // 更新并返回结果
    const ok = toggleSkillPackage(ctx.db, { ...ctx.scope, id }, enabled)
    // 更新失败
    if (!ok) return { ok: false, message: 'Skill 不存在或无权限' }
    // 记录启停审计
    addMarketAudit(ctx.db, ctx.scope, {
      itemType: 'skill',
      itemId: existing.id,
      name: existing.name,
      version: existing.version ?? '',
      source: existing.source ?? 'manual',
      trustLevel: existing.trustLevel ?? 'community',
      action: enabled ? 'enable' : 'disable',
      decision: enabled && existing.trustLevel === 'community' ? 'confirmed' : 'allowed',
      detail: enabled ? '手动启用 Skill 包' : '手动停用 Skill 包'
    })
    // 返回成功
    return { ok: true }
  })

  // 读取 Skill 详情（含 SKILL.md 正文）
  ipcMain.handle('skill:get', async (_event, payload: unknown): Promise<SkillDetailView | null> => {
    // 校验登录
    const ctx = currentContext()
    if (!ctx) return null
    // 解析 ID
    const id = typeof payload === 'string' ? payload : String((payload as { id?: string })?.id ?? '')
    // 查归属记录
    const record = getSkillPackage(ctx.db, { ...ctx.scope, id })
    // 不存在或越权返回 null
    if (!record) return null
    // 加载 SKILL.md
    try {
      const loaded = await loadSkill(record.dirPath)
      // 返回详情
      return {
        skill: toSkillPackageView(record),
        content: loaded.contentMd,
        manifest: record.manifest
      }
    } catch (error) {
      // 记录加载失败原因，便于排查目录损坏或权限问题
      console.error('[skill:get] 读取 Skill 失败:', error)
      // 目录损坏或文件被删返回 null
      return null
    }
  })

  // 删除 Skill 包与受管目录
  ipcMain.handle('skill:remove', async (_event, payload: unknown): Promise<{ ok: boolean; message?: string }> => {
    // 校验登录
    const ctx = currentContext()
    if (!ctx) return { ok: false, message: '请先登录' }
    // 解析 ID
    const id = typeof payload === 'string' ? payload : String((payload as { id?: string })?.id ?? '')
    // 参数校验
    if (!id) return { ok: false, message: '缺少 Skill ID' }
    // 删除记录并拿到被删记录
    const removed = deleteSkillPackage(ctx.db, { ...ctx.scope, id })
    // 不存在或越权
    if (!removed) return { ok: false, message: 'Skill 不存在或无权限' }
    // 只删除账号 skills 根目录内的目录
    await removeManagedSkillDir(app.getPath('userData'), ctx.scope, removed.dirPath)
    // 记录删除审计
    addMarketAudit(ctx.db, ctx.scope, {
      itemType: 'skill',
      itemId: removed.id,
      name: removed.name,
      version: removed.version ?? '',
      source: removed.source ?? 'manual',
      trustLevel: removed.trustLevel ?? 'community',
      action: 'remove',
      decision: 'allowed',
      detail: '删除 Skill 包'
    })
    // 返回成功
    return { ok: true }
  })
}
