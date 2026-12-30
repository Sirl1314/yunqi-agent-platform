/**
 * 阶段 21V：工具目录元数据与词法索引。
 * 该模块只做分组、中文检索文本和特征向量构建，不执行工具、不访问数据库，
 * 供动态路由器、tool_search 元工具和 Trace 统计共用同一份工具描述。
 */
import type { ToolDefinition } from './tool-registry' // 复用主进程统一工具定义类型
import { isWebSearchToolName } from './search-policy' // 复用搜索工具识别规则，避免目录层另写一套正则
import { SYSTEM_MANAGEMENT_TOOL_NAMES } from './tools/system-tool-meta' // 复用系统管理工具名单，保持权限与分组一致
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits' // 复用集中配置，禁止散落索引长度上限

/** 工具检索元工具的固定名称；主循环会把它作为延迟加载时的兜底入口。 */
export const TOOL_SEARCH_TOOL_NAME = 'tool_search'

/** 动态工具组 ID；内置组使用稳定英文标识，MCP 组使用 mcp:<serverId>。 */
export type ToolGroupId = string

/** 单个工具的路由元数据；所有字段都可由工具工厂或用户配置覆盖。 */
export interface ToolCatalogMeta {
  /** 工具组 ID，例如 browser、housing、mcp:<serverId>。 */
  groupId: ToolGroupId
  /** 面向模型和日志展示的中文组名。 */
  groupLabel: string
  /** 中文路由关键词；命中用户问题时可按组激活。 */
  keywords: string[]
  /** 额外别名，例如“计算器”对应 run_python_script。 */
  aliases: string[]
  /** 是否始终注入完整 schema；仅少量每轮必需工具应设为 true。 */
  alwaysLoad: boolean
  /** 同组或存在调用依赖的伴随工具；主循环在工具调用后用于轨迹粘滞。 */
  companions: string[]
}

/** 带目录索引的工具条目；执行函数仍来自原始 ToolDefinition。 */
export interface ToolCatalogEntry extends ToolDefinition {
  /** 路由元数据。 */
  catalog: ToolCatalogMeta
  /** 参与词法检索的拼接文本。 */
  searchableText: string
  /** 预计算的词频向量，避免每次路由重复切词。 */
  indexVector: Map<string, number>
}

/** 工具目录构建时可按工具名覆盖的元数据片段。 */
export type ToolCatalogOverrides = Record<string, Partial<ToolCatalogMeta>>

/** 内置工具组的中文名称；动态 MCP 组在识别时单独生成名称。 */
const BUILTIN_GROUP_LABELS: Record<string, string> = {
  meta: '工具检索', // 元工具组
  web: '联网搜索与网页读取', // 搜索和网页抓取组
  browser: '浏览器自动化', // 浏览器操作组
  workspace: '文件、命令与代码执行', // 本地工作区和脚本组
  document: '文档解析', // PDF/Office 解析组
  housing: '房产估价与复核', // 房产领域组
  memory: '长期记忆', // 记忆组
  todo: '任务计划与待办', // 待办计划组
  skill: '技能运行时', // Skill 加载与脚本组
  subagent: '子智能体', // 子 Agent 与后台任务组
  system: '平台管理', // 定时任务、MCP、模型等管理组
  other: '其他工具' // 未分类兜底组
}

/** 内置工具组的中文路由关键词；只放高区分度词，避免普通动词造成大面积误激活。 */
const BUILTIN_GROUP_KEYWORDS: Record<string, string[]> = {
  meta: ['搜索工具', '查找工具', '有哪些工具', 'tool search'], // 显式检索工具能力
  web: ['联网', '搜索', '查一下', '最新消息', '新闻', '天气', '汇率', '股价', '网页', '网址', '链接', '抓取网页', '读取网页', 'tavily', 'search', 'fetch'], // 联网检索与网页读取
  browser: ['浏览器', '打开网页', '点击按钮', '填写表单', '网页截图', '标签页', '上传文件', '下载文件', '页面元素', '自动化操作', 'browser', 'click', 'screenshot'], // 浏览器自动化
  workspace: ['文件', '目录', '读取文件', '写入文件', '修改代码', '补丁', '命令', '终端', '脚本', 'python', 'bash', '计算', '算数', '算一下', '数学运算', '加法', '计算器', '运行代码', '回滚', '图片查看'], // 工作区与执行
  document: ['pdf', 'word', 'excel', 'ppt', '文档解析', '提取文字', '解析报告', '读取文档', 'office'], // 文档解析
  housing: ['房产', '楼盘', '楼栋', '房号', '估价', '评估', '押品', '抵押', '可比案例', '成交案例', '估价报告', '复核', '审计链', 'housing'], // 房产领域
  memory: ['记忆', '记住', '忘记', '之前说过', '长期偏好', 'memory'], // 长期记忆
  todo: ['待办', '任务清单', '计划', '步骤', '进度', '完成项', '重新规划', 'todo'], // 待办计划
  skill: ['技能', 'skill', '运行技能', '技能脚本'], // 技能运行时
  subagent: ['子智能体', '子agent', '并行智能体', '后台任务', '派发任务', 'subagent'], // 子智能体
  system: ['定时任务', '调度', '智能体配置', '权限规则', '插件', '技能管理', 'mcp', '模型配置', '默认模型', '项目管理', '平台设置'], // 平台管理
  other: [] // 兜底组不配置泛化关键词
}

