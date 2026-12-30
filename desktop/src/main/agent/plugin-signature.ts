/**
 * 阶段 18C：插件/技能包签名与版本校验基础模块。
 * - 目录清单规范化（排序后的相对路径 + 文件大小 + SHA-256）得到稳定摘要；
 * - 清单摘要使用 Ed25519 私钥签名，校验端只持有公钥映射（keyId → PEM），支持离线验证；
 * - 签名文件为包根目录的 .yunqi-signature.json，不参与摘要计算；
 * - 与市场安装流程兼容：未签名标记 unverified（不阻止社区包），签名损坏/摘要不符标记 invalid/tampered。
 * 该模块不依赖 Electron，纯 Node 加密与文件系统实现。
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, lstatSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

/** 签名文件名。 */
export const PLUGIN_SIGNATURE_FILE = '.yunqi-signature.json'
/** 当前签名格式版本。 */
export const PLUGIN_SIGNATURE_VERSION = 1
/** 单个插件包参与摘要的最大文件数量，防止异常目录拖垮主进程。 */
export const PLUGIN_MANIFEST_MAX_FILES = 2000
/** 单个文件参与摘要的最大字节数。 */
export const PLUGIN_MANIFEST_MAX_FILE_BYTES = 20 * 1024 * 1024

/** 清单条目。 */
export interface PluginManifestEntry {
  /** 相对包根目录的 POSIX 路径。 */
  path: string
  /** 字节数。 */
  size: number
  /** 文件 SHA-256 十六进制。 */
  sha256: string
}

/** 规范化目录清单。 */
export interface PluginManifest {
  /** 格式版本。 */
  version: number
  /** 文件条目（按路径排序）。 */
  files: PluginManifestEntry[]
  /** 清单摘要（`sha256:<hex>`）。 */
  digest: string
}

/** 包根目录中的签名文件结构。 */
export interface PluginSignatureFile {
  /** 签名格式版本。 */
  version: number
  /** 签名算法，当前仅支持 ed25519。 */
  algorithm: 'ed25519'
  /** 公钥标识。 */
  keyId: string
  /** 对 `sha256:<hex>` 字符串的 Ed25519 签名（base64）。 */
  signature: string
  /** 签名时对应的清单摘要，用于区分签名错误与包被篡改。 */
  digest: string
}

/** 签名校验状态。 */
export type PluginSignatureStatus = 'verified' | 'unverified' | 'invalid' | 'tampered'

/** 签名校验结果。 */
export interface PluginSignatureResult {
  /** 状态。 */
  status: PluginSignatureStatus
  /** 可读说明。 */
  reason: string
  /** keyId（签名文件可解析时）。 */
  keyId?: string
  /** 当前实际清单摘要。 */
  digest: string
  /** 签名文件声明的摘要。 */
  claimedDigest?: string
  /** 清单文件数量。 */
  fileCount: number
}

/** 计算字符串 SHA-256 十六进制。 */
function sha256Hex(data: Buffer | string): string {
  // 返回十六进制摘要
  return createHash('sha256').update(data).digest('hex')
}

/** 递归收集目录内文件，按相对路径排序；跳过签名文件、符号链接与系统杂项。 */
function collectEntries(root: string, current: string, out: PluginManifestEntry[]): void {
  // 读取目录项并排序，保证跨平台稳定顺序
  const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  // 遍历条目
  for (const entry of entries) {
    // 跳过签名文件与系统垃圾
    if (entry.name === PLUGIN_SIGNATURE_FILE || entry.name === '.DS_Store') continue
    // 绝对路径
    const absPath = join(current, entry.name)
    // 使用 lstat 检查符号链接，拒绝通过软链接越界或引入不稳定内容
    const stat = lstatSync(absPath)
    if (stat.isSymbolicLink()) continue
    if (stat.isDirectory()) {
      // 递归子目录
      collectEntries(root, absPath, out)
      continue
    }
    // 只处理普通文件
    if (!stat.isFile()) continue
    // 超过文件数量上限直接报错
    if (out.length >= PLUGIN_MANIFEST_MAX_FILES) throw new Error(`插件包文件数超过上限 ${PLUGIN_MANIFEST_MAX_FILES}`)
    // 超过单文件字节上限直接报错
    if (stat.size > PLUGIN_MANIFEST_MAX_FILE_BYTES) throw new Error(`插件包内文件过大：${entry.name}`)
    // 相对路径统一使用 POSIX 分隔符
    const relPath = relative(root, absPath).split(sep).join('/')
    // 读取文件算摘要
    const content = readFileSync(absPath)
    out.push({ path: relPath, size: content.byteLength, sha256: sha256Hex(content) })
  }
}

