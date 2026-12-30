/**
 * 权限门控（阶段 5F 扩展）：
 * - 支持三档权限模式（阶段 5F 修订）：按需确认（默认）/ 始终询问 / 全部允许；
 * - MCP 工具：按需模式下 readOnlyHint=true 且非 destructive 自动放行，其余逐项确认；
 * - 本地文件/命令工具：优先做工作区沙盒校验，工作区外路径必须请求用户授权
 *   （允许一次 / 始终允许 / 拒绝）并写 workspace_audit 审计；全部允许模式自动一次性授权并留审计；
 * - 工作区内的写文件/改文件/执行命令/跑脚本在按需模式下逐项确认；只读文件读取自动放行；
 * - 始终询问模式：所有本地文件/命令工具（含只读）与 MCP 工具都要确认；
 * - 阶段 16B 修订：容器沙箱不可用时，按需确认 / 始终询问模式仍要求逐次二次确认宿主机执行；
 *   全部允许模式按用户已确认的高风险授权自动放行宿主机降级执行并写 workspace_audit 审计；
 * - 细粒度规则（阶段 7）：按工具名 + 参数前缀匹配 allow / deny，命中 deny 直接拦截，命中 allow 跳过确认，
 *   普通工具确认选「始终允许」时由 applyDecision 写入规则并回调持久化；
 * - applyDecision 在用户确认后执行：一次性授权只绑定本次 callId，工作区始终允许写入会话授权表。
 */
import type { PermissionMode } from '@shared/models'
// 阶段 19B：从补丁文本提取涉及路径，做工作区边界与受保护路径校验
import { extractPatchPaths } from '../../shared/apply-patch'
import type { ToolDefinition } from './tool-registry'
import type { SandboxPathInfo, WorkspaceSandbox } from './workspace/sandbox'
// 系统管理工具元数据：区分只读查询与会改动应用配置的写操作
import { isSystemManagementTool, isSystemToolReadOnlyAction } from './tools/system-tool-meta'
// 阶段 16B：容器不可用时的宿主机降级风险提示
import { getHostFallbackRisk } from './security/container-sandbox'
// 阶段 16B：受保护路径扫描与出网行为检测
import { evaluateProtectedPath, findProtectedPathReference } from './security/protected-path'
import { detectNetworkEgress } from './security/network-policy'

/** 细粒度权限规则（阶段 7）：按工具名 + 参数前缀匹配，可由仓储读出或内存注入。 */
export interface PermissionRuleLike {
  /** 工具名 */
  toolName: string
  /** 参数前缀；空串表示匹配该工具全部调用 */
  pattern: string
  /** 规则结论：允许 / 拒绝 */
  decision: 'allow' | 'deny'
}

/** 从工具入参里抽取用于规则匹配的文本（命令、路径或 JSON 字符串）。 */
export function extractPermissionTarget(toolName: string, args: unknown): string {
  // 取参数对象
  const data = args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
  // 命令工具取命令正文
  if (toolName === 'bash_tool') return readText(data.command)
  // 阶段 19C：后台命令取 command 作为规则匹配目标
  if (toolName === 'bash_background_start') return readText(data.command)
  // 阶段 19C：后台输出/停止取 session_id 作为规则匹配目标
  if (toolName === 'bash_background_output' || toolName === 'bash_background_kill') return readText(data.session_id)
  // 文件读写编辑与文档解析取路径
  if (
    toolName === 'file_read' ||
    toolName === 'file_write' ||
    toolName === 'file_edit' ||
    toolName === 'file_glob' ||
    toolName === 'file_grep' ||
    // 阶段 19C：图片查看按路径规则匹配
    toolName === 'image_view' ||
    toolName === 'document_parse'
  ) {
    return readText(data.path)
  }
  // 阶段 19A：网页抓取取 url 作为规则匹配目标
  if (toolName === 'web_fetch') return readText(data.url)
  // Python 脚本取脚本路径或内联代码
  if (toolName === 'run_python_script') return readText(data.path) || readText(data.code)
  // 其他工具序列化整个入参
  try {
    return JSON.stringify(args ?? {})
  } catch {
    // 序列化失败兜底字符串
    return String(args ?? '')
  }
}

