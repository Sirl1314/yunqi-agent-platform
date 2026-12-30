/**
 * 工作区沙盒（阶段 5F）：
 * - 负责把模型传入的路径解析为绝对路径，并判断是否位于当前会话工作区根目录内；
 * - 同时做字面路径校验与真实路径（符号链接）校验，防止通过 .. 或软链接逃逸工作区；
 * - 工作区外路径只有在「始终允许」授权表命中或本次调用已一次性授权时才允许访问；
 * - 越界授权结论（允许一次 / 始终允许 / 拒绝）写入 workspace_audit 审计表。
 */
import { existsSync, realpathSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  addWorkspaceAudit,
  addWorkspaceGrant,
  findWorkspaceGrant
} from '../../local-db/repositories/workspace'
import type { WorkspaceAuditInput, WorkspaceScope } from '../../local-db/repositories/workspace'
import { isPathWithin, normalizePathForCompare } from '../../security/workspace-paths'

/** 单条路径的沙盒解析结果。 */
export interface SandboxPathInfo {
  /** 模型传入的原始路径（已去首尾空白）。 */
  input: string
  /** 归一化后的绝对路径。 */
  absPath: string
  /** 在工作区内时是相对根目录的路径（用系统分隔符），工作区外时等于绝对路径。 */
  relativePath: string
  /** 是否位于工作区根目录之外（含符号链接逃逸）。 */
  outside: boolean
}

/** 一组路径的评估结果。 */
export interface SandboxEvaluation {
  /** 全部路径的解析结果。 */
  paths: SandboxPathInfo[]
  /** 位于工作区之外的路径。 */
  outside: SandboxPathInfo[]
}

/** 沙盒创建参数。 */
export interface WorkspaceSandboxOptions {
  /** 当前租户本地库连接（读写授权表与审计表）。 */
  db: DatabaseSync
  /** 当前账号与会话作用域。 */
  scope: WorkspaceScope
  /** 当前会话工作区根目录绝对路径。 */
  root: string
}

/** 找到目标路径最近的已存在祖先目录（目标自身存在就是它自己）。 */
function findExistingAncestor(target: string): string {
  // 从目标路径开始向上找
  let current = resolve(target)
  // 不存在就继续往上
  while (!existsSync(current)) {
    // 取父目录
    const parent = dirname(current)
    // 到根目录仍不存在就直接返回当前值，避免死循环
    if (parent === current) break
    // 继续向上
    current = parent
  }
  // 返回最近存在的路径
  return current
}

/**
 * 计算路径的真实位置：对已存在的祖先做 realpath，再拼回尚未创建的部分。
 * 这样即使目标文件还没创建，也能防止通过符号链接目录访问工作区外。
 */
function resolveRealPath(target: string): string {
  // 归一化输入
  const absolute = resolve(target)
  // 找最近的已存在祖先
  const existing = findExistingAncestor(absolute)
  try {
    // 对已存在部分解析真实路径
    const realExisting = realpathSync(existing)
    // 计算尚未创建的后缀部分
    const rest = relative(existing, absolute)
    // 没有后缀说明目标本身已存在
    if (!rest) return realExisting
    // 把后缀拼回真实祖先路径
    return resolve(realExisting, rest)
  } catch {
    // realpath 失败时退回字面绝对路径，后续字面校验仍然生效
    return absolute
  }
}

/** 判断某个绝对路径是否在指定工作区根目录内（同时校验字面路径与符号链接真实路径）。 */
export function isInsideWorkspaceRoot(root: string, absPath: string): boolean {
  // 统一把根目录解析为绝对路径
  const rootAbs = resolve(root)
  // 先做字面路径校验
  if (!isPathWithin(rootAbs, absPath)) return false
  // 再对根目录与目标做真实路径校验，防止软链接指向工作区外
  const realRoot = resolveRealPath(rootAbs)
  // 目标路径的真实位置
  const realTarget = resolveRealPath(absPath)
  // 真实位置也在根目录内才算安全
  return isPathWithin(realRoot, realTarget)
}

/** 工作区沙盒：每个会话每轮对话创建一个实例，一次性授权只在本轮内存中有效。 */
export class WorkspaceSandbox {
  /** 工作区根目录绝对路径。 */
  readonly root: string
  /** 本地库连接。 */
  private readonly db: DatabaseSync
  /** 租户 + 用户 + 会话作用域。 */
  private readonly scope: WorkspaceScope
  /** 本次对话运行内的一次性授权：callId -> 归一化后的绝对路径集合。 */
  private readonly onceApproved = new Map<string, Set<string>>()

