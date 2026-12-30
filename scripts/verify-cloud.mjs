#!/usr/bin/env node
/**
 * 云端本地/CI 统一校验脚本（阶段 71）。
 * 优先使用 cloud/.venv 里的 Python（Windows / Linux 路径自适应），不存在时回退到 uv。
 * 依次执行：ruff 基础静态检查、pytest 离线全量测试（排除依赖真实服务的 e2e）。
 * 任一步骤失败立即以非零退出码结束，本地与 GitHub Actions 使用同一入口。
 */
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 当前脚本所在目录（scripts/）
const scriptDir = dirname(fileURLToPath(import.meta.url))
// 仓库根目录
const repoRoot = resolve(scriptDir, '..')
// 云端工程目录
const cloudDir = join(repoRoot, 'cloud')

/**
 * 顺序执行子命令，失败时退出。
 * @param {string} command 可执行文件
 * @param {string[]} args 参数列表
 */
function runStep(command, args) {
  // 打印即将执行的命令，便于排查 CI 日志
  console.log(`\n[verify-cloud] ${command} ${args.join(' ')}`)
  // 在 cloud 目录下继承标准输出执行
  const result = spawnSync(command, args, { cwd: cloudDir, stdio: 'inherit' })
  // spawn 本身失败（找不到可执行文件）直接退出
  if (result.error) {
    // 打印错误原因
    console.error(`[verify-cloud] 执行失败：${result.error.message}`)
    // 以失败码退出
    process.exit(1)
  }
  // 子进程返回非零退出码时终止后续步骤
  if (result.status !== 0) process.exit(result.status ?? 1)
}

// 判断是否存在本地虚拟环境解释器（Windows 与类 Unix 两套路径）
const venvPython = [
  join(cloudDir, '.venv', 'Scripts', 'python.exe'),
  join(cloudDir, '.venv', 'bin', 'python')
].find((candidate) => existsSync(candidate))

// 优先使用本地 venv，找不到则使用 uv run（CI 与 uv 开发者环境）
if (venvPython) {
  // 静态检查（规则基线见 cloud/pyproject.toml）
  runStep(venvPython, ['-m', 'ruff', 'check', '.'])
  // 离线单元测试
  runStep(venvPython, ['-m', 'pytest', 'tests', '-q', '--ignore=tests/test_e2e'])
} else {
  // 通过 uv 同步依赖并执行静态检查
  runStep('uv', ['run', 'ruff', 'check', '.'])
  // 通过 uv 执行离线单元测试
  runStep('uv', ['run', 'pytest', 'tests', '-q', '--ignore=tests/test_e2e'])
}