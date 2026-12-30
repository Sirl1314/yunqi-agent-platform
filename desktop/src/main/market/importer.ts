/**
 * 市场在线导入预览器（阶段 5G）：
 * 支持链接、Git 仓库、本地文件夹、本地 ZIP 与粘贴 mcpServers JSON。
 * 预览阶段只解析/下载到临时目录并做静态检查、权限预览，不写数据库；
 * 用户确认后由 installer 按一次性 token 落库。
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type {
  MarketImportCandidate,
  MarketImportKind,
  MarketImportPreviewInput,
  MarketImportPreviewResult,
  MarketPermissionPreview,
  McpServerInput,
  McpTrustLevel
} from '@shared/models'
import { loadSkill } from '../agent/skills/loader'
import { scanSkillDirectory } from '../agent/skills/scanner'
import { extractZipToDirectory } from '../agent/skills/zip'
import { resolveSkillRoot } from '../agent/skills/importer'
import { fetchTextWithLimit } from './adapters'
import { parseMcpServersDocument, type McpServerDocumentMeta } from './mcp-json'

/** 账号作用域：暂存 token 与导入产物按账号隔离。 */
export interface MarketImportScope {
  // 租户 ID
  tenantId: string
  // 用户 ID
  userId: string
}

/** 导入预览服务配置。 */
export interface MarketImportOptions {
  // 临时下载/解包根目录（由 IPC 层放在当前租户用户目录下）
  stagingRoot: string
  // 当前登录账号作用域
  scope: MarketImportScope
}

/** 暂存条目的实际安装载荷。 */
type StagedPayload =
  // MCP：保存解析后的输入配置（含用户粘贴的密钥值，只在主进程内存里）与原始展示元信息
  | { type: 'mcp'; input: McpServerInput; meta: McpServerDocumentMeta }
  // Skill：保存待安装目录
  | { type: 'skill'; sourceDir: string }

/** 暂存条目：token 只能由所属账号提交。 */
export interface StagedImportEntry {
  // 归属账号键
  scopeKey: string
  // 实际安装载荷
  payload: StagedPayload
  // 预览候选（用于提交前再次校验）
  candidate: MarketImportCandidate
  // 下载/克隆/解包产生的临时目录，最后一个 token 用完后清理
  cleanupDir?: string
  // 创建时间戳
  createdAt: number
}

/** 模块级暂存表：进程重启后失效，符合一次性 token 语义。 */
const stagedImports = new Map<string, StagedImportEntry>()

/** 暂存有效期：30 分钟。 */
const STAGED_TTL_MS = 30 * 60 * 1000

/** 生成账号隔离键。 */
function scopeKeyOf(scope: MarketImportScope): string {
  // 租户 + 用户拼接
  return `${scope.tenantId}:${scope.userId}`
}

