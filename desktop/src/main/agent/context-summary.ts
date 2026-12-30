/**
 * 历史对话智能摘要（阶段 13 补强八）：
 * - 对齐主流 Agent 的自动压缩：历史达到预算阈值后，用当前模型把早期对话整理成结构化摘要；
 * - 失败、超时或用户取消时返回空串，由调用方自动回退本地摘要，不阻塞主对话；
 * - 摘要结果可按会话缓存，后续轮次只增量压缩新掉出的早期消息。
 */
import { generateText } from 'ai'
import type { ModelClientConfig } from '../models/factory'
// 创建当前配置对应的语言模型实例
import { createLanguageModel } from '../models/factory'
import type { AgentMessage } from './runtime'
// 摘要系统提示词与两种压缩输入构造器（AgentMessage 版 / 模型消息版）
import { COMPACTION_SUMMARY_SYSTEM_PROMPT, buildCompactionSummaryInput, buildModelCompactionSummaryInput } from './context-budget'

/** 智能摘要默认超时毫秒：只压缩历史，最多等 20 秒。 */
const SUMMARY_TIMEOUT_MS = 20000
/** 智能摘要结果最大字符数，避免落库与系统提示词过长。 */
const SUMMARY_MAX_CHARS = 4000

/**
 * 用当前模型对给定的早期对话输入生成结构化摘要（统一超时、取消与长度限制）。
 * @param modelConfig 当前模型连接配置
 * @param input 已拼好的旧摘要 + 新增早期对话输入
 * @param signal 当前对话取消信号
 * @param timeoutMs 超时毫秒
 * @returns 成功返回摘要文本，失败、超时或取消返回空串
 */
async function generateStructuredSummary(
  modelConfig: ModelClientConfig,
  input: string,
  signal?: AbortSignal,
  timeoutMs: number = SUMMARY_TIMEOUT_MS
): Promise<string> {
  // 空输入直接返回
  if (!input.trim()) return ''
  // 对话已取消时不再发起额外模型请求
  if (signal?.aborted) return ''
  // 独立取消控制器，用于超时或跟随对话取消
  const controller = new AbortController()
  // 超时计时器
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs))
  // 对话取消时同步中止摘要请求
  const onParentAbort = (): void => controller.abort()
  // 绑定外层取消信号
  signal?.addEventListener('abort', onParentAbort, { once: true })
  try {
    // 创建当前配置对应的模型实例
    const model = createLanguageModel(modelConfig)
    // 发起一次非流式摘要请求
    const result = await generateText({
      // 复用当前模型，无需额外配置摘要模型
      model,
      // 固定结构化摘要约束
      system: COMPACTION_SUMMARY_SYSTEM_PROMPT,
      // 传入旧摘要与新增早期对话
      prompt: input,
      // 摘要控制在 1200 token 左右
      maxOutputTokens: 1200,
      // 跟随超时与对话取消信号
      abortSignal: controller.signal
    })
    // 去掉首尾空白
    const text = String(result.text ?? '').trim()
    // 空结果视为失败，交由调用方回退本地摘要
    if (!text) return ''
    // 限制最大长度，避免摘要本身占满上下文
    return text.slice(0, SUMMARY_MAX_CHARS)
  } catch {
    // 网络失败、超时或取消都静默回退，不打断主对话
    return ''
  } finally {
    // 清理超时计时器
    clearTimeout(timer)
    // 解绑外层取消监听
    signal?.removeEventListener('abort', onParentAbort)
  }
}

/**
 * 用当前模型生成结构化历史摘要。
 * @param modelConfig 当前模型连接配置
 * @param previousSummary 已经缓存的旧摘要，用于增量合并
 * @param newDropped 本次新被裁剪掉的早期消息
 * @param signal 当前对话取消信号
 * @returns 成功返回摘要文本，失败、超时或取消返回空串
 */
export async function generateConversationSummary(
  modelConfig: ModelClientConfig,
  previousSummary: string,
  newDropped: AgentMessage[],
  signal?: AbortSignal,
  timeoutMs: number = SUMMARY_TIMEOUT_MS
): Promise<string> {
  // 没有新增早期消息时不调用模型
  if (newDropped.length === 0) return ''
  // 组装给压缩模型的输入，包含旧摘要与新增早期对话
  const input = buildCompactionSummaryInput(previousSummary, newDropped)
  // 复用统一摘要调用（超时/取消/长度兜底一致）
  return generateStructuredSummary(modelConfig, input, signal, timeoutMs)
}

/**
 * 修复：主循环运行中智能压缩——把 AI SDK 模型消息格式的早期消息交给当前模型生成结构化摘要。
 * @param modelConfig 当前模型连接配置
 * @param previousSummary 运行内已累积的旧摘要，用于增量合并
 * @param newDropped 本次被运行中压缩裁剪掉的早期模型消息
 * @param signal 当前对话取消信号
 * @returns 成功返回摘要文本，失败、超时或取消返回空串（调用方回退本地提取式摘要）
 */
export async function generateModelConversationSummary(
  modelConfig: ModelClientConfig,
  previousSummary: string,
  newDropped: unknown[],
  signal?: AbortSignal,
  timeoutMs: number = SUMMARY_TIMEOUT_MS
): Promise<string> {
  // 没有新增早期消息时不调用模型
  if (newDropped.length === 0) return ''
  // 用模型消息版输入构造器保留工具调用/结果与 .agent-data 路径
  const input = buildModelCompactionSummaryInput(previousSummary, newDropped)
  // 复用统一摘要调用
  return generateStructuredSummary(modelConfig, input, signal, timeoutMs)
}