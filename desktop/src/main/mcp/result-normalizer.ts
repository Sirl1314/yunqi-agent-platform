/**
 * MCP 工具结果标准化与产物解析（纯函数模块，不依赖 electron / MCP SDK，便于离线单测）。
 * - 保留 MCP 规范中的多类型 content 块：text / image / resource_link / resource(内嵌文本)；
 * - 保留 structuredContent，避免只拼接文本导致结构化高信号字段丢失；
 * - 图片内容块按受限大小落盘到工作区，resource_link 指向工作区本地文件时登记为产物；
 * - 模型可见载荷优先紧凑 JSON，并附加内部字段 _artifacts / _resourceLinks。
 */
// 文件系统操作：创建媒体目录、写入图片字节、校验本地资源文件
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
// 路径处理：拼接媒体目录、解析资源链接本地文件、计算工作区相对路径
import { dirname, isAbsolute, relative, resolve } from 'node:path'
// file:// 资源链接转本地路径
import { fileURLToPath } from 'node:url'
// 共享运行时上限：MCP 媒体数量与单张大小
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
// 复用统一工作区边界校验（字面路径 + 符号链接真实路径）
import { isInsideWorkspaceRoot } from '../agent/workspace/sandbox'

/** MCP 工具返回的图片内容块（从 SDK content 数组合规拆出，供上层落盘为工作区产物）。 */
export interface McpImageBlock {
  /** 内容块类型固定为 image。 */
  type: 'image'
  /** base64 编码的图片字节。 */
  data: string
  /** 图片 MIME 类型，缺省按 image/png 处理。 */
  mimeType: string
}

/** MCP 工具返回的资源链接块（供上层判断是否为工作区本地文件并登记为产物）。 */
export interface McpResourceLinkBlock {
  /** 资源 URI（file://、相对路径或外部地址）。 */
  uri: string
  /** 可读资源名称。 */
  name?: string
  /** 资源说明。 */
  description?: string
  /** 资源 MIME 类型。 */
  mimeType?: string
}

/** 标准化后的 MCP 内容块集合。 */
export interface NormalizedMcpContent {
  /** 文本块拼接内容。 */
  texts: string[]
  /** 图片内容块列表（不进入文本上下文）。 */
  media: McpImageBlock[]
  /** 资源链接块列表。 */
  resourceLinks: McpResourceLinkBlock[]
  /** 仅有媒体/资源块时给模型的文字摘要。 */
  mediaSummary: string
  /** 主载荷：优先 structuredContent，其次文本拼接，再次媒体摘要，最后原始结果。 */
  data: unknown
}

/** MCP 调用标准化结果：在原有 ok/data/error 基础上保留 structuredContent 与媒体/资源块，不再只拼接纯文本。 */
export interface McpCallToolResult {
  /** 是否成功。 */
  ok: boolean
  /** 主载荷：优先 structuredContent，其次文本拼接，最后媒体摘要。 */
  data?: unknown
  /** 服务端返回的结构化内容（MCP 规范 structuredContent）。 */
  structuredContent?: unknown
  /** 图片内容块列表（不进入文本上下文，由上层落盘登记为产物）。 */
  media?: McpImageBlock[]
  /** 资源链接块列表。 */
  resourceLinks?: McpResourceLinkBlock[]
  /** 失败错误信息。 */
  error?: { code: string; message: string }
}

