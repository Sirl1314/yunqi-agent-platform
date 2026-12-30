/**
 * 本地图片查看工具（阶段 19C / 阶段 75 增强）：
 * - image_view：读取当前工作区内图片并返回尺寸/类型/大小元数据，同时按工具图片附件契约附带图片字节；
 * - 阶段 75：支持 crop 局部裁剪与 max_edge 最大边限制，默认超过 1600 像素自动等比缩小并压缩为 JPEG，
 *   模型查看截图细节直接走工具裁剪，不再依赖 Pillow 或手写 PowerShell 脚本；
 * - 仅接受工作区内已授权文件，拒绝受保护路径、二进制伪装（按文件头魔数识别）与超大/超大尺寸图片。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
// 阶段 75：用 sharp 做裁剪/缩放/JPEG 压缩，跨平台且不依赖用户 Python 环境
import sharp from 'sharp'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'
import type { ToolDefinition, ToolExecutionContext } from '../tool-registry'
import type { WorkspaceSandbox } from '../workspace/sandbox'
import { evaluateProtectedPath } from '../security/protected-path'

/** 图片识别结果。 */
export interface DetectedImageMeta {
  /** 图片 MIME 类型 */
  mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
  /** 宽度像素 */
  width: number
  /** 高度像素 */
  height: number
}

/** 创建图片工具选项。 */
export interface ImageToolsOptions {
  /** 当前工作区沙盒 */
  sandbox: WorkspaceSandbox
}

/** 阶段 75：裁剪区域（单位源图像素）。 */
export interface ImageCropRegion {
  /** 左上角横坐标 */
  x: number
  /** 左上角纵坐标 */
  y: number
  /** 裁剪宽度 */
  width: number
  /** 裁剪高度 */
  height: number
}

/** 阶段 75：裁剪参数解析结果。 */
type ParseCropResult =
  | { ok: true; crop: ImageCropRegion | null }
  | { ok: false; error: string }

/** 把未知值解析为整数像素；非整数或非数字返回 null。 */
function parsePixelInt(value: unknown): number | null {
  // 只接受数字类型，避免字符串隐式转换掩盖参数错误
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  // 必须为整数像素
  if (!Number.isInteger(value)) return null
  // 返回合法整数
  return value
}

/** 阶段 75：校验并解析 crop 参数，缺省返回 null。 */
export function parseImageCrop(raw: unknown, sourceWidth: number, sourceHeight: number): ParseCropResult {
  // 未传 crop 表示不裁剪
  if (raw === undefined || raw === null) return { ok: true, crop: null }
  // crop 必须是普通对象
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'crop 必须是包含 x/y/width/height 的对象' }
  // 读取字段
  const record = raw as Record<string, unknown>
  // 解析四个整数坐标/尺寸
  const x = parsePixelInt(record.x)
  const y = parsePixelInt(record.y)
  const width = parsePixelInt(record.width)
  const height = parsePixelInt(record.height)
  // 缺字段或非整数直接拒绝
  if (x === null || y === null || width === null || height === null) {
    return { ok: false, error: 'crop 的 x、y、width、height 必须都是整数像素' }
  }
  // 宽高必须为正，坐标不能为负
  if (x < 0 || y < 0 || width <= 0 || height <= 0) {
    return { ok: false, error: 'crop 需满足 x>=0、y>=0、width>0、height>0' }
  }
  // 防止裁剪区域越出原图
  if (x + width > sourceWidth || y + height > sourceHeight) {
    return {
      ok: false,
      error: `crop 超出图片范围：原图 ${sourceWidth}x${sourceHeight}，请求 x=${x},y=${y},width=${width},height=${height}`
    }
  }
  // 返回规范化裁剪区域
  return { ok: true, crop: { x, y, width, height } }
}

