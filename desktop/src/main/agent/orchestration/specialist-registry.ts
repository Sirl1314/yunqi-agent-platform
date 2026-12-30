/**
 * 统一专家注册表（阶段 33）：
 * 把本地智能体、官方智能体只读副本与自定义子智能体统一投影成 SpecialistCard，
 * 路由、委派工具、提示词与 UI 都读这一份注册表；所有查询强制 tenant_id + user_id 隔离。
 * 缓存按“更新时间指纹”自动失效，任何写库路径（含系统工具）修改配置后无需手动清缓存也不会读到陈旧数据。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { AgentConfigView } from '@shared/models'
import {
  listAgentConfigs,
  listOfficialAgentConfigs,
  listSubagentConfigs
} from '../../local-db/repositories'
import type { SubagentConfigView } from '@shared/models'
import type { SpecialistCard, SpecialistEntry, SpecialistHandoffPolicy } from './types'

/** 注册表缓存条目：同时保存指纹与投影结果。 */
interface RegistryCacheEntry {
  // 数据库指纹（数量 + 最大 updated_at），变化即失效
  fingerprint: string
  // 投影后的完整专家条目
  entries: SpecialistEntry[]
}

/** 按账号缓存的注册表（避免每轮重复解析 JSON 与投影）。 */
const registryCache = new Map<string, RegistryCacheEntry>()

/** 账号作用域。 */
interface AccountScope {
  // 租户 ID
  tenantId: string
  // 用户 ID
  userId: string
}

/** 生成账号缓存键。 */
function cacheKey(scope: AccountScope): string {
  // 租户 + 用户唯一确定一个本机账号
  return `${scope.tenantId}::${scope.userId}`
}

/** 读取数据库当前指纹：两张配置表的记录数与最近更新时间。 */
function readFingerprint(db: DatabaseSync, scope: AccountScope): string {
  // 查询智能体配置表统计
  const agents = db
    .prepare(
      `SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), '') AS u
       FROM agent_configs WHERE tenant_id = ? AND user_id = ?`
    )
    .get(scope.tenantId, scope.userId) as { c?: number; u?: string } | undefined
  // 查询子智能体表统计
  const subagents = db
    .prepare(
      `SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), '') AS u
       FROM subagent_configs WHERE tenant_id = ? AND user_id = ?`
    )
    .get(scope.tenantId, scope.userId) as { c?: number; u?: string } | undefined
  // 拼接成稳定指纹
  return `${agents?.c ?? 0}:${agents?.u ?? ''}|${subagents?.c ?? 0}:${subagents?.u ?? ''}`
}

/** 显式清除某账号注册表缓存（极端情况下测试或手动刷新使用）。 */
export function invalidateSpecialistRegistry(scope: AccountScope): void {
  // 直接删除对应缓存键
  registryCache.delete(cacheKey(scope))
}

/** 把多行文本或分号分隔文本拆成场景列表，限制条数与长度。 */
function splitLines(raw: string | undefined, maxItems = 8): string[] {
  // 空值返回空数组
  if (!raw) return []
  // 按换行/分号/句号切分并清洗
  return raw
    .split(/[\n;；。]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, maxItems)
}

/** 截断文本到指定长度，避免卡片与提示词过长。 */
function clipText(value: string | undefined, maxLength: number): string {
  // 非字符串按空串处理
  const text = typeof value === 'string' ? value.trim() : ''
  // 超长截断并加省略号
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text
}

