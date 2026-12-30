import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

/** SKILL.md frontmatter 解析出的 manifest 摘要。 */
export interface SkillManifest {
  /** Skill 唯一名称，必须等于目录名。 */
  name: string
  /** 兼容旧字段：同 name。 */
  slug: string
  /** 版本号，优先取 manifest.json，缺省 1.0.0。 */
  version: string
  /** 摘要描述。 */
  description: string
  /** SKILL.md 绝对路径。 */
  entry: string
  /** 声明调用的 MCP 工具白名单。 */
  tools?: string[]
  /** 触发条件补充说明。 */
  whenToUse?: string
  /** 运行期免确认工具白名单。 */
  allowedTools?: string[]
  /** 是否允许用户手动触发。 */
  userInvocable?: boolean
  /** 是否禁止模型自动加载。 */
  disableModelInvocation?: boolean
  /** 扩展 manifest.json 原始内容。 */
  extra?: Record<string, unknown>
}

/** 加载完成的 Skill。 */
export interface LoadedSkill {
  /** manifest 摘要。 */
  manifest: SkillManifest
  /** Skill 目录绝对路径。 */
  dirPath: string
  /** SKILL.md 正文（已替换 ${SKILL_DIR} 占位符）。 */
  contentMd: string
}

/** frontmatter 解析结果。 */
export interface ParsedSkillFile {
  /** frontmatter 键值对（全部按字符串保存，简单 YAML 子集）。 */
  data: Record<string, string>
  /** frontmatter 之后的正文。 */
  body: string
}

/** 允许的 frontmatter 已知键，其他键忽略但保留在 raw 中。 */
const KNOWN_KEYS = new Set([
  'name',
  'description',
  'when_to_use',
  'argument-hint',
  'user-invocable',
  'disable-model-invocation',
  'allowed-tools',
  'version'
])

/** 解析 SKILL.md 开头的 YAML frontmatter（支持引号值与简单列表）。 */
export function parseSkillFrontmatter(content: string): ParsedSkillFile {
  // 统一换行符
  const normalized = content.replace(/\r\n/g, '\n')
  // 必须以 --- 开头
  if (!normalized.startsWith('---\n')) return { data: {}, body: normalized }
  // 找到结束分隔行
  const endIndex = normalized.indexOf('\n---', 4)
  // 没有结束分隔符视为无 frontmatter
  if (endIndex < 0) return { data: {}, body: normalized }
  // frontmatter 文本
  const raw = normalized.slice(4, endIndex)
  // 正文从结束分隔符下一行开始
  const after = normalized.slice(endIndex + 4)
  // 去掉正文开头换行
  const body = after.startsWith('\n') ? after.slice(1) : after
  // 解析键值
  const data: Record<string, string> = {}
  // 逐行解析
  for (const line of raw.split('\n')) {
    // 跳过空行与注释
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    // 找第一个冒号
    const index = trimmed.indexOf(':')
    // 不是键值行跳过
    if (index <= 0) continue
    // 键名
    const key = trimmed.slice(0, index).trim()
    // 原始值
    let value = trimmed.slice(index + 1).trim()
    // 去掉成对引号
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    // 只记录已知字段或未知字段也保存
    data[key] = value
  }
  // 返回结果
  return { data, body }
}

/** 校验 Skill 名称：小写字母/数字/连字符，最长 64 字符。 */
export function isValidSkillName(name: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(name)
}

/** 把空格/逗号分隔的字符串解析成数组。 */
function parseList(value: string | undefined): string[] | undefined {
  // 空值返回 undefined
  if (!value) return undefined
  // 先按逗号或空白切分
  const list = value
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
  // 空数组返回 undefined
  return list.length > 0 ? list : undefined
}

/** 解析布尔字符串。 */
function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  // 未提供用默认
  if (value === undefined) return fallback
  // 常见假值
  if (value === 'false' || value === '0' || value === 'no') return false
  // 其余按真
  return true
}

