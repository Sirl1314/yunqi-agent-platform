/**
 * Agent 工作模式（阶段 7 通用 Agent 增强）：
 * - craft：执行模式，全部工具可用；
 * - plan：规划模式，只保留只读工具与计划类 Todo 工具；
 * - ask：问答模式，不暴露任何工具，纯文本回答。
 */
import type { AgentMode } from '@shared/models'
import { ToolRegistry } from './tool-registry'
import type { ToolDefinition } from './tool-registry'

/** 三种模式的中文说明，注入系统提示词。 */
export const AGENT_MODE_GUIDES: Record<AgentMode, string> = {
  craft: '当前是执行模式：可以按需调用本地、Skill、MCP 与子 Agent 工具完成任务。',
  plan: '当前是规划模式：只能使用只读工具和待办计划工具做调研与规划，禁止写入、编辑、删除文件，禁止执行命令或调用有副作用的 MCP 工具。请输出清晰计划并等待用户确认，不要假装已执行。',
  ask: '当前是问答模式：不要调用任何工具，直接基于已有知识、当前上下文和用户提供的信息回答。'
}

/** 规划模式允许的只读本地/内置工具名。 */
const PLAN_READONLY_TOOLS = new Set([
  'file_read',
  // 阶段 19A：规划模式允许只读检索工作区文件
  'file_glob',
  'file_grep',
  // 阶段 19A：规划模式允许抓取公网页面阅读资料（按需模式仍需用户确认）
  'web_fetch',
  // 阶段 19C：图片查看为只读工作区检查，规划模式允许使用
  'image_view',
  'load_skill',
  'web_search',
  'todo_list',
  'todo_create',
  'todo_update',
  'todo_remove',
  'todo_replan'
])

/** 规划模式允许的长期记忆只读工具名。 */
const PLAN_READONLY_MEMORY_TOOLS = new Set(['memory_search'])

/** 把外部传入的模式值归一化：只接受三种合法值，其余回退执行模式。 */
export function normalizeAgentMode(value: unknown): AgentMode {
  // 合法模式原样返回
  if (value === 'plan' || value === 'ask' || value === 'craft') return value
  // 缺省或非法值回退执行模式
  return 'craft'
}

/** 判断一个工具在指定模式下是否可用。 */
export function isToolAllowedInMode(tool: ToolDefinition, mode: AgentMode): boolean {
  // 执行模式全部可用
  if (mode === 'craft') return true
  // 问答模式不暴露工具
  if (mode === 'ask') return false
  // 规划模式：本地只读与计划工具放行
  if (PLAN_READONLY_TOOLS.has(tool.name)) return true
  // 规划模式：长期记忆只读工具放行
  if (PLAN_READONLY_MEMORY_TOOLS.has(tool.name)) return true
  // 规划模式：只读且非破坏性的 MCP 工具放行
  if (tool.source === 'mcp' && tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true) {
    return true
  }
  // 其余写操作、命令执行、脚本执行与子 Agent 统一禁用
  return false
}

/** 按模式过滤工具注册表，返回新注册表（不修改原注册表，子 Agent 可复用原表）。 */
export function createModeRegistry(registry: ToolRegistry, mode: AgentMode): ToolRegistry {
  // 新建独立注册表
  const filtered = new ToolRegistry()
  // 逐个筛选可用工具
  for (const tool of registry.list()) {
    // 当前模式允许才注册
    if (isToolAllowedInMode(tool, mode)) filtered.register(tool)
  }
  // 返回过滤后的注册表
  return filtered
}