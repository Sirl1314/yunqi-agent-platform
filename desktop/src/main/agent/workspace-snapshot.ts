/**
 * 工作区快照与命令改动追踪（阶段 20A）：
 * - bash/python 等命令执行前对工作区做轻量索引（相对路径 → size/mtimeMs，快扫不哈希内容）；
 * - 执行后重新扫描并 diff 出 created/modified/deleted 三类改动；
 * - 执行前把将被修改/删除的文件备份到系统临时目录，支持命令级回滚（workspace_rollback）；
 * - 全部上限参数集中在 shared/agent-runtime-limits.ts，禁止散落硬编码。
 */
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'

/** 扫描时跳过的目录名（与产物工作台口径一致，另加所有点开头目录）。 */
const IGNORED_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  '.venv',
  'venv',
  '__pycache__',
  '.idea',
  '.vscode',
  '.next',
  'dist',
  'build',
  '.yunqi',
  '.browser'
])

/** 工作区文件索引：相对路径（正斜杠）→ 大小与修改时间。 */
export interface WorkspaceFileIndex {
  [relPath: string]: { size: number; mtimeMs: number }
}

/** 一次工作区快照（命令执行前生成）。 */
export interface WorkspaceSnapshot {
  /** 快照 ID（随机 UUID）。 */
  id: string
  /** 工作区根目录绝对路径。 */
  workspaceRoot: string
  /** 快照创建时间（毫秒时间戳）。 */
  createdAt: number
  /** 文件索引。 */
  index: WorkspaceFileIndex
  /** 是否因文件数超限提前停止扫描。 */
  truncated: boolean
}

/** 一次命令执行前后的工作区改动集合。 */
export interface WorkspaceChanges {
  /** 新增文件相对路径列表（受展示上限约束）。 */
  created: string[]
  /** 修改文件相对路径列表（受展示上限约束）。 */
  modified: string[]
  /** 删除文件相对路径列表（受展示上限约束）。 */
  deleted: string[]
  /** 新增文件总数（不受展示上限约束）。 */
  createdTotal: number
  /** 修改文件总数。 */
  modifiedTotal: number
  /** 删除文件总数。 */
  deletedTotal: number
  /** 是否因展示上限被截断。 */
  truncated: boolean
}

/** 改动文件备份结果。 */
export interface WorkspaceBackup {
  /** 备份目录绝对路径（系统临时目录下）。 */
  backupDir: string
  /** 已备份的相对路径列表。 */
  backedUp: string[]
  /** 因字节上限未备份的相对路径列表（回滚会部分失效）。 */
  skipped: string[]
  /** 备份总字节数。 */
  bytes: number
}

/** 统一路径分隔符为正斜杠。 */
function normalizeRel(p: string): string {
  // 替换反斜杠为正斜杠
  return p.split(sep).join('/')
}

/** 判断目录名是否应跳过扫描。 */
function shouldSkipDir(name: string): boolean {
  // 点开头目录与固定忽略目录都跳过
  return name.startsWith('.') || IGNORED_DIR_NAMES.has(name)
}

/** 递归扫描工作区，构建轻量文件索引（快扫 size/mtime，不读内容）。 */
export async function scanWorkspace(workspaceRoot: string): Promise<{ index: WorkspaceFileIndex; truncated: boolean }> {
  // 索引结果
  const index: WorkspaceFileIndex = {}
  // 是否超限截断
  let truncated = false
  /** 递归遍历单个目录。 */
  async function walk(dirAbs: string): Promise<void> {
    // 已超限或已截断则停止
    if (truncated || Object.keys(index).length >= AGENT_RUNTIME_LIMITS.workspaceSnapshotMaxFiles) {
      // 标记截断
      truncated = true
      return
    }
    // 读取目录条目
    let entries
    try {
      entries = await readdir(dirAbs, { withFileTypes: true })
    } catch {
      // 目录不可读（权限/删除竞态）忽略
      return
    }
    // 逐条目处理
    for (const entry of entries) {
      // 目录：跳过名单内目录，其余递归
      if (entry.isDirectory()) {
        if (shouldSkipDir(entry.name)) continue
        await walk(join(dirAbs, entry.name))
        continue
      }
      // 非文件（符号链接等）记录为普通文件，读 stat 时跟随链接
      const abs = join(dirAbs, entry.name)
      try {
        // 读取大小与修改时间
        const st = await stat(abs)
        // 只索引文件
        if (!st.isFile()) continue
        // 记录相对路径
        index[normalizeRel(relative(workspaceRoot, abs))] = { size: st.size, mtimeMs: st.mtimeMs }
      } catch {
        // 单文件读取失败忽略
      }
    }
  }
  // 开始扫描
  await walk(workspaceRoot)
  // 返回索引与截断标记
  return { index, truncated }
}

