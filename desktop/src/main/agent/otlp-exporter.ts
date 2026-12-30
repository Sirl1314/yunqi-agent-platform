/**
 * 阶段 20G：OTLP HTTP 导出器。
 * - 把本地 Trace 以 OTLP/HTTP JSON 推送到外部采集器（Jaeger / Tempo / Langfuse 等）；
 * - 设计遵循 OTLP/HTTP 规范：POST {endpoint}/v1/traces，Content-Type application/json；
 * - 端点未配置时直接 no-op（本地存储照常），本机数据不默认外发；
 * - 失败仅记录警告不重试、不阻塞对话（V1 边界：OTLP 后端多为批量入库，客户端重试收益低）。
 */
import { buildOtlpJsonPayload, shouldSampleTrace } from './tracing'
import { getObservabilityConfig } from '../../shared/observability-config'
import type { AgentTraceDetail } from '../../shared/models'

/** 把一条 Trace 推送到配置的 OTLP HTTP 端点；未配置或失败时静默降级。 */
export async function publishTraceToOtlpHttp(trace: AgentTraceDetail): Promise<void> {
  // 读取集中配置（主进程传入 process.env）
  const config = getObservabilityConfig(process.env)
  // 端点为空即不导出
  if (!config.otlpEndpoint) return
  // 阶段 40：按 traceId 做确定性头采样，未命中直接跳过外发（本地 Trace 不受影响）
  if (!shouldSampleTrace(trace.traceId, config.otlpSampleRate)) return
  // 端点结尾统一拼 /v1/traces（容忍用户多写斜杠）
  const url = `${config.otlpEndpoint.replace(/\/+$/, '')}/v1/traces`
  try {
    // 组装 OTLP JSON 载荷
    const payload = buildOtlpJsonPayload(trace, config.serviceName)
    // 发出请求（超时用 AbortSignal，失败即放弃）
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...config.otlpHeaders
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(config.otlpExportTimeoutMs)
    })
    // 非 2xx 记警告，不重试
    if (!response.ok) {
      console.warn(`[observability] OTLP 导出失败：HTTP ${response.status} ${url}`)
    }
  } catch (error) {
    // 网络/超时失败仅记录警告，不影响 Agent 运行
    console.warn(`[observability] OTLP 导出异常：${String(error)}`)
  }
}