/** 计算插件目录的规范化清单与摘要。 */
export function computePluginManifest(rootDir: string): PluginManifest {
  // 校验目录存在
  if (!existsSync(rootDir)) throw new Error(`插件目录不存在：${rootDir}`)
  // 条目列表
  const files: PluginManifestEntry[] = []
  // 收集文件条目
  collectEntries(rootDir, rootDir, files)
  // 按路径排序（递归已按目录排序，这里再保证全局稳定）
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  // 清单主体（固定字段顺序）
  const payload = JSON.stringify({ version: PLUGIN_SIGNATURE_VERSION, files })
  // 计算摘要
  const digest = `sha256:${sha256Hex(payload)}`
  // 返回清单
  return { version: PLUGIN_SIGNATURE_VERSION, files, digest }
}

/** 读取并解析签名文件；不存在返回 null。 */
export function readPluginSignature(rootDir: string): PluginSignatureFile | null {
  // 签名文件路径
  const signaturePath = join(rootDir, PLUGIN_SIGNATURE_FILE)
  // 不存在返回 null
  if (!existsSync(signaturePath)) return null
  // 读取并解析，格式错误向上抛由调用方归类为 invalid
  const parsed = JSON.parse(readFileSync(signaturePath, 'utf8')) as Partial<PluginSignatureFile>
  // 校验关键字段
  if (parsed.version !== PLUGIN_SIGNATURE_VERSION) throw new Error(`不支持的签名版本：${String(parsed.version)}`)
  if (parsed.algorithm !== 'ed25519') throw new Error(`不支持的签名算法：${String(parsed.algorithm)}`)
  if (typeof parsed.keyId !== 'string' || !parsed.keyId) throw new Error('签名文件缺少 keyId')
  if (typeof parsed.signature !== 'string' || !parsed.signature) throw new Error('签名文件缺少 signature')
  if (typeof parsed.digest !== 'string' || !parsed.digest) throw new Error('签名文件缺少 digest')
  // 返回签名文件
  return parsed as PluginSignatureFile
}

/** 使用 Ed25519 私钥对目录清单签名并写入签名文件；返回签名文件内容与清单摘要。 */
export function signPluginDirectory(rootDir: string, keyId: string, privateKeyPem: string): { signatureFile: PluginSignatureFile; digest: string } {
  // 计算当前清单
  const manifest = computePluginManifest(rootDir)
  // 导入私钥
  const privateKey = createPrivateKey(privateKeyPem)
  // 私钥必须是 Ed25519
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('签名私钥必须是 Ed25519')
  // 对摘要字符串签名
  const signature = sign(null, Buffer.from(manifest.digest, 'utf8'), privateKey).toString('base64')
  // 构造签名文件
  const signatureFile: PluginSignatureFile = {
    version: PLUGIN_SIGNATURE_VERSION,
    algorithm: 'ed25519',
    keyId,
    signature,
    digest: manifest.digest
  }
  // 写入包根目录
  writeFileSync(join(rootDir, PLUGIN_SIGNATURE_FILE), `${JSON.stringify(signatureFile, null, 2)}\n`, 'utf8')
  // 返回结果
  return { signatureFile, digest: manifest.digest }
}

