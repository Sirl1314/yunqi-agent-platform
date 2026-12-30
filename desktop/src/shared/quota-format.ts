/**
 * 阶段 21T：平台试用 Token 额度的纯展示工具与模型归属判断。
 * 主界面模型选择器、侧栏余额、管理员页共用同一套格式化与状态判断，避免各处写死文案或显示假数字。
 */
import type { ModelProfileView, PlatformUsageSummary } from './models'

/** 额度展示状态：加载中 / 不可用 / 可用 / 已用尽。 */
export type PlatformQuotaStatus = 'loading' | 'unavailable' | 'available' | 'exhausted'

/** 平台额度展示结果：不同位置取用不同字段，但状态与数字来自同一份汇总。 */
export interface PlatformQuotaDisplay {
  /** 当前展示状态。 */
  status: PlatformQuotaStatus
  /** 模型选择器云端组头部使用的紧凑文案。 */
  pickerText: string
  /** 侧栏底部使用的文案。 */
  sidebarText: string
  /** 悬停提示/无障碍说明使用的详细信息。 */
  detail: string
  /** 是否已用尽（侧栏红点与选择器警示样式使用）。 */
  exhausted: boolean
  /** 是否已拿到可用余额数字。 */
  available: boolean
}

/** Token 数量缩写阈值：一千、一百万、四舍五入到 1M 的边界。 */
const THOUSAND = 1_000
/** 一百万 Token 缩写阈值。 */
const MILLION = 1_000_000
/** 999.5K 及以上按 1M 展示，避免出现 1000K 这种别扭数字。 */
const MILLION_ROUNDING_FLOOR = 999_500

/** 把小数部分多余的 0 去掉，例如 1.0 → 1、98.20 → 98.2。 */
function trimDecimal(value: number): string {
  // 保留一位小数后再转回数字去掉尾随 0
  return String(Number(value.toFixed(1)))
}

/** 把 Token 数量格式化成紧凑文案，例如 98200 → 98.2K、100000 → 100K。 */
export function formatQuotaTokens(value: number | null | undefined): string {
  // 空值或非法数字不伪造数值，统一显示短横线
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  // 记录正负号，负数（超额透支）保留负号展示
  const sign = value < 0 ? '-' : ''
  // 取绝对值做量级判断
  const abs = Math.abs(value)
  // 达到百万级使用 M 缩写
  if (abs >= MILLION_ROUNDING_FLOOR) return `${sign}${trimDecimal(abs / MILLION)}M`
  // 达到千级使用 K 缩写
  if (abs >= THOUSAND) return `${sign}${trimDecimal(abs / THOUSAND)}K`
  // 小于一千保留整数
  return `${sign}${Math.round(abs)}`
}

/** 把 Token 数量格式化成带千分位的精确数字，用于悬停说明。 */
export function formatQuotaExact(value: number | null | undefined): string {
  // 空值或非法数字不伪造数值
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  // 使用中文千分位格式
  return value.toLocaleString('zh-CN')
}

/** 判断当前模型是否走云端平台 Token 账本（而不是模型厂商 API Key 现金余额）。 */
export function isPlatformQuotaModel(
  model: Pick<ModelProfileView, 'catalogScope' | 'provider'> | null | undefined
): boolean {
  // 没有选中模型时不归入平台额度模型
  if (!model) return false
  // 云端网关协议直接走平台账本
  if (model.provider === 'cloud-gateway') return true
  // 目录模型（云栖官方 / 本租户渠道）也走平台账本
  return model.catalogScope === 'platform' || model.catalogScope === 'tenant'
}

/** 阶段 27 修复：平台额度适用范围说明，统一复用到模型选择器与侧栏悬停明细，避免与本地单轮运行保护混淆。 */
const PLATFORM_QUOTA_SCOPE_NOTE = '仅云端模型调用会从该账本扣减；本地模型和自有 API Key 模型不扣减平台额度。'

/** 根据平台额度汇总生成主界面统一展示文案；未知或失败时不显示伪造数字。 */
export function buildPlatformQuotaDisplay(
  summary: PlatformUsageSummary | null | undefined,
  loading = false
): PlatformQuotaDisplay {
  // 尚未拿到任何汇总时：加载中与未查询分别给降级文案
  if (!summary) {
    // 正在查询时给加载提示
    if (loading) {
      return {
        status: 'loading',
        pickerText: '云端额度查询中…',
        sidebarText: '平台额度 查询中…',
        detail: `正在查询云端网关试用 Token 余额。${PLATFORM_QUOTA_SCOPE_NOTE}`,
        exhausted: false,
        available: false
      }
    }
    // 尚未发起查询时不伪造数字
    return {
      status: 'unavailable',
      pickerText: '云端额度',
      sidebarText: '平台额度 —',
      detail: `平台额度尚未查询，稍后会自动刷新。${PLATFORM_QUOTA_SCOPE_NOTE}`,
      exhausted: false,
      available: false
    }
  }
  // 查询失败或没有有效余额数字时明确降级，绝不把缺失值显示成 0
  if (!summary.ok || typeof summary.balance !== 'number' || !Number.isFinite(summary.balance)) {
    return {
      status: 'unavailable',
      pickerText: '云端额度暂不可用',
      sidebarText: '平台额度 —',
      detail: summary.message ? `平台额度查询失败：${summary.message}` : `平台额度查询失败，稍后会自动重试。${PLATFORM_QUOTA_SCOPE_NOTE}`,
      exhausted: false,
      available: false
    }
  }
  // 剩余额度小于等于 0 时明确提示已用尽，并给出累计发放/已消耗明细
  if (summary.balance <= 0) {
    return {
      status: 'exhausted',
      pickerText: '云端额度已用尽',
      sidebarText: '平台额度 已用尽',
      detail: `平台试用 Token 账本（当前账号独立）：剩余 ${formatQuotaExact(summary.balance)}，累计发放 ${formatQuotaExact(summary.granted)}，已消耗 ${formatQuotaExact(summary.consumed)}；请联系管理员调整试用额度。${PLATFORM_QUOTA_SCOPE_NOTE}`,
      exhausted: true,
      available: true
    }
  }
  // 有累计发放数字时同时展示剩余与总量，并明确这是云端模型专属额度，避免和本地单轮运行保护混淆
  const pickerText = typeof summary.granted === 'number' && Number.isFinite(summary.granted)
    ? `云端额度 剩余 ${formatQuotaTokens(summary.balance)} / ${formatQuotaTokens(summary.granted)}`
    : `云端额度 剩余 ${formatQuotaTokens(summary.balance)}`
  // 可用状态同时返回侧栏与悬停明细
  return {
    status: 'available',
    pickerText,
    sidebarText: `平台额度 剩余 ${formatQuotaTokens(summary.balance)}`,
    detail: `平台试用 Token 账本（当前账号独立）：剩余 ${formatQuotaExact(summary.balance)}，累计发放 ${formatQuotaExact(summary.granted)}，已消耗 ${formatQuotaExact(summary.consumed)}。${PLATFORM_QUOTA_SCOPE_NOTE}`,
    exhausted: false,
    available: true
  }
}