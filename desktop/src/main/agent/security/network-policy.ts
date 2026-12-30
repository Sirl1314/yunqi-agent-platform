/**
 * 宿主机命令出网策略（阶段 16B）：
 * - 容器沙箱本身使用 --network none；本策略只针对容器不可用或显式策略模式下的宿主机命令；
 * - 默认 audit 模式：识别出网行为并放行，返回结构化信息供审计留痕与确认弹窗提示；
 * - allowlist 模式：仅允许白名单内域名/命令片段访问外部网络；
 * - deny 模式：禁止一切检测到的出网行为；
 * - 所有识别规则集中在本模块，避免 command-policy 与权限门控各写一套。
 */
import {
  getShellNetworkPolicyConfig,
  type ShellNetworkPolicyConfig,
  type ShellNetworkPolicyMode
} from './sandbox-config'

/** 出网行为分类规则：id 用于审计，label 用于中文提示。 */
interface NetworkRule {
  /** 规则标识。 */
  id: string
  /** 匹配正则。 */
  pattern: RegExp
  /** 中文类别名称。 */
  label: string
}

/** 出网行为识别规则列表（正则不区分大小写，按行匹配命令文本）。 */
const NETWORK_RULES: NetworkRule[] = [
  // 常见下载与远程连接工具（其中危险项会被 command-policy 直接拒绝）
  {
    id: 'remote-download',
    pattern: /(?:^|[\s;&|(])(?:curl|wget|nc|ncat|netcat|telnet|ssh|scp|sftp|ftp|bitsadmin|invoke-webrequest|invoke-restmethod|iwr|irm|certutil\s+-urlcache)\b/i,
    label: '远程下载或远程连接工具'
  },
  // 包管理器安装/拉取依赖
  {
    id: 'package-install',
    pattern: /(?:^|[\s;&|(])(?:npm\s+(?:install|i|ci|exec)|npx\b|pnpm\s+(?:add|install|dlx|exec)|yarn\s+(?:add|install|dlx)|pip3?\s+install|uv\s+(?:pip\s+install|add|run|tool)|uvx\b|poetry\s+add|conda\s+install|go\s+(?:get|mod\s+download)|cargo\s+(?:fetch|install|add)|gem\s+install|composer\s+(?:install|require)|apt(?:-get)?\s+(?:update|install)|yum\s+install|brew\s+(?:install|update)|winget\s+install|choco\s+install)\b/i,
    label: '包管理器联网安装或执行远程包'
  },
  // Git 远程操作
  {
    id: 'git-remote',
    pattern: /(?:^|[\s;&|(])git\s+(?:clone|fetch|pull|push|ls-remote|submodule\s+update)\b/i,
    label: 'Git 远程仓库网络操作'
  },
  // 容器镜像拉取或推送
  {
    id: 'container-registry',
    pattern: /(?:^|[\s;&|(])(?:docker|podman)\s+(?:pull|push|login)\b/i,
    label: '容器镜像仓库网络操作'
  },
  // 网络探测工具
  {
    id: 'remote-probe',
    pattern: /(?:^|[\s;&|(])(?:ping|nslookup|dig|tracert|traceroute)\b/i,
    label: '网络探测命令'
  },
  // 命令文本中直接出现 URL（可能通过 node -e fetch 等脚本方式出网）
  {
    id: 'url-literal',
    pattern: /\b(?:https?|wss?|ftp):\/\/[^\s"'`<>]+/i,
    label: '命令中包含外部 URL'
  }
]

/** 一次出网检测的结构化结果。 */
export interface NetworkEgressInfo {
  /** 是否检测到出网行为。 */
  detected: boolean
  /** 当前生效的策略模式。 */
  policy: ShellNetworkPolicyMode
  /** 命中的类别标识列表。 */
  categories: string[]
  /** 命中的类别中文说明列表。 */
  labels: string[]
  /** 从命令中提取到的 URL 主机名列表。 */
  hosts: string[]
  /** 供展示和审计使用的摘要文本。 */
  summary: string
}

/** 出网策略评估结果。 */
export interface NetworkPolicyResult {
  /** 是否允许执行。 */
  allowed: boolean
  /** 拒绝时命中的规则标识。 */
  rule?: string
  /** 拒绝原因。 */
  reason?: string
  /** 出网检测信息（无论允许与否都返回，供审计使用）。 */
  info: NetworkEgressInfo
}

/** 从文本中提取 URL 主机名（无法解析的非法 URL 跳过）。 */
function extractUrlHosts(text: string): string[] {
  // 匹配所有带协议的 URL
  const matches = text.match(/\b(?:https?|wss?|ftp):\/\/[^\s"'`<>]+/gi) ?? []
  // 收集有效主机名
  const hosts: string[] = []
  // 逐个解析
  for (const raw of matches) {
    try {
      // 去掉 URL 尾部标点后解析
      const parsed = new URL(raw.replace(/[.,;]+$/, ''))
      // 主机名转小写
      const host = parsed.hostname.toLowerCase()
      // 非空且未重复时加入
      if (host && !hosts.includes(host)) hosts.push(host)
    } catch {
      // 非法 URL 或含变量占位符时忽略主机提取
    }
  }
  // 返回主机列表
  return hosts
}

/** 仅执行检测：返回是否出网、命中的类别与 URL 主机。 */
export function detectNetworkEgress(text: string, config: ShellNetworkPolicyConfig = getShellNetworkPolicyConfig()): NetworkEgressInfo {
  // 原始文本为空时视为无出网
  if (!text.trim()) {
    return { detected: false, policy: config.mode, categories: [], labels: [], hosts: [], summary: '' }
  }
  // 收集命中的规则
  const matched = NETWORK_RULES.filter((rule) => rule.pattern.test(text))
  // 提取 URL 主机名
  const hosts = extractUrlHosts(text)
  // 是否检测到出网
  const detected = matched.length > 0 || hosts.length > 0
  // 去重后的类别标识
  const categories = [...new Set(matched.map((item) => item.id))]
  // 去重后的中文说明
  const labels = [...new Set(matched.map((item) => item.label))]
  // 组装摘要：类别 + 主机
  const parts: string[] = [...labels]
  // 有主机名时追加提示
  if (hosts.length > 0) parts.push(`访问主机 ${hosts.join('、')}`)
  // 生成中文摘要
  const summary = detected ? parts.join('；') : ''
  // 返回检测结果
  return { detected, policy: config.mode, categories, labels, hosts, summary }
}

/** 判断 allowlist 模式下是否允许本次出网（主机必须全部命中白名单，或命令文本命中命令片段）。 */
function isAllowedByAllowlist(text: string, hosts: string[], allowlist: string[]): boolean {
  // 白名单为空时一律拒绝
  if (allowlist.length === 0) return false
  // 归一化命令文本用于包含匹配
  const normalizedText = text.toLowerCase()
  // 有明确 URL 主机时逐个校验（子域名匹配父域条目）
  if (hosts.length > 0) {
    // 每个主机都必须命中至少一条白名单
    return hosts.every((host) =>
      allowlist.some((entry) => host === entry || host.endsWith(`.${entry}`))
    )
  }
  // 没有 URL 主机时允许命令文本包含白名单中的命令片段
  return allowlist.some((entry) => normalizedText.includes(entry))
}

/**
 * 评估宿主机命令的出网策略：返回是否允许、拒绝原因与完整检测信息。
 * 该函数不负责危险工具硬拒绝（curl/wget 等仍由 command-policy 的静态规则拒绝）。
 */
export function evaluateNetworkEgress(
  text: string,
  config: ShellNetworkPolicyConfig = getShellNetworkPolicyConfig()
): NetworkPolicyResult {
  // 先执行出网检测
  const info = detectNetworkEgress(text, config)
  // 未检测到出网行为直接允许
  if (!info.detected) return { allowed: true, info }
  // deny 模式：禁止一切出网行为
  if (config.mode === 'deny') {
    return {
      allowed: false,
      rule: 'network-egress',
      reason: `当前出网策略为全部禁止，检测到出网行为：${info.summary}`,
      info
    }
  }
  // allowlist 模式：不在白名单内拒绝
  if (config.mode === 'allowlist' && !isAllowedByAllowlist(text, info.hosts, config.allowlist)) {
    return {
      allowed: false,
      rule: 'network-egress-not-allowlisted',
      reason: `当前出网策略为白名单模式，目标不在白名单中：${info.summary}`,
      info
    }
  }
  // audit 模式或 allowlist 放行：允许执行并保留检测信息用于审计
  return { allowed: true, info }
}