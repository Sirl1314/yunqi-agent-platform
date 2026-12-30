import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { JSONValue, LanguageModel } from 'ai'
import type { ProviderKind, ReasoningEffort } from '@shared/models'
// 阶段 21S：识别本机 Ollama 端点并按模型推断上下文窗口（相对路径供离线 CJS 测试解析）
import { isOllamaEndpoint, OLLAMA_MAX_SAFE_CONTEXT_WINDOW, resolveContextWindow } from '../../shared/model-context'
// 阶段 21S：Ollama 原生协议适配 fetch（注入 num_ctx，避免被默认 4096 截断）
import { createOllamaNativeFetch } from './ollama-native'
// 阶段 32 修复：云端网关带鉴权 fetch 采用「启动时注册」解耦，models 层不直接依赖 Electron 会话层
/** 云端网关带鉴权 fetch 实现（由主进程启动时注入，离线测试未注册时回退原生 fetch）。 */
let cloudGatewayFetch: typeof fetch | null = null

/** 注册云端网关带鉴权 fetch（主进程启动时调用一次）：请求前动态注入最新登录令牌，401 自动续期重试一次。 */
export function registerCloudGatewayFetch(fetchImpl: typeof fetch): void {
  // 保存包装后的 fetch
  cloudGatewayFetch = fetchImpl
}

/** 取云端网关 fetch：已注册用注册值，未注册（离线测试等）回退原生 fetch。 */
function getCloudGatewayFetch(): typeof fetch {
  // 返回注册的实现或原生 fetch
  return cloudGatewayFetch ?? fetch
}

/** 创建模型实例需要的配置，来自本地 models.json 解密结果。 */
export interface ModelClientConfig {
  /** 配置 ID，OpenAI 兼容客户端用它当 provider 名称。 */
  id: string
  /** 接口协议。 */
  provider: ProviderKind
  /** API 根地址。 */
  baseUrl: string
  /** 明文 API Key；本地模型可以为空。 */
  apiKey: string
  /** 真实模型 ID。 */
  modelId: string
  /** 厂商真实推理档位，接口没返回时为空。 */
  reasoningLevels: string[] | null
}

/**
 * 根据用户在设置页添加的模型配置创建 Vercel AI SDK 模型实例。
 * Agent 主循环以后只拿这个实例，不在代码里写死任何模型名。
 * 阶段 20G：可选传入当前 Trace 上下文，云端网关与 OpenAI 兼容请求会带上 traceparent 头，
 * 让云端控制面能把模型请求挂回同一条 Trace（W3C 传播）。
 */
