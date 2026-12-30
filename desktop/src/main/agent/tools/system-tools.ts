/**
 * 平台自管理内置工具（阶段 13 补强四）：
 * - 让主对话通过自然语言直接管理桌面端自身功能体系：定时任务、自定义智能体、权限规则、
 *   Skill、MCP、项目与默认模型；
 * - 所有工具只接收主对话上下文里的当前账号作用域，仓储层强制 tenant_id + user_id 隔离；
 * - 写操作由权限门控统一弹窗确认，读取类动作自动放行；
 * - 本模块不直接导入 Electron，调度器唤醒、MCP 连接关闭等跨模块动作通过上下文回调注入，便于单元测试。
 */
import { existsSync, statSync } from 'node:fs'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AgentConfigInput,
  McpServerInput,
  McpTransportKind,
  McpTrustLevel,
  ModelProfileView,
  PermissionMode,
  ScheduledTaskScheduleKind,
  ScheduledTaskView
} from '@shared/models'
// 阶段 21H：网关目录虚拟 ID 解析，目录模型不允许设为本地默认
import { parseGatewayProfileId } from '@shared/models'
import type { ToolDefinition } from '../tool-registry'
import { normalizeAgentMode } from '../agent-mode'
import { computeNextRunAt, normalizeScheduledSchedule } from '../scheduler/schedule'
import { removeManagedSkillDir } from '../skills/importer'
import {
  addMarketAudit,
  addPermissionRule,
  createAgentConfig,
  createProject,
  createScheduledTask,
  deleteAgentConfig,
  deleteMcpConfig,
  deletePermissionRule,
  deleteProject,
  deleteScheduledTask,
  deleteSkillPackage,
  getAgentConfig,
  getMcpConfig,
  getMcpConfigCreatedAt,
  getProject,
  getScheduledTaskRecord,
  getSkillPackage,
  listAgentConfigs,
  listMcpConfigs,
  listPermissionRules,
  listProjects,
  listScheduledTaskRuns,
  listScheduledTasks,
  listSkillPackages,
  normalizeScheduledTaskName,
  normalizeScheduledTaskPrompt,
  saveMcpConfig,
  setScheduledTaskEnabled,
  toMcpServerView,
  toggleMcpConfig,
  toggleSkillPackage,
  updateAgentConfig,
  updateProject,
  updateScheduledTask
} from '../../local-db/repositories'
import { SYSTEM_MANAGEMENT_TOOL_NAMES } from './system-tool-meta'

/** 系统管理工具上下文：绑定当前登录账号作用域，并注入跨模块动作回调。 */
export interface SystemToolContext {
  /** 当前租户本地库连接 */
  db: DatabaseSync
  /** 当前登录账号作用域（租户 + 用户） */
  scope: { tenantId: string; userId: string }
  /** 当前用户数据目录（Skill 受管目录删除需要） */
  userDataDir: string
  /** 当前会话正在使用的模型配置 ID（创建智能体或定时任务未指定模型时作为默认值） */
  defaultProfileId: string
  /** 唤醒定时任务调度器立即扫描一次 */
  wakeScheduler?: () => void
  /** 立即手动运行一条定时任务 */
  startScheduledTaskNow?: (taskId: string) => { ok: boolean; message?: string }
  /** 关闭指定 MCP 配置的已有连接 */
  closeMcpConnection?: (id: string) => Promise<void> | void
  /** 读取当前账号的模型配置列表（由调用方注入，避免本模块直接依赖 Electron 存储；允许异步刷新云端目录） */
  listModelProfiles: (scope: { tenantId: string; userId: string }) => ModelProfileView[] | Promise<ModelProfileView[]>
  /** 设置当前账号的默认模型并返回最新列表 */
  setDefaultModel: (scope: { tenantId: string; userId: string }, id: string) => ModelProfileView[]
}

/** 把未知参数收敛成普通对象。 */
function asObject(args: unknown): Record<string, unknown> {
  // 非对象按空对象处理
  return args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
}

/** 把未知值转成去空白字符串。 */
function readString(value: unknown): string {
  // 非字符串按空串处理
  return typeof value === 'string' ? value.trim() : ''
}

/** 把任意错误转成可读中文描述。 */
function errorText(error: unknown, fallback: string): string {
  // Error 取 message，其他按兜底文案
  return error instanceof Error ? error.message : fallback
}

/** 把权限模式收敛为三种合法值，缺省按需确认。 */
function normalizePermissionMode(value: unknown): PermissionMode {
  // 只接受三种合法枚举
  if (value === 'always_ask' || value === 'allow_all' || value === 'on_demand') return value
  // 其余按需确认
  return 'on_demand'
}

/** 把传输协议收敛为标准枚举。 */
function normalizeTransport(value: unknown): McpTransportKind {
  // http 别名归一为 streamable-http
  if (value === 'streamable-http' || value === 'http') return 'streamable-http'
  // 旧版 SSE 保留
  if (value === 'sse') return 'sse'
  // 其余一律 stdio
  return 'stdio'
}

/** 把信任等级收敛为标准枚举。 */
function normalizeTrust(value: unknown): McpTrustLevel {
  // 官方来源
  if (value === 'official') return 'official'
  // 平台审核第三方
  if (value === 'verified') return 'verified'
  // 其余按社区来源
  return 'community'
}

/** 把可选对象参数收敛成「键和值都为字符串」的映射；未传返回 undefined 以便编辑时保留旧密钥。 */
function parseStringMap(value: unknown): Record<string, string> | undefined {
  // 不是普通对象直接返回 undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  // 只保留字符串值
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  )
}

/** 把定时任务视图压缩成适合放回模型上下文的精简摘要。 */
function summarizeTask(task: ScheduledTaskView): Record<string, unknown> {
  // 返回常用字段并裁剪长文本
  return {
    id: task.id,
    name: task.name,
    prompt: task.prompt.slice(0, 500),
    scheduleKind: task.scheduleKind,
    scheduleExpr: task.scheduleExpr,
    nextRunAt: task.nextRunAt,
    profileId: task.profileId,
    mode: task.mode,
    permissionMode: task.permissionMode,
    projectId: task.projectId,
    enabled: task.enabled,
    status: task.status,
    lastRunAt: task.lastRunAt,
    lastError: task.lastError.slice(0, 300),
    lastConversationId: task.lastConversationId,
    runCount: task.runCount
  }
}

