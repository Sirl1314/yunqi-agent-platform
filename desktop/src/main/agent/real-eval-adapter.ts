/**
 * 阶段 16E 真实模型评测适配器：
 * - 把正式 Harness（AiSdkRuntime + 工具注册表 + 权限门控 + WorkspaceSandbox）接到真实任务集上；
 * - 每条任务使用内存 SQLite、独立隔离工作区和仅安全文件/文档工具白名单；
 * - 支持检查点回调、模拟中断与断点续跑；不包含任何 Electron 依赖，可被独立 CLI 编译运行。
 */
import { DatabaseSync } from 'node:sqlite'
import type {
  RealEvalAdapterRunInput,
  RealEvalAgentAdapter,
  RealEvalAgentRunResult,
  RealEvalToolCallRecord,
  RealEvalUsageSummary
} from '../../shared/agent-real-eval'
import { REAL_EVAL_DEFAULT_TOOLS, REAL_EVAL_SYSTEM_PROMPT } from '../../shared/agent-real-eval'
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
import { DEFAULT_CONTEXT_COMPRESSION_MODE, resolveContextWindow, resolveMessageTokenBudget } from '../../shared/model-context'
import type { ReasoningEffort } from '../../shared/models'
import type { ModelClientConfig } from '../models/factory'
import { SCHEMA_SQL } from '../local-db/schema'
import { AiSdkRuntime } from './ai-sdk-runtime'
import { DefaultPermissionGate } from './permission-gate'
import { ToolRegistry } from './tool-registry'
import { createDocumentTools } from './tools/document-tools'
import { createLocalTools } from './tools/local-tools'
import { WorkspaceSandbox } from './workspace/sandbox'

/** 创建 AI SDK 真实评测适配器的选项。 */
export interface AiSdkRealEvalAdapterOptions {
  // 模型连接配置（含明文 Key，只在内存中使用）
  clientConfig: ModelClientConfig
  // 推理强度
  effort: ReasoningEffort | null
}

/** 把运行时 TokenUsage 转成报告用量结构。 */
function toUsageSummary(usage: { promptTokens: number; completionTokens: number; totalTokens: number } | undefined): RealEvalUsageSummary | undefined {
  // 缺失时返回 undefined
  if (!usage) return undefined
  // 返回纯数字结构
  return {
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens
  }
}