/**
 * 加载并校验一个 Skill 目录：读取 SKILL.md frontmatter 与正文，
 * 可选读取 manifest.json 补充版本、工具白名单与权限声明。
 * 导入/上传预览场景目录名可能是用户原始文件夹名，可通过 allowDirNameMismatch 跳过目录名一致校验，
 * 安装时仍会按 manifest.name 统一落到受管目录，运行时加载保持严格校验。
 */
export async function loadSkill(
  skillDir: string,
  options: { allowDirNameMismatch?: boolean } = {}
): Promise<LoadedSkill> {
  // SKILL.md 路径
  const entry = join(skillDir, 'SKILL.md')
  // 读取 SKILL.md，不存在时给出明确错误
  let content: string
  try {
    content = await readFile(entry, 'utf8')
  } catch {
    throw new Error('缺少 SKILL.md')
  }
  // 正文大小限制 200KB，防止撑爆上下文
  if (content.length > 200 * 1024) throw new Error('SKILL.md 过大（超过 200KB）')
  // 解析 frontmatter
  const parsed = parseSkillFrontmatter(content)
  // 读取必需字段
  const name = parsed.data.name?.trim() ?? ''
  // description 必填
  const description = parsed.data.description?.trim() ?? ''
  // 名称校验
  if (!name) throw new Error('SKILL.md 缺少 name 字段')
  // 名称格式校验
  if (!isValidSkillName(name)) throw new Error('Skill name 只能包含小写字母、数字和连字符，且不超过 64 字符')
  // 描述校验
  if (!description) throw new Error('SKILL.md 缺少 description 字段')
  // 描述长度校验
  if (description.length > 1024) throw new Error('Skill description 不能超过 1024 字符')
  // 目录名必须与 name 一致（运行时严格校验；导入/上传预览允许用户目录名不同）
  const dirName = basename(skillDir)
  if (!options.allowDirNameMismatch && dirName !== name) {
    throw new Error(`Skill 目录名（${dirName}）必须与 name（${name}）一致`)
  }
  // 读取可选 manifest.json
  let extra: Record<string, unknown> = {}
  try {
    const manifestRaw = await readFile(join(skillDir, 'manifest.json'), 'utf8')
    const manifestParsed = JSON.parse(manifestRaw) as unknown
    if (manifestParsed && typeof manifestParsed === 'object' && !Array.isArray(manifestParsed)) {
      extra = manifestParsed as Record<string, unknown>
    }
  } catch {
    // manifest.json 可选，缺失或解析失败时使用默认值
    extra = {}
  }
  // manifest.name 存在时必须与 SKILL.md 一致
  if (typeof extra.name === 'string' && extra.name && extra.name !== name) {
    throw new Error('manifest.json 的 name 必须与 SKILL.md 一致')
  }
  // 版本号优先取 manifest.json
  const version = typeof extra.version === 'string' && extra.version
    ? extra.version
    : parsed.data.version?.trim() || '1.0.0'
  // manifest.tools 优先，其次 frontmatter allowed-tools
  const manifestTools = Array.isArray(extra.tools)
    ? extra.tools.filter((item): item is string => typeof item === 'string')
    : undefined
  // 组装 manifest
  const manifest: SkillManifest = {
    name,
    slug: name,
    version,
    description,
    entry,
    tools: manifestTools ?? parseList(parsed.data['allowed-tools']),
    whenToUse: parsed.data.when_to_use?.trim() || undefined,
    allowedTools: parseList(parsed.data['allowed-tools']),
    userInvocable: parseBoolean(parsed.data['user-invocable'], true),
    disableModelInvocation: parseBoolean(parsed.data['disable-model-invocation'], false),
    extra
  }
  // 替换正文里的 ${SKILL_DIR}
  const body = parsed.body.replace(/\$\{SKILL_DIR\}/g, skillDir)
  // 返回加载结果
  return { manifest, dirPath: skillDir, contentMd: body }
}

// 保留已知键集合引用，避免未使用告警（后续扩展 frontmatter 校验时使用）
void KNOWN_KEYS