/** 工具调用后的直接伴随工具；只声明强依赖，避免把整组工具长期塞入上下文。 */
const TOOL_COMPANIONS: Record<string, string[]> = {
  browser_open: ['browser_snapshot', 'browser_close'], // 打开页面后通常需要观察页面或关闭标签
  browser_click: ['browser_snapshot'], // 点击后通常需要读取新页面状态
  browser_type: ['browser_snapshot'], // 输入后通常需要确认表单状态
  browser_form: ['browser_snapshot'], // 提交表单后通常需要读取结果
  browser_upload: ['browser_snapshot'], // 上传后通常需要确认页面反馈
  browser_wait: ['browser_snapshot'], // 等待结束后通常需要快照
  browser_tabs: ['browser_snapshot'], // 切换标签后通常需要快照
  web_search: ['web_fetch'], // 搜索后可能读取结果正文
  mcp__tavily_search: ['mcp__tavily_extract'] // Tavily 搜索后可能抽取指定 URL；带命名空间的真实名由后缀匹配补充
}

/** 把文本规范化为小写并压缩空白，用于中文短语包含匹配。 */
export function normalizeCatalogText(text: unknown): string {
  // 非字符串安全转空串
  return String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
}

/** 把文本切成中文二元组、英文词和数字词；与记忆检索同样采用零依赖词法方案。 */
export function tokenizeCatalogText(text: unknown): string[] {
  // 先规范化并移除中英文标点，保留中文、字母、数字和空白
  const normalized = normalizeCatalogText(text).replace(/[^\u4e00-\u9fff a-z0-9]+/g, ' ')
  // 收集特征词
  const tokens: string[] = []
  // 遍历连续中文片段
  for (const run of normalized.match(/[\u4e00-\u9fff]+/g) ?? []) {
    // 单字片段直接保留
    if (run.length === 1) tokens.push(run)
    // 多字片段切二元组，提高中文短词召回
    for (let index = 0; index < run.length - 1; index += 1) tokens.push(run.slice(index, index + 2))
  }
  // 提取英文和数字词，长度至少 2 以减少噪声
  for (const word of normalized.match(/[a-z0-9_]{2,}/g) ?? []) tokens.push(word)
  // 返回词袋
  return tokens
}

/** 构建带词频的索引向量；重复词按出现次数加权。 */
function buildIndexVector(parts: string[]): Map<string, number> {
  // 创建词频表
  const vector = new Map<string, number>()
  // 遍历所有索引字段
  for (const part of parts) {
    // 逐词累计
    for (const token of tokenizeCatalogText(part)) vector.set(token, (vector.get(token) ?? 0) + 1)
  }
  // 返回向量
  return vector
}

/** 计算两个稀疏词频向量的余弦相似度，范围 0~1。 */
export function catalogCosineSimilarity(left: Map<string, number>, right: Map<string, number>): number {
  // 任一为空都没有词法重合
  if (left.size === 0 || right.size === 0) return 0
  // 点积累计
  let dot = 0
  // 左向量模长平方
  let leftNorm = 0
  // 右向量模长平方
  let rightNorm = 0
  // 遍历左向量非零项
  for (const [token, weight] of left) {
    // 累加共同词权重乘积
    dot += weight * (right.get(token) ?? 0)
    // 累加左模长
    leftNorm += weight * weight
  }
  // 遍历右向量计算模长
  for (const weight of right.values()) rightNorm += weight * weight
  // 零向量保护
  if (leftNorm === 0 || rightNorm === 0) return 0
  // 返回余弦值
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm))
}

/** 从 MCP 工具描述的 `[MCP:服务名]` 前缀解析服务展示名。 */
function parseMcpServerLabel(description: string, serverId?: string): string {
  // 匹配统一 MCP 工具描述前缀
  const matched = description.match(/^\[MCP:([^\]]+)\]/)
  // 命中时使用服务名
  if (matched?.[1]?.trim()) return matched[1].trim()
  // 没有可读名称时回退 serverId 前 8 位
  if (serverId) return `MCP ${serverId.slice(0, 8)}`
  // 最终兜底
  return 'MCP 工具'
}

