/**
 * 子 Agent 定义共享约束（阶段 16D）：
 * - 主进程校验、运行时解析与渲染层表单共用同一份工具/模式/权限枚举，避免多处写死不一致；
 * - 只读子 Agent 仅允许只读调研类内置工具；写子 Agent 额外允许工作区文件写入与命令执行工具，
 *   但仍在独立隔离工作区中运行，改动合并需要人工审批。
 */

/** 子 Agent 运行模式。 */
export type SubagentMode = 'readonly' | 'write'

/** 子 Agent 权限模式：inherit 跟随父 Agent，on_demand 按需确认，always_ask 每次确认。 */
export type SubagentPermissionMode = 'inherit' | 'on_demand' | 'always_ask'

/** 可选内置工具元信息（供界面勾选与主进程过滤共用）。 */
export interface SubagentToolOption {
  /** 工具名（与内置工具注册表一致） */
  name: string
  /** 中文展示名 */
  label: string
  /** 用途说明 */
  description: string
  /** 是否属于会写入工作区或执行命令的写类工具 */
  writeTool?: boolean
}

/** 所有子 Agent 都可使用的只读调研工具。 */
export const SUBAGENT_READONLY_TOOLS: SubagentToolOption[] = [
  { name: 'file_read', label: '读取文件', description: '读取工作区内文本文件与按行片段' },
  // 阶段 19A：只读检索工具，用于快速定位文件与搜索内容
  { name: 'file_glob', label: '查找文件', description: '按 glob 模式定位工作区文件路径' },
  { name: 'file_grep', label: '搜索内容', description: '按正则在工作区内搜索文件内容与行号' },
  // 阶段 19C：图片查看只读工具（返回视觉输入，受工作区与受保护路径约束）
  { name: 'image_view', label: '查看图片', description: '查看工作区本地图片并返回元数据/视觉输入，检查截图与图表' },
  { name: 'document_parse', label: '解析文档', description: '解析工作区内的 PDF / Office 文档' },
  { name: 'web_search', label: '联网搜索', description: '通过当前模型预设或搜索服务查询公开资料' },
  { name: 'load_skill', label: '加载 Skill', description: '加载已启用 Skill 的说明与资源' },
  { name: 'memory_search', label: '搜索记忆', description: '搜索当前账号的长期记忆' },
  // 阶段 68：企业知识库只读能力（目录 / 大纲 / 检索 / 精读），子 Agent 调研同样可查制度法规
  { name: 'knowledge_catalog', label: '知识库目录', description: '分页列出可检索的企业知识库文档与分类计数' },
  { name: 'knowledge_outline', label: '知识库大纲', description: '查看指定知识库文档的章节目录' },
  { name: 'knowledge_search', label: '知识库检索', description: '检索企业知识库条款片段' },
  { name: 'knowledge_fetch', label: '知识库精读', description: '按块 ID 获取条款原文与相邻条款' }
]

/** 仅写子 Agent 可用的工作区写类/命令工具。 */
export const SUBAGENT_WRITE_TOOLS: SubagentToolOption[] = [
  { name: 'file_write', label: '写入文件', description: '在隔离工作区创建或覆盖文本文件', writeTool: true },
  { name: 'file_edit', label: '编辑文件', description: '在隔离工作区按精确匹配替换文本', writeTool: true },
  // 阶段 19B：多文件结构化补丁，适合写子 Agent 一次提交多处改动
  { name: 'apply_patch', label: '应用补丁', description: '在隔离工作区一次新增/更新/删除多个文件，失败自动回滚', writeTool: true },
  { name: 'bash_tool', label: '执行命令', description: '在隔离工作区目录执行受控系统命令', writeTool: true },
  { name: 'run_python_script', label: '运行 Python', description: '在隔离工作区运行 Python 脚本或内联代码', writeTool: true },
  // 阶段 19A：网页抓取按需确认，放在写类工具区避免只读子 Agent 默认获得外部访问能力
  { name: 'web_fetch', label: '抓取网页', description: '抓取公网网页转为可读文本，访问外部网络需用户确认', writeTool: true }
]

/** 子 Agent 可选工具全集（只读在前、写工具在后）。 */
export const SUBAGENT_TOOL_CATALOG: SubagentToolOption[] = [...SUBAGENT_READONLY_TOOLS, ...SUBAGENT_WRITE_TOOLS]

/** 只读模式默认工具名集合。 */
export const SUBAGENT_DEFAULT_READONLY_TOOLS: string[] = SUBAGENT_READONLY_TOOLS.map((tool) => tool.name)

