/**
 * Agent 工作区中间数据层（.agent-data）：
 * - 业务工具返回的完整原始数据先无损落盘，再决定回填模型的形态；
 * - 对象数组自动生成 CSV 表格视图，便于模型用 run_python_script 做统计与筛选；
 * - manifest.json 记录每个数据文件的来源、条数、字段、字符数与路径，跨检查点续跑可继续读取；
 * - 数据文件不可变、不自动清理，避免房产行业大表数据被上下文裁剪切丢。
 */

// 计算内容摘要，确保落盘文件可校验且不可变
import { createHash } from 'node:crypto'
// 文件系统能力：创建目录、写入完整数据与更新索引
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
// 拼接工作区内的相对/绝对路径
import { join } from 'node:path'
// 读取集中配置的数据目录、索引名与阈值
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
// 复用统一的 token 估算与对象数组识别能力
import { collectObjectArrays, estimateTextTokens } from './context-budget'

/** 落盘输入：一次工具调用的完整结果。 */
export interface PersistToolDataInput {
  /** 当前会话工作区根目录（.agent-data 建在其下） */
  workspaceRoot: string
  /** 工具调用 ID，用于生成稳定文件名 */
  callId: string
  /** 工具名称 */
  toolName: string
  /** 工具入参（写入 manifest 摘要，便于追溯来源） */
  args?: unknown
  /** 工具完整结果值（通常是 { ok, data } 或 MCP 包装对象） */
  rawValue: unknown
  /** 是否为失败结果 */
  isError?: boolean
}

/** 落盘后返回给主循环与模型塑形层的数据文件元信息。 */
export interface ToolDataFileMeta {
  /** 完整原始数据文件在工作区内的相对路径（正斜杠） */
  relativePath: string
  /** 主 CSV 表格视图相对路径（有对象数组时提供） */
  tablePath?: string
  /** 所有 CSV 表格视图相对路径 */
  tablePaths?: string[]
  /** 原始业务数据字符数 */
  originalChars: number
  /** 估算 token 数 */
  estimatedTokens: number
  /** 主表记录条数 */
  recordCount?: number
  /** 主表字段名 */
  fields?: string[]
  /** 文件内容 SHA-256 */
  sha256: string
  /** 落盘时间（ISO） */
  savedAt: string
  /** 数据来源（MCP 工具来源或工具名） */
  source: string
  /** 数据摘要说明 */
  summary: string
}

/** 从不可信包装文本中提取来源与内部正文。 */
function extractUntrustedPayload(content: string): { source: string; body: string } | null {
  // 匹配标准包装边界并读取 source 属性
  const matched = content.match(/<untrusted_content\b[^>]*source="([^"]*)"[^>]*>([\s\S]*?)<\/untrusted_content>/i)
  // 未命中标准包装返回 null
  if (!matched) return null
  // 还原可能被转义的闭合标签
  const body = matched[2].replace(/&lt;\/untrusted_content&gt;/gi, '</untrusted_content>')
  // 修整首尾空白，避免 JSON 解析被包装换行干扰
  return { source: matched[1] || 'unknown', body: body.trim() }
}

/** 从工具结果中提取真正需要保存的业务载荷（优先取 MCP 包装内部 JSON）。 */
function extractPersistablePayload(rawValue: unknown): { payload: unknown; source: string } {
  // 默认保存原始结果
  let payload: unknown = rawValue
  // 默认来源为工具外层
  let source = ''
  // 识别标准本地工具结构 { ok, data }
  if (rawValue && typeof rawValue === 'object' && !Array.isArray(rawValue)) {
    // 转成记录对象
    const record = rawValue as Record<string, unknown>
    // 成功结果优先取 data 字段作为业务载荷
    if (record.ok === true && record.data !== undefined) payload = record.data
    // 若 data 是 MCP 不可信包装，则进一步提取内部 JSON/文本
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      // 读取 data 记录
      const dataRecord = payload as Record<string, unknown>
      // 读取 content 字符串
      const content = typeof dataRecord.content === 'string' ? dataRecord.content : ''
      // 命中不可信包装时提取内部业务内容
      if (content) {
        // 提取来源与正文
        const extracted = extractUntrustedPayload(content)
        // 成功提取时替换保存载荷
        if (extracted) {
          // 记录来源
          source = extracted.source
          // 尝试把正文解析为 JSON（真实业务数据）
          try {
            // 解析成功保存完整结构化对象
            payload = JSON.parse(extracted.body)
          } catch {
            // 非 JSON 文本直接保存正文
            payload = extracted.body
          }
        }
      }
    }
  }
  // 返回保存载荷与来源
  return { payload, source }
}

