/**
 * 官方智能体本机只读运行副本同步（阶段 27 修复）：
 * - 云端官方智能体是可迭代的单一事实来源：平台管理员/开发者编辑并重新发布后，
 *   本机 `agent_configs` 里 `source = 'official'` 的只读副本必须在对话前自动覆盖同步，
 *   不能只在「开始对话」那一刻材质化一次，否则旧会话会一直使用旧提示词/旧温度/旧模型；
 * - 同步前仍走云端运行时接口做订阅门控（方案 A）：未订阅齐全返回 403 时拒绝运行并给出缺失能力提示；
 * - 云端暂时不可达（网络/5xx）时保留本机缓存副本继续对话，不因临时网络问题阻断用户。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { AgentConfigView } from '@shared/models'
import { ensureValidSession } from '../ipc/auth'
import {
  CloudApiError,
  type CloudOfficialAgentAdminView,
  type CloudOfficialAgentRuntimeView
} from '../cloud-client/http'
// 阶段 32 修复：统一用会话型客户端（动态令牌 + 401 自动续期重试一次）
import { createSessionCloudClient } from '../cloud-client/session-client'
import {
  deleteOfficialAgentCopy,
  getAgentConfig,
  listMcpConfigs,
  listOfficialAgentConfigs,
  listSkillPackages,
  upsertOfficialAgentConfig
} from '../local-db/repositories'
import { mcpManager } from '../mcp/manager'
import { listModelProfiles } from '../models/store'

/** 账号作用域：租户 + 用户，所有本机读写必须带这两个维度隔离。 */
interface AccountScope {
  // 租户 ID
  tenantId: string
  // 用户 ID
  userId: string
}

/** 能力最小描述：只保留同步材质化需要的市场条目 ID 与展示名。 */
interface CapabilityRef {
  // 官方市场条目 ID（云端 item_id）
  itemId: string
  // 能力展示名（缺失时用于提示用户）
  name: string
}

/** 官方智能体同步来源：把云端运行时/管理端视图归一成材质化所需字段。 */
export interface OfficialAgentSyncSource {
  // 云端官方智能体 ID
  id: string
  // 名称
  name: string
  // 简介
  description: string
  // 完整系统提示词（仅在订阅齐全的运行时接口或管理端视图里才有）
  systemPrompt: string
  // 绑定的模型 ID（空串表示跟随用户当前模型）
  modelId: string
  // 采样温度
  temperature: number
  // 引用的官方 MCP 能力
  mcpCapabilities: CapabilityRef[]
  // 引用的官方 Skill 能力
  skillCapabilities: CapabilityRef[]
}

/** 材质化结果：成功返回本机只读配置，失败返回可读原因。 */
export type OfficialAgentMaterializeResult =
  | { ok: true; local: AgentConfigView }
  | { ok: false; message: string }

/** 对话前同步结果：ok=false 表示订阅/上下架校验不通过必须阻断，local=null 表示保留本机缓存继续。 */
export type OfficialAgentSyncResult =
  | { ok: true; local: AgentConfigView | null }
  | { ok: false; message: string }

/** 把云端运行时视图转成材质化来源。 */
export function sourceFromRuntime(raw: CloudOfficialAgentRuntimeView): OfficialAgentSyncSource {
  // 逐字段映射，避免把云端下划线命名泄漏到下游
  return {
    id: raw.id,
    name: raw.name,
    description: raw.description || '',
    systemPrompt: raw.system_prompt || '',
    modelId: raw.model_id || '',
    temperature: Number(raw.temperature ?? 0.7),
    mcpCapabilities: (raw.mcp_capabilities || []).map((cap) => ({ itemId: cap.item_id, name: cap.name })),
    skillCapabilities: (raw.skill_capabilities || []).map((cap) => ({ itemId: cap.item_id, name: cap.name }))
  }
}

/** 把云端管理端视图转成材质化来源（管理员刚保存后同步自己本机副本使用）。 */
export function sourceFromAdmin(raw: CloudOfficialAgentAdminView): OfficialAgentSyncSource {
  // 管理端与运行时字段名一致，直接复用映射
  return sourceFromRuntime(raw as unknown as CloudOfficialAgentRuntimeView)
}

/**
 * 把官方智能体最新配置材质化为当前账号的本机只读运行副本。
 * 固定主键 official:<cloudId>:<userId>，重复调用覆盖同步；缺失本机 MCP/Skill 时返回可读提示。
 */
