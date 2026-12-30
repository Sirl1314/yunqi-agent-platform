/**
 * Skill 包导入器：负责文件夹/ZIP 的安全校验、复制安装到账号隔离目录、写入 SQLite。
 * 社区来源 Skill 强制默认关闭，必须由用户手动启用。
 */
import { randomUUID } from 'node:crypto'
import { cp, lstat, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { McpTrustLevel, SkillImportResult } from '@shared/models'
import { loadSkill, type LoadedSkill } from './loader'
import { isSafeSkillRelativePath, scanSkillDirectory } from './scanner'
import { extractZipToDirectory } from './zip'
import {
  saveSkillPackage,
  toSkillPackageView,
  type SkillPackageRecord
} from '../../local-db/repositories/skill-packages'

/** 导入选项。 */
export interface ImportSkillOptions {
  // 信任等级，缺省按社区
  trustLevel?: McpTrustLevel
  // 来源标识
  source?: string
  // 是否启用（社区来源会被强制关闭）
  enabled?: boolean
  // 阶段 25：来源官方市场条目 ID（用于订阅校验与任务计次）
  marketItemId?: string
}

/** 判断路径是否存在。 */
async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

/** 计算当前账号的 Skill 根目录。 */
export function getSkillsRoot(
  userDataDir: string,
  scope: { tenantId: string; userId: string }
): string {
  // 按租户 + 用户隔离
  return join(userDataDir, 'tenants', scope.tenantId, 'users', scope.userId, 'skills')
}

/** 找到真正的 Skill 根目录：自身有 SKILL.md，或唯一子目录有 SKILL.md。 */
export async function resolveSkillRoot(dir: string): Promise<string | null> {
  // 自身有 SKILL.md 直接返回
  if (await pathExists(join(dir, 'SKILL.md'))) return dir
  // 读取子项
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return null
  }
  // 过滤隐藏项与非目录
  const dirs: string[] = []
  for (const entry of entries) {
    if (entry.startsWith('.')) continue
    const full = join(dir, entry)
    const s = await lstat(full)
    if (s.isDirectory() && !s.isSymbolicLink()) dirs.push(full)
  }
  // 只有一个子目录时再尝试
  if (dirs.length === 1 && (await pathExists(join(dirs[0], 'SKILL.md')))) return dirs[0]
  return null
}

/** 递归复制已校验的 Skill 目录到暂存目录（跳过隐藏目录）。 */
async function copySkillTree(sourceDir: string, destinationDir: string): Promise<void> {
  // 创建目标根
  await mkdir(destinationDir, { recursive: true })
  // 读取源目录项
  const entries = await readdir(sourceDir)
  for (const entry of entries) {
    // 跳过隐藏文件/目录
    if (entry.startsWith('.')) continue
    const srcPath = join(sourceDir, entry)
    const destPath = join(destinationDir, entry)
    // 相对路径用于安全检查
    const relPath = relative(sourceDir, srcPath).replace(/\\/g, '/')
    // 路径安全校验
    if (!isSafeSkillRelativePath(relPath)) throw new Error(`非法路径：${relPath}`)
    const s = await lstat(srcPath)
    // 符号链接直接拒绝
    if (s.isSymbolicLink()) throw new Error(`禁止符号链接：${relPath}`)
    // 子目录递归
    if (s.isDirectory()) {
      await copySkillTree(srcPath, destPath)
      continue
    }
    // 普通文件才复制
    if (s.isFile()) await cp(srcPath, destPath)
  }
}

