/**
 * 市场源适配器（阶段 5G）：
 * - OfficialMarketAdapter：仅承载云端官方市场条目，不再内置本地示例；
 * - RemoteCatalogAdapter：读取第三方 JSON 市场目录（外部来源统一强制 community）；
 * 两种适配器统一实现 search / detail / resolveInstallSpec 接口。
 */
import type { MarketItem, MarketItemType, MarketSourceView } from '@shared/models'
import { filterMarketItems, parseMarketCatalog } from './catalog'

/** 市场源适配器统一接口（对齐 docs/08 设计）。 */
export interface MarketSourceAdapter {
  /** 来源视图信息。 */
  readonly info: MarketSourceView
  /** 按关键词与类型搜索条目。 */
  search(query: string, type?: MarketItemType | ''): Promise<MarketItem[]>
  /** 按条目 ID 查询详情。 */
  detail(itemId: string): Promise<MarketItem | null>
  /** 解析安装规格（当前与 detail 同源，保留独立方法便于后续接入安装包地址）。 */
  resolveInstallSpec(itemId: string): Promise<MarketItem | null>
}

/** 官方市场源视图信息。 */
export const OFFICIAL_SOURCE_VIEW: MarketSourceView = {
  // 适配器 ID
  id: 'official',
  // 显示名
  name: '云栖官方市场',
  // 来源类型
  kind: 'official',
  // 说明：仅展示云端管理员上传并审核通过的官方条目
  description: '云栖官方市场，仅展示平台管理员在云端上传并审核通过的官方 MCP / Skill。',
  // 是否内置
  builtin: true
}

/** 第三方远程市场源视图信息（URL 由用户在界面填写）。 */
export const REMOTE_SOURCE_VIEW: MarketSourceView = {
  // 适配器 ID
  id: 'remote',
  // 显示名
  name: '第三方市场源',
  // 来源类型
  kind: 'remote',
  // 说明
  description: '自定义 JSON 市场目录地址，目录内条目统一按社区来源处理、默认不启用。',
  // 非内置固定适配器
  builtin: false
}

/** 校验远程地址：只允许 http/https。 */
export function validateRemoteUrl(raw: string): string {
  // 去掉空白
  const text = raw.trim()
  // 空地址直接拒绝
  if (!text) throw new Error('请填写市场目录地址')
  // 解析 URL
  let url: URL
  try {
    // 构造 URL 对象
    url = new URL(text)
  } catch {
    // 解析失败给可读提示
    throw new Error('市场源地址格式不正确')
  }
  // 只允许 http/https
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('市场源地址只支持 http:// 或 https://')
  }
  // 返回规范化地址
  return url.toString()
}

/** 拉取远程文本，带超时与大小上限保护。 */
export async function fetchTextWithLimit(
  rawUrl: string,
  options: { timeoutMs?: number; maxBytes?: number } = {}
): Promise<{ text: string; bytes: Buffer; contentType: string; finalUrl: string }> {
  // 规范化 URL
  const url = validateRemoteUrl(rawUrl)
  // 超时时间默认 15 秒
  const timeoutMs = options.timeoutMs ?? 15000
  // 大小上限默认 2MB
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024
  // 创建中止控制器
  const controller = new AbortController()
  // 到点中止请求
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    // 发起请求
    const response = await fetch(url, { signal: controller.signal, redirect: 'follow' })
    // 非 2xx 直接报错
    if (!response.ok) throw new Error(`拉取失败：HTTP ${response.status}`)
    // 先读字节再检查大小，防止超大目录撑爆内存
    const bytes = Buffer.from(await response.arrayBuffer())
    // 超限拒绝
    if (bytes.length > maxBytes) throw new Error(`内容超过大小上限（${Math.floor(maxBytes / 1024)}KB）`)
    // 按 UTF-8 解码文本
    const text = bytes.toString('utf8')
    // 返回完整结果
    return {
      text,
      bytes,
      contentType: response.headers.get('content-type') ?? '',
      finalUrl: response.url || url
    }
  } catch (error) {
    // 超时单独给可读提示
    if (error instanceof Error && error.name === 'AbortError') throw new Error('拉取超时，请检查网络或地址')
    // 其他错误原样抛出
    throw error
  } finally {
    // 清理定时器
    clearTimeout(timer)
  }
}

