/**
 * 写子 Agent 隔离工作区与 diff 合并审批（阶段 16D）：
 * - 参考 Claude Code subagents + git worktree / Codex 隔离工作目录思路，但采用跨平台可用的目录副本隔离：
 *   在 userData/tenants/<tenant>/users/<user>/subagent-worktrees/<conversationId>/<runId>/workspace 下创建副本，
 *   写子 Agent 的沙盒根目录指向该副本，完全不能直接改写主工作区；
 * - 复制时排除 .git、node_modules 等大体积目录、受保护凭证路径与符号链接，并受文件数/总字节数上限约束；
 * - 运行结束计算与主工作区的差异（manifest 哈希 + 统一 diff 预览），交由用户审批；
 * - 合并前检查基线冲突与受保护路径，原子写入并通过审计记录留痕；拒绝/失败后清理隔离目录。
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
import type { SubagentMergeDiffView, SubagentMergeFileView } from '../../shared/models'
import { evaluateProtectedPath } from './security/protected-path'
import { isPathWithin } from '../security/workspace-paths'

/** 创建隔离工作区的入参。 */
export interface CreateSubagentWorkspaceInput {
  /** 桌面端 userData 根目录 */
  userDataDir: string
  /** 租户 + 用户作用域 */
  scope: { tenantId: string; userId: string }
  /** 当前会话 ID，隔离目录按会话分组便于排查与清理 */
  conversationId: string
  /** 主工作区根目录 */
  baseRoot: string
  /** 子 Agent 定义或默认类型标识，仅用于目录命名与审计 */
  subagentType: string
}

/** 隔离工作区创建结果。 */
export interface CreateSubagentWorkspaceResult {
  /** 是否创建成功 */
  ok: boolean
  /** 失败原因 */
  error?: string
  /** 隔离工作区根目录（传给写子 Agent 沙盒） */
  workspaceRoot?: string
  /** 隔离工作区外层目录（含 manifest.json，清理时删除整个目录） */
  worktreeDir?: string
  /** 隔离工作区唯一 ID */
  worktreeId?: string
  /** 复制时记录的主工作区基线清单：相对路径 -> 哈希与大小 */
  baseManifest?: Record<string, { sha256: string; size: number }>
  /** 被排除或超限跳过的文件数量，便于向用户说明 */
  skippedCount?: number
}

/** 隔离工作区差异与合并结果。 */
export interface SubagentWorkspaceDiff extends SubagentMergeDiffView {
  /** 相对路径变更明细（未截断的原始文件清单，用于合并） */
  allFiles: SubagentMergeFileView[]
  /** 新增行总数 */
  totalAdditions: number
  /** 删除行总数 */
  totalDeletions: number
}

/** 合并操作结果。 */
export interface MergeSubagentWorkspaceResult {
  /** 是否合并成功 */
  ok: boolean
  /** 失败原因或冲突说明 */
  error?: string
  /** 基线冲突路径列表 */
  conflicts?: string[]
  /** 成功合并的文件数量 */
  mergedCount?: number
}

/** 复制工作区时跳过的目录名（小写比较）：版本库、依赖、缓存等大体积或敏感目录。 */
const SKIPPED_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '.pnpm-store'
])

/** 计算单文件 SHA-256（流式大文件由 copy 限制控制，读取 buffer 即可）。 */
function sha256File(absPath: string): string {
  // 读取文件内容
  const buffer = readFileSync(absPath)
  // 返回十六进制摘要
  return createHash('sha256').update(buffer).digest('hex')
}

/** 判断文件是否可能是二进制（包含 NUL 字节）。 */
function isBinaryBuffer(buffer: Buffer): boolean {
  // 取前 8KB 检查 NUL 字节即可
  const limit = Math.min(buffer.length, 8192)
  // 逐字节检查
  for (let index = 0; index < limit; index += 1) {
    // 命中 NUL 判定二进制
    if (buffer[index] === 0) return true
  }
  // 未命中按文本处理
  return false
}

/** 规范化相对工作区路径为 / 分隔并校验不越界。 */
function toSafeRelative(absPath: string, root: string): string | null {
  // 统一解析根目录与目标路径
  const rootAbs = resolve(root)
  const targetAbs = resolve(absPath)
  // 不在根目录内直接返回 null
  if (!isPathWithin(rootAbs, targetAbs)) return null
  // inode 相对路径统一用 / 分隔
  const relativePath = targetAbs.slice(rootAbs.length).replace(/^[\\/]+/, '').replace(/\\/g, '/')
  // 空路径（根目录）不当作文件
  if (!relativePath) return null
  // 逐段检查 .. 与空段
  if (relativePath.split('/').some((part) => part === '..' || part === '')) return null
  // 返回安全相对路径
  return relativePath
}