/** 创建一次工作区快照。 */
export async function createWorkspaceSnapshot(workspaceRoot: string): Promise<WorkspaceSnapshot> {
  // 扫描索引
  const { index, truncated } = await scanWorkspace(workspaceRoot)
  // 组装快照对象
  return {
    id: randomUUID(),
    workspaceRoot,
    createdAt: Date.now(),
    index,
    truncated
  }
}

/** 对比前后两个索引，得出改动集合。 */
export function diffWorkspaceIndex(before: WorkspaceFileIndex, after: WorkspaceFileIndex): WorkspaceChanges {
  // 三类改动的完整列表
  const createdAll: string[] = []
  const modifiedAll: string[] = []
  const deletedAll: string[] = []
  // 遍历执行后的索引找新增与修改
  for (const [rel, afterMeta] of Object.entries(after)) {
    // 取执行前元信息
    const beforeMeta = before[rel]
    // 新增：执行前不存在
    if (!beforeMeta) {
      createdAll.push(rel)
      continue
    }
    // 修改：大小或修改时间变化
    if (beforeMeta.size !== afterMeta.size || beforeMeta.mtimeMs !== afterMeta.mtimeMs) {
      modifiedAll.push(rel)
    }
  }
  // 遍历执行前的索引找删除
  for (const rel of Object.keys(before)) {
    // 执行后不存在即为删除
    if (!(rel in after)) deletedAll.push(rel)
  }
  // 展示上限
  const limit = AGENT_RUNTIME_LIMITS.workspaceSnapshotShowMaxFiles
  // 组装结果（列表截断、总数保留）
  return {
    created: createdAll.slice(0, limit),
    modified: modifiedAll.slice(0, limit),
    deleted: deletedAll.slice(0, limit),
    createdTotal: createdAll.length,
    modifiedTotal: modifiedAll.length,
    deletedTotal: deletedAll.length,
    truncated: createdAll.length > limit || modifiedAll.length > limit || deletedAll.length > limit
  }
}

/** 计算快照备份在系统临时目录下的根路径。 */
function snapshotTmpRoot(): string {
  // tmpdir/云栖快照根
  return join(tmpdir(), AGENT_RUNTIME_LIMITS.workspaceSnapshotTmpDirName)
}

/**
 * 命令执行前备份工作区内所有可备份文件（有界：单文件与总字节上限），
 * 执行后 diff 出改动，回滚时从该备份恢复被改/被删文件。
 * 新增文件无需备份（回滚时直接删除）。
 */
export async function backupWorkspaceFiles(
  workspaceRoot: string,
  snapshotId: string
): Promise<WorkspaceBackup> {
  // 备份目录：快照根/<snapshotId>/files
  const backupDir = join(snapshotTmpRoot(), snapshotId, 'files')
  // 确保目录存在
  mkdirSync(backupDir, { recursive: true })
  // 结果
  const result: WorkspaceBackup = { backupDir, backedUp: [], skipped: [], bytes: 0 }
  /** 递归备份单个目录。 */
  async function walk(dirAbs: string): Promise<void> {
    // 读取目录条目
    let entries
    try {
      entries = await readdir(dirAbs, { withFileTypes: true })
    } catch {
      // 目录不可读忽略
      return
    }
    // 逐条目处理
    for (const entry of entries) {
      // 目录：跳过忽略名单，其余递归
      if (entry.isDirectory()) {
        if (shouldSkipDir(entry.name)) continue
        await walk(join(dirAbs, entry.name))
        continue
      }
      // 文件绝对路径
      const abs = join(dirAbs, entry.name)
      try {
        // 读取文件信息
        const st = await stat(abs)
        // 只备份普通文件
        if (!st.isFile()) continue
        // 相对路径
        const rel = normalizeRel(relative(workspaceRoot, abs))
        // 单文件超限跳过
        if (st.size > AGENT_RUNTIME_LIMITS.workspaceSnapshotBackupMaxFileBytes) {
          result.skipped.push(rel)
          continue
        }
        // 累计超限跳过
        if (result.bytes + st.size > AGENT_RUNTIME_LIMITS.workspaceSnapshotBackupMaxBytes) {
          result.skipped.push(rel)
          continue
        }
        // 目标备份路径（保持相对目录结构）
        const dstAbs = join(backupDir, ...rel.split('/'))
        // 确保目标目录存在
        await mkdir(dirname(dstAbs), { recursive: true })
        // 拷贝文件
        await copyFile(abs, dstAbs)
        // 记录备份
        result.backedUp.push(rel)
        result.bytes += st.size
      } catch {
        // 单文件读取失败跳过
        result.skipped.push(normalizeRel(relative(workspaceRoot, abs)))
      }
    }
  }
  // 开始备份
  await walk(workspaceRoot)
  // 返回备份结果
  return result
}