  /** 创建沙盒实例。 */
  constructor(options: WorkspaceSandboxOptions) {
    // 保存数据库连接
    this.db = options.db
    // 复制作用域，避免外部修改影响
    this.scope = { ...options.scope }
    // 根目录统一解析为绝对路径
    this.root = resolve(options.root)
  }

  /** 判断某个绝对路径是否在当前工作区内（同时校验字面路径与符号链接真实路径）。 */
  isWithinRoot(absPath: string): boolean {
    // 复用模块级纯函数完成字面路径与真实路径双重校验
    return isInsideWorkspaceRoot(this.root, absPath)
  }

  /** 解析模型传入的路径并判断是否越界；空路径直接抛错由调用方转成可读提示。 */
  resolve(input: string): SandboxPathInfo {
    // 只接受字符串参数并去掉首尾空白
    const trimmed = typeof input === 'string' ? input.trim() : ''
    // 空路径不允许
    if (!trimmed) throw new Error('路径不能为空')
    // 相对路径基于工作区根目录解析，绝对路径保持不变
    const absPath = resolve(this.root, trimmed)
    // 字面路径是否在根目录内
    const lexicalInside = isPathWithin(this.root, absPath)
    // 真实路径是否在根目录内（含符号链接校验）
    const realInside = this.isWithinRoot(absPath)
    // 任一校验不通过都算越界
    const outside = !lexicalInside || !realInside
    // 工作区内给出相对路径，越界给出绝对路径
    const relativePath = lexicalInside ? relative(this.root, absPath) || '.' : absPath
    // 返回解析结果
    return { input: trimmed, absPath, relativePath, outside }
  }

  /** 是否已对该路径记录过「始终允许」授权（目录授权自动覆盖其子目录）。 */
  isAlwaysGranted(absPath: string): boolean {
    // 走仓储层按当前会话作用域匹配
    return findWorkspaceGrant(this.db, this.scope, absPath) !== null
  }

  /** 本次调用是否已拿到「允许一次」授权。 */
  isOnceApproved(callId: string | undefined, absPath: string): boolean {
    // 没有调用 ID 不可能有一次性授权
    if (!callId) return false
    // 取该调用已批准的路径集合
    const approved = this.onceApproved.get(callId)
    // 没记录过视为未授权
    if (!approved) return false
    // 用归一化形式比较，兼容 Windows 大小写差异
    return approved.has(normalizePathForCompare(absPath))
  }

  /**
   * 判断某路径当前是否允许被指定工具调用访问：
   * 工作区内直接允许；工作区外需要「始终允许」授权或本次调用的一次性授权。
   */
  isAllowed(callId: string | undefined, absPath: string): boolean {
    // 工作区内直接允许
    if (this.isWithinRoot(absPath)) return true
    // 命中会话级始终允许授权
    if (this.isAlwaysGranted(absPath)) return true
    // 命中本次调用的一次性授权
    if (this.isOnceApproved(callId, absPath)) return true
    // 其余情况一律拒绝
    return false
  }

  /** 批量解析工具调用涉及的全部路径。 */
  evaluate(inputs: string[]): SandboxEvaluation {
    // 逐条解析，空路径直接抛错
    const paths = inputs.map((item) => this.resolve(item))
    // 筛出越界路径
    const outside = paths.filter((item) => item.outside)
    // 返回结果
    return { paths, outside }
  }

  /** 记录「允许一次」：只对指定 callId 的本次调用生效，不落库为长期授权。 */
  approveOnce(callId: string, absPaths: string[]): void {
    // 取出或创建该调用的授权集合
    const set = this.onceApproved.get(callId) ?? new Set<string>()
    // 逐个加入归一化路径
    for (const item of absPaths) set.add(normalizePathForCompare(item))
    // 写回映射表
    this.onceApproved.set(callId, set)
  }

  /** 记录「始终允许」：写入会话级授权表，后续同会话同路径自动放行。 */
  grantAlways(absPaths: string[]): void {
    // 逐个写入授权记录（仓储层保证重复路径幂等）
    for (const item of absPaths) addWorkspaceGrant(this.db, this.scope, item)
  }

  /** 写入一条越界授权审计记录。 */
  recordAudit(input: Omit<WorkspaceAuditInput, 'targetPath'> & { targetPath: string }): void {
    // 委托仓储层落库，强制带当前会话作用域
    addWorkspaceAudit(this.db, this.scope, input)
  }
}