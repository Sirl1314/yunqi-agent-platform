#!/usr/bin/env node
/**
 * 阶段 30：桌面端 Windows 打包脚本。
 * 作用：把云端地址与更新源地址注入构建，再生成 NSIS 安装包、blockmap 与 latest.yml 更新清单。
 * 用法（在 desktop 目录）：corepack pnpm package:win
 * 常用环境变量：
 *   YUNQI_CLOUD_BASE_URL   云端 API 根地址（默认 http://localhost:8000/api/v1）
 *   YUNQI_UPDATE_FEED_URL  更新源地址（默认取云端同源 <origin>/updates/desktop/win）
 * 更新源默认支持 HTTP/HTTPS（单机公网 IP 无域名内测部署可直接用 HTTP，安装包完整性由 latest.yml sha512 校验）
 * 产物目录：desktop/release/（yunqi-setup-<版本>.exe、.blockmap、latest.yml）
 * 阶段 32 加固：构建后校验主进程 bundle 与 app.asar 确实写入了本次地址，防止漏注入回落到 localhost
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 当前脚本所在目录（scripts/）
const scriptDir = dirname(fileURLToPath(import.meta.url))
// 仓库根目录
const repoRoot = resolve(scriptDir, '..')
// 桌面端工程目录
const desktopDir = join(repoRoot, 'desktop')
// 输出目录
const releaseDir = join(desktopDir, 'release')

/** 从云端 API 根地址推导更新源地址（与主进程 cloud-config 规则一致）。 */
function deriveFeedUrl(cloudBase) {
  // 只取源站再拼更新目录
  try {
    return `${new URL(cloudBase).origin}/updates/desktop/win`
  } catch {
    // 地址非法返回空串，由后续校验拦截
    return ''
  }
}

// 云端 API 根地址：环境变量优先，默认本地开发地址
const cloudBase = String(process.env.YUNQI_CLOUD_BASE_URL || 'http://localhost:8000/api/v1').trim()
// 更新源地址：显式配置优先，否则与云端同源推导
const feedUrl = String(process.env.YUNQI_UPDATE_FEED_URL || deriveFeedUrl(cloudBase)).trim()
// 校验更新源必须是合法 http/https 地址
if (!/^https?:\/\//i.test(feedUrl)) {
  // 地址非法直接退出，避免打出不能更新的安装包
  console.error(`[package] 更新源地址非法：${feedUrl || '(空)'}`)
  process.exit(1)
}

// 组装子进程环境：同时注入运行时变量与构建时 MAIN_VITE_ 变量
const env = {
  ...process.env,
  // 运行时环境变量（本地直接启动 out 产物时也生效）
  YUNQI_CLOUD_BASE_URL: cloudBase,
  YUNQI_UPDATE_FEED_URL: feedUrl,
  // 构建时环境变量（electron-vite 会写入主进程 bundle）
  MAIN_VITE_CLOUD_BASE_URL: cloudBase,
  MAIN_VITE_UPDATE_FEED_URL: feedUrl
}

/** 在 desktop 目录执行一条命令，失败则透传退出码结束脚本。 */
function run(command, args) {
  // 同步执行并继承终端输出，方便看到构建进度
  const result = spawnSync(command, args, { cwd: desktopDir, env, stdio: 'inherit', shell: true })
  // 启动失败（例如找不到 corepack）直接退出
  if (result.error) {
    console.error(`[package] 无法执行 ${command}：${result.error.message}`)
    process.exit(1)
  }
  // 非零退出码立即结束
  if (result.status !== 0) process.exit(result.status ?? 1)
}

// 打印本次打包使用的地址，便于确认没有打错服务器
console.log(`[package] 云端接口：${cloudBase}`)
console.log(`[package] 更新源：  ${feedUrl}${/^http:\/\//i.test(feedUrl) ? '（HTTP 内测更新源）' : ''}`)

/**
 * 校验构建后的主进程 bundle 已写入本次配置的云端接口地址、更新源地址。
 * 防止打包环境漏传 MAIN_VITE_* 时静默产出回落到 localhost 的安装包（阶段 32 0.1.2 踩坑）。
 */
