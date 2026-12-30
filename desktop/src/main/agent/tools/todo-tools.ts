/**
 * Todo/Plan 内置工具定义（阶段 5E）：
 * - 所有工具都是 Agent Harness 内部能力，不是外部 MCP 服务；
 * - 每次执行都通过 createTodoService 强制按当前登录租户 + 用户 + 会话隔离；
 * - 简单任务（3~5 步内可完成）由工具描述与系统提示明确要求跳过，禁止单步计划。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { ToolDefinition } from '../tool-registry'
import type { TodoScope } from '../../local-db/repositories/todo-items'
import { createTodoService } from '../todo/service'

/** 为当前会话创建 Todo/Plan 工具列表。 */
export function createTodoTools(db: DatabaseSync, scope: TodoScope): ToolDefinition[] {
  // 创建绑定当前会话作用域的服务实例
  const service = createTodoService(db, scope)

  // 创建任务计划：批量新增步骤，进入 Plan 阶段等待确认
  const todoCreateTool: ToolDefinition = {
    name: 'todo_create',
    description:
      '为当前复杂任务创建一份持久化待办计划（至少 2 项、最多 12 项），创建后进入 Plan 阶段等待用户确认。只在任务确实复杂——预计超过 5 步、跨多个阶段或多个工具、有先后依赖、耗时长、用户一次提多个目标或明确要求列计划——时使用；3~5 步内可完成的简单任务、单步查询或一次工具调用能解决的问题禁止创建计划，也不要生成单步计划。需求不明确时先用文字提出澄清问题，不要直接创建计划。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: '按执行顺序排列的中文步骤列表（2~12 项，每项一句话说明要做什么）',
          minItems: 2,
          maxItems: 12,
          items: { type: 'string' }
        },
        explanation: {
          type: 'string',
          description: '为什么需要这份计划，中文一句话（可选）'
        }
      },
      required: ['steps'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 交给服务层校验与持久化
      return service.create(data.steps, data.explanation)
    }
  }

  // 更新待办项：修改步骤描述或 pending/in_progress 状态
  const todoUpdateTool: ToolDefinition = {
    name: 'todo_update',
    description:
      '更新当前会话某条待办项的描述或状态（只能设为 pending 或 in_progress）。开始执行某项前把它设为 in_progress；同一时间最多只能有一个 in_progress。完成待办项不要用本工具，必须调用 todo_complete 并填写完成说明。当前处于 Plan 阶段时不能设置 in_progress，需等待用户确认计划并切换到 Execute 阶段。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '待办项 id（来自 todo_create / todo_list 返回）' },
        step: { type: 'string', description: '新的中文步骤描述（可选）' },
        status: {
          type: 'string',
          enum: ['pending', 'in_progress'],
          description: '新状态：pending 待处理 / in_progress 进行中（可选）'
        }
      },
      required: ['id'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 交给服务层校验与更新
      return service.update(data.id, { step: data.step, status: data.status })
    }
  }

  // 完成待办项：必须填写完成说明
  const todoCompleteTool: ToolDefinition = {
    name: 'todo_complete',
    description:
      '把某条待办项标记为已完成，必须填写完成说明或理由 note（做了什么、结果或关键依据）。只有处于 Execute 阶段才能完成待办项；Plan 阶段不能完成，需先等待用户确认并调用 todo_set_phase 切换到 execute。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '待办项 id' },
        note: {
          type: 'string',
          description: '完成说明或理由，必填，说明完成了什么以及结果/依据'
        }
      },
      required: ['id', 'note'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 交给服务层校验完成说明与阶段
      return service.complete(data.id, data.note)
    }
  }

  // 移除待办项
  const todoRemoveTool: ToolDefinition = {
    name: 'todo_remove',
    description:
      '移除当前会话中的某条待办项（计划调整、误创建或不再需要时使用）。移除记录会进入工具调用审计；如果移除后清单为空，计划阶段会同步清空。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '待办项 id' },
        reason: { type: 'string', description: '移除原因（可选，中文一句话）' }
      },
      required: ['id'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 交给服务层删除与返回剩余计划
      return service.remove(data.id, data.reason)
    }
  }

  // 查询待办项：未完成或全部
  const todoListTool: ToolDefinition = {
    name: 'todo_list',
    description:
      '查询当前会话的待办清单。scope="unfinished"（默认）只返回未完成项，可用于中断恢复后继续执行；scope="all" 返回全部项（含已完成及完成说明）。只读操作，不修改清单。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['unfinished', 'all'],
          description: '查询范围：unfinished 未完成（默认） / all 全部'
        }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 交给服务层查询
      return service.list(data.scope)
    }
  }

  // 切换 Plan / Execute 阶段
  const todoSetPhaseTool: ToolDefinition = {
    name: 'todo_set_phase',
    description:
      '切换当前会话计划阶段：plan 规划中（等待用户确认）、execute 执行中。调用 todo_create 后默认处于 plan，必须先把计划展示给用户并等待用户明确确认，才能调用本工具切换到 execute；用户要求修改计划时可切回 plan。没有待办项或没有未完成项时不能切到 execute。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        phase: {
          type: 'string',
          enum: ['plan', 'execute'],
          description: '目标阶段：plan 规划中 / execute 执行中'
        }
      },
      required: ['phase'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 交给服务层切换阶段
      return service.setPhase(data.phase)
    }
  }

  // 任务级重规划：原子替换未完成步骤，保留已完成历史并回到 Plan 阶段等待确认
  const todoReplanTool: ToolDefinition = {
    name: 'todo_replan',
    description:
      '任务级重规划：当执行中遇到失败、新信息或用户要求调整方向时，用新的步骤清单原子替换当前所有未完成待办项（已完成项保留为历史），并把计划阶段切回 plan 等待用户确认。不要用它替代简单更新；仅需修改单项时用 todo_update / todo_remove。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          items: { type: 'string' },
          description: '新的完整未完成步骤清单，至少 2 项，每项不超过 120 字'
        },
        explanation: {
          type: 'string',
          description: '可选，说明为什么需要重新规划（展示给用户）'
        }
      },
      required: ['steps'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // 交给服务层重规划
      return service.replan(data.steps, data.explanation)
    }
  }

  // 返回全部待办工具
  return [
    todoCreateTool,
    todoUpdateTool,
    todoCompleteTool,
    todoRemoveTool,
    todoReplanTool,
    todoListTool,
    todoSetPhaseTool
  ]
}