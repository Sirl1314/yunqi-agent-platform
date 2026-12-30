/**
 * 阶段 18B 可观测性 Trace / Span 离线测试（node:test，不调用任何模型）。
 * 覆盖：TraceRecorder 层级 Span、属性截断与兜底关闭、OTLP JSON 导出、
 * 本地仓储持久化/覆盖/多租户隔离与列表清理逻辑。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { TraceRecorder, exportTraceAsOtlpJson } = require(`${buildRoot}/main/agent/tracing.js`)
const { saveAgentTrace, listAgentTraces, getAgentTrace } = require(`${buildRoot}/main/local-db/repositories/traces.js`)
const { openDatabase, closeDatabase } = require(`${buildRoot}/main/local-db/client.js`)

// 构造一个带层级 span 的采集器
function buildRecorder() {
  const startedAt = Date.now() - 1000
  const recorder = new TraceRecorder({
    tenantId: 't1',
    userId: 'u1',
    conversationId: 'c1',
    messageId: '',
    agentId: 'default',
    modelId: 'test-model',
    startedAt
  })
  // 模型 span
  const modelSpan = recorder.startSpan({ name: 'model.generate', kind: 'model', startedAt, attributes: { step: 0 } })
  recorder.endSpan(modelSpan, { status: 'ok', endedAt: startedAt + 300, attributes: { durationMs: 300 } })
  // 工具 span
  const toolSpan = recorder.startSpan({ name: 'tool.read_file', kind: 'tool', startedAt: startedAt + 300, attributes: { args: 'x'.repeat(5000) } })
  // 权限 span 嵌套在工具 span 下
  const permissionSpan = recorder.startSpan({ name: 'permission.read_file', kind: 'permission', parentSpanId: toolSpan, startedAt: startedAt + 320 })
  recorder.endSpan(permissionSpan, { status: 'ok', endedAt: startedAt + 360 })
  recorder.endSpan(toolSpan, { status: 'error', endedAt: startedAt + 500, error: '读取失败' })
  return { recorder, startedAt, modelSpan, toolSpan, permissionSpan }
}

test('TraceRecorder：构建根/子 Span 调用树并兜底关闭未结束 Span', () => {
  const { recorder, startedAt, modelSpan, toolSpan, permissionSpan } = buildRecorder()
  // 设置消息 ID 并结束 trace
  const snapshotBefore = recorder.snapshot()
  assert.equal(snapshotBefore.messageId, '')
  // 结束 trace，会自动关闭仍未结束的 span（这里全部已关闭）
  recorder.finish('completed', { endedAt: startedAt + 800, attributes: { durationMs: 800 } })
  const trace = recorder.snapshot()
  // 根 span 在首位且没有父节点
  assert.equal(trace.spans.length, 4)
  assert.equal(trace.spans[0].name, 'agent.run')
  assert.equal(trace.spans[0].parentSpanId, '')
  assert.equal(trace.spans[0].status, 'ok')
  // 子 span 层级正确
  const tool = trace.spans.find((span) => span.id === toolSpan)
  const permission = trace.spans.find((span) => span.id === permissionSpan)
  const model = trace.spans.find((span) => span.id === modelSpan)
  assert.equal(tool.parentSpanId, trace.spans[0].id)
  assert.equal(permission.parentSpanId, toolSpan)
  assert.equal(model.parentSpanId, trace.spans[0].id)
  // 属性超长被截断
  assert.match(tool.attributes.args, /\.\.\.\[truncated\]$/)
  // 失败 span 计入 errorSpanCount
  assert.equal(trace.errorSpanCount, 1)
  assert.equal(tool.error, '读取失败')
  // 状态与耗时
  assert.equal(trace.status, 'completed')
  assert.ok(trace.durationMs >= 800)
})

test('TraceRecorder：finish 时自动关闭遗留 Span 并限制父节点挂载', () => {
  const startedAt = Date.now()
  const recorder = new TraceRecorder({
    tenantId: 't1',
    userId: 'u1',
    conversationId: 'c1',
    messageId: 'm1',
    agentId: 'default',
    modelId: 'test-model',
    startedAt
  })
  // 不存在的父 span 自动挂到根 span
  const spanId = recorder.startSpan({ name: 'tool.bash', kind: 'tool', parentSpanId: 'missing-parent', startedAt })
  assert.ok(spanId)
  // 不结束该 span 直接 finish
  recorder.finish('error', { endedAt: startedAt + 100, error: '超时' })
  const trace = recorder.snapshot()
  const span = trace.spans.find((item) => item.id === spanId)
  // 挂到根
  assert.equal(span.parentSpanId, trace.spans[0].id)
  // 被自动关闭并标记 error
  assert.equal(span.status, 'error')
  assert.equal(span.error, '超时')
  assert.equal(trace.status, 'error')
})

test('exportTraceAsOtlpJson：导出符合 OTLP JSON 结构的 Span', () => {
  const { recorder, startedAt } = buildRecorder()
  // 补 messageId，确保可作为完整 trace
  const trace = { ...recorder.snapshot(), messageId: 'm-otlp' }
  recorder.finish('completed', { endedAt: startedAt + 900 })
  const completed = recorder.snapshot()
  // 导出 JSON
  const parsed = JSON.parse(exportTraceAsOtlpJson(completed))
  const resourceSpan = parsed.resourceSpans?.[0]
  assert.ok(resourceSpan)
  assert.equal(resourceSpan.resource.attributes[0].value.stringValue, 'yunqi-desktop-agent')
  const spans = resourceSpan.scopeSpans[0].spans
  assert.equal(spans.length, 4)
  // traceId 去掉连字符为 32 位十六进制
  assert.match(spans[0].traceId, /^[0-9a-f]{32}$/)
  assert.match(spans[0].spanId, /^[0-9a-f]{16}$/)
  // error span 状态码为 2（阶段 40：工具 Span 按 OTel GenAI 语义重命名为 execute_tool {tool}）
  const errorSpan = spans.find((span) => span.name === 'execute_tool read_file')
  assert.equal(errorSpan.status.code, 2)
  // 根 span 没有父 spanId
  assert.equal(spans[0].parentSpanId, '')
  // 未使用的变量占位，避免误以为 trace 被导出
  assert.equal(trace.messageId, 'm-otlp')
})

test('Trace 仓储：保存/读取/覆盖/列表与租户账号隔离', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-trace-'))
  try {
    // 打开真实临时租户库（执行 schema 与补列流程）
    const db = openDatabase({ userDataDir: dir, tenantId: 't1' })
    const scope = { tenantId: 't1', userId: 'u1' }
    // 构造 trace 并落库
    const { recorder, startedAt } = buildRecorder()
    recorder.finish('completed', { endedAt: startedAt + 700 })
    const trace = { ...recorder.snapshot(), messageId: 'm1', durationMs: 700 }
    saveAgentTrace(db, scope, trace)
    // 列表能读到
    const list = listAgentTraces(db, scope)
    assert.equal(list.length, 1)
    assert.equal(list[0].messageId, 'm1')
    assert.equal(list[0].spanCount, 4)
    // 详情含 span 并按层级返回
    const detail = getAgentTrace(db, scope, trace.traceId)
    assert.ok(detail)
    assert.equal(detail.spans.length, 4)
    assert.equal(detail.spans[0].name, 'agent.run')
    // 覆盖保存不会重复增加 span
    saveAgentTrace(db, scope, { ...detail, durationMs: 750, attributes: { modelId: 'test-model', note: 'updated' } })
    const updated = getAgentTrace(db, scope, trace.traceId)
    assert.equal(updated.durationMs, 750)
    assert.equal(updated.attributes.note, 'updated')
    const allSpans = db.prepare('SELECT COUNT(*) AS c FROM agent_spans WHERE trace_id = ?').get(trace.traceId)
    assert.equal(Number(allSpans.c), 4)
    // 其他用户读不到
    assert.equal(getAgentTrace(db, { tenantId: 't1', userId: 'u2' }, trace.traceId), null)
    assert.equal(listAgentTraces(db, { tenantId: 't1', userId: 'u2' }).length, 0)
    // 其他租户用户读不到
    assert.equal(getAgentTrace(db, { tenantId: 't2', userId: 'u1' }, trace.traceId), null)
    // 按不存在的会话过滤为空
    assert.equal(listAgentTraces(db, scope, { conversationId: 'other' }).length, 0)
    // 列表限制条数生效
    assert.equal(listAgentTraces(db, scope, { limit: 1 }).length, 1)
    // 关闭连接清理缓存
    closeDatabase('t1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Trace 仓储：同一消息的新 trace 会替换旧记录且清理旧 span', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-trace2-'))
  try {
    // 打开临时库
    const db = openDatabase({ userDataDir: dir, tenantId: 't1' })
    const scope = { tenantId: 't1', userId: 'u1' }
    const startedAt = Date.now()
    // 第一条 trace
    const first = new TraceRecorder({
      tenantId: 't1',
      userId: 'u1',
      conversationId: 'c1',
      messageId: 'same-msg',
      agentId: 'default',
      modelId: 'm',
      startedAt
    })
    first.finish('aborted', { endedAt: startedAt + 10 })
    saveAgentTrace(db, scope, { ...first.snapshot(), messageId: 'same-msg' })
    // 同一消息另一条 trace
    const second = new TraceRecorder({
      tenantId: 't1',
      userId: 'u1',
      conversationId: 'c1',
      messageId: 'same-msg',
      agentId: 'default',
      modelId: 'm',
      startedAt: startedAt + 20
    })
    second.finish('completed', { endedAt: startedAt + 40 })
    saveAgentTrace(db, scope, { ...second.snapshot(), messageId: 'same-msg' })
    // 只剩第二条
    const list = listAgentTraces(db, scope)
    assert.equal(list.length, 1)
    assert.equal(list[0].traceId, second.traceId)
    assert.equal(list[0].status, 'completed')
    // 旧 trace 的根 span 已被清理
    const oldSpans = db.prepare('SELECT COUNT(*) AS c FROM agent_spans WHERE trace_id = ?').get(first.traceId)
    assert.equal(Number(oldSpans.c), 0)
    // 关闭连接
    closeDatabase('t1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})