/**
 * 文本编码质检与乱码修复（主进程与渲染层共用纯函数，不依赖 Node Buffer）。
 * - 统一处理 BOM、声明字符集、严格 UTF-8 与 GB18030 回退解码；
 * - 识别「UTF-8 内容被按 Latin-1 错读后再保存为 UTF-8」的双重编码乱码，并在可无损还原时自动修复；
 * - 供 web_fetch、产物预览协议、artifacts:read 与 bash_tool 落盘质检复用，避免各处各写一套。
 */

/** 解码后识别出的编码名称。 */
export type DecodedTextEncoding = 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be' | 'gb18030' | 'unknown'

/** 文本解码与质量检查结果。 */
export interface DecodedTextResult {
  /** 解码（必要时已自动修复双重编码）后的文本 */
  text: string
  /** 识别到的原始编码 */
  encoding: DecodedTextEncoding
  /** 是否识别并修复了双重编码乱码 */
  repaired: boolean
  /** 解码后仍残留的替换字符 U+FFFD 数量 */
  replacementChars: number
  /** 面向用户的提示文案（无异常时不设置） */
  notice?: string
}

/** 双重编码乱码自动修复后的统一提示文案。 */
export const DOUBLE_ENCODING_PREVIEW_NOTICE =
  '检测到文件内容疑似双重编码乱码（UTF-8 内容被错误转码后再次保存），预览已自动还原为正常文字；磁盘原文件未改动。'

/**
 * 统计字符串中的替换字符 U+FFFD 数量。
 * @param text 待检查文本
 */
export function countReplacementChars(text: string): number {
  // 没有任何文本直接返回 0
  if (!text) return 0
  // 逐个查找替换字符并计数
  let count = 0
  // 遍历字符索引
  for (let i = 0; i < text.length; i += 1) {
    // 命中替换字符则计数加一
    if (text.charCodeAt(i) === 0xfffd) count += 1
  }
  // 返回总数
  return count
}

/**
 * 统计字符串中的中日韩统一表意文字数量（用于判断乱码还原是否真的恢复了中文）。
 * @param text 待检查文本
 */
export function countCjkChars(text: string): number {
  // 没有文本直接返回 0
  if (!text) return 0
  // 匹配常见 CJK 区段
  const matches = text.match(/[\u3400-\u9fff\uf900-\ufaff]/g)
  // 返回匹配数量
  return matches ? matches.length : 0
}

/**
 * 统计典型的 UTF-8 被误读为 Latin-1 后的乱码字符组合数量。
 * 例：中文「影像」UTF-8 字节被 Latin-1 读成「å½±」，表现为高位字符后紧跟 0x80-0xBF 范围字符。
 * @param text 待检查文本
 */
export function countMojibakeMarkers(text: string): number {
  // 没有文本直接返回 0
  if (!text) return 0
  // 典型乱码组合：Ã/Â/å/æ/ç/è/é 等高位字符后跟一到三个 0x80-0xBF 可见字符
  const matches = text.match(/[\u00c0-\u00ff][\u0080-\u00bf]{1,3}/g)
  // 返回组合数量
  return matches ? matches.length : 0
}

/**
 * 尝试把「双重编码 UTF-8 乱码」无损还原回正常 Unicode 文本。
 * 原理：当前文本每个字符都落在 Latin-1（0x00-0xFF）范围内时，可按单字节编回原始字节并严格按 UTF-8 解码；
 * 只有还原后没有替换字符且中文数量显著增加时才认定成功，避免误伤正常西文文本。
 * @param text 已解码得到、疑似乱码的文本
 * @returns 还原后的文本；判断为不可还原时返回 null
 */
