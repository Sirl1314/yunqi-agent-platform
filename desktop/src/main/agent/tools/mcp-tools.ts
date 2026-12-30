import type { McpServerConfig } from '../../mcp/transports'
import type { McpManager } from '../../mcp/manager'
// 修复（P1）：MCP 结果标准化/产物落盘逻辑位于纯函数模块，便于离线回归测试
import { buildMcpModelPayloadText, resolveMcpArtifacts } from '../../mcp/result-normalizer'
import type { ToolDefinition, ToolExecutionContext } from '../tool-registry'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'
// 阶段 25：官方市场 MCP 订阅预占/成功标记/失败释放
import {
  markTaskItemSucceeded,
  releaseSubscriptionUse,
  reserveSubscriptionUse
} from '../../market/subscription-usage'
import { wrapUntrustedContent } from '../security/untrusted-content'

/** 把任意名称清洗成模型可安全调用的工具名片段：只留小写字母、数字、下划线。 */
function sanitizeName(value: string): string {
  // 转小写后替换非法字符，压掉连续下划线
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
  // 空名称返回空串，由调用方决定兜底名称
  return cleaned.slice(0, 28)
}

/** 把不同服务端给出的输入 Schema 收敛成对象 Schema，避免模型调用参数校验崩溃。 */
function normalizeInputSchema(schema: unknown): unknown {
  // 必须是普通对象
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} }
  }
  // 拷贝一层并确保 type 为 object
  const copy = { ...(schema as Record<string, unknown>) }
  // 没有 type 时补 object
  if (!copy.type) copy.type = 'object'
  // properties 缺失时补空对象
  if (!copy.properties) copy.properties = {}
  // 返回规范化结果
  return copy
}

/** 并行拉取单个已启用 MCP 服务的工具列表；失败返回 null，不阻断其他服务。 */
async function fetchMcpServerTools(
  manager: McpManager,
  config: McpServerConfig
): Promise<{ config: McpServerConfig; infos: Awaited<ReturnType<McpManager['listTools']>> } | null> {
  // 单个服务连接失败不影响其他服务与普通聊天
  try {
    // 拉取该服务的工具列表（manager 内部按配置 ID 复用连接并防止重复拉起）
    const infos = await manager.listTools(config)
    // 携带配置返回，供后续按原顺序注册
    return { config, infos }
  } catch (error) {
    // 连接失败写一条主进程日志，不阻断整轮对话
    console.error(`[mcp] 加载 MCP 服务 ${config.name} 失败:`, error)
    // 失败返回 null 占位，保持并发结果与原配置顺序一致
    return null
  }
}

/**
 * 后台预热已启用的 MCP 服务：登录、恢复会话、切换租户后调用，把冷启动耗时从
 * 用户首次发消息时前移，失败只记日志不抛错；连接池会复用预热结果。
 */
export function prewarmMcpTools(manager: McpManager, configs: McpServerConfig[]): void {
  // 仅预热已启用服务，未启用直接跳过
  for (const config of configs) {
    // 跳过禁用项
    if (!config.enabled) continue
    // 不等待结果，单个失败由 listTools 内部记录错误，这里吞掉避免未处理 Promise
    void manager.listTools(config).catch((error) => {
      // 记录预热失败但不影响登录与界面
      console.error(`[mcp] 预热 MCP 服务 ${config.name} 失败:`, error)
    })
  }
}

/** 加载 MCP 工具的可选配置。 */
export interface LoadMcpToolsOptions {
  /** 当前会话工作区根目录；传入后 MCP 返回的图片内容块会落盘到工作区并自动登记为聊天产物。 */
  workspaceRoot?: string
}

/**
 * 从 McpManager 拉取已启用服务的工具列表，转成 ToolRegistry 可注册的 ToolDefinition。
 * 工具名格式：mcp__<服务名>__<原始工具名>，避免不同 MCP 同名工具冲突。
 * 阶段 21R：改为并行连接所有已启用服务，再按原配置顺序注册工具，消除串行冷启动等待。
 * 修复（P1）：支持传入工作区根目录，MCP 返回的图片内容块落盘登记为产物，structuredContent / 资源链接按统一结构传给模型。
 */
