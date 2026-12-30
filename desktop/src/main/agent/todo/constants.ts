/**
 * Todo/Plan 内置工具名称常量：
 * 主循环据此识别内部待办工具，不把它们混入普通工具动作列表；
 * 同时保留在 tool_calls 审计中，记录创建、更新、完成、移除等操作。
 */
export const TODO_TOOL_NAMES: ReadonlySet<string> = new Set([
  'todo_create',
  'todo_update',
  'todo_complete',
  'todo_remove',
  'todo_replan',
  'todo_list',
  'todo_set_phase'
])

/** 会修改待办清单并需要向界面推送最新 plan 事件的工具。 */
export const TODO_MUTATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  'todo_create',
  'todo_update',
  'todo_complete',
  'todo_remove',
  'todo_replan',
  'todo_set_phase'
])