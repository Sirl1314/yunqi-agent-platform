/**
 * 工具结果图片附件契约（阶段 19C）：
 * - 工具结果对象可在顶层返回 attachments: [{ mediaType, dataBase64 }]；
 * - 主循环在回填模型/发事件/写审计前把附件拆出（避免 base64 进入 JSON 工具结果撑爆上下文与审计），
 *   校验通过后以多模态图片消息注入下一轮模型输入；
 * - 纯函数实现，方便离线单测，不依赖 Electron 或文件系统。
 */
import { AGENT_RUNTIME_LIMITS } from './agent-runtime-limits'

/** 支持的视觉图片 MIME 白名单（与附件上传白名单保持一致，厂商普遍接受）。 */
export const TOOL_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/** 拆出的单张工具图片附件。 */
export interface ToolImageAttachment {
  /** 图片 MIME 类型 */
  mediaType: string
  /** 图片原始字节 */
  data: Uint8Array
  /** 图片字节数 */
  bytes: number
}

/** 拆分工具结果与图片附件后的返回值。 */
export interface SplitToolAttachmentsResult {
  /** 已移除 attachments 字段的工具结果，可安全回填模型与事件 */
  result: unknown
  /** 校验通过的图片附件列表 */
  attachments: ToolImageAttachment[]
  /** 校验失败的附件说明（用于系统提示，不泄露 base64） */
  rejected: string[]
}

/** 判断值是否为普通对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  // 排除 null 与数组
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 校验 base64 字符串格式，避免 Buffer 宽容解码非法字符。 */
function isValidBase64(value: string): boolean {
  // 空串直接失败
  if (!value) return false
  // 标准 base64 只允许 A-Z a-z 0-9 + / 与结尾 = 填充
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false
  // base64 总长度必须是 4 的倍数
  return value.length % 4 === 0
}

/**
 * 从工具结果中拆出 attachments 字段并校验图片类型/大小。
 * 无论是否包含附件，都返回移除 attachments 后的结果浅拷贝，保持调用方结果纯净。
 */
export function splitToolResultAttachments(result: unknown): SplitToolAttachmentsResult {
  // 非对象直接原样返回
  if (!isRecord(result)) return { result, attachments: [], rejected: [] }
  // 没有 attachments 字段时无需处理
  if (!Array.isArray(result.attachments) || result.attachments.length === 0) {
    // 仍移除空 attachments 避免异常结构进入工具结果
    if ('attachments' in result) {
      // 复制并删除字段
      const { attachments: _ignored, ...rest } = result
      // 返回干净结果
      return { result: rest, attachments: [], rejected: [] }
    }
    // 原样返回
    return { result, attachments: [], rejected: [] }
  }
  // 复制工具结果并移除 attachments 字段
  const { attachments: rawAttachments, ...cleanResult } = result
  // 校验通过的附件
  const attachments: ToolImageAttachment[] = []
  // 校验失败原因
  const rejected: string[] = []
  // 逐个校验附件对象
  for (const item of rawAttachments) {
    // 非对象跳过并记录
    if (!isRecord(item)) {
      // 记录拒绝原因
      rejected.push('图片附件格式不合法')
      // 继续下一个
      continue
    }
    // 读取 MIME 类型并转小写
    const mediaType = typeof item.mediaType === 'string' ? item.mediaType.trim().toLowerCase() : ''
    // 读取 base64 字符串
    const dataBase64 = typeof item.dataBase64 === 'string' ? item.dataBase64.trim() : ''
    // 类型不在白名单拒绝
    if (!TOOL_IMAGE_MEDIA_TYPES.has(mediaType)) {
      // 记录原因
      rejected.push(`不支持的图片类型：${mediaType || '未知'}`)
      // 继续下一个
      continue
    }
    // base64 格式非法拒绝
    if (!isValidBase64(dataBase64)) {
      // 记录原因
      rejected.push('图片数据不是合法 base64')
      // 继续下一个
      continue
    }
    // 用跨环境 atob 解码 base64（主进程 Node 与渲染层均可用，避免依赖 Node Buffer 类型）
    let binary = ''
    // 解码失败视为非法数据
    try {
      // 解码为二进制字符串
      binary = atob(dataBase64)
    } catch {
      // 记录原因
      rejected.push('图片 base64 解码失败')
      // 继续下一个
      continue
    }
    // 分配字节数组
    const data = new Uint8Array(binary.length)
    // 逐字节写入
    for (let index = 0; index < binary.length; index += 1) {
      // 取字符码
      data[index] = binary.charCodeAt(index)
    }
    // 空图片拒绝
    if (data.byteLength === 0) {
      // 记录原因
      rejected.push('图片数据为空')
      // 继续下一个
      continue
    }
    // 超过单图大小上限拒绝
    if (data.byteLength > AGENT_RUNTIME_LIMITS.imageViewMaxBytes) {
      // 记录原因
      rejected.push(`图片超过大小上限（${AGENT_RUNTIME_LIMITS.imageViewMaxBytes} 字节）`)
      // 继续下一个
      continue
    }
    // 通过校验加入列表
    attachments.push({ mediaType, data, bytes: data.byteLength })
  }
  // 返回干净结果与附件
  return { result: cleanResult, attachments, rejected }
}