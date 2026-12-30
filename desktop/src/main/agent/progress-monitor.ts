/**
 * 无进展检测器（阶段 15C）：
 * - 参考 Reflexion 的“重复动作/低效轨迹触发反思”思路，以及主流 Agent Harness 的停滞检测；
 * - 不再只盯着“连续两次完全相同”，而是在滑动窗口内统计重复工具调用签名、重复结果指纹和连续失败；
 * - 首次停滞先返回 reflect，让模型收到错误观察并换策略；再次停滞才返回 halt 终止循环；
 * - Todo 清单变化、成功写入/编辑文件等外部可见进展会重置停滞状态。
 */

/** 停滞决策结果。 */
export type ProgressDecision =
  | { action: 'continue' }
  | { action: 'reflect'; reason: string; message: string }
  | { action: 'halt'; reason: string; message: string }

/** 无进展检测配置。 */
export interface ProgressMonitorOptions {
  /** 滑动窗口长度 */
  windowSize: number
  /** 相同工具调用签名阈值 */
  repeatedCallThreshold: number
  /** 阶段 36 修复：同签名已成功执行后再次调用的总次数阈值（含本次），用于拦截同参重复查询 */
  duplicateSuccessThreshold: number
  /** 相同结果指纹阈值 */
  repeatedResultThreshold: number
  /** 连续失败阈值 */
  failureThreshold: number
  /** 允许先提醒模型换策略的次数 */
  maxReflections: number
  /** 提醒文案 */
  reflectionMessage: string
  /** 不同查询反复返回相同结果时的收敛提醒文案（只提醒不终止） */
  variantResultMessage: string
}

/** 工具结果上报参数。 */
export interface ProgressResultInput {
  /** 本次调用签名（工具名 + 归一化参数），与结果指纹一起判定是否为真正重复的同一调用 */
  callSignature: string
  /** 结果指纹（通常是规范化 JSON 的截断） */
  fingerprint: string
  /** 本次工具是否成功 */
  ok: boolean
  /** 是否参与重复结果统计（通常只对只读工具或失败结果开启） */
  trackResult: boolean
  /** 是否产生了明确外部进展（Todo 变更、文件写入等） */
  progressed: boolean
}

/** 结果窗口条目：同时记录调用签名与结果指纹，用于区分“同一调用重复”与“不同查询返回相同空结果”。 */
interface ResultWindowEntry {
  // 工具名 + 归一化参数
  callSignature: string
  // 结果指纹
  fingerprint: string
}

/** 把对象按键名排序后序列化，作为稳定的工具参数/结果指纹。 */
export function buildStableFingerprint(value: unknown, maxLength = 600): string {
  // 递归排序对象键名
  const sortValue = (input: unknown): unknown => {
    // 数组保持顺序并递归处理
    if (Array.isArray(input)) return input.map(sortValue)
    // 对象按键名排序后重建
    if (input && typeof input === 'object') {
      // 新对象
      const sorted: Record<string, unknown> = {}
      // 按字典序遍历键
      for (const key of Object.keys(input as Record<string, unknown>).sort()) {
        // 递归处理值
        sorted[key] = sortValue((input as Record<string, unknown>)[key])
      }
      // 返回排序对象
      return sorted
    }
    // 基础类型原样返回
    return input
  }
  // 先做安全 JSON 转换并序列化
  let text = ''
  try {
    text = JSON.stringify(sortValue(value ?? null)) ?? 'null'
  } catch {
    // 序列化失败退回字符串
    text = String(value)
  }
  // 过长结果只保留前段，避免检测器占用过多内存
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text
}

/** 多维无进展检测器。 */
export class ProgressMonitor {
  // 最近普通工具调用签名窗口
  private readonly callWindow: string[] = []
  // 阶段 36 修复：最近成功执行的普通工具调用签名窗口（失败重试不计入，避免误拦错误恢复）
  private readonly successfulCallWindow: string[] = []
  // 最近只读结果/失败结果窗口（调用签名 + 结果指纹）
  private readonly resultWindow: ResultWindowEntry[] = []
  // 已做过“不同查询返回相同结果”收敛提醒的结果指纹（同一停滞阶段只提醒一次）
  private readonly advisedVariantFingerprints = new Set<string>()
  // 连续工具失败次数
  private consecutiveFailures = 0
  // 已提醒模型换策略的次数
  private reflections = 0
  // 检测配置
  private readonly options: ProgressMonitorOptions

  constructor(options: ProgressMonitorOptions) {
    // 保存配置并兜底阈值
    this.options = {
      windowSize: Math.max(2, Math.floor(options.windowSize)),
      repeatedCallThreshold: Math.max(2, Math.floor(options.repeatedCallThreshold)),
      duplicateSuccessThreshold: Math.max(2, Math.floor(options.duplicateSuccessThreshold || 2)),
      repeatedResultThreshold: Math.max(2, Math.floor(options.repeatedResultThreshold)),
      failureThreshold: Math.max(2, Math.floor(options.failureThreshold)),
      maxReflections: Math.max(0, Math.floor(options.maxReflections)),
      reflectionMessage: options.reflectionMessage,
      // 未配置收敛提醒文案时退回通用换策略提醒
      variantResultMessage: options.variantResultMessage || options.reflectionMessage
    }
  }