/** 回滚：恢复被改文件、删除新增文件（只能回滚已备份的部分）。 */
export async function restoreWorkspaceFiles(
  workspaceRoot: string,
  backupDir: string,
  changes: WorkspaceChanges
): Promise<{ restored: string[]; failed: string[] }> {
  // 恢复结果
  const restored: string[] = []
  const failed: string[] = []
  // 恢复修改与删除的文件
  for (const rel of [...changes.modified, ...changes.deleted]) {
    // 备份文件路径
    const bakAbs = join(backupDir, ...rel.split('/'))
    // 原文件路径
    const dstAbs = join(workspaceRoot, ...rel.split('/'))
    try {
      // 备份存在才恢复
      if (!existsSync(bakAbs)) {
        failed.push(rel)
        continue
      }
      // 确保目标目录存在
      await mkdir(dirname(dstAbs), { recursive: true })
      // 拷贝回原位置
      await copyFile(bakAbs, dstAbs)
      restored.push(rel)
    } catch {
      // 恢复失败记录
      failed.push(rel)
    }
  }
  // 删除执行后新增的文件
  for (const rel of changes.created) {
    // 新增文件绝对路径
    const abs = join(workspaceRoot, ...rel.split('/'))
    try {
      // 存在才删除
      if (existsSync(abs)) await rm(abs, { force: true })
    } catch {
      // 删除失败记录
      failed.push(rel)
    }
  }
  // 返回恢复结果
  return { restored, failed }
}

/** 清理快照备份目录（回滚完成后或应用退出时调用）。 */
export async function removeWorkspaceBackup(backupDir: string): Promise<void> {
  // 删除备份目录（忽略失败）
  try {
    await rm(backupDir, { recursive: true, force: true })
  } catch {
    // 清理失败不影响主流程
  }
}

/** 应用退出时清理整个快照临时目录。 */
export function cleanupSnapshotTmpRoot(): void {
  // 删除快照根目录（忽略失败）
  try {
    rmSync(snapshotTmpRoot(), { recursive: true, force: true })
  } catch {
    // 清理失败不影响退出
  }
}

/** 命令级快照登记记录：保存快照、改动与备份信息，供 workspace_rollback 回滚。 */
export interface CommandSnapshotRecord {
  /** 快照本体（含工作区根目录，回滚时校验一致性）。 */
  snapshot: WorkspaceSnapshot
  /** 命令执行前后的改动集合。 */
  changes: WorkspaceChanges
  /** 改动文件备份信息。 */
  backup: WorkspaceBackup
  /** 产生改动的工具名。 */
  toolName: string
}

/** 进程内快照注册表（应用生命周期内有效，超出上限删最旧）。 */
const snapshotRegistry = new Map<string, CommandSnapshotRecord>()
/** 注册表最大条数（超出删除最早登记项并清理其备份目录）。 */
const MAX_REGISTRY_RECORDS = 50

/** 登记一条命令快照记录。 */
export function registerCommandSnapshot(record: CommandSnapshotRecord): void {
  // 写入注册表
  snapshotRegistry.set(record.snapshot.id, record)
  // 超出上限时删除最早的记录
  if (snapshotRegistry.size > MAX_REGISTRY_RECORDS) {
    // 取最早插入的键
    const oldestKey = snapshotRegistry.keys().next().value
    // 有值才删除
    if (typeof oldestKey === 'string') {
      // 取出记录以清理备份
      const oldest = snapshotRegistry.get(oldestKey)
      // 从注册表移除
      snapshotRegistry.delete(oldestKey)
      // 异步清理备份目录
      if (oldest) {
        void removeWorkspaceBackup(oldest.backup.backupDir)
      }
    }
  }
}

/** 按快照 ID 查询登记记录。 */
export function getCommandSnapshot(snapshotId: string): CommandSnapshotRecord | undefined {
  // 从注册表查询
  return snapshotRegistry.get(snapshotId)
}

/** 注销一条快照记录并清理备份目录（回滚完成后调用）。 */
export async function unregisterCommandSnapshot(snapshotId: string): Promise<void> {
  // 取出记录
  const record = snapshotRegistry.get(snapshotId)
  // 不存在直接返回
  if (!record) return
  // 从注册表移除
  snapshotRegistry.delete(snapshotId)
  // 清理备份目录
  await removeWorkspaceBackup(record.backup.backupDir)
}
