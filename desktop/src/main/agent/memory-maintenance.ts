/**
 * 长期记忆自动维护（阶段 14C；阶段 17B 记忆系统化升级）：
 * - 成功对话结束后，仅在用户明确表达长期偏好/要求记住时后台触发，避免每轮都额外耗 token；
 * - 用当前模型从最近一轮对话提取可复用记忆，与已有记忆做去重/近重复过滤；
 * - 支持新增与原地更新（保留创建时间/来源，冲突旧条目自动 superseded），不自动删除用户记忆；
 * - 所有写入仍按 tenant_id + user_id + project_id 隔离，单次操作上限来自 AGENT_RUNTIME_LIMITS。
 */
import type { DatabaseSync } from 'node:sqlite'
import { generateText } from 'ai'
import type { MemoryItemView } from '@shared/models'
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
import {
  addMemoryDetailed,
  deleteMemory,
  listMemories,
  updateMemory
} from '../local-db/repositories/memories'
import type { MemoryScope } from '../local-db/repositories/memories'
import { isNearDuplicateMemory, normalizeForDedupe } from '../local-db/memory-ranking'
import { createLanguageModel } from '../models/factory'
import type { ModelClientConfig } from '../models/factory'

// 保留旧导出，兼容既有测试与调用方
export { isNearDuplicateMemory, normalizeForDedupe }

/** 触发自动记忆维护的显式信号词：只有用户表达长期要求时才调用模型。 */
const MEMORY_TRIGGER_PATTERN =
  /(记住|记一下|牢记|以后都|以后请|今后|每次|默认|长期|永久|我喜欢|我不喜欢|我的偏好|我的习惯|偏好是|习惯是|不要再提醒|下次记得)/i

/** 模型返回的维护操作结构。 */
interface MemoryMaintenancePlan {
  // 需要新增的记忆
  add?: Array<{ content?: unknown; tags?: unknown }>
  // 需要更新的已有记忆（按 ID 原地更新）
  update?: Array<{ id?: unknown; content?: unknown; tags?: unknown }>
  // 需要删除的已过时/被用户否定的记忆（按 ID 删除，主流程写入审计）
  delete?: Array<{ id?: unknown; reason?: unknown }>
}

/** 维护执行结果。 */
export interface MemoryMaintenanceResult {
  // 是否触发并执行
  ran: boolean
  // 新增条数
  added: number
  // 更新条数
  updated: number
  // 删除条数（修复：支持 DELETE 操作，对齐 Mem0 ADD/UPDATE/DELETE）
  deleted: number
  // 被去重/无效而跳过的条数
  skipped: number
}

/** 自动记忆抽取触发上下文。 */
export interface MemoryTriggerContext {
  // 当前会话累计用户消息轮次（用于固定间隔自动抽取，非关键词轮也能沉淀长期记忆）
  userTurnCount?: number
}

/** 判断本轮对话是否值得触发自动记忆维护。 */
export function shouldTriggerMemoryMaintenance(userText: string, context: MemoryTriggerContext = {}): boolean {
  // 去掉首尾空白
  const text = (userText || '').trim()
  // 太短的消息不触发
  if (text.length < 8) return false
  // 必须包含明确长期偏好/记住类表达
  if (MEMORY_TRIGGER_PATTERN.test(text)) return true
  // 修复：普通对话不再完全靠关键词——按最近用户消息轮次每 N 轮自动抽取一次（对齐 Mem0 事后自动提取）
  const everyTurns = AGENT_RUNTIME_LIMITS.memoryAutoExtractEveryTurns
  // 轮次取非负整数
  const turns = Math.max(0, Math.floor(Number(context.userTurnCount ?? 0)))
  // 达到固定间隔且用户消息有足够内容才触发，避免寒暄触发
  if (everyTurns > 0 && turns > 0 && turns % everyTurns === 0 && text.length >= AGENT_RUNTIME_LIMITS.memoryAutoExtractMinUserChars) {
    return true
  }
  // 其余普通任务消息不触发
  return false
}

/** 从模型输出中抽取 JSON 对象（容忍 ```json 代码块和前后说明文字）。 */
export function parseMaintenanceJson(raw: string): MemoryMaintenancePlan {
  // 去空白
  const text = (raw || '').trim()
  // 优先直接解析
  try {
    // 解析并返回对象
    const direct = JSON.parse(text)
    // 只接受对象
    return direct && typeof direct === 'object' ? (direct as MemoryMaintenancePlan) : {}
  } catch {
    // 继续尝试从代码块/花括号中截取
  }
  // 去掉 markdown 代码围栏
  const fenced = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  // 再次尝试解析
  try {
    // 解析并返回对象
    const parsed = JSON.parse(fenced)
    // 只接受对象
    return parsed && typeof parsed === 'object' ? (parsed as MemoryMaintenancePlan) : {}
  } catch {
    // 截取第一个 { 到最后一个 } 之间的内容
  }
  // 找首尾花括号
  const start = text.indexOf('{')
  // 找最后一个花括号
  const end = text.lastIndexOf('}')
  // 找到后尝试解析
  if (start >= 0 && end > start) {
    try {
      // 解析截取内容
      const parsed = JSON.parse(text.slice(start, end + 1))
      // 只接受对象
      return parsed && typeof parsed === 'object' ? (parsed as MemoryMaintenancePlan) : {}
    } catch {
      // 解析失败返回空计划
    }
  }
  // 无法解析按空计划处理
  return {}
}

