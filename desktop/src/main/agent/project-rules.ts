/**
 * 项目规则加载（阶段 7 通用 Agent 增强，阶段 17D 扩展路径规则）：
 * - 读取工作区根目录与子目录 AGENTS.md，校验真实路径不能越出工作区；
 * - 限制目录深度、单文件与总注入长度，避免规则文件撑爆系统提示词；
 * - 返回规则来源列表，供主进程接口与聊天界面统一展示（单一事实来源）。
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'

/** 规则文件名。 */
export const PROJECT_RULES_FILENAME = 'AGENTS.md'
/** 规则正文最多注入字符数（根目录规则沿用原上限）。 */
export const PROJECT_RULES_MAX_CHARS = 12000
/** 规则文件最多读取字节数。 */
export const PROJECT_RULES_MAX_BYTES = 128 * 1024
/** 发现子目录规则时跳过的目录名。 */
const SKIPPED_RULE_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', '.next', 'dist', 'build'])

/** 单份规则来源。 */
export interface ProjectRuleSource {
  /** 规则文件真实绝对路径 */
  path: string
  /** 相对工作区根目录的路径（统一 / 分隔） */
  relativePath: string
  /** 作用域：根目录或子目录 */
  scope: 'root' | 'subdirectory'
  /** 规则正文 */
  content: string
  /** 是否因长度上限被截断 */
  truncated: boolean
}

/** 项目规则加载结果。 */
export interface ProjectRulesResult {
  /** 规则正文；未找到或读取失败时为空串。 */
  content: string
  /** 规则文件绝对路径（根目录规则）；未找到为 null。 */
  path: string | null
  /** 是否因为过长被截断。 */
  truncated: boolean
  /** 未加载原因（没有规则文件不视为错误，原因仍为空串）。 */
  reason?: string
  /** 阶段 17D：全部规则来源（根目录在前，子目录按路径排序） */
  sources: ProjectRuleSource[]
}

/** 判断目标路径是否位于工作区根目录内部（含根目录本身）。 */
function isInsideRoot(rootRealPath: string, targetRealPath: string): boolean {
  // 计算相对路径
  const rel = relative(rootRealPath, targetRealPath)
  // 空串表示就是根目录本身
  if (!rel) return true
  // 以 .. 开头或为绝对路径表示越界
  return !rel.startsWith(`..${sep}`) && rel !== '..' && !rel.startsWith(sep)
}

/** 统一把 Windows 反斜杠转为 /。 */
function toPosix(value: string): string {
  // 替换分隔符
  return value.split('\\').join('/')
}

/** 读取单个规则文件并做越界、类型、大小与字符上限校验。 */
function readRuleFile(
  rootReal: string,
  filePath: string,
  maxChars: number
): { source?: ProjectRuleSource; reason?: string } {
  // 文件必须存在
  if (!existsSync(filePath)) return {}
  try {
    // 规则文件真实路径（防止符号链接指向工作区外）
    const fileReal = realpathSync(filePath)
    // 越界则拒绝加载
    if (!isInsideRoot(rootReal, fileReal)) return { reason: 'AGENTS.md 指向工作区外部，已忽略' }
    // 读取文件状态
    const stat = statSync(fileReal)
    // 只接受普通文件
    if (!stat.isFile()) return { reason: 'AGENTS.md 不是普通文件，已忽略' }
    // 只接受不超过 128KB 的规则文件，避免误读超大文件
    if (stat.size > PROJECT_RULES_MAX_BYTES) return { reason: 'AGENTS.md 超过 128KB，已忽略' }
    // 读取文件正文并去掉 UTF-8 BOM
    const raw = readFileSync(fileReal, 'utf8').replace(/^\uFEFF/, '')
    // 按字符上限截断
    const truncated = raw.length > maxChars
    // 保留前 maxChars 字符，超长追加提示
    const content = truncated ? `${raw.slice(0, maxChars)}\n…（AGENTS.md 过长，已截断，仅保留前 ${maxChars} 字符）` : raw
    // 相对路径统一 / 分隔
    const rel = toPosix(relative(rootReal, fileReal))
    // 返回规则来源
    return {
      source: {
        path: fileReal,
        relativePath: rel,
        scope: rel === PROJECT_RULES_FILENAME ? 'root' : 'subdirectory',
        content: content.trim(),
        truncated
      }
    }
  } catch (error) {
    // 读取失败不阻塞对话，返回可读原因
    return { reason: error instanceof Error ? error.message : '读取 AGENTS.md 失败' }
  }
}

