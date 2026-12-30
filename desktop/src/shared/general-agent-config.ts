/**
 * 阶段 63：工具归属与最小权限分层（通用日常 / 专家专属 / 平台管理）。
 * 参照 OWASP Top 10 for Agentic Applications 2026 的 Tool Misuse、Privilege Abuse 风险与主流平台
 * （OpenAI Codex、Claude Code）的工具权限分层做法：通用助手默认只拿个人日常与只读业务工具，
 * 专家专属业务工具只装配给对应垂直专家，平台配置类写工具默认关闭且仅租户管理员显式开启。
 */

/** 工具访问层级：general=普通个人日常，expert_only=仅垂直专家，admin=平台配置管理员专属。 */
export type ToolAccessTier = 'general' | 'expert_only' | 'admin'

/** 专家专属 MCP 市场条目 ID（云端 mcp_market_items 的固定 ID，普通助手与自定义智能体不可装配）。 */
export const EXPERT_ONLY_MCP_MARKET_ITEM_IDS: readonly string[] = [
  // 房产核价（市场锚点、挂牌/成交查询、估价报告生成等核价核心工具）
  'caaaf7f6-6d55-49d3-9748-a9fbd8c46143',
  // 估价报告（报告模板、导出与质检）
  '43f5d589-02c3-4ec3-a247-647fd7bc94d4'
]

/** 专家专属 MCP 名称兜底（防止手动新建同名 MCP 绕过市场条目 ID 校验）。 */
export const EXPERT_ONLY_MCP_NAME_KEYWORDS: readonly string[] = ['房产核价', '估价报告']

/** 平台配置管理工具（仅租户管理员且显式开启管理工具包后可装配，默认关闭）。 */
export const ADMIN_TOOL_NAMES: readonly string[] = ['mcp_server_manage', 'model_profile_manage', 'skill_manage']

/** 普通员工默认可用、只作用于本人账号与本人数据的平台日常工具。 */
export const PERSONAL_TOOL_NAMES: readonly string[] = [
  'scheduled_task_manage',
  'agent_config_manage',
  'permission_rule_manage',
  'project_manage'
]

/** 内置工具分组定义：设置页按组开关，主进程按组过滤，避免散落硬编码。 */
export interface BuiltinToolGroupDef {
  /** 组 ID（持久化在通用助手配置中） */
  id: string
  /** 中文展示名 */
  label: string
  /** 组说明 */
  description: string
  /** 默认是否启用 */
  defaultEnabled: boolean
  /** 工具名精确匹配集合 */
  toolNames?: readonly string[]
  /** 工具名前缀匹配（如 browser_ / todo_ / memory_ / subagent_） */
  prefixes?: readonly string[]
}