export async function loadMcpTools(
  manager: McpManager,
  configs: McpServerConfig[],
  options: LoadMcpToolsOptions = {}
): Promise<ToolDefinition[]> {
  // 收集所有工具
  const tools: ToolDefinition[] = []
  // 已占用的工具名集合，防止清洗后重名
  const usedNames = new Set<string>()
  // 只保留已启用配置并保持原始顺序
  const enabledConfigs = configs.filter((config) => config.enabled)
  // 并行拉取全部服务工具列表，总耗时从各服务之和降为最慢的那个
  const fetched = await Promise.all(enabledConfigs.map((config) => fetchMcpServerTools(manager, config)))
  // 按原始配置顺序注册，保证工具名去重序号稳定可复现
  for (const result of fetched) {
    // 并发结果为空说明该服务连接失败，跳过
    if (!result) continue
    // 解构配置与工具列表
    const { config, infos } = result
    // 原始服务名清洗结果
    const nameSlug = sanitizeName(config.name || '')
    // 清洗后为空或只剩 mcp（纯中文名带 MCP 后缀）时回退 srv_ + 配置 ID 前 6 位，避免 mcp__mcp__ 重复前缀
    const serverSlug =
      !nameSlug || nameSlug === 'mcp'
        ? `srv_${config.id.replace(/[^a-z0-9]/gi, '').slice(0, 6).toLowerCase()}`
        : nameSlug
    // 逐工具转换
    for (const info of infos) {
      // 工具原始名片段，清洗后为空回退 tool
      const toolSlug = sanitizeName(info.name) || 'tool'
      // 基础命名空间名称
      let exposedName = `mcp__${serverSlug}__${toolSlug}`
      // 重名时追加序号
      let index = 2
      // 循环直到唯一
      while (usedNames.has(exposedName)) {
        exposedName = `mcp__${serverSlug}__${toolSlug}_${index}`
        index += 1
      }
      // 记录占用
      usedNames.add(exposedName)
      // 注册工具定义
      tools.push({
        name: exposedName,
        description: `[MCP:${config.name}] ${info.description || info.name}`,
        source: 'mcp',
        inputSchema: normalizeInputSchema(info.inputSchema),
        annotations: info.annotations,
        serverId: config.id,
        originalName: info.name,
        // 阶段 16A：MCP 工具外层执行契约使用与 SDK 请求一致的工具超时
        timeoutMs: AGENT_RUNTIME_LIMITS.mcpToolTimeoutMs,
        execute: async (args: unknown, context?: ToolExecutionContext) => {
          // 阶段 25：官方市场来源的 MCP 调用前先校验个人订阅并预占（同任务幂等）
          const entitlement = await reserveSubscriptionUse('mcp', config.marketItemId)
          // 订阅不可用（未订阅/待审批/到期/次数用完等）直接返回可读错误，不调用外部服务
          if (!entitlement.ok) {
            // 把拒绝原因返回给模型和用户
            return {
              ok: false,
              error: 'SUBSCRIPTION_DENIED',
              data: { message: entitlement.error || '官方 MCP 订阅不可用，请先在市场中订阅' }
            }
          }
          // 调用真实 MCP 工具，透传统一取消信号与超时
          const result = await manager.callTool(config, info.name, args, {
            signal: context?.signal,
            timeoutMs: AGENT_RUNTIME_LIMITS.mcpToolTimeoutMs
          })
          // 阶段 25：官方条目调用失败且本任务尚未成功用过时释放预占，不扣次
          if (!result.ok && config.marketItemId) {
            await releaseSubscriptionUse('mcp', config.marketItemId)
          }
          // 来源标识：MCP 服务名 + 原始工具名
          const source = `${config.name}/${info.name}`
          // 成功结果用不可信内容边界包裹，降低外部内容提示词注入风险
          if (result.ok) {
            // 阶段 25：标记本任务已成功使用该官方条目，任务完成才结算扣 1 次
            if (config.marketItemId) markTaskItemSucceeded('mcp', config.marketItemId)
            // 修复（P1）：先把图片内容块落盘、解析工作区本地资源链接，得到可登记为聊天产物的相对路径
            const { artifactPaths } = resolveMcpArtifacts({
              // 传入工作区根目录，未配置时只保留结构化内容不落盘
              workspaceRoot: options.workspaceRoot,
              // 使用当前 MCP 服务标识作为媒体子目录名
              serverSlug,
              // 图片内容块
              media: result.media,
              // 资源链接块
              resourceLinks: result.resourceLinks
            })
            // 模型可见主载荷：优先 structuredContent，其次文本/摘要
            const modelSource = result.structuredContent !== undefined ? result.structuredContent : result.data
            // 组装紧凑 JSON / 文本说明，并附加 _artifacts 与 _resourceLinks 元信息
            const modelText = buildMcpModelPayloadText(modelSource, artifactPaths, result.resourceLinks ?? [])
            // 包装外部返回数据
            const wrapped = wrapUntrustedContent('mcp_tool_result', source, modelText)
            // 返回包装后的文本结果，并在有产物时通过显式 artifacts 契约登记聊天内联展示
            return {
              ok: true,
              data: { untrusted: true, source, content: wrapped },
              // 顶层 artifacts 会被 loop 的 extractExplicitArtifacts 读取并生成聊天产物
              ...(artifactPaths.length > 0 ? { artifacts: artifactPaths } : {})
            }
          }
          // 失败信息同样可能来自外部服务，包装后再返回
          const wrappedError = wrapUntrustedContent(
            'mcp_tool_result',
            source,
            result.error?.message ?? 'MCP 工具返回错误'
          )
          // 保留错误码与包装后的错误正文
          return {
            ok: false,
            error: result.error?.code ?? 'MCP_TOOL_ERROR',
            data: { untrusted: true, source, content: wrappedError }
          }
        }
      })
    }
  }
  // 返回全部工具
  return tools
}
