/**
 * 市场安装器（阶段 5G）：
 * 负责把 MarketItem 或在线导入暂存候选落库为 MCP 配置 / Skill 包，
 * 并写入 market_install_history 审计。社区来源强制默认不启用且必须先确认权限预览。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  MarketInstallResult,
  MarketItem,
  McpServerInput,
  McpTrustLevel
} from '@shared/models'
import { importSkillFromDirectory, importSkillFromZip } from '../agent/skills/importer'
import { addMarketAudit, saveMcpConfig } from '../local-db/repositories'
// 阶段 45：云端网关鉴权请求头（占位符，建连时由 MCP 管理器替换为登录令牌）
import { buildCloudGatewayAuthHeaders } from '../mcp/cloud-token'
import { getStagedImport, removeStagedImport, type MarketImportScope } from './importer'

/** 市场安装运行环境（由 IPC 层传入，测试可替换路径）。 */
export interface MarketInstallRuntime {
  // 当前租户数据库
  db: DatabaseSync
  // 当前账号作用域
  scope: MarketImportScope
  // Electron userData 目录
  userDataDir: string
  /** 下载云端官方 Skill ZIP 包；安装云端 Skill 条目时必填 */
  downloadCloudSkillPackage?: (cloudSkillId: string) => Promise<Buffer>
}

/** 根据市场条目构造 MCP 保存输入（不落库）。 */
export function buildMcpInputFromMarketItem(item: MarketItem): McpServerInput {
  // 条目必须是 MCP
  if (item.type !== 'mcp') throw new Error('该条目不是 MCP 服务')
  // 信任等级决定默认启用状态：社区来源默认关闭
  const shouldEnable = item.trustLevel !== 'community'
  // 来源标识带市场前缀
  const source = `market:${item.source}`
  // 读取安装规格
  const spec = item.installSpec
  // 传输协议：显式协议优先，其次有 URL 按远程，否则按 stdio
  const transport = spec.transport ?? item.transport ?? (spec.url ? 'streamable-http' : 'stdio')
  // stdio 必须提供命令
  if (transport === 'stdio' && !spec.command?.trim()) throw new Error('市场条目缺少 stdio 启动命令')
  // 远程必须提供 URL
  if (transport !== 'stdio' && !spec.url?.trim()) throw new Error('市场条目缺少远程 MCP 地址')
  // 阶段 45：云端网关条目安装时写入 Authorization 占位符，真实令牌每次建连动态读取
  const headers = spec.authMode === 'cloud_gateway' ? buildCloudGatewayAuthHeaders() : undefined
  // 返回配置输入
  return {
    name: item.name,
    transport,
    command: spec.command ?? '',
    args: spec.args ?? [],
    cwd: '',
    url: spec.url ?? '',
    // 只有云端网关条目需要注入动态登录请求头
    ...(headers ? { headers } : {}),
    enabled: shouldEnable,
    trustLevel: item.trustLevel,
    source,
    version: item.version,
    // 阶段 25：写入云端官方市场条目 ID，运行时用于订阅校验与任务计次
    marketItemId: item.cloudItemId ?? ''
  }
}

/** 记录市场审计（安装成功/失败都留痕）。 */
function audit(
  runtime: MarketInstallRuntime,
  input: {
    // 条目类型
    itemType: string
    // 条目 ID
    itemId: string
    // 名称
    name: string
    // 版本
    version: string
    // 来源
    source: string
    // 信任等级
    trustLevel: McpTrustLevel
    // 动作
    action: string
    // 决策
    decision: string
    // 详情
    detail: string
  }
): void {
  // 写入审计表
  addMarketAudit(runtime.db, runtime.scope, input)
}

