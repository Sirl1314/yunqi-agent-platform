/**
 * 北京时间工具：聊天提示词与联网搜索共用同一套时间格式化逻辑。
 * 统一固定 Asia/Shanghai 时区，避免系统时区或跨零点导致“今天”判断不一致。
 */

/** 北京时间拆解结果。 */
export interface BeijingTimeParts {
  /** 四位年份，例如 2026。 */
  year: number
  /** 月份 1-12。 */
  month: number
  /** 日期 1-31。 */
  day: number
  /** 24 小时制小时 0-23。 */
  hour: number
  /** 分钟 0-59。 */
  minute: number
  /** 中文星期，例如 星期四。 */
  weekday: string
}

/** 把任意时间对象按 Asia/Shanghai 时区拆解成年月日时分与星期。 */
export function getBeijingTimeParts(now: Date = new Date()): BeijingTimeParts {
  // 用 Intl 固定到北京时间，不依赖运行机器本地时区
  const formatter = new Intl.DateTimeFormat('zh-CN', {
    // 目标时区固定为北京时间
    timeZone: 'Asia/Shanghai',
    // 四位年份
    year: 'numeric',
    // 两位月份
    month: '2-digit',
    // 两位日期
    day: '2-digit',
    // 两位小时
    hour: '2-digit',
    // 两位分钟
    minute: '2-digit',
    // 中文星期名称
    weekday: 'long',
    // 使用 0-23 小时制，避免午夜出现 24
    hourCycle: 'h23'
  })
  // 转成键值对方便按类型取值
  const parts = formatter.formatToParts(now)
  // 读取指定类型的值，缺失时返回空串
  const pick = (type: Intl.DateTimeFormatPartTypes): string => parts.find((item) => item.type === type)?.value ?? ''
  // 组装并返回结构化时间
  return {
    // 解析年份
    year: Number(pick('year')),
    // 解析月份
    month: Number(pick('month')),
    // 解析日期
    day: Number(pick('day')),
    // 解析小时
    hour: Number(pick('hour')),
    // 解析分钟
    minute: Number(pick('minute')),
    // 读取中文星期
    weekday: pick('weekday')
  }
}

/** 把时间格式化为“2026年12月24日”，用于联网搜索 query 补全。 */
export function formatBeijingDate(now: Date = new Date()): string {
  // 先拿到北京时间拆解结果
  const parts = getBeijingTimeParts(now)
  // 拼接中文年月日
  return `${parts.year}年${parts.month}月${parts.day}日`
}

/** 把时间格式化为“2026年12月24日 星期四 00:13”，用于系统提示词注入。 */
export function formatBeijingDateTime(now: Date = new Date()): string {
  // 先拿到北京时间拆解结果
  const parts = getBeijingTimeParts(now)
  // 小时与分钟补零，保证时间宽度稳定
  const hour = String(parts.hour).padStart(2, '0')
  // 分钟补零
  const minute = String(parts.minute).padStart(2, '0')
  // 拼接完整中文日期时间
  return `${parts.year}年${parts.month}月${parts.day}日 ${parts.weekday} ${hour}:${minute}`
}