/** 判断工具所属内置组；顺序代表优先级，避免通用前缀误分类。 */
function detectBuiltinGroup(tool: ToolDefinition): ToolGroupId {
  // 规范化暴露给模型的工具名
  const name = normalizeCatalogText(tool.name)
  // 规范化 MCP 原始工具名
  const original = normalizeCatalogText(tool.originalName)
  // 工具描述也参与少量明确前缀判断
  const description = normalizeCatalogText(tool.description)
  // 工具检索元工具优先
  if (name === TOOL_SEARCH_TOOL_NAME) return 'meta'
  // 真正的联网搜索工具优先于通用 MCP 分组
  if (isWebSearchToolName(tool.name)) return 'web'
  // 网页正文抓取归入联网组
  if (name === 'web_fetch' || original === 'web_fetch') return 'web'
  // 浏览器工具统一前缀
  if (name.startsWith('browser_') || original.startsWith('browser_')) return 'browser'
  // 房产领域工具统一前缀
  if (name.startsWith('housing_') || original.startsWith('housing_')) return 'housing'
  // 记忆工具集合
  if (name.startsWith('memory_')) return 'memory'
  // 待办和计划工具集合
  if (name.startsWith('todo_')) return 'todo'
  // Skill 加载和脚本执行
  if (name === 'load_skill' || name === 'run_skill_script') return 'skill'
  // 子智能体和后台任务工具
  if (name.startsWith('subagent_')) return 'subagent'
  // 平台自管理工具复用权限元数据中的同一集合
  if (SYSTEM_MANAGEMENT_TOOL_NAMES.has(tool.name)) return 'system'
  // 文档解析工具
  if (name === 'document_parse') return 'document'
  // 本地文件、命令、Python、补丁、回滚和图片查看归入工作区组
  if (
    name.startsWith('file_') ||
    name === 'apply_patch' ||
    name.startsWith('bash_') ||
    name === 'run_python_script' ||
    name === 'workspace_rollback' ||
    name === 'image_view'
  ) {
    return 'workspace'
  }
  // 搜索代码文件的工具虽然以 search 开头，但属于本地工作区检索而非联网搜索
  if (name === 'file_glob' || name === 'file_grep') return 'workspace'
  // 未命中内置规则时，MCP 工具按服务独立成组
  if (tool.source === 'mcp' || tool.serverId) return `mcp:${tool.serverId ?? 'unknown'}`
  // 其余工具进入兜底组
  return 'other'
}

/** 生成工具组中文名称和默认关键词。 */
function resolveGroupInfo(tool: ToolDefinition, groupId: ToolGroupId): { label: string; keywords: string[] } {
  // 动态 MCP 组使用服务名作为标签
  if (groupId.startsWith('mcp:')) {
    // 从描述解析 MCP 服务名
    const label = parseMcpServerLabel(String(tool.description ?? ''), tool.serverId)
    // MCP 组保留通用词、服务名和原始工具名片段，便于中文问题与英文工具描述互相匹配
    const keywords = ['mcp', '外部工具', label, tool.originalName ?? '', tool.name]
    // 返回动态组信息
    return { label: `MCP · ${label}`, keywords: keywords.filter(Boolean) }
  }
  // 内置组使用集中标签和关键词表
  return {
    label: BUILTIN_GROUP_LABELS[groupId] ?? BUILTIN_GROUP_LABELS.other, // 未知组回退“其他工具”
    keywords: BUILTIN_GROUP_KEYWORDS[groupId] ?? [] // 未知组没有默认关键词
  }
}

/** 查找工具的强依赖伴随项；同时支持 MCP 命名空间后缀匹配。 */
function resolveCompanions(toolName: string): string[] {
  // 精确匹配内置伴随关系
  if (TOOL_COMPANIONS[toolName]) return TOOL_COMPANIONS[toolName]
  // MCP 工具按原始工具名匹配，避免 server slug 变化导致规则失效
  for (const [suffix, companions] of Object.entries(TOOL_COMPANIONS)) {
    // 仅对带双下划线命名空间的 MCP 工具做后缀规则匹配
    if (suffix.startsWith('mcp__') && toolName.endsWith(`__${suffix.split('__').slice(2).join('__')}`)) {
      return companions
    }
  }
  // 没有声明伴随工具时返回空数组
  return []
}

