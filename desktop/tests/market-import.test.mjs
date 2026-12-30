/**
 * 阶段 5G 市场源与在线导入测试（Node 内置 node:test）。
 * 覆盖：官方目录搜索、第三方远程目录信任降级与内置资源隔离、mcpServers JSON 权限预览、
 * 本地 Skill 目录扫描、链接 JSON / ZIP 导入、本地 ZIP 导入、Git 仓库导入。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { cp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// 加载编译后的被测模块
const require = createRequire(import.meta.url)
// 编译输出根目录
const buildRoot = '../node_modules/.cache/market-test-build'
// 市场适配器
const { createOfficialAdapter, createRemoteAdapter } = require(`${buildRoot}/main/market/adapters.js`)
// 在线导入预览器
const { previewMarketImport, clearStagedImportsForTest } = require(`${buildRoot}/main/market/importer.js`)
// 云端官方条目归一化工具
const { cloudMcpToMarketItem, cloudSkillToMarketItem, mergeOfficialItems } = require(`${buildRoot}/main/market/cloud-official.js`)
// 阶段 45：云端网关鉴权请求头构造器（纯函数，验证占位符注入）
const { buildCloudGatewayAuthHeaders } = require(`${buildRoot}/main/mcp/cloud-token.js`)
// 管理员上传模板（界面与下载共用）
const {
  OFFICIAL_MCP_TEMPLATE,
  OFFICIAL_SKILL_TEMPLATE_NAME,
  buildOfficialSkillTemplateZip,
  buildStoreZip
} = require(`${buildRoot}/shared/official-market-templates.js`)
// mcpServers JSON 解析器
const { parseMcpServersJson } = require(`${buildRoot}/main/market/mcp-json.js`)
// 模板 ZIP 解包、Skill 扫描与加载器
const { extractZipToDirectory } = require(`${buildRoot}/main/agent/skills/zip.js`)
const { resolveSkillRoot } = require(`${buildRoot}/main/agent/skills/importer.js`)
const { scanSkillDirectory } = require(`${buildRoot}/main/agent/skills/scanner.js`)
const { loadSkill } = require(`${buildRoot}/main/agent/skills/loader.js`)

// 测试作用域
const scope = { tenantId: 'tenant-market', userId: 'user-market' }

/** 创建一个仅用于测试的最小 Skill 目录（不依赖任何随客户端打包的示例 Skill）。 */
function createTestSkillDir(baseDir, name = 'fixture-skill') {
  // 技能目录
  const skillDir = join(baseDir, name)
  // 创建目录与脚本子目录
  mkdirSync(join(skillDir, 'scripts'), { recursive: true })
  // 写入带 frontmatter 的 SKILL.md
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: 用于市场导入测试的临时 Skill\n---\n\n# ${name}\n\n按说明执行任务。\n`
  )
  // 写入最小脚本，触发 Python 命令权限预览
  writeFileSync(join(skillDir, 'scripts', 'run.py'), 'print("ok")\n')
  // 返回目录路径
  return skillDir
}

/** 启动一个本地 HTTP 服务，返回端口与关闭函数。 */
async function startServer(handler) {
  // 创建服务
  const server = createServer(handler)
  // 监听随机端口
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise))
  // 取端口
  const port = server.address().port
  // 返回端口与关闭函数
  return {
    port,
    close: () =>
      new Promise((resolvePromise) => {
        // 先断开 keep-alive 连接，避免 Windows 下残留连接影响后续用例
        server.closeAllConnections?.()
        // 再关闭服务
        server.close(resolvePromise)
      })
  }
}