/** 生成「始终允许」要保存的参数前缀：命令/路径保存完整值，其余工具存空串（按工具整体允许）。 */
export function derivePermissionPattern(toolName: string, args: unknown): string {
  // 阶段 19B：批量补丁涉及多文件，无法用单一前缀表达，按工具整体允许
  if (toolName === 'apply_patch') return ''
  // 取匹配目标文本
  const target = extractPermissionTarget(toolName, args).trim()
  // 命令与文件路径保留最多 120 字符作为精确前缀
  if (
    toolName === 'bash_tool' ||
    // 阶段 19C：后台命令按命令前缀持久化规则
    toolName === 'bash_background_start' ||
    toolName === 'file_read' ||
    toolName === 'file_write' ||
    toolName === 'file_edit' ||
    toolName === 'file_glob' ||
    toolName === 'file_grep' ||
    // 阶段 19C：图片查看按路径前缀持久化规则
    toolName === 'image_view' ||
    toolName === 'document_parse' ||
    toolName === 'web_fetch' ||
    toolName === 'run_python_script'
  ) {
    return target.slice(0, 120)
  }
  // 其他工具按工具整体允许
  return ''
}

/** 在当前账号规则里查找匹配项：多个命中时取前缀最长（最具体）的一条。 */
export function findMatchingPermissionRule(
  rules: PermissionRuleLike[] | undefined,
  toolName: string,
  args: unknown
): PermissionRuleLike | undefined {
  // 没有规则直接返回
  if (!rules || rules.length === 0) return undefined
  // 取本次调用的匹配目标并去空白
  const target = extractPermissionTarget(toolName, args).trim()
  // 过滤出同工具且前缀匹配的规则
  const matched = rules.filter((rule) => {
    // 工具名必须一致
    if (rule.toolName !== toolName) return false
    // 空前缀匹配该工具全部调用
    if (!rule.pattern) return true
    // 非空前缀要求目标文本以该前缀开头
    return target.startsWith(rule.pattern)
  })
  // 没有命中返回 undefined
  if (matched.length === 0) return undefined
  // 按前缀长度倒序，优先采用更具体的规则
  matched.sort((a, b) => b.pattern.length - a.pattern.length)
  // 返回最具体的一条
  return matched[0]
}

/** 用户对权限请求的结论：允许一次 / 始终允许 / 拒绝。 */
export type PermissionResponse = 'allow_once' | 'always' | 'deny'

/** 权限确认类型：普通工具确认 / 工作区越界授权。 */
export type PermissionKind = 'tool' | 'workspace'

/** 权限检查结论。 */
export interface PermissionDecision {
  /** 是否允许执行（false 表示策略直接拒绝）。 */
  allowed: boolean
  /** 是否需要弹给用户逐项确认。 */
  requiresConfirmation: boolean
  /** 给用户或日志看的原因说明。 */
  reason?: string
  /** 确认类型：普通工具确认 / 工作区越界授权。 */
  kind?: PermissionKind
  /** 越界授权目标绝对路径（多个用顿号连接，供界面展示）。 */
  targetPath?: string
  /** 越界授权目标绝对路径列表（供授权记录与审计使用）。 */
  targetPaths?: string[]
  /** 是否提供「始终允许」选项（仅工作区越界授权为 true）。 */
  allowAlways?: boolean
}

/** 权限门控接口：循环执行工具前调用 check，用户确认后调用 applyDecision。 */
export interface PermissionGate {
  /** 检查工具调用权限；callId 用于一次性授权（如全部允许模式自动放行工作区外路径）。 */
  check(tool: ToolDefinition, args: unknown, callId?: string): Promise<PermissionDecision>
  /** 用户给出确认结论后的回调：记录授权与审计（可选实现）。 */
  applyDecision?(
    tool: ToolDefinition,
    args: unknown,
    callId: string,
    decision: PermissionDecision,
    response: PermissionResponse
  ): Promise<void> | void
}

/** 按需模式下即使工作区内也需要用户确认的高风险动作。 */
const LOCAL_CONFIRM_TOOLS = new Set([
  'file_write',
  'file_edit',
  // 阶段 19B：批量补丁会创建、修改或删除多个文件，按需模式必须确认
  'apply_patch',
  'bash_tool',
  'run_python_script',
  'run_skill_script',
  // 阶段 14C：浏览器点击与填表会产生页面操作，按需模式下需要确认
  'browser_click',
  'browser_type',
  // 阶段 17A：复杂表单、上传、截图落盘与弹窗处理需要确认
  'browser_form',
  'browser_upload',
  // 阶段 21R：原图保存会写入工作区并访问外部网络，按需模式下需要确认
  'browser_save_image',
  'browser_screenshot',
  'browser_dialog',
  // 阶段 19A：网页抓取会访问外部网络，对齐 Claude Code WebFetch，按需模式下需要用户确认
  'web_fetch',
  // 阶段 19C：后台命令会持续执行系统命令并可能常驻，按需模式下必须确认
  'bash_background_start',
  // 阶段 20A：回滚会恢复/删除工作区文件，按需模式下必须确认
  'workspace_rollback'
])