/**
 * 递归复制主工作区到隔离目录并记录基线清单。
 * 不计入 manifest 的文件（受保护/符号链接/跳过目录）不会参与合并，保证安全边界一致。
 */
function copyWorkspaceRecursive(
  sourceRoot: string,
  destinationRoot: string,
  baseRoot: string,
  baseManifest: Record<string, { sha256: string; size: number }>,
  state: { files: number; bytes: number; skipped: number }
): { ok: boolean; error?: string } {
  // 读取目录条目（排序保证稳定）
  const entries = readdirSync(sourceRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  // 逐项处理
  for (const entry of entries) {
    // 拼接源路径与目标路径
    const src = join(sourceRoot, entry.name)
    const dest = join(destinationRoot, entry.name)
    // 跳过符号链接（不跟随，避免把工作区外文件带入隔离区）
    if (entry.isSymbolicLink()) {
      state.skipped += 1
      continue
    }
    // 跳过受保护路径（.env / 密钥等，子 Agent 不应看到）
    if (evaluateProtectedPath(src, baseRoot).protected) {
      state.skipped += 1
      continue
    }
    // 目录分支
    if (entry.isDirectory()) {
      // 跳过依赖/版本库/缓存目录
      if (SKIPPED_DIR_NAMES.has(entry.name.toLowerCase())) {
        state.skipped += 1
        continue
      }
      // 目标目录不存在则创建
      if (!existsSync(dest)) mkdirSync(dest, { recursive: true })
      // 递归复制子目录
      const child = copyWorkspaceRecursive(src, dest, baseRoot, baseManifest, state)
      // 子目录失败直接向上返回
      if (!child.ok) return child
      continue
    }
    // 只处理普通文件
    if (!entry.isFile()) continue
    // 读取文件信息
    const stats = lstatSync(src)
    // 文件数超限
    if (state.files + 1 > AGENT_RUNTIME_LIMITS.subagentWorktreeMaxFiles) {
      return {
        ok: false,
        error: `工作区文件超过隔离副本上限（${AGENT_RUNTIME_LIMITS.subagentWorktreeMaxFiles} 个），无法创建写子 Agent 隔离目录`
      }
    }
    // 总字节数超限
    if (state.bytes + stats.size > AGENT_RUNTIME_LIMITS.subagentWorktreeMaxBytes) {
      return {
        ok: false,
        error: `工作区体积超过隔离副本上限（${Math.round(AGENT_RUNTIME_LIMITS.subagentWorktreeMaxBytes / 1024 / 1024)} MB），无法创建写子 Agent 隔离目录`
      }
    }
    // 复制文件内容
    copyFileSync(src, dest)
    // 计算相对路径并记录基线哈希（相对主工作区根目录，保证子目录递归路径完整）
    const relativePath = toSafeRelative(src, baseRoot)
    if (relativePath) baseManifest[relativePath] = { sha256: sha256File(src), size: stats.size }
    // 累计计数
    state.files += 1
    state.bytes += stats.size
  }
  // 全部完成
  return { ok: true }
}

/** 创建写子 Agent 的隔离工作区副本。 */
export function createSubagentIsolatedWorkspace(
  input: CreateSubagentWorkspaceInput
): CreateSubagentWorkspaceResult {
  try {
    // 主工作区必须是已存在目录
    if (!existsSync(input.baseRoot) || !statSync(input.baseRoot).isDirectory()) {
      return { ok: false, error: '主工作区目录不存在，无法创建写子 Agent 隔离目录' }
    }
    // 清理标识中的不安全字符，用于目录命名
    const safeType = (input.subagentType || 'write').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'write'
    // 生成隔离运行 ID
    const worktreeId = `${safeType}-${Date.now()}-${randomUUID().slice(0, 8)}`
    // 隔离外层目录：按租户/用户/会话/运行 ID 分层，避免跨账号或跨会话碰撞
    const worktreeDir = resolve(
      join(
        input.userDataDir,
        'tenants',
        input.scope.tenantId,
        'users',
        input.scope.userId,
        'subagent-worktrees',
        input.conversationId,
        worktreeId
      )
    )
    // 隔离工作区根目录
    const workspaceRoot = join(worktreeDir, 'workspace')
    // 创建隔离目录
    mkdirSync(workspaceRoot, { recursive: true })
    // 记录基线清单
    const baseManifest: Record<string, { sha256: string; size: number }> = {}
    // 复制统计
    const state = { files: 0, bytes: 0, skipped: 0 }
    // 递归复制
    const baseRootAbs = resolve(input.baseRoot)
    const copied = copyWorkspaceRecursive(baseRootAbs, workspaceRoot, baseRootAbs, baseManifest, state)
    // 复制失败时清理半成品目录
    if (!copied.ok) {
      rmSync(worktreeDir, { recursive: true, force: true })
      return { ok: false, error: copied.error || '创建隔离工作区失败' }
    }
    // 把基线清单写到隔离外层目录（不在子 Agent 沙盒根内），便于崩溃后排查
    writeFileSync(join(worktreeDir, 'manifest.json'), JSON.stringify(baseManifest), 'utf8')
    // 返回成功结果
    return {
      ok: true,
      workspaceRoot,
      worktreeDir,
      worktreeId,
      baseManifest,
      skippedCount: state.skipped
    }
  } catch (error) {
    // 异常转可读失败
    return { ok: false, error: error instanceof Error ? error.message : '创建隔离工作区异常' }
  }
}

/** 递归收集目录内全部普通文件（排除跳过的目录与受保护路径），返回相对路径 -> 绝对路径。 */
function collectWorkspaceFiles(
  root: string,
  currentDir = root,
  output: Record<string, string> = {}
): Record<string, string> {
  // 目录不存在直接返回
  if (!existsSync(currentDir)) return output
  // 读取条目并排序
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  // 逐项处理
  for (const entry of entries) {
    // 拼接绝对路径
    const abs = join(currentDir, entry.name)
    // 跳过符号链接
    if (entry.isSymbolicLink()) continue
    // 目录分支
    if (entry.isDirectory()) {
      // 跳过依赖与缓存目录
      if (SKIPPED_DIR_NAMES.has(entry.name.toLowerCase())) continue
      // 跳过受保护目录（如 .git/.ssh 等）
      if (evaluateProtectedPath(abs, root).protected) continue
      // 递归收集
      collectWorkspaceFiles(root, abs, output)
      continue
    }
    // 只处理普通文件
    if (!entry.isFile()) continue
    // 跳过受保护文件
    if (evaluateProtectedPath(abs, root).protected) continue
    // 计算安全相对路径
    const relativePath = toSafeRelative(abs, root)
    // 记录相对路径到绝对路径
    if (relativePath) output[relativePath] = abs
  }
  // 返回收集结果
  return output
}

/** 生成不依赖第三方库的轻量统一 diff 文本（LCS 动态规划上限内逐行比较）。 */
function buildUnifiedDiff(
  relativePath: string,
  beforeText: string | null,
  afterText: string | null
): { patch: string; additions: number; deletions: number } {
  // 旧文本拆行，新增文件视为空数组
  const beforeLines = beforeText === null ? [] : beforeText.replace(/\r\n?/g, '\n').split('\n')
  // 新文本拆行，删除文件视为空数组
  const afterLines = afterText === null ? [] : afterText.replace(/\r\n?/g, '\n').split('\n')
  // 行数过大时用简化摘要，防止 O(n*m) 内存爆炸
  const maxLcsLines = 600
  // 统计增删行数
  let additions = 0
  let deletions = 0
  // 尝试走 LCS 精确 diff
  if (beforeLines.length <= maxLcsLines && afterLines.length <= maxLcsLines) {
    // 动态规划表：dp[i][j] 表示 before[i:] 与 after[j:] 的 LCS 长度
    const rows = beforeLines.length + 1
    const cols = afterLines.length + 1
    // 用一维数组压平存储
    const dp = new Uint16Array(rows * cols)
    // 自底向上填表
    for (let i = beforeLines.length - 1; i >= 0; i -= 1) {
      for (let j = afterLines.length - 1; j >= 0; j -= 1) {
        // 相同行继承右下角 LCS + 1
        if (beforeLines[i] === afterLines[j]) dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1
        // 不同行取下方与右方的较大值
        else dp[i * cols + j] = Math.max(dp[(i + 1) * cols + j], dp[i * cols + (j + 1)])
      }
    }
    // 回溯产出变更行
    const body: string[] = []
    let i = 0
    let j = 0
    // 逐行比较
    while (i < beforeLines.length && j < afterLines.length) {
      // 相同行跳过（不输出上下文，保持预览紧凑）
      if (beforeLines[i] === afterLines[j]) {
        i += 1
        j += 1
        continue
      }
      // 下方值更大代表旧行被删除
      if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        body.push(`- ${beforeLines[i]}`)
        deletions += 1
        i += 1
      } else {
        // 否则代表新行被添加
        body.push(`+ ${afterLines[j]}`)
        additions += 1
        j += 1
      }
    }
    // 处理剩余旧行
    while (i < beforeLines.length) {
      body.push(`- ${beforeLines[i]}`)
      deletions += 1
      i += 1
    }
    // 处理剩余新行
    while (j < afterLines.length) {
      body.push(`+ ${afterLines[j]}`)
      additions += 1
      j += 1
    }
    // 没有变更时返回空串
    if (body.length === 0) return { patch: '', additions: 0, deletions: 0 }
    // 控制单文件输出行数
    const chunk = body.slice(0, 400)
    // 超长加截断提示
    if (body.length > 400) chunk.push(`... 该文件还有 ${body.length - 400} 行变更未展示`)
    // 拼接统一 diff 头
    return {
      patch: [`--- a/${relativePath}`, `+++ b/${relativePath}`, ...chunk].join('\n'),
      additions,
      deletions
    }
  }
  // 超大文件：只统计行数变化并给提示，不做逐行 LCS
  additions = afterText === null ? 0 : afterLines.length
  deletions = beforeText === null ? 0 : beforeLines.length
  // 返回概览 patch
  return {
    patch: [`--- a/${relativePath}`, `+++ b/${relativePath}`, `@@ 文件过大，仅展示汇总：-${deletions} 行 / +${additions} 行 @@`].join('\n'),
    additions,
    deletions
  }
}

