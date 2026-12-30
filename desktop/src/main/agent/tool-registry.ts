import type { McpToolAnnotations } from '@shared/models'
import type { AgentMessage } from './runtime'

/** 工具内部子调用产生的 token 用量（如子 Agent / 专家委派）。 */
export interface ToolTokenUsage {
  /** 输入 token 数。 */
  promptTokens?: number
  /** 输出 token 数。 */
  completionTokens?: number
}

/** 工具执行上下文：主循环把本次调用 ID、取消信号与用量回调传给工具，工作区一次性授权按 callId 绑定。 */
export interface ToolExecutionContext {
  /** 模型生成的工具调用 ID。 */
  callId: string
  /** 阶段 16A：本次工具调用的取消/超时信号，长耗时工具必须监听并及时释放子进程、容器和网络请求。 */
  signal: AbortSignal
  /** 阶段 36 修复：工具内部派生模型调用（子 Agent / 委派）完成后上报真实 token 用量，避免漏计量。 */
  onUsage?: (usage: ToolTokenUsage) => void
}

/** 一个可被模型调用的工具定义。 */
export interface ToolDefinition {
  /** 暴露给模型的工具名；MCP 工具已做命名空间前缀。 */
  name: string
  /** 工具描述。 */
  description: string
  /** 来源：本地 / MCP / 技能。 */
  source: 'local' | 'mcp' | 'skill'
  /** 输入 JSON Schema。 */
  inputSchema: unknown
  /** 执行函数，返回工具结果；可选接收调用上下文（如本次 callId 与取消信号）。 */
  execute(args: unknown, context?: ToolExecutionContext): Promise<unknown>
  /** 阶段 16A：单次工具调用超时（毫秒）；未声明时使用集中配置的默认值。 */
  timeoutMs?: number
  /** MCP 工具的风险注解，用于权限门控判断。 */
  annotations?: McpToolAnnotations
  /** 阶段 63：是否常驻动态工具目录（核心协作/知识检索工具不藏进 tool_search）。 */
  alwaysLoad?: boolean
  /** 所属 MCP 配置 ID。 */
  serverId?: string
  /** MCP 工具原始名称（未加命名空间前缀）。 */
  originalName?: string
}

/** 工具注册表：按工具名索引，支持按白名单过滤。 */
export class ToolRegistry {
  // 内部工具表
  private readonly tools = new Map<string, ToolDefinition>()

  /** 注册一个工具，同名后注册覆盖先注册。 */
  register(tool: ToolDefinition): void {
    this.tools.set(tool.name, tool)
  }

  /** 清空全部工具，每轮对话构建新的注册表时使用。 */
  clear(): void {
    this.tools.clear()
  }

  /** 按名称取工具。 */
  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name)
  }

  /** 列出全部工具。 */
  list(): ToolDefinition[] {
    return [...this.tools.values()]
  }

  /** 按白名单过滤工具；白名单为空表示不过滤。 */
  listAllowed(whitelist?: string[]): ToolDefinition[] {
    // 没传白名单就返回全部
    if (!whitelist || whitelist.length === 0) return this.list()
    // 只保留白名单里的工具
    return this.list().filter((tool) => whitelist.includes(tool.name))
  }
}

/** 系统提示词构建上下文。 */
export interface PromptContext {
  /** Agent 基础系统提示词。 */
  agentSystemPrompt: string
  /** 已启用 Skill 摘要列表。 */
  skillSummaries: string[]
  /** 历史消息（保留字段供调用方统一组装）。 */
  messages: AgentMessage[]
  /** 当前会话待办清单上下文（每步模型调用前动态组装，没有待办时为空）。 */
  todoContext?: string
  /** 当前时间上下文（每步动态注入北京时间，避免模型猜日期）。 */
  timeContext?: string
  /** 阶段 21I：用户斜杠点名技能的 SKILL.md 全文注入块（多个技能多段，各自独立渲染）。 */
  invokedSkillBlocks?: string[]
  /** 阶段 21S：长期记忆召回的动态段落（放在稳定前缀之后，避免破坏提示词缓存）。 */
  memoryContext?: string
  /** 阶段 21S：后台子 Agent 已完成结论（动态段落）。 */
  backgroundContext?: string
  /** 阶段 21S：早期对话结构化压缩摘要（动态段落）。 */
  compactionContext?: string
}