/** 按工具类型生成按需确认原因，集中维护避免多个分支文案不一致。 */
function describeLocalConfirmReason(toolName: string): string {
  // 批量补丁说明影响多个文件
  if (toolName === 'apply_patch') return '批量补丁会创建、修改或删除文件，需要确认'
  // 网页抓取说明访问外部网络
  if (toolName === 'web_fetch') return '网页抓取会访问外部网络，需要确认'
  // 阶段 19C/31：后台命令说明会持续运行（容器沙箱下运行在隔离容器，宿主机降级时运行在宿主机）
  if (toolName === 'bash_background_start') return '后台命令会在隔离容器或宿主机持续运行，需要确认'
  // 阶段 20A：回滚说明会覆盖后续改动
  if (toolName === 'workspace_rollback') return '回滚会恢复或删除工作区文件，并覆盖该命令之后的改动，需要确认'
  // 其余本地写操作保持原说明
  return '本地写操作、脚本执行或命令执行需要确认'
}

/** 判断工具在当前参数下是否需要按需确认（browser_dialog 仅 accept/dismiss 需要，list 为只读）。 */
function requiresLocalConfirm(toolName: string, args: unknown): boolean {
  // 弹窗工具单独按 action 判断
  if (toolName === 'browser_dialog') {
    // 读取 action
    const action = args && typeof args === 'object' ? (args as Record<string, unknown>).action : undefined
    // 只有接受/取消弹窗需要确认
    return action === 'accept' || action === 'dismiss'
  }
  // 其他工具走固定集合
  return LOCAL_CONFIRM_TOOLS.has(toolName)
}

/** 阶段 16B：可能触发宿主机命令执行的工具集合，容器不可用时必须二次确认。 */
const HOST_COMMAND_TOOLS = new Set(['bash_tool', 'bash_background_start', 'run_python_script', 'run_skill_script'])

/** 阶段 16B：提取用于受保护路径扫描的命令或内联代码文本。 */
function extractSensitiveScanText(toolName: string, args: unknown): string {
  // 读取参数对象
  const data = args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
  // shell 命令与后台命令扫描完整命令字符串
  if (toolName === 'bash_tool' || toolName === 'bash_background_start') return readText(data.command)
  // Python 脚本扫描内联代码
  if (toolName === 'run_python_script') return readText(data.code)
  // 其他工具不做文本扫描
  return ''
}

/** 阶段 16B：把出网检测结果转成确认弹窗里的风险提示。 */
function buildNetworkRiskHint(toolName: string, args: unknown): string {
  // 阶段 19A：网页抓取访问外部 URL，明确提示核验目标来源
  if (toolName === 'web_fetch') return '；将访问外部网络 URL，请确认目标来源可信'
  // 仅 shell 命令与后台命令需要提示出网行为
  if (toolName !== 'bash_tool' && toolName !== 'bash_background_start') return ''
  // 取命令文本
  const command = extractSensitiveScanText(toolName, args)
  // 空命令不提示
  if (!command) return ''
  // 检测出网行为
  const info = detectNetworkEgress(command)
  // 未检测到直接返回空串
  if (!info.detected) return ''
  // 返回可读风险提示，附当前策略模式
  return `；检测到出网行为（${info.summary}），当前出网策略为 ${info.policy}，请确认目标可信`
}