/** 计算隔离工作区相对主工作区的差异。 */
export function computeSubagentWorkspaceDiff(baseRoot: string, isolatedRoot: string): SubagentWorkspaceDiff {
  // 收集主工作区与隔离工作区文件清单
  const beforeFiles = collectWorkspaceFiles(resolve(baseRoot))
  const afterFiles = collectWorkspaceFiles(resolve(isolatedRoot))
  // 全部相对路径并集并排序
  const allPaths = [...new Set([...Object.keys(beforeFiles), ...Object.keys(afterFiles)])].sort((a, b) => a.localeCompare(b))
  // 全部变更文件明细
  const allFiles: SubagentMergeFileView[] = []
  // diff 片段列表
  const patchParts: string[] = []
  // 总增删行数
  let totalAdditions = 0
  let totalDeletions = 0
  // 是否截断
  let truncated = false
  // 预览文件数上限
  const maxPreviewFiles = AGENT_RUNTIME_LIMITS.subagentDiffMaxFiles
  // 逐路径比较
  for (const relativePath of allPaths) {
    // 源文件绝对路径
    const beforeAbs = beforeFiles[relativePath]
    // 目标文件绝对路径
    const afterAbs = afterFiles[relativePath]
    // 是否存在
    const beforeExists = Boolean(beforeAbs)
    const afterExists = Boolean(afterAbs)
    // 两侧都存在时先比大小与哈希，快速跳过未变更文件
    if (beforeExists && afterExists) {
      try {
        // 大小不同一定变更
        const beforeStats = statSync(beforeAbs)
        const afterStats = statSync(afterAbs)
        // 大小与哈希都一致说明没变
        if (beforeStats.size === afterStats.size && sha256File(beforeAbs) === sha256File(afterAbs)) continue
      } catch {
        // 读取失败按变更处理，后续合并阶段会再次校验
      }
    }
    // 变更类型
    const kind: SubagentMergeFileView['kind'] = !beforeExists ? 'added' : !afterExists ? 'deleted' : 'modified'
    // 文件明细默认值
    const fileView: SubagentMergeFileView = { path: relativePath, kind, additions: 0, deletions: 0 }
    // 尝试读取内容生成文本 diff
    try {
      // 单文件大小限制
      const maxFileBytes = AGENT_RUNTIME_LIMITS.subagentDiffMaxFileBytes
      // 读取前后 buffer（不存在按 null）
      const beforeBuffer = beforeExists ? readFileSync(beforeAbs) : null
      const afterBuffer = afterExists ? readFileSync(afterAbs) : null
      // 判断是否二进制或超限
      const tooLarge =
        (beforeBuffer !== null && beforeBuffer.length > maxFileBytes) ||
        (afterBuffer !== null && afterBuffer.length > maxFileBytes)
      const binary =
        (beforeBuffer !== null && isBinaryBuffer(beforeBuffer)) ||
        (afterBuffer !== null && isBinaryBuffer(afterBuffer))
      // 二进制或过大只记录变更，不生成逐行 diff
      if (tooLarge || binary) {
        fileView.binary = true
        // 记录估算行数（二进制记 0）
        fileView.additions = afterExists && !binary ? afterBuffer!.toString('utf8').split('\n').length : 0
        fileView.deletions = beforeExists && !binary ? beforeBuffer!.toString('utf8').split('\n').length : 0
        // 预览中给摘要行
        if (allFiles.length < maxPreviewFiles) {
          patchParts.push(`--- a/${relativePath}\n+++ b/${relativePath}\n@@ ${kind === 'added' ? '新增' : kind === 'deleted' ? '删除' : '修改'}${binary ? '二进制' : '超大'}文件（${afterBuffer?.length ?? 0} 字节） @@`)
        }
      } else {
        // 文本文件生成逐行 diff
        const diff = buildUnifiedDiff(
          relativePath,
          beforeBuffer === null ? null : beforeBuffer.toString('utf8'),
          afterBuffer === null ? null : afterBuffer.toString('utf8')
        )
        fileView.additions = diff.additions
        fileView.deletions = diff.deletions
        // 预览文件数未超限且 patch 非空才加入
        if (allFiles.length < maxPreviewFiles && diff.patch) patchParts.push(diff.patch)
      }
    } catch {
      // 读文件失败标记二进制摘要，避免整个 diff 失败
      fileView.binary = true
    }
    // 累计增删行数
    totalAdditions += fileView.additions
    totalDeletions += fileView.deletions
    // 加入完整变更清单
    allFiles.push(fileView)
  }
  // 组装完整 patch 并按最大字符数截断
  let patch = patchParts.join('\n\n')
  const maxChars = AGENT_RUNTIME_LIMITS.subagentDiffMaxPreviewChars
  // 超出字符限制截断并标记
  if (patch.length > maxChars) {
    patch = `${patch.slice(0, maxChars)}\n\n... diff 过长，仅展示前 ${maxChars} 个字符`
    truncated = true
  }
  // 文件数超过预览上限截断文件清单
  const previewFiles = allFiles.slice(0, maxPreviewFiles)
  // 文件数超限也标记截断
  if (allFiles.length > maxPreviewFiles) truncated = true
  // 返回结果
  return {
    files: previewFiles,
    patch,
    truncated,
    allFiles,
    totalAdditions,
    totalDeletions
  }
}