/** 阶段 75：解析 max_edge 参数，缺省用默认最长边，超范围拒绝。 */
export function parseImageMaxEdge(raw: unknown): { ok: true; maxEdge: number } | { ok: false; error: string } {
  // 未传时用共享配置的默认最长边
  if (raw === undefined || raw === null) return { ok: true, maxEdge: AGENT_RUNTIME_LIMITS.imageViewDefaultMaxEdgePx }
  // 必须为整数
  const value = parsePixelInt(raw)
  // 非整数拒绝
  if (value === null) return { ok: false, error: 'max_edge 必须是整数像素' }
  // 低于下限拒绝
  if (value < AGENT_RUNTIME_LIMITS.imageViewMinMaxEdgePx) {
    return { ok: false, error: `max_edge 不能小于 ${AGENT_RUNTIME_LIMITS.imageViewMinMaxEdgePx}` }
  }
  // 高于上限拒绝
  if (value > AGENT_RUNTIME_LIMITS.imageViewMaxMaxEdgePx) {
    return { ok: false, error: `max_edge 不能大于 ${AGENT_RUNTIME_LIMITS.imageViewMaxMaxEdgePx}` }
  }
  // 返回合法值
  return { ok: true, maxEdge: value }
}

/** 阶段 75：按最长边等比计算缩放后尺寸，不放大。 */
export function fitImageWithinEdge(width: number, height: number, maxEdge: number): { width: number; height: number } {
  // 取当前最长边
  const longest = Math.max(width, height)
  // 未超限保持原尺寸
  if (longest <= maxEdge) return { width, height }
  // 计算缩放比例
  const scale = maxEdge / longest
  // 至少保留 1 像素，避免极端图变成 0
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

/** 工具失败结构。 */
function fail(error: string, data?: unknown): { ok: false; error: string; data?: unknown } {
  // 有额外数据时附带，便于定位
  return data === undefined ? { ok: false, error } : { ok: false, error, data }
}

/** 把未知入参收敛为对象。 */
function asObject(args: unknown): Record<string, unknown> {
  // 仅普通对象按字段读取
  return args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
}

/** 按文件头魔数识别图片类型与尺寸；无法识别返回 null。 */
export function detectImageMeta(buffer: Buffer): DetectedImageMeta | null {
  // 最小长度不足无法识别
  if (buffer.length < 10) return null
  // PNG：8 字节签名 + IHDR 块
  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    // 读取 IHDR 宽高（大端）
    const width = buffer.readUInt32BE(16)
    // 读取高度
    const height = buffer.readUInt32BE(20)
    // 宽高必须为正
    if (width <= 0 || height <= 0) return null
    // 返回 PNG 元数据
    return { mime: 'image/png', width, height }
  }
  // JPEG：SOI 0xFFD8，遍历段找 SOF 标记
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    // 当前扫描偏移从 SOI 之后开始
    let offset = 2
    // 防止异常文件导致死循环
    let guard = 0
    // 最多扫描 4096 个段/步
    while (offset + 9 < buffer.length && guard < 4096) {
      // 步数递增
      guard += 1
      // 每个标记必须以 0xFF 开头
      if (buffer[offset] !== 0xff) break
      // 跳过填充的连续 0xFF
      while (offset < buffer.length && buffer[offset] === 0xff) offset += 1
      // 读取标记字节
      if (offset >= buffer.length) break
      // 取标记
      const marker = buffer[offset]
      // 偏移移到标记之后
      offset += 1
      // 无长度字段的独立标记：RST0-7、SOI、EOI、TEM
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
      // 需要读取段长度
      if (offset + 2 > buffer.length) break
      // 段长度（含自身 2 字节，大端）
      const segmentLength = buffer.readUInt16BE(offset)
      // 非法段长度
      if (segmentLength < 2) break
      // 是否 SOF 段（SOF0-SOF3、SOF5-SOF7、SOF9-SOF11、SOF13-SOF15）
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      // 命中 SOF 且长度足够读取尺寸
      if (isSof && offset + 7 <= buffer.length) {
        // 高度在段长度之后第 3-4 字节
        const height = buffer.readUInt16BE(offset + 3)
        // 宽度在段长度之后第 5-6 字节
        const width = buffer.readUInt16BE(offset + 5)
        // 宽高必须为正
        if (width <= 0 || height <= 0) return null
        // 返回 JPEG 元数据
        return { mime: 'image/jpeg', width, height }
      }
      // 跳过整个段
      offset += segmentLength
    }
    // 未找到 SOF 返回 null
    return null
  }
  // GIF：GIF87a / GIF89a
  if (
    buffer.length >= 10 &&
    buffer.subarray(0, 6).toString('ascii') === 'GIF87a' ||
    (buffer.length >= 10 && buffer.subarray(0, 6).toString('ascii') === 'GIF89a')
  ) {
    // 读取逻辑宽高（小端）
    const width = buffer.readUInt16LE(6)
    // 读取高度
    const height = buffer.readUInt16LE(8)
    // 宽高必须为正
    if (width <= 0 || height <= 0) return null
    // 返回 GIF 元数据
    return { mime: 'image/gif', width, height }
  }
  // WebP：RIFF....WEBP
  if (buffer.length >= 30 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    // 取块类型
    const chunk = buffer.subarray(12, 16).toString('ascii')
    // 简单有损 VP8
    if (chunk === 'VP8 ') {
      // 校验 VP8 起始码 0x9d 0x01 0x2a
      if (buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) return null
      // 读取 14 位宽高
      const width = buffer.readUInt16LE(26) & 0x3fff
      // 读取 14 位高度
      const height = buffer.readUInt16LE(28) & 0x3fff
      // 宽高必须为正
      if (width <= 0 || height <= 0) return null
      // 返回 VP8 元数据
      return { mime: 'image/webp', width, height }
    }
    // 无损 VP8L
    if (chunk === 'VP8L') {
      // 校验签名 0x2f
      if (buffer[20] !== 0x2f) return null
      // 读取 32 位头
      const bits = buffer.readUInt32LE(21)
      // 宽高各占 14 位且存储值为实际值减 1
      const width = (bits & 0x3fff) + 1
      // 高度
      const height = ((bits >> 14) & 0x3fff) + 1
      // 返回 VP8L 元数据
      return { mime: 'image/webp', width, height }
    }
    // 扩展格式 VP8X
    if (chunk === 'VP8X') {
      // 读取 24 位 canvas 宽减 1（小端）
      const width = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16))
      // 读取 24 位 canvas 高减 1（小端）
      const height = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16))
      // 宽高必须为正
      if (width <= 0 || height <= 0) return null
      // 返回 VP8X 元数据
      return { mime: 'image/webp', width, height }
    }
  }
  // 其他格式不支持
  return null
}

