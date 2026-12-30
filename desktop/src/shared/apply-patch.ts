/**
 * 结构化批量补丁解析与应用（阶段 19B）：
 * - 对齐 Codex `apply_patch` 的文本补丁格式，支持一次补丁内新增、更新、删除多个文件；
 * - 解析与应用均为纯函数，供主进程工具、权限门控路径提取与离线单测共用；
 * - 更新采用上下文行唯一匹配，找不到或命中多处时返回可读错误，避免静默改错位置；
 * - 本模块不触碰文件系统，路径沙盒校验、受保护路径检查、写盘与回滚由主进程工具负责。
 */
import { AGENT_RUNTIME_LIMITS } from './agent-runtime-limits'

/** 单个更新块：oldLines 为上下文 + 删除行，newLines 为上下文 + 新增行。 */
export interface ApplyPatchHunk {
  /** 匹配原文所需的行（上下文行 + 删除行） */
  oldLines: string[]
  /** 替换后的行（上下文行 + 新增行） */
  newLines: string[]
  /** @@ 后可选的段落说明（不参与匹配，仅用于错误提示） */
  section?: string
}

/** 解析后的单文件操作。 */
export type ApplyPatchOperation =
  | { kind: 'add'; path: string; content: string; lineCount: number }
  | { kind: 'delete'; path: string }
  | { kind: 'update'; path: string; hunks: ApplyPatchHunk[] }

/** 补丁解析结果。 */
export type ApplyPatchParseResult =
  | { ok: true; operations: ApplyPatchOperation[] }
  | { ok: false; error: string }

/** 单文件内容应用补丁的结果。 */
export type ApplyPatchContentResult =
  | { ok: true; content: string; replacements: number }
  | { ok: false; error: string }

/** 文件头部行正则：匹配 Add File / Update File / Delete File。 */
const FILE_HEADER_PATTERN = /^\*\*\* (Add File|Update File|Delete File):\s*(.+?)\s*$/

/** 从补丁文本中提取所有涉及路径（供权限门控做工作区边界与受保护路径检查）。 */
export function extractPatchPaths(patch: string): string[] {
  // 非字符串按空串处理
  const text = typeof patch === 'string' ? patch : ''
  // 按行扫描文件头
  const paths: string[] = []
  // 去重集合
  const seen = new Set<string>()
  // 逐行查找文件头
  for (const rawLine of text.replace(/\r\n?/g, '\n').split('\n')) {
    // 尝试匹配文件头
    const matched = rawLine.match(FILE_HEADER_PATTERN)
    // 不匹配则继续
    if (!matched) continue
    // 取路径
    const path = matched[2].trim()
    // 跳过空路径
    if (!path) continue
    // 已记录则跳过
    if (seen.has(path)) continue
    // 记录去重
    seen.add(path)
    // 追加路径
    paths.push(path)
  }
  // 返回提取结果
  return paths
}