/** 读取对象参数里的字符串字段并去空白。 */
function readText(value: unknown): string {
  // 非字符串按空串处理
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 提取本地文件/命令工具需要做工作区边界校验的路径参数。
 * 返回 null 表示该工具不走工作区边界判断（MCP / Skill / 其他工具）；
 * 返回数组（可能为空）表示需要校验这些路径（空数组表示默认位于工作区内）。
 */
function extractWorkspacePaths(toolName: string, args: unknown): string[] | null {
  // 读取参数对象
  const data = args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
  // 文件读写编辑与文档解析：校验 path
  if (
    toolName === 'file_read' ||
    toolName === 'file_write' ||
    toolName === 'file_edit' ||
    toolName === 'file_glob' ||
    toolName === 'file_grep' ||
    // 阶段 19C：图片查看校验工作区内图片路径
    toolName === 'image_view' ||
    toolName === 'document_parse'
  ) {
    // 取 path 参数，空串交给工具自身报缺少参数（file_glob/file_grep 空路径表示工作区根目录）
    const path = readText(data.path)
    // 有路径才参与边界校验
    return path ? [path] : []
  }
  // Python 脚本：校验脚本 path 与可选 cwd
  if (toolName === 'run_python_script') {
    // 汇总非空路径
    return [readText(data.path), readText(data.cwd)].filter(Boolean)
  }
  // 系统命令与后台启动命令：只校验可选 cwd（命令本身由系统 shell 解释，无法静态限定路径）
  if (toolName === 'bash_tool' || toolName === 'bash_background_start') {
    // 取 cwd 参数
    const cwd = readText(data.cwd)
    // 有 cwd 才校验，未传默认工作区根目录
    return cwd ? [cwd] : []
  }
  // 阶段 19C：后台输出/停止只操作本工作区会话，不涉及额外路径
  if (toolName === 'bash_background_output' || toolName === 'bash_background_kill') {
    // 返回空路径数组，按工作区内本地只读/控制动作处理
    return []
  }
  // 阶段 19B：批量补丁解析所有文件头路径，统一校验工作区边界与受保护路径
  if (toolName === 'apply_patch') {
    // 原始补丁文本（解析失败时返回空数组，由工具本身返回可读解析错误）
    const patch = typeof data.patch === 'string' ? data.patch : ''
    // 提取并去重路径
    return [...new Set(extractPatchPaths(patch))]
  }
  // 阶段 17A：浏览器上传文件校验全部 paths
  if (toolName === 'browser_upload') {
    // 过滤字符串路径
    return Array.isArray(data.paths)
      ? data.paths.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
      : []
  }
  // 阶段 17A：浏览器截图写入 path 校验工作区边界
  if (toolName === 'browser_screenshot') {
    // 取可选 path
    const path = readText(data.path)
    // 有 path 才参与越界校验，未传默认写入工作区内部目录
    return path ? [path] : []
  }
  // 阶段 21R：原图保存写入 path 校验工作区边界
  if (toolName === 'browser_save_image') {
    // 取可选 path
    const path = readText(data.path)
    // 有 path 才参与越界校验，未传默认写入工作区 images 目录
    return path ? [path] : []
  }
  // 其余工具不走工作区路径校验
  return null
}

/** 默认权限门控策略（实现见文件头注释）。 */
export class DefaultPermissionGate implements PermissionGate {
  /** 当前会话的工作区沙盒；测试或未接工作区时可为空。 */
  private readonly sandbox?: WorkspaceSandbox
  /** 当前权限模式：默认按需确认，保持既有行为兼容。 */
  readonly mode: PermissionMode
  /** 当前账号的细粒度规则列表（阶段 7）；始终允许后会在内存中同步追加。 */
  private readonly rules: PermissionRuleLike[]
  /** 新增规则时的持久化回调（阶段 7）。 */
  private readonly onRuleSave?: (rule: PermissionRuleLike) => void

  /** 创建门控实例，可选注入工作区沙盒、权限模式与细粒度规则（阶段 7）。 */
  constructor(
    options: {
      sandbox?: WorkspaceSandbox
      mode?: PermissionMode
      rules?: PermissionRuleLike[]
      onRuleSave?: (rule: PermissionRuleLike) => void
    } = {}
  ) {
    // 保存沙盒引用
    this.sandbox = options.sandbox
    // 未传模式时按需确认
    this.mode = options.mode ?? 'on_demand'
    // 复制规则数组，避免修改调用方原始数据
    this.rules = [...(options.rules ?? [])]
    // 保存规则持久化回调
    this.onRuleSave = options.onRuleSave
  }

  /** 检查工具调用权限。 */
  async check(tool: ToolDefinition, args: unknown, callId?: string): Promise<PermissionDecision> {
    // 阶段 7：先匹配细粒度规则；明确拒绝的规则优先级最高
    const matchedRule = findMatchingPermissionRule(this.rules, tool.name, args)
    // 命中拒绝规则直接拦截，不进入任何确认流程
    if (matchedRule?.decision === 'deny') {
      return {
        allowed: false,
        requiresConfirmation: false,
        reason: `命中本地权限规则：始终拒绝 ${tool.name}${matchedRule.pattern ? `（${matchedRule.pattern}）` : ''}`
      }
    }
    // 阶段 16B：命令与内联代码中的受保护路径引用直接拒绝，不受权限模式与始终允许规则绕过
    const scanText = extractSensitiveScanText(tool.name, args)
    // 有可扫描文本时执行受保护路径扫描
    if (scanText) {
      // 查找是否引用 .git / .env / 密钥等路径
      const protectedRef = findProtectedPathReference(scanText)
      // 命中即拒绝并记录审计
      if (protectedRef) {
        // 有沙盒与调用 ID 时写入审计
        if (this.sandbox && callId) {
          try {
            // 写入拒绝审计
            this.sandbox.recordAudit({
              callId,
              toolName: tool.name,
              targetPath: protectedRef.token.slice(0, 240),
              decision: 'deny',
              detail: protectedRef.result.reason ?? '受保护路径拒绝访问'
            })
          } catch {
            // 审计失败不影响拒绝
          }
        }
        // 返回策略拒绝结果
        return {
          allowed: false,
          requiresConfirmation: false,
          reason: `${protectedRef.result.reason ?? '受保护路径禁止访问'}（命中片段「${protectedRef.token}」）`
        }
      }
    }
    // 阶段 16B：命令类工具在容器不可用时的降级风险信息
    const hostFallbackRisk = HOST_COMMAND_TOOLS.has(tool.name) ? getHostFallbackRisk() : { requiresConfirmation: false }
    // 阶段 16B：出网行为提示文本，追加到确认原因中
    const networkHint = buildNetworkRiskHint(tool.name, args)
    // 如果注入了工作区沙盒，本地文件/命令工具先走边界校验
    if (this.sandbox) {
      // 提取本工具涉及的工作区路径（null 表示不适用）
      const pathInputs = extractWorkspacePaths(tool.name, args)
      // 需要做工作区边界校验
      if (pathInputs !== null) {
        // 解析全部路径，空路径或非法路径直接走策略拒绝
        let evaluation: { paths: SandboxPathInfo[]; outside: SandboxPathInfo[] }
        try {
          // 沙盒批量解析并检出越界路径
          evaluation = this.sandbox.evaluate(pathInputs)
        } catch (error) {
          // 路径解析失败（如空路径）按拒绝返回
          return {
            allowed: false,
            requiresConfirmation: false,
            reason: error instanceof Error ? error.message : '路径解析失败'
          }
        }
        // 阶段 16B：先检查全部路径是否命中受保护路径，命中即拒绝并留审计
        for (const item of evaluation.paths) {
          // 评估字面路径与符号链接真实路径
          const protectedResult = evaluateProtectedPath(item.absPath, this.sandbox.root)
          // 命中受保护路径直接拒绝
          if (protectedResult.protected) {
            // 有调用 ID 时写审计
            if (callId) {
              try {
                // 写入拒绝审计
                this.sandbox.recordAudit({
                  callId,
                  toolName: tool.name,
                  targetPath: item.absPath,
                  decision: 'deny',
                  detail: protectedResult.reason ?? '受保护路径拒绝访问'
                })
              } catch {
                // 审计失败不影响拒绝
              }
            }
            // 返回策略拒绝
            return {
              allowed: false,
              requiresConfirmation: false,
              reason: protectedResult.reason ?? '受保护路径禁止访问'
            }
          }
        }
        // 越界且没有「始终允许」授权的路径都需要请求用户授权
        const unauthorized = evaluation.outside.filter(
          (item) => !this.sandbox!.isAlwaysGranted(item.absPath)
        )
        // 存在未授权越界路径：按权限模式决定弹窗或自动授权
        if (unauthorized.length > 0) {
          // 目标绝对路径列表
          const targetPaths = unauthorized.map((item) => item.absPath)
          // 全部允许模式：自动记录本次调用的一次性授权并留审计，不再弹窗（阶段 16B 修订：容器不可用时的宿主机降级也一并自动放行）
          if (this.mode === 'allow_all') {
            // 没有 callId 时无法绑定一次性授权，保守回退到弹窗确认
            if (callId) {
              // 绑定本次工具调用的一次性授权，保证 local-tools 的 isAllowed 纵深校验通过
              this.sandbox.approveOnce(callId, targetPaths)
              // 容器降级时在审计说明里追加宿主机执行提示，便于事后追溯本次执行的隔离强度
              const fallbackNote = hostFallbackRisk.requiresConfirmation
                ? '；容器沙箱不可用，本次命令类工具自动降级为宿主机执行（隔离强度降低）'
                : ''
              // 逐个越界目标写审计，说明是全部允许模式自动放行
              for (const targetPath of targetPaths) {
                this.sandbox.recordAudit({
                  callId,
                  toolName: tool.name,
                  targetPath,
                  decision: 'allow_all',
                  detail: `用户已开启「全部允许」权限模式，工作区外访问自动授权${fallbackNote}`
                })
              }
              // 直接放行，不请求确认；容器不可用时在放行原因里保留降级警告文本
              return {
                allowed: true,
                requiresConfirmation: false,
                reason: hostFallbackRisk.requiresConfirmation
                  ? `全部允许模式：工作区外访问自动授权；${hostFallbackRisk.warning}`
                  : '全部允许模式：工作区外访问自动授权'
              }
            }
          }
          // 写操作/命令执行额外提示风险
          const extraRisk = requiresLocalConfirm(tool.name, args)
            ? '；该工具会写入文件、上传文件或执行页面操作，请确认目标可信'
            : ''
          // 阶段 16B：容器不可用时明确警告并禁止选择始终允许，必须逐次确认宿主机执行
          const fallbackHint = hostFallbackRisk.requiresConfirmation
            ? `；${hostFallbackRisk.warning}`
            : ''
          // 返回越界授权结论
          return {
            allowed: true,
            requiresConfirmation: true,
            kind: 'workspace',
            targetPath: targetPaths.join('、'),
            targetPaths,
            allowAlways: !hostFallbackRisk.requiresConfirmation,
            reason: `目标路径超出当前工作区「${this.sandbox.root}」，需要授权访问：${targetPaths.join('、')}${extraRisk}${networkHint}${fallbackHint}`
          }
        }
        // 阶段 16B 修订：容器不可用时，按需确认 / 始终询问模式仍必须二次确认宿主机降级执行；
        // 「全部允许」模式已由用户在开启时确认高风险授权，这里自动放行并写审计，避免每条命令重复弹窗
        if (hostFallbackRisk.requiresConfirmation) {
          // 全部允许模式：自动降级为宿主机执行，不再逐次弹窗
          if (this.mode === 'allow_all') {
            // 有调用 ID 时写入审计，标记本次降级执行
            if (callId) {
              try {
                // 记录全部允许模式下的宿主机降级执行
                this.sandbox.recordAudit({
                  callId,
                  toolName: tool.name,
                  targetPath: this.sandbox.root,
                  decision: 'allow_all',
                  detail: '用户已开启「全部允许」权限模式，容器沙箱不可用时自动降级为宿主机执行（隔离强度降低）'
                })
              } catch {
                // 审计写入失败不影响本次放行
              }
            }
            // 放行并在原因中保留容器降级警告，工具结果也会带 sandboxWarning 标注宿主机执行
            return {
              allowed: true,
              requiresConfirmation: false,
              reason: `全部允许模式：容器沙箱不可用，自动降级为宿主机执行；${hostFallbackRisk.warning}${networkHint}`
            }
          }
          // 其他模式保持原有二次确认，且禁止建立始终允许规则
          return {
            allowed: true,
            requiresConfirmation: true,
            kind: 'tool',
            allowAlways: false,
            reason: `${hostFallbackRisk.warning}${networkHint}`
          }
        }
        // 阶段 7：工作区内命中「始终允许」规则，直接放行且不再弹窗
        if (matchedRule?.decision === 'allow') {
          return { allowed: true, requiresConfirmation: false, reason: '命中本地权限规则：始终允许' }
        }
        // 全部允许模式：工作区内的本地工具全部放行
        if (this.mode === 'allow_all') {
          return { allowed: true, requiresConfirmation: false, reason: '全部允许模式：本地工具自动放行' }
        }
        // 始终询问模式：工作区内的所有本地文件/命令工具（含只读）都要确认
        if (this.mode === 'always_ask') {
          return {
            allowed: true,
            requiresConfirmation: true,
            kind: 'tool',
            // 存在出网行为时禁止始终允许，要求逐次确认
            allowAlways: networkHint.length === 0,
            reason: `「始终询问」模式下本地文件操作或命令执行需要确认${networkHint}`
          }
        }
        // 按需模式下工作区内的写操作/命令执行仍需普通确认
        if (requiresLocalConfirm(tool.name, args)) {
          return {
            allowed: true,
            requiresConfirmation: true,
            kind: 'tool',
            // 阶段 7：允许用户选择「始终允许」为该工具/参数前缀建立规则；出网行为逐次确认
            allowAlways: networkHint.length === 0,
            reason: `${describeLocalConfirmReason(tool.name)}${networkHint}`
          }
        }
        // 按需模式下工作区内的只读文件操作自动放行
        return { allowed: true, requiresConfirmation: false, reason: '工作区内只读文件操作自动放行' }
      }
    }
    // 阶段 16B 修订：未走工作区沙盒的命令类工具（例如 Skill）容器不可用时，全部允许模式自动放行，其余模式必须显式确认
    if (hostFallbackRisk.requiresConfirmation) {
      // 全部允许模式：自动降级为宿主机执行并留审计
      if (this.mode === 'allow_all') {
        // 有沙盒与调用 ID 时写审计
        if (this.sandbox && callId) {
          try {
            // 记录全部允许模式下的宿主机降级执行
            this.sandbox.recordAudit({
              callId,
              toolName: tool.name,
              targetPath: this.sandbox.root,
              decision: 'allow_all',
              detail: '用户已开启「全部允许」权限模式，容器沙箱不可用时自动降级为宿主机执行（隔离强度降低）'
            })
          } catch {
            // 审计写入失败不影响本次放行
          }
        }
        // 放行并保留容器降级警告
        return {
          allowed: true,
          requiresConfirmation: false,
          reason: `全部允许模式：容器沙箱不可用，自动降级为宿主机执行；${hostFallbackRisk.warning}${networkHint}`
        }
      }
      // 其他模式保持原有二次确认，且禁止建立始终允许规则
      return {
        allowed: true,
        requiresConfirmation: true,
        kind: 'tool',
        allowAlways: false,
        reason: `${hostFallbackRisk.warning}${networkHint}`
      }
    }
    // 阶段 7：未走沙盒的工具（MCP / Skill 等）命中「始终允许」规则也直接放行
    if (matchedRule?.decision === 'allow') {
      return { allowed: true, requiresConfirmation: false, reason: '命中本地权限规则：始终允许' }
    }
    // 全部允许模式：MCP 与其他工具全部自动放行
    if (this.mode === 'allow_all') {
      return { allowed: true, requiresConfirmation: false, reason: '全部允许模式：工具调用自动放行' }
    }
    // 平台自管理工具：会修改定时任务、智能体、权限规则等应用配置，写操作必须用户确认
    if (isSystemManagementTool(tool.name)) {
      // 始终询问模式：系统管理工具无论读写都确认
      if (this.mode === 'always_ask') {
        return {
          allowed: true,
          requiresConfirmation: true,
          kind: 'tool',
          // 允许用户建立始终允许规则
          allowAlways: true,
          reason: '「始终询问」模式下管理应用配置需要确认'
        }
      }
      // 按需确认模式：写操作确认，只读查询自动放行
      if (!isSystemToolReadOnlyAction(tool.name, args)) {
        return {
          allowed: true,
          requiresConfirmation: true,
          kind: 'tool',
          // 允许用户建立始终允许规则
          allowAlways: true,
          reason: '该操作会修改应用配置或数据，需要确认'
        }
      }
      // 只读查询直接放行
      return { allowed: true, requiresConfirmation: false, reason: '系统管理只读查询自动放行' }
    }
    // MCP 工具按协议注解判断
    if (tool.source === 'mcp') {
      // 始终询问模式：所有 MCP 调用都需要确认
      if (this.mode === 'always_ask') {
        return {
          allowed: true,
          requiresConfirmation: true,
          kind: 'tool',
          // 阶段 7：允许用户为 MCP 工具建立始终允许规则
          allowAlways: true,
          reason: '「始终询问」模式下外部工具调用需要确认'
        }
      }
      // 明确只读且非破坏性：自动放行
      if (tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true) {
        return { allowed: true, requiresConfirmation: false, reason: '只读 MCP 工具自动放行' }
      }
      // 破坏性工具：要求确认
      if (tool.annotations?.destructiveHint === true) {
        return {
          allowed: true,
          requiresConfirmation: true,
          kind: 'tool',
          // 阶段 7：允许用户为该 MCP 工具建立始终允许规则
          allowAlways: true,
          reason: '该 MCP 工具声明了破坏性操作'
        }
      }
      // 未声明注解的第三方 MCP 工具：默认逐项确认
      return {
        allowed: true,
        requiresConfirmation: true,
        kind: 'tool',
        // 阶段 7：允许用户为该 MCP 工具建立始终允许规则
        allowAlways: true,
        reason: '未声明只读的 MCP 工具需要确认'
      }
    }
    // 始终询问模式：无沙盒时本地高风险工具及所有其他工具也需要确认（保守策略）
    if (this.mode === 'always_ask') {
      return {
        allowed: true,
        requiresConfirmation: true,
        kind: 'tool',
        // 阶段 7：允许用户建立始终允许规则
        allowAlways: true,
        reason: '「始终询问」模式下工具调用需要确认'
      }
    }
    // 本地/Skill 高风险工具需要普通确认（不区分 source，按工具名收敛）
    if (requiresLocalConfirm(tool.name, args)) {
      return {
        allowed: true,
        requiresConfirmation: true,
        kind: 'tool',
        // 阶段 7：允许用户建立始终允许规则
        allowAlways: true,
        // 阶段 19A：网页抓取等工具附上风险提示，其他本地工具保持原说明
        reason: `${describeLocalConfirmReason(tool.name)}${networkHint}`
      }
    }
    // 其余技能/只读工具放行
    return { allowed: true, requiresConfirmation: false, reason: '只读或内置能力自动放行' }
  }

  /** 用户确认后落授权与审计：工作区越界写授权表，普通工具「始终允许」写细粒度规则（阶段 7）。 */
  applyDecision(
    tool: ToolDefinition,
    args: unknown,
    callId: string,
    decision: PermissionDecision,
    response: PermissionResponse
  ): void {
    // 阶段 7：普通工具确认里选择「始终允许」，保存按工具名 + 参数前缀匹配的规则
    if (decision.kind === 'tool' && response === 'always') {
      // 生成规则参数前缀
      const rule: PermissionRuleLike = {
        toolName: tool.name,
        pattern: derivePermissionPattern(tool.name, args),
        decision: 'allow'
      }
      // 查找内存中是否已有同规则
      const index = this.rules.findIndex(
        (item) => item.toolName === rule.toolName && item.pattern === rule.pattern
      )
      // 已存在则更新结论
      if (index >= 0) this.rules[index] = rule
      // 否则追加到内存
      else this.rules.push(rule)
      // 调持久化回调把规则写入本地库
      try {
        this.onRuleSave?.(rule)
      } catch {
        // 规则落库失败不影响本次放行
      }
      // 普通工具确认无需沙盒审计
      return
    }
    // 没有沙盒或不是越界授权时无需处理
    if (!this.sandbox || decision.kind !== 'workspace') return
    // 取本次授权的目标绝对路径列表
    const targetPaths = decision.targetPaths ?? (decision.targetPath ? [decision.targetPath] : [])
    // 没有目标路径直接返回
    if (targetPaths.length === 0) return
    // 始终允许：写入会话授权表，并对每个目标留审计
    if (response === 'always') {
      // 持久化授权
      this.sandbox.grantAlways(targetPaths)
      // 逐个目标写审计
      for (const targetPath of targetPaths) {
        this.sandbox.recordAudit({
          callId,
          toolName: tool.name,
          targetPath,
          decision: 'always',
          detail: decision.reason
        })
      }
      return
    }
    // 允许一次：只绑定本次 callId，并留审计
    if (response === 'allow_once') {
      // 记录本次调用的一次性授权
      this.sandbox.approveOnce(callId, targetPaths)
      // 逐个目标写审计
      for (const targetPath of targetPaths) {
        this.sandbox.recordAudit({
          callId,
          toolName: tool.name,
          targetPath,
          decision: 'allow_once',
          detail: decision.reason
        })
      }
      return
    }
    // 其余（拒绝）也留审计，便于追溯模型尝试访问过的工作区外路径
    for (const targetPath of targetPaths) {
      this.sandbox.recordAudit({
        callId,
        toolName: tool.name,
        targetPath,
        decision: 'deny',
        detail: decision.reason
      })
    }
  }
}