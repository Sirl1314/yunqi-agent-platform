/**
 * 阶段 21S：提示词分层与模型能力分档。
 * 参考 Anthropic Effective context engineering（稳定核心指令 + 按需上下文 + 小模型精简工具/规则）
 * 与 Lost in the Middle（关键规则放首尾）：所有提示词统一通过清晰分区标签拼装，避免单段无限膨胀。
 */

/** 模型提示词档位：full 用于大模型，compact 用于本地小参数模型。 */
export type PromptModelTier = 'full' | 'compact'

/** 计算提示词档位需要的模型元信息。 */
export interface PromptTierInput {
  /** 模型接口协议或来源，例如 cloud-gateway / openai-compatible。 */
  provider?: string
  /** 真实模型 ID。 */
  modelId?: string
  /** 接口根地址，用于识别本地 Ollama / localhost 服务。 */
  baseUrl?: string
}

/** 低于等于该参数量级的本地模型走 compact 提示词档位。 */
export const COMPACT_MODEL_MAX_BILLION_PARAMS = 8

/** 判断地址是否指向本机模型服务。 */
export function isLocalModelBaseUrl(baseUrl?: string): boolean {
  // 空地址不算本地
  const text = String(baseUrl ?? '').trim()
  // 匹配 localhost / 回环地址 / 未指定地址
  return /^(https?:\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i.test(text)
}

/** 从模型 ID 中解析参数量级（例如 qwen2.5:3b-instruct → 3），无法解析返回 null。 */
export function parseModelBillionParams(modelId?: string): number | null {
  // 读取并规范化模型 ID
  const text = String(modelId ?? '').toLowerCase()
  // 匹配独立的 0.5b / 1.5b / 3b / 7b / 8b 等参数量片段
  const match = text.match(/(?:^|[-_:\s/])(\d+(?:\.\d+)?)b(?:[-_:\s/]|$)/)
  // 未命中返回 null
  if (!match) return null
  // 转成数值
  const value = Number(match[1])
  // 仅保留合法正数
  return Number.isFinite(value) && value > 0 ? value : null
}

/**
 * 解析提示词档位：
 * - 本地服务上的小参数模型（≤8B）使用 compact，减少长指令与工具规则稀释；
 * - 云端模型、未知参数量模型保持 full，保留完整平台与领域能力说明。
 */
export function resolvePromptModelTier(input: PromptTierInput): PromptModelTier {
  // 读取提供方标识
  const provider = String(input.provider ?? '').toLowerCase()
  // 显式 Ollama 提供方视为本地小模型
  if (provider === 'ollama') return 'compact'
  // 解析模型参数量
  const params = parseModelBillionParams(input.modelId)
  // 本地地址上的 ≤8B 模型走精简档位
  if (isLocalModelBaseUrl(input.baseUrl) && params !== null && params <= COMPACT_MODEL_MAX_BILLION_PARAMS) {
    return 'compact'
  }
  // 非本地但明确 ≤3B 的极小模型也别塞超长提示词
  if (params !== null && params <= 3) return 'compact'
  // 其余走完整档
  return 'full'
}

/** 用一个稳定的分区标签包裹提示词片段；空片段返回空串。 */
export function formatPromptSection(tag: string, content: string): string {
  // 去掉片段首尾空白
  const trimmed = content.trim()
  // 空内容不输出占位标签
  if (!trimmed) return ''
  // 使用标签分界，方便模型区分核心规则与动态上下文
  return `<${tag}>\n${trimmed}\n</${tag}>`
}