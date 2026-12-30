/**
 * 官方市场源头条目删除后的本机副本自动清理：
 * - 云端官方市场条目被删除后，本机 `source = 'market:official'` 且带 `marketItemId` 的 MCP / Skill 副本必须同步卸载；
 * - 只有对应类型的云端官方列表拉取成功时才执行清理，未登录或网络失败直接跳过，避免误删本机配置；
 * - 同一账号并发调用复用同一个 Promise；不做时间节流，保证删除后切回列表页立即生效。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { CloudOfficialMcpItem } from '../cloud-client/http'
import { ensureValidSession } from '../auth/session-manager'
import { createSessionCloudClient } from '../cloud-client/session-client'
import {
  addMarketAudit,
  deleteMcpConfig,
  deleteSkillPackage,
  listMcpConfigs,
  listSkillPackages,
  saveMcpConfig
} from '../local-db/repositories'
import { buildCloudGatewayAuthHeaders } from '../mcp/cloud-token'
import { mcpManager } from '../mcp/manager'
import { deleteOAuthTokens } from '../mcp/oauth'
import { removeManagedSkillDir } from '../agent/skills/importer'

/** 正在进行的检查缓存：同一账号并发请求复用同一个 Promise，避免重复清理。 */
const inFlightChecks = new Map<string, Promise<OfficialCleanupSummary>>()

/** 本次自动卸载结果摘要。 */
export interface OfficialCleanupSummary {
  /** 卸载的官方 MCP 数量。 */
  removedMcp: number
  /** 阶段 45：自动迁移到云网关的官方 MCP 数量。 */
  migratedMcp: number
  /** 卸载的官方 Skill 数量。 */
  removedSkills: number
  /** 被卸载条目名称，供日志与提示使用。 */
  names: string[]
}

/** 账号作用域：租户 + 用户，所有本机读写必须带这两个维度隔离。 */
interface CleanupScope {
  // 租户 ID
  tenantId: string
  // 用户 ID
  userId: string
}

/** 通过当前会话拉取云端官方 MCP / Skill 目录，单个类型失败不影响另一个类型。 */
async function loadCloudOfficialLists(): Promise<{
  // 阶段 45：仍上架的云端官方 MCP 完整条目（用于自动迁移本机旧配置）
  mcpItems: CloudOfficialMcpItem[] | null
  // MCP 列表结果（成功时带云端条目 ID 集合）
  mcpIds: Set<string> | null
  // Skill 列表结果（成功时带云端条目 ID 集合）
  skillIds: Set<string> | null
}> {
  // 先确认会话有效
  const session = await ensureValidSession()
  // 未登录不执行清理，避免把未登录误判成条目已删除
  if (!session) return { mcpItems: null, mcpIds: null, skillIds: null }
  // 创建会话型客户端
  const client = createSessionCloudClient()
  // 两类官方目录并行拉取，失败互不影响
  const [mcpResult, skillResult] = await Promise.allSettled([
    client.listOfficialMcp(),
    client.listOfficialSkills()
  ])
  // MCP 拉取成功时只保留上架条目（待审核/已驳回视为已下架，本机副本需同步卸载）
  const mcpItems =
    mcpResult.status === 'fulfilled'
      ? mcpResult.value.filter((item) => !item.status || item.status === 'approved')
      : null
  // MCP 条目 ID 集合
  const mcpIds = mcpItems ? new Set(mcpItems.map((item) => item.id)) : null
  // Skill 拉取成功时收集仍上架的条目 ID
  const skillIds =
    skillResult.status === 'fulfilled'
      ? new Set(
          skillResult.value
            .filter((item) => !item.status || item.status === 'approved')
            .map((item) => item.id)
        )
      : null
  // 返回两类结果
  return { mcpItems, mcpIds, skillIds }
}

