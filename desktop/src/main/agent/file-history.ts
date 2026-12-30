/**
 * 文件修改历史与回滚（阶段 14B）：
 * - file_write / file_edit / apply_patch 写入前记录原文与写入后文本，按会话隔离存到用户数据目录；
 * - 每个变更生成轻量 diff 摘要，供桌面端展示“改了什么”；
 * - 支持一键回滚到修改前版本（原文件不存在则删除新文件）；
 * - 只记录内置文本文件工具的修改，bash/python 直接写文件仍走命令执行授权与审计。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { FileChangeView } from '@shared/models'
import { isPathWithin, normalizePathForCompare } from '../security/workspace-paths'

/** 单份快照保存的最大文本长度，超过时放弃保存并在记录中标记。 */
const MAX_SNAPSHOT_CHARS = 2_000_000
/** 每个会话最多保留的变更记录数，超出时删除最旧记录。 */
const MAX_CHANGES_PER_CONVERSATION = 100

/** 写入一条文件变更记录的入参。 */
export interface RecordFileChangeInput {
  // 工作区根目录（回滚时校验工作区未切换）
  workspaceRoot: string
  // 文件绝对路径
  absPath: string
  // 相对工作区路径（统一 / 分隔）
  relativePath: string
  // 修改类型
  operation: 'create' | 'overwrite' | 'append' | 'edit' | 'delete' | 'revert'
  // 修改前文本；文件原本不存在为 null
  beforeContent: string | null
  // 修改后文本
  afterContent: string
}

/** 存储中的完整变更记录（含快照正文，不直接回传渲染层）。 */
interface StoredFileChange extends FileChangeView {
  // 工作区根目录
  workspaceRoot: string
  // 文件绝对路径
  absPath: string
  // 修改前正文
  beforeContent: string | null
  // 修改后正文
  afterContent: string
}

/** 生成简单 diff 文本：保留前后公共部分，中间变化行用 - / + 标出。 */
export function buildSimpleLineDiff(before: string | null, after: string): { diff: string; addedLines: number; removedLines: number } {
  // 原文本为空按空行数组处理
  const beforeLines = before === null ? [] : before.replace(/\r\n?/g, '\n').split('\n')
  // 新文本拆行
  const afterLines = after.replace(/\r\n?/g, '\n').split('\n')
  // 计算公共前缀长度
  let prefix = 0
  // 逐行比较前缀
  while (prefix < beforeLines.length && prefix < afterLines.length && beforeLines[prefix] === afterLines[prefix]) prefix += 1
  // 计算公共后缀长度（不能与前缀重叠）
  let suffix = 0
  // 逐行比较后缀
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1
  }
  // 被删除的中间行
  const removed = before === null ? [] : beforeLines.slice(prefix, beforeLines.length - suffix)
  // 新增的中间行
  const added = afterLines.slice(prefix, afterLines.length - suffix)
  // 上下文行号
  const startLine = Math.max(1, prefix)
  // 变更区块行
  const chunk: string[] = [`@@ -${before === null ? 0 : startLine},${removed.length} +${startLine},${added.length} @@`]
  // 删除行加前缀
  for (const line of removed.slice(0, 200)) chunk.push(`- ${line}`)
  // 新增行加前缀
  for (const line of added.slice(0, 200)) chunk.push(`+ ${line}`)
  // 超长 diff 追截断提示
  if (removed.length > 200 || added.length > 200) chunk.push('... diff 过长，仅展示前 200 行变更')
  // 没有差异时给提示
  if (removed.length === 0 && added.length === 0) chunk.push('(内容无差异)')
  // 返回 diff 文本与统计
  return { diff: chunk.join('\n'), addedLines: added.length, removedLines: removed.length }
}

/** 将文件变更记录按会话存储到用户数据目录。 */
export class FileHistoryStore {
  // 当前会话历史目录
  private readonly dir: string
  // 当前会话 ID
  private readonly conversationId: string

  /** 创建存储实例。 */
  constructor(baseDir: string, conversationId: string) {
    // 按会话分目录隔离，防止跨会话看到或回滚彼此修改
    this.dir = join(baseDir, conversationId)
    // 保存会话 ID 用于返回视图
    this.conversationId = conversationId
  }