/** 阶段 17D：按目录深度递归发现工作区内的 AGENTS.md（根目录在前，子目录按字典序）。 */
function discoverRuleFiles(root: string, maxDepth: number): string[] {
  // 收集到的规则文件路径
  const files: string[] = []
  // 深度优先遍历目录
  const walk = (dir: string, depth: number): void => {
    // 文件数量达到上限停止发现
    if (files.length >= AGENT_RUNTIME_LIMITS.projectRulesMaxFiles) return
    // 读取目录项，失败按空目录处理
    let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }> = []
    try {
      // 读取目录
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      // 无法读取目录跳过
      return
    }
    // 当前目录下的规则文件
    const ruleEntry = entries.find((entry) => entry.isFile() && entry.name === PROJECT_RULES_FILENAME)
    // 找到则记录绝对路径
    if (ruleEntry) files.push(join(dir, PROJECT_RULES_FILENAME))
    // 达到最大深度不再下探
    if (depth >= maxDepth) return
    // 子目录按名称排序保证加载顺序稳定
    const subdirs = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED_RULE_DIRS.has(entry.name)).sort((a, b) => a.name.localeCompare(b.name))
    // 逐个遍历子目录
    for (const child of subdirs) {
      // 数量已满停止
      if (files.length >= AGENT_RUNTIME_LIMITS.projectRulesMaxFiles) break
      // 递归下探
      walk(join(dir, child.name), depth + 1)
    }
  }
  // 从工作区根目录开始
  walk(root, 0)
  // 返回规则文件路径列表
  return files
}

/** 把多个规则来源合并为一个规则结果，并施加总字符预算。 */
function combineRuleSources(rootReal: string, sources: ProjectRuleSource[]): ProjectRulesResult {
  // 根目录规则来源
  const rootSource = sources.find((item) => item.scope === 'root') || null
  // 总字符上限
  const totalMax = AGENT_RUNTIME_LIMITS.projectRulesTotalMaxChars
  // 拼接段落并控制总长度
  const blocks: string[] = []
  // 当前累计字符数
  let usedChars = 0
  // 是否发生总预算截断
  let totalTruncated = false
  // 逐个来源组装
  for (const source of sources) {
    // 单个来源标题与正文
    const heading = source.scope === 'root' ? `## 规则来源：${source.relativePath}（工作区根目录）` : `## 规则来源：${source.relativePath}（子目录）`
    // 完整段落
    const block = `${heading}\n${source.content}`
    // 剩余预算不足时截断
    if (usedChars + block.length > totalMax) {
      // 剩余可用字符
      const remaining = Math.max(0, totalMax - usedChars)
      // 还有空间则截取放入
      if (remaining > 20) blocks.push(`${block.slice(0, remaining)}\n…（规则总长度超出上限，已截断）`)
      // 标记截断
      totalTruncated = true
      // 停止继续加入
      break
    }
    // 放入完整段落
    blocks.push(block)
    // 累计字符数
    usedChars += block.length + 2
  }
  // 合并全部正文
  const content = blocks.join('\n\n').trim()
  // 任一来源被截断或被总预算截断都算截断
  const truncated = totalTruncated || sources.some((item) => item.truncated)
  // 返回结果
  return {
    content,
    path: rootSource?.path ?? null,
    truncated,
    sources
  }
}

/**
 * 阶段 17D：加载工作区根目录及子目录 AGENTS.md 作为分层项目规则。
 * 根目录在前、子目录按路径字典序在后；越界符号链接与超大文件忽略。
 */
