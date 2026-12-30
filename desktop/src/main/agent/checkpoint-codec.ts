/**
 * 阶段 21P：主循环检查点消息的编解码器。
 * 检查点需要写入 SQLite（JSON 文本），但运行时消息里可能包含 Uint8Array 图片字节、undefined 等
 * 无法直接 JSON 往返的内容；这里统一把二进制转成 base64 标记，读取时还原为 Uint8Array，
 * 并对历史版本里已损坏的图片/工具结果片段做降级修复，避免续跑时触发 Invalid prompt 导致上下文丢失。
 */

// 二进制标记字段名：只在本模块内部使用，避免和 AI SDK 消息字段冲突
const BINARY_MARKER = '__yunqiCheckpointBinary'
// 递归编码最大深度：防止异常结构导致栈溢出
const MAX_DEPTH = 32

/** 判断值是否为二进制字节视图（Node Buffer 也是 Uint8Array 子类）。 */
function isBinaryView(value: unknown): value is Uint8Array {
  // 只看 Uint8Array 及其子类，覆盖 Buffer
  return value instanceof Uint8Array
}

/** 把二进制字节编码为可 JSON 序列化的 base64 标记对象。 */
function encodeBinary(bytes: Uint8Array): Record<string, string> {
  // 用 Buffer 对原视图的精确切片做 base64，避免整个底层 ArrayBuffer 被误编码
  return {
    [BINARY_MARKER]: 'base64',
    data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  }
}

/** 递归编码任意值：二进制转标记，普通对象/数组保持结构，undefined/函数等直接丢弃。 */
function encodeValue(value: unknown, depth: number): unknown {
  // 超过深度上限按字符串降级，避免异常递归
  if (depth > MAX_DEPTH) return String(value)
  // null 原样保留
  if (value === null) return null
  // 字符串、布尔、数字直接保留（NaN/Infinity 交给 JSON 阶段变 null）
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return value
  // 二进制视图转 base64 标记
  if (isBinaryView(value)) return encodeBinary(value)
  // ArrayBuffer 转 Uint8Array 后编码
  if (value instanceof ArrayBuffer) return encodeBinary(new Uint8Array(value))
  // 数组逐项编码
  if (Array.isArray(value)) return value.map((item) => encodeValue(item, depth + 1))
  // 普通对象逐键编码并跳过 undefined/函数/symbol
  if (typeof value === 'object') {
    // 编码结果对象
    const result: Record<string, unknown> = {}
    // 遍历自有可枚举键
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      // 跳过函数、undefined、symbol 等不能 JSON 化的值
      if (typeof item === 'function' || typeof item === 'symbol' || item === undefined) continue
      // 写入编码后的值
      result[key] = encodeValue(item, depth + 1)
    }
    // 返回对象
    return result
  }
  // 其他类型（函数/symbol/bigint/undefined）统一丢弃，用 null 占位由调用方过滤
  return undefined
}

/**
 * 把循环里的原始消息数组编码为可安全 JSON 落库的检查点消息数组。
 * 纯文本消息保持原样，仅图片字节被转成 base64 标记。
 */
export function encodeCheckpointMessages(messages: unknown[]): unknown[] {
  // 逐条编码，过滤掉无法保留的项
  return (Array.isArray(messages) ? messages : []).map((message) => encodeValue(message, 0)).filter((item) => item !== undefined)
}

/** 判断对象是否为二进制 base64 标记。 */
function isBinaryMarker(value: unknown): value is { [BINARY_MARKER]: string; data: string } {
  // 必须是对象且标记字段为 base64
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  // 读取标记字段
  const marker = (value as Record<string, unknown>)[BINARY_MARKER]
  // 只识别本模块写出的标记格式
  return marker === 'base64' && typeof (value as Record<string, unknown>).data === 'string'
}

