#!/usr/bin/env node
/**
 * 阶段 30：把本地打好的桌面端安装包发布到云端更新源（nginx 静态目录 /updates/desktop/win）。
 * 上传顺序固定为「blockmap → 安装包 → latest.yml」，保证客户端永远看不到指向未上传安装包的清单。
 * 用法：
 *   node scripts/publish-desktop-update.mjs --host <服务器IP或域名> [--user root] [--port 22]
 *        [--remote-dir /opt/yunqi/deploy/updates/desktop/win] [--identity <私钥路径>]
 *        [--notes "更新说明"] [--notes-file release-notes.md] [--rollout 20] [--dry-run]
 * 不传 --host 时只做本地校验并打印手动上传命令（适合用宝塔 / 面板上传的服务器）。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 脚本所在目录
const scriptDir = dirname(fileURLToPath(import.meta.url))
// 仓库根目录
const repoRoot = resolve(scriptDir, '..')
// 桌面端打包输出目录
const releaseDir = join(repoRoot, 'desktop', 'release')

/** 解析命令行参数：--key value 或 --flag。 */
function parseArgs(argv) {
  // 结果对象
  const args = { _: [] }
  // 按下标遍历参数
  for (let i = 0; i < argv.length; i += 1) {
    // 当前参数
    const token = argv[i]
    // 非 -- 开头按位置参数收集
    if (!token.startsWith('--')) {
      args._.push(token)
      continue
    }
    // 去掉前缀得到键名
    const key = token.slice(2)
    // 下一个参数存在且不是 -- 开头时视为值
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      args[key] = argv[i + 1]
      i += 1
    } else {
      // 否则是布尔开关
      args[key] = true
    }
  }
  // 返回解析结果
  return args
}

/** 去掉 YAML 标量两侧的引号。 */
function unquote(value) {
  // 去首尾空白
  const text = String(value ?? '').trim()
  // 双引号包裹时去引号并做最小反转义
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      return JSON.parse(text)
    } catch {
      return text.slice(1, -1)
    }
  }
  // 单引号包裹时去引号并把两个单引号还原成一个
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'")
  // 无引号原样返回
  return text
}

/** 从 electron-builder 生成的 latest.yml 里读取关键字段。 */
function parseLatestYml(content) {
  // 版本号
  const version = unquote(content.match(/^version:\s*(.+)$/m)?.[1])
  // 安装包文件名
  const path = unquote(content.match(/^path:\s*(.+)$/m)?.[1])
  // 顶层 sha512（与安装包内容一一对应）
  const sha512 = unquote(content.match(/^sha512:\s*(.+)$/m)?.[1])
  // 返回关键字段
  return { version, path, sha512 }
}

/** 计算文件 sha512 的 base64 文本，与 latest.yml 中的写法保持一致。 */
function fileSha512(filePath) {
  // 读取整个文件计算摘要（安装包体积可接受）
  return createHash('sha512').update(readFileSync(filePath)).digest('base64')
}

/** 在追加说明与灰度比例后生成待上传的清单文本。 */
function buildManifestText(content, notes, rollout) {
  // 去掉原清单末尾空行
  let text = content.replace(/\s+$/, '')
  // 有更新说明时以 YAML 块字符串追加 releaseNotes
  if (notes) {
    // 多行说明每行缩进两个空格
    const indented = notes
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n')
    // 追加 releaseNotes 字段
    text += `\nreleaseNotes: |-\n${indented}`
  }
  // 有灰度比例时追加 stagingPercentage（electron-updater 按用户 ID 百分比放量）
  if (rollout !== undefined && rollout !== null) {
    // 追加灰度字段
    text += `\nstagingPercentage: ${rollout}`
  }
  // 以换行结尾
  return `${text}\n`
}

/** 执行外部命令（ssh / scp），输出直接透传给用户（可交互输入密码或确认主机指纹）。 */
function runCommand(label, command, args, dryRun) {
  // 打印将执行的命令，便于排查
  console.log(`[publish] ${label}：${command} ${args.join(' ')}`)
  // 预演模式不真正执行
  if (dryRun) return true
  // 同步执行并继承终端
  const result = spawnSync(command, args, { stdio: 'inherit' })
  // 找不到可执行文件时给出明确提示
  if (result.error) {
    console.error(`[publish] 无法执行 ${command}：${result.error.message}`)
    console.error('[publish] Windows 可在「设置 → 可选功能」安装 OpenSSH 客户端，或按上面的提示手动上传')
    return false
  }
  // 非零退出码视为失败
  if (result.status !== 0) {
    console.error(`[publish] ${label}失败，退出码 ${result.status}`)
    return false
  }
  // 成功
  return true
}

// 解析参数
const args = parseArgs(process.argv.slice(2))
// 是否只做预演
const dryRun = Boolean(args['dry-run'])
// 发布目标服务器（不传则打印手动上传指引）
const host = args.host && args.host !== true ? String(args.host) : ''
// SSH 用户
const user = args.user && args.user !== true ? String(args.user) : 'root'
// SSH 端口
const port = args.port && args.port !== true ? String(args.port) : '22'
// 服务器上的更新目录（对应 deploy/docker-compose.yml 挂载的 deploy/updates/desktop/win）
const remoteDir = args['remote-dir'] && args['remote-dir'] !== true ? String(args['remote-dir']) : '/opt/yunqi/deploy/updates/desktop/win'
// 可选私钥路径
const identity = args.identity && args.identity !== true ? String(args.identity) : ''

