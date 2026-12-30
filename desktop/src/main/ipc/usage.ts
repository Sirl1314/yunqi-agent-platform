import { app, ipcMain } from 'electron'
import { readSession } from '../auth/session-store'
import { ensureValidSession } from './auth'
// 阶段 32 修复：统一用会话型客户端（动态令牌 + 401 自动续期重试一次）
import { createSessionCloudClient } from '../cloud-client/session-client'
import { openDatabase } from '../local-db/client'
import {
  listPendingUsageLogs,
  markUsageLogReported
} from '../local-db/repositories'
// 阶段 21T：平台额度汇总类型放到共享层，主进程、preload 类型、渲染层 Store 共用同一份结构
import type { PlatformUsageSummary } from '../../shared/models'

/**
 * 归档历史遗留的本地 pending 用量记录：只更新本地 reported 标记，不再上报云端扣平台额度。
 * 背景：旧版本把 BYOK 自有 Key 直连调用也当 pending 上报，污染了平台试用 Token 账本；
 * 现在平台账本只统计 cloud-gateway，遗留 pending 直接本地归档，避免下次查询余额时又补报。
 */
export async function flushPendingUsage(
  db: import('node:sqlite').DatabaseSync,
  tenantId: string,
  userId: string
): Promise<number> {
  // 取当前账号的历史待上报队列（按设计这些记录全部来自 BYOK 直连，云端网关此前就标记 reported=true）
  const pending = listPendingUsageLogs(db, tenantId, userId)
  // 逐条只做本地归档，不发起任何云端请求
  for (const record of pending) {
    // 标记为已归档/已上报，使其退出 pending 队列
    markUsageLogReported(db, tenantId, userId, record.id)
  }
  // 返回本次归档的条数，便于调用方知道清理了多少遗留记录
  return pending.length
}

/** 查询云端额度余额，先归档历史遗留 pending 记录，保证平台 Token 账本只反映云端网关调用。 */
async function buildUsageSummary(): Promise<PlatformUsageSummary> {
  // 读本地会话；未登录不查云端
  const local = readSession()
  // 未登录直接返回
  if (!local) return { ok: false, message: '请先登录' }
  // 确保令牌有效
  const session = await ensureValidSession()
  // 令牌失效被清掉就提示重新登录
  if (!session) return { ok: false, message: '登录已失效，请重新登录' }
  // 打开当前租户本地库
  const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
  // 归档历史遗留的 BYOK pending 记录，失败不阻塞余额查询
  try {
    // 只更新本地状态，不上报云端
    await flushPendingUsage(db, session.tenantId, session.userId)
  } catch {
    // 归档异常忽略，避免影响余额展示
  }
  // 剩余待归档条数（正常应为 0）
  const pendingCount = listPendingUsageLogs(db, session.tenantId, session.userId).length
  try {
    // 带令牌查云端余额（令牌无效时自动续期重试一次）
    const client = createSessionCloudClient()
    // 调云端 /usage/balance，返回的是平台云端网关试用 Token 账本
    const balance = await client.getUsageBalance()
    // 返回余额与待归档条数
    return {
      ok: true,
      balance: balance.balance,
      granted: balance.granted,
      consumed: balance.consumed,
      pending: pendingCount
    }
  } catch (err) {
    // 云端不可达时返回可读提示，界面保留占位文案
    return {
      ok: false,
      message: err instanceof Error ? err.message : '查询额度失败',
      pending: pendingCount
    }
  }
}

/** 注册用量相关 IPC：额度汇总与历史 pending 归档。 */
export function registerUsageIpc(): void {
  // 查询额度汇总（登录后可用）
  ipcMain.handle('usage:summary', async (): Promise<PlatformUsageSummary> => {
    // 统一走鉴权 + 归档遗留 pending + 查余额流程
    return buildUsageSummary()
  })

  // 手动归档本地遗留 pending 用量，返回归档条数与剩余待处理条数
  ipcMain.handle('usage:flush', async () => {
    // 读当前会话
    const session = await ensureValidSession()
    // 未登录不能操作
    if (!session) return { ok: false, message: '请先登录', reported: 0 }
    // 打开当前租户库
    const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
    // 归档并计数（只改本地状态，不上报云端）
    const archived = await flushPendingUsage(db, session.tenantId, session.userId)
    // 剩余条数
    const pending = listPendingUsageLogs(db, session.tenantId, session.userId).length
    // 返回结果
    return { ok: true, reported: archived, pending }
  })
}