/** 读取当前账号可用模型列表：兼容同步缓存实现与异步刷新云端目录实现。 */
async function loadModelProfiles(ctx: SystemToolContext): Promise<ModelProfileView[]> {
  // 等待注入的模型列表提供方返回结果（同步实现也会被 await 正常解包）
  return await ctx.listModelProfiles(ctx.scope)
}

/** 校验模型配置存在（云端网关目录虚拟 ID 按格式校验，本地配置按 ID 查询）；不存在时抛出可读错误。 */
async function assertProfileId(ctx: SystemToolContext, profileId: string): Promise<string> {
  // 空 ID 直接拒绝
  if (!profileId) throw new Error('缺少模型配置 ID')
  // 修复：云端网关目录虚拟 ID 不落本地盘，与定时任务页 isValidProfileId 保持同一判定，不再依赖易过期的目录缓存
  if (parseGatewayProfileId(profileId)) return profileId
  // 确认本地配置属于当前账号
  if (!(await loadModelProfiles(ctx)).some((item) => item.id === profileId)) {
    // 本地配置查不到时返回可读错误
    throw new Error('模型配置不存在或已删除，请先查询可用模型')
  }
  // 返回合法 ID
  return profileId
}

/** 按 ID、名称或真实模型 ID 解析模型配置；无法唯一匹配时抛出候选提示。 */
async function resolveModelProfileRef(ctx: SystemToolContext, ref: string): Promise<string> {
  // 去空白
  const target = ref.trim()
  // 空引用直接拒绝
  if (!target) throw new Error('模型名称为空')
  // 读取当前账号全部模型配置（等待目录缓存刷新完成）
  const profiles = await loadModelProfiles(ctx)
  // 先按配置 ID 精确匹配
  const byId = profiles.find((item) => item.id === target)
  // 命中直接返回
  if (byId) return byId.id
  // 再按显示名称或真实模型 ID 精确匹配
  const exact = profiles.find((item) => item.name === target || item.modelId === target)
  // 命中直接返回
  if (exact) return exact.id
  // 最后做大小写不敏感包含匹配
  const lower = target.toLowerCase()
  // 收集候选
  const fuzzy = profiles.filter(
    (item) => item.name.toLowerCase().includes(lower) || item.modelId.toLowerCase().includes(lower)
  )
  // 唯一命中返回
  if (fuzzy.length === 1) return fuzzy[0].id
  // 多个候选列出供模型追问
  if (fuzzy.length > 1) {
    throw new Error(`匹配到多个模型，请指定 ID：${fuzzy.map((item) => `${item.name}(${item.id})`).join('、')}`)
  }
  // 没有候选
  throw new Error(`未找到模型：${target}，可用模型：${profiles.map((item) => `${item.name}(${item.id})`).join('、') || '无'}`)
}

/** 校验项目 ID 属于当前账号；空串表示普通会话直接返回。 */
function assertProjectId(ctx: SystemToolContext, projectId: string): string {
  // 空串表示不绑定项目
  if (!projectId) return ''
  // 校验归属
  if (!getProject(ctx.db, ctx.scope.tenantId, ctx.scope.userId, projectId)) {
    throw new Error('项目不存在或无权访问')
  }
  // 返回合法 ID
  return projectId
}

/** 校验项目工作目录：必须是非空绝对路径且指向已存在的文件夹。 */
function validateWorkspaceDir(input: unknown): string {
  // 转去空白字符串
  const trimmed = readString(input)
  // 空路径拒绝
  if (!trimmed) throw new Error('请填写项目工作目录')
  // 必须绝对路径
  if (!isAbsolute(trimmed)) throw new Error('项目工作目录必须是绝对路径')
  // 规范化路径
  const resolved = resolvePath(trimmed)
  // 目录必须存在
  if (!existsSync(resolved)) throw new Error('项目工作目录不存在')
  // 必须是文件夹
  if (!statSync(resolved).isDirectory()) throw new Error('项目工作目录不是文件夹')
  // 返回规范化路径
  return resolved
}

/** 按 ID 或精确名称解析当前账号的自定义智能体。 */
function resolveAgentId(ctx: SystemToolContext, data: Record<string, unknown>): string {
  // 优先使用显式 ID
  const id = readString(data.id)
  // 有 ID 直接校验归属
  if (id) {
    if (!getAgentConfig(ctx.db, ctx.scope, id)) throw new Error('智能体不存在或无权访问')
    return id
  }
  // 其次按名称查找
  const name = readString(data.lookupName)
  // 名称为空拒绝
  if (!name) throw new Error('请提供智能体 id 或 lookupName')
  // 查同账号同名配置
  const matched = listAgentConfigs(ctx.db, ctx.scope).find((item) => item.name === name)
  // 找不到拒绝
  if (!matched) throw new Error(`未找到名为「${name}」的智能体`)
  // 返回命中 ID
  return matched.id
}

/** 按 ID 或精确名称解析当前账号的 Skill 包。 */
function resolveSkillRecord(ctx: SystemToolContext, data: Record<string, unknown>) {
  // 取显式 ID
  const id = readString(data.id)
  // 有 ID 优先按 ID 查
  if (id) {
    const record = getSkillPackage(ctx.db, { ...ctx.scope, id })
    if (!record) throw new Error('Skill 不存在或无权访问')
    return record
  }
  // 取名称
  const name = readString(data.name)
  // 两者都空拒绝
  if (!name) throw new Error('请提供 Skill 的 id 或 name')
  // 按名称查
  const record = getSkillPackage(ctx.db, { ...ctx.scope, name })
  // 找不到拒绝
  if (!record) throw new Error(`未找到名为「${name}」的 Skill`)
  // 返回记录
  return record
}