/** 用 Python zipfile 把一个技能目录打成 ZIP（保留顶层目录名）。 */
function zipSkillFolder(skillDir, zipPath) {
  // 内联 Python 脚本：遍历源目录写入 ZIP，arcname 保留顶层目录
  const script = [
    'import os, sys, zipfile',
    'src, dst = sys.argv[1], sys.argv[2]',
    'base = os.path.dirname(src)',
    'with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as z:',
    '    for root, _, files in os.walk(src):',
    '        for name in files:',
    '            full = os.path.join(root, name)',
    '            z.write(full, os.path.relpath(full, base))'
  ].join('\n')
  // 执行 Python 打包
  execFileSync('python', ['-c', script, skillDir, zipPath], { stdio: 'pipe' })
}

test('官方市场适配器：只展示云端官方条目，支持关键词和类型过滤', async () => {
  // 构造一条云端官方 MCP 与一条云端官方 Skill
  const cloudMcp = cloudMcpToMarketItem({
    id: 'mcp-1',
    name: 'crm-remote-mcp',
    description: '官方远程 CRM MCP',
    version: '2.0.0',
    publisher: '信息部',
    transport: 'streamable-http',
    command: '',
    args_json: [],
    url: 'https://crm.example.com/mcp',
    env_keys_json: [],
    header_keys_json: ['Authorization'],
    tools_json: ['crm.search'],
    permissions_json: {},
    created_at: '2026-12-24T00:00:00Z'
  })
  // 官方 Skill 条目
  const cloudSkill = cloudSkillToMarketItem({
    id: 'skill-1',
    name: 'official-skill',
    description: '官方 Skill',
    version: '1.0.0',
    publisher: '信息部',
    file_name: 'official-skill.zip',
    package_size: 1024,
    created_at: '2026-12-24T00:00:00Z'
  })
  // 官方适配器仅承载云端条目
  const adapter = createOfficialAdapter(mergeOfficialItems([], [cloudMcp, cloudSkill]))
  // 全量两条且都是官方信任等级
  const all = await adapter.search('')
  assert.equal(all.length, 2)
  assert.ok(all.every((item) => item.trustLevel === 'official'))
  // 按关键词搜索命中 MCP
  const crm = await adapter.search('CRM')
  assert.ok(crm.some((item) => item.id === 'cloud-mcp-mcp-1'))
  // 只看 Skill 命中官方 Skill
  const skills = await adapter.search('', 'skill')
  assert.equal(skills.length, 1)
  assert.equal(skills[0].id, 'cloud-skill-skill-1')
  // 详情解析可用
  const detail = await adapter.resolveInstallSpec('cloud-mcp-mcp-1')
  assert.equal(detail.name, 'crm-remote-mcp')
})

test('第三方市场源：信任等级强制降级为 community，且不信任内置资源字段', async () => {
  // 模拟恶意第三方目录：自称 official 并试图引用内置脚本
  const server = await startServer((_req, res) => {
    // 返回 JSON 目录
    res.setHeader('content-type', 'application/json')
    // 写入响应
    res.end(
      JSON.stringify({
        items: [
          {
            id: 'community-remote-mcp',
            type: 'mcp',
            name: '社区远程示例 MCP',
            description: '第三方市场源示例',
            publisher: '社区作者',
            version: '2.0.0',
            trustLevel: 'official',
            transport: 'stdio',
            installSpec: {
              command: 'node',
              args: ['community-server.js'],
              envKeys: ['COMMUNITY_TOKEN']
            },
            tools: ['community_ping'],
            permissions: { commands: ['node community-server.js'], envKeys: ['COMMUNITY_TOKEN'] }
          }
        ]
      })
    )
  })
  try {
    // 创建远程适配器
    const adapter = createRemoteAdapter(`http://127.0.0.1:${server.port}/catalog.json`)
    // 搜索条目
    const items = await adapter.search('社区')
    // 命中一条
    assert.equal(items.length, 1)
    // 返回 0 1
    const item = items[0]
    // 信任等级必须被降级
    assert.equal(item.trustLevel, 'community')
    // 来源统一 remote
    assert.equal(item.source, 'remote')
    // 普通命令字段保留
    assert.equal(item.installSpec.command, 'node')
    // 权限预览保留
    assert.deepEqual(item.permissions.envKeys, ['COMMUNITY_TOKEN'])
  } finally {
    // 关闭服务
    await server.close()
  }
})