/** 清理过期暂存，并在对应临时目录无人使用时删除磁盘文件。 */
async function cleanupExpiredStaged(): Promise<void> {
  // 当前时间
  const now = Date.now()
  // 收集需要检查的临时目录
  const dirs = new Set<string>()
  // 遍历暂存表
  for (const [token, entry] of stagedImports.entries()) {
    // 未过期跳过
    if (now - entry.createdAt <= STAGED_TTL_MS) continue
    // 删除过期条目
    stagedImports.delete(token)
    // 记录临时目录
    if (entry.cleanupDir) dirs.add(entry.cleanupDir)
  }
  // 逐个检查是否还有同目录 token 存活
  for (const dir of dirs) {
    // 是否仍被其他条目引用
    const stillUsed = Array.from(stagedImports.values()).some((entry) => entry.cleanupDir === dir)
    // 没人用就删除
    if (!stillUsed) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** 读取暂存条目（校验账号归属与是否过期）。 */
export function getStagedImport(token: string, scope: MarketImportScope): StagedImportEntry | null {
  // 找条目
  const entry = stagedImports.get(token)
  // 不存在返回 null
  if (!entry) return null
  // 归属不匹配返回 null
  if (entry.scopeKey !== scopeKeyOf(scope)) return null
  // 过期则删除并返回 null
  if (Date.now() - entry.createdAt > STAGED_TTL_MS) {
    // 删除条目
    stagedImports.delete(token)
    // 返回空
    return null
  }
  // 返回条目
  return entry
}

/** 提交成功后移除暂存条目；同批临时目录没人引用时清理。 */
export async function removeStagedImport(token: string, scope: MarketImportScope): Promise<void> {
  // 取条目
  const entry = stagedImports.get(token)
  // 不存在直接返回
  if (!entry) return
  // 归属不匹配不处理
  if (entry.scopeKey !== scopeKeyOf(scope)) return
  // 删除条目
  stagedImports.delete(token)
  // 没有临时目录直接返回
  if (!entry.cleanupDir) return
  // 检查是否还有同一临时目录的待安装候选
  const stillUsed = Array.from(stagedImports.values()).some((item) => item.cleanupDir === entry.cleanupDir)
  // 无人使用则清理
  if (!stillUsed) await rm(entry.cleanupDir, { recursive: true, force: true }).catch(() => undefined)
}

/** 测试辅助：清空所有暂存记录（不删除外部用户目录）。 */
export async function clearStagedImportsForTest(): Promise<void> {
  // 收集临时目录
  const dirs = new Set<string>()
  // 遍历暂存
  for (const entry of stagedImports.values()) {
    // 记录临时目录
    if (entry.cleanupDir) dirs.add(entry.cleanupDir)
  }
  // 清空内存表
  stagedImports.clear()
  // 清理临时目录
  for (const dir of dirs) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
}

/** 检查路径是否存在。 */
async function pathExists(target: string): Promise<boolean> {
  try {
    // access 成功即存在
    await access(target)
    return true
  } catch {
    // 不存在
    return false
  }
}

/** 读取对象里的字符串数组，用于 Skill 权限声明。 */
function readStringArray(raw: unknown): string[] {
  // 数组只保留字符串
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean)
  }
  // 其他返回空数组
  return []
}

/** 生成 MCP 配置的权限预览。 */
export function buildMcpPermissionPreview(input: McpServerInput): MarketPermissionPreview {
  // stdio 启动命令展示（不含环境变量值）
  const commandLine = input.transport === 'stdio' ? [input.command ?? '', ...(input.args ?? [])].join(' ').trim() : ''
  // 环境变量键名
  const envKeys = Object.keys(input.env ?? {})
  // 请求头键名
  const headerKeys = Object.keys(input.headers ?? {})
  // 联网目标
  const network = input.transport === 'stdio' || !input.url ? [] : [input.url]
  // 命令列表
  const commands = commandLine ? [commandLine] : []
  // 文件范围：声明了 cwd 就展示 cwd
  const files = input.cwd ? [`工作目录：${input.cwd}`] : []
  // 摘要数组
  const summary: string[] = []
  // 按传输协议补充摘要
  if (input.transport === 'stdio') {
    // stdio 说明
    summary.push(commandLine ? `启动本地子进程：${commandLine}` : '缺少启动命令')
    // 风险提示
    summary.push('本地子进程可访问当前用户权限范围内的文件与环境变量')
  } else {
    // 远程说明
    summary.push(input.url ? `连接远程 MCP：${input.url}` : '缺少远程地址')
    // 传输协议说明
    summary.push(`传输协议：${input.transport}`)
  }
  // 环境变量摘要
  if (envKeys.length > 0) summary.push(`需要环境变量：${envKeys.join('、')}`)
  // 请求头摘要
  if (headerKeys.length > 0) summary.push(`需要请求头：${headerKeys.join('、')}`)
  // 工具列表尚未连接探测
  summary.push('工具清单将在安装并首次连接后读取')
  // 返回权限预览
  return { network, commands, files, envKeys, headerKeys, tools: [], summary }
}

