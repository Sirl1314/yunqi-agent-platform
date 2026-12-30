/**
 * 阶段 16E 真实评测 CLI 参数与环境变量解析（纯函数、可离线单测）：
 * - 付费真实模型调用必须显式传入 --confirm-paid，缺省只打印说明并拒绝运行；
 * - 密钥只从环境变量读取，不写入报告、命令行历史或日志；
 * - 所有开关集中在此解析，避免 CLI 入口散落字符串常量。
 */
import type { ProviderKind, ReasoningEffort } from '../../shared/models'
import type { RealEvalCliOptions, RealEvalModelInfo } from '../../shared/agent-real-eval'
import {
  REAL_EVAL_DEFAULT_TRIALS,
  REAL_EVAL_ENV_KEYS,
  REAL_EVAL_MAX_TRIALS,
  REAL_EVAL_MIN_TRIALS
} from '../../shared/agent-real-eval'
import type { ModelClientConfig } from '../models/factory'

/** CLI 解析出的模型配置与元信息。 */
export interface RealEvalCliModelConfig {
  // 传给模型工厂的连接配置（包含明文密钥，只在内存中使用）
  clientConfig: ModelClientConfig
  // 推理强度
  effort: ReasoningEffort | null
  // 可写入报告的模型元信息（不含密钥）
  modelInfo: RealEvalModelInfo
}

/** 支持的接口协议列表（用于校验环境变量）。 */
const SUPPORTED_PROVIDERS: ProviderKind[] = ['openai', 'anthropic', 'google', 'openai-compatible', 'cloud-gateway']

/** 支持的推理强度列表。 */
const SUPPORTED_EFFORTS: ReasoningEffort[] = ['low', 'medium', 'high', 'max']

/** 判断 URL 是否指向本机（本机服务允许空 API Key）。 */
export function isLocalModelBaseUrl(baseUrl: string): boolean {
  // 匹配 localhost / 127.0.0.1 / [::1] / 0.0.0.0
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(baseUrl.trim())
}

/** 解析命令行参数；遇到未知参数或缺失参数值抛出可读错误。 */
export function parseRealEvalCliArgs(argv: string[]): RealEvalCliOptions {
  // 默认配置
  const options: RealEvalCliOptions = {
    confirmPaid: false,
    help: false,
    taskIds: [],
    keepWorkspaces: false,
    // 阶段 40：默认每条任务跑 1 次，保持与旧版行为一致
    trials: REAL_EVAL_DEFAULT_TRIALS
  }
  // 循环解析
  for (let index = 0; index < argv.length; index += 1) {
    // 当前参数
    const arg = argv[index]
    // 帮助
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    // 显式确认允许付费调用
    if (arg === '--confirm-paid') {
      options.confirmPaid = true
      continue
    }
    // 保留工作区用于调试
    if (arg === '--keep-workspaces') {
      options.keepWorkspaces = true
      continue
    }
    // 带值的参数统一处理
    const valueFlags = ['--task', '--output', '--baseline', '--write-baseline', '--trials']
    // 分离 --flag=value 形式
    const equalIndex = arg.indexOf('=')
    const flag = equalIndex >= 0 ? arg.slice(0, equalIndex) : arg
    // 不是已知带值参数则抛错
    if (!valueFlags.includes(flag)) throw new Error(`未知参数：${arg}`)
    // 取参数值
    const value = equalIndex >= 0 ? arg.slice(equalIndex + 1) : argv[index + 1]
    // 无值或值为空字符串时报错
    if (value === undefined || value.trim() === '') throw new Error(`参数 ${flag} 缺少值`)
    // 非 --flag=value 形式需要跳过下一个参数
    if (equalIndex < 0) index += 1
    // 根据参数名写入
    if (flag === '--task') {
      // 支持逗号分隔多个任务 ID
      for (const id of value.split(',').map((item) => item.trim()).filter(Boolean)) options.taskIds.push(id)
    } else if (flag === '--output') {
      options.outputDir = value
    } else if (flag === '--baseline') {
      options.baselinePath = value
    } else if (flag === '--trials') {
      // 阶段 40：解析每条任务试验次数并校验范围
      const parsedTrials = Number(value)
      // 必须是 1～REAL_EVAL_MAX_TRIALS 的整数
      if (
        !Number.isInteger(parsedTrials) ||
        parsedTrials < REAL_EVAL_MIN_TRIALS ||
        parsedTrials > REAL_EVAL_MAX_TRIALS
      ) {
        throw new Error(
          `--trials 必须为 ${REAL_EVAL_MIN_TRIALS}～${REAL_EVAL_MAX_TRIALS} 的整数，当前值：${value}`
        )
      }
      // 写入试验次数
      options.trials = parsedTrials
    } else {
      options.writeBaselinePath = value
    }
  }
  // 返回解析结果
  return options
}

