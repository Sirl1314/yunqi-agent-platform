/**
 * 主对话系统管理内置工具元数据（阶段 13 补强四）：
 * - 单独放在轻量文件里，供权限门控判断哪些系统管理工具调用需要确认；
 * - 不导入数据库、模型存储等重模块，避免工具测试或权限测试引入 Electron 依赖。
 */

/** 平台自管理内置工具名集合（与 system-tools.ts 中的工具名保持一致）。 */
export const SYSTEM_MANAGEMENT_TOOL_NAMES = new Set([
  // 定时任务管理
  'scheduled_task_manage',
  // 自定义智能体配置管理
  'agent_config_manage',
  // 工具权限规则管理
  'permission_rule_manage',
  // Skill 包管理
  'skill_manage',
  // MCP 服务配置管理
  'mcp_server_manage',
  // 项目管理
  'project_manage',
  // 模型配置查看与默认模型切换
  'model_profile_manage'
])

/** 各系统管理工具允许免确认执行的只读动作集合。 */
const SYSTEM_READONLY_ACTIONS: Record<string, Set<string>> = {
  // 定时任务：查看列表与运行历史是只读
  scheduled_task_manage: new Set(['list', 'list_runs']),
  // 智能体：只有查看列表是只读
  agent_config_manage: new Set(['list']),
  // 权限规则：只有查看列表是只读
  permission_rule_manage: new Set(['list']),
  // Skill：只有查看列表是只读
  skill_manage: new Set(['list']),
  // MCP：只有查看列表是只读
  mcp_server_manage: new Set(['list']),
  // 项目：只有查看列表是只读
  project_manage: new Set(['list']),
  // 模型配置：只有查看列表是只读
  model_profile_manage: new Set(['list'])
}

/** 判断工具名是否属于平台自管理工具。 */
export function isSystemManagementTool(toolName: string): boolean {
  // 集合内即属于系统管理工具
  return SYSTEM_MANAGEMENT_TOOL_NAMES.has(toolName)
}

/** 判断一次系统管理工具调用是否属于只读动作；缺省或非法 action 一律按写操作处理。 */
export function isSystemToolReadOnlyAction(toolName: string, args: unknown): boolean {
  // 取参数对象
  const data = args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
  // 取动作名并去空白
  const action = typeof data.action === 'string' ? data.action.trim() : ''
  // 查该工具允许的只读动作集合
  const readonly = SYSTEM_READONLY_ACTIONS[toolName]
  // 没有配置只读动作或动作不在集合内都按写操作处理
  return Boolean(readonly && readonly.has(action))
}