/** 把值安全序列化为写入文件的文本。 */
function serializePayload(payload: unknown): { text: string; extension: '.json' | '.txt' } {
  // 字符串业务载荷按纯文本保存，避免额外 JSON 转义
  if (typeof payload === 'string') return { text: payload, extension: '.txt' }
  // 结构化载荷按 2 空格缩进保存，方便人工与模型按行读取
  try {
    // JSON.stringify 可能返回 undefined
    return { text: JSON.stringify(payload ?? null, null, 2) ?? 'null', extension: '.json' }
  } catch {
    // 循环引用等异常退回字符串保存
    return { text: String(payload ?? ''), extension: '.txt' }
  }
}

/** 生成不覆盖已有文件的路径（同名调用自动追加序号，保证数据文件不可变）。 */
function buildUniqueFilePath(dir: string, baseName: string, extension: string): { absolutePath: string; fileName: string } {
  // 首选文件名
  let fileName = `${baseName}${extension}`
  // 目标绝对路径
  let absolutePath = join(dir, fileName)
  // 同名文件存在时追加序号，绝不覆盖历史数据
  let index = 2
  // 循环直到找到未占用文件名
  while (existsSync(absolutePath)) {
    // 追加序号
    fileName = `${baseName}-${index}${extension}`
    // 重新计算路径
    absolutePath = join(dir, fileName)
    // 序号递增
    index += 1
  }
  // 返回绝对路径与文件名
  return { absolutePath, fileName }
}

