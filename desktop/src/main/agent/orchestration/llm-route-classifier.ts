/**
 * 结构化路由分类器的 AI SDK 适配器（阶段 33）：
 * 单独封装模型调用，intent-router 本身保持纯逻辑便于离线单测；
 * temperature 固定 0、输出限制在短 JSON，失败/超时由 intent-router 统一重试与降级。
 */
import { generateText } from 'ai'
import type { ModelClientConfig } from '../../models/factory'
import { createLanguageModel } from '../../models/factory'
import type { RouteClassifier } from './intent-router'

/** 路由分类最大输出 token，避免浪费成本与等待。 */
const ROUTE_CLASSIFIER_MAX_OUTPUT_TOKENS = 180

/** 宽松读取 AI SDK usage 字段（兼容 inputTokens/outputTokens 与旧命名）。 */
function readTokenUsage(usage: unknown): { promptTokens: number; completionTokens: number } {
  // 非对象按 0 处理
  if (!usage || typeof usage !== 'object') return { promptTokens: 0, completionTokens: 0 }
  // 转成字段字典
  const data = usage as Record<string, unknown>
  // 输入 token 兼容两种字段名
  const promptTokens = Math.max(0, Math.round(Number(data.inputTokens ?? data.promptTokens ?? 0) || 0))
  // 输出 token 兼容两种字段名
  const completionTokens = Math.max(0, Math.round(Number(data.outputTokens ?? data.completionTokens ?? 0) || 0))
  // 返回归一结果
  return { promptTokens, completionTokens }
}

/** 创建基于指定模型配置的路由分类器（复用项目统一模型工厂，支持云端网关动态鉴权）。 */
export function createLlmRouteClassifier(modelConfig: ModelClientConfig): RouteClassifier {
  // 返回分类器函数
  return async (request) => {
    // 创建语言模型实例（内部按 provider 适配 OpenAI 兼容 / 网关 / Ollama）
    const model = createLanguageModel(modelConfig)
    // 发起一次非流式低温度调用
    const result = await generateText({
      // 复用路由模型配置
      model,
      // 严格 JSON 分类系统提示词
      system: request.system,
      // 候选卡片与用户消息
      prompt: request.prompt,
      // 分类输出必须稳定可复现
      temperature: 0,
      // 限制输出长度，只够返回一个 JSON 对象
      maxOutputTokens: ROUTE_CLASSIFIER_MAX_OUTPUT_TOKENS,
      // 跟随外层超时/取消信号
      abortSignal: request.abortSignal
    })
    // 读取 token 用量
    const usage = readTokenUsage(result.usage)
    // 返回原始文本与用量，解析校验交给 intent-router
    return {
      text: String(result.text ?? ''),
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens
    }
  }
}