/** 把 MCP SDK 返回的 content 数组解析为文本、图片与资源链接块，并计算主载荷。 */
export function normalizeMcpResult(result: object): NormalizedMcpContent {
  // 读取 SDK 结果里的 content 与 structuredContent（宽松对象类型兼容不同工具返回联合类型）
  const raw = result as { content?: unknown; structuredContent?: unknown }
  // 收集文本内容块
  const texts: string[] = []
  // 收集图片内容块（base64 与 MIME，交由上层落盘为工作区产物）
  const media: McpImageBlock[] = []
  // 收集资源链接内容块
  const resourceLinks: McpResourceLinkBlock[] = []
  // 兼容 content 数组并保留多类型块结构
  if (Array.isArray(raw.content)) {
    // 逐块识别类型
    for (const block of raw.content as Array<Record<string, unknown>>) {
      // 非法块直接跳过
      if (!block || typeof block !== 'object') continue
      // 文本块：拼接为纯文本
      if (block.type === 'text' && typeof block.text === 'string') {
        // 追加文本
        texts.push(block.text)
        // 继续下一块
        continue
      }
      // 图片块：保存 base64 与 MIME
      if (block.type === 'image' && typeof block.data === 'string' && block.data.length > 0) {
        // 记录图片块，MIME 缺省按 png 处理
        media.push({
          type: 'image',
          data: block.data,
          mimeType: typeof block.mimeType === 'string' && block.mimeType.trim() ? block.mimeType.trim() : 'image/png'
        })
        // 继续下一块
        continue
      }
      // 资源链接块：保留 URI 与可读元信息
      if (block.type === 'resource_link' && typeof block.uri === 'string' && block.uri.trim()) {
        // 记录资源链接
        resourceLinks.push({
          uri: block.uri.trim(),
          ...(typeof block.name === 'string' && block.name ? { name: block.name } : {}),
          ...(typeof block.description === 'string' && block.description ? { description: block.description } : {}),
          ...(typeof block.mimeType === 'string' && block.mimeType ? { mimeType: block.mimeType } : {})
        })
        // 继续下一块
        continue
      }
      // 内嵌资源块：文本资源纳入文本内容，二进制资源不展开进上下文
      if (block.type === 'resource') {
        // 读取 resource 字段
        const embedded = block.resource && typeof block.resource === 'object' ? (block.resource as Record<string, unknown>) : null
        // 文本型内嵌资源拼入文本
        if (embedded && typeof embedded.text === 'string') texts.push(embedded.text)
      }
    }
  }
  // 仅有媒体/资源块时给模型的文字摘要（避免把 base64 原样塞进上下文）
  const mediaSummary = [media.length > 0 ? `${media.length} 张图片` : '', resourceLinks.length > 0 ? `${resourceLinks.length} 个资源链接` : '']
    .filter(Boolean)
    .join('、')
  // 优先返回 structuredContent，其次拼接文本，再次媒体摘要（无摘要时由调用方决定兜底原始结果）
  const data =
    raw.structuredContent !== undefined
      ? raw.structuredContent
      : texts.length > 0
        ? texts.join('\n')
        : mediaSummary
          ? `MCP 工具返回 ${mediaSummary}（详见内容块与工作区产物）`
          : undefined
  // 返回标准化结果
  return { texts, media, resourceLinks, mediaSummary, data }
}

/** MCP 图片内容块 MIME 到落盘扩展名的映射。 */
const MCP_IMAGE_EXT_BY_MIME: Record<string, string> = {
  // PNG 图片
  'image/png': 'png',
  // JPEG 图片
  'image/jpeg': 'jpg',
  // 兼容 jpg 别名
  'image/jpg': 'jpg',
  // GIF 图片
  'image/gif': 'gif',
  // WebP 图片
  'image/webp': 'webp',
  // BMP 图片
  'image/bmp': 'bmp',
  // SVG 矢量图
  'image/svg+xml': 'svg'
}

/**
 * 把 MCP 返回的图片内容块与资源链接解析为工作区相对产物路径。
 * - 图片块按 base64 解码后写入 mcp-media/<服务名>/ 目录（限量限大小，文件名内部生成防路径注入）；
 * - resource_link 指向工作区内已存在的本地文件时登记为产物，外部链接只保留元信息。
 */
