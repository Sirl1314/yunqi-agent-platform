/**
 * 受保护路径策略（阶段 16B）：
 * - 默认保护版本库元数据（.git）与常见凭证/密钥路径，防止 Agent 读取敏感信息或在仓库钩子中植入代码；
 * - 同时作用于文件工具（file_read/file_write/file_edit/document_parse）与命令/Python 静态策略；
 * - 规则集中在当前模块，错误信息带规则标识，供权限门控拒绝与审计留痕复用。
 */
import { realpathSync } from 'node:fs'
import { basename, resolve } from 'node:path'

/** 受保护路径检查结果。 */
export interface ProtectedPathResult {
  /** 是否命中受保护规则。 */
  protected: boolean
  /** 命中规则标识（便于测试与审计）。 */
  rule?: string
  /** 中文可读拒绝原因。 */
  reason?: string
}

/** 受保护目录段名（统一小写匹配）：版本库元数据与常见凭据目录。 */
const PROTECTED_DIR_SEGMENTS = new Set([
  // Git 元数据目录：禁止直接改写 hooks/config/index 等
  '.git',
  // SSH 密钥目录
  '.ssh',
  // AWS 凭据目录
  '.aws',
  // GPG 密钥目录
  '.gnupg',
  // Kubernetes 配置目录
  '.kube',
  // Docker 登录凭据目录
  '.docker',
  // Azure 凭据目录
  '.azure'
])

/** .config 下需要额外保护的子目录名集合。 */
const PROTECTED_CONFIG_SUBDIRS = new Set(['gcloud', 'gh', 'hub', 'rclone'])

/** 精确匹配的敏感文件名（小写）。 */
const PROTECTED_FILE_NAMES = new Set([
  // 环境变量文件（默认保护；示例模板单独放行）
  '.env',
  // npm/pnpm/yarn 配置文件可能包含私有源令牌
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  // Python 包发布凭据
  '.pypirc',
  // curl 登录凭据
  '.netrc',
  // Git 凭据存储
  '.git-credentials',
  // Git 凭证辅助相关文件
  '.gitconfig',
  // 通用凭据与密钥文件
  'credentials',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  // 常见证书库文件
  'keystore',
  'truststore'
])

/** 敏感文件扩展名集合（小写，含点）。 */
const PROTECTED_EXTENSIONS = new Set([
  // 私钥与证书文件
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx'
])

/** 允许读取的 .env 模板文件名白名单（不算敏感凭证）。 */
const ENV_TEMPLATE_SUFFIXES = ['.example', '.sample', '.template']

/** 判断文件名是否属于 .env 模板（例如 .env.example）。 */
function isEnvTemplateName(lowerName: string): boolean {
  // 非 .env 前缀直接不匹配
  if (!lowerName.startsWith('.env')) return false
  // 以模板后缀结尾视为可放行模板
  return ENV_TEMPLATE_SUFFIXES.some((suffix) => lowerName.endsWith(suffix))
}

/** 判断路径段是否命中敏感目录组合（如 .config/gcloud）。 */
function hasProtectedConfigSubdir(segments: string[]): boolean {
  // 逐段扫描 .config 后的子目录名
  for (let index = 0; index < segments.length - 1; index += 1) {
    // 前一段是 .config 且后一段属于受保护子目录
    if (segments[index] === '.config' && PROTECTED_CONFIG_SUBDIRS.has(segments[index + 1])) return true
  }
  // 没有命中
  return false
}