  /** 工具执行前检查：窗口内相同签名达到阈值时提醒或终止。 */
  beforeCall(signature: string): ProgressDecision {
    // 记录本次签名并裁剪窗口
    this.pushWindow(this.callWindow, signature)
    // 统计窗口内同签名出现次数
    const count = this.countInWindow(this.callWindow, signature)
    // 未达阈值时再检查“成功执行后同参重复”：失败后的重试允许，成功后的重复直接拦截
    if (count < this.options.repeatedCallThreshold) {
      // 窗口内已成功执行的同签名次数
      const successCount = this.countInWindow(this.successfulCallWindow, signature)
      // 已成功过且本次将达到重复成功阈值时干预，例如首次查询成功后又原参重查一次
      if (successCount > 0 && successCount + 1 >= this.options.duplicateSuccessThreshold) {
        return this.intervene(
          `相同工具与参数已成功执行 ${successCount} 次，本次重复调用不会获得新信息`
        )
      }
      // 未触发重复判定，继续执行
      return { action: 'continue' }
    }
    // 达到阈值按重复调用判定
    return this.intervene(`相同工具与参数在最近 ${this.options.windowSize} 次调用中出现 ${count} 次`)
  }

  /** 工具执行后检查：重复结果或连续失败达到阈值时提醒或终止。 */
  afterResult(input: ProgressResultInput): ProgressDecision {
    // 明确外部进展直接重置停滞状态
    if (input.progressed) {
      // 清理窗口与计数
      this.noteProgress()
      // 返回继续
      return { action: 'continue' }
    }
    // 更新连续失败次数
    if (input.ok) this.consecutiveFailures = 0
    else this.consecutiveFailures += 1
    // 本次调用签名（未提供时退化为空串，保持旧调用方可用）
    const callSignature = input.callSignature || ''
    // 阶段 36 修复：成功的非进展工具调用加入“成功签名窗口”，供下次同参调用前拦截
    if (input.ok && !input.progressed && callSignature) {
      // 记录本次成功签名并裁剪窗口
      this.pushWindow(this.successfulCallWindow, callSignature)
    }
    // 只对只读结果或失败结果统计重复指纹
    if (input.trackResult) {
      // 记录调用签名与结果指纹并裁剪窗口
      this.pushWindow(this.resultWindow, { callSignature, fingerprint: input.fingerprint })
      // 找出窗口内结果指纹完全相同的条目
      const sameResultEntries = this.resultWindow.filter((entry) => entry.fingerprint === input.fingerprint)
      // 统计“同一调用（同工具同参数）返回同一结果”的次数，这才是真正的重复调用循环
      const sameCallCount = sameResultEntries.filter((entry) => entry.callSignature === callSignature).length
      // 同一调用重复返回同一结果达到阈值，说明没有获得新信息
      if (sameCallCount >= this.options.repeatedResultThreshold) {
        return this.intervene(
          `相同工具调用在最近 ${this.options.windowSize} 次调用中重复返回相同结果 ${sameCallCount} 次，没有获得新信息`
        )
      }
      // 不同查询返回完全相同的空结果（如逐个楼盘查询成交均 0 条）：属于探索策略低效而非循环，只做一次收敛提醒，不终止
      if (
        sameResultEntries.length >= this.options.repeatedResultThreshold &&
        !this.advisedVariantFingerprints.has(input.fingerprint)
      ) {
        // 记录已提醒，避免同一停滞阶段每次调用都追加提醒
        this.advisedVariantFingerprints.add(input.fingerprint)
        // 返回提醒动作，要求模型停止扩大枚举并基于已有结果作答
        return {
          action: 'reflect',
          reason: `不同查询在最近 ${this.options.windowSize} 次调用中返回了 ${sameResultEntries.length} 次相同结果`,
          message: this.options.variantResultMessage
        }
      }
    }
    // 连续失败达到阈值说明策略迟迟未奏效
    if (this.consecutiveFailures >= this.options.failureThreshold) {
      return this.intervene(`工具已连续失败 ${this.consecutiveFailures} 次，任务没有取得进展`)
    }
    // 未发现停滞
    return { action: 'continue' }
  }

  /** 记录明确进展：重置失败计数、窗口与提醒次数。 */
  noteProgress(): void {
    // 清空调用窗口
    this.callWindow.length = 0
    // 清空成功调用窗口
    this.successfulCallWindow.length = 0
    // 清空结果窗口
    this.resultWindow.length = 0
    // 清空已做过的收敛提醒记录
    this.advisedVariantFingerprints.clear()
    // 重置连续失败
    this.consecutiveFailures = 0
    // 重置反思次数
    this.reflections = 0
  }

  /** 返回当前统计快照，供测试与诊断使用。 */
  snapshot(): { reflections: number; consecutiveFailures: number; callWindowSize: number; resultWindowSize: number } {
    // 输出只读统计
    return {
      reflections: this.reflections,
      consecutiveFailures: this.consecutiveFailures,
      callWindowSize: this.callWindow.length,
      resultWindowSize: this.resultWindow.length
    }
  }

  /** 统一的停滞决策：先提醒一次，超过提醒次数后终止。 */
  private intervene(reason: string): ProgressDecision {
    // 仍有提醒额度：通知模型换策略
    if (this.reflections < this.options.maxReflections) {
      // 增加已提醒次数
      this.reflections += 1
      // 返回提醒动作
      return { action: 'reflect', reason, message: this.options.reflectionMessage }
    }
    // 提醒后仍无进展：终止循环
    return { action: 'halt', reason, message: `${reason}，提醒后仍未取得新进展，判定为停滞循环并停止` }
  }

  /** 向滑动窗口追加一项并裁剪到配置长度。 */
  private pushWindow<T>(window: T[], item: T): void {
    // 追加到末尾
    window.push(item)
    // 超出窗口长度时从头部移除
    while (window.length > this.options.windowSize) window.shift()
  }

  /** 统计窗口内与目标完全相同的条目数。 */
  private countInWindow(window: string[], target: string): number {
    // 累加计数
    let count = 0
    // 逐项比较
    for (const item of window) {
      // 相同则加一
      if (item === target) count += 1
    }
    // 返回次数
    return count
  }
}