/** 通用助手可配置的内置工具组（不含专家协作组与管理工具包，它们有独立开关）。 */
export const BUILTIN_TOOL_GROUPS: readonly BuiltinToolGroupDef[] = [
  {
    id: 'core',
    label: '知识库与基础能力',
    description: '企业知识库检索 knowledge_search / knowledge_fetch 与目录/大纲 knowledge_catalog / knowledge_outline，建议保持开启',
    defaultEnabled: true,
    toolNames: ['knowledge_search', 'knowledge_fetch', 'knowledge_catalog', 'knowledge_outline']
  },
  {
    id: 'files',
    label: '文件读写',
    description: '读取、写入、编辑、查找工作区文件与查看图片',
    defaultEnabled: true,
    toolNames: ['file_read', 'file_write', 'file_edit', 'apply_patch', 'file_glob', 'file_grep', 'image_view', 'workspace_rollback']
  },
  {
    id: 'shell',
    label: '命令与脚本',
    description: '执行本地命令、后台命令与 Python 脚本',
    defaultEnabled: true,
    toolNames: ['bash_tool', 'bash_background_start', 'bash_background_output', 'bash_background_kill', 'run_python_script']
  },
  {
    id: 'documents',
    label: '文档解析',
    description: '解析 PDF/Office 等文档内容',
    defaultEnabled: true,
    toolNames: ['document_parse']
  },
  {
    id: 'browser',
    label: '内置浏览器',
    description: '网页打开、点击、填表、截图与保存图片',
    defaultEnabled: true,
    prefixes: ['browser_']
  },
  {
    id: 'web',
    label: '联网搜索与网页抓取',
    description: '内置联网搜索 web_search 与网页正文抓取 web_fetch',
    defaultEnabled: true,
    toolNames: ['web_search', 'web_fetch']
  },
  {
    id: 'todo',
    label: '任务规划（Todo）',
    description: '复杂任务创建与更新待办计划',
    defaultEnabled: true,
    prefixes: ['todo_']
  },
  {
    id: 'memory',
    label: '长期记忆',
    description: '保存、搜索与忘记用户长期记忆',
    defaultEnabled: true,
    prefixes: ['memory_']
  },
  {
    id: 'skills',
    label: '技能（Skill）',
    description: '加载已安装 Skill 与运行技能脚本',
    defaultEnabled: true,
    toolNames: ['load_skill', 'run_skill_script']
  },
  {
    id: 'subagents',
    label: '通用子 Agent',
    description: '委派通用只读/可写子 Agent 处理可拆分任务',
    defaultEnabled: true,
    prefixes: ['subagent_']
  },
  {
    id: 'personal',
    label: '个人日常工具',
    description: '管理本人定时任务、本人项目分组、本人权限规则与本人自定义智能体',
    defaultEnabled: true,
    toolNames: [...PERSONAL_TOOL_NAMES]
  }
]

/** 通用智能体配置（每个账号一份，存本地数据库，主进程与设置页共用）。 */
export interface GeneralAgentConfig {
  /** 额外系统提示词（叠加在平台核心规则之后，用于角色/语气/行业补充，不覆盖安全与工具规则） */
  additionalSystemPrompt: string
  /** 绑定模型配置 ID；空串表示跟随输入区当前模型 */
  profileId: string
  /** 采样温度；null 表示使用默认值 */
  temperature: number | null
  /** 通用助手可用 MCP 工具白名单（serverId:originalName）；null 表示全部通用可用 MCP，空数组表示全部禁用 */
  mcpTools: string[] | null
  /** 通用助手可用 Skill 白名单；null 表示全部已启用 Skill，空数组表示不加载任何 Skill */
  skills: string[] | null
  /** 被关闭的内置工具组 ID 列表 */
  disabledBuiltinGroups: string[]
  /** 是否允许装配平台配置管理工具包（mcp_server_manage / model_profile_manage / skill_manage）；仅租户管理员生效且默认关闭 */
  adminToolsEnabled: boolean
  /** 专家优先：命中专家业务域时必须交给专家执行（默认开启） */
  expertFirst: boolean
}

/** 通用智能体默认配置：专家优先开启、管理工具包关闭、全部通用工具与 MCP 默认可用。 */
export const GENERAL_AGENT_DEFAULTS: GeneralAgentConfig = {
  // 默认无额外角色提示词
  additionalSystemPrompt: '',
  // 默认跟随输入区当前模型
  profileId: '',
  // 默认温度交给模型/运行时默认值
  temperature: null,
  // null 表示全部通用可用 MCP 工具（不包含专家专属工具）
  mcpTools: null,
  // null 表示全部已启用 Skill
  skills: null,
  // 默认不关闭任何内置工具组
  disabledBuiltinGroups: [],
  // 平台配置管理工具包默认关闭
  adminToolsEnabled: false,
  // 默认专家优先
  expertFirst: true
}

/** 全部合法内置工具组 ID 集合。 */
const BUILTIN_GROUP_IDS = new Set(BUILTIN_TOOL_GROUPS.map((group) => group.id))

/** 归一化字符串白名单：null 保留为“全部”，其余去空、去重并限制数量。 */
function normalizeOptionalWhitelist(value: unknown, maxItems = 200): string[] | null {
  // null/undefined 表示全部
  if (value === null || value === undefined) return null
  // 非数组一律当作全部，避免脏数据锁死工具
  if (!Array.isArray(value)) return null
  // 去空去重并裁剪长度
  return [...new Set(value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean))].slice(0, maxItems)
}

