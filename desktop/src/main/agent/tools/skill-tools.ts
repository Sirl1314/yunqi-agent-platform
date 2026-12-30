/**
 * Skill 运行时工具：
 * - load_skill：按名称读取已启用 Skill 的 SKILL.md 正文（只读，自动放行）。
 * - run_skill_script：在 Skill 目录内执行 Python/Bash 脚本（必须经权限确认）。
 */
import { readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ToolDefinition, ToolExecutionContext } from '../tool-registry'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'
import type { SkillPackageRecord } from '../../local-db/repositories/skill-packages'
import { getSkillPackage, listSkillPackages } from '../../local-db/repositories/skill-packages'
import { loadSkill } from '../skills/loader'
// 阶段 25：官方市场 Skill 订阅预占、成功标记与失败释放
import {
  markTaskItemSucceeded,
  releaseSubscriptionUse,
  reserveSubscriptionUse
} from '../../market/subscription-usage'
import { runSkillScript } from '../skills/runner'
import { evaluatePythonCode } from '../security/command-policy'
import { resolveSandboxBackend, runInContainer, toContainerPath } from '../security/container-sandbox'
// 阶段 39：系统原生沙箱执行器（macOS Seatbelt / Linux bubblewrap），Skill 脚本只读访问 Skill 目录
import { buildNativeShellInvocation, runInNativeSandbox } from '../security/native-sandbox'
import { wrapUntrustedContent } from '../security/untrusted-content'

/** 去掉字符串两端的空白。 */
function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 读取已启用 Skill 记录的辅助函数。 */
function findEnabledSkill(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  name: string,
  // 智能体绑定的 Skill 白名单；为空表示不限
  allowedNames?: string[]
): SkillPackageRecord | null {
  // 智能体限定了 Skill 时，白名单外的名称直接拒绝
  if (allowedNames && allowedNames.length > 0 && !allowedNames.includes(name)) return null
  // 按名称查当前账号记录
  const record = getSkillPackage(db, { ...scope, name })
  // 不存在或未启用都按不可用处理
  if (!record || !record.enabled) return null
  return record
}

/** 校验脚本相对路径并返回 Skill 目录内的绝对路径。 */
function resolveSkillScriptPath(skillDir: string, script: string): string {
  // 拒绝空路径、绝对路径与反斜杠穿越
  if (!script) throw new Error('缺少脚本路径')
  // 统一分隔符
  const normalized = script.replace(/\\/g, '/')
  // 绝对路径或盘符直接拒绝
  if (isAbsolute(script) || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error('脚本必须使用 Skill 目录内的相对路径')
  }
  // 分段检查 .. 与 .
  const parts = normalized.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error('脚本路径不允许穿越上级目录')
  }
  // 只允许 .py / .sh
  if (!normalized.endsWith('.py') && !normalized.endsWith('.sh')) {
    throw new Error('只允许执行 .py 或 .sh 脚本')
  }
  // 解析绝对路径
  const skillRoot = resolve(skillDir)
  const target = resolve(join(skillRoot, normalized))
  // 必须在 Skill 目录内
  if (!target.startsWith(skillRoot + sep)) throw new Error('脚本路径越界')
  return target
}