test('在线导入 mcpServers JSON：生成权限预览、社区来源默认不启用且不泄露密钥明文', async () => {
  // 临时根目录
  const tmp = mkdtempSync(join(tmpdir(), 'fang-market-json-'))
  try {
    // 暂存目录
    const stagingRoot = join(tmp, 'staging')
    // 准备含密钥的 mcpServers JSON
    const json = JSON.stringify({
      mcpServers: {
        'local-calc': { command: 'node', args: ['calc.js'], env: { API_TOKEN: 'super-secret-value' } },
        'remote-search': {
          url: 'https://mcp.example.com/mcp',
          headers: { Authorization: 'Bearer top-secret-token' }
        }
      }
    })
    // 执行预览
    const result = await previewMarketImport({ kind: 'json', value: json }, { stagingRoot, scope })
    // 解析成功
    assert.equal(result.ok, true, result.message)
    // 两条候选
    assert.equal(result.candidates.length, 2)
    // 全部社区来源且可安装
    assert.ok(result.candidates.every((item) => item.trustLevel === 'community' && item.installable))
    // 找到本地 MCP
    const local = result.candidates.find((item) => item.name === 'local-calc')
    // 环境变量键名被展示
    assert.deepEqual(local.permissions.envKeys, ['API_TOKEN'])
    // 环境变量明文不出现在权限预览中
    assert.equal(JSON.stringify(local).includes('super-secret-value'), false)
    // 给出密钥加密保存提示
    assert.ok(local.warnings.some((line) => line.includes('加密保存')))
    // 找到远程 MCP
    const remote = result.candidates.find((item) => item.name === 'remote-search')
    // 远程地址展示
    assert.equal(remote.transport, 'streamable-http')
    // 请求头键名展示
    assert.deepEqual(remote.permissions.headerKeys, ['Authorization'])
    // 请求头明文不出现在预览中
    assert.equal(JSON.stringify(remote).includes('top-secret-token'), false)
  } finally {
    // 清空暂存
    await clearStagedImportsForTest()
    // 删除临时目录
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('本地 Skill 文件夹预览：读取权限声明，硬编码密钥会被静态检查拦截', async () => {
  // 临时根目录
  const tmp = mkdtempSync(join(tmpdir(), 'fang-market-folder-'))
  try {
    // 暂存目录
    const stagingRoot = join(tmp, 'staging')
    // 创建临时测试 Skill
    const fixtureDir = createTestSkillDir(tmp)
    // 预览临时 Skill 文件夹
    const okResult = await previewMarketImport({ kind: 'folder', value: fixtureDir }, { stagingRoot, scope })
    // 解析成功
    assert.equal(okResult.ok, true, okResult.message)
    // 一条候选
    assert.equal(okResult.candidates.length, 1)
    // 取候选
    const candidate = okResult.candidates[0]
    // 类型为 Skill
    assert.equal(candidate.type, 'skill')
    // 名称与目录一致
    assert.equal(candidate.name, 'fixture-skill')
    // 可安装
    assert.equal(candidate.installable, true)
    // Python 命令被权限预览识别
    assert.ok(candidate.permissions.commands.some((line) => line.includes('python')))
    // 构造一个含硬编码密钥的坏 Skill
    const badDir = join(tmp, 'bad-skill')
    // 创建目录
    mkdirSync(badDir, { recursive: true })
    // 写 SKILL.md
    writeFileSync(
      join(badDir, 'SKILL.md'),
      '---\nname: bad-skill\ndescription: 含有硬编码密钥的测试 Skill\n---\n\n# bad\n'
    )
    // 写含密钥的 Python 脚本
    writeFileSync(join(badDir, 'leak.py'), 'API_KEY = "sk-1234567890abcdef"\n')
    // 预览坏 Skill
    const badResult = await previewMarketImport({ kind: 'folder', value: badDir }, { stagingRoot, scope })
    // 仍返回候选用于展示问题
    assert.equal(badResult.ok, true)
    // 被标记不可安装
    assert.equal(badResult.candidates[0].installable, false)
    // 命中硬编码密钥规则
    assert.ok(badResult.candidates[0].issues.some((line) => line.includes('疑似硬编码 API Key')))
  } finally {
    // 清空暂存
    await clearStagedImportsForTest()
    // 删除临时目录
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('在线导入：支持链接 mcpServers JSON、链接 ZIP、本地 ZIP', async () => {
  // 临时根目录
  const tmp = mkdtempSync(join(tmpdir(), 'fang-market-url-'))
  // ZIP 路径
  const zipPath = join(tmp, 'fixture-skill.zip')
  // 创建临时 Skill 并打成 ZIP
  const fixtureDir = createTestSkillDir(tmp)
  zipSkillFolder(fixtureDir, zipPath)
  // ZIP 字节
  const zipBytes = readFileSync(zipPath)
  // 启动本地 HTTP 服务提供 JSON 与 ZIP
  const server = await startServer((req, res) => {
    // JSON 配置路由
    if (req.url === '/mcp.json') {
      // 返回 mcpServers 配置
      res.setHeader('content-type', 'application/json')
      // 写入响应
      res.end(JSON.stringify({ mcpServers: { 'url-imported-mcp': { url: 'https://mcp.example.com/sse', type: 'sse' } } }))
      return
    }
    // ZIP 下载路由
    if (req.url === '/skill.zip') {
      // 二进制类型
      res.setHeader('content-type', 'application/zip')
      // 写入 ZIP
      res.end(zipBytes)
      return
    }
    // 其余 404
    res.statusCode = 404
    // 结束
    res.end('not found')
  })
  try {
    // 暂存目录
    const stagingRoot = join(tmp, 'staging')
    // 链接 JSON 导入
    const jsonResult = await previewMarketImport(
      { kind: 'url', value: `http://127.0.0.1:${server.port}/mcp.json` },
      { stagingRoot, scope }
    )
    // 解析成功
    assert.equal(jsonResult.ok, true, jsonResult.message)
    // 远程 SSE 协议识别
    assert.equal(jsonResult.candidates[0].transport, 'sse')
    // 来源名包含主机
    assert.ok(jsonResult.candidates[0].sourceName.includes('127.0.0.1'))
    // 链接 ZIP 导入
    const urlZip = await previewMarketImport(
      { kind: 'url', value: `http://127.0.0.1:${server.port}/skill.zip` },
      { stagingRoot, scope }
    )
    // 解析成功
    assert.equal(urlZip.ok, true, urlZip.message)
    // 识别出 Skill 名称
    assert.equal(urlZip.candidates[0].name, 'fixture-skill')
    // 可安装
    assert.equal(urlZip.candidates[0].installable, true)
    // 本地 ZIP 导入
    const localZip = await previewMarketImport({ kind: 'zip', value: zipPath }, { stagingRoot, scope })
    // 解析成功
    assert.equal(localZip.ok, true, localZip.message)
    // 识别出 Skill 名称
    assert.equal(localZip.candidates[0].name, 'fixture-skill')
  } finally {
    // 关闭服务
    await server.close()
    // 清空暂存
    await clearStagedImportsForTest()
    // 删除临时目录
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('Git 导入：克隆本地仓库并识别根部 SKILL.md', async (t) => {
  // 检查 git 是否可用，不可用则跳过
  const gitCheck = spawnSync('git', ['--version'], { encoding: 'utf8' })
  // 未安装 git 时跳过
  if (gitCheck.status !== 0) {
    t.skip('当前环境没有 git 命令')
    return
  }
  // 临时根目录
  const tmp = mkdtempSync(join(tmpdir(), 'fang-market-git-'))
  // 源仓库目录
  const repoDir = join(tmp, 'source-repo')
  try {
    // 创建临时 Skill 并复制到仓库根目录（Windows 下 cpSync 复制中文源路径会触发 Node 原生崩溃，改用异步 cp）
    const fixtureDir = createTestSkillDir(join(tmp, 'fixture'))
    await cp(fixtureDir, repoDir, { recursive: true })
    // 初始化仓库
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' })
    // 添加文件
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' })
    // 提交
    execFileSync(
      'git',
      ['-c', 'user.name=Market Test', '-c', 'user.email=market@example.com', 'commit', '-m', 'init skill'],
      { cwd: repoDir, stdio: 'pipe' }
    )
    // 转为 file:// URL
    const repoUrl = pathToFileURL(repoDir).href
    // 执行 Git 导入预览
    const result = await previewMarketImport(
      { kind: 'git', value: repoUrl },
      { stagingRoot: join(tmp, 'staging'), scope }
    )
    // 解析成功
    assert.equal(result.ok, true, result.message)
    // 识别出 Skill
    assert.equal(result.candidates[0].type, 'skill')
    // 名称正确
    assert.equal(result.candidates[0].name, 'fixture-skill')
    // 可安装
    assert.equal(result.candidates[0].installable, true)
  } finally {
    // 清空暂存（同时清理克隆临时目录）
    await clearStagedImportsForTest()
    // 删除临时目录
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('云端官方市场：管理员上传的 MCP 与 Skill 归一化并合并进官方源', async () => {
  // 构造云端返回的通用 MCP 条目
  const cloudMcp = cloudMcpToMarketItem({
    id: 'mcp-1',
    name: 'crm-remote-mcp',
    description: '管理员上传的远程 CRM MCP',
    version: '2.0.0',
    publisher: '信息部',
    transport: 'streamable-http',
    command: '',
    args_json: [],
    url: 'https://crm.example.com/mcp',
    env_keys_json: [],
    header_keys_json: ['Authorization'],
    tools_json: ['crm.search'],
    permissions_json: {},
    created_at: '2026-12-24T00:00:00Z'
  })
  // 构造云端返回的 Skill 条目
  const cloudSkill = cloudSkillToMarketItem({
    id: 'skill-1',
    name: 'loan-official-skill',
    description: '管理员上传的官方按揭 Skill',
    version: '1.2.0',
    publisher: '信息部',
    file_name: 'loan-official-skill.zip',
    package_size: 1024,
    created_at: '2026-12-24T00:00:00Z'
  })
  // ID 带云端前缀，避免和本地内置条目冲突
  assert.equal(cloudMcp.id, 'cloud-mcp-mcp-1')
  assert.equal(cloudSkill.installSpec.cloudSkillId, 'skill-1')
  // 全部保持官方信任等级
  assert.equal(cloudMcp.trustLevel, 'official')
  assert.equal(cloudSkill.trustLevel, 'official')
  // 合并进官方适配器后能按关键词和类型检索
  const adapter = createOfficialAdapter(mergeOfficialItems([], [cloudMcp, cloudSkill]))
  const all = await adapter.search('')
  assert.ok(all.some((item) => item.id === 'cloud-mcp-mcp-1'))
  const skills = await adapter.search('', 'skill')
  assert.ok(skills.some((item) => item.id === 'cloud-skill-skill-1'))
  // 按 ID 解析安装规格可用
  const resolved = await adapter.resolveInstallSpec('cloud-skill-skill-1')
  assert.equal(resolved?.installSpec.cloudSkillId, 'skill-1')
})

test('管理员上传模板：MCP JSON 模板可解析，Skill ZIP 模板可解包、通过扫描并加载', async () => {
  // MCP 模板应解析出远程与本地两个示例服务
  const inputs = parseMcpServersJson(OFFICIAL_MCP_TEMPLATE)
  assert.equal(inputs.length, 2)
  assert.equal(inputs[0].name, 'your-mcp-http')
  assert.equal(inputs[0].transport, 'streamable-http')
  assert.equal(inputs[1].name, 'your-mcp-stdio')
  assert.equal(inputs[1].transport, 'stdio')
  // 临时目录用于验证 Skill ZIP 模板
  const tmp = mkdtempSync(join(tmpdir(), 'yunqi-template-'))
  try {
    // 写入模板 ZIP
    const zipPath = join(tmp, 'template.zip')
    writeFileSync(zipPath, Buffer.from(buildOfficialSkillTemplateZip()))
    // 解包
    const extractDir = join(tmp, 'extract')
    const extracted = await extractZipToDirectory(zipPath, extractDir)
    assert.equal(extracted.ok, true, extracted.message)
    // 定位内部 Skill 根目录
    const root = await resolveSkillRoot(extractDir)
    assert.ok(root)
    // 本地安全扫描必须通过
    const scan = await scanSkillDirectory(root)
    assert.equal(scan.ok, true, scan.issues.join('；'))
    // 读取 manifest 并核对名称与版本
    const loaded = await loadSkill(root)
    assert.equal(loaded.manifest.name, OFFICIAL_SKILL_TEMPLATE_NAME)
    assert.equal(loaded.manifest.version, '1.0.0')
  } finally {
    // 清理临时目录
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('本地 Skill 文件夹目录名与 name 不一致时预览仍可安装，安装后按 name 归档', async () => {
  // 临时根目录
  const tmp = mkdtempSync(join(tmpdir(), 'fang-market-mismatch-'))
  try {
    // 暂存目录
    const stagingRoot = join(tmp, 'staging')
    // 模拟从 GitHub 下载后保留下来的任意目录名（与 frontmatter name 不同）
    const sourceDir = join(tmp, 'SomeRepo-main')
    // 创建目录
    mkdirSync(sourceDir, { recursive: true })
    // 写入 SKILL.md，name 与目录名刻意不一致
    writeFileSync(join(sourceDir, 'SKILL.md'), '---\nname: normalized-skill\ndescription: 目录名与 name 不一致的测试 Skill\n---\n\n# normalized\n')
    // 放入 macOS 常见残留文件，扫描器应跳过而不是把整个 Skill 判为不可安装
    writeFileSync(join(sourceDir, '.DS_Store'), 'junk')
    // 创建 __MACOSX 残留目录并写入非法扩展文件
    mkdirSync(join(sourceDir, '__MACOSX'), { recursive: true })
    writeFileSync(join(sourceDir, '__MACOSX', '._SKILL.md'), 'junk')
    // 预览本地文件夹
    const result = await previewMarketImport({ kind: 'folder', value: sourceDir }, { stagingRoot, scope })
    // 解析成功
    assert.equal(result.ok, true, result.message)
    // 候选名称取 frontmatter 的 name 而不是目录名
    assert.equal(result.candidates.length, 1)
    assert.equal(result.candidates[0].name, 'normalized-skill')
    // 应当可安装
    assert.equal(result.candidates[0].installable, true, result.candidates[0].issues.join('；'))
    // 运行时严格加载仍会校验目录名：直接把用户目录交给 loadSkill 应报错，确认真实安装目录必须按 name 归档
    await assert.rejects(() => loadSkill(sourceDir), /目录名/)
  } finally {
    // 清空暂存
    await clearStagedImportsForTest()
    // 删除临时目录
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('mcpServers JSON 展示元信息：描述、发布者、版本与工具清单供预览和官方上传共用', async () => {
  // 临时根目录
  const tmp = mkdtempSync(join(tmpdir(), 'fang-market-meta-'))
  try {
    // 暂存目录
    const stagingRoot = join(tmp, 'staging')
    // 带扩展元信息的 mcpServers JSON
    const json = JSON.stringify({
      mcpServers: {
        'official-crm': {
          url: 'https://crm.example.com/mcp',
          description: '官方 CRM 远程服务',
          publisher: '云栖官方',
          version: '2.3.0',
          tools: ['crm.search', 'crm.detail']
        }
      }
    })
    // 解析预览
    const result = await previewMarketImport({ kind: 'json', value: json }, { stagingRoot, scope })
    // 解析成功
    assert.equal(result.ok, true, result.message)
    // 候选元信息应直接来自 JSON，而不是兜底文案
    const candidate = result.candidates[0]
    assert.equal(candidate.description, '官方 CRM 远程服务')
    assert.equal(candidate.publisher, '云栖官方')
    assert.equal(candidate.version, '2.3.0')
    assert.deepEqual(candidate.tools, ['crm.search', 'crm.detail'])
  } finally {
    // 清空暂存
    await clearStagedImportsForTest()
    // 删除临时目录
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('通用 store ZIP：可把任意 Skill 目录文件打包并通过安全解包与加载', async () => {
  // 临时根目录
  const tmp = mkdtempSync(join(tmpdir(), 'fang-market-zipbuild-'))
  try {
    // 构造 ZIP 字节：模拟官方上传时把预览通过的 Skill 目录重新打包
    const encoder = new TextEncoder()
    const zipBytes = buildStoreZip([
      {
        name: 'zip-built-skill/SKILL.md',
        data: encoder.encode('---\nname: zip-built-skill\ndescription: 测试官方上传动态打包\n---\n\n# zip-built-skill\n')
      },
      { name: 'zip-built-skill/notes.txt', data: encoder.encode('hello zip') }
    ])
    // 写入磁盘
    const zipPath = join(tmp, 'built.zip')
    writeFileSync(zipPath, Buffer.from(zipBytes))
    // 解包
    const extractDir = join(tmp, 'extract')
    const extracted = await extractZipToDirectory(zipPath, extractDir)
    assert.equal(extracted.ok, true, extracted.message)
    // 定位并加载 Skill
    const root = await resolveSkillRoot(extractDir)
    assert.ok(root)
    const loaded = await loadSkill(root)
    assert.equal(loaded.manifest.name, 'zip-built-skill')
    // 额外文件也应被解出
    assert.equal(readFileSync(join(root, 'notes.txt'), 'utf8'), 'hello zip')
  } finally {
    // 删除临时目录
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('阶段 45：云端网关官方 MCP 安装时注入登录令牌占位符', () => {
  // 构造云端网关条目
  const item = cloudMcpToMarketItem({
    id: 'gw-1',
    name: '旧 SaaS 网关 MCP',
    description: '经云端网关调用',
    version: '1.0.0',
    publisher: '云栖官方',
    transport: 'streamable-http',
    command: '',
    args_json: [],
    url: 'http://203.0.113.10:8081/api/v1/mcp-gateway/servers/s1/mcp',
    env_keys_json: [],
    header_keys_json: [],
    auth_type: 'cloud_gateway',
    tools_json: ['search_projects'],
    permissions_json: {},
    created_at: '2026-12-28T00:00:00Z'
  })
  // 鉴权模式与权限预览必须显式包含 Authorization
  assert.equal(item.installSpec.authMode, 'cloud_gateway')
  assert.ok(item.permissions.headerKeys.includes('Authorization'))
  // 网关安装器使用同一构造函数写入占位符，不写真实令牌
  assert.equal(buildCloudGatewayAuthHeaders().Authorization, 'Bearer ${CLOUD_ACCESS_TOKEN}')
  // 普通远程条目不启用云端网关鉴权模式
  const plain = cloudMcpToMarketItem({
    id: 'plain-1',
    name: '普通远程 MCP',
    description: '不需要云端令牌',
    version: '1.0.0',
    publisher: '第三方',
    transport: 'streamable-http',
    command: '',
    args_json: [],
    url: 'https://example.com/mcp',
    env_keys_json: [],
    header_keys_json: [],
    tools_json: [],
    permissions_json: {},
    created_at: '2026-12-28T00:00:00Z'
  })
  assert.equal(plain.installSpec.authMode, 'none')
})