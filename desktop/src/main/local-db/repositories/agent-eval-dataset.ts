/**
 * 阶段 42：离线评测 Dataset 与 LLM 评审运行记录仓储：
 * - 所有读写强制按 tenant_id + user_id 过滤，杜绝跨租户/跨账号读取；
 * - Dataset 任务支持同来源消息 upsert，重复点击“沉淀”不会产生脏重复；
 * - LLM 评审运行只在付费确认后写入，保存汇总与明细供回看与云端同步。
 */
import type { DatabaseSync } from 'node:sqlite'
import type {
  AgentEvalDatasetTaskView,
  AgentQualityLabel,
  AgentQualityMetrics
} from '../../../shared/agent-quality'
import type { JudgeRunSummary, JudgeRunView } from '../../../shared/agent-judge'
import type { BuiltIssueDatasetTask } from '../../agent/eval-dataset-builder'

/** 数据归属作用域。 */
export interface EvalDatasetScope {
  /** 租户 ID */
  tenantId: string
  /** 账号 ID */
  userId: string
}

/** 保存沉淀任务的结果。 */
export type SaveDatasetTaskResult =
  | { ok: true; task: AgentEvalDatasetTaskView }
  | { ok: false; message: string }

/** 把数据库行映射为视图对象。 */
function mapDatasetRow(row: Record<string, unknown>): AgentEvalDatasetTaskView {
  // 解析标签数组
  let labels: string[] = []
  try {
    // 只接受字符串数组
    const parsed = JSON.parse(String(row.labels_json ?? '[]'))
    // 过滤非字符串项
    if (Array.isArray(parsed)) labels = parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    // 解析失败按空数组
    labels = []
  }
  // 返回视图
  return {
    id: String(row.id ?? ''),
    name: String(row.name ?? ''),
    source: String(row.source ?? 'issue'),
    sourceMessageId: String(row.source_message_id ?? ''),
    sourceTraceId: String(row.source_trace_id ?? ''),
    prompt: String(row.prompt ?? ''),
    labels,
    taskJson: String(row.task_json ?? '{}'),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? '')
  }
}

/** 从本地消息表读取问题运行对应的原始提问与回答上下文。 */
export function readIssueMessageContext(
  db: DatabaseSync,
  scope: EvalDatasetScope,
  messageId: string
): { ok: true; conversationId: string; prompt: string; response: string; createdAt: string } | { ok: false; message: string } {
  // 先查助手消息，限定租户与账号
  const assistant = db
    .prepare(
      `SELECT conversation_id, content, created_at FROM messages
       WHERE id = ? AND tenant_id = ? AND user_id = ? AND role = 'assistant' LIMIT 1`
    )
    .get(messageId, scope.tenantId, scope.userId) as
    | { conversation_id?: string; content?: string; created_at?: string }
    | undefined
  // 找不到助手消息直接返回错误
  if (!assistant) return { ok: false, message: '未找到对应的助手消息或无权访问' }
  // 会话 ID
  const conversationId = String(assistant.conversation_id ?? '')
  // 找该助手消息之前最近的一条用户消息作为原始提示词
  const userMessage = db
    .prepare(
      `SELECT content FROM messages
       WHERE conversation_id = ? AND tenant_id = ? AND user_id = ? AND role = 'user'
         AND (created_at < ? OR (created_at = ? AND rowid < (SELECT rowid FROM messages WHERE id = ?)))
       ORDER BY created_at DESC, rowid DESC LIMIT 1`
    )
    .get(
      conversationId,
      scope.tenantId,
      scope.userId,
      String(assistant.created_at ?? ''),
      String(assistant.created_at ?? ''),
      messageId
    ) as { content?: string } | undefined
  // 返回上下文
  return {
    ok: true,
    conversationId,
    prompt: String(userMessage?.content ?? ''),
    response: String(assistant.content ?? ''),
    createdAt: String(assistant.created_at ?? '')
  }
}

