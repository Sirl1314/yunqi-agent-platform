/**
 * 阶段 21A：全局错误提示的文案集中映射与错误归一化。
 * - 错误码 → 用户可读中文文案统一放这里，渲染层与主进程共用，禁止在页面散落硬编码文案；
 * - 归一化函数剥离 Electron IPC / Node 的包装前缀，把形形色色的异常转成稳定结构；
 * - 纯函数、无副作用，可在 node:test 中直接测试。
 */

/** 归一化后的错误结构：渲染层全局提示统一消费这个形状。 */
export interface NormalizedError {
  /** 是否识别出已知错误码。 */
  known: boolean
  /** 稳定错误码（unknown 表示未识别）。 */
  code: string
  /** 用户可读文案（永远非空）。 */
  message: string
  /** 可选技术详情（如堆栈摘要），提示条 hover / 详情里展示。 */
  detail?: string
}

/** 默认文案集中定义，未知错误兜底用。 */
export const DEFAULT_ERROR_TEXT = '操作失败，请稍后重试'

/** 未知错误码常量。 */
export const UNKNOWN_ERROR_CODE = 'unknown'

/** Electron IPC 调用失败时 Error.message 的前缀（Electron 版本间有细微差异，按子串剥离）。 */
const IPC_ERROR_PREFIXES = [
  "Error invoking remote method '",
  'Error invoking remote method "'
] as const

/** 已知错误码 → 用户文案映射：按「稳定错误码」优先匹配。 */
export const ERROR_CODE_TEXT: Record<string, string> = {
  // 登录与会话
  NOT_LOGGED_IN: '尚未登录，请先登录后再操作',
  SESSION_EXPIRED: '登录已过期，请重新登录',
  AUTH_FAILED: '账号或密码不正确',
  // 权限
  PERMISSION_DENIED: '没有权限执行此操作',
  FORBIDDEN: '没有权限访问该资源',
  NOT_FOUND: '内容不存在或已被删除',
  // 网络与超时
  NETWORK_ERROR: '网络连接失败，请检查网络后重试',
  TIMEOUT: '请求超时，请稍后重试',
  ECONNREFUSED: '无法连接到服务器，请确认云端服务已启动',
  ECONNRESET: '连接被重置，请稍后重试',
  ENOTFOUND: '无法解析服务器地址，请检查网络配置',
  ETIMEDOUT: '请求超时，请稍后重试',
  // 模型与额度
  INSUFFICIENT_QUOTA: '额度不足，请联系管理员或补充额度',
  MODEL_NOT_CONFIGURED: '尚未配置可用模型，请先在设置中添加模型',
  MODEL_ERROR: '模型调用失败，请稍后重试',
  CONTEXT_EXCEEDED: '输入超过模型上下文上限，请缩短内容或调整压缩策略',
  // 文件与工作区
  FILE_NOT_FOUND: '文件不存在或已被移动',
  WORKSPACE_OUTSIDE: '操作超出工作区范围，已按拒绝处理',
  // 任务
  TASK_CANCELLED: '任务已取消',
  TASK_ABORTED: '任务已中止'
}

/** 已知错误文案关键词（错误 message 片段）→ 替换文案：按「片段包含」兜底匹配。 */
export const ERROR_FRAGMENT_TEXT: ReadonlyArray<readonly [string, string]> = [
  ['未登录', '尚未登录，请先登录后再操作'],
  ['登录已过期', '登录已过期，请重新登录'],
  ['额度不足', '额度不足，请联系管理员或补充额度'],
  ['没有权限', '没有权限执行此操作'],
  ['权限不足', '没有权限执行此操作'],
  ['request timed out', '请求超时，请稍后重试'],
  ['timeout', '请求超时，请稍后重试'],
  ['ECONNREFUSED', '无法连接到服务器，请确认云端服务已启动'],
  ['fetch failed', '网络连接失败，请检查网络后重试'],
  ['JSON 解析失败', '返回数据格式异常，请稍后重试']
]