  /** 确保历史目录存在。 */
  private ensureDir(): void {
    // 递归创建目录
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true })
  }

  /** 读取单个变更文件；不存在或损坏返回 null。 */
  private readRecord(id: string): StoredFileChange | null {
    // 只允许安全 ID 字符，防止路径穿越
    if (!/^[a-zA-Z0-9-]+$/.test(id)) return null
    // 变更文件路径
    const filePath = join(this.dir, `${id}.json`)
    // 文件不存在返回 null
    if (!existsSync(filePath)) return null
    try {
      // 解析 JSON 并返回
      return JSON.parse(readFileSync(filePath, 'utf8')) as StoredFileChange
    } catch {
      // 损坏记录忽略
      return null
    }
  }

  /** 阶段 17E：读取某条变更记录的前后正文快照（用于产物版本对比）。 */
  getSnapshots(id: string): { beforeContent: string | null; afterContent: string; path: string } | null {
    // 读取内部记录
    const record = this.readRecord(id)
    // 不存在返回 null
    if (!record) return null
    // 返回快照正文与路径
    return { beforeContent: record.beforeContent, afterContent: record.afterContent, path: record.path }
  }

  /** 列出当前会话全部文件变更（最新在前）。 */
  list(): FileChangeView[] {
    // 目录不存在直接返回空
    if (!existsSync(this.dir)) return []
    try {
      // 读取所有变更记录并过滤合法 JSON
      const records = readdirSync(this.dir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => this.readRecord(name.slice(0, -5)))
        .filter((item): item is StoredFileChange => item !== null)
      // 按时间倒序
      records.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      // 去掉正文快照后返回渲染层
      return records.map((item) => this.toView(item))
    } catch {
      // 读取失败返回空列表
      return []
    }
  }

  /** 把内部记录裁剪成渲染层视图。 */
  private toView(record: StoredFileChange): FileChangeView {
    // 重新计算 diff 防止旧数据缺少统计
    const diffInfo = buildSimpleLineDiff(record.beforeContent, record.afterContent)
    // 返回视图字段
    return {
      id: record.id,
      conversationId: record.conversationId,
      path: record.path,
      operation: record.operation,
      beforeExisted: record.beforeExisted,
      addedLines: record.addedLines ?? diffInfo.addedLines,
      removedLines: record.removedLines ?? diffInfo.removedLines,
      diff: record.diff ?? diffInfo.diff,
      createdAt: record.createdAt,
      reverted: record.reverted === true
    }
  }

  /** 记录一次文件修改并返回视图；记录失败不抛异常，避免影响主任务。 */
  record(input: RecordFileChangeInput): FileChangeView | null {
    try {
      // 确保目录存在
      this.ensureDir()
      // 超大文本不保存完整快照，避免历史目录无限膨胀
      if (input.afterContent.length > MAX_SNAPSHOT_CHARS || (input.beforeContent?.length ?? 0) > MAX_SNAPSHOT_CHARS) {
        return null
      }
      // 计算 diff 与统计
      const diffInfo = buildSimpleLineDiff(input.beforeContent, input.afterContent)
      // 生成记录 ID
      const id = randomUUID()
      // 组装存储记录
      const record: StoredFileChange = {
        id,
        conversationId: this.conversationId,
        path: input.relativePath.replace(/\\/g, '/'),
        operation: input.operation,
        beforeExisted: input.beforeContent !== null,
        addedLines: diffInfo.addedLines,
        removedLines: diffInfo.removedLines,
        diff: diffInfo.diff,
        createdAt: new Date().toISOString(),
        reverted: false,
        workspaceRoot: input.workspaceRoot,
        absPath: input.absPath,
        beforeContent: input.beforeContent,
        afterContent: input.afterContent
      }
      // 写入变更文件
      writeFileSync(join(this.dir, `${id}.json`), JSON.stringify(record), 'utf8')
      // 清理超出上限的旧记录
      this.trimOldRecords()
      // 返回渲染层视图
      return this.toView(record)
    } catch {
      // 记录失败不影响文件写入本身
      return null
    }
  }

  /** 删除当前会话最旧的多余记录。 */
  private trimOldRecords(): void {
    try {
      // 读取全部文件名
      const files = readdirSync(this.dir).filter((name) => name.endsWith('.json'))
      // 未超过上限直接返回
      if (files.length <= MAX_CHANGES_PER_CONVERSATION) return
      // 读取每条记录的创建时间用于排序
      const items = files
        .map((name) => ({ name, createdAt: this.readRecord(name.slice(0, -5))?.createdAt ?? '' }))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      // 删除超出上限的最旧记录
      for (const item of items.slice(0, files.length - MAX_CHANGES_PER_CONVERSATION)) {
        rmSync(join(this.dir, item.name), { force: true })
      }
    } catch {
      // 清理失败忽略
    }
  }

  /**
   * 回滚指定变更：把文件恢复为修改前内容；原文件不存在则删除。
   * 返回回滚结果；工作区已切换或当前内容已被后续修改时拒绝，避免静默覆盖新改动。
   */
  revert(id: string, expectedWorkspaceRoot: string): { ok: boolean; message?: string; path?: string } {
    // 读取记录
    const record = this.readRecord(id)
    // 记录不存在
    if (!record) return { ok: false, message: '找不到这条文件修改记录' }
    // 已回滚过
    if (record.reverted) return { ok: false, message: '该修改已经回滚过' }
    // 工作区必须与记录时一致
    if (normalizePathForCompare(expectedWorkspaceRoot) !== normalizePathForCompare(record.workspaceRoot)) {
      return { ok: false, message: '当前工作区与修改发生时不一致，无法回滚' }
    }
    // 目标文件必须仍在工作区内
    if (!isPathWithin(record.workspaceRoot, record.absPath)) return { ok: false, message: '记录路径超出当前工作区，拒绝回滚' }
    try {
      // 当前文件内容
      const currentExists = existsSync(record.absPath)
      // 当前内容（不存在按空串）
      const currentContent = currentExists ? readFileSync(record.absPath, 'utf8') : null
      // 阶段 19B：删除操作的修改后状态是文件不存在，其余操作比较文件当前内容
      const mutatedAfterRecord =
        record.operation === 'delete' ? currentExists : currentContent !== record.afterContent
      // 如果文件在修改后又被改过，拒绝静默覆盖后续改动
      if (record.operation !== 'revert' && mutatedAfterRecord) {
        return { ok: false, message: '文件在该次修改后又被改动过，请先确认最新内容再手动处理' }
      }
      // 按修改前状态恢复
      if (record.beforeContent === null) {
        // 原来不存在则删除文件
        if (existsSync(record.absPath)) rmSync(record.absPath, { force: true })
      } else {
        // 恢复原内容
        mkdirSync(join(record.absPath, '..'), { recursive: true })
        writeFileSync(record.absPath, record.beforeContent, 'utf8')
      }
      // 更新记录状态为已回滚
      record.reverted = true
      // 写回记录
      writeFileSync(join(this.dir, `${record.id}.json`), JSON.stringify(record), 'utf8')
      // 返回成功
      return { ok: true, path: record.path }
    } catch (error) {
      // 回滚异常返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '回滚失败' }
    }
  }
}