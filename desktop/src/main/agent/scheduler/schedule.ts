/**
 * 定时任务周期计算（阶段 8）：
 * - 纯函数，不依赖 Electron 与数据库，便于单元测试；
 * - 支持 once（单次时间）、interval（每 N 分钟）、daily（每天 HH:mm）、weekly（每周几 HH:mm）；
 * - 全部按本机本地时区计算，返回 ISO 字符串。
 */
import type { ScheduledTaskScheduleKind } from '@shared/models'

/** 校验触发方式是否为合法枚举。 */
export function isScheduledTaskScheduleKind(value: unknown): value is ScheduledTaskScheduleKind {
  // 只接受四种已定义方式
  return value === 'once' || value === 'interval' || value === 'daily' || value === 'weekly'
}

/** 规范化后的周期配置。 */
export interface NormalizedSchedule {
  // 规范化后的表达式
  expr: string
  // 首次/下次运行时间 ISO 字符串
  nextRunAt: string
  // 中文描述
  description: string
}

/** 周期校验结果。 */
export type ScheduleNormalizeResult =
  | { ok: true; schedule: NormalizedSchedule }
  | { ok: false; message: string }

/** 把周几（1=周一 … 7=周日）换算成 JS Date.getDay() 的返回值（0=周日）。 */
function weekdayToJsDay(weekday: number): number {
  // 周日 7 映射到 0，其余原值
  return weekday === 7 ? 0 : weekday
}

/** 构造本地时间的 HH:mm 正则匹配结果，返回小时与分钟。 */
function parseClock(text: string): { hour: number; minute: number } | null {
  // 匹配 0-23 时与 0-59 分
  const matched = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text.trim())
  // 不匹配返回 null
  if (!matched) return null
  // 转成数字
  return { hour: Number(matched[1]), minute: Number(matched[2]) }
}