/** 对单条 MCP 配置做静态检查，返回问题与警告。 */
function checkMcpInput(input: McpServerInput): { issues: string[]; warnings: string[] } {
  // 问题列表（命中时禁止安装）
  const issues: string[] = []
  // 警告列表（允许安装但需提示）
  const warnings: string[] = []
  // 名称必须非空
  if (!input.name.trim()) issues.push('MCP 名称不能为空')
  // stdio 必须有启动命令
  if (input.transport === 'stdio' && !input.command?.trim()) issues.push('stdio 模式缺少启动命令')
  // 远程必须有 http/https 地址
  if (input.transport !== 'stdio') {
    // 地址校验
    if (!input.url || !/^https?:\/\//i.test(input.url)) issues.push('远程 MCP 地址必须以 http:// 或 https:// 开头')
  }
  // 已填写环境变量时提示会加密保存
  if (input.env && Object.keys(input.env).length > 0) {
    // 提示不展示明文
    warnings.push('包含已填写的环境变量值，安装后使用系统安全存储加密保存，预览不展示明文')
  }
  // 已填写请求头时提示会加密保存
  if (input.headers && Object.keys(input.headers).length > 0) {
    // 提示不展示明文
    warnings.push('包含已填写的请求头值，安装后使用系统安全存储加密保存，预览不展示明文')
  }
  // 命令是系统 shell 时给出风险提示
  if (input.transport === 'stdio' && /^(cmd|powershell|pwsh|bash|sh)(\.exe)?$/i.test((input.command ?? '').trim())) {
    // 提示确认来源
    warnings.push('启动命令是系统 Shell，可能执行任意命令，请确认来源可信')
  }
  // 返回检查结果
  return { issues, warnings }
}

/** 把一条 MCP 配置转成预览候选并写入暂存表。 */
function stageMcpCandidate(
  input: McpServerInput,
  meta: {
    source: string
    sourceName: string
    sourceUrl: string
    description?: string
    publisher?: string
    version?: string
    tools?: string[]
  },
  scope: MarketImportScope,
  cleanupDir?: string
): MarketImportCandidate {
  // 静态检查
  const check = checkMcpInput(input)
  // 命令预览
  const commandPreview =
    input.transport === 'stdio' ? [input.command ?? '', ...(input.args ?? [])].join(' ').trim() : undefined
  // 生成 token
  const token = randomUUID()
  // 展示用版本号优先取配置扩展字段
  const version = meta.version || input.version || '1.0.0'
  // 展示用工具清单
  const tools = meta.tools ?? []
  // 组装候选项
  const candidate: MarketImportCandidate = {
    // 一次性令牌
    token,
    // 类型
    type: 'mcp',
    // 名称
    name: input.name,
    // 描述：优先使用配置里的真实描述，缺失时使用来源兜底文案
    description: meta.description || `通过 ${meta.sourceName} 导入的 ${input.transport} MCP`,
    // 发布者
    publisher: meta.publisher ?? '未知来源',
    // 版本
    version,
    // 来源标识
    source: meta.source,
    // 来源显示名
    sourceName: meta.sourceName,
    // 来源链接
    sourceUrl: meta.sourceUrl,
    // 在线导入统一社区来源
    trustLevel: 'community',
    // 传输协议
    transport: input.transport,
    // 配置里声明的工具列表（未声明则为空）
    tools,
    // 权限预览
    permissions: buildMcpPermissionPreview(input),
    // 静态检查问题
    issues: check.issues,
    // 静态检查警告
    warnings: check.warnings,
    // 无问题才可安装
    installable: check.issues.length === 0,
    // 命令预览
    commandPreview: commandPreview || undefined,
    // 远程地址
    urlPreview: input.url || undefined
  }
  // 写入暂存表（原始展示元信息一并保存，官方上传时直接复用，避免二次解析）
  stagedImports.set(token, {
    scopeKey: scopeKeyOf(scope),
    payload: {
      type: 'mcp',
      input: { ...input, trustLevel: 'community', source: meta.source, enabled: false },
      meta: {
        description: meta.description,
        publisher: meta.publisher,
        version: meta.version,
        tools: meta.tools
      }
    },
    candidate,
    cleanupDir,
    createdAt: Date.now()
  })
  // 返回候选
  return candidate
}

/** 从 Skill 目录解析权限预览。 */
function buildSkillPermissionPreview(
  loaded: Awaited<ReturnType<typeof loadSkill>>,
  hasPythonScript: boolean
): MarketPermissionPreview {
  // manifest.json 扩展内容
  const extra = loaded.manifest.extra ?? {}
  // permissions 字段
  const rawPermissions =
    extra.permissions && typeof extra.permissions === 'object' && !Array.isArray(extra.permissions)
      ? (extra.permissions as Record<string, unknown>)
      : {}
  // 联网权限
  const network = readStringArray(rawPermissions.network)
  // 命令权限
  const commands = readStringArray(rawPermissions.commands)
  // 文件权限
  const files = readStringArray(rawPermissions.files)
  // 环境变量键名
  const envKeys = readStringArray(rawPermissions.envKeys)
  // 请求头键名
  const headerKeys = readStringArray(rawPermissions.headerKeys)
  // 工具列表
  const tools = loaded.manifest.tools ?? readStringArray(rawPermissions.tools)
  // 检测到 Python 脚本但未声明命令时补齐提示
  const finalCommands = [...commands]
  // 自动补充 python
  if (hasPythonScript && !finalCommands.some((item) => /python/i.test(item))) finalCommands.push('python（检测到脚本文件）')
  // 摘要数组
  const summary = readStringArray(rawPermissions.summary)
  // 没有摘要时自动生成
  if (summary.length === 0) {
    // 联网摘要
    summary.push(network.length > 0 ? `联网访问：${network.join('、')}` : '未声明联网访问')
    // 命令摘要
    summary.push(finalCommands.length > 0 ? `允许执行命令：${finalCommands.join('、')}` : '不需要执行命令')
    // 文件摘要
    summary.push(files.length > 0 ? `文件访问范围：${files.join('、')}` : '未声明读写本地文件')
    // 工具摘要
    if (tools.length > 0) summary.push(`关联 MCP 工具：${tools.join('、')}`)
  }
  // 返回权限预览
  return { network, commands: finalCommands, files, envKeys, headerKeys, tools, summary }
}

/** 检查 Skill 目录内是否包含 Python 脚本。 */
async function hasPythonFile(dir: string): Promise<boolean> {
  // 读取目录项，失败按 false 处理
  let entries: string[]
  try {
    // 读取列表
    entries = await readdir(dir)
  } catch {
    // 读取失败
    return false
  }
  // 任意一层发现 .py 即返回 true
  for (const entry of entries) {
    // 跳过隐藏项
    if (entry.startsWith('.')) continue
    // 构造子路径
    const full = join(dir, entry)
    // 读取 stat，不跟随符号链接
    const stat = await lstat(full).catch(() => null)
    // 读取失败跳过
    if (!stat) continue
    // 符号链接跳过
    if (stat.isSymbolicLink()) continue
    // 目录递归检查
    if (stat.isDirectory()) {
      // 子目录命中直接返回 true
      if (await hasPythonFile(full)) return true
      // 继续下一个
      continue
    }
    // 普通文件判断扩展名
    if (stat.isFile() && entry.toLowerCase().endsWith('.py')) return true
  }
  // 未发现
  return false
}

/** 把 Skill 目录转成预览候选并写入暂存表。 */
async function stageSkillCandidate(
  candidateRoot: string,
  meta: { source: string; sourceName: string; sourceUrl: string; publisher?: string; description?: string },
  scope: MarketImportScope,
  cleanupDir?: string
): Promise<MarketImportCandidate> {
  // 找到真正的 Skill 根目录
  const skillRoot = await resolveSkillRoot(candidateRoot)
  // 未找到 SKILL.md 报错
  if (!skillRoot) throw new Error('未找到 SKILL.md')
  // 扫描安全问题
  const scan = await scanSkillDirectory(skillRoot)
  // 加载并校验 Skill（名称、描述、frontmatter）；允许原始目录名与 name 不同，安装时会统一按 name 落库
  const loaded = await loadSkill(skillRoot, { allowDirNameMismatch: true })
  // 检查是否有 Python 脚本
  const hasPython = await hasPythonFile(skillRoot)
  // 生成权限预览
  const permissions = buildSkillPermissionPreview(loaded, hasPython)
  // 生成 token
  const token = randomUUID()
  // 组装候选
  const candidate: MarketImportCandidate = {
    // 令牌
    token,
    // 类型
    type: 'skill',
    // 名称
    name: loaded.manifest.name,
    // 描述
    description: meta.description ?? loaded.manifest.description,
    // 发布者
    publisher:
      meta.publisher ??
      (typeof loaded.manifest.extra?.author === 'string' && loaded.manifest.extra.author.trim()
        ? loaded.manifest.extra.author.trim()
        : '未知来源'),
    // 版本
    version: loaded.manifest.version,
    // 来源标识
    source: meta.source,
    // 来源显示名
    sourceName: meta.sourceName,
    // 来源链接
    sourceUrl: meta.sourceUrl,
    // 在线导入统一社区来源
    trustLevel: 'community',
    // Skill 无传输协议
    transport: undefined,
    // 工具列表
    tools: loaded.manifest.tools ?? [],
    // 权限预览
    permissions,
    // 扫描问题
    issues: scan.issues,
    // 无额外警告
    warnings: [],
    // 扫描无问题才可安装
    installable: scan.issues.length === 0,
    // 无命令预览
    commandPreview: undefined,
    // 无远程地址
    urlPreview: undefined
  }
  // 写入暂存表
  stagedImports.set(token, {
    scopeKey: scopeKeyOf(scope),
    payload: { type: 'skill', sourceDir: skillRoot },
    candidate,
    cleanupDir,
    createdAt: Date.now()
  })
  // 返回候选
  return candidate
}


/** 在目录根部查找常见 MCP 配置文件。 */
async function findMcpConfigFile(dir: string): Promise<string | null> {
  // 支持的常见文件名
  const names = ['mcp.json', '.mcp.json', 'mcpServers.json', 'mcp-config.json']
  // 逐个检查
  for (const name of names) {
    // 文件完整路径
    const full = join(dir, name)
    // 存在且是普通文件
    if (await pathExists(full)) {
      // 读取 stat
      const stat = await lstat(full).catch(() => null)
      // 普通文件才接受
      if (stat?.isFile()) return full
    }
  }
  // 没找到
  return null
}

/** 识别一个已解包/克隆目录：Skill 包或 mcp.json 配置，返回预览候选列表。 */
async function detectPackageCandidates(
  root: string,
  meta: { source: string; sourceName: string; sourceUrl: string },
  scope: MarketImportScope,
  cleanupDir?: string
): Promise<MarketImportCandidate[]> {
  // 先尝试按 Skill 解析
  const skillRoot = await resolveSkillRoot(root)
  // 找到 Skill 根目录
  if (skillRoot) {
    // 生成 Skill 候选
    const candidate = await stageSkillCandidate(skillRoot, meta, scope, cleanupDir)
    // 返回单条候选
    return [candidate]
  }
  // 再尝试查找 mcp.json
  const mcpFile = await findMcpConfigFile(root)
  // 找到配置文件
  if (mcpFile) {
    // 读取文本
    const text = await readFile(mcpFile, 'utf8')
    // 按 mcpServers 文档解析配置与展示元信息
    const document = parseMcpServersDocument(text)
    // 逐条生成候选
    return document.inputs.map((input) => {
      // 取该服务的展示元信息
      const itemMeta = document.metaByName[input.name] ?? {}
      // 生成候选并暂存
      return stageMcpCandidate(
        input,
        {
          source: meta.source,
          sourceName: meta.sourceName,
          sourceUrl: meta.sourceUrl,
          description: itemMeta.description,
          publisher: itemMeta.publisher,
          version: itemMeta.version,
          tools: itemMeta.tools
        },
        scope,
        cleanupDir
      )
    })
  }
  // 两者都没有时抛错
  throw new Error('未在包内找到 SKILL.md 或 mcp.json（也支持 .mcp.json / mcpServers.json / mcp-config.json）')
}

/** 执行 git clone，带超时与错误输出收集。 */
async function cloneGitRepository(url: string, destDir: string): Promise<void> {
  // 校验地址格式：只接受常见 Git 地址，禁止以 - 开头参数注入
  if (!/^(https?:\/\/|file:\/\/|ssh:\/\/|git@)/.test(url) || url.startsWith('-')) {
    throw new Error('Git 地址只支持 https://、http://、file://、ssh:// 或 git@ 开头')
  }
  // 返回克隆 Promise
  await new Promise<void>((resolvePromise, rejectPromise) => {
    // 启动 git clone，浅克隆减少体积
    const child = spawn('git', ['clone', '--depth', '1', url, destDir], {
      // Windows 下不弹黑框
      windowsHide: true,
      // 禁止交互式账号密码提示
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    })
    // 累积错误输出
    let stderr = ''
    // 收集 stderr
    child.stderr?.on('data', (chunk: Buffer) => {
      // 只保留最后 8KB
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-8192)
    })
    // 超时定时器：60 秒
    const timer = setTimeout(() => {
      // 超时终止进程
      try {
        child.kill()
      } catch {
        // 忽略终止失败
      }
      // 拒绝并提示超时
      rejectPromise(new Error('Git 仓库克隆超时'))
    }, 60_000)
    // 启动失败（例如未安装 git）
    child.on('error', (error) => {
      // 清理定时器
      clearTimeout(timer)
      // 抛出可读错误
      rejectPromise(new Error(`无法启动 git：${error.message}`))
    })
    // 进程结束
    child.on('close', (code) => {
      // 清理定时器
      clearTimeout(timer)
      // 0 退出码成功
      if (code === 0) resolvePromise()
      // 非 0 把 stderr 摘要抛出
      else rejectPromise(new Error(`Git 克隆失败：${stderr.trim().split(/\r?\n/).slice(-2).join(' ') || `退出码 ${code}`}`))
    })
  })
}

