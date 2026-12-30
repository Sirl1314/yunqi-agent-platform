/**
 * 会话内产物引用提取（阶段 19D，产物登记契约修复）：
 * - 从 Agent 工具返回结果中提取“本次运行新生成的相对工作区文件路径”，
 *   用于在消息流内直接展示可预览/点开的产物卡片（与产物工作台共用同一份工作区文件）；
 * - 统一显式产物契约：任意工具在结果顶层或 data 中返回 artifacts 数组即自动登记为产物，
 *   不再只依赖按工具名硬编码的白名单（避免新增写图工具漏登记）；
 * - 未显式返回 artifacts 的旧工具继续走原有分支兼容，失败结果（ok=false）不视为产物；
 * - 文件类型分类集中在 resolveMessageArtifactKind，避免各调用点散落扩展名判断。
 */
import type { MessageArtifactKind, MessageArtifactView } from './models'
import { isValuationReportTool } from './valuation-report-export'

/** 产物存在性修复：单次消息产物存在性校验请求的最大路径数量（主进程与渲染层共用同一上限）。 */
export const ARTIFACT_EXISTENCE_QUERY_LIMIT = 200

/** 图片扩展名（与产物工作台预览口径对齐）。 */
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg'])
/** 文本/代码扩展名（可在消息流内直接内联预览）。 */
const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.log', '.xml', '.yaml', '.yml', '.toml', '.ini',
  '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.vue', '.py', '.sh', '.ps1', '.bat', '.sql'
])
/** 现代 Office 扩展名（可提取文本预览）。 */
const OFFICE_EXTS = new Set(['.docx', '.xlsx', '.pptx'])

/** 提取文件扩展名并统一小写（不含点）。 */
function extOf(relativePath: string): string {
  // 取最后一个点之后的内容并转小写
  const idx = relativePath.lastIndexOf('.')
  // 无扩展名返回空串
  if (idx <= 0) return ''
  // 返回带点的小写扩展名
  return relativePath.slice(idx).toLowerCase()
}

/** 根据相对路径判断消息流内产物类别。 */
export function resolveMessageArtifactKind(relativePath: string): MessageArtifactKind {
  // 取扩展名
  const ext = extOf(relativePath)
  // 图片
  if (IMAGE_EXTS.has(ext)) return 'image'
  // 文本与代码
  if (TEXT_EXTS.has(ext)) return 'text'
  // PDF 独立一类（内置 PDF 查看器预览）
  if (ext === '.pdf') return 'pdf'
  // 现代 Office（提取文本预览）
  if (OFFICE_EXTS.has(ext)) return 'office'
  // 其他二进制/未知
  return 'other'
}

/** 从文件相对路径提取文件名（统一正斜杠）。 */
function nameOf(relativePath: string): string {
  // 统一分隔符
  const normalized = relativePath.replace(/\\/g, '/')
  // 取最后一段
  const parts = normalized.split('/').filter(Boolean)
  // 返回最后一段（空则返回原路径）
  return parts.length > 0 ? parts[parts.length - 1] : normalized
}

/** 把一个相对工作区路径组装成产物引用；空路径或非法路径返回 null。 */
function toArtifactRef(relativePath: string, source: string): MessageArtifactView | null {
  // 去首尾空白并统一正斜杠
  const normalized = relativePath.trim().replace(/\\/g, '/')
  // 空路径忽略
  if (!normalized) return null
  // 绝对路径或穿越路径不作为消息流内产物展示（产物必须落在工作区内）
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.split('/').includes('..')) {
    return null
  }
  // 组装产物引用
  return {
    relativePath: normalized,
    name: nameOf(normalized),
    kind: resolveMessageArtifactKind(normalized),
    source
  }
}

/** 从任意值安全取出字符串。 */
function asString(value: unknown): string {
  // 非字符串返回空串
  return typeof value === 'string' ? value : ''
}

