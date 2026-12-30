/**
 * 模型调用错误分类（阶段 15）：
 * - 把上游异常拆成上下文超长、鉴权、限流、超时、网络、服务端、配额、参数错误和未知；
 * - 为重试、切换备用模型、自动压缩重试提供统一判断，避免主循环里散落错误字符串正则；
 * - 纯函数实现，便于单元测试覆盖不同供应商的错误文案。
 */

/** 模型错误大类。 */
export type ModelErrorKind =
  | 'context_length'
  | 'auth'
  | 'quota'
  | 'rate_limit'
  | 'timeout'
  | 'network'
  | 'server'
  | 'invalid_request'
  | 'unknown'

/** 分类结果。 */
export interface ClassifiedModelError {
  /** 错误大类 */
  kind: ModelErrorKind
  /** 是否适合自动重试或切换备用模型 */
  retryable: boolean
  /** 原始 HTTP 状态码；未提供时为 null */
  status: number | null
}

/** 从错误对象上读取数字状态码，兼容 status/statusCode/code 字段。 */
function extractStatusCode(error: unknown): number | null {
  // 非对象无法读取
  if (!error || typeof error !== 'object') return null
  // 读取可能挂状态码的字段
  const record = error as Record<string, unknown>
  // 逐个候选字段解析
  for (const key of ['status', 'statusCode', 'code']) {
    // 取原始值
    const raw = record[key]
    // 数字且合法
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 100 && raw < 600) return raw
    // 纯数字字符串
    if (typeof raw === 'string' && /^\d{3}$/.test(raw.trim())) return Number(raw.trim())
  }
  // 继续查看嵌套 response.status
  const response = record.response
  // response 是对象时继续读取状态码
  if (response && typeof response === 'object') {
    // 取 response.status
    const nested = Number((response as Record<string, unknown>).status)
    // 合法状态码返回
    if (Number.isFinite(nested) && nested >= 100 && nested < 600) return nested
  }
  // 没读到
  return null
}

/** 把错误对象与多层 cause 拼成用于正则判断的小写文本。 */
function collectErrorText(error: unknown): string {
  // 文本片段集合
  const parts: string[] = []
  // 最多向下展开 3 层 cause，避免循环引用
  let current: unknown = error
  // 逐层收集
  for (let depth = 0; depth < 4 && current; depth += 1) {
    // Error 实例取 message 与 name
    if (current instanceof Error) {
      parts.push(current.message, current.name)
    } else if (typeof current === 'string') {
      // 字符串直接加入
      parts.push(current)
    } else if (typeof current === 'object') {
      // 普通对象序列化后作为兜底文本
      const record = current as Record<string, unknown>
      // 读取常见 message/code/type 字段
      parts.push(String(record.message ?? ''), String(record.code ?? ''), String(record.type ?? ''))
      // 读取嵌套 error/message
      try {
        parts.push(JSON.stringify(record))
      } catch {
        // 循环引用等序列化失败忽略
      }
    }
    // 进入下一层 cause
    current = current && typeof current === 'object' ? (current as Record<string, unknown>).cause : undefined
  }
  // 合并并转小写
  return parts.join(' ').toLowerCase()
}

/** 判断错误是否属于上下文长度超限。 */
export function isContextLengthError(error: unknown): boolean {
  // 状态 413 也按上下文/请求体过大处理
  const status = extractStatusCode(error)
  // 文本用于正则匹配
  const text = collectErrorText(error)
  // 常见供应商上下文超限文案
  return (
    status === 413 ||
    /context_length_exceeded|context length|context window|maximum context|max context|prompt is too long|prompt too long|too many tokens|reduce the length|token limit|input is too long|超过.{0,6}上下文|上下文.{0,8}(超|过长)|提示词过长|输入过长/.test(
      text
    )
  )
}

/** 判断错误文案是否属于临时性工具失败（用于只读工具安全重试）。 */
export function isTransientToolFailure(value: unknown): boolean {
  // 拼接结果对象里的错误文本
  const text =
    typeof value === 'string'
      ? value
      : (() => {
          // 尝试序列化工具结果
          try {
            return JSON.stringify(value ?? '')
          } catch {
            // 序列化失败退回字符串
            return String(value ?? '')
          }
        })()
  // 匹配临时网络、限流、超时类错误
  return /(econnreset|etimedout|econnrefused|enotfound|eai_again|socket hang up|fetch failed|network|rate.?limit|too many requests|overloaded|temporarily|service unavailable|bad gateway|gateway timeout|timeout|timed out|超时|限流|稍后重试)/i.test(
    text
  )
}

/** 对模型调用异常进行分类并给出是否可重试。 */
export function classifyModelError(error: unknown): ClassifiedModelError {
  // 状态码与文本
  const status = extractStatusCode(error)
  // 错误文本
  const text = collectErrorText(error)
  // 上下文超长：不按普通重试处理，由主循环先压缩上下文
  if (isContextLengthError(error)) {
    return { kind: 'context_length', retryable: false, status }
  }
  // 鉴权/权限错误：重试无意义
  if (
    status === 401 ||
    status === 403 ||
    /invalid api key|incorrect api key|invalid_api_key|unauthorized|authentication failed|authentication error|forbidden|未授权|鉴权失败|api key/.test(
      text
    )
  ) {
    return { kind: 'auth', retryable: false, status }
  }
  // 配额耗尽：重试通常无效，应提示用户充值或换 Key
  if (/insufficient_quota|exceeded your current quota|quota exceeded|余额不足|额度不足|额度已用完/.test(text)) {
    return { kind: 'quota', retryable: false, status }
  }
  // 限流：可重试
  if (status === 429 || /rate.?limit|too many requests|too many request|请求过于频繁|限流/.test(text)) {
    return { kind: 'rate_limit', retryable: true, status }
  }
  // 超时：可重试
  if (status === 408 || status === 504 || /timed out|timeout|请求超时|超时/.test(text)) {
    return { kind: 'timeout', retryable: true, status }
  }
  // 网络错误：可重试
  if (
    /(econnreset|etimedout|econnrefused|enotfound|eai_again|socket hang up|fetch failed|network error|connection reset|connection refused)/.test(
      text
    )
  ) {
    return { kind: 'network', retryable: true, status }
  }
  // 服务端或网关错误：可重试
  if (
    (status !== null && [409, 425, 500, 502, 503, 504, 529].includes(status)) ||
    /overloaded|service unavailable|bad gateway|gateway timeout|temporarily|模型服务繁忙|服务不可用/.test(text)
  ) {
    return { kind: 'server', retryable: true, status }
  }
  // 参数或请求格式错误：重试无意义
  if (
    (status !== null && [400, 404, 405, 422].includes(status)) ||
    /invalid_request_error|invalid parameter|bad request|model not found|does not exist|请求参数/.test(text)
  ) {
    return { kind: 'invalid_request', retryable: false, status }
  }
  // 其他未知错误保守不重试
  return { kind: 'unknown', retryable: false, status }
}

/** 兼容旧调用：只返回是否可自动重试。 */
export function isRetryableModelError(error: unknown): boolean {
  // 复用分类结果
  return classifyModelError(error).retryable
}