/** 安装市场目录条目（官方市场 / 第三方市场源）。 */
export async function installMarketItem(
  item: MarketItem,
  runtime: MarketInstallRuntime,
  confirmed: boolean
): Promise<MarketInstallResult> {
  // 社区来源必须先确认权限预览
  if (item.trustLevel === 'community' && !confirmed) {
    // 记录拒绝审计
    audit(runtime, {
      itemType: item.type,
      itemId: item.id,
      name: item.name,
      version: item.version,
      source: item.source,
      trustLevel: item.trustLevel,
      action: 'install',
      decision: 'denied',
      detail: '社区来源未确认权限预览'
    })
    // 返回需要确认
    return { ok: false, message: '请先确认权限预览后再安装社区来源', trustLevel: item.trustLevel, type: item.type, name: item.name }
  }
  try {
    // 安装 MCP 条目
    if (item.type === 'mcp') {
      // 构造配置
      const input = buildMcpInputFromMarketItem(item)
      // 落库
      const saved = saveMcpConfig(runtime.db, runtime.scope, input)
      // 写审计
      audit(runtime, {
        itemType: item.type,
        itemId: item.id,
        name: item.name,
        version: item.version,
        source: item.source,
        trustLevel: item.trustLevel,
        action: 'install',
        decision: 'confirmed',
        detail: `已安装为 MCP 配置 ${saved.id}，enabled=${saved.enabled}`
      })
      // 返回成功
      return {
        ok: true,
        message: saved.enabled ? '安装成功并已启用' : '安装成功，社区来源默认不启用，请确认权限后手动开启',
        type: 'mcp',
        name: item.name,
        installedId: saved.id,
        trustLevel: item.trustLevel,
        enabled: saved.enabled
      }
    }
    // 市场 Skill 条目只支持云端官方上传包
    const cloudSkillId = item.installSpec.cloudSkillId
    // 缺少云端 Skill ID 时给出可读错误
    if (!cloudSkillId) throw new Error('市场 Skill 条目缺少云端安装包标识')
    // 云端官方 Skill：先下载 ZIP 到临时目录再复用本地 ZIP 导入器
    if (!runtime.downloadCloudSkillPackage) throw new Error('当前环境不支持下载云端 Skill 安装包')
    // 下载 ZIP 二进制
    const data = await runtime.downloadCloudSkillPackage(cloudSkillId)
    // 临时目录按租户 + 用户隔离
    const tempDir = join(runtime.userDataDir, 'tenants', runtime.scope.tenantId, 'users', runtime.scope.userId, 'market-temp')
    // 创建临时目录
    await mkdir(tempDir, { recursive: true })
    // 临时 ZIP 文件路径
    const zipPath = join(tempDir, `skill-${randomUUID()}.zip`)
    let imported
    try {
      // 写入 ZIP
      await writeFile(zipPath, data)
      // 走 ZIP 导入器完成安全扫描与安装，官方条目默认启用
      imported = await importSkillFromZip(runtime.db, runtime.scope, runtime.userDataDir, zipPath, {
        trustLevel: item.trustLevel,
        source: `market:${item.source}`,
        enabled: item.trustLevel !== 'community',
        // 阶段 25：记录官方市场条目 ID，运行时用于订阅校验与任务计次
        marketItemId: item.cloudItemId ?? ''
      })
    } finally {
      // 无论成败都清理临时 ZIP
      await rm(zipPath, { force: true }).catch(() => {})
    }
    // 导入失败
    if (!imported.ok || !imported.skill) {
      // 记录失败审计
      audit(runtime, {
        itemType: item.type,
        itemId: item.id,
        name: item.name,
        version: item.version,
        source: item.source,
        trustLevel: item.trustLevel,
        action: 'install',
        decision: 'failed',
        detail: imported.message
      })
      // 返回失败
      return { ok: false, message: imported.message, type: 'skill', name: item.name, trustLevel: item.trustLevel, issues: imported.issues }
    }
    // 写成功审计
    audit(runtime, {
      itemType: item.type,
      itemId: item.id,
      name: item.name,
      version: item.version,
      source: item.source,
      trustLevel: item.trustLevel,
      action: 'install',
      decision: 'confirmed',
      detail: `已安装为 Skill 包 ${imported.skill.id}，enabled=${imported.skill.enabled}`
    })
    // 返回成功
    return {
      ok: true,
      message: imported.skill.enabled ? '安装成功并已启用' : '安装成功，社区来源默认不启用，请确认权限后手动开启',
      type: 'skill',
      name: item.name,
      installedId: imported.skill.id,
      trustLevel: item.trustLevel,
      enabled: imported.skill.enabled
    }
  } catch (error) {
    // 统一错误信息
    const message = error instanceof Error ? error.message : '安装失败'
    // 写失败审计
    audit(runtime, {
      itemType: item.type,
      itemId: item.id,
      name: item.name,
      version: item.version,
      source: item.source,
      trustLevel: item.trustLevel,
      action: 'install',
      decision: 'failed',
      detail: message
    })
    // 返回失败
    return { ok: false, message, type: item.type, name: item.name, trustLevel: item.trustLevel }
  }
}

