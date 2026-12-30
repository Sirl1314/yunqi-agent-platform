/**
 * 长期记忆内置工具（阶段 7 通用 Agent 增强；阶段 17B 记忆系统化升级）：
 * - memory_save：按当前作用域保存长期事实/偏好，自动去重合并、冲突替代并记录来源会话；
 * - memory_search：语义召回当前账号可见的账号级 + 当前项目级记忆，并记录使用次数；
 * - memory_forget：删除某条记忆（写入审计，用户明确要求忘记时使用）。
 * 读写全部绑定当前登录租户 + 用户，项目会话额外绑定当前项目。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { ToolDefinition } from '../tool-registry'
import type { MemoryScope } from '../../local-db/repositories/memories'
import { addMemoryDetailed, deleteMemory, searchMemories } from '../../local-db/repositories/memories'
// 阶段 32：记录本次会话由工具保存/检索到的记忆引用，供对话摘要面板聚合
import { recordConversationMemoryRefs } from '../../local-db/repositories/conversation-overview'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'

/** 记忆工具名集合（计划模式过滤、提示词说明共用）。 */
export const MEMORY_TOOL_NAMES = new Set(['memory_save', 'memory_search', 'memory_forget'])

/** 创建记忆工具时的可选上下文。 */
export interface MemoryToolOptions {
  // 当前会话 ID，用于记录记忆来源
  conversationId?: string
}

