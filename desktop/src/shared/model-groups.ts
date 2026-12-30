/**
 * 模型选择器分组纯函数：按真实来源把模型分组展示。
 *
 * 为什么抽出：原来渲染层只按 catalogScope / localhost / 其余全部归「自定义」分组，
 * 用户在设置页选过的提供商预设（DeepSeek、OpenAI、Claude、通义等）都被吞掉了。
 * 现在统一按保存的提供商预设分组：云端模型 → 本地 → 各官方提供商 → 自定义，
 * 纯函数放 shared 供渲染层与离线测试共用，避免多处各写一套分组规则。
 */
import type { ModelProfileView } from './models'
// 预设列表、预设名称与预设 ID 解析共用同一份规则
import { PROVIDER_PRESETS, providerPresetLabel, resolveProviderPresetId } from './models'

/** 模型选择器里的单个分组。 */
export interface ModelGroup {
  /** 分组键：cloud / local / 提供商预设 ID（如 deepseek、openai、custom）。 */
  key: string
  /** 分组头展示名。 */
  label: string
  /** 组内模型，保持原列表顺序。 */
  items: ModelProfileView[]
}

/** 本机地址正则：localhost / 127.0.0.1 开头的服务视为本地模型。 */
const LOCAL_BASE_URL_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i

/** 判断 Base URL 是否指向本机服务。 */
export function isLocalBaseUrl(baseUrl: string): boolean {
  // 只匹配 http/https 且主机为 localhost 或 127.0.0.1（可带端口与路径）
  return LOCAL_BASE_URL_RE.test(baseUrl.trim())
}

/** 计算模型所属分组键：云端 → 本地 → 按提供商预设分组。 */
export function resolveModelGroupKey(item: ModelProfileView): string {
  // 目录模型与云端网关协议统一归入云端模型组（走平台额度）
  if (item.catalogScope || item.provider === 'cloud-gateway') return 'cloud'
  // 读取保存的提供商预设；旧数据按协议与地址兜底推断
  const presetId = resolveProviderPresetId(item)
  // Ollama 预设或本机地址归入本地组
  if (presetId === 'ollama' || isLocalBaseUrl(item.baseUrl)) return 'local'
  // 其余按提供商预设 ID 分组，例如 deepseek、openai、anthropic、qwen、custom
  return presetId
}

/** 分组头展示名：云端/本地用固定名，其余取提供商预设名称。 */
export function modelGroupLabel(key: string): string {
  // 云端模型组
  if (key === 'cloud') return '云端模型'
  // 本地模型组
  if (key === 'local') return '本地'
  // 官方提供商与自定义组直接展示预设名称
  return providerPresetLabel(key)
}

/** 分组展示顺序：云端 → 本地 → 官方提供商（按预设顺序）→ 自定义。 */
const GROUP_ORDER: string[] = [
  // 云端模型始终在最前
  'cloud',
  // 本地模型紧随其后
  'local',
  // 官方提供商按预设列表顺序展示（排除云端网关、Ollama 与自定义占位预设）
  ...PROVIDER_PRESETS.filter((preset) => preset.id !== 'custom' && preset.id !== 'cloud-gateway' && preset.id !== 'ollama').map(
    (preset) => preset.id
  ),
  // 自定义接口放在最后
  'custom'
]

/** 把模型列表按来源分组：只保留非空组，组顺序固定，组内保持原顺序。 */
export function groupModelsForPicker(items: ModelProfileView[]): ModelGroup[] {
  // 用 Map 收集各分组模型
  const buckets = new Map<string, ModelProfileView[]>()
  // 逐个模型归组
  for (const item of items) {
    // 计算分组键
    const key = resolveModelGroupKey(item)
    // 已有分组取原数组，没有则新建
    const bucket = buckets.get(key) ?? []
    // 追加到组内，保持原顺序
    bucket.push(item)
    // 写回 Map
    buckets.set(key, bucket)
  }
  // 已知顺序在前，未知分组按首次出现顺序追加
  const orderedKeys = [
    ...GROUP_ORDER.filter((key) => buckets.has(key)),
    ...Array.from(buckets.keys()).filter((key) => !GROUP_ORDER.includes(key))
  ]
  // 组装非空分组
  return orderedKeys.map((key) => ({
    // 分组键
    key,
    // 分组头展示名
    label: modelGroupLabel(key),
    // 组内模型
    items: buckets.get(key) ?? []
  }))
}

/** 模型条目副标题：分组头已经标明提供商，非云端组只补充真实模型 ID（本地组标明本机运行）。 */
export function modelPickerMetaLabel(item: ModelProfileView, groupKey: string): string {
  // 本地模型标明本机运行并展示真实模型 ID
  if (groupKey === 'local') return `本地 · ${item.modelId}`
  // 其余非云端组直接展示真实模型 ID
  return item.modelId
}