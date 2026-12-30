/**
 * 会话工作区 IPC 公共上下文解析（阶段 18D 抽取，单一事实来源）。
 * 统一完成：登录校验 → 会话归属校验（tenant_id + user_id）→ 解析/初始化会话工作区目录。
 * 任务产物、文件修改、房产复核等按会话工作区读写数据的 IPC 必须共用本函数，禁止各自复制鉴权逻辑。
 */
import { app } from 'electron'
import { readSession } from '../auth/session-store'
import { openDatabase } from '../local-db/client'
import { getConversation } from '../local-db/repositories'
import { ensureConversationWorkspace } from '../agent/workspace/service'

/** 会话工作区解析结果。 */
export interface ConversationWorkspaceContext {
  /** 失败原因（成功时为空）。 */
  error?: string
  /** 已校验归属的工作区根目录。 */
  root?: string
  /** 当前登录租户 ID。 */
  tenantId?: string
  /** 当前登录用户 ID。 */
  userId?: string
  /** 当前租户本地库连接。 */
  db?: ReturnType<typeof openDatabase>
}

/** 校验登录与会话归属，并返回当前会话工作区上下文。 */
export function resolveConversationWorkspace(conversationId: string, unauthenticatedMessage = '请先登录'): ConversationWorkspaceContext {
  // 读取登录会话
  const session = readSession()
  // 未登录拒绝
  if (!session) return { error: unauthenticatedMessage }
  // 会话 ID 去空白
  const id = (conversationId || '').trim()
  // 缺少会话 ID 拒绝
  if (!id) return { error: '缺少会话 ID' }
  // 打开当前租户本地库
  const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
  // 校验会话归属（仓储层强制 tenant_id + user_id）
  const conversation = getConversation(db, session.tenantId, session.userId, id)
  // 不属于当前用户拒绝
  if (!conversation) return { error: '会话不存在或无权访问' }
  // 取会话工作区目录（不存在会自动创建默认目录）
  try {
    // 解析工作区根目录
    const root = ensureConversationWorkspace(db, app.getPath('userData'), {
      tenantId: session.tenantId,
      userId: session.userId,
      conversationId: id
    })
    // 返回完整上下文
    return { root, tenantId: session.tenantId, userId: session.userId, db }
  } catch (error) {
    // 初始化失败返回可读原因
    return { error: error instanceof Error ? error.message : '读取会话工作区失败' }
  }
}