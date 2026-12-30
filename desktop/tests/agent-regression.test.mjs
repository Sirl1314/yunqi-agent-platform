/**
 * 阶段 15B 固定回归集测试：
 * 覆盖 13 项离线任务全部通过、报告结构完整、最近两次报告切换与损坏文件兜底。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { runAgentRegressionSuite, AGENT_REGRESSION_TASK_COUNT } = require(`${buildRoot}/main/agent/regression-suite.js`)
const {
  getAgentRegressionReportPath,
  readAgentRegressionState,
  runAndSaveAgentRegression
} = require(`${buildRoot}/main/agent/regression-store.js`)

test('固定回归集全部任务可离线运行并通过', async () => {
  // 执行固定回归集
  const report = await runAgentRegressionSuite()
  // 报告应包含全部固定任务
  assert.equal(report.total, AGENT_REGRESSION_TASK_COUNT)
  assert.ok(report.total >= 13)
  // 应全部通过并得满分
  assert.equal(report.failed, 0, report.items.filter((item) => !item.passed).map((item) => `${item.name}: ${item.detail}`).join('; '))
  assert.equal(report.passed, report.total)
  assert.equal(report.score, 100)
  assert.equal(report.allPassed, true)
  // 每条结果都应有说明和耗时
  for (const item of report.items) {
    assert.ok(item.id && item.name && item.category)
    assert.equal(item.passed, true, `${item.name} 未通过：${item.detail}`)
    assert.ok(item.detail.length > 0)
    assert.ok(item.durationMs >= 0)
  }
})

test('回归报告按账号路径保存并保留最近两次用于对比', async () => {
  // 临时用户数据目录
  const root = mkdtempSync(join(tmpdir(), 'fang-reg-store-'))
  try {
    // 两个不同账号应得到不同路径
    const pathA = getAgentRegressionReportPath(root, { tenantId: 't1', userId: 'u1' })
    const pathB = getAgentRegressionReportPath(root, { tenantId: 't1', userId: 'u2' })
    assert.notEqual(pathA, pathB)
    assert.ok(pathA.includes(join('tenants', 't1', 'users', 'u1')))
    // 首次运行无上一份报告
    const first = await runAndSaveAgentRegression(pathA)
    assert.ok(first.latest)
    assert.equal(first.previous, null)
    // 第二次运行后原 latest 变为 previous
    const second = await runAndSaveAgentRegression(pathA)
    assert.ok(second.latest)
    assert.ok(second.previous)
    assert.equal(second.previous.id, first.latest.id)
    assert.notEqual(second.latest.id, first.latest.id)
    // 从磁盘读回应一致
    const loaded = readAgentRegressionState(pathA)
    assert.equal(loaded.latest.id, second.latest.id)
    assert.equal(loaded.previous.id, first.latest.id)
    // 报告文件为合法 JSON
    const raw = JSON.parse(readFileSync(pathA, 'utf8'))
    assert.equal(raw.latest.score, 100)
    // 另一账号尚未运行，应为空状态
    assert.equal(readAgentRegressionState(pathB).latest, null)
  } finally {
    // 清理临时目录
    rmSync(root, { recursive: true, force: true })
  }
})

test('损坏或字段缺失的报告文件按空状态处理', () => {
  // 临时目录
  const root = mkdtempSync(join(tmpdir(), 'fang-reg-broken-'))
  try {
    // 损坏 JSON
    const broken = join(root, 'broken.json')
    writeFileSync(broken, '{not-json', 'utf8')
    assert.deepEqual(readAgentRegressionState(broken), { latest: null, previous: null })
    // 字段缺失对象
    const invalid = join(root, 'invalid.json')
    writeFileSync(invalid, JSON.stringify({ latest: { id: 'x' }, previous: null }), 'utf8')
    assert.deepEqual(readAgentRegressionState(invalid), { latest: null, previous: null })
    // 不存在的文件
    assert.deepEqual(readAgentRegressionState(join(root, 'missing.json')), { latest: null, previous: null })
  } finally {
    // 清理临时目录
    rmSync(root, { recursive: true, force: true })
  }
})