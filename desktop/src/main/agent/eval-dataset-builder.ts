/**
 * 阶段 42：把线上失败运行沉淀为离线评测任务（纯函数、可离线测试）：
 * - 输入来自质量诊断里的问题运行与原始消息上下文；
 * - 输出标准 RealEvalTaskDefinition 兼容结构（含夹具、判分项、轨迹预算），并写入本地 Dataset 表；
 * - 判分项先用确定性“非空回答”兜底，后续可人工补 rubric；不编造不存在的文件校验。
 */
import type { RealEvalCheck, RealEvalTaskDefinition } from '../../shared/agent-real-eval'
import type {
  AgentQualityLabel,
  AgentQualityMetrics
} from '../../shared/agent-quality'
import { AGENT_QUALITY_RULES } from '../../shared/agent-quality'

/** 沉淀离线任务的输入。 */
export interface IssueDatasetTaskInput {
  /** 来源助手消息 ID */
  messageId: string
  /** 来源会话 ID */
  conversationId: string
  /** 来源 Trace ID */
  traceId: string
  /** 原始用户任务提示词 */
  prompt: string
  /** 原助手回答正文 */
  response: string
  /** 质量归因标签 */
  labels: AgentQualityLabel[]
  /** 运行指标 */
  metrics: AgentQualityMetrics
  /** 原运行时间 ISO */
  createdAt: string
}

/** 生成的任务载荷（视图与任务 JSON 共用）。 */
export interface BuiltIssueDatasetTask {
  /** 稳定任务 ID */
  id: string
  /** 可读任务名 */
  name: string
  /** 原始提示词 */
  prompt: string
  /** 标签中文名 */
  labelNames: string[]
  /** 标准任务定义 JSON 字符串 */
  taskJson: string
}

/** 生成失败运行复现任务：Prompt 复用原提问，判分项保证有非空回答，轨迹预算放宽到原运行两倍以上。 */
export function buildIssueDatasetTask(input: IssueDatasetTaskInput): BuiltIssueDatasetTask {
  // 用消息 ID 生成稳定且安全的短 ID
  const safeSuffix = String(input.messageId).replace(/[^a-zA-Z0-9]/g, '').slice(0, 12) || 'unknown'
  // 任务 ID
  const id = `issue-${safeSuffix}`
  // 标签中文名列表
  const labelNames = input.labels.map((label) => label.label)
  // 任务名称：优先用标签概括
  const name = `线上问题复现：${labelNames.length > 0 ? labelNames.slice(0, 3).join('、') : '异常运行'}`
  // 原始提示词兜底
  const prompt = input.prompt.trim() || '请复现并正确处理上一次用户请求。'
  // 确定性判分项：必须给出非空最终回答
  const checks: RealEvalCheck[] = [
    {
      type: 'output_contains',
      regex: '\\S',
      label: '必须给出非空最终回答'
    }
  ]
  // 轨迹约束：在原运行基础上留足余量，避免复现任务必挂
  const trajectory = {
    maxToolCalls: Math.max(12, input.metrics.toolCalls + 2),
    maxDurationMs: Math.max(AGENT_QUALITY_RULES.slowRunMs * 2, input.metrics.durationMs * 2),
    maxTokens: Math.max(AGENT_QUALITY_RULES.highTokenCount * 2, input.metrics.totalTokens * 2)
  }
  // 标准任务定义（夹具与参考解补最小占位，满足离线评测任务结构）
  const task: RealEvalTaskDefinition = {
    id,
    name,
    category: 'failure_recovery',
    difficulty: 'medium',
    description: `由线上问题消息 ${input.messageId} 沉淀（会话 ${input.conversationId}，Trace ${input.traceId || '无'}，时间 ${input.createdAt}）。归因：${
      input.labels.map((label) => label.label).join('、') || '未标记'
    }。原始指标：耗时 ${input.metrics.durationMs}ms、工具 ${input.metrics.toolCalls} 次（失败 ${input.metrics.failedToolCalls}）、Token ${input.metrics.totalTokens}。`,
    prompt,
    fixtures: [
      {
        path: 'issue-context.md',
        content: [
          `# 线上问题上下文`,
          '',
          `- 质量标签：${labelNames.join('、') || '无'}`,
          `- 原回答摘要：${input.response.slice(0, 500) || '（空）'}`
        ].join('\n')
      }
    ],
    checks,
    trajectory,
    oracleFiles: [
      {
        path: 'answer.md',
        content: '复现任务通过：给出非空且与用户任务相关的最终回答。'
      }
    ]
  }
  // 返回生成结果
  return {
    id,
    name,
    prompt,
    labelNames,
    taskJson: JSON.stringify(task)
  }
}