export function loadProjectRules(workspaceRoot: string): ProjectRulesResult {
  // 没有工作区路径直接返回空
  if (!workspaceRoot || !workspaceRoot.trim()) {
    return { content: '', path: null, truncated: false, sources: [] }
  }
  // 规则路径不存在
  if (!existsSync(workspaceRoot)) {
    return { content: '', path: null, truncated: false, sources: [] }
  }
  try {
    // 工作区真实路径
    const rootReal = realpathSync(workspaceRoot)
    // 根目录规则文件
    const rootPath = join(rootReal, PROJECT_RULES_FILENAME)
    // 根目录规则存在时先读取，超大根规则保持原有拒绝语义
    const rootResult = readRuleFile(rootReal, rootPath, PROJECT_RULES_MAX_CHARS)
    // 根规则被拒绝（如超过 128KB）直接返回原因，避免误以为规则已生效
    if (rootResult.reason) {
      return { content: '', path: null, truncated: false, reason: rootResult.reason, sources: [] }
    }
    // 收集规则来源
    const sources: ProjectRuleSource[] = []
    // 有根规则先放入
    if (rootResult.source) sources.push(rootResult.source)
    // 发现子目录规则文件（跳过根目录已读取的路径）
    const discovered = discoverRuleFiles(rootReal, AGENT_RUNTIME_LIMITS.projectRulesMaxDepth).filter((file) => toPosix(relative(rootReal, file)) !== PROJECT_RULES_FILENAME)
    // 逐个读取子目录规则
    for (const file of discovered) {
      // 规则来源数量上限
      if (sources.length >= AGENT_RUNTIME_LIMITS.projectRulesMaxFiles) break
      // 读取并限制单文件字符数
      const result = readRuleFile(rootReal, file, AGENT_RUNTIME_LIMITS.projectRulesNestedMaxChars)
      // 有效规则加入列表
      if (result.source) sources.push(result.source)
    }
    // 没有任何规则返回空
    if (sources.length === 0) return { content: '', path: null, truncated: false, sources: [] }
    // 合并并返回
    return combineRuleSources(rootReal, sources)
  } catch (error) {
    // 读取失败不阻塞对话，返回可读原因
    return {
      content: '',
      path: null,
      truncated: false,
      reason: error instanceof Error ? error.message : '读取 AGENTS.md 失败',
      sources: []
    }
  }
}

/**
 * 阶段 17D：按目标路径加载适用的 AGENTS.md 规则链（根目录 → 目标所在各级目录）。
 * 只加载目标路径祖先目录上的规则，离目标越近优先级越高；路径越界时返回空。
 */
export function loadPathRules(workspaceRoot: string, targetRelativePath: string): ProjectRulesResult {
  // 没有工作区直接返回空
  if (!workspaceRoot || !workspaceRoot.trim()) return { content: '', path: null, truncated: false, sources: [] }
  try {
    // 工作区真实路径
    const rootReal = realpathSync(workspaceRoot)
    // 统一目标相对路径并去掉开头分隔符
    const normalized = toPosix((targetRelativePath || '').trim()).replace(/^\/+/, '')
    // 解析目标绝对路径
    const targetAbs = normalized ? join(rootReal, ...normalized.split('/')) : rootReal
    // 目标必须位于工作区内
    if (!isInsideRoot(rootReal, targetAbs)) return { content: '', path: null, truncated: false, reason: '目标路径超出工作区范围', sources: [] }
    // 逐级目录（从根到目标所在目录）
    const segments = normalized ? normalized.split('/').slice(0, -1) : []
    // 收集规则来源
    const sources: ProjectRuleSource[] = []
    // 依次拼接目录路径
    for (let depth = 0; depth <= Math.min(segments.length, AGENT_RUNTIME_LIMITS.projectRulesMaxDepth); depth += 1) {
      // 当前目录
      const dir = depth === 0 ? rootReal : join(rootReal, ...segments.slice(0, depth))
      // 当前目录规则文件
      const rulePath = join(dir, PROJECT_RULES_FILENAME)
      // 读取规则（根目录用根上限，子目录用子规则上限）
      const result = readRuleFile(rootReal, rulePath, depth === 0 ? PROJECT_RULES_MAX_CHARS : AGENT_RUNTIME_LIMITS.projectRulesNestedMaxChars)
      // 有效来源加入
      if (result.source) sources.push(result.source)
    }
    // 没有规则返回空
    if (sources.length === 0) return { content: '', path: null, truncated: false, sources: [] }
    // 合并并返回
    return combineRuleSources(rootReal, sources)
  } catch (error) {
    // 异常返回可读原因
    return { content: '', path: null, truncated: false, reason: error instanceof Error ? error.message : '读取路径规则失败', sources: [] }
  }
}

/** 把项目规则包装成系统提示词段落；无规则返回空串。 */
export function buildProjectRulesPrompt(rules: ProjectRulesResult): string {
  // 无正文不追加
  if (!rules.content) return ''
  // 规则来源清单（相对路径）
  const sourceList = (rules.sources ?? []).map((item) => item.relativePath).filter(Boolean)
  // 来源说明：单根规则保持旧文案，多来源时明确叠加与优先级
  const sourceNote =
    sourceList.length > 1
      ? `来自以下 AGENTS.md 作用域规则：${sourceList.join('、')}；子目录规则优先于根目录规则`
      : '来自当前工作区根目录 AGENTS.md'
  // 明确规则来源与遵守要求
  return `项目规则（${sourceNote}，必须遵守；与系统安全规则冲突时以系统规则为准）：\n${rules.content}`
}