export function createLanguageModel(
  config: ModelClientConfig,
  traceContext?: { traceId: string; spanId: string }
): LanguageModel {
  // 本地模型或免鉴权网关没有 Key 时给一个占位值，避免 SDK 抛错
  const apiKey = config.apiKey || 'no-key-required'
  // 有 Trace 上下文时构建 traceparent 头（W3C 格式），注入自研网关请求
  const traceHeaders: Record<string, string> | undefined = traceContext
    ? { traceparent: `00-${traceContext.traceId}-${traceContext.spanId}-01` }
    : undefined
  // 按接口协议创建对应客户端
  switch (config.provider) {
    // OpenAI 官方协议
    case 'openai': {
      // 创建 OpenAI 客户端并指定模型
      return createOpenAI({ apiKey, baseURL: config.baseUrl })(config.modelId)
    }
    // Anthropic Messages 协议
    case 'anthropic': {
      // 创建 Anthropic 客户端并指定模型
      return createAnthropic({ apiKey, baseURL: config.baseUrl })(config.modelId)
    }
    // Google Gemini 协议
    case 'google': {
      // 创建 Gemini 客户端并指定模型
      return createGoogleGenerativeAI({ apiKey, baseURL: config.baseUrl })(config.modelId)
    }
    // 云栖云端网关：底层是 OpenAI 兼容协议，运行时由主进程注入当前登录 Token
    case 'cloud-gateway': {
      // 按 OpenAI 兼容客户端创建
      const provider = createOpenAICompatible({
        // 用配置 ID 当内部 provider 名
        name: config.id,
        // 云端网关根地址
        baseURL: config.baseUrl,
        // 当前登录账号 access token（仅占位，真实令牌由 fetch 适配器在每次请求前动态注入）
        apiKey,
        // W3C traceparent 传播到云端网关
        headers: traceHeaders,
        // 阶段 32 修复：动态令牌 + 401 自动续期重试一次，长任务中途令牌轮换也不失败
        fetch: getCloudGatewayFetch()
      })
      // 返回模型实例
      return provider(config.modelId)
    }
    // 其余按 OpenAI 兼容接口处理
    default: {
      // 阶段 21S：判断是否本机 Ollama，是则按模型窗口注入 num_ctx（封顶 32K 防止本地显存爆炸）
      const ollamaContextWindow = isOllamaEndpoint(config.baseUrl)
        ? Math.min(
            resolveContextWindow(config.modelId, config.baseUrl) ?? OLLAMA_MAX_SAFE_CONTEXT_WINDOW,
            OLLAMA_MAX_SAFE_CONTEXT_WINDOW
          )
        : null
      // DeepSeek、通义、Kimi、智谱、OpenRouter、Ollama 和自定义网关都走这里
      const provider = createOpenAICompatible({
        // 用配置 ID 当内部 provider 名
        name: config.id,
        // 用户填写的 API 根地址
        baseURL: config.baseUrl,
        // API Key
        apiKey,
        // 自定义网关同样带上 traceparent（第三方网关可忽略该头）
        headers: traceHeaders,
        // 阶段 21S：本机 Ollama 走原生 /api/chat 适配层，显式设置 num_ctx
        ...(ollamaContextWindow ? { fetch: createOllamaNativeFetch(ollamaContextWindow) } : {})
      })
      // 返回指定模型实例
      return provider(config.modelId)
    }
  }
}

/** 把四档推理强度映射成厂商真实档位，优先用模型已存的支持列表。 */
function mapEffortLevel(provider: ProviderKind, effort: ReasoningEffort, levels: string[] | null): string {
  // 四档各自的候选真实值，按优先级排列
  const candidates: Record<ReasoningEffort, string[]> = {
    low: ['low', 'minimal', 'none'],
    medium: ['medium'],
    high: ['high'],
    max: ['max', 'xhigh', 'high']
  }
  // 取当前档位的候选列表
  const pool = candidates[effort]
  // 有真实支持列表时，在里面挑第一个命中的
  if (levels && levels.length > 0) {
    // 逐个候选检查
    for (const candidate of pool) {
      // 命中就返回
      if (levels.includes(candidate)) return candidate
    }
    // 都没命中时，最高档取列表最后一个，其余取第一个
    return effort === 'max' ? levels[levels.length - 1] : levels[0]
  }
  // 没有列表时用默认映射；OpenAI 官方最高档用 xhigh 更稳，兼容接口用 max
  if (effort === 'max' && provider === 'openai') return 'xhigh'
  // 其余用候选第一个
  return pool[0]
}

/**
 * 构造 Vercel AI SDK 的 providerOptions，把推理强度翻译成各家真实参数。
 * 本阶段先支持 OpenAI 系（reasoning_effort）；Anthropic / Gemini 的 thinking 后续再细化。
 */
export function buildProviderOptions(
  config: ModelClientConfig,
  effort: ReasoningEffort | null
): Record<string, Record<string, JSONValue>> | undefined {
  // 没传推理强度就不带参数
  if (!effort) return undefined
  // 把四档映射成真实档位
  const level = mapEffortLevel(config.provider, effort, config.reasoningLevels)
  // 按协议构造 providerOptions
  switch (config.provider) {
    // OpenAI 官方协议，provider key 固定是 openai
    case 'openai':
      return { openai: { reasoningEffort: level } }
    // OpenAI 兼容接口与云端网关，provider key 都是配置 id
    case 'openai-compatible':
    case 'cloud-gateway':
      return { [config.id]: { reasoningEffort: level } }
    // Anthropic 的 thinking 不是离散档位，本阶段先不映射
    case 'anthropic':
      return undefined
    // Gemini 的 thinking_level 后续再映射
    case 'google':
      return undefined
    // 兜底不带参数
    default:
      return undefined
  }
}