/**
 * 项目 IPC（阶段 5F 修订，仿豆包项目模式）：
 * - projects:list / pickFolder / create / update / remove / openFolder；
 * - 项目属于当前登录租户下的当前用户，所有入口先校验登录会话，仓储层强制 tenant_id + user_id 隔离；
 * - 项目工作目录必须存在且为本地文件夹；删除项目只解除项目分组，不删除会话与聊天记录。
 */
import { app, dialog, ipcMain, shell } from 'electron'
import { existsSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  ProjectListResult,
  ProjectMutationResult,
  ProjectPickFolderResult
} from '@shared/models'
import { readSession } from '../auth/session-store'
import { openDatabase } from '../local-db/client'
import {
  createProject,
  deleteProject,
  getProject,
  listProjects,
  updateProject
} from '../local-db/repositories'

/** 鉴权并打开当前租户本地库；未登录返回 null。 */
function requireUserDb(): { db: DatabaseSync; tenantId: string; userId: string } | null {
  // 读本地登录会话
  const session = readSession()
  // 未登录禁止任何项目读写
  if (!session) return null
  // 打开当前租户本地库
  const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
  // 返回库连接与当前账号身份
  return { db, tenantId: session.tenantId, userId: session.userId }
}

/** 校验项目工作目录参数：必须是非空绝对路径且指向已存在的文件夹。 */
function validateWorkspaceDir(
  input: string | undefined
): { ok: true; path: string } | { ok: false; message: string } {
  // 去首尾空白
  const trimmed = (input ?? '').trim()
  // 空路径拒绝
  if (!trimmed) return { ok: false, message: '请选择项目工作目录' }
  // 必须是绝对路径
  if (!isAbsolute(trimmed)) return { ok: false, message: '项目工作目录必须是绝对路径' }
  // 规范化为绝对路径
  const resolved = resolve(trimmed)
  try {
    // 目录必须存在
    if (!existsSync(resolved)) return { ok: false, message: '项目工作目录不存在' }
    // 必须是文件夹
    if (!statSync(resolved).isDirectory()) return { ok: false, message: '项目工作目录不是文件夹' }
  } catch (error) {
    // 读取目录信息失败按不可用处理
    return { ok: false, message: error instanceof Error ? error.message : '读取项目工作目录失败' }
  }
  // 校验通过
  return { ok: true, path: resolved }
}

