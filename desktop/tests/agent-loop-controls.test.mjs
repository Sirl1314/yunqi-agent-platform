/**
 * 阶段 15C 主循环分层退出单元测试：
 * 覆盖多维无进展检测、续跑分段步数计算、语义收敛决策与稳定指纹。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 从测试构建目录加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { ProgressMonitor, buildStableFingerprint } = require(`${buildRoot}/main/agent/progress-monitor.js`)
const {
  decideSemanticConvergence,
  isTotalStepLimitExceeded,
  resolveCompletedStepsBeforeSegment
} = require(`${buildRoot}/main/agent/loop-controls.js`)

/** 构造测试用无进展检测器。 */
function createMonitor() {
  // 使用固定阈值测试滑窗与先提醒后终止
  return new ProgressMonitor({
    windowSize: 6,
    repeatedCallThreshold: 3,
    // 阶段 36：成功一次后同参重复即提醒
    duplicateSuccessThreshold: 2,
    repeatedResultThreshold: 3,
    failureThreshold: 4,
    maxReflections: 1,
    reflectionMessage: '请换策略',
    variantResultMessage: '请停止遍历并基于已有结果总结'
  })
}

test('无进展检测能识别 A-B 交替重复并先提醒后终止', () => {
  // 创建检测器
  const monitor = createMonitor()
  // 前两次 A 调用不触发
  assert.equal(monitor.beforeCall('toolA:{}').action, 'continue')
  assert.equal(monitor.beforeCall('toolB:{}').action, 'continue')
  assert.equal(monitor.beforeCall('toolA:{}').action, 'continue')
  assert.equal(monitor.beforeCall('toolB:{}').action, 'continue')
  // 第三次 A 调用在滑窗内累计 3 次，触发提醒
  const reflect = monitor.beforeCall('toolA:{}')
  assert.equal(reflect.action, 'reflect')
  assert.equal(reflect.message, '请换策略')
  // 提醒后仍重复，终止循环
  assert.equal(monitor.beforeCall('toolA:{}').action, 'halt')
})

test('阶段36补：同参工具调用成功一次后再次调用直接提醒，失败后的重试不拦截', () => {
  // 创建检测器
  const monitor = createMonitor()
  // 首次调用正常执行
  assert.equal(monitor.beforeCall('packet:{id:1}').action, 'continue')
  // 记录首次调用成功（非进展类只读工具）
  assert.equal(
    monitor.afterResult({ callSignature: 'packet:{id:1}', fingerprint: 'fp-1', ok: true, trackResult: true, progressed: false }).action,
    'continue'
  )
  // 中间夹入其他不同调用，不影响同参重复检测
  assert.equal(monitor.beforeCall('file_glob:{}').action, 'continue')
  // 再次以相同参数调用同一工具，直接提醒换策略，避免重复查询浪费时间
  const repeated = monitor.beforeCall('packet:{id:1}')
  // 应触发提醒
  assert.equal(repeated.action, 'reflect')
  // 提醒文案说明已成功执行过
  assert.match(repeated.message, /请换策略/)
  // 新检测器：失败调用不计入成功窗口，重试同一调用仍可执行
  const retryMonitor = createMonitor()
  // 记录一次失败结果
  retryMonitor.afterResult({ callSignature: 'packet:{id:2}', fingerprint: 'err', ok: false, trackResult: true, progressed: false })
  // 失败后立即重试不应被拦截
  assert.equal(retryMonitor.beforeCall('packet:{id:2}').action, 'continue')
})

test('重复只读结果与连续失败可触发停滞，明确进展后会重置', () => {
  // 创建检测器
  const monitor = createMonitor()
  // 同一调用（同工具同参数）连续返回同一结果 3 次
  assert.equal(
    monitor.afterResult({ callSignature: 'toolA:{}', fingerprint: 'same', ok: true, trackResult: true, progressed: false }).action,
    'continue'
  )
  assert.equal(
    monitor.afterResult({ callSignature: 'toolA:{}', fingerprint: 'same', ok: true, trackResult: true, progressed: false }).action,
    'continue'
  )
  assert.equal(
    monitor.afterResult({ callSignature: 'toolA:{}', fingerprint: 'same', ok: true, trackResult: true, progressed: false }).action,
    'reflect'
  )
  // 提醒后仍重复同一调用，应判定为停滞循环
  assert.equal(
    monitor.afterResult({ callSignature: 'toolA:{}', fingerprint: 'same', ok: true, trackResult: true, progressed: false }).action,
    'halt'
  )
  // 文件写入成功视为外部进展，重置提醒与失败计数
  monitor.afterResult({ callSignature: 'file_write:{}', fingerprint: 'ok', ok: true, trackResult: false, progressed: true })
  assert.equal(monitor.snapshot().reflections, 0)
  assert.equal(monitor.snapshot().consecutiveFailures, 0)
  // 连续失败达到阈值触发提醒
  let action = 'continue'
  for (let index = 0; index < 4; index += 1) {
    action = monitor.afterResult({
      callSignature: `toolX:${index}`,
      fingerprint: `fail-${index}`,
      ok: false,
      trackResult: false,
      progressed: false
    }).action
  }
  assert.equal(action, 'reflect')
})