/** 保存或更新一条沉淀任务（同一来源消息幂等 upsert）。 */
export function saveDatasetTask(
  db: DatabaseSync,
  scope: EvalDatasetScope,
  input: BuiltIssueDatasetTask & {
    /** 来源子类型 */
    source: string
    /** 来源消息 ID */
    sourceMessageId: string
    /** 来源 Trace ID */
    sourceTraceId: string
  }
): SaveDatasetTaskResult {
  // 校验归属
  if (!scope.tenantId || !scope.userId) return { ok: false, message: '缺少租户或账号信息' }
  // 生成主键（同一来源消息复用已存在记录）
  const existing = db
    .prepare(
      `SELECT id FROM agent_eval_dataset_tasks WHERE tenant_id = ? AND user_id = ? AND source_message_id = ? LIMIT 1`
    )
    .get(scope.tenantId, scope.userId, input.sourceMessageId) as { id?: string } | undefined
  // 确定记录 ID
  const recordId = existing?.id || `eds_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  // 插入或更新
  db.prepare(
    `INSERT INTO agent_eval_dataset_tasks
       (id, tenant_id, user_id, name, source, source_message_id, source_trace_id, prompt, labels_json, task_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
     ON CONFLICT(tenant_id, user_id, source_message_id) DO UPDATE SET
       name = excluded.name,
       source = excluded.source,
       source_trace_id = excluded.source_trace_id,
       prompt = excluded.prompt,
       labels_json = excluded.labels_json,
       task_json = excluded.task_json,
       updated_at = datetime('now')`
  ).run(
    recordId,
    scope.tenantId,
    scope.userId,
    input.name,
    input.source,
    input.sourceMessageId,
    input.sourceTraceId,
    input.prompt,
    JSON.stringify(input.labelNames),
    input.taskJson
  )
  // 读回最新记录
  const row = db
    .prepare(
      `SELECT * FROM agent_eval_dataset_tasks WHERE tenant_id = ? AND user_id = ? AND source_message_id = ? LIMIT 1`
    )
    .get(scope.tenantId, scope.userId, input.sourceMessageId) as Record<string, unknown> | undefined
  // 兜底错误
  if (!row) return { ok: false, message: '保存任务失败' }
  // 返回视图
  return { ok: true, task: mapDatasetRow(row) }
}

/** 列出当前账号沉淀的离线 Dataset 任务（按创建时间倒序）。 */
export function listDatasetTasks(
  db: DatabaseSync,
  scope: EvalDatasetScope,
  limit = 50
): AgentEvalDatasetTaskView[] {
  // 安全限制条数
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)))
  // 查询
  const rows = db
    .prepare(
      `SELECT * FROM agent_eval_dataset_tasks WHERE tenant_id = ? AND user_id = ?
       ORDER BY created_at DESC, updated_at DESC LIMIT ?`
    )
    .all(scope.tenantId, scope.userId, safeLimit) as Array<Record<string, unknown>>
  // 映射视图
  return rows.map(mapDatasetRow)
}

/** 删除指定沉淀任务；返回是否删除成功。 */
export function deleteDatasetTask(
  db: DatabaseSync,
  scope: EvalDatasetScope,
  taskId: string
): boolean {
  // 按归属删除
  const result = db
    .prepare(`DELETE FROM agent_eval_dataset_tasks WHERE id = ? AND tenant_id = ? AND user_id = ?`)
    .run(taskId, scope.tenantId, scope.userId)
  // 受影响行数大于 0 表示删除成功
  return Number(result.changes ?? 0) > 0
}

/** 保存一次 LLM 评审运行记录。 */
export function saveJudgeRun(
  db: DatabaseSync,
  scope: EvalDatasetScope,
  input: { id: string; modelLabel: string; paid: boolean; summary: JudgeRunSummary }
): void {
  // 插入运行记录
  db.prepare(
    `INSERT INTO agent_judge_runs
       (id, tenant_id, user_id, model_label, paid, summary_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
  ).run(
    input.id,
    scope.tenantId,
    scope.userId,
    input.modelLabel,
    input.paid ? 1 : 0,
    JSON.stringify(input.summary)
  )
}

/** 列出最近 LLM 评审运行记录。 */
export function listJudgeRuns(
  db: DatabaseSync,
  scope: EvalDatasetScope,
  limit = 20
): JudgeRunView[] {
  // 安全限制条数
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)))
  // 查询
  const rows = db
    .prepare(
      `SELECT * FROM agent_judge_runs WHERE tenant_id = ? AND user_id = ?
       ORDER BY created_at DESC LIMIT ?`
    )
    .all(scope.tenantId, scope.userId, safeLimit) as Array<Record<string, unknown>>
  // 映射视图
  return rows.map((row) => {
    // 解析汇总 JSON
    let summary: JudgeRunSummary
    try {
      // 解析并兜底必需字段
      summary = JSON.parse(String(row.summary_json ?? '{}')) as JudgeRunSummary
    } catch {
      // 解析失败返回空汇总
      summary = {
        rubricVersion: '',
        total: 0,
        passed: 0,
        failed: 0,
        errors: 0,
        passRate: 0,
        averageScore: 0,
        humanLabeled: 0,
        agreementRate: 0,
        rubricAverages: {},
        results: []
      }
    }
    // 返回视图
    return {
      id: String(row.id ?? ''),
      modelLabel: String(row.model_label ?? ''),
      paid: Number(row.paid ?? 0) === 1,
      summary,
      createdAt: String(row.created_at ?? '')
    }
  })
}

/** 读取某条消息的质量指标与标签（供沉淀任务使用）。 */
export function readQualityEvaluationForMessage(
  db: DatabaseSync,
  scope: EvalDatasetScope,
  messageId: string
): { labels: AgentQualityLabel[]; metrics: AgentQualityMetrics; traceId: string } | null {
  // 查询质量评估行
  const row = db
    .prepare(
      `SELECT trace_id, labels_json, metrics_json FROM agent_quality_evaluations
       WHERE tenant_id = ? AND user_id = ? AND message_id = ? LIMIT 1`
    )
    .get(scope.tenantId, scope.userId, messageId) as
    | { trace_id?: string; labels_json?: string; metrics_json?: string }
    | undefined
  // 无记录返回 null
  if (!row) return null
  // 解析标签
  let labels: AgentQualityLabel[] = []
  try {
    // 只接受数组
    const parsed = JSON.parse(String(row.labels_json ?? '[]'))
    // 过滤对象项
    if (Array.isArray(parsed)) labels = parsed.filter((item): item is AgentQualityLabel => Boolean(item && typeof item === 'object'))
  } catch {
    // 解析失败按空
    labels = []
  }
  // 解析指标
  let metrics: AgentQualityMetrics = {
    durationMs: 0,
    toolCalls: 0,
    failedToolCalls: 0,
    toolFailureRate: 0,
    totalTokens: 0,
    compactionCount: 0,
    maxRepeatedToolCall: 0,
    failedToolNames: []
  }
  try {
    // 合并已存指标与兜底字段
    const parsed = JSON.parse(String(row.metrics_json ?? '{}'))
    // 只接受对象
    if (parsed && typeof parsed === 'object') metrics = { ...metrics, ...(parsed as AgentQualityMetrics) }
  } catch {
    // 解析失败保留兜底
  }
  // 返回上下文
  return { labels, metrics, traceId: String(row.trace_id ?? '') }
}