#!/usr/bin/env node
/**
 * 启用仓库内置 Git Hooks（阶段 71）。
 * 通过 git config core.hooksPath 指向 .githooks，pnpm install 时自动执行；
 * 不依赖 husky，Windows / Linux / macOS 统一走 Node 脚本实现。
 */
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 当前脚本目录（scripts/）
const scriptDir = dirname(fileURLToPath(import.meta.url))
// 仓库根目录
const repoRoot = resolve(scriptDir, '..')

// 设置仓库级 hooks 目录
const result = spawnSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: repoRoot, stdio: 'inherit' })
// 非 Git 仓库或 git 不可用时仅提示，不阻断安装
if (result.status !== 0) {
  console.warn('[install-git-hooks] 跳过：当前目录不是可用 Git 仓库')
  process.exit(0)
}
// 提示已启用（提交前只做快检，全量 typecheck / 单测 / 构建交给 CI 与 pnpm verify）
console.log('[install-git-hooks] 已启用 .githooks（提交前快检：敏感信息 / ESLint / ruff；全量校验交给 CI 与 pnpm verify）')