test('不同参数查询返回相同空结果只提醒一次收敛，不判定为停滞循环', () => {
  // 创建检测器
  const monitor = createMonitor()
  // 同一只读工具换不同楼盘参数查询，返回完全相同的空结果
  const emptyResult = '{"total":0,"cases":[]}'
  assert.equal(
    monitor.afterResult({ callSignature: 'case_list:{projectId:p1}', fingerprint: emptyResult, ok: true, trackResult: true, progressed: false }).action,
    'continue'
  )
  assert.equal(
    monitor.afterResult({ callSignature: 'case_list:{projectId:p2}', fingerprint: emptyResult, ok: true, trackResult: true, progressed: false }).action,
    'continue'
  )
  // 第三次相同空结果：先做一次收敛提醒
  const advisory = monitor.afterResult({ callSignature: 'case_list:{projectId:p3}', fingerprint: emptyResult, ok: true, trackResult: true, progressed: false })
  assert.equal(advisory.action, 'reflect')
  assert.equal(advisory.message, '请停止遍历并基于已有结果总结')
  // 模型继续换参数查询，不会再次提醒，也不会消耗终止额度而 halt
  assert.equal(
    monitor.afterResult({ callSignature: 'case_list:{projectId:p4}', fingerprint: emptyResult, ok: true, trackResult: true, progressed: false }).action,
    'continue'
  )
  assert.equal(
    monitor.afterResult({ callSignature: 'case_list:{projectId:p5}', fingerprint: emptyResult, ok: true, trackResult: true, progressed: false }).action,
    'continue'
  )
  assert.equal(monitor.snapshot().reflections, 0)
})

test('续跑开启新步数段且不突破跨续跑累计上限', () => {
  // 旧检查点已完成 210 轮
  assert.equal(resolveCompletedStepsBeforeSegment(210), 210)
  // 脏数据按 0 处理
  assert.equal(resolveCompletedStepsBeforeSegment(-5), 0)
  assert.equal(resolveCompletedStepsBeforeSegment(undefined), 0)
  // 续跑后本段第 0 轮累计编号 211，不应一上来就超限
  assert.equal(isTotalStepLimitExceeded(210, 0, 600), false)
  // 累计到 600 轮合法
  assert.equal(isTotalStepLimitExceeded(210, 389, 600), false)
  // 累计 601 轮超硬上限
  assert.equal(isTotalStepLimitExceeded(210, 390, 600), true)
})

test('语义收敛决策：无待办完成，有待办先提醒，收尾或多次提醒后暂停', () => {
  // 没有未完成待办直接完成
  assert.equal(
    decideSemanticConvergence({
      hasUnfinishedTodos: false,
      wrapUpMode: false,
      convergenceNudges: 0,
      maxConvergenceNudges: 2
    }),
    'complete'
  )
  // 有待办且未提醒过，先提醒继续
  assert.equal(
    decideSemanticConvergence({
      hasUnfinishedTodos: true,
      wrapUpMode: false,
      convergenceNudges: 0,
      maxConvergenceNudges: 2
    }),
    'nudge'
  )
  // 提醒两次后仍要结束，暂停保留检查点
  assert.equal(
    decideSemanticConvergence({
      hasUnfinishedTodos: true,
      wrapUpMode: false,
      convergenceNudges: 2,
      maxConvergenceNudges: 2
    }),
    'pause'
  )
  // 收尾模式下有待办直接暂停，不再追加收敛轮
  assert.equal(
    decideSemanticConvergence({
      hasUnfinishedTodos: true,
      wrapUpMode: true,
      convergenceNudges: 0,
      maxConvergenceNudges: 2
    }),
    'pause'
  )
})

test('稳定指纹忽略对象键顺序并截断超长内容', () => {
  // 键顺序不同但内容相同的对象得到同一指纹
  assert.equal(
    buildStableFingerprint({ b: 1, a: { y: 2, x: 1 } }),
    buildStableFingerprint({ a: { x: 1, y: 2 }, b: 1 })
  )
  // 超长内容被截断并带省略标记
  const long = buildStableFingerprint('A'.repeat(100), 20)
  assert.equal(long.length, 21)
  assert.ok(long.endsWith('…'))
})