/** 写模式默认工具名集合（只读工具 + 写工具）。 */
export const SUBAGENT_DEFAULT_WRITE_TOOLS: string[] = SUBAGENT_TOOL_CATALOG.map((tool) => tool.name)

/** 权限模式按严格程度排序：数值越大越严格，子 Agent 不得比父 Agent 更宽松。 */
const PERMISSION_MODE_RANK: Record<'on_demand' | 'always_ask', number> = {
  on_demand: 1,
  always_ask: 2
}

/** 归一化子 Agent 模式，非法值回退只读。 */
export function normalizeSubagentMode(value: unknown): SubagentMode {
  // 只有显式 write 才允许写隔离工作区
  return value === 'write' ? 'write' : 'readonly'
}

/** 归一化子 Agent 权限模式，非法值回退继承父级。 */
export function normalizeSubagentPermissionMode(value: unknown): SubagentPermissionMode {
  // 仅接受三种合法配置
  if (value === 'on_demand' || value === 'always_ask') return value
  // 其余（含空值与非法值）统一继承父 Agent
  return 'inherit'
}

/**
 * 计算子 Agent 实际权限模式：父 Agent 的严格程度是上限，子 Agent 只能更严格。
 * 父级为 allow_all 时，子 Agent 可按自身配置执行；父级为 always_ask 时子 Agent 一定仍是 always_ask。
 */
export function resolveEffectiveSubagentPermissionMode(
  parentMode: 'on_demand' | 'always_ask' | 'allow_all',
  configured: SubagentPermissionMode
): 'on_demand' | 'always_ask' | 'allow_all' {
  // 继承模式直接沿用父级
  if (configured === 'inherit') return parentMode
  // 父级是 allow_all 时，子 Agent 可以显式收紧为 on_demand 或 always_ask
  if (parentMode === 'allow_all') return configured
  // 其余情况取父级与子 Agent 配置中更严格的一档
  const parentRank = PERMISSION_MODE_RANK[parentMode]
  const childRank = PERMISSION_MODE_RANK[configured]
  return childRank >= parentRank ? configured : parentMode
}

/** 归一化并过滤子 Agent 工具白名单：按模式裁剪不允许的内置工具，留空回退该模式默认集合。 */
export function resolveSubagentToolWhitelist(mode: SubagentMode, requested: unknown): string[] {
  // 只认字符串数组，其余按未指定处理
  const rawList = Array.isArray(requested)
    ? requested.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
    : []
  // 当前模式允许的内置工具集合
  const allowed = new Set(
    (mode === 'write' ? SUBAGENT_TOOL_CATALOG : SUBAGENT_READONLY_TOOLS).map((tool) => tool.name)
  )
  // 去重后保留允许的内置工具与 MCP 工具键（MCP 键形如 serverId:originalName，运行时只放行只读注解工具）
  const filtered = [...new Set(rawList)].filter((name) => allowed.has(name) || name.includes(':'))
  // 有有效条目就原样返回
  if (filtered.length > 0) return filtered
  // 请求为空或全被过滤时回退该模式默认集合
  return mode === 'write' ? [...SUBAGENT_DEFAULT_WRITE_TOOLS] : [...SUBAGENT_DEFAULT_READONLY_TOOLS]
}

/** 判断一个白名单条目是否为 MCP 工具键（serverId:originalName）。 */
export function isSubagentMcpToolKey(name: string): boolean {
  // 必须以冒号分隔且两侧非空
  const index = name.indexOf(':')
  return index > 0 && index < name.length - 1
}

/** 自定义子 Agent 定义摘要（用于系统提示词），避免把完整提示词全部塞进主 Agent 上下文。 */
export function buildSubagentDefinitionsPrompt(
  definitions: Array<{ name: string; description: string; mode: SubagentMode }>
): string {
  // 没有自定义定义就不注入提示词
  if (definitions.length === 0) return ''
  // 逐条压缩成一行摘要，限制总长度
  const lines = definitions
    .slice(0, 20)
    .map((item) => `- ${item.name}（${item.mode === 'write' ? '可写隔离工作区' : '只读'}）：${item.description || '未填写描述'}`)
  // 拼接使用说明
  return [
    '【自定义子 Agent】调用 subagent_run 时可在 agent 字段填入以下定义名称复用其提示词、模型、工具与权限配置；可写子 Agent 的改动需要用户审批后才会合并到主工作区。',
    ...lines
  ].join('\n')
}