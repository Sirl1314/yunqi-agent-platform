/**
 * 轻量 ZIP 解包器（仅用于 Skill 包导入）。
 * 只支持 store/deflate 两种压缩方式，拒绝 ZIP64、加密包、符号链接、路径穿越与超限文件。
 * 不引入第三方解压依赖，避免供应链风险。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import {
  isSafeSkillRelativePath,
  MAX_SKILL_FILES,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_TOTAL_BYTES
} from './scanner'

/** ZIP 文件本身的大小上限 60MB（压缩包）。 */
const MAX_ZIP_FILE_BYTES = 60 * 1024 * 1024

/** 解包结果。 */
export interface ZipExtractResult {
  /** 是否成功。 */
  ok: boolean
  /** 失败原因或提示。 */
  message: string
  /** 解包出的文件数量。 */
  fileCount: number
  /** 解包后总字节数。 */
  totalBytes: number
}

/** 从 Buffer 读取 16 位小端无符号整数。 */
function u16(buffer: Buffer, offset: number): number {
  return buffer.readUInt16LE(offset)
}

/** 从 Buffer 读取 32 位小端无符号整数。 */
function u32(buffer: Buffer, offset: number): number {
  return buffer.readUInt32LE(offset)
}

/** 查找 EOCD（中央目录结束记录）位置。 */
function findEocdOffset(buffer: Buffer): number {
  // 从末尾最多回退 22 + 65535 字节
  const minOffset = Math.max(0, buffer.length - 22 - 0xffff)
  // 反向扫描签名 0x06054b50
  for (let i = buffer.length - 22; i >= minOffset; i -= 1) {
    if (u32(buffer, i) === 0x06054b50) return i
  }
  // 未找到
  return -1
}

/**
 * 把 ZIP 解包到指定空目录。
 * 调用方负责传入全新的临时目录，并在成功后做 Skill 目录扫描。
 */
