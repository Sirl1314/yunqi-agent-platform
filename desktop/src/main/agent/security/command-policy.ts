/**
 * 本地命令与 Python 代码安全策略（阶段 9）：
 * - 在宿主机执行 bash_tool / run_python_script 前做确定性静态检查，作为应用层权限门控之后的第二道防线；
 * - 拦截危险的系统管理/磁盘/权限修改/网络外联命令，拦截工作区外的绝对路径与越界相对路径；
 * - 对 Python 代码拦截网络、子进程、系统调用与动态执行等高风险能力；
 * - 说明：该策略不能替代容器或内核级沙箱，真正的 OS 级隔离仍需后续 Docker/Job Object 后端。
 */
import { isAbsolute, relative, resolve } from 'node:path'
import { findProtectedPathReference } from './protected-path'
import { evaluateNetworkEgress, type NetworkEgressInfo } from './network-policy'

/** 受保护路径命中信息。 */
export interface ProtectedPathHit {
  /** 命中的原始 token。 */
  token: string
  /** 命中的规则标识。 */
  rule: string
}

/** 策略检查结果。 */
export interface CommandPolicyResult {
  /** 是否允许执行。 */
  allowed: boolean
  /** 拒绝原因（allowed=false 时存在）。 */
  reason?: string
  /** 命中的规则标识，便于审计与测试。 */
  rule?: string
  /** 阶段 16B：命中的受保护路径信息。 */
  protectedPath?: ProtectedPathHit
  /** 阶段 16B：检测到的出网行为信息（用于审计与权限确认提示）。 */
  networkEgress?: NetworkEgressInfo
}

/** 命令与代码安全检查选项。 */
export interface CommandPolicyOptions {
  /** 当前会话工作区根目录。 */
  workspaceRoot: string
  /** 本次命令/脚本执行目录（可能位于工作区或已授权目录内）。 */
  cwd: string
  /** 容器沙箱模式下路径由容器挂载边界保证，跳过宿主机路径扫描。 */
  skipPathCheck?: boolean
}

/** 危险命令规则：按标识、正则与中文原因列出。 */
const SHELL_DENY_RULES: Array<{ id: string; pattern: RegExp; reason: string }> = [
  // 删除根目录、用户目录或整个盘符
  {
    id: 'destructive-delete',
    pattern: /(?:^|[\s;&|])(?:rm|rmdir)\s+(?:-[a-z]*[rf][a-z]*\s+)*(?:\/(?:\s|$)|~|\$HOME|[A-Za-z]:(?:[\\/](?:\s|$))?)/i,
    reason: '禁止删除根目录、用户目录或整个盘符'
  },
  // Windows 递归删除系统目录或盘符
  {
    id: 'windows-destructive-delete',
    pattern: /(?:^|[\s;&|])(?:del|erase|rd|rmdir)\s+[^\r\n]*(?:[A-Za-z]:[\\/]?(?:\s|$)|\\Windows\b|\\Program Files\b)/i,
    reason: '禁止递归删除系统目录或整个盘符'
  },
  // 磁盘格式化与分区工具
  {
    id: 'disk-format',
    pattern: /(?:^|[\s;&|])(?:format|diskpart|mkfs(?:\.\w+)?|fdisk|parted)\b/i,
    reason: '禁止执行磁盘格式化或分区命令'
  },
  // 系统开关机与引导修改
  {
    id: 'system-power',
    pattern: /(?:^|[\s;&|])(?:shutdown|reboot|poweroff|halt|bcdedit)\b/i,
    reason: '禁止执行系统开关机或引导配置命令'
  },
  // 注册表与系统权限修改
  {
    id: 'system-registry', 
    pattern: /(?:^|[\s;&|])(?:reg\s+delete|regedit|takeown|icacls|netsh|sc\s+delete|wmic)\b/i,
    reason: '禁止修改系统注册表、权限或系统服务'
  },
  // 账号与权限组修改
  {
    id: 'system-account',
    pattern: /(?:^|[\s;&|])(?:net\s+(?:user|localgroup)|useradd|usermod|passwd|sudo|runas)\b/i,
    reason: '禁止修改系统账号或提权'
  },
  // PowerShell 编码指令、下载执行与表达式执行
  {
    id: 'powershell-obfuscated',
    pattern: /\b(?:powershell|pwsh)(?:\.exe)?\b[^\r\n]*(?:-(?:enc|encodedcommand)\b|downloadstring|downloadfile|invoke-expression|\biex\b)/i,
    reason: '禁止执行编码或下载执行的 PowerShell 命令'
  },
  // 常见网络下载与外联工具
  {
    id: 'network-egress',
    pattern: /(?:^|[\s;&|])(?:curl|wget|nc|ncat|netcat|telnet|ssh|scp|sftp|ftp|bitsadmin|invoke-webrequest|invoke-restmethod|iwr|irm)\b/i,
    reason: '命令执行默认禁止网络下载与远程连接'
  },
  // 阶段 16B：禁止写入仓库/全局配置，防止篡改 hooksPath 等关键 Git 配置；只读查询放行
  {
    id: 'git-config-write',
    pattern: /\bgit\s+config(?!\s+(?:--get|--get-all|--list|-l)\b)/i,
    reason: '禁止通过 git config 修改仓库或全局配置（仅允许 --get / --list 只读查询）'
  },
  // certutil 下载或哈希之外的滥用
  {
    id: 'certutil-abuse',
    pattern: /(?:^|[\s;&|])certutil(?:\.exe)?\b[^\r\n]*-urlcache\b/i,
    reason: '禁止使用 certutil 下载远程内容'
  }
]