export function resolveMcpArtifacts(input: {
  /** 当前会话工作区根目录。 */
  workspaceRoot?: string
  /** MCP 服务安全片段名，用作媒体子目录。 */
  serverSlug: string
  /** 图片内容块。 */
  media?: McpImageBlock[]
  /** 资源链接块。 */
  resourceLinks?: McpResourceLinkBlock[]
  /** 可选文件名时间戳，默认 Date.now()，便于测试稳定断言。 */
  now?: number
}): { artifactPaths: string[]; workspaceRootAbs: string } {
  // 汇总得到的产物相对路径
  const artifactPaths: string[] = []
  // 已登记路径集合，避免重复
  const seen = new Set<string>()
  // 产物相对路径统一正斜杠后入队
  const pushArtifact = (relativePath: string): void => {
    // 统一分隔符并去空白
    const normalized = relativePath.trim().replace(/\\/g, '/')
    // 空路径或重复路径跳过
    if (!normalized || seen.has(normalized)) return
    // 记录并追加
    seen.add(normalized)
    artifactPaths.push(normalized)
  }
  // 工作区根目录绝对路径（未配置时为空串）
  const workspaceRootAbs = input.workspaceRoot ? resolve(input.workspaceRoot) : ''
  // 有工作区且有图片块时落盘
  if (workspaceRootAbs && Array.isArray(input.media) && input.media.length > 0) {
    // 单次调用最多处理图片数量
    const maxItems = AGENT_RUNTIME_LIMITS.mcpMediaMaxItemsPerCall
    // 单张图片最大字节数
    const maxBytes = AGENT_RUNTIME_LIMITS.mcpMediaMaxBytesPerItem
    // 媒体目录相对路径（服务名已清洗为安全片段）
    const mediaDirRel = `mcp-media/${input.serverSlug || 'mcp'}`
    // 用于生成唯一文件名的时间戳
    const stamp = input.now ?? Date.now()
    // 序号从 1 开始，用于生成唯一文件名
    let index = 0
    // 逐张处理图片
    for (const item of input.media.slice(0, maxItems)) {
      // 序号递增
      index += 1
      // 去掉可能的 data URL 前缀
      const rawBase64 = item.data.includes(',') ? item.data.slice(item.data.indexOf(',') + 1) : item.data
      // base64 解码图片字节
      let bytes: Buffer
      try {
        // 解码非法 base64 不抛错，后续通过空/大小校验拦截
        bytes = Buffer.from(rawBase64, 'base64')
      } catch {
        // 忽略异常图片块
        continue
      }
      // 空图或超过大小上限跳过
      if (!bytes || bytes.length === 0 || bytes.length > maxBytes) continue
      // 根据 MIME 取扩展名，未知类型按 png 兜底
      const ext = MCP_IMAGE_EXT_BY_MIME[String(item.mimeType || '').toLowerCase()] || 'png'
      // 生成不冲突的相对路径（文件名完全由内部生成，不含外部输入）
      const relativePath = `${mediaDirRel}/${stamp}-${index}.${ext}`
      // 工作区内的绝对路径
      const absPath = resolve(workspaceRootAbs, relativePath)
      // 双重校验必须位于工作区内
      if (!isInsideWorkspaceRoot(workspaceRootAbs, absPath)) continue
      // 写入文件，失败只跳过该图不影响其余结果
      try {
        // 确保父目录存在
        mkdirSync(dirname(absPath), { recursive: true })
        // 写入原始图片字节
        writeFileSync(absPath, bytes)
      } catch {
        // 写入失败跳过
        continue
      }
      // 登记产物路径
      pushArtifact(relativePath)
    }
  }
  // resource_link 指向工作区本地文件时登记为产物
  for (const link of input.resourceLinks ?? []) {
    // 没有工作区无法登记本地产物
    if (!workspaceRootAbs) break
    // 读取并清洗 URI
    const uri = String(link.uri || '').trim()
    // 空 URI 跳过
    if (!uri) continue
    // 候选本地绝对路径
    let candidateAbs = ''
    // file:// 链接转本地路径
    if (uri.startsWith('file://')) {
      try {
        // URL 转系统路径
        candidateAbs = fileURLToPath(uri)
      } catch {
        // 非法 URL 跳过
        continue
      }
    } else if (!/^[a-z][a-z0-9+.-]*:/i.test(uri)) {
      // 无协议前缀按工作区相对/绝对路径解析
      candidateAbs = isAbsolute(uri) ? resolve(uri) : resolve(workspaceRootAbs, uri)
    } else {
      // http(s) 等外部链接不是本地产物，只保留元信息
      continue
    }
    // 必须位于工作区内
    if (!isInsideWorkspaceRoot(workspaceRootAbs, candidateAbs)) continue
    // 必须是已存在的普通文件
    try {
      // 不存在或不是文件跳过
      if (!existsSync(candidateAbs) || !statSync(candidateAbs).isFile()) continue
    } catch {
      // 状态读取失败跳过
      continue
    }
    // 转为工作区相对路径并登记
    pushArtifact(relative(workspaceRootAbs, candidateAbs))
  }
  // 返回产物路径与工作区绝对路径
  return { artifactPaths, workspaceRootAbs }
}