/** Electron invoke 异常 message 里「Error: 」包装的标记（method 名与正文之间）。 */
const IPC_MESSAGE_MARKER = ': Error: '

/**
 * 从异常里取 message 并剥离 Electron IPC 包装前缀。
 * 如 "Error invoking remote method 'agent:stream': Error: 额度不足" → "额度不足"。
 */
export function extractErrorMessage(err: unknown): string {
  // 直接是字符串时原样返回
  if (typeof err === 'string') return err
  // null/undefined 无文案，交给 normalizeError 走兜底
  if (err === null || err === undefined) return ''
  // Error 实例取 message
  if (err instanceof Error) {
    const text = err.message || ''
    // 以 IPC 包装前缀开头时，截取 ": Error: " 之后的正文
    for (const prefix of IPC_ERROR_PREFIXES) {
      if (text.startsWith(prefix)) {
        const marker = text.indexOf(IPC_MESSAGE_MARKER)
        return marker >= 0 ? text.slice(marker + IPC_MESSAGE_MARKER.length) : text.slice(prefix.length)
      }
    }
    return text
  }
  // 其他类型尽力转字符串；无意义的对象表示按无文案处理
  try {
    const text = String(err)
    return text === '[object Object]' ? '' : text
  } catch {
    return ''
  }
}

/**
 * 把任意异常归一化为稳定错误结构：优先识别错误码/片段，拿不到时返回原文。
 * 主进程 {ok:false, code, message} 形态先按 code 匹配，再按 message 片段匹配。
 */
export function normalizeError(err: unknown, fallback = DEFAULT_ERROR_TEXT): NormalizedError {
  // 结构化对象（IPC 返回的 {ok:false, code, message} 可能被页面 throw 或透传）
  if (err && typeof err === 'object' && 'message' in err) {
    const obj = err as Record<string, unknown>
    const code = typeof obj.code === 'string' ? obj.code : ''
    const message = typeof obj.message === 'string' && obj.message ? obj.message : extractErrorMessage(err)
    if (code && ERROR_CODE_TEXT[code]) {
      return { known: true, code, message: ERROR_CODE_TEXT[code], detail: message }
    }
    return normalizeError(message, fallback)
  }
  // 文本形态：先按已知片段匹配，再按错误码全集匹配
  const text = extractErrorMessage(err)
  for (const [fragment, mapped] of ERROR_FRAGMENT_TEXT) {
    if (text.toLowerCase().includes(fragment.toLowerCase())) {
      return { known: true, code: UNKNOWN_ERROR_CODE, message: mapped, detail: text }
    }
  }
  if (ERROR_CODE_TEXT[text]) {
    return { known: true, code: text, message: ERROR_CODE_TEXT[text], detail: text }
  }
  // 未知错误：保留原文作为消息（比通用兜底更具体），无原文才用兜底
  const finalMessage = text.trim() ? text.trim() : fallback
  return { known: false, code: UNKNOWN_ERROR_CODE, message: finalMessage, detail: text || undefined }
}

/**
 * FastAPI 请求体校验错误里常见字段名 → 界面中文名称的集中映射。
 * 未收录的字段回退为字段名本身，保证任何接口的 422 都能翻译成人话。
 */
export const VALIDATION_FIELD_LABELS: Record<string, string> = {
  // 账号与密码相关字段
  account: '账号',
  password: '密码',
  old_password: '当前密码',
  new_password: '新密码',
  admin_password: '初始密码',
  admin_account: '管理员账号',
  email: '邮箱',
  code: '验证码',
  // 租户与成员相关字段
  tenant_name: '租户名称',
  name: '名称',
  role: '角色',
  status: '状态',
  contact_name: '联系人',
  contact_phone: '联系电话',
  // 通用字段
  id: '编号',
  message: '内容',
  title: '标题',
  content: '内容'
}