/** 从任意值读取字符串标签数组。 */
function readTags(value: unknown): string[] {
  // 非数组返回空
  if (!Array.isArray(value)) return []
  // 只保留字符串并限制数量
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, AGENT_RUNTIME_LIMITS.memoryMaxTags)
}

/**
 * 对当前账号长期记忆做一次自动维护（模型提取 + 去重 + 原地更新 + 冲突替代）。
 * @param generate 传入提示词返回模型原始文本的生成函数，测试可注入假实现。
 */
export async function maintainMemories(options: {
  // 当前租户本地库
  db: DatabaseSync
  // 当前账号作用域（可带 projectId 表示当前项目）
  scope: MemoryScope
  // 本轮用户输入
  userText: string
  // 本轮助手回复
  assistantText: string
  // 来源会话 ID
  conversationId?: string
  // 修复：当前会话用户消息轮次，用于固定间隔自动抽取（未传时仅关键词触发，兼容旧调用与测试）
  userTurnCount?: number
  // 模型文本生成函数
  generate: (prompt: string) => Promise<string>
}): Promise<MemoryMaintenanceResult> {
  // 默认结果（修复：新增 deleted 统计）
  const result: MemoryMaintenanceResult = { ran: false, added: 0, updated: 0, deleted: 0, skipped: 0 }
  // 不满足触发条件直接返回
  if (!shouldTriggerMemoryMaintenance(options.userText, { userTurnCount: options.userTurnCount })) return result
  // 标记已触发
  result.ran = true
  // 读取最近活跃记忆（含账号级与当前项目级）
  const existing = listMemories(options.db, options.scope, AGENT_RUNTIME_LIMITS.memoryMaxActivePerScope)
  // 已有记忆列表文本（带 ID，供模型决定更新）
  const existingText = existing.length
    ? existing
        .map(
          (item) =>
            `- [${item.id}]${item.projectId ? '[项目级]' : '[账号级]'} ${item.content}${item.tags.length ? `（标签：${item.tags.join('、')}）` : ''}`
        )
        .join('\n')
    : '（暂无已有记忆）'
  // 单次操作上限
  const maxOps = AGENT_RUNTIME_LIMITS.memoryAutoMaxOps
  // 单条最大字符数
  const maxChars = AGENT_RUNTIME_LIMITS.memoryAutoMaxChars
  // 组装提取提示词
  const prompt = [
    '你是长期记忆维护器。请从本轮对话中提取未来会复用的稳定事实、用户偏好、项目约束、决定或默认规则（参考 Mem0 的自动记忆提取思路）。',
    '要求：',
    '1. 只提取稳定且未来可复用的信息：用户偏好、长期约束、项目/业务背景、已确认的决定；不要保存一次性任务细节、临时文件路径、模型猜测或寒暄。',
    '2. 每条不超过 120 字，写成独立可理解的事实，例如“用户偏好回复用中文短句”。',
    '3. 若已有记忆表达同一事实，不要重复新增；若是同一事实被用户更新，使用 update 并给出已有记忆 ID；与旧事实矛盾的新要求同样用 update 覆盖旧条目。',
    '4. 若已有记忆被用户明确否定或确认过时，使用 delete 并给出已有记忆 ID 与简短原因；不确定时不要删除。',
    `5. 最多返回 ${maxOps} 条操作；没有可保存内容返回 {"add":[],"update":[],"delete":[]}。`,
    '6. 只输出 JSON，不要 Markdown 代码块：{"add":[{"content":"...","tags":["偏好"]}],"update":[{"id":"已有ID","content":"...","tags":["偏好"]}],"delete":[{"id":"已有ID","reason":"..."}]}',
    '',
    '已有长期记忆：',
    existingText,
    '',
    '用户本轮消息：',
    options.userText.slice(0, 3000),
    '',
    '助手本轮回复（仅供参考，不要从助手猜测用户偏好）：',
    options.assistantText.slice(0, 1200)
  ].join('\n')
  // 调用模型提取
  let raw = ''
  try {
    // 生成 JSON 计划
    raw = await options.generate(prompt)
  } catch {
    // 模型失败不重试也不影响主对话
    return result
  }
  // 解析 JSON 计划
  const plan = parseMaintenanceJson(raw)
  // 现有记忆快照（用于校验 update ID）
  const memoryById = new Map<string, MemoryItemView>(existing.map((item) => [item.id, item]))
  // 维护后的有效记忆正文集合（用于同批去重）
  const knownContents: string[] = existing.map((item) => item.content)
  // 修复：先处理删除操作（被用户明确否定或确认过时的记忆），校验 ID 存在后调用仓储删除并写审计
  for (const item of (Array.isArray(plan.delete) ? plan.delete : []).slice(0, maxOps)) {
    // 读取待删 ID
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    // 读取删除原因（仅用于统计与审计文案，不直接落库）
    const reason = typeof item.reason === 'string' && item.reason.trim() ? item.reason.trim().slice(0, 120) : '自动记忆维护判定已过时'
    // ID 不存在或不在当前可见记忆内则跳过，避免越权删除
    if (!id || !memoryById.has(id)) {
      result.skipped += 1
      continue
    }
    // 记录旧正文用于同步去重集合
    const oldContent = memoryById.get(id)!.content
    // 调用仓储删除（写入审计）
    const deleted = deleteMemory(options.db, options.scope, id)
    // 删除成功则同步清理
    if (deleted) {
      // 从已知正文中移除，避免同批 add 再次写入同义记忆
      const index = knownContents.indexOf(oldContent)
      // 找到则移除
      if (index >= 0) knownContents.splice(index, 1)
      // 从 ID 映射中移除，防止后续 update 命中已删记录
      memoryById.delete(id)
      // 记录删除数量
      result.deleted += 1
    } else {
      // 未删除成功计入跳过
      result.skipped += 1
    }
  }
  // 先处理更新：校验 ID 存在且新内容非空
  for (const item of (Array.isArray(plan.update) ? plan.update : []).slice(0, maxOps)) {
    // 读取旧 ID
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    // 读取新正文
    const content = typeof item.content === 'string' ? item.content.trim().slice(0, maxChars) : ''
    // ID 不存在或内容为空则跳过
    if (!id || !content || !memoryById.has(id)) {
      result.skipped += 1
      continue
    }
    // 旧记忆正文
    const oldContent = memoryById.get(id)!.content
    // 新旧内容相同则跳过
    if (normalizeForDedupe(oldContent) === normalizeForDedupe(content)) {
      result.skipped += 1
      continue
    }
    // 若新内容与其它已有记忆重复则跳过更新
    if (knownContents.some((known) => known !== oldContent && isNearDuplicateMemory(known, content))) {
      result.skipped += 1
      continue
    }
    // 原地更新（保留创建时间/来源，冲突旧条目自动 superseded 并写审计）
    const updated = updateMemory(options.db, options.scope, id, {
      content,
      tags: readTags(item.tags),
      sourceKind: 'auto',
      sourceConversationId: options.conversationId ?? '',
      reason: '自动记忆维护'
    })
    // 更新成功则同步本地去重集合
    if (updated) {
      // 查找旧正文位置
      const index = knownContents.indexOf(oldContent)
      // 替换正文
      if (index >= 0) knownContents[index] = content
      // 记录更新数量
      result.updated += 1
    } else {
      // 未找到则跳过
      result.skipped += 1
    }
  }
  // 再处理新增
  for (const item of (Array.isArray(plan.add) ? plan.add : []).slice(0, maxOps)) {
    // 读取正文
    const content = typeof item.content === 'string' ? item.content.trim().slice(0, maxChars) : ''
    // 空内容跳过
    if (!content) {
      result.skipped += 1
      continue
    }
    // 与已有或同批内容近重复则跳过
    if (knownContents.some((known) => isNearDuplicateMemory(known, content))) {
      result.skipped += 1
      continue
    }
    // 写入新记忆（仓储内部自动做同作用域冲突替代/容量归档与审计）
    const added = addMemoryDetailed(options.db, options.scope, {
      content,
      tags: readTags(item.tags),
      sourceKind: 'auto',
      sourceConversationId: options.conversationId ?? '',
      confidence: 0.85,
      importance: 0.5,
      reason: '自动记忆维护'
    })
    // 加入去重集合
    knownContents.push(added.item.content)
    // 记录新增数量（含冲突替代产生的新记忆）
    result.added += 1
  }
  // 返回维护统计
  return result
}

/** 使用当前模型配置创建自动维护生成函数（带超时与取消）。 */
export async function generateMemoryMaintenance(
  modelConfig: ModelClientConfig,
  prompt: string,
  parentSignal?: AbortSignal
): Promise<string> {
  // 构造独立超时控制器
  const controller = new AbortController()
  // 超时定时器使用集中配置
  const timer = setTimeout(() => controller.abort(), AGENT_RUNTIME_LIMITS.memoryAutoTimeoutMs)
  // 主流程取消时同步取消
  const onAbort = (): void => controller.abort()
  // 绑定取消监听
  parentSignal?.addEventListener('abort', onAbort, { once: true })
  try {
    // 调用当前模型生成 JSON
    const result = await generateText({
      model: createLanguageModel(modelConfig),
      system: '你只输出合法 JSON，不输出 Markdown 代码块或额外解释。',
      prompt,
      maxOutputTokens: 900,
      abortSignal: controller.signal
    })
    // 返回文本
    return result.text
  } finally {
    // 清理定时器与监听
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', onAbort)
  }
}