/** URL 末尾是否看起来像 ZIP 包。 */
function looksLikeZipUrl(url: string): boolean {
  // 去掉查询串再判断后缀
  try {
    // 解析 URL
    const parsed = new URL(url)
    // 路径以 .zip 结尾
    return parsed.pathname.toLowerCase().endsWith('.zip')
  } catch {
    // 解析失败按非 ZIP 处理
    return false
  }
}

/** 预览 ZIP 路径（外部选择或下载到临时目录的文件）。 */
async function previewZipPath(
  zipPath: string,
  meta: { source: string; sourceName: string; sourceUrl: string },
  options: MarketImportOptions,
  cleanupDir?: string
): Promise<MarketImportCandidate[]> {
  // 检查文件存在
  if (!(await pathExists(zipPath))) throw new Error('ZIP 文件不存在')
  // 若已有批次临时目录就解包到它下面，否则单独建临时目录
  const extractDir = cleanupDir ? join(cleanupDir, 'extracted') : join(options.stagingRoot, `zip-${randomUUID()}`)
  // 创建目录
  await mkdir(extractDir, { recursive: true })
  // 解包
  const result = await extractZipToDirectory(zipPath, extractDir)
  // 解包失败清理并报错
  if (!result.ok) {
    // 删除临时目录（有批次目录则清批次，否则清单个目录）
    await rm(cleanupDir ?? extractDir, { recursive: true, force: true }).catch(() => undefined)
    // 抛出解包错误
    throw new Error(result.message)
  }
  // 记录需要清理的临时目录
  const effectiveCleanup = cleanupDir ?? extractDir
  try {
    // 识别包内容（Skill 目录名允许与 name 不同，安装时统一按 name 归档）
    return await detectPackageCandidates(extractDir, meta, options.scope, effectiveCleanup)
  } catch (error) {
    // 失败清理临时目录
    await rm(effectiveCleanup, { recursive: true, force: true }).catch(() => undefined)
    // 继续抛出
    throw error
  }
}