/** 对单个路径做受保护规则判定（规则本身不区分读写操作，命中即拒绝）。 */
function evaluateNormalizedPath(inputPath: string): ProtectedPathResult {
  // 统一分隔符并去掉首尾空白
  const normalized = inputPath.trim().replace(/\\/g, '/')
  // 空路径不命中
  if (!normalized) return { protected: false }
  // 拆成小写路径段，忽略空段与盘符
  const segments = normalized
    .split('/')
    .map((segment) => segment.trim().toLowerCase())
    .filter((segment) => segment.length > 0 && !/^[a-z]:$/.test(segment))
  // 没有任何有效段不命中
  if (segments.length === 0) return { protected: false }
  // 优先保护 .git 目录及其内部所有文件
  if (segments.includes('.git')) {
    return {
      protected: true,
      rule: 'vcs-metadata',
      reason: '受保护路径策略拒绝访问版本库元数据目录 .git（防止篡改 hooks、config 或 index）'
    }
  }
  // 检查敏感目录段（SSH/AWS/K8s/Docker/Azure 等）
  for (const segment of segments) {
    // 命中敏感目录段且不是仅文件名本身
    if (PROTECTED_DIR_SEGMENTS.has(segment)) {
      return {
        protected: true,
        rule: 'sensitive-directory',
        reason: `受保护路径策略拒绝访问敏感目录「${segment}」中的文件或凭据`
      }
    }
  }
  // 检查 .config 下敏感子目录组合
  if (hasProtectedConfigSubdir(segments)) {
    return {
      protected: true,
      rule: 'sensitive-config-directory',
      reason: '受保护路径策略拒绝访问应用凭据配置目录（.config 下敏感子目录）'
    }
  }
  // 取最后一个路径段作为文件名
  const lowerName = segments[segments.length - 1]
  // 允许 .env.example/.env.sample/.env.template 模板文件
  if (isEnvTemplateName(lowerName)) return { protected: false }
  // .env 及其变体（.env.local/.env.production/.env.development 等）统一保护
  if (lowerName === '.env' || lowerName.startsWith('.env.')) {
    return {
      protected: true,
      rule: 'env-file',
      reason: `受保护路径策略拒绝访问环境变量文件「${basename(inputPath)}」，其中可能包含密钥或凭证`
    }
  }
  // 检查精确敏感文件名
  if (PROTECTED_FILE_NAMES.has(lowerName)) {
    return {
      protected: true,
      rule: 'sensitive-file',
      reason: `受保护路径策略拒绝访问敏感文件「${basename(inputPath)}」`
    }
  }
  // 检查 service-account-*.json 形式的云服务账号密钥
  if (/^service[-_]?account.*\.json$/.test(lowerName)) {
    return {
      protected: true,
      rule: 'service-account-key',
      reason: `受保护路径策略拒绝访问云服务账号密钥文件「${basename(inputPath)}」`
    }
  }
  // 检查危险扩展名（私钥/证书库等）
  for (const extension of PROTECTED_EXTENSIONS) {
    // 文件名以危险扩展名结尾即保护
    if (lowerName.endsWith(extension)) {
      return {
        protected: true,
        rule: 'sensitive-extension',
        reason: `受保护路径策略拒绝访问密钥或证书文件「${basename(inputPath)}」`
      }
    }
  }
  // 未命中任何规则
  return { protected: false }
}

/**
 * 评估绝对或相对路径是否命中受保护规则。
 * 已存在路径会额外检查 realpath 结果，防止通过符号链接指向受保护文件。
 */
export function evaluateProtectedPath(inputPath: string, baseDir?: string): ProtectedPathResult {
  // 计算字面绝对路径，便于同时检查路径段
  const lexicalPath = baseDir ? resolve(baseDir, inputPath) : resolve(inputPath)
  // 先检查用户传入路径
  const lexicalResult = evaluateNormalizedPath(lexicalPath)
  // 字面路径命中直接拒绝
  if (lexicalResult.protected) return lexicalResult
  // 尝试解析真实路径（符号链接逃逸防护）
  try {
    // realpath 成功时检查真实目标
    const realPath = realpathSync(lexicalPath)
    // 真实路径与字面路径不同时再检查一次
    if (realPath !== lexicalPath) return evaluateNormalizedPath(realPath)
  } catch {
    // 路径不存在或不可解析时仅依据字面路径判断
  }
  // 未命中
  return { protected: false }
}

/** 从文本中提取可能的路径候选（命令、Python 源码、脚本参数等通用扫描）。 */
function extractPathCandidates(text: string): string[] {
  // 用正则切出非空白与非 shell 分隔符片段
  const rawTokens = text.match(/[^\s"'`<>|;&()]+/g) ?? []
  // 收集候选去重结果
  const candidates: string[] = []
  // 逐个 token 拆解
  for (const raw of rawTokens) {
    // 去掉前导重定向符与常见标点
    const cleaned = raw.replace(/^[><]+/, '').replace(/[),]+$/, '')
    // 空 token 跳过
    if (!cleaned) continue
    // 跳过 URL，避免把 https:// 误判为路径
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)) continue
    // 处理 VAR=path 或 --flag=path 形式
    const equalParts = cleaned.split('=')
    // 至少检查原 token 与等号后的路径部分
    const variants = [cleaned, ...equalParts.slice(1)].filter(Boolean)
    // 逐个变体加入候选
    for (const variant of variants) {
      // 去掉首尾引号
      const token = variant.replace(/^["']|["']$/g, '')
      // 空 token 跳过
      if (token) candidates.push(token)
    }
  }
  // 返回去重候选
  return [...new Set(candidates)]
}

/**
 * 扫描命令或代码文本中是否直接引用了受保护路径（如 .git/hooks、.env、.ssh/id_rsa）。
 * 命中返回原始 token 与规则，供静态策略拒绝并审计。
 */
export function findProtectedPathReference(text: string): { token: string; result: ProtectedPathResult } | null {
  // 逐候选路径检查
  for (const token of extractPathCandidates(text)) {
    // 去掉可能的变量前缀 ${} 等无关字符，保留原 token 展示
    const candidate = token.replace(/^\$\{?/, '').replace(/\}?$/, '')
    // 空候选跳过
    if (!candidate) continue
    // 以文件相对路径形式评估（baseDir 不传，使用当前目录解析）
    const result = evaluateProtectedPath(candidate, process.cwd())
    // 命中即返回
    if (result.protected) return { token, result }
  }
  // 未命中
  return null
}