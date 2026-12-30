#!/usr/bin/env node
/**
 * 提交前快检门禁（阶段 71 引入，阶段 73 精简）：只检查本次暂存文件，保持秒级提交体验。
 * 1) 敏感信息拦截：暂存区新增行出现私钥 / GitHub Token / 常见厂商 Key 直接拒绝；
 * 2) 前端改动：只对暂存的 TypeScript / Vue 文件执行 ESLint；
 * 3) 云端改动：只对暂存的 Python 文件执行 ruff 基础检查。
 * 全量 typecheck（tsc / vue-tsc）、离线单测、构建统一交给 GitHub Actions CI 与本地 `corepack pnpm verify`，
 * 不在 git commit 阶段对整项目跑类型检查，避免一次提交被卡十几分钟。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 当前脚本目录（scripts/）
const scriptDir = dirname(fileURLToPath(import.meta.url))
// 仓库根目录
const repoRoot = resolve(scriptDir, '..')
// Windows 下 Node 22 不允许直接 spawnSync .cmd，需要启用 shell 解析 corepack.cmd
const IS_WIN = process.platform === 'win32'
// Windows 使用 corepack.cmd 名称，类 Unix 使用 corepack
const COREPACK = IS_WIN ? 'corepack.cmd' : 'corepack'

/**
 * 执行命令并返回 { status, stdout, stderr }。
 * @param {string} command 可执行文件
 * @param {string[]} args 参数
 */
function capture(command, args) {
  // 捕获输出便于分析
  const result = spawnSync(command, args, { cwd: repoRoot, encoding: 'utf8' })
  // 返回状态与输出
  return { status: result.status ?? 1, stdout: result.stdout || '', stderr: result.stderr || '' }
}

/**
 * 在控制台执行命令，失败则退出。
 * @param {string} command 可执行文件
 * @param {string[]} args 参数
 * @param {string} cwd 执行目录，默认仓库根目录
 */
function runOrExit(command, args, cwd = repoRoot) {
  // 打印命令便于排查
  console.log(`\n[pre-commit] ${command} ${args.join(' ')}`)
  // 仅 Windows 的 .cmd / .bat 包装脚本需要 shell 解析；绝对路径 .exe 直接启动避免仓库路径含空格被 shell 拆分
  const needsShell = IS_WIN && /\.(?:cmd|bat)$/i.test(command)
  // 继承输出执行，保留自定义 shell 判定结果
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell: needsShell })
  // spawn 本身失败（命令不存在）直接退出并打印原因
  if (result.error) {
    console.error(`[pre-commit] 执行失败：${result.error.message}`)
    process.exit(1)
  }
  // 失败退出
  if (result.status !== 0) process.exit(result.status ?? 1)
}

// 获取暂存文件列表（含新增/修改/重命名）
const staged = capture('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR']).stdout
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter(Boolean)

// 没有任何暂存文件时直接通过
if (staged.length === 0) process.exit(0)

// 读取暂存区补丁，仅检查新增行
const patch = capture('git', ['diff', '--cached', '--unified=0']).stdout
// 敏感信息正则：私钥、GitHub Token、OpenAI/Anthropic/通用长密钥赋值
const secretPatterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /gh[pousr]_[A-Za-z0-9]{30,}/,
  /github_pat_[A-Za-z0-9_]{30,}/,
  /sk-(?:proj-)?[A-Za-z0-9]{32,}/,
  /AKIA[0-9A-Z]{16}/
]
// 只遍历新增行
for (const line of patch.split(/\r?\n/)) {
  // 跳过非新增行
  if (!line.startsWith('+') || line.startsWith('+++')) continue
  // 命中任一密钥特征即拒绝提交
  if (secretPatterns.some((pattern) => pattern.test(line))) {
    console.error('[pre-commit] 已拦截：暂存区新增内容疑似包含密钥/Token，请移除后再提交。')
    process.exit(1)
  }
}

// 暂存的前端源码文件（仅检查 desktop/src 与 admin-web/src）
const lintFiles = staged.filter((file) => /^(desktop|admin-web)\/src\/.*\.(ts|tsx|vue|js|mjs)$/.test(file))
// 前端改动跑 ESLint（只检查暂存文件，保持提交速度）
if (lintFiles.length > 0) {
  runOrExit(COREPACK, ['pnpm', 'exec', 'eslint', ...lintFiles])
}

// 暂存的云端 Python 文件（只检查本次改动，保持秒级）
const cloudPyChanged = staged.filter((file) => file.startsWith('cloud/') && file.endsWith('.py'))
// 云端 Python 改动执行 ruff 基础检查
if (cloudPyChanged.length > 0) {
  // 优先用 cloud/.venv 的解释器
  const venvPython = [
    join(repoRoot, 'cloud', '.venv', 'Scripts', 'python.exe'),
    join(repoRoot, 'cloud', '.venv', 'bin', 'python')
  ].find((p) => existsSync(p))
  // 相对 cloud 目录的路径
  const relFiles = cloudPyChanged.map((file) => file.slice('cloud/'.length))
  // 云端工程目录
  const cloudDir = join(repoRoot, 'cloud')
  // 根据环境选择基于 venv 或 uv 的命令，并在 cloud 目录下执行以匹配暂存文件的相对路径
  if (venvPython) runOrExit(venvPython, ['-m', 'ruff', 'check', ...relFiles], cloudDir)
  else runOrExit('uv', ['run', 'ruff', 'check', ...relFiles], cloudDir)
}

// 打印快检通过提示，并说明重检查统一交给 CI 与 pnpm verify
console.log('[pre-commit] 快检通过（敏感信息 / ESLint / ruff）；全量 typecheck、单测、构建由 CI 与 pnpm verify 负责。')