/** 把已校验的目录安装到账号隔离目录并写数据库，失败时回滚旧目录。 */
async function installValidatedSkill(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  userDataDir: string,
  validatedRoot: string,
  loaded: LoadedSkill,
  options: ImportSkillOptions
): Promise<SkillImportResult> {
  // Skill 根目录
  const skillsRoot = getSkillsRoot(userDataDir, scope)
  // 创建根目录
  await mkdir(skillsRoot, { recursive: true })
  // 名称
  const name = loaded.manifest.name
  // 最终目录
  const destDir = join(skillsRoot, name)
  // 暂存目录
  const stagingDir = join(skillsRoot, `.staging-${randomUUID()}`)
  // 备份目录
  const backupDir = join(skillsRoot, `.backup-${randomUUID()}`)
  // 本次信任等级
  const trustLevel: McpTrustLevel = options.trustLevel ?? 'community'
  // 社区来源强制关闭
  const enabled = trustLevel === 'community' ? false : options.enabled !== false
  // 先把文件复制到暂存目录
  await copySkillTree(validatedRoot, stagingDir)
  // 目标目录是否存在
  const hadExisting = await pathExists(destDir)
  // 已有目录先改名备份
  if (hadExisting) await rename(destDir, backupDir)
  try {
    // 暂存目录转正
    await rename(stagingDir, destDir)
    // 组装 manifest 存储内容
    const manifestToStore: Record<string, unknown> = {
      ...(loaded.manifest.extra ?? {}),
      name,
      version: loaded.manifest.version,
      description: loaded.manifest.description,
      tools: loaded.manifest.tools ?? []
    }
    // 写数据库（同名会更新）
    const saved = saveSkillPackage(db, scope, {
      name,
      version: loaded.manifest.version,
      description: loaded.manifest.description,
      manifest: manifestToStore,
      dirPath: destDir,
      enabled,
      trustLevel,
      source: options.source ?? 'manual',
      // 阶段 25：安装官方市场 Skill 时写入市场条目 ID
      marketItemId: options.marketItemId ?? ''
    })
    // 删除旧备份
    if (hadExisting) await rm(backupDir, { recursive: true, force: true })
    // 返回成功结果
    return {
      ok: true,
      message: saved.isUpdate ? 'Skill 已更新' : 'Skill 导入成功',
      skill: toSkillPackageView(saved.record)
    }
  } catch (error) {
    // 回滚：删除新目录
    await rm(destDir, { recursive: true, force: true }).catch(() => undefined)
    // 恢复旧目录
    if (hadExisting) await rename(backupDir, destDir).catch(() => undefined)
    // 清理暂存目录
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    // 返回失败原因
    return { ok: false, message: `Skill 安装失败：${(error as Error).message}` }
  }
}

/** 从本地文件夹导入 Skill。 */
export async function importSkillFromDirectory(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  userDataDir: string,
  sourceDir: string,
  options: ImportSkillOptions = {}
): Promise<SkillImportResult> {
  // 找到 Skill 根
  const root = await resolveSkillRoot(sourceDir)
  if (!root) return { ok: false, message: '文件夹内未找到 SKILL.md' }
  // 先做安全扫描
  const scan = await scanSkillDirectory(root)
  if (!scan.ok) {
    return { ok: false, message: 'Skill 安全扫描未通过', issues: scan.issues }
  }
  // 加载校验 frontmatter 与 manifest（导入允许用户原始文件夹名与 Skill name 不同）
  let loaded: LoadedSkill
  try {
    loaded = await loadSkill(root, { allowDirNameMismatch: true })
  } catch (error) {
    return { ok: false, message: (error as Error).message }
  }
  // 安装
  return installValidatedSkill(db, scope, userDataDir, root, loaded, options)
}

/** 从 ZIP 压缩包导入 Skill。 */
export async function importSkillFromZip(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  userDataDir: string,
  zipPath: string,
  options: ImportSkillOptions = {}
): Promise<SkillImportResult> {
  // Skill 根目录
  const skillsRoot = getSkillsRoot(userDataDir, scope)
  // 创建根目录
  await mkdir(skillsRoot, { recursive: true })
  // 临时解压目录
  const extractDir = join(skillsRoot, `.extract-${randomUUID()}`)
  try {
    // 解压 ZIP
    const extracted = await extractZipToDirectory(zipPath, extractDir)
    // 解压失败直接返回
    if (!extracted.ok) return { ok: false, message: extracted.message }
    // 找到真正根目录
    const root = await resolveSkillRoot(extractDir)
    if (!root) return { ok: false, message: '压缩包内未找到 SKILL.md' }
    // 安全扫描
    const scan = await scanSkillDirectory(root)
    if (!scan.ok) {
      return { ok: false, message: 'Skill 安全扫描未通过', issues: scan.issues }
    }
    // 加载校验（ZIP 顶层目录名可能仍与 SKILL.md name 不同，导入阶段允许并以 name 落库）
    let loaded: LoadedSkill
    try {
      loaded = await loadSkill(root, { allowDirNameMismatch: true })
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
    // 安装（必须 await，否则 finally 会提前删掉解压目录）
    return await installValidatedSkill(db, scope, userDataDir, root, loaded, options)
  } finally {
    // 清理解压临时目录
    await rm(extractDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** 删除受管 Skill 目录：只允许删除 skillsRoot 内的路径，防止误删外部文件。 */
export async function removeManagedSkillDir(
  userDataDir: string,
  scope: { tenantId: string; userId: string },
  dirPath: string
): Promise<void> {
  // 没有目录路径直接返回
  if (!dirPath) return
  // 根目录绝对路径
  const root = resolve(getSkillsRoot(userDataDir, scope))
  // 目标绝对路径
  const target = resolve(dirPath)
  // 必须以 root + 分隔符开头，且不是 root 本身
  if (target !== root && !target.startsWith(root + sep)) return
  // 删除目录
  await rm(target, { recursive: true, force: true }).catch(() => undefined)
}

/** 记录转成 Skill 视图的便捷导出，供 IPC 复用。 */
export { toSkillPackageView }
/** 记录类型导出，供 IPC 使用。 */
export type { SkillPackageRecord }