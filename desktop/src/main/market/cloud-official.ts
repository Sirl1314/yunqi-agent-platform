/**
 * 云端官方市场条目适配：
 * 把云端管理员上传的 MCP / Skill 条目归一化为桌面端统一的 MarketItem，
 * 与随客户端分发的本地内置目录合并后一起出现在「云栖官方市场」。
 */
import type {
  CloudOfficialMcpItem,
  CloudOfficialSkillItem
} from '../cloud-client/http'
import type {
  MarketItem,
  MarketPermissionPreview,
  MarketSubscriptionType,
  McpTransportKind
} from '@shared/models'
import { OFFICIAL_SOURCE_VIEW } from './adapters'

/** 把未知 JSON 值收窄成字符串数组。 */
function toStringArray(value: unknown): string[] {
  // 只保留字符串元素并去掉首尾空白
  if (!Array.isArray(value)) return []
  return value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

/** 把云端权限预览 JSON 收窄成 MarketPermissionPreview，缺省字段补空数组。 */
function toPermissionPreview(
  raw: Record<string, unknown> | undefined,
  fallback: { network?: string[]; commands?: string[]; envKeys?: string[]; headerKeys?: string[]; tools?: string[]; summary?: string[] }
): MarketPermissionPreview {
  // 逐项读数组，缺省用兜底值
  return {
    network: toStringArray(raw?.network).length > 0 ? toStringArray(raw?.network) : fallback.network ?? [],
    commands: toStringArray(raw?.commands).length > 0 ? toStringArray(raw?.commands) : fallback.commands ?? [],
    files: toStringArray(raw?.files),
    envKeys: toStringArray(raw?.envKeys).length > 0 ? toStringArray(raw?.envKeys) : fallback.envKeys ?? [],
    headerKeys: toStringArray(raw?.headerKeys).length > 0 ? toStringArray(raw?.headerKeys) : fallback.headerKeys ?? [],
    tools: toStringArray(raw?.tools).length > 0 ? toStringArray(raw?.tools) : fallback.tools ?? [],
    summary: toStringArray(raw?.summary).length > 0 ? toStringArray(raw?.summary) : fallback.summary ?? []
  }
}

/** 把传输协议字符串收窄为前端允许的三档。 */
function normalizeTransport(value: string, hasUrl: boolean): McpTransportKind {
  // 仅接受合法枚举
  if (value === 'stdio' || value === 'sse' || value === 'streamable-http') return value
  // 无法识别时按是否有地址兜底
  return hasUrl ? 'streamable-http' : 'stdio'
}

/** 把云端条目上的订阅方式收窄为三种合法枚举，缺省按免费订阅。 */
function normalizeSubscriptionType(value: unknown): MarketSubscriptionType {
  // 按时间
  if (value === 'time') return 'time'
  // 按次
  if (value === 'per_task') return 'per_task'
  // 默认免费
  return 'free'
}

/** 把云端 MCP 条目转成统一市场条目。 */
export function cloudMcpToMarketItem(raw: CloudOfficialMcpItem): MarketItem {
  // 传输协议统一收窄
  const transport = normalizeTransport(raw.transport, Boolean(raw.url))
  // 环境变量与请求头键名
  const envKeys = toStringArray(raw.env_keys_json)
  const authMode = raw.auth_type === 'cloud_gateway' ? 'cloud_gateway' : 'none'
  // 云端网关条目固定需要 Authorization 请求头，权限预览必须展示出来
  const headerKeys = authMode === 'cloud_gateway'
    ? Array.from(new Set(['Authorization', ...toStringArray(raw.header_keys_json)]))
    : toStringArray(raw.header_keys_json)
  // 工具列表
  const tools = toStringArray(raw.tools_json)
  // 权限预览兜底：远程条目展示地址，stdio 条目展示命令
  const permissions = toPermissionPreview(raw.permissions_json, {
    network: raw.url ? [raw.url] : [],
    commands: transport === 'stdio' && raw.command ? [raw.command] : [],
    envKeys,
    headerKeys,
    tools,
    summary: ['管理员上传的官方 MCP 条目']
  })
  // 条目 ID 带前缀，避免和本地内置目录 ID 冲突
  return {
    id: `cloud-mcp-${raw.id}`,
    source: OFFICIAL_SOURCE_VIEW.id,
    sourceName: OFFICIAL_SOURCE_VIEW.name,
    type: 'mcp',
    name: raw.name,
    description: raw.description,
    publisher: raw.publisher || '云栖官方',
    version: raw.version,
    transport,
    installSpec: {
      transport,
      // 阶段 45：显式鉴权模式，安装器据此注入云端登录令牌占位符
      authMode,
      command: raw.command ?? '',
      args: toStringArray(raw.args_json),
      envKeys,
      url: raw.url ?? '',
      headerKeys
    },
    tools,
    permissions,
    trustLevel: 'official',
    sourceUrl: `cloud://mcp/${raw.id}`,
    tags: ['官方', '管理员上传', '云端'],
    // 阶段 25：保留云端原始条目 ID 与订阅策略，安装与运行时校验都依赖它
    cloudItemId: raw.id,
    subscriptionType: normalizeSubscriptionType(raw.subscription_type),
    durationDays: raw.duration_days ?? null,
    totalCalls: raw.total_calls ?? null,
    referencePrice: Number(raw.reference_price || 0)
  }
}

/** 把云端 Skill 条目转成统一市场条目。 */
export function cloudSkillToMarketItem(raw: CloudOfficialSkillItem): MarketItem {
  // 空权限预览，安装时走云端 ZIP 下载
  const permissions: MarketPermissionPreview = {
    network: [],
    commands: [],
    files: [],
    envKeys: [],
    headerKeys: [],
    tools: [],
    summary: ['官方 Skill 包，由管理员上传并通过云端校验']
  }
  // 条目 ID 带前缀，避免和本地内置目录 ID 冲突
  return {
    id: `cloud-skill-${raw.id}`,
    source: OFFICIAL_SOURCE_VIEW.id,
    sourceName: OFFICIAL_SOURCE_VIEW.name,
    type: 'skill',
    name: raw.name,
    description: raw.description,
    publisher: raw.publisher || '云栖官方',
    version: raw.version,
    installSpec: {
      // 安装器凭这个 ID 向云端下载 ZIP 包
      cloudSkillId: raw.id
    },
    tools: [],
    permissions,
    trustLevel: 'official',
    sourceUrl: `cloud://skill/${raw.id}`,
    tags: ['官方', '管理员上传', '云端'],
    // 阶段 25：保留云端原始条目 ID 与订阅策略，安装与运行时校验都依赖它
    cloudItemId: raw.id,
    subscriptionType: normalizeSubscriptionType(raw.subscription_type),
    durationDays: raw.duration_days ?? null,
    totalCalls: raw.total_calls ?? null,
    referencePrice: Number(raw.reference_price || 0)
  }
}

/** 合并本地内置官方条目与云端管理员上传条目。 */
export function mergeOfficialItems(localItems: MarketItem[], cloudItems: MarketItem[]): MarketItem[] {
  // 先放本地内置，再放云端上传；云端条目 ID 带前缀不会重复
  return [...localItems, ...cloudItems]
}