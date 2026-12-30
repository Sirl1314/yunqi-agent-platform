/**
 * 阶段 42 LLM-as-judge 评测执行器：
 * - 默认关闭且每次运行必须显式 confirmPaid，未开启不创建模型、不产生费用；
 * - 复用真实评测的模型环境变量（FANG_EVAL_*）与 Vercel AI SDK 模型工厂，不写死模型名或密钥；
 * - 解析失败或调用异常记为 error 样本，不中断整批评审；
 * - 核心批量逻辑通过依赖注入可离线单测，不触达真实网络。
 */
import { generateText } from 'ai'
import type { AgentJudgeCase, JudgeCaseResult, JudgeRunSummary } from '../../shared/agent-judge'
import {
  assertJudgePaidAllowed,
  buildJudgePrompt,
  JUDGE_CALIBRATION_CASES,
  parseJudgeResponse,
  summarizeJudgeResults
} from '../../shared/agent-judge'
import { createLanguageModel } from '../models/factory'
import { parseRealEvalModelConfigFromEnv } from './real-eval-cli-config'

/** 评审模型调用接口（测试可注入假实现）。 */
export interface JudgeModelInvoker {
  /** 报告展示的模型名（不含密钥） */
  modelLabel: string
  /** 调用模型并返回原始文本 */
  invoke(prompt: { system: string; user: string }): Promise<string>
}

/** 基于已解析的桌面模型配置创建真实评审调用器（与主对话共用模型工厂）。 */
export function createJudgeInvokerFromClientConfig(input: {
  modelLabel: string
  clientConfig: Parameters<typeof createLanguageModel>[0]
}): JudgeModelInvoker {
  // 使用桌面端统一模型工厂创建语言模型，兼容官方协议、OpenAI 兼容接口与云端网关
  const model = createLanguageModel(input.clientConfig)
  // 返回调用器
  return {
    modelLabel: input.modelLabel,
    async invoke(prompt): Promise<string> {
      // 调用评审模型生成 JSON（温度 0 保证稳定）
      const result = await generateText({
        model,
        system: prompt.system,
        prompt: prompt.user,
        temperature: 0,
        maxOutputTokens: 600
      })
      // 返回评审原始文本
      return result.text
    }
  }
}

/** 基于环境变量与 AI SDK 创建真实评审调用器；配置缺失抛出可读错误。 */
export function createJudgeInvokerFromEnv(
  env: Record<string, string | undefined> = process.env
): JudgeModelInvoker {
  // 复用真实评测的环境变量解析（协议、地址、密钥、模型 ID）
  const modelConfig = parseRealEvalModelConfigFromEnv(env)
  // 复用统一调用器实现
  return createJudgeInvokerFromClientConfig({
    modelLabel: `LLM评审 · ${modelConfig.modelInfo.label}`,
    clientConfig: modelConfig.clientConfig
  })
}

/** 对一批样本逐条执行评审并汇总（不检查付费开关，由上层控制入口）。 */
export async function runJudgeCases(
  cases: AgentJudgeCase[],
  invoker: JudgeModelInvoker
): Promise<JudgeRunSummary> {
  // 明细结果数组
  const results: JudgeCaseResult[] = []
  // 逐条评审（串行避免瞬时打爆上游限流）
  for (const judgeCase of cases) {
    // 构造提示词
    const prompt = buildJudgePrompt(judgeCase)
    try {
      // 调用评审模型
      const rawText = await invoker.invoke(prompt)
      // 解析评分
      const parsed = parseJudgeResponse(rawText)
      // 计算是否与人工标注一致
      const agreesWithHuman =
        judgeCase.humanLabel === 'pass' || judgeCase.humanLabel === 'fail'
          ? parsed.verdict === judgeCase.humanLabel
          : undefined
      // 写入成功样本结果
      results.push({
        caseId: judgeCase.id,
        name: judgeCase.name,
        verdict: parsed.verdict,
        score: parsed.score,
        criteria: parsed.criteria,
        summary: parsed.summary,
        humanLabel: judgeCase.humanLabel,
        agreesWithHuman
      })
    } catch (error) {
      // 调用或解析失败记为 error 样本
      results.push({
        caseId: judgeCase.id,
        name: judgeCase.name,
        verdict: 'error',
        score: 0,
        criteria: [],
        summary: '',
        humanLabel: judgeCase.humanLabel,
        agreesWithHuman: false,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }
  // 汇总返回
  return summarizeJudgeResults(cases, results)
}

/** 付费受控入口：先过总开关与逐次确认，再执行评审并返回结果与模型名。 */
export async function runPaidJudgeSuite(input: {
  /** 环境变量（默认 process.env） */
  env?: Record<string, string | undefined>
  /** 界面持久化的付费评审总开关（默认关闭） */
  storedEnabled?: boolean
  /** 本次是否显式确认付费 */
  confirmPaid: boolean
  /** 待评审样本（默认内置人工校准集） */
  cases?: AgentJudgeCase[]
  /** 自定义调用器（测试或上层注入；缺省按环境变量创建真实调用器） */
  invoker?: JudgeModelInvoker
}): Promise<{ modelLabel: string; summary: JudgeRunSummary }> {
  // 解析环境变量
  const env = input.env ?? process.env
  // 付费闸门：总开关未开或未确认直接抛错，不创建模型
  assertJudgePaidAllowed(env, input.confirmPaid, Boolean(input.storedEnabled))
  // 待评审样本
  const cases = input.cases && input.cases.length > 0 ? input.cases : JUDGE_CALIBRATION_CASES
  // 获取调用器（可注入假实现）
  const invoker = input.invoker ?? createJudgeInvokerFromEnv(env)
  // 执行评审
  const summary = await runJudgeCases(cases, invoker)
  // 返回结果
  return { modelLabel: invoker.modelLabel, summary }
}