/** 解析补丁文本为结构化文件操作列表。 */
export function parseApplyPatch(patch: string): ApplyPatchParseResult {
  // 校验输入类型
  if (typeof patch !== 'string' || patch.trim() === '') return { ok: false, error: 'patch 不能为空' }
  // 限制补丁总字符数，防止异常大文本占用内存
  if (patch.length > AGENT_RUNTIME_LIMITS.applyPatchMaxChars) {
    return { ok: false, error: `patch 过长（上限 ${AGENT_RUNTIME_LIMITS.applyPatchMaxChars} 字符）` }
  }
  // 统一换行并拆行
  const rawLines = patch.replace(/\r\n?/g, '\n').split('\n')
  // 找到 Begin Patch 行（允许前后空行）
  let startIndex = -1
  // 逐行寻找开始标记
  for (let index = 0; index < rawLines.length; index += 1) {
    // 去掉首尾空白比较
    const trimmed = rawLines[index].trim()
    // 跳过空行
    if (!trimmed) continue
    // 首个非空行必须是 Begin Patch
    if (trimmed === '*** Begin Patch') {
      startIndex = index
      break
    }
    // 不是开始标记直接报错
    return { ok: false, error: '补丁必须以 *** Begin Patch 开头' }
  }
  // 没找到开始标记
  if (startIndex < 0) return { ok: false, error: '缺少 *** Begin Patch 开始标记' }
  // 找到 End Patch 行
  let endIndex = -1
  // 从开始标记之后寻找结束标记
  for (let index = startIndex + 1; index < rawLines.length; index += 1) {
    // 找到结束标记
    if (rawLines[index].trim() === '*** End Patch') {
      endIndex = index
      break
    }
  }
  // 没找到结束标记
  if (endIndex < 0) return { ok: false, error: '缺少 *** End Patch 结束标记' }
  // 结束标记后只允许空行
  for (let index = endIndex + 1; index < rawLines.length; index += 1) {
    // 发现非空内容报错
    if (rawLines[index].trim() !== '') return { ok: false, error: '*** End Patch 之后存在多余内容' }
  }
  // 截取补丁主体行
  const body = rawLines.slice(startIndex + 1, endIndex)
  // 操作列表
  const operations: ApplyPatchOperation[] = []
  // 已出现路径集合（同一补丁内每个路径只允许出现一次）
  const seenPaths = new Set<string>()
  // 当前正在解析的文件操作类型
  let currentKind: 'add' | 'update' | 'delete' | null = null
  // 当前文件路径
  let currentPath = ''
  // 新增文件的内容行
  let addLines: string[] = []
  // 当前更新块列表
  let updateHunks: ApplyPatchHunk[] = []
  // 当前 hunk 的上下文与增删行
  let hunkOld: string[] = []
  // 当前 hunk 的新增行
  let hunkNew: string[] = []
  // 当前 hunk 是否已有实际增删变化
  let hunkChanged = false
  // 当前 hunk 的 @@ 段落说明
  let hunkSection = ''
  // 刷新当前收集中的 hunk 到 updateHunks
  const flushHunk = (): string | null => {
    // 没有内容无需刷新
    if (hunkOld.length === 0 && hunkNew.length === 0) return null
    // 只有上下文没有实际增删，视为无效块
    if (!hunkChanged) return '更新块缺少 + 或 - 行，至少需要一处增删变化'
    // 保存 hunk
    updateHunks.push({ oldLines: hunkOld, newLines: hunkNew, section: hunkSection || undefined })
    // 重置当前 hunk 状态
    hunkOld = []
    hunkNew = []
    hunkChanged = false
    hunkSection = ''
    // 返回成功
    return null
  }
  // 保存正在解析的文件操作
  const flushFile = (): string | null => {
    // 没有当前文件直接返回
    if (!currentKind) return null
    // 更新文件先刷新最后一个 hunk
    if (currentKind === 'update') {
      // 刷新末尾块
      const hunkError = flushHunk()
      // 块非法返回错误
      if (hunkError) return hunkError
      // 至少需要一个更新块
      if (updateHunks.length === 0) return `更新文件 ${currentPath} 缺少修改块`
      // 记录更新操作
      operations.push({ kind: 'update', path: currentPath, hunks: updateHunks })
    } else if (currentKind === 'add') {
      // 新增文件内容统一补一个结尾换行（空文件保持空串）
      const content = addLines.length > 0 ? `${addLines.join('\n')}\n` : ''
      // 记录新增操作
      operations.push({ kind: 'add', path: currentPath, content, lineCount: addLines.length })
    } else {
      // 记录删除操作
      operations.push({ kind: 'delete', path: currentPath })
    }
    // 重置当前文件状态
    currentKind = null
    currentPath = ''
    addLines = []
    updateHunks = []
    hunkOld = []
    hunkNew = []
    hunkChanged = false
    hunkSection = ''
    // 返回成功
    return null
  }
  // 逐行解析主体
  for (let index = 0; index < body.length; index += 1) {
    // 当前原始行
    const line = body[index]
    // 匹配文件头
    const header = line.match(FILE_HEADER_PATTERN)
    // 遇到新文件头时先保存上一个文件
    if (header) {
      // 保存上一个文件
      const flushError = flushFile()
      // 上一个文件非法则返回错误
      if (flushError) return { ok: false, error: flushError }
      // 解析操作类型
      currentKind = header[1] === 'Add File' ? 'add' : header[1] === 'Update File' ? 'update' : 'delete'
      // 取文件路径
      currentPath = header[2].trim()
      // 路径不能为空或包含 NUL
      if (!currentPath || currentPath.includes('\0')) return { ok: false, error: '文件路径不能为空或包含非法字符' }
      // 同一补丁禁止重复操作同一路径
      if (seenPaths.has(currentPath)) return { ok: false, error: `同一补丁内重复操作路径：${currentPath}` }
      // 记录路径
      seenPaths.add(currentPath)
      // 文件数量上限校验
      if (seenPaths.size > AGENT_RUNTIME_LIMITS.applyPatchMaxFiles) {
        return { ok: false, error: `单个补丁最多操作 ${AGENT_RUNTIME_LIMITS.applyPatchMaxFiles} 个文件` }
      }
      // 进入下一个文件行
      continue
    }
    // 文件头之前不允许出现内容
    if (!currentKind) {
      // 跳过文件之间的空行
      if (line.trim() === '') continue
      // 其他内容报错
      return { ok: false, error: `补丁第 ${startIndex + 2 + index} 行无法识别：内容必须位于文件头下` }
    }
    // 解析新增文件内容
    if (currentKind === 'add') {
      // 空行视为空内容行（宽容常见模型输出）
      if (line === '') {
        addLines.push('')
        continue
      }
      // 必须以 + 开头
      if (!line.startsWith('+')) {
        return { ok: false, error: `新增文件 ${currentPath} 的内容行必须以 + 开头：${line.slice(0, 60)}` }
      }
      // 去掉前导 + 记录内容
      addLines.push(line.slice(1))
      continue
    }
    // 解析删除文件：不允许附带内容
    if (currentKind === 'delete') {
      // 空行忽略
      if (line.trim() === '') continue
      // 其他内容报错
      return { ok: false, error: `删除文件 ${currentPath} 不需要内容行：${line.slice(0, 60)}` }
    }
    // 解析更新文件：处理 @@ 块标记
    if (line.startsWith('@@')) {
      // 先保存上一个块
      const hunkError = flushHunk()
      // 块非法返回错误
      if (hunkError) return { ok: false, error: `更新文件 ${currentPath}：${hunkError}` }
      // 记录 @@ 后可选的段落说明
      hunkSection = line.slice(2).trim()
      continue
    }
    // 处理无换行标记行（\ No newline at end of file）：忽略，保持换行策略由工具统一处理
    if (line.startsWith('\\')) continue
    // 处理上下文行
    if (line.startsWith(' ')) {
      // 去掉前导空格保留原始缩进
      const content = line.slice(1)
      // 上下文行同时进入旧文本与新文本
      hunkOld.push(content)
      hunkNew.push(content)
      continue
    }
    // 宽容模型把空上下文行输出为空字符串
    if (line === '') {
      hunkOld.push('')
      hunkNew.push('')
      continue
    }
    // 处理删除行
    if (line.startsWith('-')) {
      hunkOld.push(line.slice(1))
      hunkChanged = true
      continue
    }
    // 处理新增行
    if (line.startsWith('+')) {
      hunkNew.push(line.slice(1))
      hunkChanged = true
      continue
    }
    // 其他前缀无法识别
    return { ok: false, error: `更新文件 ${currentPath} 存在无法识别的补丁行（应以空格、+ 或 - 开头）：${line.slice(0, 60)}` }
  }
  // 保存最后一个文件操作
  const finalError = flushFile()
  // 返回解析错误
  if (finalError) return { ok: false, error: finalError }
  // 没有任何操作直接报错
  if (operations.length === 0) return { ok: false, error: '补丁中没有任何文件操作' }
  // 返回解析成功的操作列表
  return { ok: true, operations }
}