// 读取更新清单
const latestYmlPath = join(releaseDir, 'latest.yml')
// 清单不存在说明还没打包
if (!existsSync(latestYmlPath)) {
  console.error(`[publish] 未找到 ${latestYmlPath}，请先执行 corepack pnpm package:win`)
  process.exit(1)
}
// 读取清单内容
const latestContent = readFileSync(latestYmlPath, 'utf-8')
// 解析关键字段
const { version, path: installerName, sha512 } = parseLatestYml(latestContent)
// 校验字段齐全
if (!version || !installerName || !sha512) {
  console.error('[publish] latest.yml 缺少 version / path / sha512 字段，请重新打包')
  process.exit(1)
}
// 安装包与 blockmap 路径
const installerPath = join(releaseDir, installerName)
// blockmap 与安装包同名加后缀
const blockmapPath = `${installerPath}.blockmap`
// 安装包必须存在
if (!existsSync(installerPath)) {
  console.error(`[publish] 未找到安装包：${installerPath}`)
  process.exit(1)
}
// 差量更新依赖 blockmap，缺失时仍可全量下载但客户端差分失效，这里提前提醒
if (!existsSync(blockmapPath)) {
  console.warn('[publish] 未找到 .blockmap 文件，将只发布安装包（客户端会走全量下载）')
}
// 重新计算安装包 sha512 并与清单比对，防止上传错包
const actualSha512 = fileSha512(installerPath)
// 摘要不一致直接终止
if (actualSha512 !== sha512) {
  console.error('[publish] 安装包 sha512 与 latest.yml 不一致，已终止发布（请重新打包）')
  process.exit(1)
}

// 汇总更新说明：--notes 优先，其次 --notes-file
let notes = ''
// 命令行直接传入的说明
if (typeof args.notes === 'string') notes = args.notes
// 从文件读取说明
if (typeof args['notes-file'] === 'string' && existsSync(args['notes-file'])) {
  notes = readFileSync(args['notes-file'], 'utf-8')
}
// 去掉首尾空白
notes = notes.trim()

// 解析灰度比例：必须是 1-100 的整数
let rollout
// 传了 --rollout 才校验
if (args.rollout !== undefined && args.rollout !== true) {
  // 转成数字
  const parsed = Number(args.rollout)
  // 非法范围直接退出
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    console.error('[publish] --rollout 必须是 1-100 的整数')
    process.exit(1)
  }
  // 记录灰度比例
  rollout = parsed
}

// 生成待上传清单文本
const manifestText = buildManifestText(latestContent, notes, rollout)
// 落盘为本地临时清单（不覆盖原始 latest.yml）
const publishManifestPath = join(releaseDir, 'latest.publish.yml')
// 写入临时清单
writeFileSync(publishManifestPath, manifestText, 'utf-8')

// 打印本次发布概要
console.log(`[publish] 版本：v${version}`)
console.log(`[publish] 安装包：${installerName}（${(readFileSync(installerPath).length / 1024 / 1024).toFixed(1)} MB）`)
console.log(`[publish] 待上传文件：${existsSync(blockmapPath) ? `${installerName}.blockmap、` : ''}${installerName}、latest.yml`)
if (notes) console.log(`[publish] 更新说明：${notes.split('\n')[0].slice(0, 60)}${notes.length > 60 ? '…' : ''}`)
if (rollout) console.log(`[publish] 灰度比例：${rollout}%`)

// 未指定服务器：输出手动上传指引后结束
if (!host) {
  console.log('')
  console.log('[publish] 未指定 --host，以下文件需按顺序上传到服务器更新目录（默认 deploy/updates/desktop/win）：')
  if (existsSync(blockmapPath)) console.log(`  1. ${blockmapPath}`)
  console.log(`  2. ${installerPath}`)
  console.log(`  3. ${publishManifestPath}  →  服务器文件名改为 latest.yml`)
  console.log('  清单位于最后上传，客户端在清单出现前不会感知新版本。')
  process.exit(0)
}

// SSH 公共参数
const sshBaseArgs = ['-p', port, ...(identity ? ['-i', identity] : [])]
// SCP 公共参数（端口参数是大写 -P）
const scpBaseArgs = ['-P', port, ...(identity ? ['-i', identity] : [])]
// 远端目标前缀
const remoteTarget = `${user}@${host}:${remoteDir}`

// 第一步：确保远端更新目录存在
if (!runCommand('创建远端目录', 'ssh', [...sshBaseArgs, `${user}@${host}`, `mkdir -p '${remoteDir}'`], dryRun)) process.exit(1)
// 第二步：上传 blockmap（存在才传）
if (existsSync(blockmapPath)) {
  // 先传小文件，失败重试成本低
  if (!runCommand('上传 blockmap', 'scp', [...scpBaseArgs, blockmapPath, `${remoteTarget}/`], dryRun)) process.exit(1)
}
// 第三步：上传安装包
if (!runCommand('上传安装包', 'scp', [...scpBaseArgs, installerPath, `${remoteTarget}/`], dryRun)) process.exit(1)
// 第四步：最后上传清单（先传到临时名再原子改名，避免客户端读到半个文件）
if (!runCommand('上传更新清单', 'scp', [...scpBaseArgs, publishManifestPath, `${remoteTarget}/latest.yml.uploading`], dryRun)) {
  process.exit(1)
}
// 原子改名为 latest.yml，保证客户端读到的清单始终完整
if (!runCommand('切换最新版本清单', 'ssh', [...sshBaseArgs, `${user}@${host}`, `mv '${remoteDir}/latest.yml.uploading' '${remoteDir}/latest.yml'`], dryRun)) {
  process.exit(1)
}

// 发布完成提示
console.log('')
console.log(`[publish] 发布完成：v${version}${rollout ? `（灰度 ${rollout}%）` : ''}`)
console.log(`[publish] 客户端将在下次检查更新时发现新版本；如服务器开了 HTTPS，请确认 https://${host}/updates/desktop/win/latest.yml 可访问`)