/** 生成 CLI 帮助文本（同时作为付费操作说明）。 */
export function getRealEvalCliHelpText(): string {
  // 返回多行帮助
  return [
    '云栖真实模型固定任务集评测（会消耗模型 Token / 费用）',
    '',
    '用法：',
    '  corepack pnpm run eval:real -- --confirm-paid [选项]',
    '',
    '必填：',
    '  --confirm-paid                  显式确认允许调用真实模型（缺省会直接拒绝运行，不产生费用）',
    '',
    '选项：',
    '  --task <id[,id]>                只运行指定任务 ID（可重复传，默认运行全部 24 条）',
    `  --trials <1-${REAL_EVAL_MAX_TRIALS}>                 每条任务重复试验次数（默认 ${REAL_EVAL_DEFAULT_TRIALS}；>1 用于计算 pass^k 可靠性与波动）`,
    '  --output <dir>                  报告输出目录（默认 desktop/eval-results/real-model）',
    '  --baseline <file>               对比基线报告 JSON 路径',
    '  --write-baseline <file>         运行结束后把当前报告原子写入该基线路径',
    '  --keep-workspaces               保留隔离工作区用于排查（默认运行结束即清理）',
    '  --help                          显示本帮助',
    '',
    '模型配置环境变量（密钥仅在内存中使用，不会写入报告）：',
    `  ${REAL_EVAL_ENV_KEYS.provider}       接口协议：openai / anthropic / google / openai-compatible / cloud-gateway（默认 openai-compatible）`,
    `  ${REAL_EVAL_ENV_KEYS.baseUrl}       API 根地址（必填，例如 https://api.openai.com/v1）`,
    `  ${REAL_EVAL_ENV_KEYS.apiKey}        API Key（非本机地址必填）`,
    `  ${REAL_EVAL_ENV_KEYS.modelId}       模型 ID（必填）`,
    `  ${REAL_EVAL_ENV_KEYS.effort}         推理强度：low / medium / high / max（可选）`,
    `  ${REAL_EVAL_ENV_KEYS.label}          报告中展示的模型名（可选，默认 协议:模型ID）`
  ].join('\n')
}

/** 真实评测 CLI 预检结果：只有通过付费确认且模型环境变量合法才允许创建适配器。 */
export type RealEvalCliPreflight =
  | {
      // 预检通过
      ok: true
      // 解析后的正常选项
      options: RealEvalCliOptions & { confirmPaid: true; help: false }
      // 模型配置
      modelConfig: RealEvalCliModelConfig
    }
  | {
      // 预检未通过（帮助、拒绝付费、参数或配置错误）
      ok: false
      // 建议退出码
      exitCode: 0 | 2
      // 输出文本
      message: string
    }