/** 对“当前账号在本机已安装官方副本”执行一次云端存在性核对与自动卸载。 */
async function runOfficialCleanup(
  db: DatabaseSync,
  scope: CleanupScope,
  userDataDir: string
): Promise<OfficialCleanupSummary> {
  // 结果统计
  const summary: OfficialCleanupSummary = { removedMcp: 0, migratedMcp: 0, removedSkills: 0, names: [] }
  // 找出本机来自官方市场的 MCP 副本（兼容早期未写入 marketItemId 的旧安装，后续按名称兜底迁移）
  const officialMcps = listMcpConfigs(db, scope).filter(
    (config) => config.source === 'market:official'
  )
  // 找出本机来自官方市场且绑定云端条目 ID 的 Skill 副本
  const officialSkills = listSkillPackages(db, scope).filter(
    (skill) => skill.source === 'market:official' && skill.marketItemId
  )
  // 本机没有官方市场副本时无需请求云端
  if (officialMcps.length === 0 && officialSkills.length === 0) return summary
  // 拉取云端官方目录
  const { mcpItems, mcpIds, skillIds } = await loadCloudOfficialLists()
  // 阶段 45：云端条目切换为云网关时，自动把本机旧官方 MCP 原地迁移，无需用户重装
  if (mcpItems && officialMcps.length > 0) {
    // 按云端条目 ID 与名称建立索引，兼容早期未落 marketItemId 的本机副本
    const byId = new Map(mcpItems.map((item) => [item.id, item]))
    const byName = new Map(mcpItems.map((item) => [item.name, item]))
    // 逐条检查本机官方 MCP 是否需要迁移
    for (const config of officialMcps) {
      // 优先按 marketItemId 匹配，缺失时按同名官方条目兜底
      const item = config.marketItemId ? byId.get(config.marketItemId) : byName.get(config.name)
      // 云端条目不存在或不是云网关模式则跳过（删除逻辑在下面处理）
      if (!item || item.auth_type !== 'cloud_gateway' || !item.url) continue
      // 计算目标请求头：保留原有请求头并写入云端网关令牌占位符
      const existingHeaders = config.headers ?? {}
      const desiredHeaders = { ...existingHeaders, ...buildCloudGatewayAuthHeaders() }
      // 地址、鉴权头、来源绑定都已一致时无需重复写库
      const alreadyMigrated =
        config.url === item.url &&
        existingHeaders.Authorization === desiredHeaders.Authorization &&
        config.marketItemId === item.id
      // 已迁移则跳过
      if (alreadyMigrated) continue
      // 变更地址前先关闭旧连接，避免继续连已关闭的旧公网地址
      await mcpManager.close(config.id)
      // 原地更新本机配置，保留用户设置、启用状态与加密请求头
      saveMcpConfig(db, scope, {
        id: config.id,
        name: config.name,
        transport: config.transport,
        command: config.command,
        args: config.args,
        cwd: config.cwd,
        url: item.url,
        headers: desiredHeaders,
        enabled: config.enabled,
        trustLevel: config.trustLevel,
        source: config.source,
        version: item.version || config.version,
        marketItemId: item.id
      })
      // 写自动迁移审计
      addMarketAudit(db, scope, {
        itemType: 'mcp',
        itemId: item.id,
        name: config.name,
        version: item.version || config.version || '',
        source: config.source ?? 'market:official',
        trustLevel: config.trustLevel ?? 'official',
        action: 'update',
        decision: 'auto',
        detail: '官方 MCP 已切换为云网关鉴权，自动更新本机安装配置'
      })
      // 统计迁移数量
      summary.migratedMcp += 1
      summary.names.push(config.name)
    }
  }
  // MCP 列表拉取成功时核对并卸载已不存在的条目副本
  if (mcpIds && officialMcps.length > 0) {
    // 逐条核对本机官方 MCP
    for (const config of officialMcps) {
      // 没有绑定 marketItemId 的旧副本无法判断删除，跳过卸载
      if (!config.marketItemId) continue
      // 取官方市场条目 ID（过滤阶段已保证非空）
      const marketItemId = config.marketItemId ?? ''
      // 云端仍存在则保留
      if (mcpIds.has(marketItemId)) continue
      // 先关闭该 MCP 的运行连接
      await mcpManager.close(config.id)
      // 删除本机 MCP 配置记录（按租户 + 用户 + ID 隔离）
      deleteMcpConfig(db, { ...scope, id: config.id })
      // 连带清理该连接的 OAuth 凭证
      deleteOAuthTokens(db, scope, config.id)
      // 写自动卸载审计
      addMarketAudit(db, scope, {
        itemType: 'mcp',
        itemId: config.marketItemId ?? config.id,
        name: config.name,
        version: config.version ?? '',
        source: config.source ?? 'market:official',
        trustLevel: config.trustLevel ?? 'official',
        action: 'remove',
        decision: 'auto',
        detail: '官方市场源头条目已删除，自动卸载本机 MCP 副本'
      })
      // 统计并记录名称
      summary.removedMcp += 1
      summary.names.push(config.name)
    }
  }
  // Skill 列表拉取成功时核对并卸载已不存在的条目副本
  if (skillIds && officialSkills.length > 0) {
    // 逐条核对本机官方 Skill
    for (const skill of officialSkills) {
      // 取官方市场条目 ID（过滤阶段已保证非空）
      const marketItemId = skill.marketItemId ?? ''
      // 云端仍存在则保留
      if (skillIds.has(marketItemId)) continue
      // 删除本机 Skill 记录
      const removed = deleteSkillPackage(db, { ...scope, id: skill.id })
      // 删除失败说明并发已不存在，跳过后续目录清理
      if (!removed) continue
      // 删除受管的 Skill 本地目录（只允许 skills 根目录内）
      await removeManagedSkillDir(userDataDir, scope, removed.dirPath)
      // 写自动卸载审计
      addMarketAudit(db, scope, {
        itemType: 'skill',
        itemId: removed.marketItemId || removed.id,
        name: removed.name,
        version: removed.version ?? '',
        source: removed.source ?? 'market:official',
        trustLevel: removed.trustLevel ?? 'official',
        action: 'remove',
        decision: 'auto',
        detail: '官方市场源头条目已删除，自动卸载本机 Skill 副本'
      })
      // 统计并记录名称
      summary.removedSkills += 1
      summary.names.push(removed.name)
    }
  }
  // 返回本次结果
  return summary
}

/**
 * 本机官方市场副本同步清理入口：
 * 在列出 MCP / Skill 前调用；有节流与并发复用，云端异常时静默跳过不影响列表加载。
 */
export async function cleanupRemovedOfficialInstalls(
  db: DatabaseSync,
  scope: CleanupScope,
  userDataDir: string
): Promise<OfficialCleanupSummary> {
  // 账号唯一键
  const key = `${scope.tenantId}:${scope.userId}`
  // 已有进行中的检查则复用同一个 Promise
  const existing = inFlightChecks.get(key)
  if (existing) return existing
  // 创建本次检查任务，云端异常时静默跳过不影响列表加载
  const task = runOfficialCleanup(db, scope, userDataDir)
    .catch(() => ({ removedMcp: 0, migratedMcp: 0, removedSkills: 0, names: [] }) as OfficialCleanupSummary)
    .finally(() => {
      // 移除进行中标记
      inFlightChecks.delete(key)
    })
  // 记录进行中任务
  inFlightChecks.set(key, task)
  // 返回结果
  return task
}