export async function materializeOfficialAgentConfig(
  db: DatabaseSync,
  scope: AccountScope,
  source: OfficialAgentSyncSource
): Promise<OfficialAgentMaterializeResult> {
  // 汇总 MCP 工具白名单（serverId:toolName）
  const tools: string[] = []
  // 逐个校验官方要求引用的 MCP 是否已在本机安装并启用
  for (const cap of source.mcpCapabilities || []) {
    // 找本机已安装并启用且市场条目 ID 匹配的 MCP 配置
    const config = listMcpConfigs(db, scope).find((item) => item.enabled && item.marketItemId === cap.itemId)
    // 未安装/未启用给出清晰提示
    if (!config) {
      // 返回可读缺失提示
      return { ok: false, message: `请先到「插件与技能」市场安装并启用官方 MCP「${cap.name}」` }
    }
    // 拉取该 MCP 的工具清单，生成白名单键
    try {
      // 读取（或复用缓存）工具列表
      const list = await mcpManager.listTools(config)
      // 逐工具写入白名单键
      for (const tool of list) tools.push(`${config.id}:${tool.name}`)
    } catch (error) {
      // 连接失败时返回可读提示，避免带着残缺工具白名单运行
      return {
        ok: false,
        message: `无法连接官方 MCP「${cap.name}」：${error instanceof Error ? error.message : '连接失败'}`
      }
    }
  }
  // 汇总 Skill 名称白名单
  const skills: string[] = []
  // 本机已安装且启用的 Skill 列表只查一次
  const packages = listSkillPackages(db, scope).filter((item) => item.enabled)
  // 逐个校验官方要求引用的 Skill 是否已在本机安装并启用
  for (const cap of source.skillCapabilities || []) {
    // 优先按市场条目 ID 匹配，老安装副本没有 marketItemId 时回退按名称匹配
    const pkg = packages.find((item) => item.marketItemId === cap.itemId) || packages.find((item) => item.name === cap.name)
    // 未安装/未启用提示
    if (!pkg) {
      // 返回可读缺失提示
      return { ok: false, message: `请先到「插件与技能」市场安装并启用官方 Skill「${cap.name}」` }
    }
    // 记录 Skill 名称白名单
    skills.push(pkg.name)
  }
  // 解析官方智能体指定模型到本机模型配置 ID；找不到时退回跟随当前模型
  let profileId = ''
  // 只有官方配置了模型 ID 才解析
  if (source.modelId) {
    // 按上游模型 ID 匹配本机模型配置
    const matched = listModelProfiles(scope).find((item) => item.modelId === source.modelId)
    // 找到则绑定本机配置 ID
    profileId = matched ? matched.id : ''
  }
  // 覆盖同步当前账号的只读运行副本
  try {
    // 写入本机只读配置（固定主键覆盖）
    const local = upsertOfficialAgentConfig(db, scope, {
      cloudAgentId: source.id,
      name: source.name,
      description: source.description,
      systemPrompt: source.systemPrompt,
      profileId,
      temperature: source.temperature,
      skills,
      tools
    })
    // 返回同步后的只读配置
    return { ok: true, local }
  } catch (error) {
    // 本地写库异常转可读提示
    return { ok: false, message: error instanceof Error ? error.message : '同步官方智能体失败' }
  }
}

/**
 * 从云端拉取官方智能体最新运行时配置并覆盖本机只读副本。
 * - 403（订阅缺失）→ ok=false 阻断运行并保留本机副本；
 * - 404（已下架/已删除）→ 清理本机只读副本并解绑会话，同时 ok=false 阻断运行；
 * - 云端不可达/5xx/未登录 → ok=true 且 local=null，继续使用本机已有缓存副本。
 */
export async function syncOfficialAgentRuntime(
  db: DatabaseSync,
  scope: AccountScope,
  cloudAgentId: string
): Promise<OfficialAgentSyncResult> {
  // 空 ID 或不存在本机副本时无需同步
  if (!cloudAgentId) return { ok: true, local: null }
  // 确保登录会话有效（过期自动刷新）
  const session = await ensureValidSession()
  // 未登录时不在这里报错，保留本机缓存由后续流程按现有规则处理
  if (!session) return { ok: true, local: null }
  try {
    // 调云端运行时接口（云端做订阅齐全校验并返回完整提示词），请求令牌无效时自动续期重试一次
    const runtime = await createSessionCloudClient().getOfficialAgentRuntime(cloudAgentId)
    // 用云端最新配置覆盖同步本机只读副本
    const result = await materializeOfficialAgentConfig(db, scope, sourceFromRuntime(runtime))
    // 本机缺 MCP/Skill 等可读失败直接透传阻断
    if (!result.ok) return { ok: false, message: result.message }
    // 返回最新只读配置
    return { ok: true, local: result.local }
  } catch (error) {
    // 404 官方智能体已删除或已下架：清理本机只读副本并解绑会话，避免列表里残留已下架的官方智能体
    if (error instanceof CloudApiError && error.status === 404) {
      // 删除本机副本与相关会话绑定，失败不抛出，交给调用方按原错误提示处理
      try {
        // 执行清理
        deleteOfficialAgentCopy(db, scope, cloudAgentId)
      } catch {
        // 清理失败不覆盖云端 404 的可读错误
      }
      // 阻断并用云端可读原因提示
      return { ok: false, message: error.message }
    }
    // 403 订阅不满足：保留本机副本（内容仍可展示，只是当前订阅不足），阻断运行
    if (error instanceof CloudApiError && error.status === 403) {
      // 返回可读原因
      return { ok: false, message: error.message }
    }
    // 网络不可达或云端临时异常：保留本机缓存副本，不阻断用户对话
    return { ok: true, local: null }
  }
}

/**
 * 同步当前账号全部官方智能体只读副本（列表加载时调用）：
 * 单个同步失败（如订阅已过期）只跳过该项并保留旧缓存，不影响列表返回。
 */
export async function syncAllOfficialAgentCopies(db: DatabaseSync, scope: AccountScope): Promise<void> {
  // 读取当前账号已有的官方只读副本
  const copies = listOfficialAgentConfigs(db, scope)
  // 逐个按云端最新版本同步
  for (const copy of copies) {
    // 没有云端 ID 的异常旧数据跳过
    if (!copy.cloudAgentId) continue
    try {
      // 同步单个官方智能体（失败时不抛出）
      await syncOfficialAgentRuntime(db, scope, copy.cloudAgentId)
    } catch {
      // 单个异常不影响其他副本与列表返回
    }
  }
}

/** 当前账号本机是否已有某个官方智能体的只读副本（管理员保存后决定是否立即覆盖同步）。 */
export function hasOfficialAgentCopy(db: DatabaseSync, scope: AccountScope, cloudAgentId: string): boolean {
  // 固定主键规则与仓储材质化保持一致
  const localId = `official:${cloudAgentId}:${scope.userId}`
  // 存在即返回 true
  return Boolean(getAgentConfig(db, scope, localId))
}