/** 在行数组中从 startIndex 开始查找连续片段第一次出现的位置，找不到返回 -1。 */
function indexOfLines(lines: string[], target: string[], startIndex: number): number {
  // 目标为空不合法
  if (target.length === 0) return -1
  // 从起始位置遍历到可容纳目标的最后位置
  for (let index = startIndex; index <= lines.length - target.length; index += 1) {
    // 假设当前位置匹配
    let matched = true
    // 逐行比较
    for (let offset = 0; offset < target.length; offset += 1) {
      // 任一行不一致则失败
      if (lines[index + offset] !== target[offset]) {
        matched = false
        break
      }
    }
    // 匹配返回当前位置
    if (matched) return index
  }
  // 未找到返回 -1
  return -1
}

/**
 * 把更新块应用到单个文件文本。
 * 每个块必须在当前位置之后唯一匹配；多处匹配会报错并要求模型补充上下文，避免误改。
 */
export function applyPatchToContent(original: string, hunks: ApplyPatchHunk[], path = ''): ApplyPatchContentResult {
  // 检测原文件换行风格
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  // 是否以换行结尾
  const hadTrailingNewline = original.endsWith('\n')
  // 拆分为规范化行数组（去掉末尾换行产生的空元素）
  const normalized = original.replace(/\r\n?/g, '\n')
  // 行列表
  const lines = normalized === '' ? [] : normalized.split('\n')
  // 若原文以换行结尾，split 会产生末尾空串，移除它保持行语义
  if (lines.length > 0 && lines[lines.length - 1] === '' && hadTrailingNewline) lines.pop()
  // 当前搜索游标（保证多个块按文件顺序应用）
  let cursor = 0
  // 替换次数统计
  let replacements = 0
  // 依次应用每个块
  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
    // 当前块
    const hunk = hunks[hunkIndex]
    // 当前块无删除/上下文无法定位
    if (hunk.oldLines.length === 0) {
      return { ok: false, error: `${path ? `${path}：` : ''}第 ${hunkIndex + 1} 个修改块缺少上下文或删除行` }
    }
    // 从游标开始查找第一次匹配位置
    const firstIndex = indexOfLines(lines, hunk.oldLines, cursor)
    // 找不到匹配
    if (firstIndex < 0) {
      return { ok: false, error: `${path ? `${path}：` : ''}第 ${hunkIndex + 1} 个修改块未找到匹配上下文，请先用 file_read 确认最新内容并补充上下文行` }
    }
    // 检查从游标开始是否存在第二处匹配（上下文不唯一）
    const secondIndex = indexOfLines(lines, hunk.oldLines, firstIndex + 1)
    // 多处匹配则拒绝静默选择
    if (secondIndex >= 0) {
      return { ok: false, error: `${path ? `${path}：` : ''}第 ${hunkIndex + 1} 个修改块上下文不唯一，请增加更多上下文行后重试` }
    }
    // 用新行替换旧行
    lines.splice(firstIndex, hunk.oldLines.length, ...hunk.newLines)
    // 更新游标到替换后的末尾
    cursor = firstIndex + hunk.newLines.length
    // 替换次数加一
    replacements += 1
  }
  // 空文件结果保持空串
  if (lines.length === 0) return { ok: true, content: '', replacements }
  // 拼回文本：保留原换行风格与原结尾换行状态
  const content = lines.join(eol) + (hadTrailingNewline ? eol : '')
  // 返回应用结果
  return { ok: true, content, replacements }
}