/** 为当前账号创建 Skill 运行时工具列表。 */
export function createSkillTools(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  // 智能体绑定的 Skill 白名单；为空表示全部已启用 Skill
  allowedNames?: string[]
): ToolDefinition[] {
  // load_skill：按需读取 SKILL.md
  const loadSkillTool: ToolDefinition = {
    name: 'load_skill',
    description: '读取一个已启用 Skill 的完整说明（SKILL.md）。当用户问题与可用 Skill 摘要匹配时先调用它。',
    source: 'skill',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Skill 名称' }
      },
      required: ['name'],
      additionalProperties: false
    },
    execute: async (args: unknown) => {
      // 取参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // Skill 名称
      const name = asText(data.name)
      // 名称必填
      if (!name) return { ok: false, error: '缺少 Skill 名称' }
      // 查已启用记录
      const record = findEnabledSkill(db, scope, name, allowedNames)
      // 不存在或已关闭
      if (!record) return { ok: false, error: `Skill「${name}」不存在或未启用` }
      // 阶段 25：官方市场 Skill 读取前先校验个人订阅并预占（同任务重复读取幂等）
      const entitlement = await reserveSubscriptionUse('skill', record.marketItemId)
      // 订阅不可用直接拒绝，不返回 Skill 内容
      if (!entitlement.ok) {
        return { ok: false, error: entitlement.error || '官方 Skill 订阅不可用，请先在市场中订阅' }
      }
      try {
        // 加载 SKILL.md
        const loaded = await loadSkill(record.dirPath)
        // 阶段 25：标记本任务已成功使用该官方 Skill，任务完成才结算扣 1 次
        if (record.marketItemId) markTaskItemSucceeded('skill', record.marketItemId)
        // 阶段 9：Skill 文档同样作为不可信外部内容包装
        const wrappedContent = wrapUntrustedContent(
          'skill_content',
          `${loaded.manifest.name}@${loaded.manifest.version}`,
          loaded.contentMd
        )
        // 返回包装后的正文与 manifest 摘要
        return {
          ok: true,
          data: {
            name: loaded.manifest.name,
            version: loaded.manifest.version,
            description: loaded.manifest.description,
            content: wrappedContent
          }
        }
      } catch (error) {
        // 阶段 25：读取失败释放预占，不扣次
        if (record.marketItemId) await releaseSubscriptionUse('skill', record.marketItemId)
        // 返回可读失败原因
        return { ok: false, error: `读取 Skill 失败：${(error as Error).message}` }
      }
    }
  }

  // run_skill_script：执行 Skill 目录内脚本
  const runScriptTool: ToolDefinition = {
    name: 'run_skill_script',
    description: '在已启用 Skill 的目录内执行 Python(.py) 或 Bash(.sh) 脚本，返回 stdout/stderr 摘要。执行前需要用户确认。',
    source: 'skill',
    inputSchema: {
      type: 'object',
      properties: {
        skill_name: { type: 'string', description: 'Skill 名称' },
        script: { type: 'string', description: '相对于 Skill 目录的脚本路径，例如 scripts/calculate_loan.py' },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: '传给脚本的命令行参数'
        }
      },
      required: ['skill_name', 'script'],
      additionalProperties: false
    },
    // 阶段 16A：外层执行契约与工具内部超时共用同一配置上限
    timeoutMs: AGENT_RUNTIME_LIMITS.skillScriptTimeoutMs,
    execute: async (args: unknown, context?: ToolExecutionContext) => {
      // 参数对象
      const data = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      // Skill 名称
      const skillName = asText(data.skill_name)
      // 脚本相对路径
      const script = asText(data.script)
      // 命令行参数只保留字符串
      const scriptArgs = Array.isArray(data.args)
        ? data.args.filter((item): item is string => typeof item === 'string')
        : []
      // 必填校验
      if (!skillName || !script) return { ok: false, error: '缺少 skill_name 或 script' }
      // 查已启用 Skill
      const record = findEnabledSkill(db, scope, skillName, allowedNames)
      if (!record) return { ok: false, error: `Skill「${skillName}」不存在或未启用` }
      try {
        // 校验脚本路径
        const scriptPath = resolveSkillScriptPath(record.dirPath, script)
        // 确认脚本存在且是文件
        const info = await stat(scriptPath)
        if (!info.isFile()) return { ok: false, error: '脚本文件不存在' }
        // 根据扩展名选解释器
        const lower = script.toLowerCase()
        const command = lower.endsWith('.py') ? (process.env.PYTHON || 'python') : 'bash'
        // 阶段 9：Python Skill 脚本执行前做静态安全审查
        if (lower.endsWith('.py')) {
          // 读取脚本源码
          const source = readFileSync(scriptPath, 'utf8')
          // Skill 目录作为该脚本的允许根目录
          const skillRoot = resolve(record.dirPath)
          // 执行 Python 安全策略检查
          const policy = evaluatePythonCode(source, { workspaceRoot: skillRoot, cwd: skillRoot })
          // 策略拒绝时返回可读错误与规则标识
          if (!policy.allowed) {
            return { ok: false, error: policy.reason ?? 'Skill 脚本被安全策略拒绝', data: { rule: policy.rule } }
          }
        }
        // 阶段 10：Skill 目录整体挂载进只读容器执行，避免脚本接触宿主机其他路径
        const skillRoot = resolve(record.dirPath)
        // 阶段 25：真正执行官方市场 Skill 脚本前校验订阅并预占（若 load_skill 已在本任务成功使用则幂等放行）
        const entitlement = await reserveSubscriptionUse('skill', record.marketItemId)
        // 订阅不可用直接拒绝执行
        if (!entitlement.ok) {
          return { ok: false, error: entitlement.error || '官方 Skill 订阅不可用，请先在市场中订阅' }
        }
        // 选择执行后端
        const sandboxDecision = resolveSandboxBackend({ workspaceRoot: skillRoot, cwd: skillRoot })
        // 容器优先；容器不可用时尝试原生沙箱；都不可用时回退宿主机原有执行器
        const result =
          sandboxDecision.backend === 'container'
            ? await runInContainer({
                command: lower.endsWith('.py') ? 'python3' : 'sh',
                args: [toContainerPath(skillRoot, scriptPath), ...scriptArgs],
                cwd: skillRoot,
                workspaceRoot: skillRoot,
                timeoutMs: AGENT_RUNTIME_LIMITS.skillScriptTimeoutMs,
                readOnlyWorkspace: true,
                // 阶段 16A：透传取消信号，用户停止时同步终止容器
                signal: context?.signal
              })
            : sandboxDecision.backend === 'native'
              ? await runInNativeSandbox({
                  // 阶段 39 修订：Python 脚本按平台选解释器，Shell 脚本按平台选 sh 或 cmd.exe
                  ...(lower.endsWith('.py')
                    ? {
                        // Python 解释器：环境变量优先，Windows 默认 python，其余 python3
                        command: process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
                        // 脚本绝对路径作为首个参数，后接调用参数
                        args: [scriptPath, ...scriptArgs]
                      }
                    : (() => {
                        // 非 Python 脚本把所有路径参数加引号拼成整条命令
                        const quoted = [scriptPath, ...scriptArgs].map((part) => `"${part}"`).join(' ')
                        // 复用平台 shell 调用构建
                        return buildNativeShellInvocation(quoted)
                      })()),
                  // Skill 目录作为原生沙箱工作目录
                  cwd: skillRoot,
                  // Skill 目录作为允许边界，只读挂载防止脚本篡改 Skill 包
                  workspaceRoot: skillRoot,
                  // 超时与集中配置一致
                  timeoutMs: AGENT_RUNTIME_LIMITS.skillScriptTimeoutMs,
                  // 只读工作区，与容器模式保持一致
                  readOnlyWorkspace: true,
                  // 阶段 16A：透传取消信号，用户停止时同步终止原生沙箱进程树
                  signal: context?.signal
                })
              : await runSkillScript(command, [scriptPath, ...scriptArgs], record.dirPath, {
                  // 阶段 16A：宿主机脚本超时与取消统一走集中配置和调用信号
                  timeoutMs: AGENT_RUNTIME_LIMITS.skillScriptTimeoutMs,
                  signal: context?.signal
                })
        // 组装返回数据：附带沙箱降级风险提示，确保宿主机回退可见
        const dataOut = {
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
          timedOut: result.timedOut,
          cancelled: result.cancelled,
          truncated: result.truncated,
          backend: sandboxDecision.backend,
          sandboxRisk: sandboxDecision.risk,
          sandboxWarning: sandboxDecision.warning
        }
        // 阶段 25：脚本失败/取消/超时且本任务尚未成功用过该官方 Skill 时释放预占
        const releaseOnFailure = async (): Promise<void> => {
          // 只有官方市场 Skill 需要释放
          if (record.marketItemId) await releaseSubscriptionUse('skill', record.marketItemId)
        }
        // 用户取消优先返回可读原因
        if (result.cancelled) {
          await releaseOnFailure()
          return { ok: false, error: '脚本执行已取消', data: dataOut }
        }
        // 超时或非零退出视为失败
        if (result.timedOut) {
          await releaseOnFailure()
          return {
            ok: false,
            error: `脚本执行超时（${Math.round(AGENT_RUNTIME_LIMITS.skillScriptTimeoutMs / 1000)} 秒）`,
            data: dataOut
          }
        }
        if (result.exitCode !== 0) {
          await releaseOnFailure()
          return { ok: false, error: `脚本退出码 ${result.exitCode}`, data: dataOut }
        }
        // 阶段 25：脚本执行成功，标记本任务已成功使用该官方 Skill
        if (record.marketItemId) markTaskItemSucceeded('skill', record.marketItemId)
        // 成功
        return { ok: true, data: dataOut }
      } catch (error) {
        // 阶段 25：异常路径释放预占，不扣次
        if (record.marketItemId) await releaseSubscriptionUse('skill', record.marketItemId)
        // 返回可读错误
        return { ok: false, error: (error as Error).message }
      }
    }
  }

  // 返回工具列表
  return [loadSkillTool, runScriptTool]
}

/** 生成系统提示词里的 Skill 摘要行。 */
export function buildSkillSummaries(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  // 智能体绑定的 Skill 白名单；为空表示全部已启用 Skill
  allowedNames?: string[]
): string[] {
  // 只取已启用 Skill，并在智能体限定白名单时只保留白名单内 Skill
  return listSkillPackages(db, scope)
    .filter((item) => item.enabled && (!allowedNames || allowedNames.length === 0 || allowedNames.includes(item.name)))
    .map((item) => `${item.name}：${item.description}`)
}