/** 把 MCP 结构化载荷与产物/资源链接元信息组装为紧凑 JSON 文本；非对象载荷保留原文本并在末尾追加说明行。 */
export function buildMcpModelPayloadText(modelSource: unknown, artifactPaths: string[], resourceLinks: McpResourceLinkBlock[]): string {
  // 资源链接精简元信息
  const linkMeta = resourceLinks.map((link) => ({
    // 资源 URI
    uri: link.uri,
    // 可选名称
    ...(link.name ? { name: link.name } : {}),
    // 可选说明
    ...(link.description ? { description: link.description } : {}),
    // 可选 MIME
    ...(link.mimeType ? { mimeType: link.mimeType } : {})
  }))
  // 尝试整理为可合并字段的对象载荷
  let payloadObject: Record<string, unknown> | null = null
  // 普通对象直接浅拷贝，避免改动原始 structuredContent
  if (modelSource && typeof modelSource === 'object' && !Array.isArray(modelSource)) {
    // 浅拷贝对象
    payloadObject = { ...(modelSource as Record<string, unknown>) }
  } else if (typeof modelSource === 'string') {
    // 文本载荷尝试解析为 JSON 对象（MCP 服务常把结构化 JSON 序列化在 text 块里）
    try {
      // 解析文本
      const parsed = JSON.parse(modelSource.trim())
      // 只有普通对象才合并元信息
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payloadObject = { ...(parsed as Record<string, unknown>) }
    } catch {
      // 非 JSON 文本保持原样
      payloadObject = null
    }
  }
  // 对象载荷：合并内部元信息字段后按紧凑 JSON 输出（比 pretty JSON 节省上下文 token）
  if (payloadObject) {
    // 有产物时附加内部字段，模型可据此引用已保存图片
    if (artifactPaths.length > 0) payloadObject._artifacts = artifactPaths
    // 有资源链接时附加内部字段
    if (linkMeta.length > 0) payloadObject._resourceLinks = linkMeta
    // 返回紧凑 JSON
    return JSON.stringify(payloadObject)
  }
  // 非对象文本载荷：原文 + 可读说明行
  const baseText = typeof modelSource === 'string' ? modelSource : JSON.stringify(modelSource ?? null)
  // 附加说明行
  const notes: string[] = []
  // 图片产物说明
  if (artifactPaths.length > 0) notes.push(`[MCP 返回的图片已保存为工作区产物：${artifactPaths.join('、')}]`)
  // 资源链接说明
  if (linkMeta.length > 0) notes.push(`[MCP 资源链接：${linkMeta.map((link) => `${link.uri}${link.name ? `（${link.name}）` : ''}`).join('；')}]`)
  // 没有说明行时直接返回原文
  return notes.length > 0 ? `${baseText}\n${notes.join('\n')}` : baseText
}