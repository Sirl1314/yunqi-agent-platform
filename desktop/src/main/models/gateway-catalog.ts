/**
 * 云端网关模型目录：拉取、缓存与视图转换。
 *
 * 目标：管理员在「云端模型渠道」配置的模型自动出现在所有用户的模型选择列表里，
 * 用户零配置直接选（对齐豆包等主流产品）；列表按来源分组（云栖官方 / 本租户）。
 * 目录条目用虚拟配置 ID（gateway:scope:modelId）进入统一模型列表，
 * 运行时由 resolveProfileSecret 解析成云端网关调用配置（登录令牌鉴权，不落盘 Key）。
 */
import type { GatewayCatalogScope, ModelProfileView } from '@shared/models'
import { gatewayProfileId } from '@shared/models'
// 上下文窗口统一解析：与本地模型配置共用同一套型号识别规则
import { resolveContextWindow } from '../../shared/model-context'
import type { ContextCompressionMode } from '../../shared/model-context'
// 云端网关地址与登录会话：目录拉取需要当前账号 access token
import { CLOUD_BASE_URL, ensureValidSession } from '../ipc/auth'
// 阶段 32 修复：统一用会话型客户端（动态令牌 + 401 自动续期重试一次）
import { createSessionCloudClient } from '../cloud-client/session-client'
// 本地模型配置列表：合并时隐藏手动添加的 cloud-gateway 配置（目录已覆盖），避免重复条目
import { listModelProfiles, type ModelOwner } from './store'

/** 网关目录的单个模型条目。 */
export interface GatewayCatalogEntry {
  /** 渠道作用域：platform=云栖官方，tenant=本租户。 */
  scope: GatewayCatalogScope
  /** 真实模型 ID。 */
  modelId: string
}

/** 目录缓存有效期：60 秒内不重复请求云端，管理员改渠道后最多一分钟内生效。 */
const CATALOG_CACHE_TTL_MS = 60_000

/** 目录缓存：key 为「租户:用户」，按账号隔离，切换账号/租户后自然失效。 */
const catalogCache = new Map<string, { fetchedAt: number; entries: GatewayCatalogEntry[] }>()

/** 拼目录缓存键。 */
function cacheKey(owner: ModelOwner): string {
  // 租户与用户两级隔离
  return `${owner.tenantId}:${owner.userId}`
}

/** 读未过期的目录缓存；没有缓存或已过期返回 null。 */
export function getCachedGatewayEntries(owner: ModelOwner): GatewayCatalogEntry[] | null {
  // 取缓存记录
  const cached = catalogCache.get(cacheKey(owner))
  // 不存在直接返回 null
  if (!cached) return null
  // 过期返回 null
  if (Date.now() - cached.fetchedAt > CATALOG_CACHE_TTL_MS) return null
  // 返回缓存条目
  return cached.entries
}

/** 清理指定账号的目录缓存（登出时调用，避免残留旧租户目录）。 */
export function clearGatewayCatalogCache(owner: ModelOwner): void {
  // 删除缓存键
  catalogCache.delete(cacheKey(owner))
}

/**
 * 拉取当前账号的云端网关模型目录并写缓存。
 * 失败时返回 null：调用方降级为只显示本地模型，不阻断聊天。
 */
export async function fetchGatewayCatalog(owner: ModelOwner): Promise<GatewayCatalogEntry[] | null> {
  // 修复：缓存未过期时直接复用，避免系统工具每次读取模型列表都重复请求云端
  const cachedEntries = getCachedGatewayEntries(owner)
  // 命中有效缓存直接返回缓存条目
  if (cachedEntries) return cachedEntries
  // 先确保登录会话有效（会自动刷新过期令牌）
  const session = await ensureValidSession()
  // 未登录或刷新失败时拿不到目录
  if (!session) return null
  try {
    // 用当前账号令牌请求云端 /llm/v1/models，401 时自动续期重试一次
    const client = createSessionCloudClient()
    // 拉取模型列表
    const result = await client.listGatewayModels()
    // 解析条目：只接受 platform / tenant 两种作用域，其余忽略
    const entries: GatewayCatalogEntry[] = []
    // 逐个模型转换
    for (const item of result.data ?? []) {
      // 取模型 ID 与作用域
      const modelId = String(item.id ?? '').trim()
      // 作用域字段
      const scope = item.scope
      // 模型 ID 为空或作用域非法时跳过
      if (!modelId || (scope !== 'platform' && scope !== 'tenant')) continue
      // 收录条目
      entries.push({ scope, modelId })
    }
    // 写缓存
    catalogCache.set(cacheKey(owner), { fetchedAt: Date.now(), entries })
    // 返回条目
    return entries
  } catch {
    // 网络异常或云端未启动时静默降级
    return null
  }
}

