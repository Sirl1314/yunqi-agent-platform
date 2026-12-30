import { app, ipcMain, shell } from 'electron'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  ConversationForkResult,
  ConversationListResult,
  ConversationMutationResult,
  MessageListResult
} from '@shared/models'
import { readSession } from '../auth/session-store'
import { openDatabase } from '../local-db/client'
import {
  createConversation,
  forkConversation,
  deleteConversation,
  getConversation,
  listAgentRuns,
  listConversations,
  listMessages,
  renameConversation,
  // 阶段 77：会话置顶/取消置顶仓储
  setConversationPinned
} from '../local-db/repositories'
// 阶段 23：删除会话时同步关闭该会话内置浏览器视图
import { browserWorkspaceManager } from '../agent/browser/browser-workspace'

/**
 * 读写本地会话库前的统一鉴权：未登录直接返回空结果或可读错误，禁止匿名读写。
 * 登录后按当前会话的 tenantId 打开对应租户库，仓储层再按 userId 过滤，双重隔离。
 */
function requireUserDb(): { db: DatabaseSync; tenantId: string; userId: string } | null {
  // 读本地登录会话
  const session = readSession()
  // 未登录不能访问任何本地会话数据
  if (!session) return null
  // 打开（或复用）当前租户的本地库
  const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
  // 返回库连接与当前账号身份
  return { db, tenantId: session.tenantId, userId: session.userId }
}

// 当前登录租户的本地数据目录：userData/tenants/<tenantId>/
function tenantDataDir(tenantId: string): string {
  // 所有本地库与文件都按租户分目录存放
  return join(app.getPath('userData'), 'tenants', tenantId)
}

