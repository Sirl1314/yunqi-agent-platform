/**
 * 阶段 32：对话摘要（概览）聚合器。
 * - 不调用模型、不产生额外 Token，只把同一会话已落库的数据按分区聚合：
 *   相关记忆 / 对话产物 / 对话资源 / 后台任务（后台子 Agent + 后台命令会话）/ 任务规划；
 * - 数据全部来自单一事实来源：messages、agent_runs、conversation_memory_refs、subagent_runs、todo_items、后台命令管理器；
 * - 所有查询强制 tenant_id + user_id + conversation_id 过滤，产物路径校验必须留在当前会话工作区内。
 */
import { existsSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  ChatAttachmentView,
  ConversationOverviewBackgroundShell,
  ConversationOverviewBackgroundSubagent,
  ConversationOverviewMemory,
  ConversationOverviewPlan,
  ConversationOverviewResult,
  MessageArtifactView
} from '@shared/models'
// 阶段 32：记忆引用列表（按会话聚合过的长期记忆）
import { listConversationMemoryRefs } from '../local-db/repositories/conversation-overview'
// 执行记录列表（提取 artifact 事件作为对话产物）
import { listAgentRuns } from '../local-db/repositories/agent-runs'
// 消息列表（提取用户上传附件作为对话资源）
import { listMessages } from '../local-db/repositories/conversations'
// 待办清单与计划阶段（任务规划分区）
import { getTodoPhase, listTodoRecords } from '../local-db/repositories/todo-items'
// 子 Agent 运行记录（后台任务分区）
import { listSubagentRuns } from '../local-db/repositories/subagent-runs'
import type { BackgroundShellSessionSummary } from './tools/background-shell'
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'

/** 聚合对话摘要所需的输入上下文。 */
export interface ConversationOverviewInput {
  /** 当前租户本地库连接 */
  db: DatabaseSync
  /** 当前登录租户 ID */
  tenantId: string
  /** 当前登录用户 ID */
  userId: string
  /** 当前会话 ID（调用方已校验归属） */
  conversationId: string
  /** 当前会话工作区根目录绝对路径 */
  workspaceRoot: string
  /** 当前工作区后台命令会话摘要（由调用方从 BackgroundShellManager.list 获取） */
  shellSessions: BackgroundShellSessionSummary[]
}

/** 校验相对路径是否仍位于工作区根目录内（防产物事件里出现越界路径）。 */
function resolveInsideWorkspace(workspaceRoot: string, relativePath: string): string | null {
  // 空路径直接拒绝
  if (!relativePath) return null
  // 解析工作区根目录绝对值
  const rootAbs = resolve(workspaceRoot)
  // 解析目标绝对路径
  const targetAbs = resolve(rootAbs, relativePath)
  // 目标必须等于根目录或以“根目录 + 分隔符”开头
  if (targetAbs !== rootAbs && !targetAbs.startsWith(rootAbs + sep)) return null
  // 返回合法绝对路径
  return targetAbs
}

/** 对话摘要聚合结果（失败场景由 IPC 层补 message，这里返回成功主体）。 */
export type ConversationOverviewData = Omit<ConversationOverviewResult, 'ok' | 'message'>

