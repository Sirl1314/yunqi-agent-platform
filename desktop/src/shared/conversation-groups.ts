/**
 * 阶段 77：侧栏会话时间分组纯函数。
 * 置顶会话单独成组；普通会话按本地自然日分为「今天 / 昨天 / 7 天内 / 30 天内 / 更早」。
 * 不依赖 Vue / Pinia，便于在 node:test 中直接做离线回归测试。
 */

/** 会话时间分组键（固定顺序见 GROUP_ORDER） */
export type ConversationTimeGroupKey = 'pinned' | 'today' | 'yesterday' | 'last7Days' | 'last30Days' | 'earlier'

/** 分组展示标题：全站共用一份固定文案，避免不同位置口径不一致 */
export const CONVERSATION_TIME_GROUP_LABELS: Record<ConversationTimeGroupKey, string> = {
  // 置顶分组
  pinned: '置顶',
  // 今天
  today: '今天',
  // 昨天
  yesterday: '昨天',
  // 7 天内
  last7Days: '7 天内',
  // 30 天内
  last30Days: '30 天内',
  // 更早
  earlier: '更早'
}

/** 分组渲染顺序：置顶永远在最上方，其余按时间由近到远 */
const GROUP_ORDER: ConversationTimeGroupKey[] = [
  'pinned',
  'today',
  'yesterday',
  'last7Days',
  'last30Days',
  'earlier'
]

/** 一天的毫秒数（用于按 UTC 日序号计算自然日差，避免夏令时误差） */
const DAY_MS = 24 * 60 * 60 * 1000

/** 分组所需的最小会话字段：与 ConversationView 结构兼容 */
export interface ConversationGroupInput {
  /** 置顶时间 ISO；空串或缺失表示未置顶 */
  pinnedAt?: string
  /** 最近更新时间 ISO */
  updatedAt?: string
  /** 创建时间 ISO（更新时间缺失时的回退） */
  createdAt?: string
}

/** 单个时间分组 */
export interface ConversationTimeGroup<T> {
  /** 分组键 */
  key: ConversationTimeGroupKey
  /** 分组展示标题 */
  label: string
  /** 分组内按时间倒序排列的会话 */
  items: T[]
}

/** 解析时间字符串为毫秒时间戳，非法值返回 NaN。 */
function parseTime(value: string | undefined): number {
  // 空值直接视为非法
  if (!value) return Number.NaN
  // 转为毫秒时间戳
  const time = new Date(value).getTime()
  // 非有限数值统一返回 NaN
  return Number.isFinite(time) ? time : Number.NaN
}

/** 取本地自然日序号（用 UTC 把年月日编码成整天数，只用于求差避免夏令时偏差）。 */
function localDayNumber(time: number): number {
  // 构造本地时间对象以读取本地年月日
  const date = new Date(time)
  // 用 UTC 零点消除时区与夏令时偏移，得到稳定的整天序号
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS)
}

/**
 * 将会话按置顶与本地自然日分组。
 * 规则：
 * - pinnedAt 非空的会话进入「置顶」组，按 pinnedAt 倒序；
 * - 其余会话按 updatedAt（缺失回退 createdAt）落在今天 / 昨天 / 7 天内 / 30 天内 / 更早；
 * - 组内按会话时间倒序稳定排序，空分组不返回。
 */
export function groupConversationsByTime<T extends ConversationGroupInput>(
  items: T[],
  now: Date = new Date()
): ConversationTimeGroup<T>[] {
  // 今天本地自然日序号
  const todayDay = localDayNumber(now.getTime())
  // 初始化全部桶，保证输出顺序稳定
  const buckets: Record<ConversationTimeGroupKey, T[]> = {
    // 置顶桶
    pinned: [],
    // 今天桶
    today: [],
    // 昨天桶
    yesterday: [],
    // 7 天内桶
    last7Days: [],
    // 30 天内桶
    last30Days: [],
    // 更早桶
    earlier: []
  }
  // 逐条会话归类
  for (const item of items) {
    // 置顶优先：只要 pinnedAt 有值就进入置顶组，不再参与日期分组
    if (item.pinnedAt && item.pinnedAt.trim()) {
      // 放入置顶桶
      buckets.pinned.push(item)
      // 跳过后续日期判断
      continue
    }
    // 计算会话时间：优先最近更新时间，缺失时回退创建时间
    const time = parseTime(item.updatedAt || item.createdAt)
    // 时间非法时归入更早，避免会话从列表中消失
    if (Number.isNaN(time)) {
      // 放入更早桶
      buckets.earlier.push(item)
      // 跳过后续判断
      continue
    }
    // 与会话日期的自然日差（未来时间按 0 处理归入今天）
    const dayDiff = Math.max(0, todayDay - localDayNumber(time))
    // 当天
    if (dayDiff === 0) {
      // 放入今天桶
      buckets.today.push(item)
    } else if (dayDiff === 1) {
      // 昨天
      buckets.yesterday.push(item)
    } else if (dayDiff <= 7) {
      // 2~7 天前归入 7 天内
      buckets.last7Days.push(item)
    } else if (dayDiff <= 30) {
      // 8~30 天前归入 30 天内
      buckets.last30Days.push(item)
    } else {
      // 超过 30 天归入更早
      buckets.earlier.push(item)
    }
  }
  // 取会话排序用时间：置顶组优先 pinnedAt，其余用 updatedAt 回退 createdAt
  const sortTimeOf = (item: T, pinned: boolean): number => {
    // 置顶组主时间取 pinnedAt，非置顶组取 updatedAt || createdAt
    const primary = pinned ? item.pinnedAt : item.updatedAt || item.createdAt
    // 解析主时间
    const time = parseTime(primary)
    // 主时间合法直接返回
    if (!Number.isNaN(time)) return time
    // 主时间缺失时回退到会话更新时间
    const fallback = parseTime(item.updatedAt || item.createdAt)
    // 回退时间也非法时按 0 处理
    return Number.isNaN(fallback) ? 0 : fallback
  }
  // 对单个桶做时间倒序稳定排序
  const sortBucket = (list: T[], pinned: boolean): T[] =>
    list
      .map((item, index) => ({ item, index }))
      .sort((a, b) => sortTimeOf(b.item, pinned) - sortTimeOf(a.item, pinned) || a.index - b.index)
      .map(({ item }) => item)
  // 置顶桶按置顶时间倒序
  buckets.pinned = sortBucket(buckets.pinned, true)
  // 其余每个桶按会话时间倒序
  for (const key of GROUP_ORDER) {
    // 置顶桶已单独处理
    if (key === 'pinned') continue
    // 排序当前日期桶
    buckets[key] = sortBucket(buckets[key], false)
  }
  // 过滤空分组并按固定顺序输出
  return GROUP_ORDER.filter((key) => buckets[key].length > 0).map((key) => ({
    // 分组键
    key,
    // 分组标题
    label: CONVERSATION_TIME_GROUP_LABELS[key],
    // 分组内会话
    items: buckets[key]
  }))
}