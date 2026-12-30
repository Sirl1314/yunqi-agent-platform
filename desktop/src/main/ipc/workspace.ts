/**
 * 工作区 IPC（阶段 5F）：
 * - workspace:state：读取当前会话工作区根目录、浏览目录条目（侧栏「目录」页签使用）；
 * - workspace:chooseRoot：弹系统目录选择框，把当前会话工作区切换到用户选择的目录；
 * - workspace:resetRoot：恢复为默认会话工作区目录；
 * - workspace:openRoot：用系统文件管理器打开当前会话工作区根目录。
 * 所有入口先校验登录会话，再按 tenant_id + user_id 校验会话归属，禁止跨账号操作。
 */
import { app, dialog, ipcMain, shell } from 'electron'
import type { WorkspaceStateView } from '@shared/models'
import { readSession } from '../auth/session-store'
import { openDatabase } from '../local-db/client'
import { getConversation } from '../local-db/repositories'
import {
  ensureConversationWorkspace,
  isDefaultWorkspace,
  listWorkspaceDirectory,
  resetConversationWorkspace,
  setConversationWorkspace
} from '../agent/workspace/service'
import type { WorkspaceScope } from '../local-db/repositories/workspace'
import type { DatabaseSync } from 'node:sqlite'

/** 通过鉴权的工作区操作上下文。 */
interface WorkspaceContext {
  // 当前租户本地库连接
  db: DatabaseSync
  // 当前账号与会话作用域
  scope: WorkspaceScope
  // Electron userData 目录
  userDataDir: string
}

/** 鉴权结果：成功拿上下文，失败返回可直接给渲染层的状态。 */
type WorkspaceContextResult =
  | { ok: true; ctx: WorkspaceContext }
  | { ok: false; state: WorkspaceStateView }

/** 校验登录状态与会话归属，未登录/越权/新对话未建会话都返回可读状态。 */
function requireWorkspaceContext(payload?: { conversationId?: string }): WorkspaceContextResult {
  // 读当前本地登录会话
  const session = readSession()
  // 未登录不允许访问任何工作区
  if (!session) {
    return { ok: false, state: { ok: false, message: '请先登录后再查看工作区' } }
  }
  // 取会话 ID
  const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId : ''
  // 新对话还没创建会话：返回待定状态，界面展示提示文案
  if (!conversationId) {
    return {
      ok: false,
      state: {
        ok: true,
        pending: true,
        message: '新对话发送首条消息后会自动创建会话工作区',
        rootPath: '',
        browsePath: '',
        subPath: '',
        isDefault: true,
        entries: []
      }
    }
  }
  // 打开当前租户本地库
  const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
  // 校验会话归属（仓储层强制 tenant_id + user_id 过滤）
  const owned = getConversation(db, session.tenantId, session.userId, conversationId)
  // 会话不存在或不属于当前账号，直接拒绝
  if (!owned) {
    return { ok: false, state: { ok: false, message: '会话不存在或无权访问' } }
  }
  // 返回上下文
  return {
    ok: true,
    ctx: {
      db,
      scope: { tenantId: session.tenantId, userId: session.userId, conversationId },
      userDataDir: app.getPath('userData')
    }
  }
}

/** 组装某个会话的工作区状态与目录清单。 */
function buildWorkspaceState(ctx: WorkspaceContext, subPath = ''): WorkspaceStateView {
  try {
    // 确保工作区根目录存在（未绑定则创建默认目录并写回）
    const rootPath = ensureConversationWorkspace(ctx.db, ctx.userDataDir, ctx.scope)
    // 列出当前子目录的条目（内部校验不允许越出根目录）
    const listing = listWorkspaceDirectory(rootPath, subPath)
    // 返回统一状态结构
    return {
      ok: listing.ok,
      message: listing.message,
      rootPath,
      browsePath: listing.browsePath,
      subPath: listing.subPath,
      isDefault: isDefaultWorkspace(ctx.userDataDir, ctx.scope, rootPath),
      entries: listing.entries
    }
  } catch (error) {
    // 初始化或读取失败返回可读提示
    return { ok: false, message: error instanceof Error ? error.message : '读取工作区失败' }
  }
}

/** 注册工作区相关 IPC（workspace:*）。 */
export function registerWorkspaceIpc(): void {
  // 读取工作区状态与目录清单
  ipcMain.handle('workspace:state', (_event, payload?: { conversationId?: string; subPath?: string }) => {
    // 鉴权并拿上下文
    const result = requireWorkspaceContext(payload)
    // 鉴权失败直接返回状态
    if (!result.ok) return result.state
    // 子路径只接受字符串
    const subPath = typeof payload?.subPath === 'string' ? payload.subPath : ''
    // 组装并返回状态
    return buildWorkspaceState(result.ctx, subPath)
  })

  // 弹系统对话框选择当前会话的工作区目录
  ipcMain.handle('workspace:chooseRoot', async (_event, payload?: { conversationId?: string }) => {
    // 鉴权并拿上下文
    const result = requireWorkspaceContext(payload)
    // 鉴权失败直接返回状态
    if (!result.ok) return result.state
    // 弹目录选择框（允许新建文件夹）
    const picked = await dialog.showOpenDialog({
      title: '选择当前会话的工作区目录',
      properties: ['openDirectory', 'createDirectory']
    })
    // 用户取消选择：返回 ok=false 便于界面忽略，不改变现有工作区
    if (picked.canceled || picked.filePaths.length === 0) {
      return { ok: false, message: '已取消选择目录' } satisfies WorkspaceStateView
    }
    // 把选中的目录绑定到当前会话（内部校验目录存在且为文件夹）
    const updated = setConversationWorkspace(result.ctx.db, result.ctx.scope, picked.filePaths[0])
    // 更新失败返回原因
    if (!updated.ok) return { ok: false, message: updated.message } satisfies WorkspaceStateView
    // 重新读取根目录清单返回
    return buildWorkspaceState(result.ctx, '')
  })

  // 把当前会话工作区恢复为默认目录
  ipcMain.handle('workspace:resetRoot', (_event, payload?: { conversationId?: string }) => {
    // 鉴权并拿上下文
    const result = requireWorkspaceContext(payload)
    // 鉴权失败直接返回状态
    if (!result.ok) return result.state
    // 重置为默认会话工作区
    const reset = resetConversationWorkspace(result.ctx.db, result.ctx.userDataDir, result.ctx.scope)
    // 重置失败返回原因
    if (!reset.ok) return { ok: false, message: reset.message } satisfies WorkspaceStateView
    // 重新读取根目录清单返回
    return buildWorkspaceState(result.ctx, '')
  })

  // 用系统文件管理器打开当前会话工作区根目录
  ipcMain.handle('workspace:openRoot', async (_event, payload?: { conversationId?: string }) => {
    // 鉴权并拿上下文
    const result = requireWorkspaceContext(payload)
    // 鉴权失败直接返回状态
    if (!result.ok) return result.state
    try {
      // 确保根目录存在并拿到路径
      const rootPath = ensureConversationWorkspace(result.ctx.db, result.ctx.userDataDir, result.ctx.scope)
      // 调系统文件管理器打开目录
      const error = await shell.openPath(rootPath)
      // 空串表示成功
      return error ? { ok: false, message: error } : { ok: true }
    } catch (error) {
      // 异常转可读提示
      return { ok: false, message: error instanceof Error ? error.message : '打开工作区目录失败' }
    }
  })
}