/** 把目录条目转成统一模型视图（虚拟 ID，供选择器展示与偏好存储）。 */
export function toCatalogProfileView(entry: GatewayCatalogEntry): ModelProfileView {
  // 当前时间戳
  const now = new Date().toISOString()
  // 网关地址统一用云端 llm/v1 前缀
  const baseUrl = `${CLOUD_BASE_URL}/llm/v1`
  // 组装视图：provider 固定 cloud-gateway，调用时用登录令牌鉴权
  return {
    // 虚拟配置 ID：gateway:scope:modelId
    id: gatewayProfileId(entry.scope, entry.modelId),
    // 显示名直接用模型 ID
    name: entry.modelId,
    // 云端网关协议
    provider: 'cloud-gateway',
    // 目录模型固定归属云端网关预设
    providerPresetId: 'cloud-gateway',
    // 网关地址
    baseUrl,
    // 真实模型 ID
    modelId: entry.modelId,
    // 目录模型无需用户配置 Key，标记为已具备鉴权能力
    hasApiKey: true,
    // 不展示 Key 提示
    apiKeyHint: '',
    // 上下文窗口按型号统一识别
    contextWindow: resolveContextWindow(entry.modelId, baseUrl, null),
    // 目录模型不允许用户手动校正窗口
    contextWindowOverride: null,
    // 历史预算自动推导
    contextBudget: null,
    // 压缩方式默认智能摘要
    contextCompressionMode: 'smart' as ContextCompressionMode,
    // 云端网关模型默认支持工具调用
    supportsTools: true,
    // 云端网关模型默认支持推理强度
    supportsReasoning: true,
    // 默认中档
    defaultReasoningEffort: 'medium',
    // 厂商真实档位由运行时按模型解析
    reasoningLevels: null,
    // 目录模型不参与本地默认模型
    isDefault: false,
    // 创建/更新时间
    createdAt: now,
    updatedAt: now,
    // 来源作用域：选择器按它分组显示
    catalogScope: entry.scope
  }
}

/**
 * 合并当前账号可用模型列表（同步）：
 * 云端目录条目在前（官方 → 本租户），本地配置在后且隐藏手动添加的 cloud-gateway 条目（目录已覆盖，避免重名重复）。
 * 目录缓存未命中时只返回本地列表；IPC 层负责先 fetchGatewayCatalog 再调用本函数。
 */
export function listMergedProfiles(owner: ModelOwner): ModelProfileView[] {
  // 结果列表：目录在前
  const merged: ModelProfileView[] = []
  // 读目录缓存
  const cached = getCachedGatewayEntries(owner)
  // 命中缓存时先放官方，再放本租户，保持分组顺序稳定
  if (cached) {
    // 官方渠道模型
    for (const entry of cached.filter((item) => item.scope === 'platform')) {
      // 转视图追加
      merged.push(toCatalogProfileView(entry))
    }
    // 本租户渠道模型
    for (const entry of cached.filter((item) => item.scope === 'tenant')) {
      // 转视图追加
      merged.push(toCatalogProfileView(entry))
    }
  }
  // 本地配置：跳过手动添加的 cloud-gateway（目录已覆盖同一模型）
  for (const profile of listModelProfiles(owner)) {
    // 手动添加的网关配置不重复展示
    if (profile.provider === 'cloud-gateway') continue
    // 追加本地配置
    merged.push(profile)
  }
  // 返回合并列表
  return merged
}

/**
 * 合并当前账号可用模型列表（异步，保证目录缓存有效）：
 * 缓存未过期直接合并；缓存缺失或过期时先拉取云端目录再合并，拉取失败降级为只返回本地列表。
 * 供系统管理工具等需要与界面模型列表同一数据源的调用方使用，避免只读同步缓存导致云端模型“消失”。
 */
export async function listMergedProfilesFresh(owner: ModelOwner): Promise<ModelProfileView[]> {
  // 先检查目录缓存是否仍有效
  const cached = getCachedGatewayEntries(owner)
  // 缓存缺失或过期时尝试刷新一次云端目录（失败时静默降级，不阻断调用方）
  if (!cached) await fetchGatewayCatalog(owner)
  // 复用统一的合并逻辑输出目录模型 + 本地模型
  return listMergedProfiles(owner)
}