/** 创建一个调用真实模型与正式 Harness 的评测适配器。 */
export function createAiSdkRealEvalAdapter(options: AiSdkRealEvalAdapterOptions): RealEvalAgentAdapter {
  // 返回适配器对象
  return {
    name: 'ai-sdk-real-eval',
    async run(input: RealEvalAdapterRunInput): Promise<RealEvalAgentRunResult> {
      // 记录开始时间
      const startedAt = Date.now()
      // 任务允许使用的工具白名单
      const allowedTools = input.task.allowedTools ?? [...REAL_EVAL_DEFAULT_TOOLS]
      // 本次运行内部取消控制器（连接外层超时/取消与模拟中断）
      const controller = new AbortController()
      // 是否按评测计划模拟中断
      let interrupted = false
      // 最新检查点
      let lastCheckpoint: { step: number; messages: unknown[] } | undefined
      // 外层取消监听器
      const onOuterAbort = (): void => controller.abort()
      // 外层已经取消则立即同步
      if (input.signal.aborted) controller.abort()
      // 否则监听外层取消
      else input.signal.addEventListener('abort', onOuterAbort, { once: true })
      // 创建内存数据库承载工作区审计表
      const db = new DatabaseSync(':memory:')
      // 初始化全部表结构
      db.exec(SCHEMA_SQL)
      try {
        // 为当前任务创建独立工作区沙盒
        const sandbox = new WorkspaceSandbox({
          db,
          scope: { tenantId: 'eval-tenant', userId: 'eval-user', conversationId: `eval-${input.task.id}` },
          root: input.workspaceRoot
        })
        // 工具注册表
        const registry = new ToolRegistry()
        // 只注册白名单内的本地文件工具（不开放 shell/Python）
        for (const tool of createLocalTools({ sandbox })) {
          if (allowedTools.includes(tool.name)) registry.register(tool)
        }
        // 只注册白名单内的文档解析工具
        for (const tool of createDocumentTools({ sandbox })) {
          if (allowedTools.includes(tool.name)) registry.register(tool)
        }
        // 隔离工作区内的写操作用 allow_all，路径仍受沙盒约束
        const permissionGate = new DefaultPermissionGate({ sandbox, mode: 'allow_all', rules: [] })
        // 解析当前模型的上下文窗口
        const contextWindow = resolveContextWindow(options.clientConfig.modelId, options.clientConfig.baseUrl, null)
        // 按模型窗口计算消息预算，复用正式上下文治理策略
        const contextTokenBudget = resolveMessageTokenBudget(contextWindow, null)
        // 创建正式 AI SDK 执行器
        const runtime = new AiSdkRuntime(options.clientConfig, options.effort, {
          registry,
          permissionGate,
          maxSteps: AGENT_RUNTIME_LIMITS.maxSteps,
          modelIdleTimeoutMs: AGENT_RUNTIME_LIMITS.modelIdleTimeoutMs,
          contextTokenBudget,
          compressionMode: DEFAULT_CONTEXT_COMPRESSION_MODE,
          softTotalTimeoutMs: AGENT_RUNTIME_LIMITS.softTotalTimeoutMs,
          hardTotalTimeoutMs: AGENT_RUNTIME_LIMITS.hardTotalTimeoutMs,
          allowedTools,
          systemPrompt: REAL_EVAL_SYSTEM_PROMPT,
          workspaceRoot: input.workspaceRoot,
          // 断点续跑输入
          resumeMessages: input.resume?.messages,
          resumeStep: input.resume?.step,
          // 每轮工具调用后记录检查点；到达指定步数时模拟中断
          onCheckpoint: (state) => {
            // 更新最新检查点
            lastCheckpoint = state
            // 满足模拟中断条件时触发一次中断
            if (input.interruptAfterSteps !== undefined && !interrupted && state.step >= input.interruptAfterSteps) {
              // 标记已模拟中断
              interrupted = true
              // 中止当前循环，保留检查点等待续跑
              controller.abort()
            }
          },
          // 正常完成时清除检查点（模拟中断路径不会走到这里）
          onCheckpointClear: () => {
            // 清理检查点
            lastCheckpoint = undefined
          }
        })
        // 记录工具调用明细
        const toolCalls: RealEvalToolCallRecord[] = []
        // 累计最终回答
        let finalText = ''
        // 最终用量
        let usage: RealEvalUsageSummary | undefined
        // 运行错误
        let runError: string | undefined
        // 是否被取消
        let aborted = false
        // 启动主循环；续跑时传入检查点消息
        for await (const event of runtime.run({
          tenantId: 'eval-tenant',
          userId: 'eval-user',
          conversationId: `eval-${input.task.id}`,
          agentId: 'real-eval',
          messages: [{ role: 'user', content: input.task.prompt }],
          signal: controller.signal
        })) {
          // 文本增量拼接
          if (event.type === 'token') finalText += event.text
          // 记录工具结果（含成功与耗时）
          else if (event.type === 'tool_result') {
            toolCalls.push({ toolName: event.toolName, ok: event.ok, durationMs: event.durationMs })
          } else if (event.type === 'done') {
            // 记录取消状态
            aborted = event.aborted === true
            // 记录用量
            usage = toUsageSummary(event.usage)
          } else if (event.type === 'error') {
            // 记录错误文本
            runError = event.message
            // 错误事件也视为未正常完成
            aborted = aborted || false
          }
        }
        // 模拟中断时忽略取消产生的错误信息，由外层触发续跑
        if (interrupted) {
          // 清除错误
          runError = undefined
          // 清除取消标记
          aborted = false
        }
        // 计算步数：优先检查点累计步数
        const steps = lastCheckpoint?.step ?? (toolCalls.length > 0 ? toolCalls.length : 1)
        // 返回结果
        return {
          finalText,
          toolCalls,
          steps,
          usage,
          durationMs: Date.now() - startedAt,
          error: interrupted ? undefined : runError,
          aborted: interrupted ? false : aborted,
          interrupted,
          checkpoint: lastCheckpoint ? { step: lastCheckpoint.step, messages: lastCheckpoint.messages } : undefined
        }
      } catch (error) {
        // 捕获初始化或主循环异常
        return {
          finalText: '',
          toolCalls: [],
          steps: 0,
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
          aborted: controller.signal.aborted,
          interrupted: false
        }
      } finally {
        // 移除外层取消监听
        input.signal.removeEventListener('abort', onOuterAbort)
        // 关闭内存数据库
        try {
          db.close()
        } catch {
          // 关闭失败不影响结果返回
        }
      }
    }
  }
}