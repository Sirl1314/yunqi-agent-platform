/**
 * 阶段 16E 真实评测隔离工作区：
 * - 每次运行在系统临时目录下创建独立 runRoot，每条任务再创建各自的 workspace，互不共享；
 * - 夹具只允许写入安全的相对路径，拒绝路径穿越与绝对路径；
 * - 运行结束后只清理本次 runRoot 下的任务目录，不触碰用户真实工作区。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import type { RealEvalTaskDefinition } from '../../shared/agent-real-eval'
import { resolveRealEvalWorkspacePath } from './real-eval-grader'
import { isSafeRealEvalRelativePath } from './real-eval-tasks'

/** 隔离工作区句柄。 */
export interface RealEvalWorkspaceHandle {
  // 隔离工作区根目录绝对路径
  root: string
  // 所属任务 ID
  taskId: string
  // 清理当前任务目录
  cleanup(): void
}

/** 真实评测临时 runRoot 前缀，清理时据此确认目录归属。 */
export const REAL_EVAL_RUN_ROOT_PREFIX = 'fang-real-eval-'

/** 判断路径是否位于指定根目录内（防止清理越界）。 */
function isPathInside(parent: string, child: string): boolean {
  // 统一解析为绝对路径
  const parentAbs = resolve(parent)
  // 子路径绝对化
  const childAbs = resolve(child)
  // 计算相对位置
  const rel = relative(parentAbs, childAbs)
  // 必须在根目录内且不是根目录本身
  return Boolean(rel) && !rel.startsWith('..') && !rel.startsWith('../')
}

/** 创建本次真实评测独占的临时根目录。 */
export function createRealEvalRunRoot(): string {
  // 在系统临时目录创建唯一目录
  return mkdtempSync(join(tmpdir(), REAL_EVAL_RUN_ROOT_PREFIX))
}

/** 向隔离工作区安全写入一个文件，返回绝对路径；路径非法抛错。 */
export function writeRealEvalWorkspaceFile(workspaceRoot: string, relativePath: string, content: string): string {
  // 校验相对路径安全
  if (!isSafeRealEvalRelativePath(relativePath)) throw new Error(`非法任务文件路径：${relativePath}`)
  // 解析到工作区内
  const target = resolveRealEvalWorkspacePath(workspaceRoot, relativePath)
  // 解析失败抛错
  if (!target) throw new Error(`任务文件路径越界：${relativePath}`)
  // 再次确认目标位于工作区内
  if (!isPathInside(workspaceRoot, target)) throw new Error(`任务文件路径越界：${relativePath}`)
  // 创建父目录
  mkdirSync(dirname(target), { recursive: true })
  // 使用 UTF-8 写入内容
  writeFileSync(target, content, 'utf8')
  // 返回写入的绝对路径
  return target
}

/** 为单条任务准备隔离工作区：写入全部夹具并返回带清理能力的句柄。 */
export function prepareRealEvalWorkspace(task: RealEvalTaskDefinition, runRoot: string): RealEvalWorkspaceHandle {
  // 任务 ID 必须只含安全字符，避免目录穿越
  if (!/^[a-z0-9][a-z0-9-]*$/.test(task.id)) throw new Error(`任务 ID 非法：${task.id}`)
  // 每条任务独立任务目录
  const taskDir = join(runRoot, 'tasks', task.id)
  // 工作区根目录
  const workspaceRoot = join(taskDir, 'workspace')
  // 确认工作区仍在 runRoot 内
  if (!isPathInside(runRoot, workspaceRoot)) throw new Error(`工作区越界：${workspaceRoot}`)
  // 创建工作区目录
  mkdirSync(workspaceRoot, { recursive: true })
  // 写入全部夹具
  for (const file of task.fixtures) {
    // 单个夹具写入失败时抛错，由外层清理整个 runRoot
    writeRealEvalWorkspaceFile(workspaceRoot, file.path, file.content)
  }
  // 返回句柄
  return {
    // 工作区根目录
    root: workspaceRoot,
    // 任务 ID
    taskId: task.id,
    // 清理当前任务目录（仅在本次 runRoot 内生效）
    cleanup(): void {
      // 目标必须仍位于本次 runRoot 内
      if (!isPathInside(runRoot, taskDir)) return
      // 目录存在才删除
      if (existsSync(taskDir)) rmSync(taskDir, { recursive: true, force: true })
    }
  }
}

/** 清理本次真实评测临时根目录；只删除名称符合前缀的临时目录。 */
export function cleanupRealEvalRunRoot(runRoot: string): void {
  // 解析绝对路径
  const resolved = resolve(runRoot)
  // 只允许清理本模块创建的临时目录前缀，避免误删
  if (!resolved.includes(REAL_EVAL_RUN_ROOT_PREFIX)) return
  // 存在才删除
  if (existsSync(resolved)) rmSync(resolved, { recursive: true, force: true })
}