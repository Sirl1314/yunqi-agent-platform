/**
 * 生命周期 Hook 执行引擎（阶段 16C）：
 * - 参考 Claude Hooks 事件模型，支持 PreToolUse / PostToolUse / Stop / PreCompact / SubagentStart / SubagentStop；
 * - 配置来源包括用户自定义（本地 SQLite）与 Skill 插件 manifest.json 声明；
 * - 插件来源默认只加载 official / verified 且已启用 Skill 的 Hook，社区来源一律禁用并标注原因；
 * - 命令通过 spawn(command, args) 直接执行，不经过 shell 拼接，环境变量走白名单，防止宿主密钥泄漏；
 * - 支持阻断（退出码 2 或 JSON decision=block）、修改 PreToolUse 参数、注入上下文与全量审计回调。
 */
import { spawn } from 'node:child_process'
import { basename, isAbsolute, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  HookConfigView,
  LifecycleHookEvent,
  McpTrustLevel
} from '@shared/models'
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
import { listSkillPackages } from '../local-db/repositories/skill-packages'
import { listUserHooks } from '../local-db/repositories/agent-hooks'
import { killProcessTree } from './security/process-tree'

/** 单次 Hook 执行审计记录。 */
export interface HookAuditRecord {
  // Hook 配置 ID
  hookId: string
  // Hook 显示名
  hookName: string
  // 触发事件
  event: LifecycleHookEvent
  // 来源：用户 / Skill 插件
  source: 'user' | 'skill'
  // Skill 名称（插件来源时存在）
  skillName?: string
  // 插件信任等级（插件来源时存在）
  trustLevel?: McpTrustLevel
  // 关联的工具调用 ID（工具事件时存在）
  callId?: string
  // 关联的工具名（工具事件时存在）
  toolName?: string
  // 最终决策：放行 / 阻断 / 修改参数 / 执行异常
  decision: 'allow' | 'block' | 'modify' | 'error'
  // 决策或错误说明
  reason: string
  // 执行耗时毫秒
  durationMs: number
}

/** 规范化后的 Hook 定义（只包含可执行的字段）。 */
export interface HookDefinition {
  // 配置 ID
  id: string
  // 显示名称
  name: string
  // 触发事件
  event: LifecycleHookEvent
  // 匹配规则
  matcher: string
  // 可执行命令
  command: string
  // 命令参数
  args: string[]
  // 超时毫秒
  timeoutMs: number
  // 是否启用
  enabled: boolean
  // 来源
  source: 'user' | 'skill'
  // Skill 名称
  skillName?: string
  // 插件信任等级
  trustLevel?: McpTrustLevel
  // 补充说明
  description?: string
}

/** Hook 输入载荷的公共字段。 */
export interface LifecycleHookPayloadBase {
  // 当前会话 ID
  conversationId: string
  // 会话工作区根目录（同时作为 Hook 子进程 cwd）
  workspaceRoot: string
  // 当前步骤序号（可选）
  step?: number
  // 工具调用事件：工具名
  toolName?: string
  // 工具调用事件：调用 ID
  callId?: string
  // 工具调用事件：当前工具参数
  toolInput?: unknown
  // 工具调用事件：执行结果
  toolResult?: unknown
  // 工具调用事件：是否成功
  toolOk?: boolean
  // 工具调用事件：耗时毫秒
  toolDurationMs?: number
  // 压缩事件：触发原因
  compactReason?: 'budget' | 'context_error'
  // 压缩事件：压缩前估算 token 数
  estimatedTokens?: number
  // 压缩事件：压缩前消息数
  messageCount?: number
  // 子 Agent 事件：子 Agent 类型
  subagentType?: string
  // 子 Agent 事件：任务摘要
  task?: string
  // 子 Agent 事件：结果或错误摘要
  resultPreview?: string
  // 子 Agent 事件：耗时毫秒
  durationMs?: number
  // Stop 事件：结束状态
  status?: string
  // Stop 事件：模型本轮收尾文本
  finalText?: string
}

/** 单个事件派发后的聚合结果。 */
export interface LifecycleHookOutcome {
  // 是否被任一 Hook 阻断
  blocked: boolean
  // 阻断原因
  reason: string
  // PreToolUse 修改后的完整工具参数（仅当 Hook 返回对象型 updatedArgs）
  updatedArgs?: Record<string, unknown>
  // 注入模型的上下文提示（已带 Hook 名称前缀并截断）
  contextNotes: string[]
  // 本次事件执行的 Hook 结果明细
  executed: Array<{
    // Hook 名称
    name: string
    // 决策
    decision: 'allow' | 'block' | 'modify' | 'error'
    // 说明
    reason: string
  }>
}

