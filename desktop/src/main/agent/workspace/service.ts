/**
 * 会话工作区服务（阶段 5F，含项目分组修订）：
 * - 普通会话默认落在 userData/tenants/<tenant>/users/<user>/workspaces/<conversationId>；
 * - 项目下会话统一使用项目绑定的工作目录（项目目录是唯一事实来源，改项目目录即时生效）；
 * - 支持为普通会话切换自定义目录、恢复默认目录；
 * - 提供工作区内的目录浏览（保留给工作区 IPC 使用），拒绝任何 ../绝对路径/符号链接逃逸。
 */
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { WorkspaceEntryView } from '@shared/models'
import {
  getConversationWorkspaceBinding,
  setConversationWorkspacePath
} from '../../local-db/repositories/workspace'
import type { WorkspaceScope } from '../../local-db/repositories/workspace'
// 项目下会话的工作目录以项目绑定的目录为唯一事实来源
import { getProject } from '../../local-db/repositories/projects'
import { isPathWithin, normalizePathForCompare } from '../../security/workspace-paths'
import { isInsideWorkspaceRoot } from './sandbox'

/** 工作区目录浏览结果。 */
export interface WorkspaceDirectoryListing {
  /** 是否成功。 */
  ok: boolean
  /** 失败提示。 */
  message?: string
  /** 当前浏览目录绝对路径。 */
  browsePath: string
  /** 当前浏览目录相对工作区根目录的子路径（根目录为空串）。 */
  subPath: string
  /** 目录条目（目录在前、文件在后）。 */
  entries: WorkspaceEntryView[]
}

/** 生成会话默认工作区路径（按租户 + 用户 + 会话三级隔离）。 */
export function defaultWorkspaceRoot(userDataDir: string, scope: WorkspaceScope): string {
  // 固定目录结构，避免不同账号/会话共用同一个默认目录
  return resolve(join(userDataDir, 'tenants', scope.tenantId, 'users', scope.userId, 'workspaces', scope.conversationId))
}

/**
 * 确保当前会话的工作区根目录存在并返回绝对路径。
 * 会话未绑定目录时自动创建默认目录并写回 conversations.workspace_path；
 * 会话不存在或不属于当前账号时抛错，由调用方转为可读失败结果。
 */
export function ensureConversationWorkspace(
  db: DatabaseSync,
  userDataDir: string,
  scope: WorkspaceScope
): string {
  // 读取会话的工作区绑定（null 表示会话不存在或越权）
  const binding = getConversationWorkspaceBinding(
    db,
    scope.tenantId,
    scope.userId,
    scope.conversationId
  )
  // 会话不存在或不属于当前账号，直接拒绝
  if (binding === null) throw new Error('会话不存在或无权访问')
  // 阶段 5F 修订：项目下会话统一使用项目工作目录（改项目目录后项目内全部会话立即生效）
  if (binding.projectId) {
    // 查项目归属与工作目录
    const project = getProject(db, scope.tenantId, scope.userId, binding.projectId)
    // 项目仍存在且配置了工作目录
    if (project && project.workspacePath.trim()) {
      // 规范化为绝对路径
      const projectRoot = resolve(project.workspacePath.trim())
      // 目录被外部删除时自动补建，保证项目会话可用
      mkdirSync(projectRoot, { recursive: true })
      // 返回项目工作目录
      return projectRoot
    }
  }
  // 已绑定就沿用，未绑定则用默认目录
  const stored = binding.workspacePath
  // 普通会话沿用自定义目录或默认会话目录
  const root = stored.trim() ? resolve(stored.trim()) : defaultWorkspaceRoot(userDataDir, scope)
  // 目录不存在时自动创建（含多级父目录）
  mkdirSync(root, { recursive: true })
  // 首次使用或旧值不是规范绝对路径时写回数据库，保证后续读取一致
  if (stored !== root) {
    // 带租户 + 用户条件更新
    setConversationWorkspacePath(db, scope.tenantId, scope.userId, scope.conversationId, root)
  }
  // 返回规范绝对路径
  return root
}

/** 判断给定根目录是否等于当前会话的默认工作区目录。 */
export function isDefaultWorkspace(
  userDataDir: string,
  scope: WorkspaceScope,
  rootPath: string
): boolean {
  // 用归一化比较，兼容 Windows 大小写与末尾分隔符差异
  return (
    normalizePathForCompare(rootPath) ===
    normalizePathForCompare(defaultWorkspaceRoot(userDataDir, scope))
  )
}

/** 为当前会话切换自定义工作区目录；目录必须存在且为文件夹。 */
export function setConversationWorkspace(
  db: DatabaseSync,
  scope: WorkspaceScope,
  dirPath: string
): { ok: boolean; message?: string; rootPath?: string } {
  // 去掉首尾空白
  const trimmed = typeof dirPath === 'string' ? dirPath.trim() : ''
  // 空路径拒绝
  if (!trimmed) return { ok: false, message: '工作区目录不能为空' }
  // 必须是绝对路径
  if (!isAbsolute(trimmed)) return { ok: false, message: '工作区目录必须是绝对路径' }
  // 解析规范绝对路径
  const resolved = resolve(trimmed)
  try {
    // 目录必须已经存在
    if (!existsSync(resolved)) return { ok: false, message: '所选目录不存在' }
    // 必须是文件夹，不能是文件
    if (!statSync(resolved).isDirectory()) return { ok: false, message: '所选路径不是文件夹' }
  } catch (error) {
    // 读取目录信息失败按不可用处理
    return { ok: false, message: error instanceof Error ? error.message : '读取目录失败' }
  }
  // 写入会话绑定（仓储层校验租户 + 用户归属）
  const updated = setConversationWorkspacePath(
    db,
    scope.tenantId,
    scope.userId,
    scope.conversationId,
    resolved
  )
  // 会话不存在或越权
  if (!updated) return { ok: false, message: '会话不存在或无权修改' }
  // 返回新根目录
  return { ok: true, rootPath: resolved }
}

