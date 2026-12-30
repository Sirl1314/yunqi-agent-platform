/**
 * 阶段 20G 可观测性贯通离线测试（node:test，不调用任何模型、不访问真实网络）。
 * 覆盖：W3C traceparent 构建/解析、Trace ID 格式与继承、OTLP 载荷复用、
 * OTLP HTTP 导出（mock fetch）、集中配置的环境变量覆盖与非法输入回退。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const {
  TraceRecorder,
  buildTraceparent,
  parseTraceparent,
  buildOtlpJsonPayload,
  exportTraceAsOtlpJson,
  randomTraceId,
  randomSpanId
} = require(`${buildRoot}/main/agent/tracing.js`)
const { publishTraceToOtlpHttp } = require(`${buildRoot}/main/agent/otlp-exporter.js`)
const { getObservabilityConfig } = require(`${buildRoot}/shared/observability-config.js`)

// 构造最小 Trace 详情
function buildTraceDetail() {
  const startedAt = Date.now() - 100
  const recorder = new TraceRecorder({
    tenantId: 't1',
    userId: 'u1',
    conversationId: 'c1',
    messageId: 'm1',
    agentId: 'default',
    modelId: 'm',
    startedAt
  })
  const span = recorder.startSpan({ name: 'tool.x', kind: 'tool', startedAt })
  recorder.endSpan(span, { status: 'ok', endedAt: startedAt + 50 })
  recorder.finish('completed', { endedAt: startedAt + 90 })
  return recorder.snapshot()
}

test('W3C ID：traceId 为 32 位十六进制，spanId 为 16 位十六进制', () => {
  const traceId = randomTraceId()
  const spanId = randomSpanId()
  assert.match(traceId, /^[0-9a-f]{32}$/)
  assert.match(spanId, /^[0-9a-f]{16}$/)
})

test('buildTraceparent / parseTraceparent：合法头可往返解析，非法头返回 null', () => {
  const traceId = randomTraceId()
  const spanId = randomSpanId()
  const header = buildTraceparent(traceId, spanId)
  assert.equal(header, `00-${traceId}-${spanId}-01`)
  const parsed = parseTraceparent(header)
  assert.equal(parsed.traceId, traceId)
  assert.equal(parsed.spanId, spanId)
  assert.equal(parsed.sampled, true)
  // 非法输入全部拒绝
  assert.equal(parseTraceparent(''), null)
  assert.equal(parseTraceparent(null), null)
  assert.equal(parseTraceparent('01-abc-def-00'), null)
  assert.equal(parseTraceparent(`00-${'0'.repeat(32)}-${spanId}-01`), null)
  assert.equal(parseTraceparent(`00-${traceId}-${'0'.repeat(16)}-01`), null)
  // 未采样标记解析
  const unsampled = parseTraceparent(buildTraceparent(traceId, spanId, false))
  assert.equal(unsampled.sampled, false)
})

test('TraceRecorder 支持继承 traceId 与跨进程父 span', () => {
  const startedAt = Date.now() - 500
  const parentTraceId = randomTraceId()
  const parentSpanId = randomSpanId()
  const recorder = new TraceRecorder(
    { tenantId: 't1', userId: 'u1', conversationId: 'c1', messageId: 'm2', agentId: 'sub', modelId: 'm', startedAt },
    { traceId: parentTraceId, rootParentSpanId: parentSpanId }
  )
  assert.equal(recorder.traceId, parentTraceId)
  const trace = recorder.snapshot()
  assert.equal(trace.spans[0].traceId, parentTraceId)
  assert.equal(trace.spans[0].parentSpanId, parentSpanId)
})

test('setMessageId：start 事件补写消息 ID，仅空值可写', () => {
  const recorder = new TraceRecorder({
    tenantId: 't1',
    userId: 'u1',
    conversationId: 'c1',
    messageId: '',
    agentId: 'default',
    modelId: 'm',
    startedAt: Date.now()
  })
  assert.equal(recorder.snapshot().messageId, '')
  recorder.setMessageId('msg-1')
  assert.equal(recorder.snapshot().messageId, 'msg-1')
  recorder.setMessageId('msg-2')
  assert.equal(recorder.snapshot().messageId, 'msg-1')
})

test('OTLP 载荷：traceId/spanId 原样输出十六进制，服务名可配置', () => {
  const trace = buildTraceDetail()
  const payload = buildOtlpJsonPayload(trace, 'my-service')
  const resourceSpans = payload.resourceSpans[0]
  const span = resourceSpans.scopeSpans[0].spans[0]
  assert.match(span.traceId, /^[0-9a-f]{32}$/)
  assert.match(span.spanId, /^[0-9a-f]{16}$/)
  assert.match(trace.spans[0].id, /^[0-9a-f]{16}$/)
  assert.equal(resourceSpans.resource.attributes.find((a) => a.key === 'service.name').value.stringValue, 'my-service')
  // 文件导出函数仍可用且结构一致
  const exported = JSON.parse(exportTraceAsOtlpJson(trace))
  assert.equal(exported.resourceSpans[0].scopeSpans[0].spans.length, trace.spans.length)
})

test('getObservabilityConfig：默认关闭导出，环境变量可覆盖，非法值回退', () => {
  // 默认：端点空、头空、默认超时与服务名
  const defaults = getObservabilityConfig({})
  assert.equal(defaults.otlpEndpoint, '')
  assert.deepEqual(defaults.otlpHeaders, {})
  assert.equal(defaults.otlpExportTimeoutMs, 5000)
  assert.equal(defaults.serviceName, 'yunqi-desktop-agent')
  // 合法覆盖
  const overridden = getObservabilityConfig({
    YUNQI_OTLP_ENDPOINT: 'http://collector:4318',
    YUNQI_OTLP_HEADERS_JSON: '{"Authorization":"Bearer abc"}',
    YUNQI_OTLP_TIMEOUT_MS: '3000'
  })
  assert.equal(overridden.otlpEndpoint, 'http://collector:4318')
  assert.deepEqual(overridden.otlpHeaders, { Authorization: 'Bearer abc' })
  assert.equal(overridden.otlpExportTimeoutMs, 3000)
  // 非法 JSON 头与非法超时回退默认
  const invalid = getObservabilityConfig({
    YUNQI_OTLP_HEADERS_JSON: 'not-json',
    YUNQI_OTLP_TIMEOUT_MS: 'abc'
  })
  assert.deepEqual(invalid.otlpHeaders, {})
  assert.equal(invalid.otlpExportTimeoutMs, 5000)
})

test('publishTraceToOtlpHttp：未配置端点不发起请求；配置后按 OTLP/HTTP 格式推送；失败静默', async () => {
  // 端点为空：直接返回且不调 fetch
  let fetchCalls = 0
  const fakeFetch = async () => {
    fetchCalls += 1
    return new Response('', { status: 200 })
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = fakeFetch
  try {
    await publishTraceToOtlpHttp(buildTraceDetail())
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
  // 配置端点：mock fetch 记录请求并返回 200（导出器读取 process.env）
  let capturedUrl = ''
  let capturedHeaders = {}
  let capturedBody = ''
  globalThis.fetch = async (url, init) => {
    capturedUrl = String(url)
    capturedHeaders = init.headers
    capturedBody = init.body
    return new Response('', { status: 200 })
  }
  process.env.YUNQI_OTLP_ENDPOINT = 'http://localhost:4318'
  process.env.YUNQI_OTLP_HEADERS_JSON = '{"Authorization":"Bearer test"}'
  try {
    await publishTraceToOtlpHttp(buildTraceDetail())
    assert.equal(capturedUrl, 'http://localhost:4318/v1/traces')
    assert.equal(capturedHeaders['content-type'], 'application/json')
    assert.equal(capturedHeaders.Authorization, 'Bearer test')
    const parsed = JSON.parse(capturedBody)
    assert.ok(parsed.resourceSpans[0].scopeSpans[0].spans.length >= 1)
    // 非 2xx 响应不抛错（静默降级）
    globalThis.fetch = async () => new Response('', { status: 500 })
    await publishTraceToOtlpHttp(buildTraceDetail())
  } finally {
    globalThis.fetch = originalFetch
    delete process.env.YUNQI_OTLP_ENDPOINT
    delete process.env.YUNQI_OTLP_HEADERS_JSON
  }
})