/** 把 FastAPI 校验错误里的字段路径转成中文名称。 */
function validationFieldLabel(loc: unknown): string {
  // 字段路径必须是数组，否则无法定位字段
  if (!Array.isArray(loc) || loc.length === 0) return '请求参数'
  // 过滤掉 body/query/path 这类位置前缀，只保留真正的字段名
  const names = loc.filter((part) => part !== 'body' && part !== 'query' && part !== 'path')
  // 路径里只剩位置前缀时按请求参数处理
  if (names.length === 0) return '请求参数'
  // 取最后一级字段名（嵌套对象时最贴近具体出错字段）
  const field = String(names[names.length - 1])
  // 优先用中文映射，未收录的字段直接用原字段名
  return VALIDATION_FIELD_LABELS[field] || field
}

/** 把单条 FastAPI 校验错误项转成中文提示。 */
function formatValidationItem(item: unknown): string {
  // 非对象项无法判断类型，直接转字符串兜底
  if (!item || typeof item !== 'object') return String(item)
  // 读取校验错误项的标准字段
  const record = item as { type?: unknown; loc?: unknown; msg?: unknown; ctx?: Record<string, unknown> }
  // 转出字段中文名
  const label = validationFieldLabel(record.loc)
  // 读取错误类型，用于按类别给出中文说明
  const type = typeof record.type === 'string' ? record.type : ''
  // 读取上下文里的长度限制
  const minLength = typeof record.ctx?.min_length === 'number' ? record.ctx.min_length : undefined
  // 读取上下文里的最大长度限制
  const maxLength = typeof record.ctx?.max_length === 'number' ? record.ctx.max_length : undefined
  // 字符串过短：带上具体最小长度，例如「密码至少 8 个字符」
  if (type === 'string_too_short') {
    return `${label}至少 ${minLength ?? '?'} 个字符`
  }
  // 字符串过长：带上具体最大长度
  if (type === 'string_too_long') {
    return `${label}不能超过 ${maxLength ?? '?'} 个字符`
  }
  // 缺少必填字段
  if (type === 'missing') return `缺少必填项：${label}`
  // 类型不匹配（例如该传字符串却传了对象）
  if (type.endsWith('_type')) return `${label}格式不正确`
  // 正则或枚举不匹配
  if (type === 'string_pattern_mismatch' || type === 'literal_error' || type === 'enum') {
    return `${label}的取值不符合要求`
  }
  // Pydantic 正则/自定义校验：msg 形如「Value error, 请输入正确的邮箱地址」，剥掉英文前缀直接用中文
  if (type === 'value_error') {
    // 读取原始提示文本
    const raw = typeof record.msg === 'string' ? record.msg : ''
    // 去掉 Pydantic 自动加的英文前缀
    const stripped = raw.replace(/^Value error,\s*/i, '')
    // 剥完非空就使用，否则回退到通用中文提示
    return stripped || `${label}格式不正确`
  }
  // 其他类型：优先使用后端自带说明，没有说明时给通用中文提示
  return typeof record.msg === 'string' && record.msg ? `${label}：${record.msg}` : `${label}格式不正确`
}

/**
 * 把 FastAPI 校验错误 detail（字符串或校验错误数组）转成用户可读的中文提示。
 * 用于云端 422 等参数校验失败场景，避免把 JSON 数组原样甩到界面上。
 */
export function formatCloudValidationDetail(detail: unknown): string {
  // detail 是字符串时原样返回（可能是后端人话提示或兜底英文）
  if (typeof detail === 'string') return detail
  // detail 是数组时逐项翻译后拼接
  if (Array.isArray(detail)) {
    // 逐项翻译成中文
    const parts = detail.map((item) => formatValidationItem(item)).filter((text) => text.trim() !== '')
    // 至少翻译出一条就返回拼接结果
    if (parts.length > 0) return parts.join('；')
    // 空数组无法翻译时给通用中文提示
    return '请求参数不合法'
  }
  // detail 是单个对象（非数组）时按单条校验错误翻译
  if (detail && typeof detail === 'object') return formatValidationItem(detail)
  // 其他情况返回通用中文提示
  return '请求参数不合法'
}
