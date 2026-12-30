#!/usr/bin/env node
/**
 * 阶段 39 修订：编译 Windows 原生沙箱助手（C# 源码 -> 单文件 exe）。
 * 作用：用 Windows 自带的 .NET Framework 4.x csc.exe 编译 WinSandboxHelper.cs 到 desktop/resources/win-sandbox/，
 * 打包时通过 electron-builder extraResources 复制到安装目录 resources/win-sandbox/。
 * 非 Windows 平台直接跳过（保持退出码 0，不阻塞跨平台构建）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 当前脚本所在目录（scripts/）
const scriptDir = dirname(fileURLToPath(import.meta.url))
// 仓库根目录
const repoRoot = resolve(scriptDir, '..')
// 桌面端目录
const desktopDir = join(repoRoot, 'desktop')
// C# 助手源码路径
const sourcePath = join(desktopDir, 'native', 'win-sandbox', 'WinSandboxHelper.cs')
// 产物目录
const outDir = join(desktopDir, 'resources', 'win-sandbox')
// 产物 exe 路径
const outPath = join(outDir, 'win-sandbox-helper.exe')

// 非 Windows 平台没有 csc.exe 且运行时不需要该助手，直接跳过
if (process.platform !== 'win32') {
  console.log('[build-win-sandbox] 非 Windows 平台，跳过原生沙箱助手编译')
  process.exit(0)
}

// 读取 Windows 目录
const winDir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows'
// 优先使用 64 位 .NET Framework 4.x 的 csc.exe
const cscCandidates = [
  join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
]
// 找到第一个存在的编译器
const csc = cscCandidates.find((item) => existsSync(item))
// 找不到时输出明确错误
if (!csc) {
  console.error('[build-win-sandbox] 未找到 .NET Framework csc.exe，无法编译 Windows 原生沙箱助手')
  process.exit(1)
}

// 确保源码存在
if (!existsSync(sourcePath)) {
  console.error(`[build-win-sandbox] 缺少源码：${sourcePath}`)
  process.exit(1)
}

// 创建产物目录
mkdirSync(outDir, { recursive: true })

// 若源码比产物新或产物不存在则重新编译
const needBuild = !existsSync(outPath) || statSync(sourcePath).mtimeMs > statSync(outPath).mtimeMs
if (!needBuild) {
  console.log('[build-win-sandbox] 助手已是最新，跳过编译')
  process.exit(0)
}

// 调用 csc 编译为 exe（x64 AnyCPU）
const result = spawnSync(csc, ['/nologo', '/optimize+', '/target:exe', `/out:${outPath}`, sourcePath], {
  windowsHide: true,
  encoding: 'utf8'
})
// 编译器未启动
if (result.error) {
  console.error(`[build-win-sandbox] 启动 csc 失败：${result.error.message}`)
  process.exit(1)
}
// 编译失败输出诊断信息
if (result.status !== 0) {
  console.error('[build-win-sandbox] 编译失败：')
  console.error(result.stdout || '')
  console.error(result.stderr || '')
  process.exit(1)
}
// 校验产物存在
if (!existsSync(outPath)) {
  console.error('[build-win-sandbox] 编译成功但未找到产物 exe')
  process.exit(1)
}
// 输出产物大小便于核对
console.log(`[build-win-sandbox] 已编译 ${outPath}（${statSync(outPath).size} 字节）`)