/** 把智能体配置投影为注册表条目（纯函数，便于单测）。 */
export function projectAgentConfigEntry(config: AgentConfigView): SpecialistEntry {
  // 是否官方只读副本
  const isOfficial = config.source === 'official'
  // 官方默认策略：未显式配置专长卡片时降级 delegate_only，防止未验证自动接管
  const hasExplicitRouting = Boolean(
    config.domain?.trim() || (config.routingAliases?.length ?? 0) > 0 || (config.routingExamples?.length ?? 0) > 0
  )
  // 阶段 36 修复：云端官方智能体尚未提供域名/别名/典型说法字段，但平台已给出名称与简介；带简介的官方智能体按已配置专长卡片处理，否则自动接管会被永久降级成 delegate_only
  const officialHasRoutingCard = hasExplicitRouting || Boolean(config.name?.trim() && (config.description?.trim() || config.systemPrompt?.trim()))
  // 计算最终接管策略
  const handoffPolicy: SpecialistHandoffPolicy = isOfficial
    ? config.routingHandoffPolicy === 'manual'
      ? 'manual'
      : config.routingHandoffPolicy === 'auto' && officialHasRoutingCard
        ? 'auto'
        : 'delegate_only'
    : config.routingHandoffPolicy === 'delegate_only' || config.routingHandoffPolicy === 'manual'
      ? config.routingHandoffPolicy
      : 'auto'
  // MCP 工具与内置工具按是否含冒号区分展示
  const mcpTools = (config.tools ?? []).filter((item) => item.includes(':'))
  // 非 MCP 的内置工具名
  const builtinTools = (config.tools ?? []).filter((item) => !item.includes(':'))
  // 一句话摘要优先 description，其次业务域，最后截取系统提示词
  const summary = clipText(config.description || config.domain || config.systemPrompt, 120)
  // 适用场景优先结构化字段，否则用典型说法兜底
  const whenToUse = splitLines(config.routingWhenToUse).length > 0 ? splitLines(config.routingWhenToUse) : (config.routingExamples ?? []).slice(0, 6)
  // 不适用场景
  const whenNotToUse = splitLines(config.routingWhenNotToUse)
  // 返回完整条目
  return {
    card: {
      id: config.id,
      source: isOfficial ? 'official' : 'local',
      name: config.name,
      // 别名去掉与名称相同的项，避免重复计分
      aliases: (config.routingAliases ?? []).filter((item) => item && item !== config.name),
      domain: clipText(config.domain || '', 40) || (isOfficial ? '官方' : '通用'),
      summary,
      whenToUse,
      whenNotToUse,
      examples: (config.routingExamples ?? []).slice(0, 12),
      negativeExamples: (config.routingNegativeExamples ?? []).slice(0, 12),
      capabilities: { tools: builtinTools, skills: config.skills ?? [], mcp: mcpTools },
      // 官方副本已通过订阅门控材质化到本机，存在即视为就绪；本地智能体默认就绪
      ready: true,
      handoffPolicy,
      priority: Number(config.routingPriority) || 0,
      modelProfileId: config.profileId || ''
    },
    systemPrompt: config.systemPrompt || '',
    profileId: config.profileId || '',
    temperature: config.temperature,
    tools: config.tools ?? [],
    skills: config.skills ?? [],
    // 专家委派默认只读执行，避免绕过主对话的权限与审批链路
    mode: 'readonly'
  }
}

/** 把自定义子智能体投影为 delegate_only 候选（不能接管会话）。 */
export function projectSubagentEntry(config: SubagentConfigView): SpecialistEntry {
  // 子智能体 ID 加前缀，避免与智能体配置 ID 冲突
  const cardId = `subagent:${config.id}`
  // 工具清单拆分 MCP 与内置
  const mcpTools = (config.tools ?? []).filter((item) => item.includes(':'))
  // 内置工具
  const builtinTools = (config.tools ?? []).filter((item) => !item.includes(':'))
  // 返回条目
  return {
    card: {
      id: cardId,
      source: 'subagent',
      name: config.name,
      aliases: [],
      domain: '子智能体',
      summary: clipText(config.description || config.systemPrompt, 120),
      whenToUse: config.description ? [clipText(config.description, 80)] : [],
      whenNotToUse: [],
      examples: [],
      negativeExamples: [],
      capabilities: { tools: builtinTools, skills: [], mcp: mcpTools },
      ready: true,
      // 子智能体只允许被委派，不能接管会话
      handoffPolicy: 'delegate_only',
      priority: 0,
      modelProfileId: config.profileId || ''
    },
    systemPrompt: config.systemPrompt || '',
    profileId: config.profileId || '',
    temperature: config.temperature,
    tools: config.tools ?? [],
    skills: [],
    // 保持子智能体自身声明的只读/可写模式
    mode: config.mode === 'write' ? 'write' : 'readonly'
  }
}