/** 注册本地会话与消息 IPC（localdb:*），所有入口先做登录校验。 */
export function registerLocalDbIpc(): void {
  // 读取当前租户本地数据目录的文件清单（供侧栏「目录」面板展示）
  ipcMain.handle('localdb:getDataDir', () => {
    // 读当前登录会话；未登录返回可读失败
    const session = readSession()
    // 未登录拒绝
    if (!session) return { ok: false, message: '请先登录后再查看本地目录' }
    // 确保租户目录与库已初始化
    openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
    // 目录绝对路径
    const dir = tenantDataDir(session.tenantId)
    try {
      // 列出顶层文件与子目录
      const entries = readdirSync(dir).map((name) => {
        // 取文件/目录信息，失败按普通文件兜底
        let isDir = false
        let size = 0
        try {
          const info = statSync(join(dir, name))
          isDir = info.isDirectory()
          size = info.size
        } catch {
          // 忽略单个条目的读取失败
        }
        // 返回条目
        return { name, isDir, size }
      })
      // 返回路径与条目
      return { ok: true, path: dir, entries }
    } catch (err) {
      // 目录读取失败返回可读提示
      return { ok: false, message: err instanceof Error ? err.message : '读取本地目录失败' }
    }
  })

  // 用系统文件管理器打开当前租户本地数据目录
  ipcMain.handle('localdb:openDataDir', async () => {
    // 鉴权
    const session = readSession()
    // 未登录拒绝
    if (!session) return { ok: false, message: '请先登录后再打开目录' }
    // 确保目录与库已初始化
    openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
    // 调系统文件管理器打开
    const error = await shell.openPath(tenantDataDir(session.tenantId))
    // 空串表示打开成功
    return error ? { ok: false, message: error } : { ok: true }
  })
  // 列出当前账号的会话；可选 query 做标题 + 消息正文搜索
  ipcMain.handle(
    'localdb:listConversations',
    (_event, payload?: { query?: string }): ConversationListResult => {
      // 鉴权并拿库
      const ctx = requireUserDb()
      // 未登录返回空列表与提示，不抛异常
      if (!ctx) return { ok: false, message: '请先登录后再查看会话', conversations: [] }
      try {
        // 按租户 + 用户 + 搜索词查询
        const conversations = listConversations(ctx.db, {
          tenantId: ctx.tenantId,
          userId: ctx.userId,
          query: typeof payload?.query === 'string' ? payload.query : undefined
        })
        // 返回结果
        return { ok: true, conversations }
      } catch (err) {
        // 数据库异常转成可读提示
        return {
          ok: false,
          message: err instanceof Error ? err.message : '读取会话列表失败',
          conversations: []
        }
      }
    }
  )

  // 新建会话
  ipcMain.handle(
    'localdb:createConversation',
    (
      _event,
      payload?: { title?: string; model?: string; profileId?: string; projectId?: string; agentId?: string }
    ): ConversationMutationResult => {
      // 鉴权并拿库
      const ctx = requireUserDb()
      // 未登录拒绝
      if (!ctx) return { ok: false, message: '请先登录后再新建会话' }
      try {
        // 在当前账号下创建会话（可指定项目，仓储层校验项目归属）
        const conversation = createConversation(ctx.db, {
          tenantId: ctx.tenantId,
          userId: ctx.userId,
          title: payload?.title,
          model: payload?.model,
          profileId: payload?.profileId,
          projectId: payload?.projectId,
          // 首次创建即绑定的自定义智能体（可选）
          agentId: payload?.agentId
        })
        // 返回新会话摘要
        return { ok: true, conversation }
      } catch (err) {
        // 异常转可读提示
        return { ok: false, message: err instanceof Error ? err.message : '新建会话失败' }
      }
    }
  )

  // 重命名会话
  ipcMain.handle(
    'localdb:renameConversation',
    (_event, payload?: { id?: string; title?: string }): ConversationMutationResult => {
      // 鉴权并拿库
      const ctx = requireUserDb()
      // 未登录拒绝
      if (!ctx) return { ok: false, message: '请先登录后再操作会话' }
      // 参数校验
      if (!payload?.id || typeof payload.title !== 'string') {
        return { ok: false, message: '缺少会话 ID 或标题' }
      }
      try {
        // 只更新属于当前账号的会话
        const conversation = renameConversation(
          ctx.db,
          ctx.tenantId,
          ctx.userId,
          payload.id,
          payload.title
        )
        // 找不到或不属于当前账号
        if (!conversation) return { ok: false, message: '会话不存在或无权修改' }
        // 返回更新后的摘要
        return { ok: true, conversation }
      } catch (err) {
        // 异常转可读提示
        return { ok: false, message: err instanceof Error ? err.message : '重命名失败' }
      }
    }
  )

  // 阶段 77：置顶/取消置顶会话（入口鉴权 + 租户用户隔离）
  ipcMain.handle(
    'localdb:setConversationPinned',
    (_event, payload?: { id?: string; pinned?: boolean }): ConversationMutationResult => {
      // 鉴权并拿库
      const ctx = requireUserDb()
      // 未登录拒绝
      if (!ctx) return { ok: false, message: '请先登录后再操作会话' }
      // 参数校验：id 必须非空，pinned 必须是布尔值
      if (!payload?.id || typeof payload.pinned !== 'boolean') {
        return { ok: false, message: '缺少会话 ID 或置顶状态' }
      }
      try {
        // 只更新属于当前账号的会话，置顶不修改更新时间
        const conversation = setConversationPinned(
          ctx.db,
          ctx.tenantId,
          ctx.userId,
          payload.id,
          payload.pinned
        )
        // 找不到或不属于当前账号
        if (!conversation) return { ok: false, message: '会话不存在或无权修改' }
        // 返回更新后的摘要
        return { ok: true, conversation }
      } catch (err) {
        // 异常转可读提示
        return { ok: false, message: err instanceof Error ? err.message : '置顶操作失败' }
      }
    }
  )

  // 阶段 17C：从某条消息分叉出新会话（复制消息、附件与待办快照，不复制检查点）
  ipcMain.handle(
    'localdb:forkConversation',
    (
      _event,
      payload?: { id?: string; upToMessageId?: string; title?: string }
    ): ConversationForkResult => {
      // 鉴权并拿库
      const ctx = requireUserDb()
      // 未登录拒绝
      if (!ctx) return { ok: false, message: '请先登录后再分叉会话' }
      // 参数校验
      if (!payload?.id) return { ok: false, message: '缺分叉的源会话 ID' }
      try {
        // 在事务内复制到指定消息（不传则复制全部）
        const result = forkConversation(ctx.db, ctx.tenantId, ctx.userId, payload.id, {
          upToMessageId: typeof payload.upToMessageId === 'string' ? payload.upToMessageId : undefined,
          title: typeof payload.title === 'string' ? payload.title : undefined
        })
        // 源会话不存在、无权访问或截止消息不存在
        if (!result) return { ok: false, message: '会话不存在、无权访问或指定的分叉消息不存在' }
        // 返回新分支会话与复制条数
        return { ok: true, conversation: result.conversation, copiedMessages: result.copiedMessages }
      } catch (err) {
        // 异常转可读提示
        return { ok: false, message: err instanceof Error ? err.message : '分叉会话失败' }
      }
    }
  )

  // 删除会话
  ipcMain.handle(
    'localdb:deleteConversation',
    (_event, payload?: { id?: string }): ConversationMutationResult => {
      // 鉴权并拿库
      const ctx = requireUserDb()
      // 未登录拒绝
      if (!ctx) return { ok: false, message: '请先登录后再操作会话' }
      // 参数校验
      if (!payload?.id) return { ok: false, message: '缺少会话 ID' }
      try {
        // 只删除属于当前账号的会话
        const deleted = deleteConversation(ctx.db, ctx.tenantId, ctx.userId, payload.id)
        // 没删到说明不存在或越权
        if (!deleted) return { ok: false, message: '会话不存在或无权删除' }
        // 阶段 23：会话删除后关闭其共享浏览器标签，避免后台残留页面
        browserWorkspaceManager.disposeConversation(ctx.tenantId, ctx.userId, payload.id)
        // 删除成功
        return { ok: true }
      } catch (err) {
        // 异常转可读提示
        return { ok: false, message: err instanceof Error ? err.message : '删除会话失败' }
      }
    }
  )

  // 读取某会话的消息
  ipcMain.handle(
    'localdb:getMessages',
    (_event, payload?: { conversationId?: string }): MessageListResult => {
      // 鉴权并拿库
      const ctx = requireUserDb()
      // 未登录返回空
      if (!ctx) return { ok: false, message: '请先登录后再查看消息', messages: [] }
      // 参数校验
      if (!payload?.conversationId) return { ok: false, message: '缺少会话 ID', messages: [] }
      try {
        // 校验会话归属并读消息
        const messages = listMessages(
          ctx.db,
          ctx.tenantId,
          ctx.userId,
          payload.conversationId
        )
        // null 表示会话不存在或不是当前账号的
        if (!messages) return { ok: false, message: '会话不存在或无权访问', messages: [] }
        // 返回消息列表与执行记录（执行记录按租户+用户过滤）
        const runs = listAgentRuns(
          ctx.db,
          { tenantId: ctx.tenantId, userId: ctx.userId },
          payload.conversationId
        )
        // 返回消息列表与执行记录
        return { ok: true, messages, runs }
      } catch (err) {
        // 异常转可读提示
        return {
          ok: false,
          message: err instanceof Error ? err.message : '读取消息失败',
          messages: []
        }
      }
    }
  )

  // 搜索会话：按标题与消息正文包含匹配
  ipcMain.handle(
    'localdb:searchConversations',
    (_event, payload?: { query?: string }): ConversationListResult => {
      // 鉴权并拿库
      const ctx = requireUserDb()
      // 未登录返回空
      if (!ctx) return { ok: false, message: '请先登录后再搜索会话', conversations: [] }
      try {
        // 复用列表查询的搜索分支
        const conversations = listConversations(ctx.db, {
          tenantId: ctx.tenantId,
          userId: ctx.userId,
          query: typeof payload?.query === 'string' ? payload.query : ''
        })
        // 返回结果
        return { ok: true, conversations }
      } catch (err) {
        // 异常转可读提示
        return {
          ok: false,
          message: err instanceof Error ? err.message : '搜索会话失败',
          conversations: []
        }
      }
    }
  )
}

/** 供主进程 agent:stream 复用：校验会话归属，不存在返回 null。 */
export function findOwnedConversation(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  conversationId: string
): boolean {
  // 走仓储层强制带租户与用户过滤
  return getConversation(db, tenantId, userId, conversationId) !== null
}