/** 对命令行参数与环境变量做预检，确保未确认付费或配置错误时不会创建真实模型适配器。 */
export function preflightRealEvalCli(argv: string[], env: Record<string, string | undefined>): RealEvalCliPreflight {
  // 解析参数
  let options: RealEvalCliOptions
  try {
    options = parseRealEvalCliArgs(argv)
  } catch (error) {
    // 参数错误返回帮助信息
    return {
      ok: false,
      exitCode: 2,
      message: `参数错误：${error instanceof Error ? error.message : String(error)}\n\n${getRealEvalCliHelpText()}\n`
    }
  }
  // 帮助不是错误，返回 0
  if (options.help) return { ok: false, exitCode: 0, message: `${getRealEvalCliHelpText()}\n` }
  // 未显式确认付费时拒绝
  if (!options.confirmPaid) {
    return {
      ok: false,
      exitCode: 2,
      message: `已拒绝运行：真实模型评测会调用付费模型，请显式传入 --confirm-paid。\n本次未创建模型适配器，未产生任何费用。\n\n${getRealEvalCliHelpText()}\n`
    }
  }
  // 校验模型环境变量
  try {
    // 解析模型配置
    const modelConfig = parseRealEvalModelConfigFromEnv(env)
    // 返回通过结果
    return { ok: true, options: options as RealEvalCliOptions & { confirmPaid: true; help: false }, modelConfig }
  } catch (error) {
    // 配置错误返回可读提示
    return {
      ok: false,
      exitCode: 2,
      message: `模型配置错误：${error instanceof Error ? error.message : String(error)}\n`
    }
  }
}

/** 从环境变量构造模型连接配置与报告元信息，校验失败抛出可读错误。 */
export function parseRealEvalModelConfigFromEnv(env: Record<string, string | undefined>): RealEvalCliModelConfig {
  // 读取协议并默认 openai-compatible
  const providerRaw = (env[REAL_EVAL_ENV_KEYS.provider] ?? 'openai-compatible').trim()
  // 校验协议合法性
  if (!SUPPORTED_PROVIDERS.includes(providerRaw as ProviderKind)) {
    throw new Error(`不支持的模型协议：${providerRaw}（可选：${SUPPORTED_PROVIDERS.join(' / ')}）`)
  }
  // 转为强类型
  const provider = providerRaw as ProviderKind
  // 读取 API 根地址
  const baseUrl = (env[REAL_EVAL_ENV_KEYS.baseUrl] ?? '').trim().replace(/\/+$/, '')
  // 根地址必填
  if (!baseUrl) throw new Error(`缺少环境变量 ${REAL_EVAL_ENV_KEYS.baseUrl}`)
  // 读取模型 ID
  const modelId = (env[REAL_EVAL_ENV_KEYS.modelId] ?? '').trim()
  // 模型 ID 必填
  if (!modelId) throw new Error(`缺少环境变量 ${REAL_EVAL_ENV_KEYS.modelId}`)
  // 读取 API Key
  const apiKey = (env[REAL_EVAL_ENV_KEYS.apiKey] ?? '').trim()
  // 非本机地址必须提供 Key
  if (!apiKey && !isLocalModelBaseUrl(baseUrl)) {
    throw new Error(`缺少环境变量 ${REAL_EVAL_ENV_KEYS.apiKey}（非本机模型地址必须提供 API Key）`)
  }
  // 读取可选推理强度
  const effortRaw = (env[REAL_EVAL_ENV_KEYS.effort] ?? '').trim()
  // 校验推理强度
  if (effortRaw && !SUPPORTED_EFFORTS.includes(effortRaw as ReasoningEffort)) {
    throw new Error(`不支持的推理强度：${effortRaw}（可选：${SUPPORTED_EFFORTS.join(' / ')}）`)
  }
  // 转为强类型或 null
  const effort = effortRaw ? (effortRaw as ReasoningEffort) : null
  // 展示名默认 协议:模型
  const label = (env[REAL_EVAL_ENV_KEYS.label] ?? '').trim() || `${provider}:${modelId}`
  // 构造模型连接配置
  const clientConfig: ModelClientConfig = {
    id: `real-eval-${provider}`,
    provider,
    baseUrl,
    apiKey,
    modelId,
    reasoningLevels: null
  }
  // 返回配置与报告元信息
  return {
    clientConfig,
    effort,
    modelInfo: {
      provider,
      modelId,
      label,
      effort
    }
  }
}