/** 构建当前账号的完整专家条目列表（带缓存与自动失效）。 */
export function listSpecialistEntries(
  db: DatabaseSync,
  scope: AccountScope,
  options: { bypassCache?: boolean } = {}
): SpecialistEntry[] {
  // 计算当前数据库指纹
  const fingerprint = readFingerprint(db, scope)
  // 缓存键
  const key = cacheKey(scope)
  // 命中且指纹一致就直接复用
  if (!options.bypassCache) {
    const cached = registryCache.get(key)
    // 指纹未变化说明配置未修改
    if (cached && cached.fingerprint === fingerprint) return cached.entries
  }
  // 读取本地自定义智能体（已按租户 + 用户过滤）
  const localAgents = listAgentConfigs(db, scope)
  // 读取官方只读副本
  const officialAgents = listOfficialAgentConfigs(db, scope)
  // 读取子智能体定义
  const subagents = listSubagentConfigs(db, scope)
  // 过滤关闭自动路由召回的智能体，再统一投影
  const entries: SpecialistEntry[] = [
    ...localAgents.filter((item) => item.routingEnabled !== false).map(projectAgentConfigEntry),
    ...officialAgents.filter((item) => item.routingEnabled !== false).map(projectAgentConfigEntry),
    ...subagents.map(projectSubagentEntry)
  ]
  // 写入缓存
  registryCache.set(key, { fingerprint, entries })
  // 返回条目列表
  return entries
}

/** 仅返回可路由的专家卡片（就绪且非 manual）。 */
export function listRoutableCards(entries: SpecialistEntry[]): SpecialistCard[] {
  // 只保留 ready 且允许自动召回的卡片
  return entries.filter((item) => item.card.ready && item.card.handoffPolicy !== 'manual').map((item) => item.card)
}

/** 按 ID 查找专家条目（不存在返回 null）。 */
export function findSpecialistEntry(entries: SpecialistEntry[], id: string): SpecialistEntry | null {
  // 线性查找即可，专家数量很少
  return entries.find((item) => item.card.id === id) ?? null
}

/** 把专家卡片渲染成紧凑提示词文本（供提示词 / 路由分类输入共用），限制单卡长度。 */
export function renderSpecialistCardForPrompt(card: SpecialistCard): string {
  // 逐行拼装短卡片，只含路由必要信息
  const lines = [
    // 固定 ID 供模型原样返回
    `- id: ${card.id}`,
    // 名称与业务域
    `  name: ${card.name}${card.domain ? `（${card.domain}）` : ''}`,
    // 别名
    card.aliases.length > 0 ? `  aliases: ${card.aliases.slice(0, 8).join('、')}` : '',
    // 一句话能力
    card.summary ? `  summary: ${clipText(card.summary, 80)}` : '',
    // 适用场景
    card.whenToUse.length > 0 ? `  when_to_use: ${card.whenToUse.slice(0, 4).map((item) => clipText(item, 40)).join('；')}` : '',
    // 不适用场景
    card.whenNotToUse.length > 0 ? `  when_not_to_use: ${card.whenNotToUse.slice(0, 3).map((item) => clipText(item, 40)).join('；')}` : '',
    // 典型说法
    card.examples.length > 0 ? `  examples: ${card.examples.slice(0, 4).map((item) => clipText(item, 36)).join(' / ')}` : '',
    // 是否允许接管会话
    `  handoff_policy: ${card.handoffPolicy}`
  ]
  // 过滤空行并截断总长度（约 180 token 上限对应的字符预算）
  return lines.filter(Boolean).join('\n').slice(0, 720)
}