/** 把任意来源（数据库 JSON / IPC 入参）归一化为完整合法的通用智能体配置。 */
export function normalizeGeneralAgentConfig(raw: unknown): GeneralAgentConfig {
  // 只接受对象
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  // 温度：null 或非法值回退 null，否则夹在 0~1
  let temperature: number | null = null
  if (source.temperature !== null && source.temperature !== undefined && source.temperature !== '') {
    // 转数字
    const num = Number(source.temperature)
    // 有限数字才保留
    if (Number.isFinite(num)) temperature = Math.min(1, Math.max(0, num))
  }
  // 过滤非法内置组 ID 并去重
  const disabledBuiltinGroups = Array.isArray(source.disabledBuiltinGroups)
    ? [...new Set(source.disabledBuiltinGroups.filter((item): item is string => typeof item === 'string' && BUILTIN_GROUP_IDS.has(item)))]
    : []
  // 返回归一化配置
  return {
    // 额外提示词限制 6000 字
    additionalSystemPrompt:
      typeof source.additionalSystemPrompt === 'string' ? source.additionalSystemPrompt.trim().slice(0, 6000) : '',
    // 模型配置 ID 限制长度
    profileId: typeof source.profileId === 'string' ? source.profileId.trim().slice(0, 160) : '',
    // 温度
    temperature,
    // MCP 白名单
    mcpTools: normalizeOptionalWhitelist(source.mcpTools),
    // Skill 白名单
    skills: normalizeOptionalWhitelist(source.skills),
    // 被关闭的内置工具组
    disabledBuiltinGroups,
    // 平台管理工具包：仅明确 true 才开启
    adminToolsEnabled: source.adminToolsEnabled === true,
    // 专家优先：仅明确 false 才关闭
    expertFirst: source.expertFirst !== false
  }
}

/** 判断工具名属于哪个内置工具组（不属于任何可配置组返回 null）。 */
export function findBuiltinToolGroupId(toolName: string): string | null {
  // 逐个组匹配
  for (const group of BUILTIN_TOOL_GROUPS) {
    // 精确名单命中
    if (group.toolNames?.includes(toolName)) return group.id
    // 前缀命中
    if (group.prefixes?.some((prefix) => toolName.startsWith(prefix))) return group.id
  }
  // 无匹配
  return null
}

/** 判断内置工具在通用助手配置下是否启用（未归组的内置工具默认启用）。 */
export function isBuiltinToolEnabled(config: GeneralAgentConfig, toolName: string): boolean {
  // 找到所属组
  const groupId = findBuiltinToolGroupId(toolName)
  // 未归组默认启用
  if (!groupId) return true
  // 组未被关闭则启用
  return !config.disabledBuiltinGroups.includes(groupId)
}

/** 判断一个 MCP 配置是否为专家专属业务工具（普通助手/自定义智能体不可装配）。 */
export function isExpertOnlyMcpServer(config: { marketItemId?: string; name?: string } | undefined): boolean {
  // 配置缺失按非专家专属处理
  if (!config) return false
  // 市场条目 ID 精确命中
  if (config.marketItemId && EXPERT_ONLY_MCP_MARKET_ITEM_IDS.includes(config.marketItemId)) return true
  // 名称关键词兜底
  const name = (config.name ?? '').trim()
  return Boolean(name && EXPERT_ONLY_MCP_NAME_KEYWORDS.some((keyword) => name.includes(keyword)))
}

/** 判断会话权限点是否具备租户管理员能力（以云端下发的权限点为准，不信任渲染层角色文案）。 */
export function hasTenantAdminAccess(permissions: readonly string[] | undefined | null, role?: string): boolean {
  // 权限点包含任一租户管理权限即视为管理员
  if (Array.isArray(permissions) && permissions.some((code) => ['mcp.manage', 'skill.manage', 'model.manage', 'tenant.manage'].includes(code))) {
    return true
  }
  // 兼容旧会话无权限点字段时按管理员角色名兜底
  return role === '管理员' || role === '平台管理员'
}