/** 判断隔离工作区是否有任何变更。 */
export function hasSubagentWorkspaceChanges(diff: SubagentWorkspaceDiff): boolean {
  // 有文件变更即存在改动
  return diff.allFiles.length > 0
}

/**
 * 把隔离工作区改动合并回主工作区：
 * - 逐文件检查主工作区当前哈希是否等于基线，发现并发修改即判定冲突，整批拒绝不部分写入；
 * - 拒绝受保护路径与路径穿越，防止子 Agent 借合并注入 .git/.env 等文件；
 * - 允许新增/修改/删除，写入采用临时文件 + rename 原子替换。
 */
export function mergeSubagentWorkspace(input: {
  baseRoot: string
  isolatedRoot: string
  baseManifest: Record<string, { sha256: string; size: number }>
  diff: SubagentWorkspaceDiff
}): MergeSubagentWorkspaceResult {
  try {
    // 解析主工作区与隔离工作区绝对路径
    const baseRoot = resolve(input.baseRoot)
    const isolatedRoot = resolve(input.isolatedRoot)
    // 无变更视为成功
    if (input.diff.allFiles.length === 0) return { ok: true, mergedCount: 0 }
    // 冲突路径列表
    const conflicts: string[] = []
    // 第一遍：校验所有变更文件，任何一项不合法或冲突就整批拒绝
    for (const file of input.diff.allFiles) {
      // 统一相对路径并拒绝绝对路径/穿越
      const relativePath = file.path.replace(/\\/g, '/')
      // 分段校验
      const segments = relativePath.split('/')
      if (!relativePath || relativePath.startsWith('/') || /^[A-Za-z]:/.test(relativePath) || segments.some((part) => part === '..' || part === '')) {
        return { ok: false, error: `子 Agent 合并路径不合法：${file.path}` }
      }
      // 主工作区目标路径
      const targetAbs = resolve(baseRoot, ...segments)
      // 目标必须位于主工作区内部
      if (!isPathWithin(baseRoot, targetAbs)) return { ok: false, error: `子 Agent 合并路径越界：${file.path}` }
      // 受保护路径拒绝合并
      const protectedResult = evaluateProtectedPath(targetAbs, baseRoot)
      if (protectedResult.protected) {
        return { ok: false, error: `子 Agent 合并命中受保护路径「${file.path}」：${protectedResult.reason || '策略拒绝'}` }
      }
      // 隔离区源路径（删除文件时不需要）
      if (file.kind !== 'deleted') {
        // 隔离区源文件
        const sourceAbs = resolve(isolatedRoot, ...segments)
        // 源文件必须位于隔离区内
        if (!isPathWithin(isolatedRoot, sourceAbs)) return { ok: false, error: `隔离区源路径越界：${file.path}` }
        // 源文件必须存在且为普通文件
        if (!existsSync(sourceAbs) || !lstatSync(sourceAbs).isFile()) {
          return { ok: false, error: `隔离区缺少待合并文件：${file.path}` }
        }
      }
      // 基线冲突检查：主工作区当前文件哈希必须与创建隔离副本时一致
      const expected = input.baseManifest[relativePath]
      // 当前主工作区文件是否存在
      const existsNow = existsSync(targetAbs)
      // 当前哈希（文件不存在为 null）
      const currentHash = existsNow ? sha256File(targetAbs) : null
      // 期望哈希（文件原本不存在为 null）
      const expectedHash = expected ? expected.sha256 : null
      // 不一致即冲突
      if (currentHash !== expectedHash) conflicts.push(file.path)
    }
    // 存在冲突整批拒绝，返回清晰冲突列表
    if (conflicts.length > 0) {
      return {
        ok: false,
        error: `主工作区以下文件在子 Agent 运行期间被修改，无法自动合并：${conflicts.slice(0, 10).join('、')}${conflicts.length > 10 ? ` 等 ${conflicts.length} 个文件` : ''}`,
        conflicts
      }
    }
    // 第二遍：应用所有变更
    let mergedCount = 0
    for (const file of input.diff.allFiles) {
      // 统一相对路径分段
      const segments = file.path.replace(/\\/g, '/').split('/')
      // 目标绝对路径
      const targetAbs = resolve(baseRoot, ...segments)
      // 主工作区根目录（防止路径解析成根）
      if (targetAbs === baseRoot) return { ok: false, error: `非法合并目标：${file.path}` }
      // 删除分支
      if (file.kind === 'deleted') {
        // 文件存在才删除
        if (existsSync(targetAbs)) unlinkSync(targetAbs)
        mergedCount += 1
        continue
      }
      // 隔离区源文件路径
      const sourceAbs = resolve(isolatedRoot, ...segments)
      // 目标父目录
      const parentDir = dirname(targetAbs)
      // 父目录不存在则递归创建
      if (!existsSync(parentDir)) mkdirSync(parentDir, { recursive: true })
      // 临时文件路径，用于原子替换
      const tempAbs = `${targetAbs}.yunqi-merge-${randomUUID().slice(0, 8)}.tmp`
      // 复制源文件到临时文件
      copyFileSync(sourceAbs, tempAbs)
      // 原子重命名到目标路径
      renameSync(tempAbs, targetAbs)
      mergedCount += 1
    }
    // 返回成功
    return { ok: true, mergedCount }
  } catch (error) {
    // 异常转可读错误
    return { ok: false, error: error instanceof Error ? error.message : '合并子 Agent 改动异常' }
  }
}

/** 清理隔离工作区目录（整个 worktreeDir，含 manifest.json 与 workspace）。 */
export function cleanupSubagentWorktree(worktreeDir: string | undefined | null): void {
  // 空路径忽略
  if (!worktreeDir) return
  try {
    // 仅允许清理位于 subagent-worktrees 目录下的路径，防止误删用户目录
    const resolved = resolve(worktreeDir)
    // 路径分隔符统一后检查标记目录段
    if (!resolved.replace(/\\/g, '/').includes('/subagent-worktrees/')) return
    // 递归强制删除
    rmSync(resolved, { recursive: true, force: true })
  } catch {
    // 清理失败不影响主流程
  }
}