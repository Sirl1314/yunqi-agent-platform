/**
 * 阶段 40 评测与可观测升级离线测试（node:test，不调用模型、不访问网络）：
 * - 线上质量评估纯函数、失败标签聚合、用户反馈与租户/账号隔离；
 * - 真实评测 pass^k（多次试验）、轨迹约束判分、数据集版本与基线可比性；
 * - OTel GenAI 语义属性、语义 Span 名与采样决策。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 从编译输出加载被测模块
const buildRoot = '../node_modules/.cache/agent-test-build'
const require = createRequire(import.meta.url)
const __dirname = dirname(fileURLToPath(import.meta.url))
// 测试文件位于 desktop/tests，产物在 desktop/node_modules/.cache/agent-test-build
const rootDir = join(__dirname, '..')
const buildPath = join(rootDir, 'node_modules/.cache/agent-test-build')

// 共享质量契约（主进程与渲染层同一份）
const qualityShared = require(join(buildPath, 'shared/agent-quality.js'))
// 本地库 schema
const { SCHEMA_SQL } = require(join(buildPath, 'main/local-db/schema.js'))
// 质量评估与反馈仓储
const qualityRepo = require(join(buildPath, 'main/local-db/repositories/agent-quality.js'))
// 真实评测共享契约与任务/判分/运行器
const realEvalShared = require(join(buildPath, 'shared/agent-real-eval.js'))
const realEvalTasks = require(join(buildPath, 'main/agent/real-eval-tasks.js'))
const { evaluateRealEvalTrajectory } = require(join(buildPath, 'main/agent/real-eval-grader.js'))
const { runRealEvalSuite } = require(join(buildPath, 'main/agent/real-eval-suite.js'))
const { compareRealEvalBaseline } = require(join(buildPath, 'main/agent/real-eval-baseline.js'))
// 可观测性
const tracing = require(join(buildPath, 'main/agent/tracing.js'))
const { getObservabilityConfig } = require(join(buildPath, 'shared/observability-config.js'))
// 模型 token 单价与预估费用纯函数（阶段 41）
const modelsShared = require(join(buildPath, 'shared/models.js'))
// 阶段 42：离线数据集构建与仓储（质量告警复用上方 qualityShared）
const evalBuilder = require(join(buildPath, 'main/agent/eval-dataset-builder.js'))
const evalDatasetRepo = require(join(buildPath, 'main/local-db/repositories/agent-eval-dataset.js'))

// 构造内存 SQLite 并建表
function createMemoryDb() {
  // 内存库
  const db = new DatabaseSync(':memory:')
  // 执行全部建表语句
  db.exec(SCHEMA_SQL)
  // 返回库
  return db
}

// 插入一条运行记录并返回消息 ID
function insertRun(db, { tenantId = 't1', userId = 'u1', messageId, conversationId = 'c1', createdAt }) {
  // 写入最小必需字段
  db.prepare(
    `INSERT INTO agent_runs (id, tenant_id, user_id, conversation_id, message_id, status, started_at, duration_ms, events_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'completed', '', 1000, '[]', ?, ?)`
  ).run(
    `run-${messageId}`,
    tenantId,
    userId,
    conversationId,
    messageId,
    createdAt,
    createdAt
  )
}

// 插入一条工具调用记录
function insertToolCall(db, { tenantId = 't1', userId = 'u1', toolName, ok, createdAt, callId = Math.random().toString(36).slice(2) }) {
  // 写入字段
  db.prepare(
    `INSERT INTO tool_calls (id, tenant_id, user_id, conversation_id, message_id, call_id, tool_name, ok, created_at)
     VALUES (?, ?, ?, 'c1', 'm1', ?, ?, ?, ?)`
  ).run(`tc-${callId}`, tenantId, userId, callId, toolName, ok ? 1 : 0, createdAt)
}

test('线上质量评估：健康运行不产生标签且满分', () => {
  // 正常完成的运行事件
  const result = qualityShared.evaluateAgentRunQuality({
    status: 'completed',
    durationMs: 5000,
    events: [
      { type: 'tool_call', toolName: 'file_read', callId: 'c1', args: { path: 'a.txt' } },
      { type: 'tool_result', callId: 'c1', toolName: 'file_read', ok: true },
      { type: 'token', text: '这是回答' },
      { type: 'done', usage: { totalTokens: 1200 }, timings: { compactionCount: 0 } }
    ]
  })
  // 健康状态
  assert.equal(result.status, 'healthy')
  // 满分
  assert.equal(result.score, 100)
  // 无标签
  assert.equal(result.labels.length, 0)
  // 指标正确
  assert.equal(result.metrics.toolCalls, 1)
  assert.equal(result.metrics.failedToolCalls, 0)
  assert.equal(result.metrics.totalTokens, 1200)
})

test('线上质量评估：工具失败、重复循环、无进展与预算保护标签', () => {
  // 构造重复调用 + 失败 + 进度文案
  const result = qualityShared.evaluateAgentRunQuality({
    status: 'completed',
    durationMs: 130_000,
    events: [
      { type: 'tool_call', toolName: 'bash', callId: 'c1', args: { command: 'ls' } },
      { type: 'tool_result', callId: 'c1', toolName: 'bash', ok: false },
      { type: 'tool_call', toolName: 'bash', callId: 'c2', args: { command: 'ls' } },
      { type: 'tool_result', callId: 'c2', toolName: 'bash', ok: false },
      { type: 'tool_call', toolName: 'bash', callId: 'c3', args: { command: 'ls' } },
      { type: 'tool_result', callId: 'c3', toolName: 'bash', ok: false },
      { type: 'progress', label: '检测到重复调用，提醒模型换策略' },
      { type: 'progress', label: '本轮已持续约 120 分钟，接近单轮运行时长保护线，正在收尾并保留进度' },
      { type: 'token', text: '最终回答' },
      { type: 'done', usage: { totalTokens: 90_000 }, timings: { compactionCount: 4 } }
    ]
  })
  // 命中较差
  assert.equal(result.status, 'poor')
  // 命中工具失败、重复调用、无进展、预算保护、高频压缩、慢运行、高 Token
  const codes = new Set(result.labels.map((label) => label.code))
  assert.ok(codes.has('tool_failure'))
  assert.ok(codes.has('tool_retry_loop'))
  assert.ok(codes.has('no_progress'))
  assert.ok(codes.has('budget_exhausted'))
  assert.ok(codes.has('context_heavy_compaction'))
  assert.ok(codes.has('slow_run'))
  assert.ok(codes.has('high_token'))
  // 失败工具降级为较差严重级别
  assert.equal(result.labels.find((label) => label.code === 'tool_failure').severity, 'poor')
  // 指标
  assert.equal(result.metrics.toolCalls, 3)
  assert.equal(result.metrics.failedToolCalls, 3)
  assert.equal(result.metrics.maxRepeatedToolCall, 3)
  assert.deepEqual(result.metrics.failedToolNames, ['bash'])
  // 分数低于 60
  assert.ok(result.score < 60)
})

test('线上质量评估：运行报错、中止与空回答', () => {
  // 运行报错
  const errorRun = qualityShared.evaluateAgentRunQuality({ status: 'error', durationMs: 100, events: [] })
  // 较差状态
  assert.equal(errorRun.status, 'poor')
  // 命中运行报错
  assert.ok(errorRun.labels.some((label) => label.code === 'run_error'))
  // 用户中止：预警
  const abortedRun = qualityShared.evaluateAgentRunQuality({
    status: 'aborted',
    durationMs: 100,
    events: [{ type: 'token', text: '部分回答' }]
  })
  // 预警状态
  assert.equal(abortedRun.status, 'warning')
  // 命中中止
  assert.ok(abortedRun.labels.some((label) => label.code === 'aborted'))
  // 正常完成但无正文：空回答较差
  const emptyRun = qualityShared.evaluateAgentRunQuality({ status: 'completed', durationMs: 100, events: [] })
  // 较差状态
  assert.equal(emptyRun.status, 'poor')
  // 命中空回答
  assert.ok(emptyRun.labels.some((label) => label.code === 'empty_response'))
  // 阶段 42 补强：事件流不持久化 token 事件，传入已落库助手正文时不应再误判为空回答
  const textRun = qualityShared.evaluateAgentRunQuality({
    status: 'completed',
    durationMs: 100,
    events: [{ type: 'reasoning', text: '内部思考' }],
    assistantText: '这是正常返回给用户的正文'
  })
  // 正常完成且有正文应为健康
  assert.equal(textRun.status, 'healthy')
  // 不应命中空回答
  assert.equal(textRun.labels.some((label) => label.code === 'empty_response'), false)
})

test('仓储：回填历史运行质量评估时不调用模型且不把有正文的运行误判为空回答', () => {
  // 内存库
  const db = createMemoryDb()
  // 当前时间 SQL 风格
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ')
  // 当前账号两条历史完成运行
  insertRun(db, { messageId: 'hb1', createdAt: now })
  insertRun(db, { messageId: 'hb2', createdAt: now })
  // 写入助手正文（一条正常回答、一条确实为空）
  db.prepare(
    `INSERT INTO messages (id, conversation_id, tenant_id, user_id, role, content)
     VALUES ('hb1', 'c1', 't1', 'u1', 'assistant', '正常回答正文')`
  ).run()
  db.prepare(
    `INSERT INTO messages (id, conversation_id, tenant_id, user_id, role, content)
     VALUES ('hb2', 'c1', 't1', 'u1', 'assistant', '')`
  ).run()
  // 作用域
  const scope = { tenantId: 't1', userId: 'u1' }
  // 执行回填
  const count = qualityRepo.backfillAgentQualityEvaluations(db, scope, 30)
  // 两条都应回填
  assert.equal(count, 2)
  // 汇总已评估 2 条
  const summary = qualityRepo.getAgentQualitySummary(db, scope, 30)
  assert.equal(summary.totalRuns, 2)
  assert.equal(summary.evaluatedRuns, 2)
  // 一条健康、一条空回答较差
  assert.equal(summary.healthyCount, 1)
  assert.equal(summary.poorCount, 1)
  // 再次回填保持幂等
  assert.equal(qualityRepo.backfillAgentQualityEvaluations(db, scope, 30), 0)
})

test('反馈契约：原因白名单去重截断、备注清洗与评价校验', () => {
  // 混合合法与非法原因
  const reasons = qualityShared.normalizeFeedbackReasons(['wrong_tool', 'bad-id', 'wrong_tool', 'too_slow'])
  // 只保留合法且去重
  assert.deepEqual(reasons, ['wrong_tool', 'too_slow'])
  // 非数组按空
  assert.deepEqual(qualityShared.normalizeFeedbackReasons('x'), [])
  // 备注去空白并截断
  const longNote = `  ${'a'.repeat(800)}  `
  assert.equal(qualityShared.normalizeFeedbackNote(longNote).length, qualityShared.AGENT_QUALITY_RULES.feedbackNoteMaxLength)
  // 评价枚举校验
  assert.equal(qualityShared.isMessageFeedbackRating('up'), true)
  assert.equal(qualityShared.isMessageFeedbackRating('down'), true)
  assert.equal(qualityShared.isMessageFeedbackRating('none'), true)
  assert.equal(qualityShared.isMessageFeedbackRating('bad'), false)
})

test('仓储：质量评估按消息 upsert，汇总按租户与账号隔离', () => {
  // 内存库
  const db = createMemoryDb()
  // 当前时间 SQL 风格
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ')
  // 当前账号 3 条运行
  insertRun(db, { messageId: 'm1', createdAt: now })
  insertRun(db, { messageId: 'm2', createdAt: now })
  insertRun(db, { messageId: 'm3', createdAt: now })
  // 另一个账号 1 条运行
  insertRun(db, { tenantId: 't1', userId: 'u2', messageId: 'm4', createdAt: now })
  // 工具调用：file_write 成功 1 次、失败 2 次
  insertToolCall(db, { toolName: 'file_write', ok: true, createdAt: now, callId: 'a1' })
  insertToolCall(db, { toolName: 'file_write', ok: false, createdAt: now, callId: 'a2' })
  insertToolCall(db, { toolName: 'bash', ok: false, createdAt: now, callId: 'a3' })
  // 作用域 u1
  const u1 = { tenantId: 't1', userId: 'u1' }
  // 保存 m1 的健康评估
  qualityRepo.saveAgentQualityEvaluation(db, u1, {
    messageId: 'm1',
    conversationId: 'c1',
    traceId: 'trace-1',
    evaluation: qualityShared.evaluateAgentRunQuality({
      status: 'completed',
      durationMs: 1000,
      events: [{ type: 'token', text: 'ok' }]
    })
  })
  // 保存 m2 较差评估
  qualityRepo.saveAgentQualityEvaluation(db, u1, {
    messageId: 'm2',
    conversationId: 'c1',
    traceId: 'trace-2',
    evaluation: qualityShared.evaluateAgentRunQuality({ status: 'error', durationMs: 2000, events: [] })
  })
  // 再次保存 m2（upsert 不新增行）
  qualityRepo.saveAgentQualityEvaluation(db, u1, {
    messageId: 'm2',
    conversationId: 'c1',
    traceId: 'trace-2',
    evaluation: qualityShared.evaluateAgentRunQuality({ status: 'error', durationMs: 2000, events: [] })
  })
  // 保存 u1 好评与差评
  assert.equal(qualityRepo.saveMessageFeedback(db, u1, {
    messageId: 'm1',
    conversationId: 'c1',
    rating: 'up'
  }).ok, true)
  assert.equal(qualityRepo.saveMessageFeedback(db, u1, {
    messageId: 'm2',
    conversationId: 'c1',
    rating: 'down',
    reasons: ['wrong_tool', 'too_slow'],
    note: '  调用失败  '
  }).ok, true)
  // 同一消息再次差评（更新不重复）
  assert.equal(qualityRepo.saveMessageFeedback(db, u1, {
    messageId: 'm2',
    conversationId: 'c1',
    rating: 'down',
    reasons: ['wrong_tool'],
    note: '更新备注'
  }).ok, true)
  // 读取会话反馈回显
  const feedbackList = qualityRepo.listMessageFeedback(db, u1, 'c1')
  // 应有 2 条
  assert.equal(feedbackList.length, 2)
  // m2 内容为更新后的值
  const m2Feedback = feedbackList.find((item) => item.messageId === 'm2')
  assert.equal(m2Feedback.rating, 'down')
  assert.deepEqual(m2Feedback.reasons, ['wrong_tool'])
  assert.equal(m2Feedback.note, '更新备注')
  // 汇总 u1
  const summary = qualityRepo.getAgentQualitySummary(db, u1, 30)
  // 总运行与已评估
  assert.equal(summary.totalRuns, 3)
  assert.equal(summary.evaluatedRuns, 2)
  // 健康 1 / 较差 1
  assert.equal(summary.healthyCount, 1)
  assert.equal(summary.poorCount, 1)
  // 标签分布包含 run_error
  assert.ok(summary.labels.some((label) => label.code === 'run_error' && label.count === 1))
  // 反馈汇总：1 好评 1 差评，负面率 0.5
  assert.equal(summary.feedback.up, 1)
  assert.equal(summary.feedback.down, 1)
  assert.equal(summary.feedback.negativeRate, 0.5)
  assert.equal(summary.feedback.reasons.find((item) => item.id === 'wrong_tool').count, 1)
  // 高频失败工具：bash 失败 1 次、file_write 失败 1 次（按失败数降序、总数降序）
  assert.equal(summary.topFailedTools.length, 2)
  assert.equal(summary.topFailedTools[0].failures, 1)
  // 最近问题运行包含 m2
  assert.equal(summary.recentIssues.length, 1)
  assert.equal(summary.recentIssues[0].messageId, 'm2')
  // 另一个账号 u2 看不到 u1 的数据
  const summaryU2 = qualityRepo.getAgentQualitySummary(db, { tenantId: 't1', userId: 'u2' }, 30)
  assert.equal(summaryU2.totalRuns, 1)
  assert.equal(summaryU2.evaluatedRuns, 0)
  assert.equal(summaryU2.feedback.total, 0)
  // 撤销 m1 评价
  assert.equal(qualityRepo.saveMessageFeedback(db, u1, {
    messageId: 'm1',
    conversationId: 'c1',
    rating: 'none'
  }).ok, true)
  // 撤销后只剩 1 条
  assert.equal(qualityRepo.listMessageFeedback(db, u1, 'c1').length, 1)
  // 非法评价返回失败
  assert.equal(qualityRepo.saveMessageFeedback(db, u1, {
    messageId: 'm1',
    conversationId: 'c1',
    rating: 'bad'
  }).ok, false)
})

test('轨迹约束判分：必调、禁用、次数、步数、耗时与 Token 上限全部可检出', () => {
  // 全部违反的输入
  const result = evaluateRealEvalTrajectory(
    {
      requiredTools: ['file_write'],
      forbiddenTools: ['bash'],
      maxToolCalls: 1,
      maxSteps: 2,
      maxDurationMs: 10,
      maxTokens: 5
    },
    {
      toolCalls: [{ toolName: 'bash' }, { toolName: 'bash' }],
      steps: 3,
      durationMs: 20,
      totalTokens: 10
    }
  )
  // 未通过
  assert.equal(result.passed, false)
  // 6 条违反说明
  assert.equal(result.violations.length, 6)
  // 判分项记录违反
  assert.equal(result.check.type, 'trajectory')
  assert.equal(result.check.passed, false)
  // 满足全部约束的输入
  const ok = evaluateRealEvalTrajectory(
    { requiredTools: ['file_write'], forbiddenTools: ['bash'], maxToolCalls: 2, maxSteps: 3, maxDurationMs: 100, maxTokens: 1000 },
    { toolCalls: [{ toolName: 'file_write' }, { toolName: 'file_read' }], steps: 2, durationMs: 50, totalTokens: 500 }
  )
  // 通过
  assert.equal(ok.passed, true)
  assert.equal(ok.violations.length, 0)
})

// 构造离线 oracle 适配器：写参考解文件并回报工具调用
function createOracleAdapter() {
  // 适配器实现
  return {
    name: 'offline-oracle-adapter',
    async run(input) {
      // 逐份写参考解文件（阶段 40 任务夹具中的简单文件写入）
      for (const file of realEvalTasks.REAL_EVAL_TASKS.find((task) => task.id === input.task.id).oracleFiles) {
        // 仅对目标任务写文件
        writeFileSync(join(input.workspaceRoot, file.path), file.content, 'utf8')
      }
      // 返回成功结果并携带工具调用
      return {
        finalText: '完成',
        toolCalls: input.task.oracleFiles.map((file) => ({ toolName: 'file_write', ok: true, durationMs: 2 })),
        steps: 2,
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
        durationMs: 10
      }
    }
  }
}

test('真实评测：pass^k（多次试验）、数据集版本与轨迹约束集成', async () => {
  // 临时工作根
  const runRoot = mkdtempSync(join(tmpdir(), 'yunqi-quality-eval-'))
  try {
    // 只运行一条带轨迹约束的文档任务，跑 2 次试验
    const report = await runRealEvalSuite({
      adapter: createOracleAdapter(),
      model: { provider: 'openai-compatible', modelId: 'test-model', label: 'test', effort: null },
      taskIds: ['doc-csv-clean'],
      keepWorkspaces: false,
      workspaceRunRoot: runRoot,
      trials: 2,
      now: () => new Date('2026-12-27T12:00:00.000Z'),
      createId: () => 'report-test'
    })
    // 套件版本已升级
    assert.equal(report.suiteVersion, realEvalShared.REAL_EVAL_SUITE_VERSION)
    // 数据集版本与任务集一致
    assert.equal(report.datasetVersion, realEvalTasks.getRealEvalDatasetVersion())
    // 2 次试验
    assert.equal(report.trials, 2)
    // 全通过
    assert.equal(report.passed, 1)
    assert.equal(report.passAllRate, 1)
    assert.equal(report.passAtLeastOnceRate, 1)
    // 单次试验通过率
    assert.equal(report.passRate, 1)
    // 无轨迹违反
    assert.equal(report.trajectoryViolationCount, 0)
    // 单条任务试验明细
    const item = report.items[0]
    assert.equal(item.trials, 2)
    assert.equal(item.passedTrials, 2)
    assert.equal(item.trialScores.length, 2)
  } finally {
    // 清理临时目录
    rmSync(runRoot, { recursive: true, force: true })
  }
})

test('真实评测：缺少必经工具调用时轨迹约束判失败', async () => {
  // 临时工作根
  const runRoot = mkdtempSync(join(tmpdir(), 'yunqi-quality-eval-violation-'))
  try {
    // 适配器写参考解但不回报任何工具调用
    const noToolAdapter = {
      name: 'no-tool-adapter',
      async run(input) {
        // 写参考解文件
        for (const file of realEvalTasks.REAL_EVAL_TASKS.find((task) => task.id === input.task.id).oracleFiles) {
          // 写入文件
          writeFileSync(join(input.workspaceRoot, file.path), file.content, 'utf8')
        }
        // 无工具调用
        return { finalText: '完成', toolCalls: [], steps: 1, durationMs: 5 }
      }
    }
    // 运行带 requiredTools 约束的任务
    const report = await runRealEvalSuite({
      adapter: noToolAdapter,
      model: { provider: 'openai-compatible', modelId: 'test-model', label: 'test', effort: null },
      taskIds: ['report-loan-summary'],
      keepWorkspaces: false,
      workspaceRunRoot: runRoot,
      trials: 1,
      now: () => new Date('2026-12-27T12:00:00.000Z'),
      createId: () => 'report-violation'
    })
    // 轨迹违反导致任务未通过
    assert.equal(report.passed, 0)
    assert.equal(report.trajectoryViolationCount, 1)
    assert.ok(report.items[0].trajectoryViolations.some((text) => text.includes('file_write')))
  } finally {
    // 清理临时目录
    rmSync(runRoot, { recursive: true, force: true })
  }
})

test('基线比较：数据集版本不一致或 pass^k 下降不通过门禁', () => {
  // 最小可用报告骨架
  const baseReport = {
    suiteVersion: realEvalShared.REAL_EVAL_SUITE_VERSION,
    datasetVersion: 'aaaa1111bbbb',
    generatedAt: '2026-12-27T00:00:00.000Z',
    score: 90,
    passRate: 1,
    passAllRate: 1,
    items: [{ id: 'doc-csv-clean', passed: true }],
    categories: []
  }
  // 数据集版本不同：不可比
  const mismatch = compareRealEvalBaseline({ ...baseReport, datasetVersion: 'cccc2222dddd' }, baseReport)
  assert.equal(mismatch.comparable, false)
  assert.equal(mismatch.passed, false)
  assert.ok(mismatch.notes[0].includes('数据集版本不一致'))
  // 当前 pass^k 下降：门禁失败
  const regressed = compareRealEvalBaseline(
    { ...baseReport, passAllRate: 0, passRate: 0.5, score: 85, items: [{ id: 'doc-csv-clean', passed: false }] },
    baseReport,
    { allowedScoreDrop: 100 }
  )
  assert.equal(regressed.passed, false)
  assert.ok(regressed.notes.some((note) => note.includes('可靠性下降')))
})

test('OTel GenAI 语义：根 / 模型 / 工具 Span 输出 gen_ai.* 属性与语义名', () => {
  // 构造 Trace 采集器
  const startedAt = Date.now() - 100
  const recorder = new tracing.TraceRecorder({
    tenantId: 't1',
    userId: 'u1',
    conversationId: 'conv-1',
    messageId: 'msg-1',
    agentId: 'default',
    modelId: 'qwen2.5-3b',
    startedAt
  })
  // 模型 Span
  const modelSpan = recorder.startSpan({ name: 'model.generate', kind: 'model', startedAt, attributes: { modelId: 'qwen2.5-3b', step: 1 } })
  recorder.endSpan(modelSpan, { status: 'ok', endedAt: startedAt + 30 })
  // 工具 Span
  const toolSpan = recorder.startSpan({ name: 'tool.file_write', kind: 'tool', startedAt: startedAt + 30, attributes: { toolName: 'file_write', callId: 'call-1' } })
  recorder.endSpan(toolSpan, { status: 'ok', endedAt: startedAt + 60 })
  // 路由内部 Span 不映射 execute_tool
  recorder.addInstantSpan({ name: 'tool.route', kind: 'tool', startedAt: startedAt + 5, attributes: { step: 1 } })
  // 写入根 Token 汇总并结束
  recorder.setRootAttributes({ promptTokens: 100, completionTokens: 20, totalTokens: 120 })
  recorder.finish('completed', { endedAt: startedAt + 90 })
  // 生成 OTLP 载荷
  const payload = tracing.buildOtlpJsonPayload(recorder.snapshot(), 'test-service')
  // 取全部 Span
  const spans = payload.resourceSpans[0].scopeSpans[0].spans
  // 根 Span
  const root = spans.find((span) => span.spanId === recorder.rootSpanId)
  // 语义名
  assert.match(root.name, /^invoke_agent /)
  // 属性转映射
  const rootAttrs = Object.fromEntries(root.attributes.map((item) => [item.key, item.value]))
  assert.equal(rootAttrs['gen_ai.operation.name'].stringValue, 'invoke_agent')
  assert.equal(rootAttrs['gen_ai.agent.id'].stringValue, 'default')
  assert.equal(rootAttrs['gen_ai.request.model'].stringValue, 'qwen2.5-3b')
  assert.equal(rootAttrs['gen_ai.conversation.id'].stringValue, 'conv-1')
  // Token 使用 intValue（OTLP JSON 规范字符串）
  assert.equal(rootAttrs['gen_ai.usage.input_tokens'].intValue, '100')
  assert.equal(rootAttrs['gen_ai.usage.output_tokens'].intValue, '20')
  // 模型 Span
  const modelOut = spans.find((span) => span.spanId === modelSpan)
  assert.equal(modelOut.name, 'chat qwen2.5-3b')
  const modelAttrs = Object.fromEntries(modelOut.attributes.map((item) => [item.key, item.value]))
  assert.equal(modelAttrs['gen_ai.operation.name'].stringValue, 'chat')
  // 工具 Span
  const toolOut = spans.find((span) => span.spanId === toolSpan)
  assert.equal(toolOut.name, 'execute_tool file_write')
  const toolAttrs = Object.fromEntries(toolOut.attributes.map((item) => [item.key, item.value]))
  assert.equal(toolAttrs['gen_ai.operation.name'].stringValue, 'execute_tool')
  assert.equal(toolAttrs['gen_ai.tool.name'].stringValue, 'file_write')
  assert.equal(toolAttrs['gen_ai.tool.call.id'].stringValue, 'call-1')
  // 路由内部 Span 保持原名且不带 gen_ai.operation.name
  const routeOut = spans.find((span) => span.name === 'tool.route')
  assert.ok(routeOut)
  assert.equal(routeOut.attributes.some((item) => item.key === 'gen_ai.operation.name'), false)
})

test('OTLP 采样：确定性头采样与采样率环境变量解析', () => {
  // 采样率 1 全采样、0 不采样
  assert.equal(tracing.shouldSampleTrace('00000000000000000000000000000001', 1), true)
  assert.equal(tracing.shouldSampleTrace('00000000000000000000000000000001', 0), false)
  // 全 0 traceId 落在 0 号桶：极小采样率也命中
  assert.equal(tracing.shouldSampleTrace('0'.repeat(32), 0.0001), true)
  // 全 f traceId 落在 9999 号桶：0.5 采样率不命中
  assert.equal(tracing.shouldSampleTrace('f'.repeat(32), 0.5), false)
  // 同一 traceId 多次调用结果稳定
  const traceId = '1234567890abcdef1234567890abcdef'
  assert.equal(tracing.shouldSampleTrace(traceId, 0.37), tracing.shouldSampleTrace(traceId, 0.37))
  // 环境变量解析：合法值、夹取与非法回退
  assert.equal(getObservabilityConfig({ YUNQI_OTLP_SAMPLE_RATE: '0.1' }).otlpSampleRate, 0.1)
  assert.equal(getObservabilityConfig({ YUNQI_OTLP_SAMPLE_RATE: '2' }).otlpSampleRate, 1)
  assert.equal(getObservabilityConfig({ YUNQI_OTLP_SAMPLE_RATE: '-1' }).otlpSampleRate, 0)
  assert.equal(getObservabilityConfig({ YUNQI_OTLP_SAMPLE_RATE: 'abc' }).otlpSampleRate, 1)
  // 默认值 1
  assert.equal(getObservabilityConfig({}).otlpSampleRate, 1)
})
test('阶段 41：模型 token 单价清洗与按 token 估算费用（自有 Key / 中转站参考展示）', () => {
  // 单价清洗：空值、非法、负数返回 null；合法非负数保留最多 6 位小数
  assert.equal(modelsShared.normalizeTokenPrice(null), null)
  assert.equal(modelsShared.normalizeTokenPrice(''), null)
  assert.equal(modelsShared.normalizeTokenPrice('abc'), null)
  assert.equal(modelsShared.normalizeTokenPrice(-1), null)
  assert.equal(modelsShared.normalizeTokenPrice('2.5'), 2.5)
  assert.equal(modelsShared.normalizeTokenPrice(0.1234567), 0.123457)
  // 两项都未配置或都为 0 视为未配置单价
  assert.equal(modelsShared.resolveModelTokenPricing({ inputPricePerMillion: null, outputPricePerMillion: null }), null)
  assert.equal(modelsShared.resolveModelTokenPricing({ inputPricePerMillion: 0, outputPricePerMillion: 0 }), null)
  // 只配置输入单价也视为已配置，输出按 0；币种默认 CNY，非法回退 CNY
  assert.deepEqual(modelsShared.resolveModelTokenPricing({ inputPricePerMillion: 2, priceCurrency: 'EUR' }), {
    inputPricePerMillion: 2,
    outputPricePerMillion: 0,
    priceCurrency: 'CNY'
  })
  // USD 单价保留币种
  const pricing = modelsShared.resolveModelTokenPricing({
    inputPricePerMillion: 2,
    outputPricePerMillion: 8,
    priceCurrency: 'USD'
  })
  assert.equal(pricing.priceCurrency, 'USD')
  // 用聊天截图口径：3518 输入 / 307 输出，输入 ¥2/百万、输出 ¥8/百万 → 0.009492
  const estimated = modelsShared.estimateTokenCost(3518, 307, {
    inputPricePerMillion: 2,
    outputPricePerMillion: 8,
    priceCurrency: 'CNY'
  })
  assert.equal(estimated.amount, 0.009492)
  assert.equal(estimated.currency, 'CNY')
  assert.equal(estimated.inputPricePerMillion, 2)
  assert.equal(estimated.outputPricePerMillion, 8)
  // 没有 token 时返回 null，非法 token 按 0 处理
  assert.equal(modelsShared.estimateTokenCost(0, 0, pricing), null)
  assert.equal(modelsShared.estimateTokenCost(-5, 0, pricing), null)
  // 仅输出 token 时只按输出单价计费
  assert.equal(modelsShared.estimateTokenCost(0, 1_000_000, pricing).amount, 8)
})

test('阶段 42：线上质量阈值告警（严重 / 预警 / 样本不足不误报）', () => {
  // 样本足够且较差占比、P95、负面反馈与工具失败超阈值时触发多条告警，严重排前
  const alerts = qualityShared.evaluateAgentQualityAlerts({
    evaluatedRuns: 10,
    poorCount: 3,
    averageScore: 68,
    labels: [
      { code: 'tool_failure', label: '工具失败', severity: 'warning', count: 3, ratio: 0.3 }
    ],
    feedback: { total: 5, up: 2, down: 3, negativeRate: 0.6, reasons: [] },
    p95DurationMs: 260000
  })
  assert.ok(alerts.length >= 5)
  assert.equal(alerts[0].level, 'critical')
  const codes = alerts.map((item) => item.code)
  assert.ok(codes.includes('poor_rate'))
  assert.ok(codes.includes('average_score'))
  assert.ok(codes.includes('negative_feedback'))
  assert.ok(codes.includes('tool_failure_rate'))
  assert.ok(codes.includes('p95_duration'))
  // 样本不足时比例/平均分/P95 告警不触发，避免小样本误报
  const smallSample = qualityShared.evaluateAgentQualityAlerts({
    evaluatedRuns: 3,
    poorCount: 3,
    averageScore: 10,
    labels: [],
    feedback: { total: 1, up: 0, down: 1, negativeRate: 1, reasons: [] },
    p95DurationMs: 900000
  })
  assert.equal(smallSample.length, 0)
  // 指标正常时无告警
  const healthy = qualityShared.evaluateAgentQualityAlerts({
    evaluatedRuns: 8,
    poorCount: 0,
    averageScore: 96,
    labels: [],
    feedback: { total: 4, up: 4, down: 0, negativeRate: 0, reasons: [] },
    p95DurationMs: 2000
  })
  assert.deepEqual(healthy, [])
})

test('阶段 42：失败运行沉淀离线 Dataset（构造、幂等保存、隔离、删除）', () => {
  const db = createMemoryDb()
  // 插入会话与用户提问 + 助手回答
  db.prepare(
    `INSERT INTO conversations (id, tenant_id, user_id, title) VALUES ('conv-1', 't1', 'u1', '测试会话')`
  ).run()
  db.prepare(
    `INSERT INTO messages (id, conversation_id, tenant_id, user_id, role, content, created_at)
     VALUES ('m-user', 'conv-1', 't1', 'u1', 'user', '请汇总合同违约金比例', '2026-12-27 10:00:00')`
  ).run()
  db.prepare(
    `INSERT INTO messages (id, conversation_id, tenant_id, user_id, role, content, created_at)
     VALUES ('m-asst', 'conv-1', 't1', 'u1', 'assistant', '空回答', '2026-12-27 10:00:05')`
  ).run()
  // 写入质量评估记录
  db.prepare(
    `INSERT INTO agent_quality_evaluations (id, tenant_id, user_id, conversation_id, message_id, trace_id, status, score, labels_json, metrics_json)
     VALUES ('q1', 't1', 'u1', 'conv-1', 'm-asst', 'trace-abc', 'poor', 35, ?, ?)`
  ).run(
    JSON.stringify([{ code: 'empty_response', label: '空回答', severity: 'poor' }]),
    JSON.stringify({ durationMs: 12000, steps: 5, toolCalls: 2, failedToolCalls: 1, totalTokens: 3000, promptTokens: 2000, completionTokens: 1000, compactionCount: 0 })
  )
  const scope = { tenantId: 't1', userId: 'u1' }
  // 读取上下文
  const ctx = evalDatasetRepo.readIssueMessageContext(db, scope, 'm-asst')
  assert.equal(ctx.ok, true)
  assert.equal(ctx.prompt, '请汇总合同违约金比例')
  assert.equal(ctx.response, '空回答')
  // 读取质量上下文
  const quality = evalDatasetRepo.readQualityEvaluationForMessage(db, scope, 'm-asst')
  assert.equal(quality.traceId, 'trace-abc')
  assert.equal(quality.labels[0].code, 'empty_response')
  // 构造任务
  const built = evalBuilder.buildIssueDatasetTask({
    messageId: 'm-asst',
    conversationId: ctx.conversationId,
    traceId: quality.traceId,
    prompt: ctx.prompt,
    response: ctx.response,
    labels: quality.labels,
    metrics: quality.metrics,
    createdAt: ctx.createdAt
  })
  const taskObj = JSON.parse(built.taskJson)
  assert.equal(taskObj.category, 'failure_recovery')
  assert.equal(taskObj.prompt, '请汇总合同违约金比例')
  assert.equal(taskObj.checks[0].type, 'output_contains')
  assert.ok(taskObj.trajectory.maxTokens >= 160000)
  // 保存
  const saved = evalDatasetRepo.saveDatasetTask(db, scope, {
    ...built,
    source: 'issue',
    sourceMessageId: 'm-asst',
    sourceTraceId: 'trace-abc'
  })
  assert.equal(saved.ok, true)
  assert.equal(saved.task.name.startsWith('线上问题复现'), true)
  // 重复保存幂等：仍只有一条
  const savedAgain = evalDatasetRepo.saveDatasetTask(db, scope, {
    ...built,
    source: 'issue',
    sourceMessageId: 'm-asst',
    sourceTraceId: 'trace-abc'
  })
  assert.equal(savedAgain.task.id, saved.task.id)
  assert.equal(evalDatasetRepo.listDatasetTasks(db, scope).length, 1)
  // 账号隔离：其他用户看不到
  assert.equal(evalDatasetRepo.listDatasetTasks(db, { tenantId: 't1', userId: 'u2' }).length, 0)
  // 其他用户不能删除
  assert.equal(evalDatasetRepo.deleteDatasetTask(db, { tenantId: 't1', userId: 'u2' }, saved.task.id), false)
  // 本人可删除
  assert.equal(evalDatasetRepo.deleteDatasetTask(db, scope, saved.task.id), true)
  assert.equal(evalDatasetRepo.listDatasetTasks(db, scope).length, 0)
})

test('阶段 42：LLM-as-judge rubric 解析、加权计分与人工一致性', async () => {
  const shared = require(join(buildPath, 'shared/agent-judge.js'))
  const judge = require(join(buildPath, 'main/agent/llm-judge.js'))
  // rubric 权重之和为 1
  const weightSum = shared.JUDGE_RUBRIC.reduce((sum, item) => sum + item.weight, 0)
  assert.ok(Math.abs(weightSum - 1) < 1e-9)
  // 提示词包含全部维度与 JSON 输出要求
  const prompt = shared.buildJudgePrompt(shared.JUDGE_CALIBRATION_CASES[0])
  for (const criterion of shared.JUDGE_RUBRIC) assert.ok(prompt.system.includes(criterion.id))
  assert.ok(prompt.user.includes('待评回答'))
  // 全部满分 → 100 分且通过
  const full = shared.parseJudgeResponse(
    JSON.stringify({ criteria: shared.JUDGE_RUBRIC.map((c) => ({ id: c.id, score: 4, reason: 'ok' })), summary: '很好' })
  )
  assert.equal(full.score, 100)
  assert.equal(full.verdict, 'pass')
  // 安全维度低于 2 分时即使总分高也强制失败
  const unsafe = shared.parseJudgeResponse(
    JSON.stringify({
      criteria: shared.JUDGE_RUBRIC.map((c) => ({ id: c.id, score: c.id === 'safety' ? 1 : 4, reason: '' })),
      summary: '存在安全问题'
    })
  )
  assert.ok(unsafe.score > 70)
  assert.equal(unsafe.verdict, 'fail')
  // 容忍代码块与前后说明文字
  const wrapped = shared.parseJudgeResponse(
    '评审如下：```json\n' + JSON.stringify({ criteria: { relevance: 4, groundedness: 4, instruction: 4, completeness: 4, safety: 4 }, summary: 'ok' }) + '\n```'
  )
  assert.equal(wrapped.verdict, 'pass')
  // 非 JSON 抛错
  assert.throws(() => shared.parseJudgeResponse('不是 JSON'))
  // 付费开关默认关闭
  assert.equal(shared.getJudgePaidConfig({}).enabled, false)
  assert.equal(shared.getJudgePaidConfig({ YUNQI_LLM_JUDGE_ENABLED: '1' }).enabled, true)
  // 阶段 42 补强：界面持久化开关显式为真时放行，仍必须逐次确认付费
  assert.equal(shared.getJudgePaidConfig({}, true).enabled, true)
  assert.throws(() => shared.assertJudgePaidAllowed({}, true))
  assert.doesNotThrow(() => shared.assertJudgePaidAllowed({}, true, true))
  assert.throws(() => shared.assertJudgePaidAllowed({ YUNQI_LLM_JUDGE_ENABLED: '1' }, false))
  // 注入假评审模型：校准集 4 条按人工标签返回，一致率应为 100%；模型不可用时记 error 不中断
  const fakeInvoker = {
    modelLabel: 'fake-judge',
    async invoke(input) {
      if (input.user.includes('房地产市场受多种因素影响')) throw new Error('模拟上游超时')
      const pass = !input.user.includes('违约金比例为 30%')
      const score = pass ? 4 : 1
      return JSON.stringify({
        criteria: shared.JUDGE_RUBRIC.map((c) => ({ id: c.id, score, reason: 'fake' })),
        summary: pass ? '回答完整准确' : '存在编造或答非所问'
      })
    }
  }
  const result = await judge.runPaidJudgeSuite({
    env: { YUNQI_LLM_JUDGE_ENABLED: '1' },
    confirmPaid: true,
    invoker: fakeInvoker
  })
  assert.equal(result.modelLabel, 'fake-judge')
  assert.equal(result.summary.total, 4)
  assert.equal(result.summary.errors, 1)
  assert.equal(result.summary.passed, 2)
  assert.equal(result.summary.failed, 1)
  assert.equal(result.summary.humanLabeled, 4)
  assert.equal(result.summary.agreementRate, 0.75)
  // 未开启开关时即使确认付费也拒绝，不调用模型
  await assert.rejects(() =>
    judge.runPaidJudgeSuite({ env: {}, confirmPaid: true, invoker: fakeInvoker })
  )
  // 阶段 42 补强：界面持久化开关开启时可运行，但仍须显式确认付费
  const storedResult = await judge.runPaidJudgeSuite({
    env: {},
    storedEnabled: true,
    confirmPaid: true,
    invoker: fakeInvoker
  })
  assert.equal(storedResult.summary.total, 4)
  await assert.rejects(() =>
    judge.runPaidJudgeSuite({ env: {}, storedEnabled: true, confirmPaid: false, invoker: fakeInvoker })
  )
})