/** 聚合同一会话的摘要数据。 */
export function buildConversationOverview(input: ConversationOverviewInput): ConversationOverviewData {
  // 解构输入
  const { db, tenantId, userId, conversationId, workspaceRoot } = input
  // 三方作用域对象，复用给各仓储查询
  const scope = { tenantId, userId, conversationId }
  // 读取本会话消息（已校验归属；null 时按空数组处理）
  const messages = listMessages(db, tenantId, userId, conversationId) ?? []
  // 读取本会话执行记录（含 artifact / plan 事件）
  const runs = listAgentRuns(db, { tenantId, userId }, conversationId)

  // ===== 对话资源：从用户消息附件聚合，最新上传排前面并去重 =====
  const resources: ChatAttachmentView[] = []
  // 已收集的资源相对路径集合（去重）
  const seenResourcePaths = new Set<string>()
  // 倒序遍历消息，保证最新的上传在前
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    // 取当前消息附件列表
    const attachments = messages[index].attachments ?? []
    // 倒序遍历附件
    for (let ai = attachments.length - 1; ai >= 0; ai -= 1) {
      // 取单个附件
      const attachment = attachments[ai]
      // 相对路径为空或已收集过则跳过
      if (!attachment.relativePath || seenResourcePaths.has(attachment.relativePath)) continue
      // 标记已收集
      seenResourcePaths.add(attachment.relativePath)
      // 保留必要字段（原样来自消息附件视图，单一事实来源）
      resources.push({
        name: attachment.name,
        relativePath: attachment.relativePath,
        kind: attachment.kind,
        ...(attachment.size !== undefined ? { size: attachment.size } : {})
      })
    }
  }

  // ===== 对话产物：从执行记录 artifact 事件聚合，最新生成排前面、去重且校验文件存在 =====
  const artifacts: MessageArtifactView[] = []
  // 已收集的产物相对路径集合（去重）
  const seenArtifactPaths = new Set<string>()
  // 倒序遍历执行记录（最新一轮在前）
  for (let runIndex = runs.length - 1; runIndex >= 0; runIndex -= 1) {
    // 取当前运行的事件流
    const events = runs[runIndex].events ?? []
    // 倒序遍历事件（同一轮内后面的 artifact 事件更新）
    for (let eventIndex = events.length - 1; eventIndex >= 0; eventIndex -= 1) {
      // 取单个事件
      const event = events[eventIndex]
      // 只处理产物事件
      if (event.type !== 'artifact') continue
      // 倒序遍历产物项
      for (let itemIndex = event.items.length - 1; itemIndex >= 0; itemIndex -= 1) {
        // 取单个产物引用
        const item = event.items[itemIndex]
        // 相对路径为空或已收集过则跳过
        if (!item.relativePath || seenArtifactPaths.has(item.relativePath)) continue
        // 解析路径并校验仍在工作区内
        const targetAbs = resolveInsideWorkspace(workspaceRoot, item.relativePath)
        // 越界路径跳过
        if (!targetAbs) continue
        // 文件已被删除或移动时不展示，保持面板与实际工作区一致
        if (!existsSync(targetAbs)) continue
        // 标记已收集
        seenArtifactPaths.add(item.relativePath)
        // 保留产物展示字段
        artifacts.push({
          relativePath: item.relativePath,
          name: item.name,
          kind: item.kind,
          ...(item.size !== undefined ? { size: item.size } : {}),
          ...(item.source !== undefined ? { source: item.source } : {})
        })
      }
    }
  }

  // ===== 相关记忆：本次会话提示词召回 / 工具检索 / 工具保存过的长期记忆 =====
  const memories: ConversationOverviewMemory[] = listConversationMemoryRefs(db, scope)

  // ===== 后台任务：后台子 Agent 运行记录（按创建时间倒序，条数走集中配置上限） =====
  const backgroundSubagents: ConversationOverviewBackgroundSubagent[] = listSubagentRuns(db, scope, {
    limit: AGENT_RUNTIME_LIMITS.conversationOverviewBackgroundSubagentLimit
  })
    // 只保留后台运行模式
    .filter((item) => item.runMode === 'background')
    // 转成面板视图
    .map((item) => ({
      runId: item.id,
      agent: item.agent,
      task: item.taskSummary,
      status: item.status,
      // 只有已结束的任务才展示结论，运行中不剧透中间结果
      result: item.status === 'completed' || item.status === 'failed' ? item.result : '',
      createdAt: item.createdAt
    }))

  // ===== 后台任务：当前工作区后台命令会话 =====
  const backgroundShells: ConversationOverviewBackgroundShell[] = input.shellSessions.map((item) => ({
    sessionId: item.sessionId,
    command: item.command,
    relativeCwd: item.relativeCwd,
    status: item.status,
    backend: item.backend,
    startedAt: item.startedAt,
    exitCode: item.exitCode
  }))

  // ===== 任务规划：最近一次待办清单与计划阶段（只读展示） =====
  const todoRecords = listTodoRecords(db, scope)
  // 读取计划阶段
  const phase = getTodoPhase(db, scope)
  // 有待办或计划阶段时组装计划分区，否则为 null
  const plan: ConversationOverviewPlan | null =
    todoRecords.length > 0 || phase !== null
      ? {
          phase,
          items: todoRecords.map((item) => ({
            id: item.id,
            step: item.step,
            status: item.status,
            note: item.note
          }))
        }
      : null

  // 返回聚合结果
  return {
    conversationId,
    memories,
    artifacts,
    resources,
    backgroundSubagents,
    backgroundShells,
    plan
  }
}