/** 将小时与分钟格式化成两位 HH:mm。 */
function formatClock(hour: number, minute: number): string {
  // 补齐两位
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

/** 计算给定时间之后的下一次触发时间；不再触发返回空串。 */
export function computeNextRunAt(
  kind: ScheduledTaskScheduleKind,
  expr: string,
  fromMs: number
): string {
  // 单次任务：时间晚于基准点才返回，否则视为已完成不再触发
  if (kind === 'once') {
    // 解析 ISO 时间
    const parsed = new Date(expr).getTime()
    // 非法或已过期返回空串
    if (!Number.isFinite(parsed) || parsed <= fromMs) return ''
    // 返回 ISO 字符串
    return new Date(parsed).toISOString()
  }
  // 固定间隔：分钟数转毫秒后累加
  if (kind === 'interval') {
    // 解析分钟数
    const minutes = Number(expr)
    // 非法分钟数返回空串
    if (!Number.isFinite(minutes) || minutes <= 0) return ''
    // 返回下一次时间
    return new Date(fromMs + minutes * 60_000).toISOString()
  }
  // 每天：解析 HH:mm
  if (kind === 'daily') {
    // 解析时刻
    const clock = parseClock(expr)
    // 非法时刻返回空串
    if (!clock) return ''
    // 以基准时间构造候选
    const candidate = new Date(fromMs)
    // 设置到当天目标时刻，秒与毫秒归零
    candidate.setHours(clock.hour, clock.minute, 0, 0)
    // 如果今天该时刻已过或正好等于基准点，顺延到明天
    if (candidate.getTime() <= fromMs) candidate.setDate(candidate.getDate() + 1)
    // 返回 ISO 字符串
    return candidate.toISOString()
  }
  // 每周：解析「周几,HH:mm」
  const weeklyMatched = /^([1-7]),(\d{1,2}:\d{2})$/.exec(expr.trim())
  // 格式不合法返回空串
  if (!weeklyMatched) return ''
  // 解析周几与时刻
  const weekday = Number(weeklyMatched[1])
  // 解析具体时分
  const clock = parseClock(weeklyMatched[2])
  // 非法时刻返回空串
  if (!clock) return ''
  // 构造当天候选时间
  const candidate = new Date(fromMs)
  // 设置目标时分秒
  candidate.setHours(clock.hour, clock.minute, 0, 0)
  // 计算距离目标周几还有几天（0 表示今天）
  const diff = (weekdayToJsDay(weekday) - candidate.getDay() + 7) % 7
  // 先移动到目标星期几
  candidate.setDate(candidate.getDate() + diff)
  // 如果该时间已过或等于基准点，再顺延一周
  if (candidate.getTime() <= fromMs) candidate.setDate(candidate.getDate() + 7)
  // 返回 ISO 字符串
  return candidate.toISOString()
}

/** 生成周期中文描述。 */
export function describeScheduledTaskSchedule(kind: ScheduledTaskScheduleKind, expr: string): string {
  // 单次任务显示本地时间
  if (kind === 'once') {
    // 解析时间
    const date = new Date(expr)
    // 非法时间原样返回
    if (Number.isNaN(date.getTime())) return expr
    // 格式化为月-日 时:分
    return `单次 ${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${formatClock(date.getHours(), date.getMinutes())}`
  }
  // 固定间隔显示分钟
  if (kind === 'interval') return `每 ${expr} 分钟`
  // 每天显示时刻
  if (kind === 'daily') return `每天 ${expr}`
  // 每周解析周几与时刻
  const weeklyMatched = /^([1-7]),(\d{1,2}:\d{2})$/.exec(expr.trim())
  // 不匹配原样返回
  if (!weeklyMatched) return expr
  // 周几中文名
  const names = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
  // 组装中文描述
  return `每${names[Number(weeklyMatched[1]) - 1] || '周'} ${weeklyMatched[2]}`
}

/** 校验并规范化用户在界面填写的周期配置。 */
export function normalizeScheduledSchedule(
  kindInput: unknown,
  exprInput: unknown,
  nowMs: number = Date.now()
): ScheduleNormalizeResult {
  // 触发方式必须合法
  if (!isScheduledTaskScheduleKind(kindInput)) return { ok: false, message: '不支持的定时方式' }
  // 触发方式
  const kind = kindInput
  // 去空白表达式
  const raw = String(exprInput ?? '').trim()
  // 单次任务
  if (kind === 'once') {
    // 空值拒绝
    if (!raw) return { ok: false, message: '请选择单次运行时间' }
    // 解析时间
    const parsed = new Date(raw)
    // 非法时间拒绝
    if (Number.isNaN(parsed.getTime())) return { ok: false, message: '单次运行时间格式不正确' }
    // 必须晚于当前时间
    if (parsed.getTime() <= nowMs) return { ok: false, message: '单次运行时间必须晚于当前时间' }
    // 规范成 ISO
    const expr = parsed.toISOString()
    // 返回结果
    return {
      ok: true,
      schedule: { expr, nextRunAt: expr, description: describeScheduledTaskSchedule(kind, expr) }
    }
  }
  // 固定间隔
  if (kind === 'interval') {
    // 必须为正整数
    if (!/^\d+$/.test(raw)) return { ok: false, message: '间隔分钟必须是正整数' }
    // 转数字
    const minutes = Number(raw)
    // 范围限制 1 分钟到 30 天
    if (minutes < 1 || minutes > 43200) return { ok: false, message: '间隔分钟需在 1 到 43200 之间' }
    // 规范字符串
    const expr = String(minutes)
    // 返回结果
    return {
      ok: true,
      schedule: {
        expr,
        nextRunAt: computeNextRunAt(kind, expr, nowMs),
        description: describeScheduledTaskSchedule(kind, expr)
      }
    }
  }
  // 每天
  if (kind === 'daily') {
    // 解析时刻
    const clock = parseClock(raw)
    // 非法拒绝
    if (!clock) return { ok: false, message: '每天运行时间需为 HH:mm 格式' }
    // 规范时刻
    const expr = formatClock(clock.hour, clock.minute)
    // 返回结果
    return {
      ok: true,
      schedule: {
        expr,
        nextRunAt: computeNextRunAt(kind, expr, nowMs),
        description: describeScheduledTaskSchedule(kind, expr)
      }
    }
  }
  // 每周：解析周几与时刻
  const weeklyMatched = /^([1-7]),(\d{1,2}:\d{2})$/.exec(raw)
  // 格式不对拒绝
  if (!weeklyMatched) return { ok: false, message: '每周运行格式需为「周几,HH:mm」' }
  // 解析时刻
  const clock = parseClock(weeklyMatched[2])
  // 非法时刻拒绝
  if (!clock) return { ok: false, message: '每周运行时间需为 HH:mm 格式' }
  // 规范化表达式
  const expr = `${Number(weeklyMatched[1])},${formatClock(clock.hour, clock.minute)}`
  // 返回结果
  return {
    ok: true,
    schedule: {
      expr,
      nextRunAt: computeNextRunAt(kind, expr, nowMs),
      description: describeScheduledTaskSchedule(kind, expr)
    }
  }
}