/** 生命周期 Hook 执行器接口：由 HookManager 组合，主循环通过统一方法调用。 */
export interface LifecycleHookExecutor {
  // 派发一个生命周期事件并返回聚合结果
  run(event: LifecycleHookEvent, payload: LifecycleHookPayloadBase): Promise<LifecycleHookOutcome>
}

/** 构造空结果，供未注入 Hook 时快速返回。 */
export function createEmptyHookOutcome(): LifecycleHookOutcome {
  // 默认放行、无修改、无上下文、无执行记录
  return { blocked: false, reason: '', contextNotes: [], executed: [] }
}

/** 仅透传给 Hook 子进程的最小系统环境变量白名单。 */
const HOOK_SAFE_ENV_KEYS = [
  // 可执行文件搜索路径
  'PATH',
  'Path',
  // Windows 可执行扩展名解析
  'PATHEXT',
  // Windows 系统目录
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'WINDIR',
  // 命令解释器路径（仅作为环境信息，不用于 shell 启动）
  'ComSpec',
  'COMSPEC',
  // 用户目录与临时目录（脚本运行时需要）
  'HOME',
  'USERPROFILE',
  'TMP',
  'TEMP',
  'TMPDIR',
  // 语言与区域设置
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  // 操作系统标识
  'OS'
]

/** 禁止作为插件 Hook 启动命令的 shell 解释器名称。 */
const FORBIDDEN_PLUGIN_SHELLS = new Set([
  // POSIX shell
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  // Windows 脚本宿主与 PowerShell
  'cmd',
  'powershell',
  'pwsh',
  'wscript',
  'cscript'
])