export function tryRepairDoubleEncodedUtf8(text: string): string | null {
  // 空文本或过短文本不做还原，避免误判
  if (!text || text.length < 2) return null
  // 还原前至少要有典型乱码组合，否则不认为是双重编码
  if (countMojibakeMarkers(text) < 1) return null
  // 分配原始字节缓冲区
  const bytes = new Uint8Array(text.length)
  // 逐字符编码回单字节，任意字符超出 Latin-1 范围即无法无损还原
  for (let i = 0; i < text.length; i += 1) {
    // 读取字符编码单元
    const code = text.charCodeAt(i)
    // 超过 0xFF 说明原文并非纯单字节错读文本
    if (code > 0xff) return null
    // 写入对应字节
    bytes[i] = code
  }
  // 严格按 UTF-8 解码原始字节，非法序列直接放弃
  let decoded = ''
  try {
    // fatal: true 遇到非法 UTF-8 序列抛错
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    // 非法序列说明不是双重编码乱码
    return null
  }
  // 去掉还原后可能出现的 BOM 字符
  const stripped = decoded.replace(/^\uFEFF/, '')
  // 还原结果仍含替换字符则不算成功
  if (countReplacementChars(stripped) > 0) return null
  // 还原后必须显著增加中文数量（至少 2 个且明显多于原文），避免误伤普通西文
  const beforeCjk = countCjkChars(text)
  const afterCjk = countCjkChars(stripped)
  // 中文数量没有明显增加就放弃
  if (afterCjk < 2 || afterCjk <= beforeCjk + 1) return null
  // 判定为可无损还原的双重编码乱码
  return stripped
}

/** 文本质量检查结果。 */
export interface TextQualityInspection {
  /** 是否疑似存在乱码 */
  suspectedMojibake: boolean
  /** 是否可无损还原双重编码乱码 */
  repairable: boolean
  /** 还原后的文本（不可还原时不设置） */
  repairedText?: string
  /** 残留替换字符数量 */
  replacementChars: number
}

/**
 * 检查一段已解码文本是否存在乱码或可修复的双重编码。
 * @param text 待检查文本
 */
export function inspectTextQuality(text: string): TextQualityInspection {
  // 统计替换字符
  const replacementChars = countReplacementChars(text)
  // 尝试无损还原双重编码乱码
  const repairedText = tryRepairDoubleEncodedUtf8(text)
  // 可还原时必然疑似乱码
  const repairable = repairedText !== null
  // 不可还原但出现多次典型乱码组合时也标记疑似乱码
  const suspectedMojibake = repairable || countMojibakeMarkers(text) >= 3
  // 返回检查结果
  return { suspectedMojibake, repairable, ...(repairedText !== null ? { repairedText } : {}), replacementChars }
}

/** 把字符集别名归一化为 TextDecoder 可识别的标签。 */
function normalizeCharsetLabel(label: string): string {
  // 去空白并转小写
  const value = (label || '').trim().toLowerCase()
  // 空值直接返回
  if (!value) return ''
  // UTF-8 常见别名
  if (value === 'utf8' || value === 'utf-8' || value === 'unicode-1-1-utf-8') return 'utf-8'
  // 中文常见 GB 系列统一用 GB18030 超集解码
  if (value === 'gb2312' || value === 'gbk' || value === 'gb18030' || value === 'x-gbk' || value === 'gb_2312-80') return 'gb18030'
  // UTF-16 别名
  if (value === 'utf-16' || value === 'utf16' || value === 'utf-16le') return 'utf-16le'
  // 其他值原样返回，由 TextDecoder 判断是否支持
  return value
}

/**
 * 从 HTML/XML 头部字节中嗅探声明的字符集（meta charset / http-equiv / xml encoding）。
 * @param bytes 原始字节
 */