/** 从任意值安全取出对象。 */
function asRecord(value: unknown): Record<string, unknown> | null {
  // 非对象返回 null
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

/** 提取结果里 data 字段（部分工具把路径放在 data.path）。 */
function dataOf(result: Record<string, unknown>): Record<string, unknown> | null {
  // 取 data 字段并转对象
  return asRecord(result.data)
}

/**
 * 统一显式产物契约：读取工具结果里显式声明的 artifacts 数组并转换成产物引用。
 * 支持字符串路径或 { path | relativePath, source? } 对象，同时兼容顶层 artifacts 与 data.artifacts。
 */
function extractExplicitArtifacts(result: Record<string, unknown>, fallbackSource: string): MessageArtifactView[] {
  // 候选数组：结果顶层 artifacts 与 data.artifacts（估值报告沿用 data.artifacts）
  const candidates: unknown[] = [result.artifacts, dataOf(result)?.artifacts]
  // 累计产物引用
  const refs: MessageArtifactView[] = []
  // 逐个候选数组解析
  for (const list of candidates) {
    // 非数组跳过
    if (!Array.isArray(list)) continue
    // 逐项解析
    for (const item of list) {
      // 对象形态允许携带 path / relativePath / source
      const itemRecord = asRecord(item)
      // 字符串项直接作为相对路径，对象项优先读取 path 再读取 relativePath
      const path = typeof item === 'string' ? item : asString(itemRecord?.path) || asString(itemRecord?.relativePath)
      // 单项声明的来源优先，否则回退到工具名（估价报告映射为 valuation_report）
      const source = asString(itemRecord?.source) || fallbackSource
      // 组装产物引用（绝对路径与穿越路径会被拒绝）
      const ref = toArtifactRef(path, source)
      // 有效引用才加入
      if (ref) refs.push(ref)
    }
  }
  // 返回显式声明的产物引用
  return refs
}

/**
 * 从单个工具调用结果提取产物相对路径列表。
 * 只识别明确会写工作区文件的工具；其它工具返回空列表。
 */
export function extractArtifactRefs(toolName: string, result: unknown): MessageArtifactView[] {
  // 工具失败不产生产物
  const record = asRecord(result)
  // 非对象或明确失败直接返回空
  if (!record || record.ok === false) return []
  // 统一显式产物契约优先：工具在结果里返回 artifacts 即登记为产物，无需再改下方工具名白名单
  const explicitRefs = extractExplicitArtifacts(record, isValuationReportTool(toolName) ? 'valuation_report' : toolName)
  // 显式声明了产物时直接返回（browser_save_image、估价报告及后续新增写文件工具走这里）
  if (explicitRefs.length > 0) return explicitRefs
  // 累计产物引用
  const refs: MessageArtifactView[] = []
  // file_write / file_edit：路径在 data.path
  if (toolName === 'file_write' || toolName === 'file_edit') {
    // 取 data.path
    const path = asString(dataOf(record)?.path)
    // 有效路径才加入
    const ref = toArtifactRef(path, toolName)
    if (ref) refs.push(ref)
  } else if (toolName === 'apply_patch') {
    // apply_patch：files 数组，跳过 delete 操作
    const files = dataOf(record)?.files
    // 逐文件提取
    if (Array.isArray(files)) {
      for (const item of files) {
        // 删除操作不视为产物
        const fileRecord = asRecord(item)
        if (!fileRecord || fileRecord.operation === 'delete') continue
        // 提取路径
        const ref = toArtifactRef(asString(fileRecord.path), toolName)
        if (ref) refs.push(ref)
      }
    }
  } else if (toolName === 'browser_screenshot' || toolName === 'browser_save_image') {
    // 浏览器截图 / 原图下载：保存路径在顶层 path（browser_save_image 优先走显式 artifacts 契约，这里兼容旧结果）
    const ref = toArtifactRef(asString(record.path), toolName)
    if (ref) refs.push(ref)
  } else if (toolName === 'image_view') {
    // image_view：读取的图片路径在 data.path（读取的是已有图片，仍作为可预览产物展示）
    const ref = toArtifactRef(asString(dataOf(record)?.path), toolName)
    if (ref) refs.push(ref)
  } else if (isValuationReportTool(toolName)) {
    // 估价报告自动导出：主循环把导出的 Markdown / PDF 相对路径挂到 data.artifacts（字符串数组）
    const artifacts = dataOf(record)?.artifacts
    // 逐个路径转换为产物引用
    if (Array.isArray(artifacts)) {
      for (const item of artifacts) {
        // 只接受字符串路径
        const ref = toArtifactRef(asString(item), 'valuation_report')
        if (ref) refs.push(ref)
      }
    }
  } else if (toolName === 'bash_tool' || toolName === 'run_python_script') {
    // 阶段 20A：命令改动追踪，从 result.data.changes 提取新增/修改文件作为产物
    const changes = asRecord(dataOf(record)?.changes)
    // 改动对象存在才提取
    if (changes) {
      // 新增文件数组
      const created = changes.created
      // 修改文件数组
      const modified = changes.modified
      // 逐项提取（新增优先，修改次之）
      for (const list of [Array.isArray(created) ? created : [], Array.isArray(modified) ? modified : []]) {
        for (const item of list) {
          // 只接受字符串路径
          const ref = toArtifactRef(asString(item), toolName)
          if (ref) refs.push(ref)
        }
      }
    }
  }
  // 返回提取结果
  return refs
}

/** 是否为浏览器内部中间截图（.browser/ 下由 browser_screenshot 生成的观察用截图）。 */
function isIntermediateBrowserScreenshot(ref: MessageArtifactView): boolean {
  // 只把来源为浏览器截图且落在内部 .browser/ 目录的图片视为中间观察产物
  return ref.kind === 'image' && ref.source === 'browser_screenshot' && ref.relativePath.startsWith('.browser/')
}

/**
 * 阶段 21O：过滤消息流内待展示的产物，避免同一张图既以浏览器中间截图又以最终保存图片重复展示。
 * 规则：同一条消息里若已有非 .browser 内部目录的最终图片产物，则隐藏 .browser/ 下的中间观察截图；
 * 如果这条消息只有浏览器截图（用户就是让截图），全部保留正常展示。
 */
export function filterDisplayArtifacts(items: MessageArtifactView[]): MessageArtifactView[] {
  // 是否已存在最终图片产物（不在 .browser/ 内部目录的图片）
  const hasFinalImage = items.some((ref) => ref.kind === 'image' && !isIntermediateBrowserScreenshot(ref))
  // 没有最终图片时保留全部（包括纯截图任务）
  if (!hasFinalImage) return items
  // 有最终图片时滤掉内部观察截图，只展示最终交付图片与其它文档产物
  return items.filter((ref) => !isIntermediateBrowserScreenshot(ref))
}

/** 按相对路径去重合并多批产物引用（同一路径只保留首次出现的来源）。 */
export function mergeArtifactRefs(batches: MessageArtifactView[][]): MessageArtifactView[] {
  // 已见路径集合
  const seen = new Set<string>()
  // 合并结果
  const merged: MessageArtifactView[] = []
  // 逐批追加
  for (const batch of batches) {
    for (const ref of batch) {
      // 已存在则跳过
      if (seen.has(ref.relativePath)) continue
      // 记录并加入
      seen.add(ref.relativePath)
      merged.push(ref)
    }
  }
  // 返回去重后的产物列表
  return merged
}
