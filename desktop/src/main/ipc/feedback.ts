/**
 * 阶段 40：助手回答用户反馈 IPC（👍/👎 + 原因标签）。
 * - 所有登录用户都可评价自己的助手回答，入口强制登录校验；
 * - 校验消息归属当前租户与当前账号，防止跨账号/跨会话伪造反馈；
 * - 评价类型、原因列表与备注长度全部来自共享契约，不在 IPC 内硬编码。
 */
import { app, ipcMain } from 'electron'
import { readSession, type Session } from '../auth/session-store'
import { syncSessionName } from './auth'
import { openDatabase } from '../local-db/client'
import {
  listMessageFeedback,
  saveMessageFeedback
} from '../local-db/repositories/agent-quality'
import { isMessageFeedbackRating } from '../../shared/agent-quality'

/** 读取并补齐当前登录会话（旧会话缺权限点时同步云端资料）。 */
async function requireFeedbackSession(): Promise<{ session: Session } | { message: string }> {
  // 读本地登录会话
  let session = readSession()
  // 未登录直接拒绝
  if (!session) return { message: '请先登录后再提交反馈' }
  // 旧会话缺少权限点信息时同步云端资料（与新登录会话同源）
  if (!Array.isArray(session.permissions) || session.permissions.length === 0) {
    // 同步最新账号资料
    session = await syncSessionName(session)
  }
  // 返回通过校验的会话
  return { session }
}

/** 校验消息归属当前账号：返回 true 表示可以操作。 */
function isOwnedAssistantMessage(
  db: ReturnType<typeof openDatabase>,
  scope: { tenantId: string; userId: string },
  messageId: string,
  conversationId: string
): boolean {
  try {
    // 按租户 + 账号 + 会话 + 消息 ID 查询
    const row = db
      .prepare(
        `SELECT role FROM messages
         WHERE id = ? AND conversation_id = ? AND tenant_id = ? AND user_id = ?`
      )
      .get(messageId, conversationId, scope.tenantId, scope.userId) as { role?: string } | undefined
    // 必须是助手消息才允许评价
    return Boolean(row && row.role === 'assistant')
  } catch {
    // 查询异常视为无权操作
    return false
  }
}

/** 注册反馈 IPC。 */
export function registerFeedbackIpc(): void {
  // 保存或撤销一条助手回答反馈
  ipcMain.handle(
    'feedback:set',
    async (
      _event,
      payload: { messageId?: unknown; conversationId?: unknown; rating?: unknown; reasons?: unknown; note?: unknown }
    ) => {
      // 登录校验
      const guard = await requireFeedbackSession()
      // 未通过返回可读原因
      if ('message' in guard) return { ok: false, message: guard.message }
      // 取出会话
      const session = guard.session
      // 归一化入参
      const messageId = typeof payload?.messageId === 'string' ? payload.messageId.trim() : ''
      const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : ''
      const rating = payload?.rating
      // 校验必填字段
      if (!messageId || !conversationId) return { ok: false, message: '缺少消息或会话标识' }
      // 校验评价枚举
      if (!isMessageFeedbackRating(rating)) return { ok: false, message: '不支持的反馈类型' }
      try {
        // 打开当前租户本地库
        const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
        // 作用域
        const scope = { tenantId: session.tenantId, userId: session.userId }
        // 校验消息归属当前账号
        if (!isOwnedAssistantMessage(db, scope, messageId, conversationId)) {
          return { ok: false, message: '未找到可评价的回答' }
        }
        // 写入或撤销反馈
        return saveMessageFeedback(db, scope, {
          messageId,
          conversationId,
          rating,
          reasons: payload?.reasons,
          note: payload?.note
        })
      } catch (error) {
        // 异常返回可读原因
        return { ok: false, message: error instanceof Error ? error.message : '保存反馈失败' }
      }
    }
  )

  // 读取指定会话下当前账号的反馈（界面回显）
  ipcMain.handle('feedback:list', async (_event, payload: { conversationId?: unknown }) => {
    // 登录校验
    const guard = await requireFeedbackSession()
    // 未通过返回空列表
    if ('message' in guard) return { ok: false, message: guard.message, feedback: [] }
    // 取出会话
    const session = guard.session
    // 归一化会话 ID
    const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : ''
    // 缺少会话 ID 直接返回空
    if (!conversationId) return { ok: true, feedback: [] }
    try {
      // 打开当前租户本地库
      const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
      // 查询当前账号反馈（仓储内部强制 tenant_id + user_id 过滤）
      const feedback = listMessageFeedback(db, { tenantId: session.tenantId, userId: session.userId }, conversationId)
      // 返回列表
      return { ok: true, feedback }
    } catch (error) {
      // 异常返回可读原因与空列表
      return { ok: false, message: error instanceof Error ? error.message : '读取反馈失败', feedback: [] }
    }
  })
}