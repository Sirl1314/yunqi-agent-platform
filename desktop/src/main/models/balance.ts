/**
 * 模型服务商账户余额查询（按 API Key）。
 * 只对官方提供余额查询接口的厂商开放；中转站（New API/one-api 等通用域名）
 * 的账户余额通常只能登录网页控制台查看，API Key 查询不到，因此直接返回 supported=false，不在界面展示。
 */
import type { ProviderBalanceView } from '@shared/models'
import { getModelProfileSecret, listModelProfiles, type ModelOwner } from './store'

/** 支持的余额查询厂商类型。 */
type BalanceProvider = 'deepseek' | 'openrouter' | 'moonshot' | 'siliconflow'

/** 按 baseUrl 主机名识别厂商；通用中转站域名一律不识别。 */
function detectProvider(baseUrl: string): BalanceProvider | null {
  // 解析地址，非法地址返回不支持
  try {
    // 取主机名并转小写
    const host = new URL(baseUrl).hostname.toLowerCase()
    // DeepSeek 官方
    if (host === 'api.deepseek.com' || host.endsWith('.deepseek.com')) return 'deepseek'
    // OpenRouter 官方
    if (host === 'openrouter.ai' || host.endsWith('.openrouter.ai')) return 'openrouter'
    // 月之暗面 Kimi 官方
    if (host === 'api.moonshot.cn' || host.endsWith('.moonshot.cn') || host.endsWith('.moonshot.ai')) {
      return 'moonshot'
    }
    // 硅基流动官方
    if (host.endsWith('siliconflow.cn') || host.endsWith('siliconflow.com')) return 'siliconflow'
  } catch {
    // 地址解析失败按不支持处理
  }
  // 其他域名（含中转站、本地 Ollama）不提供余额展示
  return null
}

/** 带 Bearer 鉴权与超时的 JSON 请求。 */
async function fetchJson(url: string, apiKey: string): Promise<Record<string, unknown>> {
  // 发起 GET 请求，最多等 8 秒
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      // API Key 走 Bearer
      Authorization: `Bearer ${apiKey}`,
      // 明确要求 JSON
      Accept: 'application/json'
    },
    signal: AbortSignal.timeout(8000)
  })
  // 非 2xx 直接抛错
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  // 解析 JSON 对象
  const data: unknown = await response.json()
  // 非对象响应视为异常
  if (!data || typeof data !== 'object') throw new Error('返回内容不是 JSON 对象')
  // 返回对象
  return data as Record<string, unknown>
}

/** 把未知值安全转成有限数字。 */
function toFiniteNumber(value: unknown): number | null {
  // 转数字并校验有限性
  const num = Number(value)
  // 非法数字返回 null
  return Number.isFinite(num) ? num : null
}

/** 查 DeepSeek 官方余额：GET /user/balance。 */
async function queryDeepSeek(origin: string, apiKey: string): Promise<ProviderBalanceView> {
  // 调官方余额接口
  const body = await fetchJson(`${origin}/user/balance`, apiKey)
  // 取 balance_infos 数组
  const infos = Array.isArray(body.balance_infos) ? body.balance_infos : []
  // 优先人民币账户，没有再取第一条
  const target =
    (infos.find(
      (item) => item && typeof item === 'object' && (item as { currency?: unknown }).currency === 'CNY'
    ) as Record<string, unknown> | undefined) ??
    (infos[0] as Record<string, unknown> | undefined)
  // 取余额数值
  const amount = toFiniteNumber(target?.total_balance)
  // 没有可用余额字段就报错
  if (amount === null) throw new Error('未返回可用余额')
  // 返回成功结果
  return { supported: true, ok: true, currency: String(target?.currency ?? 'CNY'), amount }
}