/** 校验插件目录签名；trustedKeys 是 keyId → 公钥 PEM 的映射。 */
export function verifyPluginSignature(rootDir: string, trustedKeys: Record<string, string>): PluginSignatureResult {
  // 先计算当前清单
  let manifest: PluginManifest
  try {
    // 计算清单
    manifest = computePluginManifest(rootDir)
  } catch (error) {
    // 清单无法计算视为无效
    return {
      status: 'invalid',
      reason: error instanceof Error ? error.message : '无法计算插件清单',
      digest: '',
      fileCount: 0
    }
  }
  // 读取签名文件
  let signatureFile: PluginSignatureFile | null
  try {
    // 解析签名
    signatureFile = readPluginSignature(rootDir)
  } catch (error) {
    // 签名文件格式错误
    return {
      status: 'invalid',
      reason: error instanceof Error ? error.message : '签名文件格式错误',
      digest: manifest.digest,
      fileCount: manifest.files.length
    }
  }
  // 没有签名文件：社区包允许但标记未验证
  if (!signatureFile) {
    return {
      status: 'unverified',
      reason: '插件包未提供签名文件',
      digest: manifest.digest,
      fileCount: manifest.files.length
    }
  }
  // 查找对应公钥
  const publicKeyPem = trustedKeys[signatureFile.keyId]
  if (!publicKeyPem) {
    return {
      status: 'invalid',
      reason: `未知签名密钥：${signatureFile.keyId}`,
      keyId: signatureFile.keyId,
      digest: manifest.digest,
      claimedDigest: signatureFile.digest,
      fileCount: manifest.files.length
    }
  }
  try {
    // 导入公钥并校验算法
    const publicKey = createPublicKey(publicKeyPem)
    if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error('公钥不是 Ed25519')
    // 验签：对签名文件声明的 digest 字符串验证签名
    const signatureOk = verify(null, Buffer.from(signatureFile.digest, 'utf8'), publicKey, Buffer.from(signatureFile.signature, 'base64'))
    if (!signatureOk) {
      return {
        status: 'invalid',
        reason: '签名校验失败（签名与公钥不匹配或签名被修改）',
        keyId: signatureFile.keyId,
        digest: manifest.digest,
        claimedDigest: signatureFile.digest,
        fileCount: manifest.files.length
      }
    }
    // 签名有效但摘要与当前文件不一致，说明签名后内容被改动
    if (signatureFile.digest !== manifest.digest) {
      return {
        status: 'tampered',
        reason: '签名有效但插件内容摘要不一致，包内容在签名后被修改',
        keyId: signatureFile.keyId,
        digest: manifest.digest,
        claimedDigest: signatureFile.digest,
        fileCount: manifest.files.length
      }
    }
    // 全部通过
    return {
      status: 'verified',
      reason: '签名与内容摘要校验通过',
      keyId: signatureFile.keyId,
      digest: manifest.digest,
      claimedDigest: signatureFile.digest,
      fileCount: manifest.files.length
    }
  } catch (error) {
    // 公钥解析或验签异常
    return {
      status: 'invalid',
      reason: error instanceof Error ? error.message : '签名校验异常',
      keyId: signatureFile.keyId,
      digest: manifest.digest,
      claimedDigest: signatureFile.digest,
      fileCount: manifest.files.length
    }
  }
}

/** 解析语义化版本号（支持可选 v 前缀与预发布后缀，返回数字三段与预发布标识）。 */
export function parseSemver(input: string): { major: number; minor: number; patch: number; prerelease: string } | null {
  // 去掉前后空白与可选 v 前缀
  const normalized = input.trim().replace(/^v/i, '')
  // 主版本正则
  const match = normalized.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/)
  if (!match) return null
  // 返回分段
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? ''
  }
}

/** 比较两个版本号：a>b 返回 1，a<b 返回 -1，相等或无法解析返回 0。 */
export function comparePluginVersions(a: string, b: string): number {
  // 解析
  const left = parseSemver(a)
  const right = parseSemver(b)
  // 任一非法视为相等
  if (!left || !right) return 0
  // 依次比较主/次/补丁
  if (left.major !== right.major) return left.major > right.major ? 1 : -1
  if (left.minor !== right.minor) return left.minor > right.minor ? 1 : -1
  if (left.patch !== right.patch) return left.patch > right.patch ? 1 : -1
  // 正式版高于预发布版
  if (!left.prerelease && right.prerelease) return 1
  if (left.prerelease && !right.prerelease) return -1
  // 都为预发布按字典序比较
  if (left.prerelease !== right.prerelease) return left.prerelease > right.prerelease ? 1 : -1
  // 完全相等
  return 0
}

/** 判断候选版本是否为相对当前版本的升级（同版本不算升级）。 */
export function isPluginUpgrade(currentVersion: string, candidateVersion: string): boolean {
  // 比较结果大于 0 才是升级
  return comparePluginVersions(candidateVersion, currentVersion) > 0
}