/** 递归解码检查点数据：base64 标记还原 Uint8Array，普通对象/数组保持结构。 */
function decodeValue(value: unknown, depth: number): unknown {
  // 超过深度上限原样返回，后续校验会兜底
  if (depth > MAX_DEPTH) return value
  // 命中二进制标记则还原字节数组
  if (isBinaryMarker(value)) return new Uint8Array(Buffer.from(value.data, 'base64'))
  // 数组逐项还原
  if (Array.isArray(value)) return value.map((item) => decodeValue(item, depth + 1))
  // 普通对象逐键还原
  if (value && typeof value === 'object') {
    // 还原结果对象
    const result: Record<string, unknown> = {}
    // 遍历自有键
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      // 递归还原值
      result[key] = decodeValue(item, depth + 1)
    }
    // 返回对象
    return result
  }
  // 基础类型原样返回
  return value
}

/** 把非法图片片段降级成文本说明，避免整个检查点续跑报 Invalid prompt。 */
function sanitizeContentPart(part: unknown): unknown {
  // 非对象片段直接丢弃
  if (!part || typeof part !== 'object' || Array.isArray(part)) return undefined
  // 读取片段类型
  const record = part as Record<string, unknown>
  // 图片片段要求 image 为字符串 URL 或 Uint8Array 字节
  if (record.type === 'image') {
    // 合法字符串或字节保留
    if (typeof record.image === 'string' || isBinaryView(record.image)) return record
    // 旧版本 JSON 序列化损坏的图片字节无法还原，用文字占位保住消息结构
    return { type: 'text', text: '[历史图片内容在旧检查点中已损坏，无法还原]' }
  }
  // 文本片段要求 text 为字符串，否则转字符串
  if (record.type === 'text') {
    // 保证 text 字段为字符串
    return { ...record, text: typeof record.text === 'string' ? record.text : String(record.text ?? '') }
  }
  // 工具调用片段补全 input，避免 input 缺失触发校验失败
  if (record.type === 'tool-call') {
    // input 必须是可序列化对象，缺失时用空对象兜底
    const input = record.input && typeof record.input === 'object' ? record.input : {}
    // 返回补全后的片段
    return { ...record, input }
  }
  // 其他片段（tool-result 等）原样保留
  return record
}

/** 校验并清洗单条运行时消息，保证符合 AI SDK ModelMessage 的基本结构。 */
function sanitizeMessage(message: unknown): unknown {
  // 非对象消息丢弃
  if (!message || typeof message !== 'object' || Array.isArray(message)) return undefined
  // 读取消息字段
  const record = message as Record<string, unknown>
  // 只接受 AI SDK 认识的四种角色
  if (record.role !== 'user' && record.role !== 'assistant' && record.role !== 'system' && record.role !== 'tool') {
    return undefined
  }
  // 读取正文内容
  const content = record.content
  // 数组内容逐片段清洗并过滤空项
  if (Array.isArray(content)) {
    // 清洗后的片段列表
    const parts = content.map((part) => sanitizeContentPart(part)).filter((part) => part !== undefined)
    // 空内容会导致 prompt 校验失败，用空文本兜底
    return { ...record, content: parts.length > 0 ? parts : [{ type: 'text', text: '' }] }
  }
  // 非数组内容统一转成文本，避免结构损坏触发校验失败
  return { ...record, content: typeof content === 'string' ? content : String(content ?? '') }
}

/**
 * 把数据库读出的检查点消息还原为可传给 AI SDK 的 ModelMessage 数组。
 * 同时兼容编码前的老检查点：历史损坏的图片片段会降级为文本占位，而不是让续跑直接报错。
 */
export function decodeCheckpointMessages(rawMessages: unknown[]): unknown[] {
  // 先做深拷贝与二进制还原，再逐条清洗
  const decoded = Array.isArray(rawMessages) ? rawMessages.map((item) => decodeValue(item, 0)) : []
  // 逐条清洗并过滤无效消息
  return decoded.map((item) => sanitizeMessage(item)).filter((item) => item !== undefined)
}