/** 把 CSV 单元格转义为合法文本。 */
function escapeCsvCell(value: unknown): string {
  // null/undefined 写空单元格
  if (value === null || value === undefined) return ''
  // 对象/数组序列化为 JSON 字符串
  let text = typeof value === 'object' ? JSON.stringify(value) ?? '' : String(value)
  // 含逗号、引号、换行或回车时用双引号包裹并转义内部引号
  if (/[",\r\n]/.test(text)) text = `"${text.replace(/"/g, '""')}"`
  // 返回转义后的单元格
  return text
}

/** 把对象数组转成 CSV 文本（字段取所有行并集，保留每一行与每一个字段值）。 */
function buildCsvText(rows: Array<Record<string, unknown>>): { csv: string; fields: string[] } {
  // 按首次出现顺序收集所有字段
  const fields: string[] = []
  // 已收集字段集合
  const seen = new Set<string>()
  // 遍历每一行收集字段
  for (const row of rows) {
    // 遍历行字段
    for (const key of Object.keys(row)) {
      // 只添加首次出现的字段
      if (!seen.has(key)) {
        seen.add(key)
        fields.push(key)
      }
    }
  }
  // 输出行数组，第一行为表头
  const lines: string[] = [fields.map((field) => escapeCsvCell(field)).join(',')]
  // 逐行生成记录
  for (const row of rows) {
    // 按表头字段顺序取单元格
    lines.push(fields.map((field) => escapeCsvCell(row[field])).join(','))
  }
  // 返回 CSV 文本与字段列表
  return { csv: lines.join('\n'), fields }
}

/** 截断入参 JSON 摘要用于 manifest。 */
function summarizeArgs(args: unknown, maxChars = 500): string {
  // 未传参数写空串
  if (args === undefined) return ''
  // 序列化参数
  let text = ''
  // 尝试 JSON 序列化
  try {
    // 紧凑 JSON 减少体积
    text = JSON.stringify(args) ?? ''
  } catch {
    // 序列化失败退回字符串
    text = String(args)
  }
  // 超长时截断
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text
}

/** 读取已有 manifest 并返回可追加结构。 */
function readManifest(manifestPath: string): { version: number; updatedAt: string; files: Array<Record<string, unknown>> } {
  // 默认空索引
  const empty = { version: 1, updatedAt: new Date().toISOString(), files: [] as Array<Record<string, unknown>> }
  // 文件不存在直接返回空索引
  if (!existsSync(manifestPath)) return empty
  // 尝试读取并解析
  try {
    // 读取文本
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    // 读取文件列表
    const files = Array.isArray(parsed.files) ? (parsed.files as Array<Record<string, unknown>>) : []
    // 返回规范化结构
    return { version: typeof parsed.version === 'number' ? parsed.version : 1, updatedAt: String(parsed.updatedAt ?? ''), files }
  } catch {
    // 索引损坏时重建空索引，避免阻塞本次数据保存
    return empty
  }
}

/** 原子写入 manifest，降低中途崩溃导致索引损坏的风险。 */
function writeManifestAtomic(manifestPath: string, manifest: { version: number; updatedAt: string; files: Array<Record<string, unknown>> }): void {
  // 临时文件路径（同目录保证 rename 原子性）
  const tempPath = `${manifestPath}.tmp-${process.pid}-${Date.now()}`
  // 写入临时文件
  writeFileSync(tempPath, JSON.stringify(manifest, null, 2), 'utf8')
  // 尝试原子替换
  try {
    // rename 覆盖旧索引
    renameSync(tempPath, manifestPath)
  } catch {
    // Windows 偶发替换失败时直接写回目标文件
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
  }
}

/**
 * 把一次工具调用的完整业务结果保存到工作区 .agent-data：
 * 1. 原始数据写 JSON/TXT；
 * 2. 对象数组自动写 CSV；
 * 3. 更新 manifest.json 索引；
 * 4. 返回相对路径与统计元信息供上下文塑形与历史压缩引用。
 */
export function persistToolData(input: PersistToolDataInput): ToolDataFileMeta {
  // 工作区根目录不能为空
  const workspaceRoot = String(input.workspaceRoot || '').trim()
  // 缺少工作区时抛出可读错误，由调用方决定降级
  if (!workspaceRoot) throw new Error('工作区根目录为空，无法保存中间数据')
  // 数据目录绝对路径
  const dataDir = join(workspaceRoot, AGENT_RUNTIME_LIMITS.toolDataDir)
  // 递归创建目录
  mkdirSync(dataDir, { recursive: true })
  // 清洗 callId 为安全文件名
  const safeCallId =
    String(input.callId || '')
      .replace(/[^A-Za-z0-9._-]/g, '_')
      .slice(0, 80) || `call-${Date.now()}`
  // 提取业务载荷与来源
  const extracted = extractPersistablePayload(input.rawValue)
  // 序列化完整载荷
  const serialized = serializePayload(extracted.payload)
  // 生成不覆盖已有文件的原始数据路径
  const rawFile = buildUniqueFilePath(dataDir, safeCallId, serialized.extension)
  // 写入完整数据文件
  writeFileSync(rawFile.absolutePath, serialized.text, 'utf8')
  // 基准文件名（去掉扩展名）用于 CSV 命名
  const baseName = rawFile.fileName.replace(/\.(json|txt)$/i, '')
  // 原始数据字符数
  const originalChars = serialized.text.length
  // 估算 token
  const estimatedTokens = estimateTextTokens(serialized.text)
  // 计算 SHA-256 指纹
  const sha256 = createHash('sha256').update(serialized.text, 'utf8').digest('hex')
  // 收集载荷中的对象数组
  const arrayHits = collectObjectArrays(extracted.payload, 3)
  // 主表字段列表
  let fields: string[] | undefined
  // 主表记录条数
  let recordCount: number | undefined
  // 数据摘要
  let summary = ''
  // 所有生成的 CSV 相对路径
  const tablePaths: string[] = []
  // 逐个对象数组生成 CSV
  for (let index = 0; index < arrayHits.length; index += 1) {
    // 当前数组
    const hit = arrayHits[index]
    // 空数组不生成 CSV
    if (!hit || hit.rows.length === 0) continue
    // 生成 CSV 文本与字段
    const csvResult = buildCsvText(hit.rows)
    // 生成不覆盖已有文件的 CSV 路径（第一个表用简洁名，其余追加序号）
    const csvFile = buildUniqueFilePath(dataDir, index === 0 ? baseName : `${baseName}.${index + 1}`, '.csv')
    // 写入 CSV 文件
    writeFileSync(csvFile.absolutePath, csvResult.csv, 'utf8')
    // 记录相对路径（统一正斜杠，便于跨平台与模型识别）
    const relativeCsvPath = `${AGENT_RUNTIME_LIMITS.toolDataDir}/${csvFile.fileName}`
    // 追加路径
    tablePaths.push(relativeCsvPath)
    // 第一个表作为主表
    if (index === 0) {
      // 保存字段
      fields = csvResult.fields
      // 保存记录数
      recordCount = hit.rows.length
      // 生成摘要文本
      summary = `共 ${hit.rows.length} 条记录，${csvResult.fields.length} 个字段`
    }
  }
  // 没有对象数组时根据载荷类型生成摘要
  if (!summary) {
    // 数组但不是对象行
    if (Array.isArray(extracted.payload)) summary = `数组共 ${extracted.payload.length} 项`
    // 字符串载荷
    else if (typeof extracted.payload === 'string') summary = `文本内容共 ${extracted.payload.length} 字符`
    // 对象载荷
    else if (extracted.payload && typeof extracted.payload === 'object') summary = '结构化对象数据（完整内容已保存）'
    // 其他基础类型
    else summary = '工具结果已完整保存'
  }
  // 若载荷本身带 summary 字段则优先补充到摘要中
  if (extracted.payload && typeof extracted.payload === 'object' && !Array.isArray(extracted.payload)) {
    // 读取 summary 字段
    const payloadSummary = (extracted.payload as Record<string, unknown>).summary
    // 合法的简短字符串追加进摘要
    if (typeof payloadSummary === 'string' && payloadSummary.trim()) {
      // 拼接业务摘要与行数信息
      summary = `${payloadSummary.trim().slice(0, 200)}${recordCount !== undefined ? `；${summary}` : ''}`
    }
  }
  // 落盘时间
  const savedAt = new Date().toISOString()
  // 原始数据相对路径
  const relativePath = `${AGENT_RUNTIME_LIMITS.toolDataDir}/${rawFile.fileName}`
  // 数据来源：MCP 提取来源优先，否则用工具名
  const source = extracted.source || input.toolName || 'unknown'
  // 组装返回元信息
  const meta: ToolDataFileMeta = {
    relativePath,
    ...(tablePaths[0] ? { tablePath: tablePaths[0] } : {}),
    ...(tablePaths.length > 0 ? { tablePaths } : {}),
    originalChars,
    estimatedTokens,
    ...(recordCount !== undefined ? { recordCount } : {}),
    ...(fields !== undefined ? { fields } : {}),
    sha256,
    savedAt,
    source,
    summary
  }
  // 读取现有 manifest
  const manifestPath = join(dataDir, AGENT_RUNTIME_LIMITS.toolDataManifestName)
  // 已有索引结构
  const manifest = readManifest(manifestPath)
  // 追加本次文件记录
  manifest.files.push({
    callId: input.callId,
    toolName: input.toolName,
    source,
    argsSummary: summarizeArgs(input.args),
    savedAt,
    relativePath,
    tablePath: meta.tablePath ?? '',
    tablePaths,
    originalChars,
    estimatedTokens,
    recordCount: recordCount ?? null,
    fields: fields ?? [],
    sha256,
    summary,
    isError: Boolean(input.isError)
  })
  // 更新索引时间
  manifest.updatedAt = savedAt
  // 写入 manifest
  writeManifestAtomic(manifestPath, manifest)
  // 返回元信息
  return meta
}