/**
 * 从原始工具定义构建目录条目。
 * @param tools 已通过 Agent 白名单和 MCP 授权过滤的工具；目录层不负责授权。
 * @param overrides 按暴露工具名覆盖分组、别名或 alwaysLoad。
 */
export function buildToolCatalog(
  tools: ToolDefinition[],
  overrides: ToolCatalogOverrides = {}
): ToolCatalogEntry[] {
  // 逐个转换工具
  return tools.map((tool) => {
    // 识别默认工具组
    const defaultGroupId = detectBuiltinGroup(tool)
    // 生成默认组名和关键词
    const defaultGroup = resolveGroupInfo(tool, defaultGroupId)
    // 读取调用方覆盖配置
    const override = overrides[tool.name] ?? {}
    // 合并最终组 ID，允许后续 MCP 管理配置指定业务分组
    const groupId = override.groupId ?? defaultGroupId
    // 覆盖组 ID 后重新解析组名；未覆盖时沿用默认名称
    const groupLabel = override.groupLabel ?? (groupId === defaultGroupId ? defaultGroup.label : groupId)
    // 合并默认关键词与覆盖关键词并去空
    const keywords = [...defaultGroup.keywords, ...(override.keywords ?? [])].map(normalizeCatalogText).filter(Boolean)
    // 合并别名并规范化
    const aliases = (override.aliases ?? []).map(normalizeCatalogText).filter(Boolean)
    // 工具检索元工具默认常驻，其他工具默认不常驻，可由覆盖项打开
    const alwaysLoad = override.alwaysLoad ?? (tool.alwaysLoad === true || tool.name === TOOL_SEARCH_TOOL_NAME)
    // 合并伴随工具
    const companions = override.companions ?? resolveCompanions(tool.name)
    // 截断参与索引的描述，避免异常超长 MCP schema 描述放大目录构建成本
    const description = String(tool.description ?? '').slice(
      0,
      AGENT_RUNTIME_LIMITS.toolCatalogIndexDescriptionMaxChars
    )
    // 拼接所有可检索字段
    const searchableText = [
      tool.name, // 暴露名
      tool.originalName ?? '', // MCP 原始名
      description, // 工具描述
      groupId, // 组 ID
      groupLabel, // 中文组名
      keywords.join(' '), // 组关键词
      aliases.join(' '), // 中文别名
      tool.serverId ?? '' // MCP 服务 ID
    ].join(' ')
    // 构建预计算词频向量
    const indexVector = buildIndexVector([searchableText])
    // 返回保留 execute 的完整目录条目
    return {
      ...tool, // 保留原始执行函数、schema、注解和超时
      catalog: { groupId, groupLabel, keywords, aliases, alwaysLoad, companions }, // 路由元数据
      searchableText, // 检索文本
      indexVector // 索引向量
    }
  })
}

/** 生成延迟工具目录概览，只给模型展示组名、数量和少量示例，不展开完整 JSON Schema。 */
export function buildToolCatalogOverview(entries: ToolCatalogEntry[], activeNames: Set<string>): string {
  // 按组聚合未激活工具
  const groups = new Map<string, { label: string; count: number; examples: string[] }>()
  // 遍历目录
  for (const entry of entries) {
    // 已注入完整 schema 的工具不再出现在延迟概览
    if (activeNames.has(entry.name)) continue
    // 读取或初始化分组聚合项
    const current = groups.get(entry.catalog.groupId) ?? {
      label: entry.catalog.groupLabel, // 组展示名
      count: 0, // 工具数量
      examples: [] // 示例工具名
    }
    // 数量加一
    current.count += 1
    // 示例数量受集中配置限制
    if (current.examples.length < AGENT_RUNTIME_LIMITS.toolCatalogOverviewExamplesPerGroup) {
      // 优先展示 MCP 原始工具名，减少命名空间噪声
      current.examples.push(entry.originalName ?? entry.name)
    }
    // 写回分组
    groups.set(entry.catalog.groupId, current)
  }
  // 按工具数量降序，最多展示配置的组数
  const sorted = [...groups.values()]
    .sort((left, right) => right.count - left.count)
    .slice(0, AGENT_RUNTIME_LIMITS.toolCatalogOverviewMaxGroups)
  // 没有延迟工具时返回空串
  if (sorted.length === 0) return ''
  // 渲染为紧凑 Markdown 列表
  return [
    '当前仅加载了与本步相关的工具；其他能力已延迟加载。需要未列出的能力时，先调用 `tool_search` 按关键词检索并加载。',
    ...sorted.map((group) => `- ${group.label}：${group.count} 个（例如 ${group.examples.join('、')}）`)
  ].join('\n')
}
