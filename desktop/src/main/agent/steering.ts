/**
 * 阶段 22：运行中用户引导（Steering）队列。
 * 纯内存、无副作用：主进程 IPC 负责鉴权与把用户引导放入队列，主循环在安全边界取走并注入模型上下文。
 * 队列上限统一由 AGENT_RUNTIME_LIMITS.steering* 传入，禁止在调用点写死。
 */

/** 一条待注入模型的用户引导输入。 */
export interface SteeringInput {
  /** 引导消息 ID（由渲染层生成或主进程兜底生成），用于回传 steer_injected 让前端精确匹配待注入胶囊。 */
  id: string
  /** 已归一化（去除首尾空白）的引导正文。 */
  text: string
  /** 入队时间毫秒，用于调试与事件排序。 */
  createdAt: number
}

/** 入队失败原因码：调用方据此返回可读文案或决定回退为普通新消息。 */
export type SteeringRejectReason =
  | 'empty_text'
  | 'too_long'
  | 'queue_full'
  | 'limit_reached'
  | 'duplicate'
  | 'closed'

/** 一次入队尝试的结果。 */
export interface SteeringEnqueueResult {
  /** 是否成功进入等待注入队列。 */
  ok: boolean
  /** 失败原因码；成功时为空。 */
  reason?: SteeringRejectReason
  /** 成功入队的引导条目。 */
  input?: SteeringInput
}

/** 队列约束配置（来自 AGENT_RUNTIME_LIMITS）。 */
export interface SteeringQueueLimits {
  /** 同时在队列中等待注入的最大条数。 */
  maxPending: number
  /** 单条引导最大字符数。 */
  maxChars: number
  /** 单次运行最多接受的引导条数。 */
  maxPerRun: number
}

/** 归一化引导正文：非字符串按空串处理，字符串去除首尾空白。 */
export function normalizeSteeringText(raw: unknown): string {
  // 非字符串一律视为空文本，避免把对象/数组拼进消息上下文
  if (typeof raw !== 'string') return ''
  // 去除首尾空白后返回
  return raw.trim()
}

/** 把入队失败原因码转成用户可读中文提示（集中维护，避免 IPC 与前端散落文案）。 */
export function describeSteeringReject(reason: SteeringRejectReason | undefined): string {
  // 逐项映射失败原因到可读提示
  switch (reason) {
    // 空文本
    case 'empty_text':
      return '引导消息不能为空'
    // 超长文本
    case 'too_long':
      return '引导消息过长，请精简后再发送'
    // 队列已满
    case 'queue_full':
      return '待注入的引导消息过多，请等当前步骤执行完后再发送'
    // 单轮上限
    case 'limit_reached':
      return '本次运行接受的引导消息已达上限，将在下一轮处理'
    // 重复 ID
    case 'duplicate':
      return '重复的引导消息'
    // 运行已结束/已关闭
    case 'closed':
      return '当前任务即将结束，请在下一轮发送'
    // 兜底
    default:
      return '当前无法发送引导消息'
  }
}

/**
 * 运行中引导队列：FIFO 等待注入，主循环每次 drain 取走全部待注入条目。
 * 关闭后不再接受新引导并清空未注入条目（用户点停止或运行收尾时调用）。
 */
export class SteeringQueue {
  // 等待主循环取走的引导条目（FIFO）
  private pending: SteeringInput[] = []
  // 本次运行已接受的引导总数（含已注入与待注入），用于限制单轮无限引导
  private acceptedCount = 0
  // 队列是否已关闭（运行结束或用户取消后关闭）
  private closed = false

  // 注入队列上限配置
  constructor(private readonly limits: SteeringQueueLimits) {}

  /** 尝试把一条用户引导加入等待注入队列。 */
  enqueue(input: { id: string; text: unknown; createdAt?: number }): SteeringEnqueueResult {
    // 已关闭的队列不再接受任何引导，调用方会回退为下一轮发送
    if (this.closed) return { ok: false, reason: 'closed' }
    // 归一化并校验文本
    const text = normalizeSteeringText(input.text)
    // 空文本直接拒绝
    if (!text) return { ok: false, reason: 'empty_text' }
    // 超过单条长度上限拒绝
    if (text.length > this.limits.maxChars) return { ok: false, reason: 'too_long' }
    // 相同 ID 重复提交按重复处理，避免网络/双击造成重复注入（在容量检查前判定，保证原因码准确）
    if (input.id && this.pending.some((item) => item.id === input.id)) {
      return { ok: false, reason: 'duplicate' }
    }
    // 超过本次运行接受上限拒绝
    if (this.acceptedCount >= this.limits.maxPerRun) return { ok: false, reason: 'limit_reached' }
    // 待注入队列已满拒绝
    if (this.pending.length >= this.limits.maxPending) return { ok: false, reason: 'queue_full' }
    // 组装入队条目（ID 为空时由调用方保证已补齐）
    const entry: SteeringInput = {
      id: input.id,
      text,
      createdAt: typeof input.createdAt === 'number' ? input.createdAt : Date.now()
    }
    // 追加到队尾
    this.pending.push(entry)
    // 累计本次运行接受条数
    this.acceptedCount += 1
    // 返回成功条目
    return { ok: true, input: entry }
  }

  /** 取走当前全部待注入引导（FIFO）；没有时返回空数组。 */
  drain(): SteeringInput[] {
    // 队列为空直接返回新数组，避免调用方修改内部引用
    if (this.pending.length === 0) return []
    // 取出当前全部条目
    const drained = this.pending
    // 清空待注入列表
    this.pending = []
    // 返回副本
    return drained
  }

  /** 查看当前待注入数量（不消费）。 */
  pendingCount(): number {
    // 返回队列长度
    return this.pending.length
  }

  /** 本次运行是否已关闭引导入口。 */
  isClosed(): boolean {
    // 返回关闭标记
    return this.closed
  }

  /** 关闭队列并丢弃未注入条目（运行收尾或被用户取消时调用）。 */
  close(): void {
    // 标记已关闭，后续入队一律拒绝
    this.closed = true
    // 丢弃尚未注入的引导，避免用户点停止后又被继续注入
    this.pending = []
  }
}