export function sniffHtmlCharset(bytes: Uint8Array): string {
  // 最多检查前 4096 字节，足够覆盖 head 区声明
  const limit = Math.min(bytes.length, 4096)
  // 按单字节转成字符串，只用于查找 ASCII 字符集声明
  let head = ''
  // 逐字节拼接
  for (let i = 0; i < limit; i += 1) head += String.fromCharCode(bytes[i])
  // 优先匹配 <meta charset="...">
  const metaCharset = /<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9._-]+)/i.exec(head)
  // 命中直接返回归一化标签
  if (metaCharset && metaCharset[1]) return normalizeCharsetLabel(metaCharset[1])
  // 再匹配 XML 声明 encoding="..."
  const xmlEncoding = /<\?xml[^>]+encoding\s*=\s*["']([a-z0-9._-]+)["']/i.exec(head)
  // 命中返回归一化标签
  if (xmlEncoding && xmlEncoding[1]) return normalizeCharsetLabel(xmlEncoding[1])
  // 未声明返回空串
  return ''
}

/** 尝试使用指定字符集标签宽松解码字节，标签不受支持时返回 null。 */
function decodeWithLabel(bytes: Uint8Array, label: string, fatal = false): string | null {
  // 标签为空不处理
  if (!label) return null
  // 尝试创建解码器，不支持的标签会被捕获
  try {
    // fatal 为 true 时遇到非法序列抛出异常
    return new TextDecoder(label, { fatal }).decode(bytes)
  } catch {
    // 标签不支持或非法序列均返回 null
    return null
  }
}

/** 判断宽松解码结果是否足够干净（替换字符比例极低）。 */
function isDecodeClean(text: string): boolean {
  // 计算替换字符数量
  const bad = countReplacementChars(text)
  // 没有替换字符直接通过
  if (bad === 0) return true
  // 极少量替换字符可接受（不超过 0.2%）
  return bad <= Math.max(1, Math.floor(text.length * 0.002))
}

/** decodeTextBuffer 的可选参数。 */
export interface DecodeTextOptions {
  /** 外部声明的字符集（如 HTTP Content-Type 中的 charset） */
  declaredCharset?: string
}

/**
 * 自动识别编码并解码文本字节，必要时自动修复双重编码乱码。
 * 判断顺序：BOM → 声明字符集（参数 / meta）→ 严格 UTF-8 → GB18030 回退 → 宽松 UTF-8。
 * @param input 原始字节
 * @param options 可选解码参数
 */