/** 为当前账号创建长期记忆工具列表。 */
export function createMemoryTools(db: DatabaseSync, scope: MemoryScope, options: MemoryToolOptions = {}): ToolDefinition[] {
  // 保存记忆工具
  const saveTool: ToolDefinition = {
    name: 'memory_save',
    description:
      '保存一条长期记忆，供以后跨会话使用。只在用户明确要求「记住」「以后都这样」「别忘了」某件事，或用户确认的长期偏好、稳定背景信息时调用；不要保存一次性任务细节、临时文件路径、密钥、密码或未确认的推测。项目会话默认保存为项目级记忆，普通会话保存为账号级记忆；scope=account 可强制保存为账号级。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '要记住的事实或偏好，用一句完整中文表述（最多 1000 字）' },
        tags: {
          type: 'array',
          description: '可选标签，最多 8 个，每个不超过 20 字',
          items: { type: 'string' }
        },
        scope: {
          type: 'string',
          enum: ['auto', 'account', 'project'],
          description: '作用域：auto 按当前会话自动决定（项目会话=项目级，普通会话=账号级）；account 强制账号级；project 强制项目级'
        },
        confidence: { type: 'number', description: '置信度 0~1，默认 0.8；用户明确确认可用 0.9~1.0，推测性信息用 0.5~0.7' },
        importance: { type: 'number', description: '重要度 0~1，默认 0.5；核心长期约束可设为 0.8~1.0' }
      },
      required: ['content'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      try {
        // 读取作用域选项
        const requestedScope = typeof data.scope === 'string' ? data.scope : 'auto'
        // 当前会话所属项目
        const conversationProjectId = String(scope.projectId ?? '').trim()
        // 计算写入项目 ID：account 强制账号级；project 需要当前项目；auto 按会话决定
        let targetProjectId = conversationProjectId
        // 强制账号级
        if (requestedScope === 'account') targetProjectId = ''
        // 强制项目级但没有项目时返回可读错误
        if (requestedScope === 'project' && !conversationProjectId) {
          return { ok: false, error: '当前会话没有绑定项目，无法保存项目级记忆；请使用账号级或先绑定项目' }
        }
        // 解析置信度与重要度（NaN 交给仓储使用默认值）
        const confidence = data.confidence === undefined ? 0.8 : Number(data.confidence)
        // 重要度
        const importance = data.importance === undefined ? 0.5 : Number(data.importance)
        // 写入当前作用域记忆
        const result = addMemoryDetailed(db, scope, {
          content: String(data.content ?? ''),
          tags: Array.isArray(data.tags) ? data.tags.map((tag) => String(tag)) : [],
          projectId: targetProjectId,
          sourceKind: 'tool',
          sourceConversationId: options.conversationId ?? '',
          confidence,
          importance
        })
        // 按动作生成可读结果
        const message =
          result.action === 'superseded'
            ? `记忆已保存，并替代了 ${result.supersededIds.length} 条冲突的旧记忆`
            : result.action === 'updated'
              ? '记忆已保存，并合并到已有的近重复记忆'
              : result.action === 'duplicate'
                ? '记忆已存在，直接复用已有记录'
                : '记忆已保存'
        // 阶段 32：保存成功后记录本会话保存过的记忆引用
        try {
          // 有会话上下文才记录
          if (options.conversationId) {
            // 写入引用（source=save）
            recordConversationMemoryRefs(db, scope, options.conversationId, [result.item.id], 'save')
          }
        } catch {
          // 引用记录失败不影响保存结果
        }
        // 返回保存结果
        return { ok: true, item: result.item, action: result.action, message }
      } catch (error) {
        // 参数或写入失败转可读错误
        return { ok: false, error: error instanceof Error ? error.message : '保存记忆失败' }
      }
    }
  }

  // 搜索记忆工具
  const searchTool: ToolDefinition = {
    name: 'memory_search',
    description:
      '按语义检索当前用户的长期记忆（自动合并账号级与当前项目级记忆）；关键词为空时返回最近/最强的若干条记忆。回答涉及用户以前偏好、项目约定或历史事实时先调用本工具确认。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要检索的主题或关键字，中文即可；留空返回最近记忆' },
        limit: {
          type: 'integer',
          description: `最多返回条数，默认 ${AGENT_RUNTIME_LIMITS.memorySearchDefaultLimit}，范围 1~${AGENT_RUNTIME_LIMITS.memorySearchMaxLimit}`
        }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      try {
        // 条数默认值
        const rawLimit = Number(data.limit)
        // 非法数字走默认值
        const limit = Number.isFinite(rawLimit)
          ? Math.max(1, Math.min(AGENT_RUNTIME_LIMITS.memorySearchMaxLimit, Math.floor(rawLimit)))
          : AGENT_RUNTIME_LIMITS.memorySearchDefaultLimit
        // 语义检索当前作用域记忆（内部会记录访问统计）
        const items = await searchMemories(db, scope, String(data.query ?? ''), limit)
        // 阶段 32：记录本会话通过工具检索到的记忆引用
        try {
          // 有会话上下文且检索有结果才记录
          if (options.conversationId && items.length > 0) {
            // 写入引用（source=search）
            recordConversationMemoryRefs(
              db,
              scope,
              options.conversationId,
              items.map((item) => item.id),
              'search'
            )
          }
        } catch {
          // 引用记录失败不影响检索结果
        }
        // 返回结果
        return { ok: true, items, total: items.length }
      } catch (error) {
        // 查询失败转可读错误
        return { ok: false, error: error instanceof Error ? error.message : '搜索记忆失败' }
      }
    }
  }

  // 删除记忆工具
  const forgetTool: ToolDefinition = {
    name: 'memory_forget',
    description: '删除当前用户的一条长期记忆。只有用户明确要求忘记某件事，或某条记忆已确认过时时调用；需要先通过 memory_search 拿到记忆 id。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '要删除的记忆 id（来自 memory_search）' }
      },
      required: ['id'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 删除并拿到是否成功（仓储内部写审计）
      const deleted = deleteMemory(db, scope, String(data.id ?? ''))
      // 返回结果
      return deleted ? { ok: true, message: '记忆已删除' } : { ok: false, error: '记忆不存在或无权删除' }
    }
  }

  // 返回三个工具
  return [saveTool, searchTool, forgetTool]
}