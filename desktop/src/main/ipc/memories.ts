/**
 * 长期记忆 IPC（阶段 7 通用 Agent 增强；阶段 17B 记忆系统化升级）：
 * - memory:list / save / delete / clear / audits；
 * - 所有入口先校验登录状态，再按当前租户 + 用户读写本地库；
 * - 未登录返回可读错误与空列表，不暴露其他账号记忆。
 */
import { app, ipcMain } from 'electron'
import type { DatabaseSync } from 'node:sqlite'
import type { MemoryAuditListResult, MemoryItemView, MemoryListQuery, MemoryListResult } from '@shared/models'
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
import { readSession } from '../auth/session-store'
import { openDatabase } from '../local-db/client'
import {
  addMemoryDetailed,
  clearMemories,
  deleteMemory,
  listAllMemories,
  listMemoryAudits
} from '../local-db/repositories'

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

/** 注册长期记忆相关 IPC（memory:*）。 */
export function registerMemoryIpc(): void {
  // 列出当前账号记忆
  ipcMain.handle('memory:list', (_event, payload?: MemoryListQuery): MemoryListResult => {
    // 鉴权并拿库
    const ctx = requireUserDb()
    // 未登录返回空列表
    if (!ctx) return { ok: false, message: '请先登录后再查看记忆', items: [] }
    try {
      // 读取管理页全部记忆（默认包含历史状态，由前端筛选；可按项目筛选）
      const items = listAllMemories(ctx.db, { tenantId: ctx.tenantId, userId: ctx.userId }, {
        // 只返回活跃记忆标记
        activeOnly: payload?.activeOnly === true,
        // 项目筛选：不存在/为空表示全部，'account' 只查账号级
        projectId: typeof payload?.projectId === 'string' ? payload.projectId : undefined,
        // 单次上限来自集中配置
        limit: AGENT_RUNTIME_LIMITS.memoryListMaxLimit
      })
      // 返回结果
      return { ok: true, items }
    } catch (error) {
      // 查询失败转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '读取记忆失败', items: [] }
    }
  })

  // 新增一条账号级记忆（管理页手动添加）
  ipcMain.handle(
    'memory:save',
    (
      _event,
      payload: { content?: string; tags?: string[]; confidence?: number; importance?: number }
    ): MemoryListResult & { item?: MemoryItemView } => {
      // 鉴权并拿库
      const ctx = requireUserDb()
      // 未登录拒绝
      if (!ctx) return { ok: false, message: '请先登录后再保存记忆' }
      try {
        // 写入并返回详细动作结果（管理页手动添加固定为账号级与 manual 来源）
        const result = addMemoryDetailed(ctx.db, { tenantId: ctx.tenantId, userId: ctx.userId }, {
          content: String(payload?.content ?? ''),
          tags: Array.isArray(payload?.tags) ? payload.tags.map((tag) => String(tag)) : [],
          projectId: '',
          sourceKind: 'manual',
          confidence: payload?.confidence === undefined ? 0.8 : Number(payload.confidence),
          importance: payload?.importance === undefined ? 0.5 : Number(payload.importance),
          reason: '管理页手动添加'
        })
        // 根据动作给出反馈
        const message =
          result.action === 'superseded'
            ? `记忆已保存，并替代了 ${result.supersededIds.length} 条冲突的旧记忆`
            : result.action === 'updated'
              ? '记忆已保存，并合并到已有的近重复记忆'
              : result.action === 'duplicate'
                ? '记忆已存在，直接复用已有记录'
                : '记忆已保存'
        // 返回结果
        return { ok: true, item: result.item, message }
      } catch (error) {
        // 参数或写入失败转可读提示
        return { ok: false, message: error instanceof Error ? error.message : '保存记忆失败' }
      }
    }
  )

  // 删除一条记忆（仓储内部写删除审计）
  ipcMain.handle('memory:delete', (_event, id: string): MemoryListResult => {
    // 鉴权并拿库
    const ctx = requireUserDb()
    // 未登录拒绝
    if (!ctx) return { ok: false, message: '请先登录后再删除记忆' }
    // 强制同租户同用户删除
    const deleted = deleteMemory(ctx.db, { tenantId: ctx.tenantId, userId: ctx.userId }, String(id ?? ''))
    // 返回结果
    return deleted ? { ok: true, message: '记忆已删除' } : { ok: false, message: '记忆不存在或无权删除' }
  })

  // 清空当前账号全部记忆（含账号级与项目级）
  ipcMain.handle('memory:clear', (): MemoryListResult => {
    // 鉴权并拿库
    const ctx = requireUserDb()
    // 未登录拒绝
    if (!ctx) return { ok: false, message: '请先登录后再清空记忆' }
    try {
      // 清空并返回删除条数
      const removed = clearMemories(ctx.db, { tenantId: ctx.tenantId, userId: ctx.userId })
      // 返回结果
      return { ok: true, message: `已清空 ${removed} 条记忆`, items: [] }
    } catch (error) {
      // 清空失败转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '清空记忆失败' }
    }
  })

  // 列出最近写入审计（新增/更新/冲突替代/删除/清空）
  ipcMain.handle('memory:audits', (_event, limit?: number): MemoryAuditListResult => {
    // 鉴权并拿库
    const ctx = requireUserDb()
    // 未登录返回空列表
    if (!ctx) return { ok: false, message: '请先登录后再查看记忆写入记录', items: [] }
    try {
      // 读取最近审计
      const items = listMemoryAudits(
        ctx.db,
        { tenantId: ctx.tenantId, userId: ctx.userId },
        Number.isFinite(Number(limit)) ? Number(limit) : AGENT_RUNTIME_LIMITS.memoryDefaultAuditList
      )
      // 返回结果
      return { ok: true, items }
    } catch (error) {
      // 查询失败转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '读取记忆写入记录失败', items: [] }
    }
  })
}