/** 执行在线导入预览。 */
export async function previewMarketImport(
  payload: MarketImportPreviewInput,
  options: MarketImportOptions
): Promise<MarketImportPreviewResult> {
  // 导入方式
  const kind: MarketImportKind = payload.kind
  // 创建暂存根目录
  await mkdir(options.stagingRoot, { recursive: true })
  // 清理过期暂存
  await cleanupExpiredStaged()
  try {
    // 按方式分支
    if (kind === 'json') {
      // 空文本校验
      const text = (payload.value ?? '').trim()
      // 必须填写 JSON
      if (!text) throw new Error('请粘贴 mcpServers JSON 配置')
      // 解析配置与展示元信息
      const document = parseMcpServersDocument(text)
      // 逐条生成候选
      const candidates = document.inputs.map((input) => {
        // 取该服务的展示元信息
        const itemMeta = document.metaByName[input.name] ?? {}
        // 暂存并生成候选
        return stageMcpCandidate(
          input,
          {
            source: 'community-json',
            sourceName: 'mcpServers JSON',
            sourceUrl: 'inline://mcpServers.json',
            description: itemMeta.description,
            publisher: itemMeta.publisher,
            version: itemMeta.version,
            tools: itemMeta.tools
          },
          options.scope
        )
      })
      // 返回预览
      return { ok: true, message: `已解析 ${candidates.length} 个 MCP 配置，请确认权限后安装`, kind, candidates }
    }
    // 链接导入
    if (kind === 'url') {
      // 取地址
      const url = (payload.value ?? '').trim()
      // 拉取远端内容（最大 25MB，允许 ZIP）
      const fetched = await fetchTextWithLimit(url, { maxBytes: 25 * 1024 * 1024, timeoutMs: 20000 })
      // 取主机名作为来源名
      const host = new URL(fetched.finalUrl).host
      // 记录来源信息
      const meta = { source: 'url-import', sourceName: `链接 · ${host}`, sourceUrl: fetched.finalUrl }
      // ZIP 魔数判断或 URL 后缀判断
      const isZip = fetched.bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) || looksLikeZipUrl(fetched.finalUrl)
      // ZIP 包先落临时目录再解包
      if (isZip) {
        // 单次导入临时目录
        const batchDir = join(options.stagingRoot, `url-${randomUUID()}`)
        // 创建目录
        await mkdir(batchDir, { recursive: true })
        // ZIP 文件路径
        const zipPath = join(batchDir, 'package.zip')
        // 写入 ZIP 字节
        await writeFile(zipPath, fetched.bytes)
        // 预览 ZIP（统一清理 batchDir）
        const candidates = await previewZipPath(zipPath, meta, options, batchDir)
        // 返回结果
        return { ok: true, message: `已解析 ${candidates.length} 个候选，请确认权限后安装`, kind, candidates }
      }
      // 非 ZIP 尝试按 JSON 解析
      let parsedJson: unknown
      try {
        // 解析 JSON
        parsedJson = JSON.parse(fetched.text)
      } catch {
        // 不是 JSON 时给明确提示
        throw new Error('链接内容不是 mcpServers JSON 或 ZIP 包')
      }
      // 如果是市场目录则提示走第三方市场源
      if (parsedJson && typeof parsedJson === 'object' && Array.isArray((parsedJson as { items?: unknown }).items)) {
        throw new Error('该链接是市场目录，请在市场页选择「第三方市场源」并填入该地址')
      }
      // 按 mcpServers 文档解析配置与展示元信息
      const document = parseMcpServersDocument(fetched.text)
      // 生成候选
      const candidates = document.inputs.map((input) => {
        // 取该服务的展示元信息
        const itemMeta = document.metaByName[input.name] ?? {}
        // 暂存并生成候选
        return stageMcpCandidate(
          input,
          {
            ...meta,
            description: itemMeta.description,
            publisher: itemMeta.publisher,
            version: itemMeta.version,
            tools: itemMeta.tools
          },
          options.scope
        )
      })
      // 返回预览
      return { ok: true, message: `已解析 ${candidates.length} 个 MCP 配置，请确认权限后安装`, kind, candidates }
    }
    // Git 仓库导入
    if (kind === 'git') {
      // 取地址
      const url = (payload.value ?? '').trim()
      // 空地址校验
      if (!url) throw new Error('请填写 Git 仓库地址')
      // 克隆临时目录
      const cloneDir = join(options.stagingRoot, `git-${randomUUID()}`)
      // 克隆
      await cloneGitRepository(url, cloneDir)
      // 来源主机名
      let host = 'git'
      try {
        // 取主机名
        host = new URL(url.replace(/^git@([^:]+):/, 'ssh://$1/')).host
      } catch {
        // 保留默认
      }
      // 识别包并预览（Skill 目录名允许与 name 不同）
      const candidates = await detectPackageCandidates(
        cloneDir,
        { source: 'git-import', sourceName: `Git · ${host}`, sourceUrl: url },
        options.scope,
        cloneDir
      )
      // 返回结果
      return { ok: true, message: `已解析 ${candidates.length} 个候选，请确认权限后安装`, kind, candidates }
    }
    // 本地文件夹 / ZIP：value 为 IPC 层弹窗选出的绝对路径
    // 取本地路径
    const localPath = (payload.value ?? '').trim()
    // 路径不能为空
    if (!localPath) throw new Error(kind === 'folder' ? '请选择本地文件夹' : '请选择 ZIP 文件')
    // 必须存在
    if (!(await pathExists(localPath))) throw new Error('选择的路径不存在')
    // 本地文件夹
    if (kind === 'folder') {
      // 确认是目录
      const stat = await lstat(localPath)
      // 非目录拒绝
      if (!stat.isDirectory()) throw new Error('选择的路径不是文件夹')
      // 识别 Skill / mcp.json
      const candidates = await detectPackageCandidates(
        localPath,
        { source: 'folder-import', sourceName: '本地文件夹', sourceUrl: basename(localPath) },
        options.scope
      )
      // 返回候选
      return { ok: true, message: `已解析 ${candidates.length} 个候选，请确认权限后安装`, kind, candidates }
    }
    // 本地 ZIP
    if (kind === 'zip') {
      // 解包目录与包放同一临时批目录
      const batchDir = join(options.stagingRoot, `zip-${randomUUID()}`)
      // 创建目录
      await mkdir(batchDir, { recursive: true })
      // 解包到 batchDir/extracted
      const extractDir = join(batchDir, 'extracted')
      // 创建解包目录
      await mkdir(extractDir, { recursive: true })
      // 解包
      const result = await extractZipToDirectory(localPath, extractDir)
      // 解包失败清理并报错
      if (!result.ok) {
        // 清理批目录
        await rm(batchDir, { recursive: true, force: true }).catch(() => undefined)
        // 抛出错误
        throw new Error(result.message)
      }
      // 识别 Skill / mcp.json（Skill 目录名允许与 name 不同）
      const candidates = await detectPackageCandidates(
        extractDir,
        { source: 'zip-import', sourceName: '本地 ZIP', sourceUrl: basename(localPath) },
        options.scope,
        batchDir
      )
      // 返回候选
      return { ok: true, message: `已解析 ${candidates.length} 个候选，请确认权限后安装`, kind, candidates }
    }
    // 兜底错误
    throw new Error('不支持的导入方式')
  } catch (error) {
    // 转换错误信息
    const message = error instanceof Error ? error.message : '解析导入内容失败'
    // 返回失败结果
    return { ok: false, message, kind, candidates: [] }
  }
}