import type { AgentEvent, AgentRuntime, RunContext } from '../runtime'

/**
 * 可选适配器：Claude Agent SDK。
 * 只在需要 Claude Code 同款本地文件/终端任务时启用，不进 MVP 主链路。
 */
export class ClaudeAgentRuntime implements AgentRuntime {
  readonly name = 'claude-agent'

  async *run(_context: RunContext): AsyncIterable<AgentEvent> {
    yield {
      type: 'error',
      code: 'NOT_ENABLED',
      message: 'Claude Agent SDK 适配器为可选插件，MVP 未启用'
    }
  }
}