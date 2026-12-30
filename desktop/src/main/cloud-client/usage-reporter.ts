export interface UsageReport {
  model?: string
  promptTokens?: number
  completionTokens?: number
  toolName?: string
  latencyMs?: number
  idempotencyKey: string
  occurredAt: string
}

/**
 * 阶段 4 实现：本地用量队列 + 幂等补报。
 * 断网时写 SQLite，联网后按 idempotencyKey 上报云端。
 */
export class UsageReporter {
  private readonly queue: UsageReport[] = []

  enqueue(report: UsageReport): void {
    this.queue.push(report)
  }

  pending(): UsageReport[] {
    return [...this.queue]
  }
}