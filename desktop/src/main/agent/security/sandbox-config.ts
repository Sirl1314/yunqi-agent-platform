/**
 * 沙箱安全配置入口（阶段 16B）：
 * - 集中维护沙箱与出网策略相关的环境变量名和默认值，避免各模块散落写死；
 * - 保持默认向后兼容：命令沙箱优先容器，容器不可用时必须显式提示并二次确认；
 * - 出网策略默认审计（满足企业可观测要求），可通过环境变量切换到白名单或完全禁止。
 */

/** 沙箱相关环境变量名集中表，禁止在业务模块直接写字符串字面量。 */
export const SANDBOX_ENV = {
  /** 沙箱后端模式：container（默认）/ policy（显式宿主机策略模式）。 */
  backend: 'FANG_SANDBOX_BACKEND',
  /** 容器运行时命令，默认 docker。 */
  runtime: 'FANG_SANDBOX_RUNTIME',
  /** 容器镜像名，默认 python:3.12-alpine。 */
  image: 'FANG_SANDBOX_IMAGE',
  /** 宿主机 shell 出网策略：audit（默认审计）/ allowlist（白名单）/ deny（全部禁止）。 */
  shellNetworkPolicy: 'FANG_SHELL_NETWORK_POLICY',
  /** 白名单内容：逗号分隔的域名或命令片段，仅在 allowlist 模式下生效。 */
  shellNetworkAllowlist: 'FANG_SHELL_NETWORK_ALLOWLIST',
  /** MCP stdio 隔离工作目录根路径覆盖值（测试或高级部署使用）。 */
  mcpSandboxRoot: 'FANG_MCP_SANDBOX_ROOT',
  /** 阶段 20C：容器内存上限覆盖值。 */
  containerMemory: 'FANG_SANDBOX_CONTAINER_MEMORY',
  /** 阶段 20C：容器 CPU 上限覆盖值。 */
  containerCpus: 'FANG_SANDBOX_CONTAINER_CPUS',
  /** 阶段 20C：容器进程数上限覆盖值。 */
  containerPidsLimit: 'FANG_SANDBOX_CONTAINER_PIDS_LIMIT',
  /** 阶段 20C：容器 /tmp tmpfs 大小覆盖值。 */
  containerTmpfsSize: 'FANG_SANDBOX_CONTAINER_TMPFS_SIZE',
  /** 阶段 20C：容器 /dev/shm 大小覆盖值。 */
  containerShmSize: 'FANG_SANDBOX_CONTAINER_SHM_SIZE',
  /** 阶段 20C：容器停止宽限秒数覆盖值。 */
  containerStopTimeout: 'FANG_SANDBOX_CONTAINER_STOP_TIMEOUT',
  /** 阶段 39：原生沙箱开关：auto（默认自动探测）/ off（禁用原生后端）。 */
  native: 'FANG_SANDBOX_NATIVE',
  /** 阶段 39：Linux bubblewrap 可执行文件路径覆盖值，默认 bwrap。 */
  bwrapBin: 'FANG_SANDBOX_BWRAP',
  /** 阶段 39 修订：Windows 原生沙箱助手 exe 路径覆盖值（默认按安装目录/开发目录探测）。 */
  winHelper: 'FANG_SANDBOX_WIN_HELPER'
} as const

/** 沙箱默认配置值集中表。 */
export const SANDBOX_DEFAULTS = {
  /** 默认容器运行时。 */
  runtime: 'docker',
  /** 默认容器镜像：带 Python 的 Alpine 镜像。 */
  image: 'python:3.12-alpine',
  /** 默认后端模式：优先容器。 */
  backend: 'container',
  /** 默认宿主机出网策略：审计放行并留痕。 */
  shellNetworkPolicy: 'audit',
  /** 阶段 20C：容器内存上限。 */
  containerMemory: '512m',
  /** 阶段 20C：容器 CPU 上限。 */
  containerCpus: '1',
  /** 阶段 20C：容器进程数上限，防止 fork 炸弹。 */
  containerPidsLimit: '256',
  /** 阶段 20C：容器 /tmp tmpfs 大小。 */
  containerTmpfsSize: '64m',
  /** 阶段 20C：容器 /dev/shm 大小（部分工具默认共享内存较小）。 */
  containerShmSize: '64m',
  /** 阶段 20C：容器强制停止前的宽限秒数（清理时给进程退出机会）。 */
  containerStopTimeout: '5',
  /** 阶段 39：默认启用原生沙箱自动探测（容器不可用时尝试 macOS Seatbelt / Linux bubblewrap）。 */
  native: 'auto',
  /** 阶段 39：默认 bubblewrap 命令名。 */
  bwrapBin: 'bwrap',
  /** 阶段 39 修订：Windows 原生沙箱助手路径覆盖默认空（按安装目录自动探测）。 */
  winHelper: ''
} as const

/** 宿主机命令出网策略模式。 */
export type ShellNetworkPolicyMode = 'audit' | 'allowlist' | 'deny'

/** 宿主机命令出网策略配置。 */
export interface ShellNetworkPolicyConfig {
  /** 当前策略模式。 */
  mode: ShellNetworkPolicyMode
  /** 白名单条目（已去空、转小写）。 */
  allowlist: string[]
}

/** 读取非空环境变量文本，空值回退默认值并去首尾空白。 */
export function readSandboxEnv(key: string, fallback: string): string {
  // 读取当前进程环境变量并去空白
  const value = (process.env[key] ?? '').trim()
  // 空串时使用集中默认值
  return value || fallback
}

/** 读取宿主机命令出网策略：未知值保守回退 audit 并去除重复白名单项。 */
export function getShellNetworkPolicyConfig(): ShellNetworkPolicyConfig {
  // 读取原始模式并转小写
  const rawMode = readSandboxEnv(SANDBOX_ENV.shellNetworkPolicy, SANDBOX_DEFAULTS.shellNetworkPolicy).toLowerCase()
  // 仅接受三种已知模式，未知值回退审计模式
  const mode: ShellNetworkPolicyMode =
    rawMode === 'allowlist' || rawMode === 'deny' || rawMode === 'audit' ? rawMode : 'audit'
  // 读取逗号分隔白名单并规范化
  const allowlist = readSandboxEnv(SANDBOX_ENV.shellNetworkAllowlist, '')
    // 按中英文逗号拆分成数组
    .split(/[,，]/)
    // 去空白并过滤空项
    .map((item) => item.trim().toLowerCase())
    // 去掉重复条目
    .filter((item, index, all) => item.length > 0 && all.indexOf(item) === index)
  // 返回规范化配置
  return { mode, allowlist }
}