/** 判断命令是否指向 shell 解释器（插件来源禁止）。 */
export function isShellHookCommand(command: string): boolean {
  // 去掉首尾空白与引号
  const cleaned = command.trim().replace(/^["']|["']$/g, '')
  // 取可执行文件名并去掉扩展名
  const base = basename(cleaned).toLowerCase().replace(/\.(exe|cmd|bat|com)$/i, '')
  // 命中黑名单视为 shell
  return FORBIDDEN_PLUGIN_SHELLS.has(base)
}

/** 匹配 Hook matcher：空串或 * 匹配全部；支持逗号分隔与 * 通配符。 */
export function matchHookMatcher(matcher: string | undefined, value: string): boolean {
  // 规则去空白
  const pattern = (matcher ?? '').trim()
  // 空规则 / 全部通配直接匹配
  if (!pattern || pattern === '*') return true
  // 按逗号拆分多个候选
  const parts = pattern.split(',').map((item) => item.trim()).filter(Boolean)
  // 逐条尝试
  for (const part of parts) {
    // 单个 * 匹配全部
    if (part === '*') return true
    // 转义正则特殊字符后把 \* 替换成 .* 构造通配正则
    const regexSource = part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
    // 忽略大小写匹配目标值
    if (new RegExp(`^${regexSource}$`, 'i').test(value)) return true
  }
  // 全部不匹配
  return false
}

/** 构造 Hook 子进程安全环境变量。 */
function buildHookEnv(meta: {
  event: LifecycleHookEvent
  hookName: string
  workspaceRoot: string
  conversationId: string
}): Record<string, string> {
  // 结果环境对象
  const env: Record<string, string> = {}
  // 只继承白名单中的宿主环境变量
  for (const key of HOOK_SAFE_ENV_KEYS) {
    // 有值才写入
    const value = process.env[key]
    if (typeof value === 'string' && value.length > 0) env[key] = value
  }
  // 注入 Hook 元信息，方便脚本按事件分支
  env.FANG_HOOK_EVENT = meta.event
  env.FANG_HOOK_NAME = meta.hookName
  env.FANG_WORKSPACE_ROOT = meta.workspaceRoot
  env.FANG_CONVERSATION_ID = meta.conversationId
  // 返回环境对象
  return env
}

/** 解析命令路径：相对路径按工作区根目录解析，纯命令名交给 PATH。 */
function resolveHookCommand(command: string, workspaceRoot: string): string {
  // 已替换占位符后的命令
  const cleaned = command.trim()
  // 绝对路径直接返回
  if (isAbsolute(cleaned)) return cleaned
  // 含路径分隔符的相对路径按工作区解析
  if (cleaned.includes('/') || cleaned.includes('\\')) return resolve(workspaceRoot, cleaned)
  // 纯命令名走 PATH
  return cleaned
}

/** 把 stdout 文本解析成 Hook 输出对象；解析失败返回 null。 */
function parseHookStdout(stdout: string): {
  decision: 'allow' | 'block' | 'modify'
  reason: string
  updatedArgs?: Record<string, unknown>
  additionalContext: string
} | null {
  // 去掉首尾空白
  const trimmed = stdout.trim()
  // 空输出视为无指令
  if (!trimmed) return null
  // 只解析 JSON 对象输出
  let parsed: unknown
  try {
    // JSON 解析
    parsed = JSON.parse(trimmed)
  } catch {
    // 非 JSON 输出按无指令处理
    return null
  }
  // 必须是非数组对象
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  // 顶层与 hookSpecificOutput 兼容读取
  const record = parsed as Record<string, unknown>
  const specific =
    record.hookSpecificOutput && typeof record.hookSpecificOutput === 'object' && !Array.isArray(record.hookSpecificOutput)
      ? (record.hookSpecificOutput as Record<string, unknown>)
      : {}
  // 读取决策字符串并归一化
  const rawDecision = String(record.decision ?? specific.decision ?? '').trim().toLowerCase()
  // 归一化决策：block/deny 为阻断，modify 为修改参数，其余为放行
  const decision: 'allow' | 'block' | 'modify' =
    rawDecision === 'block' || rawDecision === 'deny' ? 'block' : rawDecision === 'modify' ? 'modify' : 'allow'
  // 读取原因
  const reason = String(record.reason ?? record.message ?? specific.reason ?? '').trim()
  // 读取上下文
  const additionalContext = String(
    record.additionalContext ?? record.context ?? specific.additionalContext ?? specific.context ?? ''
  ).trim()
  // 读取修改后的参数对象
  const rawUpdatedArgs = record.updatedArgs ?? record.updatedInput ?? specific.updatedArgs ?? specific.updatedInput
  // 只接受普通对象型参数
  const updatedArgs =
    rawUpdatedArgs && typeof rawUpdatedArgs === 'object' && !Array.isArray(rawUpdatedArgs)
      ? (rawUpdatedArgs as Record<string, unknown>)
      : undefined
  // 返回解析结果
  return { decision, reason, updatedArgs, additionalContext }
}

/** 单次 Hook 子进程执行结果。 */
interface HookProcessResult {
  // 退出码（异常或超时为 null）
  code: number | null
  // 标准输出
  stdout: string
  // 标准错误
  stderr: string
  // 执行异常：spawn 失败 / 超时 / 取消
  error?: 'spawn' | 'timeout' | 'cancelled'
  // 异常说明
  errorMessage?: string
}

/** 执行一次 Hook 子进程，带超时、取消、输出上限与进程树终止。 */
function runHookProcess(
  definition: HookDefinition,
  workspaceRoot: string,
  input: Record<string, unknown>,
  conversationId: string,
  signal?: AbortSignal
): Promise<HookProcessResult> {
  // 返回 Promise 统一结算
  return new Promise<HookProcessResult>((resolvePromise) => {
    // 已结算标记，避免 close/error/timeout 重复结算
    let settled = false
    // 标准输出缓冲
    let stdout = ''
    // 标准错误缓冲
    let stderr = ''
    // 输出读取字符上限（留两倍余量用于异常提示）
    const outputLimit = AGENT_RUNTIME_LIMITS.hookOutputMaxChars * 2
    // 计时器句柄（提前返回路径不会创建，清理函数需允许 undefined）
    // eslint-disable-next-line prefer-const -- 提前 return 时 finish 会先于赋值读取 timer
    let timer: ReturnType<typeof setTimeout> | undefined
    // 子进程句柄
    let child: ReturnType<typeof spawn> | undefined
    // 是否因取消或超时主动终止
    let terminatedBy: 'timeout' | 'cancelled' | undefined

    /** 清理定时器与取消监听并结算 Promise。 */
    const finish = (result: HookProcessResult): void => {
      // 已结算直接忽略
      if (settled) return
      // 标记已结算
      settled = true
      // 清理超时定时器
      if (timer) clearTimeout(timer)
      // 移除取消监听
      signal?.removeEventListener('abort', onAbort)
      // 返回结果
      resolvePromise(result)
    }

    /** 取消回调：终止子进程树并按取消结算。 */
    const onAbort = (): void => {
      // 标记终止来源
      terminatedBy = 'cancelled'
      // 终止整棵进程树
      killProcessTree(child)
      // 立即结算，避免等待 close 延迟
      finish({ code: null, stdout, stderr, error: 'cancelled', errorMessage: 'Hook 执行已取消' })
    }

    // 已取消直接返回
    if (signal?.aborted) {
      finish({ code: null, stdout: '', stderr: '', error: 'cancelled', errorMessage: 'Hook 执行已取消' })
      return
    }
    // 监听取消信号
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      // 启动子进程：不经 shell，工作目录固定为工作区根目录
      child = spawn(resolveHookCommand(definition.command, workspaceRoot), definition.args, {
        cwd: workspaceRoot,
        env: buildHookEnv({
          event: definition.event,
          hookName: definition.name,
          workspaceRoot,
          conversationId
        }),
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch (error) {
      // spawn 同步异常按执行错误结算（fail-open）
      finish({
        code: null,
        stdout: '',
        stderr: '',
        error: 'spawn',
        errorMessage: error instanceof Error ? error.message : 'Hook 启动失败'
      })
      return
    }

    // 子进程启动异常（例如命令不存在）
    child.on('error', (error) => {
      // 已因取消/超时结算时忽略
      if (settled) return
      // 启动失败结算
      finish({
        code: null,
        stdout,
        stderr,
        error: 'spawn',
        errorMessage: error instanceof Error ? error.message : 'Hook 启动失败'
      })
    })

    // 收集标准输出（截断到上限）
    child.stdout?.on('data', (chunk: Buffer | string) => {
      // 未达上限才继续追加
      if (stdout.length < outputLimit) stdout += String(chunk).slice(0, outputLimit - stdout.length)
    })
    // 收集标准错误（截断到上限）
    child.stderr?.on('data', (chunk: Buffer | string) => {
      // 未达上限才继续追加
      if (stderr.length < outputLimit) stderr += String(chunk).slice(0, outputLimit - stderr.length)
    })

    // 把事件载荷 JSON 写入 stdin；忽略 EPIPE 等错误
    child.stdin?.on('error', () => undefined)
    try {
      // 写入 JSON 载荷并结束输入
      child.stdin?.end(`${JSON.stringify(input)}\n`)
    } catch {
      // 写入失败不影响后续 close 判定
    }

    // 超时计时：到点终止进程树并结算
    timer = setTimeout(() => {
      // 标记超时来源
      terminatedBy = 'timeout'
      // 终止整棵进程树
      killProcessTree(child)
      // 结算超时结果（fail-open）
      finish({
        code: null,
        stdout,
        stderr,
        error: 'timeout',
        errorMessage: `Hook 执行超过 ${definition.timeoutMs}ms 超时`
      })
    }, definition.timeoutMs)

    // 子进程退出
    child.on('close', (code) => {
      // 已因取消/超时结算时直接忽略
      if (settled || terminatedBy) return
      // 按真实退出码结算
      finish({ code, stdout, stderr })
    })
  })
}

/** 替换插件配置中的 ${SKILL_DIR} 占位符，并把替换后的路径分隔符归一化为当前平台格式。 */
function replaceSkillDir(value: string, skillDir: string): string {
  // 未包含占位符直接原样返回
  if (!value.includes('${SKILL_DIR}')) return value
  // 替换占位符
  const replaced = value.replace(/\$\{SKILL_DIR\}/g, skillDir)
  // 模板里通常写 /，在 Windows 上统一成反斜杠，避免混用分隔符
  return sep === '/' ? replaced : replaced.replace(/\//g, sep)
}

/** 从 Skill manifest.json 解析插件声明的 Hook 列表。 */
function parseSkillManifestHooks(
  skill: {
    name: string
    enabled: boolean
    trustLevel: McpTrustLevel
    dirPath: string
    manifest: Record<string, unknown>
    createdAt: string
    updatedAt: string
  }
): { views: HookConfigView[]; definitions: HookDefinition[] } {
  // 结果列表
  const views: HookConfigView[] = []
  // 可执行定义列表
  const definitions: HookDefinition[] = []
  // 读取 manifest.hooks 数组
  const rawHooks = skill.manifest.hooks
  // 非数组直接返回空
  if (!Array.isArray(rawHooks)) return { views, definitions }
  // 逐条解析，限制每个 Skill 最多 30 条
  rawHooks.slice(0, 30).forEach((rawItem, index) => {
    // 只接受对象项
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) return
    // 字段读取
    const item = rawItem as Record<string, unknown>
    // 事件名合法性校验
    const event = String(item.event ?? '') as LifecycleHookEvent
    const validEvents: LifecycleHookEvent[] = [
      'PreToolUse',
      'PostToolUse',
      'Stop',
      'PreCompact',
      'SubagentStart',
      'SubagentStop'
    ]
    // 固定只读 ID，便于界面稳定展示
    const id = `skill:${skill.name}:${index}`
    // 名称缺省使用 Skill 名 + 序号
    const name = String(item.name ?? `${skill.name}#${index + 1}`).trim().slice(0, 80) || `${skill.name}#${index + 1}`
    // 命令与参数替换 ${SKILL_DIR} 占位符，指向已安装 Skill 目录
    const rawCommand = String(item.command ?? '').trim().slice(0, 500)
    const command = replaceSkillDir(rawCommand, skill.dirPath)
    // 参数数组规范化并替换占位符
    const rawArgs = Array.isArray(item.args) ? item.args : []
    const args = rawArgs
      .map((arg) => replaceSkillDir(String(arg ?? ''), skill.dirPath).slice(0, 1000))
      .filter((arg) => arg.length > 0)
      .slice(0, 32)
    // matcher 与超时
    const matcher = String(item.matcher ?? '').trim().slice(0, 200)
    const rawTimeout = Number(item.timeoutMs)
    const timeoutMs = Number.isFinite(rawTimeout)
      ? Math.min(AGENT_RUNTIME_LIMITS.hookMaxTimeoutMs, Math.max(500, Math.round(rawTimeout)))
      : AGENT_RUNTIME_LIMITS.hookDefaultTimeoutMs
    // 插件自身声明的启停状态
    const declaredEnabled = item.enabled !== false
    // 说明文字
    const description = String(item.description ?? '').trim().slice(0, 500)
    // 计算阻断原因（按信任等级与 Skill 状态门控）
    let blockedReason = ''
    // 事件非法
    if (!validEvents.includes(event)) blockedReason = '插件 Hook 事件名非法'
    // 命令为空
    else if (!command) blockedReason = '插件 Hook 缺少可执行命令'
    // 社区来源禁止加载 Hook
    else if (skill.trustLevel === 'community') blockedReason = '社区来源 Skill 的 Hook 默认禁用，需官方或平台审核来源'
    // Skill 未启用不加载
    else if (!skill.enabled) blockedReason = '所属 Skill 未启用'
    // 插件禁止直接用 shell 解释器，避免 manifest 通过 -c 绕过参数边界
    else if (isShellHookCommand(command)) blockedReason = '插件 Hook 禁止使用 shell 解释器作为命令'
    // 插件声明禁用
    else if (!declaredEnabled) blockedReason = '插件声明为禁用'
    // 视图对象
    const view: HookConfigView = {
      id,
      name,
      event: validEvents.includes(event) ? event : 'PreToolUse',
      matcher,
      command,
      args,
      timeoutMs,
      enabled: declaredEnabled,
      source: 'skill',
      skillName: skill.name,
      trustLevel: skill.trustLevel,
      blockedReason: blockedReason || undefined,
      description: description || undefined,
      createdAt: skill.createdAt,
      updatedAt: skill.updatedAt
    }
    // 加入视图列表
    views.push(view)
    // 只有未阻断且启用时加入可执行定义
    if (!blockedReason && declaredEnabled) {
      definitions.push({
        id,
        name,
        event,
        matcher,
        command,
        args,
        timeoutMs,
        enabled: true,
        source: 'skill',
        skillName: skill.name,
        trustLevel: skill.trustLevel,
        description
      })
    }
  })
  // 返回解析结果
  return { views, definitions }
}

/** Hook 清单加载结果：包含界面展示视图与运行时可执行定义。 */
export interface HookCatalog {
  // 界面展示的全部 Hook（用户 + 插件，含被门控禁用的插件项）
  views: HookConfigView[]
  // 运行时实际执行的 Hook 定义（仅启用且通过信任门控）
  definitions: HookDefinition[]
}

/** 加载当前账号的 Hook 清单（用户配置 + 已启用 Skill 的插件声明）。 */
export function loadHookCatalog(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string }
): HookCatalog {
  // 读取用户配置
  const userViews = listUserHooks(db, scope)
  // 组装展示视图
  const views: HookConfigView[] = [...userViews]
  // 组装可执行定义：只包含用户启用的 Hook
  const definitions: HookDefinition[] = userViews
    .filter((item) => item.enabled)
    .map((item) => ({
      id: item.id,
      name: item.name,
      event: item.event,
      matcher: item.matcher,
      command: item.command,
      args: item.args,
      timeoutMs: item.timeoutMs,
      enabled: true,
      source: 'user',
      description: item.description
    }))
  // 读取当前账号全部 Skill 包
  let skills: ReturnType<typeof listSkillPackages> = []
  try {
    // 按租户 + 用户查询
    skills = listSkillPackages(db, scope)
  } catch {
    // 读取失败按无插件处理
    skills = []
  }
  // 逐个解析插件 Hook
  for (const skill of skills) {
    // 从 manifest 中提取 hooks
    const parsed = parseSkillManifestHooks(skill)
    // 展示视图全部保留，方便界面提示被禁用的原因
    views.push(...parsed.views)
    // 运行时定义只加入通过门控的项
    definitions.push(...parsed.definitions)
  }
  // 稳定排序：用户 Hook 在前，插件 Hook 在后，各自保持加载顺序
  definitions.sort((a, b) => {
    // 用户来源优先
    if (a.source !== b.source) return a.source === 'user' ? -1 : 1
    // 同来源保持原顺序
    return 0
  })
  // 返回清单
  return { views, definitions }
}

/** 只加载运行时实际执行的 Hook 定义（主循环与子 Agent 共用）。 */
export function loadLifecycleHookDefinitions(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string }
): HookDefinition[] {
  // 复用完整清单加载后取可执行定义
  return loadHookCatalog(db, scope).definitions
}

/** 创建生命周期 Hook 执行器。 */
export function createLifecycleHookExecutor(options: {
  // 可执行 Hook 定义列表
  definitions: HookDefinition[]
  // 工作区根目录（子进程 cwd）
  workspaceRoot: string
  // 当前会话 ID
  conversationId: string
  // 审计回调；每次 Hook 执行都会调用一次
  onAudit?: (record: HookAuditRecord) => void
  // 会话级取消信号
  signal?: AbortSignal
}): LifecycleHookExecutor {
  // 取聚合结果中的匹配值
  const resolveMatcherTarget = (event: LifecycleHookEvent, payload: LifecycleHookPayloadBase): string => {
    // 工具事件匹配工具名
    if (event === 'PreToolUse' || event === 'PostToolUse') return String(payload.toolName ?? '')
    // 子 Agent 事件匹配子 Agent 类型
    if (event === 'SubagentStart' || event === 'SubagentStop') return String(payload.subagentType ?? '')
    // 压缩事件匹配触发原因
    if (event === 'PreCompact') return String(payload.compactReason ?? '')
    // Stop 事件匹配结束状态
    return String(payload.status ?? '')
  }

  // 返回执行器对象
  return {
    async run(event, payload) {
      // 初始化聚合结果
      const outcome = createEmptyHookOutcome()
      // 过滤出当前事件且 matcher 命中的 Hook（保持定义顺序）
      const target = resolveMatcherTarget(event, payload)
      // 选出本次需要执行的 Hook
      const matches = options.definitions.filter(
        (definition) =>
          definition.enabled &&
          definition.event === event &&
          matchHookMatcher(definition.matcher, target)
      )
      // 没有匹配项直接返回空结果
      if (matches.length === 0) return outcome
      // 当前工具参数（支持多个 PreToolUse Hook 链式修改）
      let currentToolInput = payload.toolInput
      // 依次执行 Hook，保证顺序确定且前一个阻断后不再执行后续 Hook
      for (const definition of matches) {
        // 事件开始时间
        const startedAt = Date.now()
        // 组装写入 stdin 的 JSON 载荷
        const hookInput: Record<string, unknown> = {
          // 自定义事件名
          event,
          // Claude 风格事件别名字段，方便移植现有脚本
          hook_event_name: event,
          // 当前时间
          timestamp: new Date().toISOString(),
          // 透传载荷字段（用最新参数覆盖原始参数）
          ...payload,
          // 会话上下文在透传后显式覆盖，保证最终字段类型稳定
          conversationId: options.conversationId,
          workspaceRoot: options.workspaceRoot,
          toolInput: currentToolInput
        }
        // 执行子进程
        const processResult = await runHookProcess(
          definition,
          options.workspaceRoot,
          hookInput,
          options.conversationId,
          options.signal
        )
        // 本次耗时
        const durationMs = Date.now() - startedAt
        // 默认结论为放行
        let decision: 'allow' | 'block' | 'modify' | 'error' = 'allow'
        // 默认原因说明
        let reason = ''
        // 是否阻断当前操作
        let blocked = false
        // 临时保存注入上下文
        let additionalContext = ''

        // 子进程启动/超时/取消异常：fail-open 并记录审计
        if (processResult.error) {
          decision = 'error'
          reason = processResult.errorMessage || 'Hook 执行失败'
        } else if (processResult.code === 2) {
          // 退出码 2：按 Claude Hooks 约定视为阻断，原因取 stderr 或 stdout
          decision = 'block'
          blocked = true
          reason =
            (processResult.stderr || processResult.stdout).trim().slice(0, 500) ||
            `Hook「${definition.name}」拦截了当前操作`
        } else if (processResult.code !== 0) {
          // 其他非零退出码：记审计但不阻断（fail-open，避免旁路脚本小故障拖死主任务）
          decision = 'error'
          reason =
            (processResult.stderr || processResult.stdout).trim().slice(0, 500) ||
            `Hook 退出码 ${processResult.code}`
        } else {
          // 退出码 0：解析 stdout 中的 JSON 指令
          const parsed = parseHookStdout(processResult.stdout)
          if (parsed) {
            // 注入上下文（截断后带 Hook 名前缀）
            additionalContext = parsed.additionalContext
            // 阻断指令
            if (parsed.decision === 'block') {
              decision = 'block'
              blocked = true
              reason = parsed.reason || `Hook「${definition.name}」拦截了当前操作`
            } else if (parsed.decision === 'modify') {
              // 修改参数只对 PreToolUse 生效，且要求工具参数是普通对象
              if (
                event === 'PreToolUse' &&
                parsed.updatedArgs &&
                typeof currentToolInput === 'object' &&
                currentToolInput !== null &&
                !Array.isArray(currentToolInput)
              ) {
                // 以 Hook 返回对象整体替换当前参数，后续 Hook 看到修改后的版本
                currentToolInput = parsed.updatedArgs
                outcome.updatedArgs = parsed.updatedArgs
                decision = 'modify'
                reason = parsed.reason || 'Hook 修改了工具参数'
              } else {
                // 其他事件或不支持的参数类型忽略修改，只记原因
                decision = 'allow'
                reason = parsed.reason || '忽略不适用的参数修改指令'
              }
            } else {
              // 放行
              decision = 'allow'
              reason = parsed.reason
            }
          }
        }

        // 处理注入上下文（带名称前缀并限制长度）
        if (additionalContext) {
          // 拼接带 Hook 名称前缀的上下文
          const note = `【Hook「${definition.name}」】${additionalContext}`.slice(
            0,
            AGENT_RUNTIME_LIMITS.hookContextMaxChars
          )
          // 加入聚合上下文
          outcome.contextNotes.push(note)
        }

        // 记录执行明细
        outcome.executed.push({ name: definition.name, decision, reason })
        // 写审计回调（异常不影响主流程）
        try {
          options.onAudit?.({
            hookId: definition.id,
            hookName: definition.name,
            event,
            source: definition.source,
            ...(definition.skillName ? { skillName: definition.skillName } : {}),
            ...(definition.trustLevel ? { trustLevel: definition.trustLevel } : {}),
            ...(payload.callId ? { callId: payload.callId } : {}),
            ...(payload.toolName ? { toolName: payload.toolName } : {}),
            decision,
            reason: reason.slice(0, 500),
            durationMs
          })
        } catch {
          // 审计写入失败不影响主流程
        }

        // 被阻断时立即停止后续 Hook
        if (blocked) {
          outcome.blocked = true
          outcome.reason = reason
          break
        }
      }
      // 返回聚合结果
      return outcome
    }
  }
}