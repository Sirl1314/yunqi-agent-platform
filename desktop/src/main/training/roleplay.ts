/**
 * 阶段 75：AI 陪练本地模型执行器。
 * - 复用主对话同款 Vercel AI SDK 模型工厂与当前选中模型配置，不再走云端固定陪练模型和平台额度；
 * - 回复生成失败直接抛可读错误，评分失败按关键词降级，保证陪练流程不中断；
 * - 模型调用器支持依赖注入，离线单测不访问真实网络。
 */
import { generateText } from 'ai'
import type { ModelClientConfig } from '../models/factory'
import { createLanguageModel } from '../models/factory'
import {
  buildRoleplayGradingRequest,
  buildRoleplayKeywordFallback,
  buildRoleplayReplyRequest,
  evaluateRoleplayByKeywords,
  parseRoleplayGradingReply,
  TRAINING_ROLEPLAY_LIMITS,
  type RoleplayEvaluation,
  type RoleplayTranscriptTurn,
  type TrainingRoleplayScenario
} from '../../shared/training-roleplay'

/** 阶段 75：陪练文本调用器接口（真实实现走当前模型，测试可注入假实现）。 */
export interface RoleplayTextInvoker {
  /** 当前使用的模型展示名（仅用于界面提示与日志，不含密钥） */
  modelLabel: string
  /** 发起一次非流式文本调用 */
  invoke(input: {
    /** 系统提示词 */
    system: string
    /** 多轮消息（不含 system） */
    messages: RoleplayTranscriptTurn[]
    /** 采样温度 */
    temperature: number
    /** 最大输出 token */
    maxOutputTokens: number
  }): Promise<string>
}

/** 阶段 75：基于当前主对话模型配置创建陪练调用器。 */
export function createRoleplayTextInvoker(input: {
  /** 模型展示名 */
  modelLabel: string
  /** 与主对话一致的模型客户端配置 */
  clientConfig: ModelClientConfig
}): RoleplayTextInvoker {
  // 复用桌面端统一模型工厂，兼容官方协议、OpenAI 兼容接口与云端网关
  const model = createLanguageModel(input.clientConfig)
  // 返回调用器
  return {
    modelLabel: input.modelLabel,
    async invoke(request): Promise<string> {
      // 创建超时控制器，避免上游卡住让陪练界面一直转圈
      const controller = new AbortController()
      // 按共享配置设置超时计时器
      const timer = setTimeout(() => controller.abort(), TRAINING_ROLEPLAY_LIMITS.timeoutMs)
      try {
        // 调用当前模型生成文本
        const result = await generateText({
          // 复用主对话模型实例
          model,
          // 系统提示词单独传入
          system: request.system,
          // 多轮消息转为 AI SDK 期望的角色结构
          messages: request.messages.map((item) => ({ role: item.role, content: item.content })),
          // 按场景类型传温度
          temperature: request.temperature,
          // 限制输出 token
          maxOutputTokens: request.maxOutputTokens,
          // 透传超时取消信号
          abortSignal: controller.signal
        })
        // 返回模型文本（空串由上层判错）
        return String(result.text ?? '')
      } finally {
        // 清理超时计时器
        clearTimeout(timer)
      }
    }
  }
}

/** 阶段 75：使用当前主对话模型生成 AI 陪练下一条回复。 */
export async function generateRoleplayReply(
  scenario: TrainingRoleplayScenario,
  transcript: unknown,
  invoker: RoleplayTextInvoker
): Promise<string> {
  // 组装系统提示与历史消息
  const request = buildRoleplayReplyRequest(scenario, transcript)
  // 调当前模型生成回复
  const raw = await invoker.invoke({
    system: request.system,
    messages: request.messages,
    temperature: TRAINING_ROLEPLAY_LIMITS.replyTemperature,
    maxOutputTokens: TRAINING_ROLEPLAY_LIMITS.replyMaxOutputTokens
  })
  // 去掉首尾空白并限制最大长度
  const reply = raw.trim().slice(0, TRAINING_ROLEPLAY_LIMITS.replyMaxChars)
  // 空回复按可读错误抛给渲染层
  if (!reply) throw new Error('模型没有返回内容，请稍后重试或换一个主对话模型')
  // 返回回复正文
  return reply
}

/** 阶段 75：使用当前主对话模型按 Rubric 语义评分，失败时自动降级为关键词估算。 */
export async function gradeRoleplayTranscript(
  scenario: TrainingRoleplayScenario,
  transcript: unknown,
  invoker: RoleplayTextInvoker
): Promise<RoleplayEvaluation> {
  // 没有配置评分项时不调用模型，直接返回 rule 结果
  if (scenario.criteria.length === 0) return evaluateRoleplayByKeywords(scenario, transcript)
  try {
    // 组装评分提示词
    const request = buildRoleplayGradingRequest(scenario, transcript)
    // 调当前模型生成评分 JSON
    const raw = await invoker.invoke({
      system: request.system,
      messages: [{ role: 'user', content: request.prompt }],
      temperature: TRAINING_ROLEPLAY_LIMITS.gradingTemperature,
      maxOutputTokens: TRAINING_ROLEPLAY_LIMITS.gradingMaxOutputTokens
    })
    // 解析并按场景 Rubric 加权汇总
    const parsed = parseRoleplayGradingReply(raw, scenario)
    // 解析失败时进入关键词降级
    if (!parsed) throw new Error('模型未返回合法评分 JSON')
    // 返回 AI 评分结果
    return parsed
  } catch {
    // 模型异常或格式不合格时用关键词估算兜底并明确告知用户
    return buildRoleplayKeywordFallback(scenario, transcript)
  }
}