/** 查 OpenRouter 余额：GET /api/v1/credits，剩余 = total_credits - total_usage。 */
async function queryOpenRouter(origin: string, apiKey: string): Promise<ProviderBalanceView> {
  // 调 credits 接口
  const body = await fetchJson(`${origin}/api/v1/credits`, apiKey)
  // 数据可能包在 data 里
  const data = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, unknown>
  // 总授信
  const totalCredits = toFiniteNumber(data.total_credits)
  // 已用
  const totalUsage = toFiniteNumber(data.total_usage)
  // 缺字段视为失败
  if (totalCredits === null || totalUsage === null) throw new Error('未返回余额字段')
  // 返回剩余美元余额
  return { supported: true, ok: true, currency: 'USD', amount: totalCredits - totalUsage }
}

/** 查月之暗面 Kimi 余额：GET /v1/users/me/balance。 */
async function queryMoonshot(origin: string, apiKey: string): Promise<ProviderBalanceView> {
  // 调余额接口
  const body = await fetchJson(`${origin}/v1/users/me/balance`, apiKey)
  // 数据包在 data 里
  const data = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, unknown>
  // 取可用余额
  const amount = toFiniteNumber(data.available_balance)
  // 没有字段视为失败
  if (amount === null) throw new Error('未返回可用余额')
  // 返回人民币余额
  return { supported: true, ok: true, currency: 'CNY', amount }
}

/** 查硅基流动余额：GET /v1/user/info。 */
async function querySiliconFlow(origin: string, apiKey: string): Promise<ProviderBalanceView> {
  // 调用户信息接口
  const body = await fetchJson(`${origin}/v1/user/info`, apiKey)
  // 数据包在 data 里
  const data = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, unknown>
  // 优先总余额，其次可用余额
  const amount = toFiniteNumber(data.totalBalance ?? data.balance)
  // 没有字段视为失败
  if (amount === null) throw new Error('未返回可用余额')
  // 返回人民币余额
  return { supported: true, ok: true, currency: 'CNY', amount }
}

/**
 * 查询指定模型配置（不传则用当前账号默认模型）的服务商账户余额。
 * 只读当前账号自己的配置；未登录或配置不存在返回 supported=false。
 */
export async function getProviderBalance(
  owner: ModelOwner,
  profileId?: string
): Promise<ProviderBalanceView> {
  // 读当前账号的脱敏模型列表，用来定位默认模型/校验 id 归属
  const profiles = listModelProfiles(owner)
  // 定位目标配置：优先显式 id，其次默认模型，最后第一条
  const target = profileId
    ? profiles.find((item) => item.id === profileId)
    : (profiles.find((item) => item.isDefault) ?? profiles[0])
  // 没有模型配置就不展示
  if (!target) return { supported: false, ok: false, message: '没有模型配置' }
  // 识别厂商
  const provider = detectProvider(target.baseUrl)
  // 中转站、本地模型等不支持 API Key 查余额
  if (!provider) return { supported: false, ok: false, message: '当前模型服务商不支持 API Key 查余额' }
  // 取当前账号自己保存的明文 Key（仅在主进程使用，不返回渲染层）
  const secret = getModelProfileSecret(owner, target.id)
  // 未配置 Key 或解密失败
  if (!secret || !secret.apiKey) {
    return { supported: true, ok: false, message: '未配置 API Key，无法查询余额' }
  }
  // 解析 origin，用于拼接各厂商固定接口
  let origin = ''
  try {
    origin = new URL(target.baseUrl).origin
  } catch {
    return { supported: true, ok: false, message: '模型 Base URL 格式不正确' }
  }
  try {
    // 按厂商调用对应余额接口
    if (provider === 'deepseek') return await queryDeepSeek(origin, secret.apiKey)
    if (provider === 'openrouter') return await queryOpenRouter(origin, secret.apiKey)
    if (provider === 'moonshot') return await queryMoonshot(origin, secret.apiKey)
    return await querySiliconFlow(origin, secret.apiKey)
  } catch (error) {
    // 查询失败保留 supported=true，渲染层隐藏余额但不提示错误
    return {
      supported: true,
      ok: false,
      message: error instanceof Error ? error.message : '余额查询失败'
    }
  }
}