/** 注册项目相关 IPC（projects:*）。 */
export function registerProjectsIpc(): void {
  // 列出当前账号的全部项目（含会话数量）
  ipcMain.handle('projects:list', (): ProjectListResult => {
    // 鉴权并拿库
    const ctx = requireUserDb()
    // 未登录返回空列表与提示
    if (!ctx) return { ok: false, message: '请先登录后再查看项目', projects: [] }
    try {
      // 按租户 + 用户查询
      const projects = listProjects(ctx.db, ctx.tenantId, ctx.userId)
      // 返回结果
      return { ok: true, projects }
    } catch (error) {
      // 数据库异常转可读提示
      return {
        ok: false,
        message: error instanceof Error ? error.message : '读取项目列表失败',
        projects: []
      }
    }
  })

  // 弹系统目录选择框挑选项目工作目录（不直接写库，由创建/更新接口保存）
  ipcMain.handle('projects:pickFolder', async (): Promise<ProjectPickFolderResult> => {
    // 鉴权
    const ctx = requireUserDb()
    // 未登录拒绝
    if (!ctx) return { ok: false, message: '请先登录后再选择项目目录' }
    // 弹目录选择框（允许新建文件夹）
    const picked = await dialog.showOpenDialog({
      title: '选择项目工作目录',
      properties: ['openDirectory', 'createDirectory']
    })
    // 用户取消
    if (picked.canceled || picked.filePaths.length === 0) {
      return { ok: false, cancelled: true }
    }
    // 返回选中的目录绝对路径
    return { ok: true, path: picked.filePaths[0] }
  })

  // 新建项目
  ipcMain.handle(
    'projects:create',
    (_event, payload?: { name?: string; workspacePath?: string }): ProjectMutationResult => {
      // 鉴权并拿库
      const ctx = requireUserDb()
      // 未登录拒绝
      if (!ctx) return { ok: false, message: '请先登录后再创建项目' }
      // 校验工作目录
      const dir = validateWorkspaceDir(payload?.workspacePath)
      // 目录不合法直接返回原因
      if (!dir.ok) return { ok: false, message: dir.message }
      try {
        // 在当前账号下创建项目
        const project = createProject(ctx.db, {
          tenantId: ctx.tenantId,
          userId: ctx.userId,
          name: payload?.name ?? '',
          workspacePath: dir.path
        })
        // 返回新项目
        return { ok: true, project }
      } catch (error) {
        // 异常转可读提示（如名称为空）
        return { ok: false, message: error instanceof Error ? error.message : '创建项目失败' }
      }
    }
  )

  // 更新项目名称或工作目录
  ipcMain.handle(
    'projects:update',
    (
      _event,
      payload?: { id?: string; name?: string; workspacePath?: string }
    ): ProjectMutationResult => {
      // 鉴权并拿库
      const ctx = requireUserDb()
      // 未登录拒绝
      if (!ctx) return { ok: false, message: '请先登录后再修改项目' }
      // 参数校验
      if (!payload?.id) return { ok: false, message: '缺少项目 ID' }
      // 需要改工作目录时先校验目录
      let nextWorkspacePath: string | undefined
      // 只有明确传入工作目录才校验
      if (payload.workspacePath !== undefined) {
        // 校验目录存在且为文件夹
        const dir = validateWorkspaceDir(payload.workspacePath)
        // 不合法直接返回原因
        if (!dir.ok) return { ok: false, message: dir.message }
        // 记录规范后的目录
        nextWorkspacePath = dir.path
      }
      try {
        // 只更新属于当前账号的项目
        const project = updateProject(ctx.db, ctx.tenantId, ctx.userId, payload.id, {
          name: payload.name,
          workspacePath: nextWorkspacePath
        })
        // 项目不存在或不属于当前账号
        if (!project) return { ok: false, message: '项目不存在或无权修改' }
        // 返回更新后的项目
        return { ok: true, project }
      } catch (error) {
        // 异常转可读提示
        return { ok: false, message: error instanceof Error ? error.message : '更新项目失败' }
      }
    }
  )

  // 删除项目（项目内会话移回普通会话，不删除聊天记录）
  ipcMain.handle(
    'projects:remove',
    (_event, payload?: { id?: string }): ProjectMutationResult => {
      // 鉴权并拿库
      const ctx = requireUserDb()
      // 未登录拒绝
      if (!ctx) return { ok: false, message: '请先登录后再删除项目' }
      // 参数校验
      if (!payload?.id) return { ok: false, message: '缺少项目 ID' }
      try {
        // 只删除属于当前账号的项目
        const deleted = deleteProject(ctx.db, ctx.tenantId, ctx.userId, payload.id)
        // 没删到说明不存在或越权
        if (!deleted) return { ok: false, message: '项目不存在或无权删除' }
        // 删除成功
        return { ok: true }
      } catch (error) {
        // 异常转可读提示
        return { ok: false, message: error instanceof Error ? error.message : '删除项目失败' }
      }
    }
  )

  // 用系统文件管理器打开项目工作目录
  ipcMain.handle('projects:openFolder', async (_event, payload?: { id?: string }) => {
    // 鉴权并拿库
    const ctx = requireUserDb()
    // 未登录拒绝
    if (!ctx) return { ok: false, message: '请先登录后再操作项目' }
    // 参数校验
    if (!payload?.id) return { ok: false, message: '缺少项目 ID' }
    // 校验项目归属
    const project = getProject(ctx.db, ctx.tenantId, ctx.userId, payload.id)
    // 不存在或越权
    if (!project) return { ok: false, message: '项目不存在或无权访问' }
    // 调系统文件管理器打开目录
    const error = await shell.openPath(project.workspacePath)
    // 空串表示成功
    return error ? { ok: false, message: error } : { ok: true }
  })
}