export function decodeTextBuffer(input: Uint8Array, options?: DecodeTextOptions): DecodedTextResult {
  // 统一成 Uint8Array
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  // 最终文本
  let text = ''
  // 识别到的编码
  let encoding: DecodedTextEncoding = 'utf-8'
  // 是否命中 BOM 分支
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    // UTF-8 BOM：去掉前 3 字节按 UTF-8 解码
    text = new TextDecoder('utf-8').decode(bytes.subarray(3))
    // 记录编码
    encoding = 'utf-8-bom'
  } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    // UTF-16LE BOM
    text = new TextDecoder('utf-16le').decode(bytes.subarray(2))
    // 记录编码
    encoding = 'utf-16le'
  } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    // UTF-16BE BOM
    text = new TextDecoder('utf-16be').decode(bytes.subarray(2))
    // 记录编码
    encoding = 'utf-16be'
  } else {
    // 优先取外部声明，其次嗅探 HTML/XML 头部 charset
    const declared = normalizeCharsetLabel(options?.declaredCharset || sniffHtmlCharset(bytes))
    // 非 UTF-8 的明确声明先按声明解码
    if (declared && declared !== 'utf-8') {
      // 使用声明字符集宽松解码
      const declaredText = decodeWithLabel(bytes, declared, false)
      // 解码干净才采纳
      if (declaredText !== null && isDecodeClean(declaredText)) {
        // 记录文本
        text = declaredText
        // 记录编码名称
        encoding = declared === 'gb18030' ? 'gb18030' : declared === 'utf-16le' ? 'utf-16le' : 'unknown'
      }
    }
    // 尚未解出内容时按严格 UTF-8 → GB18030 → 宽松 UTF-8 回退
    if (!text) {
      // 先尝试严格 UTF-8，成功后直接使用
      const strictUtf8 = decodeWithLabel(bytes, 'utf-8', true)
      // 严格解码成功说明是合法 UTF-8
      if (strictUtf8 !== null) {
        // 记录文本
        text = strictUtf8
        // 记录编码
        encoding = 'utf-8'
      } else {
        // 严格 UTF-8 失败，优先尝试中文 Windows 常见 GB18030
        const gbText = decodeWithLabel(bytes, 'gb18030', false)
        // GB18030 解码干净时采纳
        if (gbText !== null && isDecodeClean(gbText)) {
          // 记录文本
          text = gbText
          // 记录编码
          encoding = 'gb18030'
        } else {
          // 都失败时退回宽松 UTF-8，尽量保留可读内容
          text = new TextDecoder('utf-8').decode(bytes)
          // 编码未知
          encoding = 'unknown'
        }
      }
    }
  }
  // 去掉文本开头可能残留的 BOM 字符
  text = text.replace(/^\uFEFF/, '')
  // 检查双重编码乱码并尝试无损还原
  const quality = inspectTextQuality(text)
  // 是否发生了自动修复
  let repaired = false
  // 面向用户的提示文案
  let notice: string | undefined
  // 可无损还原时替换为正确文本
  if (quality.repairable && quality.repairedText) {
    // 还原后再次去掉可能的 BOM 字符
    text = quality.repairedText.replace(/^\uFEFF/, '')
    // 标记已修复
    repaired = true
    // 写入统一提示
    notice = DOUBLE_ENCODING_PREVIEW_NOTICE
  }
  // 统计修复后仍残留的替换字符
  const replacementChars = countReplacementChars(text)
  // 没有修复提示时按编码类型补充可读说明
  if (!notice) {
    // 仍有替换字符说明编码不完整
    if (replacementChars > 0) notice = '文件包含无法识别的字符（编码可能损坏），部分内容可能显示异常。'
    // GBK 等编码已自动转换时提示用户
    else if (encoding === 'gb18030') notice = '文件为 GBK/GB18030 编码，已自动按该编码解码显示。'
    // UTF-16 编码已自动转换时提示用户
    else if (encoding === 'utf-16le' || encoding === 'utf-16be') notice = '文件为 UTF-16 编码，已自动转换显示。'
  }
  // 返回完整解码结果
  return { text, encoding, repaired, replacementChars, ...(notice ? { notice } : {}) }
}

/**
 * 解码 HTTP 文本响应：优先使用响应头 charset，其次 HTML meta 声明，再走通用回退逻辑。
 * @param input 响应体原始字节
 * @param contentType 响应头 content-type（可含 charset）
 */
export function decodeHttpBody(input: Uint8Array, contentType: string): DecodedTextResult {
  // 从 content-type 中提取 charset 参数
  const matched = /charset\s*=\s*["']?([a-z0-9._-]+)/i.exec(contentType || '')
  // 有声明则传入，否则交给 decodeTextBuffer 自行嗅探 meta
  return decodeTextBuffer(input, matched && matched[1] ? { declaredCharset: matched[1] } : undefined)
}

/**
 * 落盘文本文件编码质检（供 bash_tool 等写入后检查）。
 * @param input 文件原始字节
 * @returns 存在问题时的可读说明；正常时返回 null
 */
export function inspectTextEncodingIssue(input: Uint8Array): string | null {
  // 解码并检查
  const decoded = decodeTextBuffer(input)
  // 双重编码乱码可修复也属于落盘异常，必须提示写入方
  if (decoded.repaired) return '内容疑似双重编码乱码（UTF-8 被错误转码后保存），中文显示异常'
  // 有替换字符说明字节损坏或编码错误
  if (decoded.replacementChars > 0) return '包含无法识别的替换字符，编码可能损坏'
  // 未发现问题
  return null
}