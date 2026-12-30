/**
 * 阶段 20G：可观测性集中配置（OTLP 导出与 W3C 传播）。
 * - 参数一律集中在此处，禁止在导出器/采集点散落硬编码；
 * - 默认全部关闭（端点为空即不推送），本机数据不默认外发，与 18B 本地优先原则一致；
 * - 环境变量用于部署侧覆盖，便于同一构建在不同环境接入 Jaeger / Tempo / Langfuse 等采集器。
 */

/** OTLP 导出相关配置对象。 */
export interface ObservabilityConfig {
  /** OTLP HTTP 采集端点（如 http://127.0.0.1:4318），空串表示不导出。 */
  otlpEndpoint: string
  /** 附加 HTTP 头（如鉴权头），JSON 对象形式；合并进导出请求。 */
  otlpHeaders: Record<string, string>
  /** 导出请求超时毫秒。 */
  otlpExportTimeoutMs: number
  /** OTLP resource 中的服务名。 */
  serviceName: string
  /** 阶段 40：OTLP 外发采样率（0~1，1 表示全量导出；默认 1 保持旧行为）。 */
  otlpSampleRate: number
}

/** 环境变量名集中定义，避免字符串散落。 */
export const OBSERVABILITY_ENV_KEYS = {
  /** OTLP 采集端点环境变量。 */
  otlpEndpoint: 'YUNQI_OTLP_ENDPOINT',
  /** 附加头 JSON 环境变量。 */
  otlpHeaders: 'YUNQI_OTLP_HEADERS_JSON',
  /** 导出超时毫秒环境变量。 */
  otlpTimeout: 'YUNQI_OTLP_TIMEOUT_MS',
  /** 阶段 40：OTLP 外发采样率环境变量（0~1）。 */
  otlpSampleRate: 'YUNQI_OTLP_SAMPLE_RATE'
} as const

/** 默认值集中维护。 */
const OBSERVABILITY_DEFAULTS: ObservabilityConfig = {
  /** 默认不导出（本地优先）。 */
  otlpEndpoint: '',
  /** 默认无附加头。 */
  otlpHeaders: {},
  /** 导出超时 5 秒，避免拖慢主循环。 */
  otlpExportTimeoutMs: 5_000,
  /** 桌面端统一服务名。 */
  serviceName: 'yunqi-desktop-agent',
  /** 阶段 40：默认全量导出（不改变现有行为；生产可通过环境变量降低）。 */
  otlpSampleRate: 1
}

/** 安全解析附加头 JSON，非法时回退空对象并返回失败标记。 */
function parseHeadersJson(raw: string): { headers: Record<string, string>; ok: boolean } {
  // 空值直接返回空
  if (!raw) return { headers: {}, ok: true }
  try {
    // 解析 JSON
    const parsed: unknown = JSON.parse(raw)
    // 必须是非空对象，否则视为非法
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { headers: {}, ok: false }
    // 逐项保留字符串值
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        headers[key] = String(value)
      }
    }
    return { headers, ok: true }
  } catch {
    // JSON 非法回退空对象
    return { headers: {}, ok: false }
  }
}

/** 读取当前可观测性配置（端点/头/超时/服务名），环境变量可覆盖默认值。 */
export function getObservabilityConfig(env: Record<string, string | undefined> = {}): ObservabilityConfig {
  // 主进程调用时传 process.env；默认空对象保证渲染层/web 构建无 Node 依赖也能编译
  const source = Object.keys(env).length > 0 ? env : {}
  // 逐项从环境变量读取
  const endpoint = (source[OBSERVABILITY_ENV_KEYS.otlpEndpoint] ?? '').trim()
  const headersRaw = (source[OBSERVABILITY_ENV_KEYS.otlpHeaders] ?? '').trim()
  const timeoutRaw = (source[OBSERVABILITY_ENV_KEYS.otlpTimeout] ?? '').trim()
  // 阶段 40：采样率解析（空串回退默认 1；非法值回退默认；超出 0~1 夹取）
  const sampleRateRaw = (source[OBSERVABILITY_ENV_KEYS.otlpSampleRate] ?? '').trim()
  // 数值转换
  const sampleRateNumber = sampleRateRaw === '' ? OBSERVABILITY_DEFAULTS.otlpSampleRate : Number(sampleRateRaw)
  // 非法值回退默认，合法值夹取到 0~1
  const otlpSampleRate = Number.isFinite(sampleRateNumber)
    ? Math.max(0, Math.min(1, sampleRateNumber))
    : OBSERVABILITY_DEFAULTS.otlpSampleRate
  // 超时解析：非法回退默认值
  const timeoutMs = Number.isFinite(Number(timeoutRaw)) && Number(timeoutRaw) > 0
    ? Number(timeoutRaw)
    : OBSERVABILITY_DEFAULTS.otlpExportTimeoutMs
  // 头解析失败时丢弃全部（宁缺勿滥，避免半截鉴权头）
  const parsed = parseHeadersJson(headersRaw)
  return {
    otlpEndpoint: endpoint,
    otlpHeaders: parsed.ok ? parsed.headers : {},
    otlpExportTimeoutMs: timeoutMs,
    serviceName: OBSERVABILITY_DEFAULTS.serviceName,
    // 阶段 40：采样率
    otlpSampleRate
  }
}