/** 提交一次暂存的在线导入候选。 */
export async function commitStagedImport(
  token: string,
  confirmed: boolean,
  runtime: MarketInstallRuntime
): Promise<MarketInstallResult> {
  // 读取暂存（校验账号归属与过期）
  const entry = getStagedImport(token, runtime.scope)
  // 不存在或过期
  if (!entry) return { ok: false, message: '导入预览已过期或不存在，请重新解析' }
  // 取候选
  const candidate = entry.candidate
  // 不可安装（存在静态检查问题）
  if (!candidate.installable) {
    return { ok: false, message: '存在静态检查问题，无法安装', type: candidate.type, name: candidate.name, issues: candidate.issues }
  }
  // 社区来源必须先确认权限预览
  if (!confirmed) {
    // 写拒绝审计
    audit(runtime, {
      itemType: candidate.type,
      itemId: candidate.sourceUrl,
      name: candidate.name,
      version: candidate.version,
      source: candidate.source,
      trustLevel: 'community',
      action: 'import',
      decision: 'denied',
      detail: '社区来源未确认权限预览'
    })
    // 返回需要确认
    return { ok: false, message: '请先确认权限预览后再安装社区来源', type: candidate.type, name: candidate.name, trustLevel: 'community' }
  }
  try {
    // 暂存载荷是 MCP
    if (entry.payload.type === 'mcp') {
      // 落库（社区来源默认关闭）
      const saved = saveMcpConfig(runtime.db, runtime.scope, {
        ...entry.payload.input,
        enabled: false,
        trustLevel: 'community'
      })
      // 写审计
      audit(runtime, {
        itemType: 'mcp',
        itemId: candidate.sourceUrl,
        name: candidate.name,
        version: candidate.version,
        source: candidate.source,
        trustLevel: 'community',
        action: 'import',
        decision: 'confirmed',
        detail: `在线导入为 MCP 配置 ${saved.id}，默认未启用`
      })
      // 安装成功移除暂存
      await removeStagedImport(token, runtime.scope)
      // 返回结果
      return {
        ok: true,
        message: '导入成功，社区来源默认不启用，请确认权限后手动开启',
        type: 'mcp',
        name: candidate.name,
        installedId: saved.id,
        trustLevel: 'community',
        enabled: false
      }
    }
    // 暂存载荷是 Skill
    const imported = await importSkillFromDirectory(
      runtime.db,
      runtime.scope,
      runtime.userDataDir,
      entry.payload.sourceDir,
      { trustLevel: 'community', source: candidate.source, enabled: false }
    )
    // 导入失败
    if (!imported.ok || !imported.skill) {
      // 写失败审计
      audit(runtime, {
        itemType: 'skill',
        itemId: candidate.sourceUrl,
        name: candidate.name,
        version: candidate.version,
        source: candidate.source,
        trustLevel: 'community',
        action: 'import',
        decision: 'failed',
        detail: imported.message
      })
      // 返回失败
      return { ok: false, message: imported.message, type: 'skill', name: candidate.name, trustLevel: 'community', issues: imported.issues }
    }
    // 写成功审计
    audit(runtime, {
      itemType: 'skill',
      itemId: candidate.sourceUrl,
      name: candidate.name,
      version: candidate.version,
      source: candidate.source,
      trustLevel: 'community',
      action: 'import',
      decision: 'confirmed',
      detail: `在线导入为 Skill 包 ${imported.skill.id}，默认未启用`
    })
    // 移除暂存并清理临时目录
    await removeStagedImport(token, runtime.scope)
    // 返回成功
    return {
      ok: true,
      message: '导入成功，社区来源默认不启用，请确认权限后手动开启',
      type: 'skill',
      name: candidate.name,
      installedId: imported.skill.id,
      trustLevel: 'community',
      enabled: false
    }
  } catch (error) {
    // 统一错误信息
    const message = error instanceof Error ? error.message : '导入安装失败'
    // 写失败审计
    audit(runtime, {
      itemType: candidate.type,
      itemId: candidate.sourceUrl,
      name: candidate.name,
      version: candidate.version,
      source: candidate.source,
      trustLevel: 'community',
      action: 'import',
      decision: 'failed',
      detail: message
    })
    // 返回失败
    return { ok: false, message, type: candidate.type, name: candidate.name, trustLevel: 'community' }
  }
}