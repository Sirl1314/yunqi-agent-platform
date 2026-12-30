/**
 * 文件修改历史 IPC（阶段 14B）：
 * - fileHistory:list 列出当前会话的内置文件工具修改记录与 diff；
 * - fileHistory:revert 回滚指定记录到修改前内容。
 * 入口统一校验登录会话与会话归属，并按 tenant_id + user_id + conversation_id 读取历史目录。
 */
import { app, ipcMain } from 'electron'
import { join } from 'node:path'
import { readSession } from '../auth/session-store'
import { openDatabase } from '../local-db/client'
import { getConversation } from '../local-db/repositories'
import { ensureConversationWorkspace } from '../agent/workspace/service'
import { FileHistoryStore } from '../agent/file-history'
import type { FileChangeView } from '@shared/models'

/** 通过鉴权后的历史操作上下文。 */
interface HistoryContext {
  // 当前会话历史存储
  store: FileHistoryStore
  // 当前会话工作区根目录
  workspaceRoot: string
}

/** 校验登录与会话归属并返回历史存储；失败时返回可直接展示的错误。 */
function requireHistoryContext(payload?: { conversationId?: string }): { ok: true; ctx: HistoryContext } | { ok: false; message: string; changes?: FileChangeView[] } {
  // 读当前登录会话
  const session = readSession()
  // 未登录拒绝
  if (!session) return { ok: false, message: '请先登录后再查看文件修改记录' }
  // 取会话 ID
  const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : ''
  // 缺少会话 ID
  if (!conversationId) return { ok: false, message: '缺少会话 ID' }
  try {
    // 打开当前租户本地库
    const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
    // 校验会话归属（仓储层强制租户 + 用户隔离）
    const owned = getConversation(db, session.tenantId, session.userId, conversationId)
    // 会话不存在或越权
    if (!owned) return { ok: false, message: '会话不存在或无权访问' }
    // 确保工作区目录存在并拿到路径
    const workspaceRoot = ensureConversationWorkspace(db, app.getPath('userData'), {
      tenantId: session.tenantId,
      userId: session.userId,
      conversationId
    })
    // 历史目录按租户 / 用户 / 会话隔离
    const baseDir = join(app.getPath('userData'), 'tenants', session.tenantId, 'users', session.userId, 'file-history')
    // 返回上下文
    return { ok: true, ctx: { store: new FileHistoryStore(baseDir, conversationId), workspaceRoot } }
  } catch (error) {
    // 异常转可读错误
    return { ok: false, message: error instanceof Error ? error.message : '读取文件修改记录失败' }
  }
}

/** 注册文件历史相关 IPC（fileHistory:*）。 */
export function registerFileHistoryIpc(): void {
  // 列出当前会话的文件修改与 diff
  ipcMain.handle('fileHistory:list', (_event, payload?: { conversationId?: string }) => {
    // 鉴权
    const result = requireHistoryContext(payload)
    // 鉴权失败返回空列表与原因
    if (!result.ok) return { ok: false, message: result.message, changes: [] as FileChangeView[] }
    // 返回变更列表
    return { ok: true, changes: result.ctx.store.list() }
  })

  // 回滚指定文件变更
  ipcMain.handle('fileHistory:revert', (_event, payload?: { conversationId?: string; id?: string }) => {
    // 鉴权
    const result = requireHistoryContext(payload)
    // 鉴权失败直接返回
    if (!result.ok) return { ok: false, message: result.message }
    // 取记录 ID
    const id = typeof payload?.id === 'string' ? payload.id.trim() : ''
    // 缺少 ID 拒绝
    if (!id) return { ok: false, message: '缺少文件修改记录 ID' }
    // 执行回滚（内部校验工作区一致与文件未被后续修改）
    const reverted = result.ctx.store.revert(id, result.ctx.workspaceRoot)
    // 返回回滚结果与最新列表
    return { ...reverted, changes: result.ctx.store.list() }
  })
}