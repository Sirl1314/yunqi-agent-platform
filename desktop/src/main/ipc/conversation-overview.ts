/**
 * 阶段 32：对话摘要（概览）IPC。
 * - conversation:overview：一次请求聚合当前会话的相关记忆、产物、资源、后台任务与任务规划；
 * - conversation:stopBackgroundShell：从摘要面板停止当前工作区仍在运行的后台命令会话；
 * - 所有入口先走 resolveConversationWorkspace 完成登录校验、会话归属校验与工作区解析。
 */
import { ipcMain } from 'electron'
import type { ConversationOverviewResult } from '@shared/models'
import { resolveConversationWorkspace } from './conversation-workspace'
import { buildConversationOverview } from '../agent/conversation-overview'
import { backgroundShellManager } from '../agent/tools/background-shell'

/** 构造失败/空数据的对话摘要结果，保证前端拿到的字段结构稳定。 */
function emptyOverview(conversationId: string, message?: string): ConversationOverviewResult {
  // 返回稳定空结构
  return {
    ok: false,
    ...(message ? { message } : {}),
    conversationId,
    memories: [],
    artifacts: [],
    resources: [],
    backgroundSubagents: [],
    backgroundShells: [],
    plan: null
  }
}

/** 注册对话摘要相关 IPC。 */
export function registerConversationOverviewIpc(): void {
  // 聚合当前会话的对话摘要数据
  ipcMain.handle('conversation:overview', (_event, payload?: { conversationId?: string }): ConversationOverviewResult => {
    // 会话 ID 去空白
    const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : ''
    // 缺会话 ID 返回可读错误
    if (!conversationId) return emptyOverview('', '缺少会话 ID')
    // 登录校验 + 会话归属校验 + 工作区解析（统一公共上下文）
    const ctx = resolveConversationWorkspace(conversationId, '请先登录后再查看对话摘要')
    // 校验失败返回可读原因
    if (ctx.error || !ctx.db || !ctx.root || !ctx.tenantId || !ctx.userId) {
      return emptyOverview(conversationId, ctx.error ?? '读取对话摘要失败')
    }
    try {
      // 读取当前工作区的后台命令会话（面板展示 + 停止入口）
      const shellSessions = backgroundShellManager.list(ctx.root)
      // 聚合同一会话全部分区数据
      const data = buildConversationOverview({
        db: ctx.db,
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        conversationId,
        workspaceRoot: ctx.root,
        shellSessions
      })
      // 返回成功结果
      return { ok: true, ...data }
    } catch (error) {
      // 聚合异常返回可读提示，不抛出到渲染层
      return emptyOverview(conversationId, error instanceof Error ? error.message : '读取对话摘要失败')
    }
  })

  // 从摘要面板停止某个后台命令会话（仅限当前会话工作区内的会话）
  ipcMain.handle(
    'conversation:stopBackgroundShell',
    async (
      _event,
      payload?: { conversationId?: string; sessionId?: string }
    ): Promise<{ ok: boolean; message?: string; status?: string; killed?: boolean }> => {
      // 会话 ID 去空白
      const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : ''
      // 后台会话 ID 去空白
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
      // 缺参数返回可读错误
      if (!conversationId || !sessionId) return { ok: false, message: '缺少会话 ID 或后台任务 ID' }
      // 登录校验 + 会话归属校验 + 工作区解析
      const ctx = resolveConversationWorkspace(conversationId, '请先登录后再停止后台任务')
      // 校验失败拒绝
      if (ctx.error || !ctx.root) return { ok: false, message: ctx.error ?? '读取会话工作区失败' }
      try {
        // 按当前会话工作区校验归属并终止会话（宿主机进程树或隔离容器）
        const result = await backgroundShellManager.kill(sessionId, ctx.root)
        // 会话不存在或不属于该工作区
        if (!result) return { ok: false, message: '后台命令会话不存在或已结束' }
        // 返回最终状态
        return { ok: true, status: result.status, killed: result.killed }
      } catch (error) {
        // 异常转可读提示
        return { ok: false, message: error instanceof Error ? error.message : '停止后台任务失败' }
      }
    }
  )
}