/** 创建平台自管理工具列表。 */
export function createSystemTools(ctx: SystemToolContext): ToolDefinition[] {
  // 定时任务管理工具
  const scheduledTaskTool: ToolDefinition = {
    name: 'scheduled_task_manage',
    description:
      '管理当前账号的平台原生定时任务（后台按计划自动执行提示词并生成会话）。用户说「创建定时任务」「每天/每周/每隔多久帮我做某事」「查看/暂停/删除/立刻运行定时任务」时必须使用本工具直接完成，不要回答没有调度器接口，也不要生成 schtasks、crontab 或脚本替代。action=list 查看全部任务；action=create 新建（需要 name 任务名、prompt 到点发给智能体的完整指令、scheduleKind 与 scheduleExpr；模型不填默认当前模型；权限默认 on_demand，后台无人确认时写操作会被拒绝，如确实需要自动写文件/命令必须由用户明确要求才设 allow_all）；action=update 修改任务（id 必填，只传要改的字段；改周期时同时给 scheduleKind 与 scheduleExpr 或只给其中一个）；action=delete 删除；action=toggle 启用/停用（enabled 必填）；action=run_now 立即运行一次（异步执行）；action=list_runs 查看运行历史（id 必填）。scheduleKind 取值：once（单次，scheduleExpr 传带时区的 ISO 时间，如 2026-12-24T09:00:00+08:00）、interval（固定间隔，scheduleExpr 传分钟数字符串，如 "30"）、daily（每天，scheduleExpr 传 "HH:mm"，如 "09:00"）、weekly（每周，scheduleExpr 传 "周几,HH:mm"，1=周一…7=周日，如 "1,09:00"）。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'create', 'update', 'delete', 'toggle', 'run_now', 'list_runs'],
          description: '要执行的动作'
        },
        id: { type: 'string', description: '任务 ID（update/delete/toggle/run_now/list_runs 必填）' },
        name: { type: 'string', description: '任务名称（create 必填，update 可选）' },
        prompt: { type: 'string', description: '到点执行时发给智能体的完整中文指令' },
        scheduleKind: {
          type: 'string',
          enum: ['once', 'interval', 'daily', 'weekly'],
          description: '触发方式：单次 once / 固定间隔 interval / 每天 daily / 每周 weekly'
        },
        scheduleExpr: { type: 'string', description: '触发表达式，格式见工具说明' },
        profileId: { type: 'string', description: '使用的模型配置 ID，留空跟随当前会话模型' },
        mode: { type: 'string', enum: ['craft', 'plan', 'ask'], description: '工作模式，默认 craft' },
        permissionMode: {
          type: 'string',
          enum: ['on_demand', 'always_ask', 'allow_all'],
          description: '后台执行时的权限模式，默认 on_demand'
        },
        projectId: { type: 'string', description: '可选项目 ID，留空表示普通会话' },
        enabled: { type: 'boolean', description: '是否启用（create 默认 true，toggle 必填）' },
        limit: { type: 'integer', description: 'list_runs 返回条数，默认 10，范围 1~50' }
      },
      required: ['action'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = asObject(args)
      // 去空白动作名
      const action = readString(data.action)
      try {
        // 查看全部定时任务
        if (action === 'list') {
          // 查询当前账号任务
          const tasks = listScheduledTasks(ctx.db, ctx.scope)
          // 返回精简摘要
          return { ok: true, total: tasks.length, tasks: tasks.map(summarizeTask) }
        }
        // 查看某个任务的运行历史
        if (action === 'list_runs') {
          // 任务 ID
          const id = readString(data.id)
          // 校验归属
          if (!getScheduledTaskRecord(ctx.db, ctx.scope, id)) return { ok: false, error: '任务不存在或无权查看' }
          // 条数默认 10 并收敛到 1~50
          const rawLimit = Number(data.limit)
          const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : 10
          // 查询运行历史
          const runs = listScheduledTaskRuns(ctx.db, ctx.scope, id, limit)
          // 返回裁剪后的记录
          return {
            ok: true,
            runs: runs.map((run) => ({
              id: run.id,
              status: run.status,
              startedAt: run.startedAt,
              finishedAt: run.finishedAt,
              durationMs: run.durationMs,
              conversationId: run.conversationId,
              result: run.result.slice(0, 1000),
              error: run.error.slice(0, 500)
            }))
          }
        }
        // 新建定时任务
        if (action === 'create') {
          // 校验名称与提示词
          const name = normalizeScheduledTaskName(readString(data.name))
          const prompt = normalizeScheduledTaskPrompt(readString(data.prompt))
          // 校验周期配置
          const schedule = normalizeScheduledSchedule(data.scheduleKind, data.scheduleExpr)
          // 周期不合法返回原因
          if (!schedule.ok) return { ok: false, error: schedule.message }
          // 模型未指定时沿用当前会话模型（等待模型校验完成）
          const profileId = data.profileId !== undefined && readString(data.profileId)
            ? await assertProfileId(ctx, readString(data.profileId))
            : await assertProfileId(ctx, ctx.defaultProfileId)
          // 项目归属校验
          const projectId = assertProjectId(ctx, readString(data.projectId))
          // 写入任务
          const task = createScheduledTask(ctx.db, ctx.scope, {
            name,
            prompt,
            scheduleKind: data.scheduleKind as ScheduledTaskScheduleKind,
            scheduleExpr: schedule.schedule.expr,
            nextRunAt: schedule.schedule.nextRunAt,
            profileId,
            mode: normalizeAgentMode(data.mode),
            permissionMode: normalizePermissionMode(data.permissionMode),
            projectId,
            enabled: data.enabled !== false
          })
          // 唤醒调度器尽快纳入扫描
          ctx.wakeScheduler?.()
          // 返回结果
          return { ok: true, message: `定时任务已创建：${name}（${schedule.schedule.description}）`, task: summarizeTask(task) }
        }
        // 更新定时任务
        if (action === 'update') {
          // 读原任务
          const id = readString(data.id)
          const existing = getScheduledTaskRecord(ctx.db, ctx.scope, id)
          // 不存在或越权
          if (!existing) return { ok: false, error: '任务不存在或无权修改' }
          // 名称未传沿用旧值，传了重新校验
          const name = data.name !== undefined ? normalizeScheduledTaskName(readString(data.name)) : existing.name
          // 提示词同理
          const prompt =
            data.prompt !== undefined ? normalizeScheduledTaskPrompt(readString(data.prompt)) : existing.prompt
          // 是否改动周期
          const scheduleChanged = data.scheduleKind !== undefined || data.scheduleExpr !== undefined
          // 最终周期类型
          const kind = (data.scheduleKind !== undefined ? data.scheduleKind : existing.scheduleKind) as ScheduledTaskScheduleKind
          // 最终周期表达式
          const exprInput = data.scheduleExpr !== undefined ? data.scheduleExpr : existing.scheduleExpr
          // 规范化后的周期表达式与下次运行时间
          let scheduleExpr = existing.scheduleExpr
          let nextRunAt = existing.nextRunAt
          // 周期改动时重新校验并计算
          if (scheduleChanged) {
            const normalized = normalizeScheduledSchedule(kind, exprInput)
            if (!normalized.ok) return { ok: false, error: normalized.message }
            scheduleExpr = normalized.schedule.expr
            nextRunAt = normalized.schedule.nextRunAt
          }
          // 模型配置未传保留旧值（传入时等待模型校验完成）
          const profileId =
            data.profileId !== undefined && readString(data.profileId)
              ? await assertProfileId(ctx, readString(data.profileId))
              : existing.profileId
          // 项目未传保留旧值
          const projectId =
            data.projectId !== undefined ? assertProjectId(ctx, readString(data.projectId)) : existing.projectId
          // 权限模式未传保留旧值
          const permissionMode =
            data.permissionMode !== undefined ? normalizePermissionMode(data.permissionMode) : existing.permissionMode
          // 工作模式未传保留旧值
          const mode = data.mode !== undefined ? normalizeAgentMode(data.mode) : existing.mode
          // 启用状态未传保留旧值
          const enabled = data.enabled !== undefined ? data.enabled === true : existing.enabled
          // 从停用改为启用且周期未改时重新计算下次运行时间
          if (enabled && !existing.enabled && !scheduleChanged) {
            nextRunAt = computeNextRunAt(kind, scheduleExpr, Date.now())
            if (!nextRunAt) return { ok: false, error: '原定执行时间已过，请重新指定 scheduleKind 与 scheduleExpr' }
          }
          // 写入更新
          const updated = updateScheduledTask(ctx.db, ctx.scope, existing.id, {
            name,
            prompt,
            scheduleKind: kind,
            scheduleExpr,
            nextRunAt,
            profileId,
            mode,
            permissionMode,
            projectId,
            enabled
          })
          // 更新失败
          if (!updated) return { ok: false, error: '任务不存在或无权修改' }
          // 唤醒调度器
          ctx.wakeScheduler?.()
          // 返回结果
          return { ok: true, message: '定时任务已更新', task: summarizeTask(updated) }
        }
        // 删除定时任务
        if (action === 'delete') {
          // 读任务 ID
          const id = readString(data.id)
          // 删除并判断是否命中
          const deleted = deleteScheduledTask(ctx.db, ctx.scope, id)
          // 不存在或越权
          if (!deleted) return { ok: false, error: '任务不存在或无权删除' }
          // 唤醒调度器清理扫描状态
          ctx.wakeScheduler?.()
          // 返回成功
          return { ok: true, message: '定时任务已删除' }
        }
        // 启用或停用定时任务
        if (action === 'toggle') {
          // 读任务
          const existing = getScheduledTaskRecord(ctx.db, ctx.scope, readString(data.id))
          // 不存在或越权
          if (!existing) return { ok: false, error: '任务不存在或无权修改' }
          // 目标启用状态：enabled 必填布尔值
          if (typeof data.enabled !== 'boolean') return { ok: false, error: 'toggle 必须提供布尔值 enabled' }
          const enabled = data.enabled
          // 重新启用时计算下次运行时间
          let nextRunAt = ''
          if (enabled) {
            nextRunAt = computeNextRunAt(existing.scheduleKind, existing.scheduleExpr, Date.now())
            if (!nextRunAt) return { ok: false, error: '单次任务时间已过，请先 update 修改执行时间后再启用' }
          }
          // 更新状态
          const updated = setScheduledTaskEnabled(ctx.db, ctx.scope, existing.id, enabled, nextRunAt)
          // 更新失败
          if (!updated) return { ok: false, error: '任务不存在或无权修改' }
          // 唤醒调度器
          ctx.wakeScheduler?.()
          // 返回结果
          return { ok: true, message: enabled ? '定时任务已启用' : '定时任务已停用', task: summarizeTask(updated) }
        }
        // 立即运行一次
        if (action === 'run_now') {
          // 校验任务存在
          const id = readString(data.id)
          if (!getScheduledTaskRecord(ctx.db, ctx.scope, id)) return { ok: false, error: '任务不存在或无权运行' }
          // 必须有启动回调
          if (!ctx.startScheduledTaskNow) return { ok: false, error: '当前环境不支持立即运行定时任务' }
          // 交给调度服务占用并异步执行
          const result = ctx.startScheduledTaskNow(id)
          // 返回执行占用结果
          return result.ok ? { ok: true, message: result.message ?? '任务已开始运行' } : { ok: false, error: result.message ?? '启动任务失败' }
        }
        // 未知动作
        return { ok: false, error: `不支持的 action：${action}` }
      } catch (error) {
        // 参数或数据库异常转可读错误
        return { ok: false, error: errorText(error, '操作定时任务失败') }
      }
    }
  }

  // 自定义智能体配置管理工具
  const agentConfigTool: ToolDefinition = {
    name: 'agent_config_manage',
    description:
      '管理当前账号的自定义智能体配置（名称、描述、系统提示词、模型、温度、MCP 工具白名单、Skill 白名单）。用户说「帮我新建一个 XX 智能体」「修改 XX 智能体的提示词/模型/技能」时使用本工具直接完成，不要让用户手动去页面创建。action=list 查看全部；action=create 新建（name 必填；systemPrompt 写清角色与规则；model 可填模型名称或 ID，留空跟随当前会话模型）；action=update 修改（id 或 lookupName 指定智能体，只传要改的字段；改名传 name）；action=delete 删除（id 或 lookupName，绑定会话会回到默认智能体，聊天记录保留）。tools 是 MCP 工具标识数组（格式 serverId:原始工具名），skills 是 Skill 名称数组，空数组表示不限制。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'update', 'delete'], description: '要执行的动作' },
        id: { type: 'string', description: '智能体 ID（update/delete 可用）' },
        lookupName: { type: 'string', description: '按名称精确查找要修改或删除的智能体（没有 id 时使用）' },
        name: { type: 'string', description: '智能体名称（create 必填，update 可用于改名）' },
        description: { type: 'string', description: '简介，最多 200 字' },
        systemPrompt: { type: 'string', description: '系统提示词，最多 8000 字' },
        model: { type: 'string', description: '模型名称或配置 ID；create 留空跟随当前会话模型' },
        profileId: { type: 'string', description: '模型配置 ID（比 model 更精确，可选）' },
        temperature: { type: 'number', description: '采样温度 0~1，默认 0.7' },
        tools: { type: 'array', items: { type: 'string' }, description: 'MCP 工具白名单（serverId:原始工具名），空数组表示全部' },
        skills: { type: 'array', items: { type: 'string' }, description: 'Skill 名称白名单，空数组表示全部' }
      },
      required: ['action'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = asObject(args)
      // 动作名
      const action = readString(data.action)
      try {
        // 列出全部智能体
        if (action === 'list') {
          // 读取配置并转精简视图
          const agents = listAgentConfigs(ctx.db, ctx.scope).map((item) => ({
            id: item.id,
            name: item.name,
            description: item.description,
            systemPrompt: item.systemPrompt,
            profileId: item.profileId,
            temperature: item.temperature,
            tools: item.tools,
            skills: item.skills,
            updatedAt: item.updatedAt
          }))
          // 返回列表
          return { ok: true, total: agents.length, agents }
        }
        // 新建智能体
        if (action === 'create') {
          // 模型解析顺序：显式 profileId → model 名称 → 当前会话模型（等待模型校验完成）
          let profileId = ctx.defaultProfileId
          if (readString(data.profileId)) profileId = await assertProfileId(ctx, readString(data.profileId))
          else if (readString(data.model)) profileId = await resolveModelProfileRef(ctx, readString(data.model))
          // 组装配置输入
          const input: AgentConfigInput = {
            name: readString(data.name),
            description: typeof data.description === 'string' ? data.description : '',
            systemPrompt: typeof data.systemPrompt === 'string' ? data.systemPrompt : '',
            profileId,
            temperature: data.temperature === undefined ? 0.7 : Number(data.temperature),
            tools: Array.isArray(data.tools) ? data.tools.map((item) => String(item)) : [],
            skills: Array.isArray(data.skills) ? data.skills.map((item) => String(item)) : []
          }
          // 写入配置
          const agent = createAgentConfig(ctx.db, ctx.scope, input)
          // 返回新配置
          return { ok: true, message: `智能体「${agent.name}」已创建`, agent }
        }
        // 更新智能体
        if (action === 'update') {
          // 解析目标智能体
          const id = resolveAgentId(ctx, data)
          const existing = getAgentConfig(ctx.db, ctx.scope, id)
          if (!existing) return { ok: false, error: '智能体不存在或无权修改' }
          // 模型未传保留旧值；传了 model 或 profileId 时重新解析（等待模型校验完成）
          let profileId = existing.profileId
          if (readString(data.profileId)) profileId = await assertProfileId(ctx, readString(data.profileId))
          else if (readString(data.model)) profileId = await resolveModelProfileRef(ctx, readString(data.model))
          // 合并字段后更新
          const updated = updateAgentConfig(ctx.db, ctx.scope, id, {
            name: data.name !== undefined ? readString(data.name) : existing.name,
            description: data.description !== undefined ? String(data.description) : existing.description,
            systemPrompt: data.systemPrompt !== undefined ? String(data.systemPrompt) : existing.systemPrompt,
            profileId,
            temperature: data.temperature !== undefined ? Number(data.temperature) : existing.temperature,
            tools: Array.isArray(data.tools) ? data.tools.map((item) => String(item)) : existing.tools,
            skills: Array.isArray(data.skills) ? data.skills.map((item) => String(item)) : existing.skills
          })
          // 并发删除兜底
          if (!updated) return { ok: false, error: '智能体不存在或无权修改' }
          // 返回更新结果
          return { ok: true, message: `智能体「${updated.name}」已更新`, agent: updated }
        }
        // 删除智能体
        if (action === 'delete') {
          // 解析目标
          const id = resolveAgentId(ctx, data)
          // 删除并解绑会话
          const deleted = deleteAgentConfig(ctx.db, ctx.scope, id)
          // 失败兜底
          if (!deleted) return { ok: false, error: '智能体不存在或无权删除' }
          // 返回成功
          return { ok: true, message: '智能体已删除，原会话已回到默认智能体' }
        }
        // 未知动作
        return { ok: false, error: `不支持的 action：${action}` }
      } catch (error) {
        // 异常转可读错误
        return { ok: false, error: errorText(error, '操作智能体配置失败') }
      }
    }
  }

  // 工具权限规则管理工具
  const permissionRuleTool: ToolDefinition = {
    name: 'permission_rule_manage',
    description:
      '管理当前账号的工具细粒度权限规则（始终允许 / 始终拒绝，按工具名 + 参数前缀匹配）。action=list 查看全部；action=save 新增或更新规则（toolName 必填，pattern 可选，空串匹配该工具全部调用，decision 为 allow 或 deny）；action=delete 删除规则（id 必填）。注意：只有在用户明确要求添加或删除某条规则时才调用 save/delete，禁止主动创建 allow 规则绕过授权确认。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'save', 'delete'], description: '要执行的动作' },
        id: { type: 'string', description: '规则 ID（delete 必填）' },
        toolName: { type: 'string', description: '工具名，例如 bash_tool、file_write 或 MCP 工具名' },
        pattern: { type: 'string', description: '参数前缀，留空表示匹配该工具全部调用' },
        decision: { type: 'string', enum: ['allow', 'deny'], description: '规则结论：始终允许 allow / 始终拒绝 deny' }
      },
      required: ['action'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = asObject(args)
      // 动作名
      const action = readString(data.action)
      try {
        // 查看规则
        if (action === 'list') {
          // 读取当前账号规则
          const rules = listPermissionRules(ctx.db, ctx.scope)
          // 返回列表
          return { ok: true, total: rules.length, rules }
        }
        // 新增或更新规则
        if (action === 'save') {
          // 写入规则
          const rule = addPermissionRule(ctx.db, ctx.scope, {
            toolName: readString(data.toolName),
            pattern: typeof data.pattern === 'string' ? data.pattern : '',
            decision: data.decision === 'deny' ? 'deny' : 'allow'
          })
          // 返回最新规则
          return {
            ok: true,
            message: `已保存规则：${rule.toolName}${rule.pattern ? `（${rule.pattern}）` : ''} → ${rule.decision === 'allow' ? '始终允许' : '始终拒绝'}`,
            rule
          }
        }
        // 删除规则
        if (action === 'delete') {
          // 按归属删除
          const deleted = deletePermissionRule(ctx.db, ctx.scope, readString(data.id))
          // 不存在或越权
          if (!deleted) return { ok: false, error: '规则不存在或无权删除' }
          // 返回成功
          return { ok: true, message: '权限规则已删除' }
        }
        // 未知动作
        return { ok: false, error: `不支持的 action：${action}` }
      } catch (error) {
        // 异常转可读错误
        return { ok: false, error: errorText(error, '操作权限规则失败') }
      }
    }
  }

  // Skill 包管理工具
  const skillTool: ToolDefinition = {
    name: 'skill_manage',
    description:
      '管理当前账号已安装的 Skill 包：查看、启用/停用、删除。action=list 查看全部；action=toggle 启用或停用（id 或 name 指定，enabled 必填布尔值）；action=remove 删除 Skill 包及其受管目录（id 或 name 指定）。导入新 Skill 仍需用户在插件与技能页面选择本地文件夹或 ZIP，不要在对话里假装已导入。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'toggle', 'remove'], description: '要执行的动作' },
        id: { type: 'string', description: 'Skill 包 ID' },
        name: { type: 'string', description: 'Skill 名称（目录名）' },
        enabled: { type: 'boolean', description: 'toggle 时的目标启用状态' }
      },
      required: ['action'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = asObject(args)
      // 动作名
      const action = readString(data.action)
      try {
        // 列出全部 Skill
        if (action === 'list') {
          // 转精简视图
          const skills = listSkillPackages(ctx.db, ctx.scope).map((item) => ({
            id: item.id,
            name: item.name,
            version: item.version,
            description: item.description,
            enabled: item.enabled,
            trustLevel: item.trustLevel,
            source: item.source
          }))
          // 返回列表
          return { ok: true, total: skills.length, skills }
        }
        // 启用或停用 Skill
        if (action === 'toggle') {
          // 解析目标
          const record = resolveSkillRecord(ctx, data)
          // 目标状态必须为布尔值
          if (typeof data.enabled !== 'boolean') return { ok: false, error: 'toggle 必须提供布尔值 enabled' }
          // 目标状态
          const enabled = data.enabled
          // 更新启停
          const ok = toggleSkillPackage(ctx.db, { ...ctx.scope, id: record.id }, enabled)
          // 更新失败
          if (!ok) return { ok: false, error: 'Skill 不存在或无权限' }
          // 写启停审计：主对话调用已通过权限弹窗确认
          addMarketAudit(ctx.db, ctx.scope, {
            itemType: 'skill',
            itemId: record.id,
            name: record.name,
            version: record.version,
            source: record.source,
            trustLevel: record.trustLevel,
            action: enabled ? 'enable' : 'disable',
            decision: enabled && record.trustLevel === 'community' ? 'confirmed' : 'allowed',
            detail: enabled ? '通过主对话启用 Skill 包' : '通过主对话停用 Skill 包'
          })
          // 返回结果
          return { ok: true, message: `Skill「${record.name}」已${enabled ? '启用' : '停用'}` }
        }
        // 删除 Skill
        if (action === 'remove') {
          // 解析目标
          const record = resolveSkillRecord(ctx, data)
          // 删除数据库记录
          const removed = deleteSkillPackage(ctx.db, { ...ctx.scope, id: record.id })
          // 不存在或越权
          if (!removed) return { ok: false, error: 'Skill 不存在或无权限' }
          // 删除受管目录（只允许 skills 根目录内）
          await removeManagedSkillDir(ctx.userDataDir, ctx.scope, removed.dirPath)
          // 写删除审计
          addMarketAudit(ctx.db, ctx.scope, {
            itemType: 'skill',
            itemId: removed.id,
            name: removed.name,
            version: removed.version,
            source: removed.source,
            trustLevel: removed.trustLevel,
            action: 'remove',
            decision: 'allowed',
            detail: '通过主对话删除 Skill 包'
          })
          // 返回成功
          return { ok: true, message: `Skill「${removed.name}」已删除` }
        }
        // 未知动作
        return { ok: false, error: `不支持的 action：${action}` }
      } catch (error) {
        // 异常转可读错误
        return { ok: false, error: errorText(error, '操作 Skill 失败') }
      }
    }
  }

  // MCP 服务配置管理工具
  const mcpServerTool: ToolDefinition = {
    name: 'mcp_server_manage',
    description:
      '管理当前账号的 MCP 服务配置：查看、添加或更新、启用/停用、删除。action=list 查看全部（不返回密钥值）；action=save 新增或更新（id 可选表示编辑；name 必填；transport 为 stdio、streamable-http 或 sse；stdio 填 command/args/cwd/env，远程填 url/headers；trustLevel 为 official、verified 或 community；社区来源保存后默认停用）；action=toggle 启用/停用（id 必填，enabled 必填）；action=delete 删除（id 必填）。只有用户明确提供 MCP 配置并要求添加/修改/启停/删除时才调用写操作。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'save', 'toggle', 'delete'], description: '要执行的动作' },
        id: { type: 'string', description: 'MCP 配置 ID（编辑/启停/删除时使用）' },
        name: { type: 'string', description: 'MCP 显示名称' },
        transport: { type: 'string', enum: ['stdio', 'streamable-http', 'sse', 'http'], description: '传输协议' },
        command: { type: 'string', description: 'stdio 启动命令' },
        args: { type: 'array', items: { type: 'string' }, description: 'stdio 启动参数' },
        cwd: { type: 'string', description: 'stdio 工作目录' },
        url: { type: 'string', description: '远程 MCP 地址（http/https）' },
        env: { type: 'object', description: 'stdio 环境变量键值对', additionalProperties: { type: 'string' } },
        headers: { type: 'object', description: '远程请求头键值对', additionalProperties: { type: 'string' } },
        trustLevel: { type: 'string', enum: ['official', 'verified', 'community'], description: '信任等级' },
        enabled: { type: 'boolean', description: '保存或启停时的目标启用状态' },
        source: { type: 'string', description: '来源标识，默认 manual' },
        version: { type: 'string', description: '版本号' }
      },
      required: ['action'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = asObject(args)
      // 动作名
      const action = readString(data.action)
      try {
        // 查看全部 MCP 配置
        if (action === 'list') {
          // 转安全视图（只保留密钥键数量，不返回密钥值）
          const servers = listMcpConfigs(ctx.db, ctx.scope).map((config) => ({
            id: config.id,
            name: config.name,
            transport: config.transport,
            command: config.command ?? '',
            args: config.args ?? [],
            cwd: config.cwd ?? '',
            url: config.url ?? '',
            envKeys: Object.keys(config.env ?? {}),
            hasHeaders: Object.keys(config.headers ?? {}).length > 0,
            enabled: config.enabled === true,
            trustLevel: config.trustLevel ?? 'community',
            source: config.source ?? 'manual',
            version: config.version ?? ''
          }))
          // 返回列表
          return { ok: true, total: servers.length, servers }
        }
        // 新增或更新 MCP 配置
        if (action === 'save') {
          // 编辑时先读旧配置
          const id = readString(data.id)
          const existing = id ? getMcpConfig(ctx.db, { ...ctx.scope, id }) : null
          // 传了 ID 但不存在拒绝
          if (id && !existing) return { ok: false, error: 'MCP 配置不存在或无权访问' }
          // 组装合并后的输入
          const input: McpServerInput = {
            id: existing ? existing.id : undefined,
            name: data.name !== undefined ? readString(data.name) : existing?.name ?? '',
            transport:
              data.transport !== undefined
                ? normalizeTransport(data.transport)
                : existing?.transport ?? 'stdio',
            command: data.command !== undefined ? readString(data.command) : existing?.command ?? '',
            args: Array.isArray(data.args)
              ? data.args.filter((item): item is string => typeof item === 'string')
              : existing?.args ?? [],
            env: parseStringMap(data.env),
            cwd: data.cwd !== undefined ? readString(data.cwd) : existing?.cwd ?? '',
            url: data.url !== undefined ? readString(data.url) : existing?.url ?? '',
            headers: parseStringMap(data.headers),
            enabled: data.enabled !== undefined ? data.enabled === true : existing?.enabled ?? true,
            trustLevel:
              data.trustLevel !== undefined
                ? normalizeTrust(data.trustLevel)
                : existing?.trustLevel ?? 'community',
            source: data.source !== undefined ? readString(data.source) : existing?.source ?? 'manual',
            version: data.version !== undefined ? readString(data.version) : existing?.version ?? ''
          }
          // 编辑已有配置时先关闭旧连接
          if (existing && ctx.closeMcpConnection) {
            try {
              await ctx.closeMcpConnection(existing.id)
            } catch {
              // 关闭旧连接失败不阻断保存
            }
          }
          // 落库
          const saved = saveMcpConfig(ctx.db, ctx.scope, input)
          // 补充创建时间并转安全视图
          const view = toMcpServerView(saved, {
            createdAt: getMcpConfigCreatedAt(ctx.db, { ...ctx.scope, id: saved.id })
          })
          // 返回结果与社区来源提示
          return {
            ok: true,
            message:
              saved.trustLevel === 'community' && !saved.enabled
                ? '已保存，社区来源默认停用，需要用户确认后再启用'
                : 'MCP 配置已保存',
            server: view
          }
        }
        // 启用或停用 MCP
        if (action === 'toggle') {
          // 读 ID 与目标状态
          const id = readString(data.id)
          if (typeof data.enabled !== 'boolean') return { ok: false, error: 'toggle 必须提供布尔值 enabled' }
          const enabled = data.enabled
          // 读原配置
          const existing = getMcpConfig(ctx.db, { ...ctx.scope, id })
          if (!existing) return { ok: false, error: 'MCP 配置不存在或无权访问' }
          // 更新状态
          const changed = toggleMcpConfig(ctx.db, { ...ctx.scope, id }, enabled)
          if (!changed) return { ok: false, error: 'MCP 配置不存在或无权访问' }
          // 写启停审计：主对话调用已通过权限弹窗确认
          addMarketAudit(ctx.db, ctx.scope, {
            itemType: 'mcp',
            itemId: existing.id,
            name: existing.name,
            version: existing.version ?? '',
            source: existing.source ?? 'manual',
            trustLevel: existing.trustLevel ?? 'community',
            action: enabled ? 'enable' : 'disable',
            decision: enabled && existing.trustLevel === 'community' ? 'confirmed' : 'allowed',
            detail: enabled ? '通过主对话启用 MCP 配置' : '通过主对话停用 MCP 配置'
          })
          // 停用时关闭已建连接
          if (!enabled && ctx.closeMcpConnection) {
            try {
              await ctx.closeMcpConnection(existing.id)
            } catch {
              // 关闭连接失败不影响状态更新
            }
          }
          // 返回结果
          return { ok: true, message: `MCP「${existing.name}」已${enabled ? '启用' : '停用'}` }
        }
        // 删除 MCP 配置
        if (action === 'delete') {
          // 读 ID
          const id = readString(data.id)
          // 读原配置用于审计
          const existing = getMcpConfig(ctx.db, { ...ctx.scope, id })
          if (!existing) return { ok: false, error: 'MCP 配置不存在或无权访问' }
          // 先关闭连接
          if (ctx.closeMcpConnection) {
            try {
              await ctx.closeMcpConnection(id)
            } catch {
              // 关闭连接失败不阻断删除
            }
          }
          // 删除记录
          const removed = deleteMcpConfig(ctx.db, { ...ctx.scope, id })
          if (!removed) return { ok: false, error: 'MCP 配置不存在或无权访问' }
          // 写删除审计
          addMarketAudit(ctx.db, ctx.scope, {
            itemType: 'mcp',
            itemId: existing.id,
            name: existing.name,
            version: existing.version ?? '',
            source: existing.source ?? 'manual',
            trustLevel: existing.trustLevel ?? 'community',
            action: 'remove',
            decision: 'allowed',
            detail: '通过主对话删除 MCP 配置'
          })
          // 返回成功
          return { ok: true, message: `MCP「${existing.name}」已删除` }
        }
        // 未知动作
        return { ok: false, error: `不支持的 action：${action}` }
      } catch (error) {
        // 异常转可读错误
        return { ok: false, error: errorText(error, '操作 MCP 配置失败') }
      }
    }
  }

  // 项目管理工具
  const projectTool: ToolDefinition = {
    name: 'project_manage',
    description:
      '管理当前账号的项目分组（每个项目绑定一个本地工作目录，项目内会话的 Agent 操作限制在该目录）。action=list 查看全部项目；action=create 新建项目（name 与 workspacePath 必填，workspacePath 必须是本机已存在的绝对文件夹路径；用户没给路径时先问用户）；action=update 修改名称或工作目录（id 必填，name/workspacePath 可选）；action=delete 删除项目分组（id 必填，项目内会话会回到普通会话，不删除聊天记录与文件）。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'update', 'delete'], description: '要执行的动作' },
        id: { type: 'string', description: '项目 ID（update/delete 必填）' },
        name: { type: 'string', description: '项目名称' },
        workspacePath: { type: 'string', description: '项目工作目录绝对路径' }
      },
      required: ['action'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = asObject(args)
      // 动作名
      const action = readString(data.action)
      try {
        // 列出全部项目
        if (action === 'list') {
          // 按账号查询
          const projects = listProjects(ctx.db, ctx.scope.tenantId, ctx.scope.userId)
          // 返回列表
          return { ok: true, total: projects.length, projects }
        }
        // 新建项目
        if (action === 'create') {
          // 校验工作目录存在
          const workspacePath = validateWorkspaceDir(data.workspacePath)
          // 写入项目
          const project = createProject(ctx.db, {
            tenantId: ctx.scope.tenantId,
            userId: ctx.scope.userId,
            name: readString(data.name),
            workspacePath
          })
          // 返回新项目
          return { ok: true, message: `项目「${project.name}」已创建`, project }
        }
        // 更新项目
        if (action === 'update') {
          // 项目 ID 必填
          const id = readString(data.id)
          if (!id) return { ok: false, error: '请提供项目 id' }
          // 需要改目录时校验存在
          const workspacePath = data.workspacePath !== undefined ? validateWorkspaceDir(data.workspacePath) : undefined
          // 更新并校验归属
          const project = updateProject(
            ctx.db,
            ctx.scope.tenantId,
            ctx.scope.userId,
            id,
            data.name !== undefined ? { name: readString(data.name), workspacePath } : { workspacePath }
          )
          // 不存在或越权
          if (!project) return { ok: false, error: '项目不存在或无权修改' }
          // 返回更新结果
          return { ok: true, message: `项目「${project.name}」已更新`, project }
        }
        // 删除项目
        if (action === 'delete') {
          // 项目 ID 必填
          const id = readString(data.id)
          if (!id) return { ok: false, error: '请提供项目 id' }
          // 删除并校验归属
          const deleted = deleteProject(ctx.db, ctx.scope.tenantId, ctx.scope.userId, id)
          // 不存在或越权
          if (!deleted) return { ok: false, error: '项目不存在或无权删除' }
          // 返回成功
          return { ok: true, message: '项目已删除，项目内会话已回到普通会话' }
        }
        // 未知动作
        return { ok: false, error: `不支持的 action：${action}` }
      } catch (error) {
        // 异常转可读错误
        return { ok: false, error: errorText(error, '操作项目失败') }
      }
    }
  }

  // 模型配置查看与默认模型切换工具
  const modelProfileTool: ToolDefinition = {
    name: 'model_profile_manage',
    description:
      '查看当前账号的模型配置并切换默认模型（不返回 API Key）。action=list 查看全部模型（含是否默认）；action=set_default 把指定模型设为默认（id 必填，或传 model 名称/真实模型 ID 由系统解析）。新增或编辑模型密钥请用户在设置页面操作，不要通过对话收集 API Key。',
    source: 'local',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'set_default'], description: '要执行的动作' },
        id: { type: 'string', description: '模型配置 ID（set_default 使用）' },
        model: { type: 'string', description: '模型名称或真实模型 ID（没有 id 时用于解析）' }
      },
      required: ['action'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = asObject(args)
      // 动作名
      const action = readString(data.action)
      try {
        // 列出模型配置
        if (action === 'list') {
          // 读取并转安全摘要（等待云端目录刷新，保证与界面模型列表同一数据源）
          const models = (await loadModelProfiles(ctx)).map((item) => ({
            id: item.id,
            name: item.name,
            provider: item.provider,
            modelId: item.modelId,
            isDefault: item.isDefault,
            supportsTools: item.supportsTools,
            supportsReasoning: item.supportsReasoning,
            hasApiKey: item.hasApiKey
          }))
          // 返回列表
          return { ok: true, total: models.length, models }
        }
        // 切换默认模型
        if (action === 'set_default') {
          // 优先 ID，其次按名称解析（等待模型名称解析完成）
          const target = readString(data.id) || (await resolveModelProfileRef(ctx, readString(data.model)))
          // 阶段 21H：网关目录模型由管理员统一配置，不参与本地默认模型
          if (parseGatewayProfileId(target)) {
            // 返回可读提示
            return { ok: false, error: '云端网关目录模型无需设为默认，可直接在输入区选择使用' }
          }
          // 校验 ID 存在（等待模型校验完成）
          await assertProfileId(ctx, target)
          // 设为默认
          const models = ctx.setDefaultModel(ctx.scope, target)
          // 找到新默认模型
          const current = models.find((item) => item.isDefault)
          // 返回结果
          return { ok: true, message: `默认模型已切换为「${current?.name ?? target}」`, modelId: target }
        }
        // 未知动作
        return { ok: false, error: `不支持的 action：${action}` }
      } catch (error) {
        // 异常转可读错误
        return { ok: false, error: errorText(error, '操作模型配置失败') }
      }
    }
  }

  // 收集全部系统管理工具并校验名称与元数据集合一致
  const tools = [scheduledTaskTool, agentConfigTool, permissionRuleTool, skillTool, mcpServerTool, projectTool, modelProfileTool]
  // 开发期一致性保护：漏登记会导致写操作被自动放行
  for (const tool of tools) {
    // 每个系统管理工具都必须在元数据集合里
    if (!SYSTEM_MANAGEMENT_TOOL_NAMES.has(tool.name)) throw new Error(`系统管理工具未登记权限元数据：${tool.name}`)
  }
  // 返回工具列表
  return tools
}