/** Python 危险导入与调用规则。 */
const PYTHON_DENY_RULES: Array<{ id: string; pattern: RegExp; reason: string }> = [
  // 网络相关模块
  {
    id: 'python-network-import',
    pattern: /^(?:\s*)(?:import|from)\s+(?:socket|requests|httpx|urllib|urllib2|urllib3|http\.client|http\.server|aiohttp|ftplib|smtplib|telnetlib|paramiko|websocket|websockets|asyncio)\b/m,
    reason: 'Python 代码禁止导入网络或异步通信模块'
  },
  // 子进程与底层系统调用模块
  {
    id: 'python-process-import',
    pattern: /^(?:\s*)(?:import|from)\s+(?:subprocess|ctypes|winreg|_winreg|multiprocessing|psutil)\b/m,
    reason: 'Python 代码禁止导入子进程或底层系统调用模块'
  },
  // os 模块的进程执行接口
  {
    id: 'python-os-exec',
    pattern: /\bos\.(?:system|popen|execl|execle|execlp|execlpe|execv|execve|execvp|execvpe|spawnl|spawnle|spawnlp|spawnlpe|spawnv|spawnve|spawnvp|spawnvpe|startfile)\s*\(/,
    reason: 'Python 代码禁止通过 os 模块启动外部进程'
  },
  // 动态执行与代码编译
  {
    id: 'python-dynamic-exec',
    pattern: /\b(?:eval|exec|compile)\s*\(/,
    reason: 'Python 代码禁止使用 eval / exec / compile 动态执行'
  },
  // 网络请求函数与 socket 直接调用
  {
    id: 'python-network-call',
    pattern: /\b(?:socket\.socket|urllib\.request|urlopen|requests\.(?:get|post|put|delete|request|Session)|httpx\.(?:get|post|Client|AsyncClient))\b/,
    reason: 'Python 代码禁止发起网络请求或创建 socket'
  }
]

/** 路径候选正则：覆盖 Windows 盘符、UNC、POSIX 系统目录、相对上级目录与用户主目录。 */
const PATH_CANDIDATES: RegExp[] = [
  // 双引号包裹的 Windows 盘符路径
  /"([A-Za-z]:[\\/][^"]*)"/g,
  // 单引号包裹的 Windows 盘符路径
  /'([A-Za-z]:[\\/][^']*)'/g,
  // 未加引号的 Windows 盘符路径（负向后行断言避免误命中 https://）
  /(?<![A-Za-z0-9])([A-Za-z]:[\\/][^\s"'`|&;<>]*)/g,
  // UNC 网络共享路径
  /(\\\\[^\s"'`|&;<>]+)/g,
  // 以 .. 开头的向上穿越路径
  /(?:^|[\s"'`(=])((?:\.\.?[\\/])(?:[^\s"'`|&;<>]+)?)/g,
  // 用户主目录 ~ 路径
  /(?:^|[\s"'`(=])(~[\\/][^\s"'`|&;<>]*)/g,
  // POSIX 常见系统绝对路径
  /(?:^|[\s"'`(=])(\/(?:etc|home|root|var|usr|opt|proc|sys|dev|tmp|bin|sbin|boot|Users)(?:\/[^\s"'`|&;<>]*)?)/g
]

/** 规范化路径用于前缀比较（Windows 忽略大小写并统一分隔符为 /）。 */
function normalizeForCompare(input: string): string {
  // 统一反斜杠
  const uniform = input.replace(/\\/g, '/')
  // Windows 下忽略大小写，去掉末尾多余斜杠
  const trimmed = uniform.replace(/\/+$/, '')
  // 返回比较字符串
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/** 判断目标路径是否位于允许根目录内（包含根目录自身）。 */
function isInsideAllowedRoot(target: string, roots: string[]): boolean {
  // 规范化目标路径
  const normalizedTarget = normalizeForCompare(target)
  // 逐个根目录判断
  for (const root of roots) {
    // 规范化根目录
    const normalizedRoot = normalizeForCompare(root)
    // 完全一致或在根目录子路径下视为允许
    if (normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}/`)) {
      return true
    }
  }
  // 都不在允许范围
  return false
}

/**
 * 检查文本中的路径引用是否越出工作区/当前目录。
 * 返回命中的越界路径或 null 表示通过。
 */
function findOutsidePath(text: string, options: CommandPolicyOptions): string | null {
  // 允许访问的根目录：工作区根目录与本次已授权 cwd
  const roots = [resolve(options.workspaceRoot), resolve(options.cwd)]
  // 逐个正则扫描文本
  for (const pattern of PATH_CANDIDATES) {
    // 每次扫描重置 lastIndex，避免复用正则状态
    pattern.lastIndex = 0
    // 逐个匹配
    let match: RegExpExecArray | null
    while ((match = pattern.exec(text)) !== null) {
      // 取第一个捕获组作为候选路径
      const candidate = match[1]?.trim()
      // 空候选跳过
      if (!candidate) continue
      // 反引号或空白结尾去掉
      const cleaned = candidate.replace(/["'`]+$/g, '')
      // 用户主目录 ~ 一律拒绝（避免读取宿主配置与密钥）
      if (cleaned.startsWith('~')) return cleaned
      // 以 .. 开头的相对路径按 cwd 解析后必须仍在允许根目录内
      if (/^\.\.[\\/]/.test(cleaned) || cleaned === '..') {
        // 解析真实目标
        const target = resolve(options.cwd, cleaned)
        // 越界直接返回
        if (!isInsideAllowedRoot(target, roots)) return cleaned
        // 仍在允许目录内则继续
        continue
      }
      // 绝对路径（盘符、UNC、POSIX）解析后必须在允许根目录内
      if (/^[A-Za-z]:[\\/]/.test(cleaned) || cleaned.startsWith('\\\\') || isAbsolute(cleaned) || cleaned.startsWith('/')) {
        // 解析绝对路径
        const target = resolve(cleaned)
        // 越界返回候选
        if (!isInsideAllowedRoot(target, roots)) return cleaned
      }
    }
  }
  // 未发现越界路径
  return null
}

/** 审查 shell 命令：危险命令规则 + 工作区外路径 + 越界相对路径。 */
export function evaluateShellCommand(
  command: string,
  options: CommandPolicyOptions
): CommandPolicyResult {
  // 去掉首尾空白
  const text = command.trim()
  // 空命令拒绝
  if (!text) return { allowed: false, rule: 'empty-command', reason: '缺少命令内容' }
  // 逐条匹配危险命令规则
  for (const rule of SHELL_DENY_RULES) {
    // 命中即拒绝
    if (rule.pattern.test(text)) {
      return { allowed: false, rule: rule.id, reason: `命令安全策略拒绝：${rule.reason}` }
    }
  }
  // 阶段 16B：扫描命令是否直接引用 .git / .env / 密钥等受保护路径
  const protectedRef = findProtectedPathReference(text)
  // 命中受保护路径一律拒绝并返回规则标识
  if (protectedRef) {
    return {
      allowed: false,
      rule: 'protected-path',
      reason: `命令安全策略拒绝：${protectedRef.result.reason}（命中片段「${protectedRef.token}」）`,
      protectedPath: { token: protectedRef.token, rule: protectedRef.result.rule ?? 'protected-path' }
    }
  }
  // 阶段 16B：评估出网策略（audit 审计放行 / allowlist 白名单 / deny 全部禁止）
  const network = evaluateNetworkEgress(text)
  // 策略不允许出网时直接拒绝
  if (!network.allowed) {
    return {
      allowed: false,
      rule: network.rule ?? 'network-egress',
      reason: `命令安全策略拒绝：${network.reason ?? '出网行为不被允许'}`,
      networkEgress: network.info
    }
  }
  // 检查命令里的路径引用（容器模式下由容器文件系统边界负责）
  const outside = options.skipPathCheck ? null : findOutsidePath(text, options)
  // 存在越界路径直接拒绝
  if (outside) {
    return {
      allowed: false,
      rule: 'outside-workspace-path',
      reason: `命令引用工作区外路径「${outside}」，请改用 file_* 工具或申请工作区外授权`
    }
  }
  // 通过检查；检测到出网行为时附带结构化信息供审计与确认弹窗使用
  return network.info.detected ? { allowed: true, networkEgress: network.info } : { allowed: true }
}

/** 去掉 Python 注释行，减少注释文本对规则匹配的误报。 */
function stripPythonComments(code: string): string {
  // 按行处理
  return code
    .split(/\r?\n/)
    .map((line) => {
      // 去掉整行注释（保留行首缩进以便 import 规则匹配）
      const trimmed = line.trimStart()
      // 以 # 开头视为注释行
      if (trimmed.startsWith('#')) return ''
      // 返回原行
      return line
    })
    .join('\n')
}

/** 审查 Python 代码：危险导入/调用 + 工作区外路径。 */
export function evaluatePythonCode(
  code: string,
  options: CommandPolicyOptions
): CommandPolicyResult {
  // 去掉注释行
  const text = stripPythonComments(code)
  // 空代码拒绝
  if (!text.trim()) return { allowed: false, rule: 'empty-python', reason: '缺少 Python 代码' }
  // 逐条匹配危险规则
  for (const rule of PYTHON_DENY_RULES) {
    // 命中即拒绝
    if (rule.pattern.test(text)) {
      return { allowed: false, rule: rule.id, reason: `Python 安全策略拒绝：${rule.reason}` }
    }
  }
  // 阶段 16B：扫描 Python 源码是否直接引用受保护路径（先去掉行尾注释，避免注释提及 .env 误报）
  const protectedScanSource = text
    // 按行拆分源码
    .split(/\r?\n/)
    // 去掉每行 # 后的注释内容
    .map((line) => line.replace(/#.*$/, ''))
    // 重新拼回源码
    .join('\n')
  // 在非注释源码中查找受保护路径引用
  const protectedRef = findProtectedPathReference(protectedScanSource)
  // 命中受保护路径一律拒绝
  if (protectedRef) {
    return {
      allowed: false,
      rule: 'protected-path',
      reason: `Python 安全策略拒绝：${protectedRef.result.reason}（命中片段「${protectedRef.token}」）`,
      protectedPath: { token: protectedRef.token, rule: protectedRef.result.rule ?? 'protected-path' }
    }
  }
  // 检查代码中的路径引用（容器模式下由容器文件系统边界负责）
  const outside = options.skipPathCheck ? null : findOutsidePath(text, options)
  // 存在越界路径直接拒绝
  if (outside) {
    return {
      allowed: false,
      rule: 'python-outside-workspace-path',
      reason: `Python 代码引用工作区外路径「${outside}」，请改用工作区内的相对路径`
    }
  }
  // 通过检查
  return { allowed: true }
}

/** 合并多个策略结果的辅助函数（供测试与调用方按需使用）。 */
export function combinePolicyResults(results: CommandPolicyResult[]): CommandPolicyResult {
  // 找到第一个拒绝结果
  const denied = results.find((item) => !item.allowed)
  // 有拒绝返回拒绝
  if (denied) return denied
  // 全部通过
  return { allowed: true }
}

/** 比较两个路径的包含关系（测试和外部调用使用）。 */
export function pathInsideRoot(root: string, target: string): boolean {
  // 解析根目录与目标
  const absoluteRoot = resolve(root)
  // 解析目标
  const absoluteTarget = resolve(target)
  // 使用 path.relative 判断是否越出
  const rel = relative(absoluteRoot, absoluteTarget)
  // 为空或在根内且不以 .. 开头
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}