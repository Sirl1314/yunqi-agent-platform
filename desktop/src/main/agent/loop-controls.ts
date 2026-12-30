/**
 * 主循环纯决策函数（阶段 15C）：
 * - 把步数分段、语义收敛等关键退出判断抽成无副作用函数，便于自动化回归与评审；
 * - 原则参考主流 Harness：任务完成由语义收敛决定，步数仅做分段与累计兜底，续跑开启新段。
 */

/** 语义收敛决策结果。 */
export type SemanticConvergenceDecision = 'complete' | 'nudge' | 'pause'

/** 计算续跑前的累计已完成步数（非法值按 0 处理）。 */
export function resolveCompletedStepsBeforeSegment(resumeStep: number | undefined): number {
  // 非有限值或负数统一归零，避免旧检查点脏数据影响新段
  const value = Number(resumeStep ?? 0)
  // 返回非负整数
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/** 判断当前累计步数是否超过任务累计硬上限。 */
export function isTotalStepLimitExceeded(
  stepsBeforeSegment: number,
  segmentStepIndex: number,
  maxTotalTaskSteps: number
): boolean {
  // 累计第 1 轮开始编号从 1 起
  const totalStep = stepsBeforeSegment + segmentStepIndex + 1
  // 超过上限返回 true
  return totalStep > maxTotalTaskSteps
}

/** 语义收敛决策：模型无工具调用时，根据待办、收尾模式与提醒次数决定完成、提醒或暂停。 */
export function decideSemanticConvergence(input: {
  // 当前会话是否还有未完成待办
  hasUnfinishedTodos: boolean
  // 是否处于预算收尾模式
  wrapUpMode: boolean
  // 已提醒继续的次数
  convergenceNudges: number
  // 最大提醒次数
  maxConvergenceNudges: number
}): SemanticConvergenceDecision {
  // 没有未完成待办：语义收敛完成，正常结束并清检查点
  if (!input.hasUnfinishedTodos) return 'complete'
  // 收尾模式下不允许继续循环，按未完成暂停并保留检查点
  if (input.wrapUpMode) return 'pause'
  // 仍有提醒额度：再给模型一次继续或更新待办的机会
  if (input.convergenceNudges < Math.max(1, Math.floor(input.maxConvergenceNudges))) return 'nudge'
  // 多次提醒后仍有未完成待办：暂停并保留检查点，避免假完成
  return 'pause'
}