function verifyBuiltMainBundle() {
  // 主进程构建产物路径（electron-vite 输出目录）
  const mainBundle = join(desktopDir, 'out', 'main', 'index.js')
  // 产物缺失说明构建步骤没有正常完成
  if (!existsSync(mainBundle)) {
    // 报错并中止打包
    console.error(`[package] 未找到主进程构建产物：${mainBundle}`)
    // 非零退出，阻止后续 electron-builder 打包
    process.exit(1)
  }
  // 按 UTF-8 读取构建后的主进程脚本
  const code = readFileSync(mainBundle, 'utf-8')
  // 云端接口地址必须字面出现在 bundle 中（未注入时会被替换成 undefined 导致运行期回落 localhost）
  if (!code.includes(cloudBase)) {
    // 提示实际缺失的地址
    console.error(`[package] 构建产物未写入云端接口地址：${cloudBase}`)
    // 中止打包
    process.exit(1)
  }
  // 更新源地址必须字面出现在 bundle 中
  if (!code.includes(feedUrl)) {
    // 提示实际缺失的地址
    console.error(`[package] 构建产物未写入更新源地址：${feedUrl}`)
    // 中止打包
    process.exit(1)
  }
}

/**
 * 校验最终打进安装包的 app.asar 与本次构建配置一致，避免安装包与构建产物错配。
 */
function verifyPackagedAsar() {
  // win-unpacked 里的 asar 就是安装包内实际携带的应用代码
  const asarPath = join(releaseDir, 'win-unpacked', 'resources', 'app.asar')
  // asar 缺失说明 electron-builder 没有产出完整目录
  if (!existsSync(asarPath)) {
    // 报错并中止
    console.error(`[package] 未找到打包产物：${asarPath}`)
    // 非零退出
    process.exit(1)
  }
  // 二进制按 latin1 读取，ASCII 地址可稳定匹配且避免大文件 UTF-8 解码开销
  const asarText = readFileSync(asarPath).toString('latin1')
  // 云端接口地址必须进入安装包
  if (!asarText.includes(cloudBase)) {
    // 提示安装包缺少云端地址
    console.error(`[package] 安装包 app.asar 未包含云端接口地址：${cloudBase}`)
    // 中止发布流程
    process.exit(1)
  }
  // 更新源地址必须进入安装包
  if (!asarText.includes(feedUrl)) {
    // 提示安装包缺少更新源地址
    console.error(`[package] 安装包 app.asar 未包含更新源地址：${feedUrl}`)
    // 中止发布流程
    process.exit(1)
  }
  // 出现该特征说明构建时环境变量被替换成 undefined，运行期会回落 localhost
  if (asarText.includes('void 0, DEFAULT_CLOUD_BASE_URL')) {
    // 报错提示重新由打包脚本触发构建
    console.error('[package] 安装包 app.asar 检测到未注入环境变量的回退代码，请删除 out 后重新执行本脚本')
    // 中止发布流程
    process.exit(1)
  }
}

// 第一步：编译主进程 / 预加载 / 渲染层
run('corepack', ['pnpm', 'exec', 'electron-vite', 'build'])
// 第一步校验：确认构建产物真的写入了本次配置的云端与更新源地址
verifyBuiltMainBundle()
// 第二步：打包 NSIS 安装包并生成 latest.yml / blockmap（--publish never 只产本地文件，上传交给发布脚本）
run('corepack', [
  'pnpm',
  'exec',
  'electron-builder',
  '--win',
  '--config',
  'electron-builder.yml',
  '--publish',
  'never',
  `--config.publish.url=${feedUrl}`
])

// 打包完成后校验产物是否齐全
const latestYml = join(releaseDir, 'latest.yml')
// 读取版本号用于提示
const version = JSON.parse(readFileSync(join(desktopDir, 'package.json'), 'utf-8')).version
// 安装包路径
const installer = join(releaseDir, `yunqi-setup-${version}.exe`)
// 清单与安装包必须都存在
if (!existsSync(latestYml) || !existsSync(installer)) {
  // 缺产物时报错退出，避免误以为打包成功
  console.error('[package] 未找到 latest.yml 或安装包，请检查上面的 electron-builder 输出')
  process.exit(1)
}
// 第二步校验：确认安装包内 app.asar 携带的是本次配置的云端与更新源地址
verifyPackagedAsar()
// 读取更新清单内容并校验版本号与 package.json 一致，避免客户端更新判断错乱
const latestText = readFileSync(latestYml, 'utf-8')
// 版本号行必须等于当前版本（带行首行尾锚点，避免匹配到文件名里的版本）
if (!new RegExp(`^version:\\s*${version.replace(/\./g, '\\.')}\\s*$`, 'm').test(latestText)) {
  // 版本不一致时报错退出
  console.error(`[package] latest.yml 版本号与 package.json（${version}）不一致，请检查 electron-builder 产物`)
  // 非零退出
  process.exit(1)
}

// 输出产物与下一步发布提示
console.log('')
console.log(`[package] 打包完成：v${version}`)
console.log(`  安装包：${installer}`)
console.log(`  更新清单：${latestYml}`)
console.log('  下一步：node scripts/publish-desktop-update.mjs --host <服务器地址> --notes "更新说明"')