/** 官方市场适配器：只承载云端管理员上传条目，本地不再打包示例目录。 */
export function createOfficialAdapter(extraItems: MarketItem[] = []): MarketSourceAdapter {
  // 云端条目在构建适配器时已拿到，直接作为官方条目列表
  const items = [...extraItems]
  // 组装适配器
  return {
    // 来源信息
    info: OFFICIAL_SOURCE_VIEW,
    /** 搜索官方条目。 */
    async search(query, type) {
      // 按关键词与类型过滤云端官方条目
      return filterMarketItems(items, query, type)
    },
    /** 按 ID 查官方条目。 */
    async detail(itemId) {
      // 查找 ID 相同项
      return items.find((item) => item.id === itemId) ?? null
    },
    /** 解析安装规格。 */
    async resolveInstallSpec(itemId) {
      // 官方目录安装规格与详情同源
      return items.find((item) => item.id === itemId) ?? null
    }
  }
}

/** 第三方远程 JSON 市场源适配器：外部条目统一按社区来源并默认不启用。 */
export function createRemoteAdapter(rawUrl: string): MarketSourceAdapter {
  // 规范化目录地址
  const catalogUrl = validateRemoteUrl(rawUrl)
  // 从地址提取主机名作为来源显示名
  let host = '第三方市场'
  try {
    // 解析主机名
    host = new URL(catalogUrl).host
  } catch {
    // 理论上不会到这里，保留默认名
  }
  // 来源视图信息
  const info: MarketSourceView = {
    // 适配器 ID 固定 remote，多个自定义源通过 URL 区分
    id: REMOTE_SOURCE_VIEW.id,
    // 显示主机名
    name: `第三方市场 · ${host}`,
    // 来源类型
    kind: 'remote',
    // 说明
    description: '从自定义 JSON 目录读取条目，统一按社区来源处理并默认不启用。',
    // 非内置
    builtin: false
  }
  // 缓存拉取到的条目
  let cache: MarketItem[] | null = null
  /** 拉取并归一化远程目录。 */
  const load = async (): Promise<MarketItem[]> => {
    // 已缓存直接返回
    if (cache) return cache
    // 拉取目录内容
    const response = await fetchTextWithLimit(catalogUrl)
    // 解析并强制社区信任等级，同时禁止远程目录引用本地内置资源
    cache = parseMarketCatalog(response.text, {
      source: info.id,
      sourceName: info.name,
      sourceUrl: response.finalUrl,
      forceTrust: 'community'
    })
    // 所有条目统一标记来源为 remote，并只保留可直接安装的 MCP 条目（Skill 请走链接/Git/本地包导入）
    cache = cache
      .filter((item) => item.type === 'mcp' && Boolean(item.installSpec.url?.trim() || item.installSpec.command?.trim()))
      .map((item) => ({ ...item, source: info.id, sourceName: info.name, trustLevel: 'community' }))
    // 返回条目列表
    return cache
  }
  // 组装适配器
  return {
    // 来源信息
    info,
    /** 搜索第三方条目。 */
    async search(query, type) {
      // 拉取目录并过滤
      return filterMarketItems(await load(), query, type)
    },
    /** 按 ID 查第三方条目。 */
    async detail(itemId) {
      // 查找匹配条目
      return (await load()).find((item) => item.id === itemId) ?? null
    },
    /** 解析安装规格。 */
    async resolveInstallSpec(itemId) {
      // 目录安装规格与详情同源
      return (await load()).find((item) => item.id === itemId) ?? null
    }
  }
}