/** 创建本地图片查看工具集合。 */
export function createImageTools(options: ImageToolsOptions): ToolDefinition[] {
  // 取沙盒
  const sandbox = options.sandbox
  // 图片查看工具定义
  const imageViewTool: ToolDefinition = {
    name: 'image_view',
    description:
      '查看当前工作区内的本地图片（PNG/JPEG/GIF/WebP）：校验路径与大小后返回类型、字节数、宽高，并把图片作为视觉输入附带给你观察，用于检查截图、图表、扫描件等视觉产物。阶段 75 起支持 crop 直接裁剪局部区域、max_edge 限制返回图片最长边（默认 1600，超出自动等比缩小并转 JPEG 压缩）；看题目、表格、小字细节时优先用 crop 一次性裁出目标区域，不要为了裁图去调用 Python/Pillow 或手写 PowerShell 脚本，也不要反复查看同一张大图；只支持当前工作区内已授权文件与受保护路径限制；每次最多附带一张图片。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '工作区内图片路径（相对工作区根目录或已授权绝对路径）'
        },
        include_image: {
          type: 'boolean',
          description: '是否把图片作为视觉输入附带返回，默认 true；设为 false 时只返回元数据'
        },
        crop: {
          type: 'object',
          description: '可选：只返回该裁剪区域（源图像素坐标，左上角为 0,0），不修改原文件；适合查看题目、表格、局部小字',
          properties: {
            x: { type: 'integer', description: '裁剪区域左上角横坐标' },
            y: { type: 'integer', description: '裁剪区域左上角纵坐标' },
            width: { type: 'integer', description: '裁剪宽度（像素）' },
            height: { type: 'integer', description: '裁剪高度（像素）' }
          },
          required: ['x', 'y', 'width', 'height'],
          additionalProperties: false
        },
        max_edge: {
          type: 'integer',
          description: '可选：返回给模型的图片最长边上限（像素），默认 1600，范围 256-4096；超出自动等比缩小并转 JPEG 压缩'
        }
      },
      required: ['path'],
      additionalProperties: false
    },
    execute: async (args: unknown, context?: ToolExecutionContext) => {
      // 读取入参
      const data = asObject(args)
      // 取路径并去空白
      const rawPath = typeof data.path === 'string' ? data.path.trim() : ''
      // 缺少路径拒绝
      if (!rawPath) return fail('缺少 path 参数')
      // 是否附带图片，默认 true
      const includeImage = data.include_image !== false
      // 沙盒解析路径
      let resolved: ReturnType<WorkspaceSandbox['resolve']>
      try {
        // 解析路径信息
        resolved = sandbox.resolve(rawPath)
      } catch (error) {
        // 解析异常返回可读错误
        return fail(error instanceof Error ? error.message : '路径解析失败')
      }
      // 越界且未授权拒绝
      if (!sandbox.isAllowed(context?.callId, resolved.absPath)) {
        // 返回与其它文件工具一致的越界提示
        return fail(`路径「${rawPath}」超出工作区且未获得授权`)
      }
      // 受保护路径检查
      const protectedResult = evaluateProtectedPath(resolved.absPath, sandbox.root)
      // 命中受保护路径拒绝并写审计
      if (protectedResult.protected) {
        try {
          // 写入拒绝审计
          sandbox.recordAudit({
            callId: context?.callId ?? 'unknown',
            toolName: 'image_view',
            targetPath: resolved.absPath,
            decision: 'deny',
            detail: protectedResult.reason ?? '受保护路径拒绝访问'
          })
        } catch {
          // 审计失败不影响拒绝
        }
        // 返回拒绝原因
        return fail(protectedResult.reason ?? '受保护路径禁止访问')
      }
      // 文件不存在拒绝
      if (!existsSync(resolved.absPath)) return fail(`图片不存在：${resolved.relativePath}`)
      // 读取文件信息
      const info = statSync(resolved.absPath)
      // 必须是普通文件
      if (!info.isFile()) return fail(`目标不是文件：${resolved.relativePath}`)
      // 超过大小上限拒绝
      if (info.size > AGENT_RUNTIME_LIMITS.imageViewMaxBytes) {
        // 返回上限说明
        return fail(`图片过大：${info.size} 字节（上限 ${AGENT_RUNTIME_LIMITS.imageViewMaxBytes} 字节）`, {
          path: resolved.relativePath,
          bytes: info.size
        })
      }
      // 读取文件字节
      const buffer = readFileSync(resolved.absPath)
      // 识别图片类型与尺寸
      const meta = detectImageMeta(buffer)
      // 非支持图片或文件头损坏拒绝
      if (!meta) {
        // 返回可读不支持提示
        return fail('不支持的图片格式或文件头损坏（仅支持 PNG / JPEG / GIF / WebP）', {
          path: resolved.relativePath,
          bytes: info.size
        })
      }
      // 像素维度超过上限拒绝，避免超大图消耗异常视觉 token
      if (meta.width > AGENT_RUNTIME_LIMITS.imageViewMaxDimensionPx || meta.height > AGENT_RUNTIME_LIMITS.imageViewMaxDimensionPx) {
        // 返回尺寸上限说明
        return fail(
          `图片尺寸过大：${meta.width}x${meta.height}（单边上限 ${AGENT_RUNTIME_LIMITS.imageViewMaxDimensionPx} 像素）`,
          { path: resolved.relativePath, mime: meta.mime, width: meta.width, height: meta.height }
        )
      }
      // 阶段 75：校验裁剪区域与最大边参数（即使不附带图片也先校验，避免静默忽略错误参数）
      const cropParsed = parseImageCrop(data.crop, meta.width, meta.height)
      // 裁剪参数非法直接返回可读错误
      if (!cropParsed.ok) return fail(cropParsed.error)
      // 校验 max_edge 参数
      const maxEdgeParsed = parseImageMaxEdge(data.max_edge)
      // 最大边非法直接返回可读错误
      if (!maxEdgeParsed.ok) return fail(maxEdgeParsed.error)
      // 取出裁剪区域（可能为 null）
      const crop = cropParsed.crop
      // 取最大边限制
      const maxEdge = maxEdgeParsed.maxEdge
      // 裁剪后的基准尺寸（未裁剪用原图尺寸）
      const baseWidth = crop?.width ?? meta.width
      // 裁剪后的基准高度
      const baseHeight = crop?.height ?? meta.height
      // 计算缩放后目标尺寸（不放大）
      const fitted = fitImageWithinEdge(baseWidth, baseHeight, maxEdge)
      // 是否需要缩放
      const needsResize = fitted.width !== baseWidth || fitted.height !== baseHeight
      // 是否需要裁剪/缩放/压缩转换
      const needsTransform = Boolean(crop) || needsResize
      // 基础元数据：路径统一使用正斜杠，避免 Windows 反斜杠影响模型定位上下文
      const displayPath = resolved.relativePath.replace(/\\/g, '/')
      // 不附带图片时只返回源图元数据与裁剪/缩放预告
      if (!includeImage) {
        // 返回基础元数据
        return {
          ok: true,
          data: {
            path: displayPath,
            mime: meta.mime,
            bytes: buffer.byteLength,
            width: meta.width,
            height: meta.height,
            originalWidth: meta.width,
            originalHeight: meta.height,
            cropped: false,
            resized: false,
            transformed: false,
            imageIncluded: false
          }
        }
      }
      // 默认直接返回原图字节；只有裁剪或超出最长边时才转换
      let outputBuffer = buffer
      // 默认返回源 MIME
      let outputMime: string = meta.mime
      // 默认返回原图宽高
      let outputWidth = meta.width
      // 默认返回原图高度
      let outputHeight = meta.height
      // 需要转换时用 sharp 裁剪、缩放并压成 JPEG，控制视觉 token 与附件体积
      if (needsTransform) {
        try {
          // 读取源图并构建处理管线
          let pipeline = sharp(buffer, { failOn: 'error' })
          // 有裁剪区域时先按源图像素坐标裁剪
          if (crop) pipeline = pipeline.extract({ left: crop.x, top: crop.y, width: crop.width, height: crop.height })
          // 裁剪后仍超过最大边时再等比缩小
          if (needsResize) pipeline = pipeline.resize({ width: fitted.width, height: fitted.height, fit: 'inside', withoutEnlargement: true })
          // 统一输出 JPEG，显著减小截图类 PNG 的传输体积
          outputBuffer = await pipeline.jpeg({ quality: AGENT_RUNTIME_LIMITS.imageViewJpegQuality, mozjpeg: true }).toBuffer()
          // 输出 MIME 固定为 JPEG
          outputMime = 'image/jpeg'
          // 输出宽高按目标尺寸记录（sharp fit=inside 不放大且比例一致）
          outputWidth = fitted.width
          // 输出高度按目标尺寸记录
          outputHeight = fitted.height
        } catch (error) {
          // 转换异常返回可读错误，避免把坏图送进模型上下文
          return fail(`图片裁剪/压缩失败：${error instanceof Error ? error.message : '未知错误'}`, {
            path: displayPath,
            width: meta.width,
            height: meta.height
          })
        }
      }
      // 组装返回元数据：width/height/bytes/mime 均描述实际附带的图片
      const dataResult = {
        path: displayPath,
        mime: outputMime,
        bytes: outputBuffer.byteLength,
        width: outputWidth,
        height: outputHeight,
        originalWidth: meta.width,
        originalHeight: meta.height,
        cropped: Boolean(crop),
        resized: needsResize,
        transformed: needsTransform,
        imageIncluded: true
      }
      // 附带图片附件，供主循环拆出注入多模态消息
      return {
        ok: true,
        data: dataResult,
        attachments: [{ mediaType: outputMime, dataBase64: outputBuffer.toString('base64') }]
      }
    }
  }
  // 返回工具列表
  return [imageViewTool]
}