export async function extractZipToDirectory(
  zipPath: string,
  destinationDir: string
): Promise<ZipExtractResult> {
  // 读取整个 ZIP 文件
  let buffer: Buffer
  try {
    buffer = await readFile(zipPath)
  } catch {
    return { ok: false, message: '无法读取 ZIP 文件', fileCount: 0, totalBytes: 0 }
  }
  // 压缩包大小限制
  if (buffer.length > MAX_ZIP_FILE_BYTES) {
    return { ok: false, message: 'ZIP 文件超过 60MB 上限', fileCount: 0, totalBytes: 0 }
  }
  // 定位 EOCD
  const eocd = findEocdOffset(buffer)
  // 不是合法 ZIP
  if (eocd < 0) return { ok: false, message: '不是有效的 ZIP 文件', fileCount: 0, totalBytes: 0 }
  // 中央目录条目数
  const entryCount = u16(buffer, eocd + 10)
  // 中央目录总大小
  const cdSize = u32(buffer, eocd + 12)
  // 中央目录起始偏移
  const cdOffset = u32(buffer, eocd + 16)
  // 不支持 ZIP64
  if (entryCount === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    return { ok: false, message: '暂不支持 ZIP64 格式压缩包', fileCount: 0, totalBytes: 0 }
  }
  // 条目数上限
  if (entryCount > MAX_SKILL_FILES + 50) {
    return { ok: false, message: `压缩包文件数量超过上限（${MAX_SKILL_FILES}）`, fileCount: 0, totalBytes: 0 }
  }
  // 游标从中央目录起点开始
  let cursor = cdOffset
  // 已解包文件数
  let fileCount = 0
  // 已解包总字节数
  let totalBytes = 0
  // 记录已写出的相对路径，防重复覆盖
  const seenPaths = new Set<string>()
  // 创建目标目录
  await mkdir(destinationDir, { recursive: true })
  // 逐条解析中央目录
  for (let i = 0; i < entryCount; i += 1) {
    // 边界检查
    if (cursor + 46 > buffer.length) {
      return { ok: false, message: 'ZIP 中央目录损坏', fileCount, totalBytes }
    }
    // 签名校验
    if (u32(buffer, cursor) !== 0x02014b50) {
      return { ok: false, message: 'ZIP 中央目录签名错误', fileCount, totalBytes }
    }
    // 通用标志位
    const flags = u16(buffer, cursor + 8)
    // 压缩方式
    const method = u16(buffer, cursor + 10)
    // 压缩后大小
    const compressedSize = u32(buffer, cursor + 20)
    // 解压后大小
    const uncompressedSize = u32(buffer, cursor + 24)
    // 文件名长度
    const nameLen = u16(buffer, cursor + 28)
    // 扩展字段长度
    const extraLen = u16(buffer, cursor + 30)
    // 注释长度
    const commentLen = u16(buffer, cursor + 32)
    // 外部属性（高 16 位是 Unix 权限）
    const externalAttrs = u32(buffer, cursor + 38)
    // 本地文件头偏移
    const localOffset = u32(buffer, cursor + 42)
    // 文件名字节
    const nameBytes = buffer.subarray(cursor + 46, cursor + 46 + nameLen)
    // 按 UTF-8 解码
    const rawName = nameBytes.toString('utf8')
    // 移动游标到下一条中央目录
    cursor += 46 + nameLen + extraLen + commentLen
    // 加密包拒绝
    if ((flags & 0x1) !== 0) {
      return { ok: false, message: '不支持加密 ZIP 包', fileCount, totalBytes }
    }
    // 压缩方式只允许 store/deflate
    if (method !== 0 && method !== 8) {
      return { ok: false, message: `不支持的压缩方式：${method}`, fileCount, totalBytes }
    }
    // 统一斜杠
    const normalizedName = rawName.replace(/\\/g, '/')
    // 跳过 macOS 元数据与隐藏文件
    if (
      normalizedName.startsWith('__MACOSX/') ||
      normalizedName === '__MACOSX' ||
      basename(normalizedName) === '.DS_Store'
    ) {
      continue
    }
    // 目录条目：创建目录后跳过
    if (normalizedName.endsWith('/')) {
      // 目录也要校验路径安全
      if (!isSafeSkillRelativePath(normalizedName.slice(0, -1))) {
        return { ok: false, message: `ZIP 内存在不安全路径：${rawName}`, fileCount, totalBytes }
      }
      // 创建目录
      await mkdir(join(destinationDir, normalizedName), { recursive: true })
      continue
    }
    // 文件路径安全校验
    if (!isSafeSkillRelativePath(normalizedName)) {
      return { ok: false, message: `ZIP 内存在不安全路径：${rawName}`, fileCount, totalBytes }
    }
    // 重复路径拒绝
    if (seenPaths.has(normalizedName)) {
      return { ok: false, message: `ZIP 内存在重复文件：${normalizedName}`, fileCount, totalBytes }
    }
    // 记录路径
    seenPaths.add(normalizedName)
    // 符号链接拒绝（Unix 权限高 4 位为 0xA）
    const unixMode = (externalAttrs >>> 16) & 0xf000
    if (unixMode === 0xa000) {
      return { ok: false, message: `禁止符号链接：${normalizedName}`, fileCount, totalBytes }
    }
    // 单项大小上限
    if (uncompressedSize > MAX_SKILL_FILE_BYTES) {
      return { ok: false, message: `压缩包内文件过大：${normalizedName}`, fileCount, totalBytes }
    }
    // 文件数累加并检查
    fileCount += 1
    if (fileCount > MAX_SKILL_FILES) {
      return { ok: false, message: `压缩包文件数量超过上限（${MAX_SKILL_FILES}）`, fileCount, totalBytes }
    }
    // 总大小累加并检查
    totalBytes += uncompressedSize
    if (totalBytes > MAX_SKILL_TOTAL_BYTES) {
      return { ok: false, message: '压缩包解压总大小超过上限（50MB）', fileCount, totalBytes }
    }
    // 本地文件头边界检查
    if (localOffset + 30 > buffer.length || u32(buffer, localOffset) !== 0x04034b50) {
      return { ok: false, message: `ZIP 本地文件头损坏：${normalizedName}`, fileCount, totalBytes }
    }
    // 本地头里的文件名与扩展长度
    const localNameLen = u16(buffer, localOffset + 26)
    const localExtraLen = u16(buffer, localOffset + 28)
    // 压缩数据起点
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    // 压缩数据终点
    const dataEnd = dataStart + compressedSize
    // 越界检查
    if (dataEnd > buffer.length) {
      return { ok: false, message: `ZIP 数据区越界：${normalizedName}`, fileCount, totalBytes }
    }
    // 截取压缩数据
    const compressed = buffer.subarray(dataStart, dataEnd)
    // 解压出正文
    let content: Buffer
    try {
      // store 直接拷贝
      if (method === 0) content = Buffer.from(compressed)
      // deflate 解压并限制输出上限
      else content = inflateRawSync(compressed, { maxOutputLength: MAX_SKILL_FILE_BYTES })
    } catch {
      return { ok: false, message: `解压失败：${normalizedName}`, fileCount, totalBytes }
    }
    // 实际大小再校验一次
    if (content.length > MAX_SKILL_FILE_BYTES) {
      return { ok: false, message: `压缩包内文件过大：${normalizedName}`, fileCount, totalBytes }
    }
    // 目标绝对路径
    const targetPath = join(destinationDir, normalizedName)
    // 确保父目录存在
    await mkdir(dirname(targetPath), { recursive: true })
    // 写出文件
    await writeFile(targetPath, content)
  }
  // 空包拒绝
  if (fileCount === 0) {
    return { ok: false, message: '压缩包内没有文件', fileCount, totalBytes }
  }
  // 成功
  return { ok: true, message: '解包成功', fileCount, totalBytes }
}