/** 按归属层级过滤 MCP 工具：general 过滤专家专属并按白名单；expert 保留自身白名单；admin 同 expert。 */
export function filterMcpToolsByAccess<T extends { serverId?: string; originalName?: string }>(
  tools: T[],
  serverConfigs: Array<{ id: string; name?: string; marketItemId?: string }>,
  options: {
    /** 是否通用助手（Lead） */
    generalLead: boolean
    /** 是否垂直专家 */
    expertAgent: boolean
    /** 通用助手 MCP 白名单：null 全部，数组仅白名单 */
    generalWhitelist: string[] | null
  }
): { allowed: T[]; blocked: Array<{ tool: T; reason: string }> } {
  // 配置按 ID 建索引
  const configById = new Map(serverConfigs.map((item) => [item.id, item]))
  // 允许集合
  const allowed: T[] = []
  // 被拦截集合（用于审计与测试）
  const blocked: Array<{ tool: T; reason: string }> = []
  // 通用白名单集合：null 表示不按名单过滤
  const whitelist = options.generalWhitelist === null ? null : new Set(options.generalWhitelist)
  // 逐条判定归属层级
  for (const tool of tools) {
    // 工具所属 MCP 配置
    const serverConfig = configById.get(tool.serverId ?? '')
    // 工具全局键
    const key = `${tool.serverId ?? ''}:${tool.originalName ?? ''}`
    // 通用助手：过滤专家专属工具与白名单外工具
    if (options.generalLead) {
      // 专家专属业务工具直接拦截并提示改走专家
      if (isExpertOnlyMcpServer(serverConfig)) {
        blocked.push({
          tool,
          reason: `MCP「${serverConfig?.name ?? '专家专属'}」属于专家专属业务工具，通用助手不可直接调用，请委派对应专家执行`
        })
        continue
      }
      // 白名单外工具拦截
      if (whitelist && !whitelist.has(key)) {
        blocked.push({ tool, reason: '不在通用助手 MCP 工具白名单内' })
        continue
      }
      // 放行
      allowed.push(tool)
      continue
    }
    // 非通用助手且非垂直专家（自定义智能体）：同样禁止装配专家专属业务工具
    if (!options.expertAgent && isExpertOnlyMcpServer(serverConfig)) {
      blocked.push({
        tool,
        reason: `MCP「${serverConfig?.name ?? '专家专属'}」仅允许垂直专家使用，自定义智能体不可调用`
      })
      continue
    }
    // 专家或自定义智能体的其余 MCP 白名单过滤继续由既有逻辑处理
    allowed.push(tool)
  }
  // 返回允许与被拦截清单
  return { allowed, blocked }
}

/** 为工具描述生成风险/归属徽标，帮助模型区分只读与需确认写工具（不作为唯一安全边界）。 */
export function describeToolAccessBadge(tool: {
  name: string
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }
}): string {
  // 平台配置管理工具
  if (ADMIN_TOOL_NAMES.includes(tool.name)) return '[平台管理·仅管理员·写入需确认]'
  // 个人日常管理工具
  if (PERSONAL_TOOL_NAMES.includes(tool.name)) return '[个人工具·写入需确认]'
  // 明确破坏性写工具
  if (tool.annotations?.destructiveHint === true) return '[写入·需确认]'
  // 明确只读工具
  if (tool.annotations?.readOnlyHint === true) return '[只读]'
  // 明确非只读（MCP 写工具）
  if (tool.annotations?.readOnlyHint === false) return '[写入·需确认]'
  // 无注解的本地工具不加徽标
  return ''
}

/** 返回带归属/风险徽标的工具副本（不修改原对象）。 */
export function withToolAccessBadge<T extends {
  name: string
  description: string
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }
}>(tool: T): T {
  // 生成徽标
  const badge = describeToolAccessBadge(tool)
  // 无徽标或描述已带徽标时原样返回
  if (!badge || tool.description.startsWith(badge)) return tool
  // 返回浅拷贝并加前缀
  return { ...tool, description: `${badge} ${tool.description}` }
}