/** 把当前会话工作区恢复为默认目录（会话独立子目录）。 */
export function resetConversationWorkspace(
  db: DatabaseSync,
  userDataDir: string,
  scope: WorkspaceScope
): { ok: boolean; message?: string; rootPath?: string } {
  // 清空自定义绑定，使下次 ensure 回到默认目录
  const updated = setConversationWorkspacePath(db, scope.tenantId, scope.userId, scope.conversationId, '')
  // 会话不存在或越权
  if (!updated) return { ok: false, message: '会话不存在或无权修改' }
  try {
    // 重新确保默认目录已创建并写回
    const rootPath = ensureConversationWorkspace(db, userDataDir, scope)
    // 返回新根目录
    return { ok: true, rootPath }
  } catch (error) {
    // 创建失败返回可读提示
    return { ok: false, message: error instanceof Error ? error.message : '重置工作区失败' }
  }
}

/** 把用户输入的子路径规范成安全的相对路径分段；非法（绝对路径/穿越）返回 null。 */
export function normalizeSubPath(input: string): string[] | null {
  // 统一分隔符并去首尾空白与首尾斜杠
  const raw = (typeof input === 'string' ? input : '').trim().replace(/\\/g, '/')
  // 根目录用空数组表示
  if (!raw || raw === '.') return []
  // 绝对路径、盘符、UNC 一律拒绝
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return null
  // 逐段检查
  const parts = raw.split('/').filter((part) => part !== '' && part !== '.')
  // 任何 .. 都视为路径穿越
  if (parts.some((part) => part === '..')) return null
  // 去掉末尾多余斜杠得到分段列表
  return parts
}

/**
 * 列出工作区根目录下某个子目录的条目（仅允许在工作区内浏览）。
 * subPath 为空串表示根目录；subPath 为相对工作区的路径，例如 "reports/2026"。
 */
export function listWorkspaceDirectory(root: string, subPath: string): WorkspaceDirectoryListing {
  // 解析规范根目录
  const rootAbs = resolve(root)
  // 校验子路径
  const parts = normalizeSubPath(subPath)
  // 非法子路径直接拒绝
  if (!parts) {
    return { ok: false, message: '目录路径不合法，只允许工作区内的相对路径', browsePath: rootAbs, subPath: '', entries: [] }
  }
  // 拼出目标目录绝对路径
  const target = resolve(join(rootAbs, ...parts))
  // 必须留在工作区内，且真实路径也不能越界
  if (!isPathWithin(rootAbs, target) || !isInsideWorkspaceRoot(rootAbs, target)) {
    return { ok: false, message: '目录超出工作区范围', browsePath: rootAbs, subPath: '', entries: [] }
  }
  // 当前子路径统一用 / 分隔展示
  const normalizedSub = parts.join('/')
  try {
    // 目录必须存在
    if (!existsSync(target)) {
      return { ok: false, message: '目录不存在', browsePath: target, subPath: normalizedSub, entries: [] }
    }
    // 必须是目录
    if (!statSync(target).isDirectory()) {
      return { ok: false, message: '目标不是目录', browsePath: target, subPath: normalizedSub, entries: [] }
    }
    // 读取目录项（最多 500 条，防止大目录卡顿）
    const dirents = readdirSync(target, { withFileTypes: true }).slice(0, 500)
    // 映射成带相对路径与大小的条目
    const entries: WorkspaceEntryView[] = dirents.map((dirent) => {
      // 是否为目录
      const isDir = dirent.isDirectory()
      // 单个文件大小，读取失败按 0 处理
      let size = 0
      // 只对文件读取大小
      if (!isDir) {
        try {
          // 读取文件 stat
          size = statSync(join(target, dirent.name)).size
        } catch {
          // 忽略单个文件读取失败
          size = 0
        }
      }
      // 拼接相对路径（用 / 分隔，便于界面统一处理）
      const relativePath = normalizedSub ? `${normalizedSub}/${dirent.name}` : dirent.name
      // 返回条目
      return { name: dirent.name, relativePath, isDir, size }
    })
    // 排序：目录在前，文件在后，同类按名称本地化排序
    entries.sort((a, b) => {
      // 目录排在文件前面
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
      // 名称排序
      return a.name.localeCompare(b.name, 'zh-CN')
    })
    // 返回清单
    return { ok: true, browsePath: target, subPath: normalizedSub, entries }
  } catch (error) {
    // 读取失败返回可读错误
    return {
      ok: false,
      message: error instanceof Error ? error.message : '读取工作区目录失败',
      browsePath: target,
      subPath: normalizedSub,
      entries: []
    }
  }
}