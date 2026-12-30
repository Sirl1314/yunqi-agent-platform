/**
 * 阶段 19A 工作区检索与网页抓取工具单元测试：
 * - glob 模式、html 文本清洗、私网地址识别等纯函数；
 * - file_glob / file_grep 工作区检索、受保护路径跳过、越界拒绝与 include/literal 过滤；
 * - web_fetch SSRF 防护、重定向跟随、文本清洗、截断与不支持内容类型拒绝。
 * 仅使用本地临时目录、内存 SQLite 与注入的假 fetch/DNS，不访问真实网络、不调用模型。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'

// 从测试构建目录加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { SCHEMA_SQL } = require(`${buildRoot}/main/local-db/schema.js`)
const { WorkspaceSandbox } = require(`${buildRoot}/main/agent/workspace/sandbox.js`)
const {
  createSearchTools,
  globToRegExp,
  decodeHtmlEntities,
  htmlToReadableText,
  isPrivateIpAddress
} = require(`${buildRoot}/main/agent/tools/search-tools.js`)
const { createLocalTools } = require(`${buildRoot}/main/agent/tools/local-tools.js`)
const { DefaultPermissionGate } = require(`${buildRoot}/main/agent/permission-gate.js`)
const { isToolAllowedInMode } = require(`${buildRoot}/main/agent/agent-mode.js`)

/** 创建临时工作区与内存数据库沙盒，返回工具与清理函数。 */
function createEnv() {
  // 临时根目录
  const base = mkdtempSync(join(tmpdir(), 'yunqi-search-'))
  // 工作区目录
  const workspace = join(base, 'workspace')
  // 工作区外目录
  const outside = join(base, 'outside')
  // 创建工作区与外部目录
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(join(workspace, 'docs'), { recursive: true })
  mkdirSync(join(workspace, 'node_modules', 'pkg'), { recursive: true })
  mkdirSync(join(workspace, 'dist'), { recursive: true })
  mkdirSync(join(workspace, '.git'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  // 写入测试文件
  writeFileSync(
    join(workspace, 'src', 'a.ts'),
    ['const hello = 1', '// TODO 修复搜索', 'const world = 2', 'export { hello, world }'].join('\n'),
    'utf8'
  )
  // JavaScript 文件用于 include 过滤测试
  writeFileSync(join(workspace, 'src', 'b.js'), 'TODO in js\n', 'utf8')
  // Markdown 文件
  writeFileSync(join(workspace, 'docs', 'readme.md'), '# 文档\nHello world\nTODO: 中文说明\n', 'utf8')
  // 受保护的环境变量文件，不应出现在检索结果中
  writeFileSync(join(workspace, '.env'), 'SECRET_TOKEN=TODO-hidden\n', 'utf8')
  // 依赖目录文件应被跳过
  writeFileSync(join(workspace, 'node_modules', 'pkg', 'x.ts'), '// TODO dependency\n', 'utf8')
  // 构建目录文件应被跳过
  writeFileSync(join(workspace, 'dist', 'out.ts'), '// TODO dist\n', 'utf8')
  // 版本控制目录应被跳过
  writeFileSync(join(workspace, '.git', 'config'), '[core]\n', 'utf8')
  // 外部文件用于越界测试
  writeFileSync(join(outside, 'secret.txt'), 'outside TODO\n', 'utf8')
  // 内存数据库
  const db = new DatabaseSync(':memory:')
  // 初始化 schema
  db.exec(SCHEMA_SQL)
  // 工作区沙盒
  const sandbox = new WorkspaceSandbox({
    db,
    scope: { tenantId: 'tenant-search', userId: 'user-search', conversationId: 'conv-search' },
    root: workspace
  })
  // 把工具列表转为名称表
  const tools = new Map(createSearchTools({ sandbox }).map((tool) => [tool.name, tool]))
  // 清理函数
  const cleanup = () => {
    // 关闭数据库
    try {
      db.close()
    } catch {
      // 已关闭忽略
    }
    // 删除临时目录
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
  // 返回环境对象
  return { base, workspace, outside, sandbox, tools, cleanup }
}

test('阶段19A 纯函数：glob 转换、HTML 实体与清洗、私网地址识别', () => {
  // 双星号可匹配根文件与多层目录
  const tsMatcher = globToRegExp('**/*.ts')
  // 根目录文件匹配
  assert.equal(tsMatcher.test('a.ts'), true)
  // 多层目录文件匹配
  assert.equal(tsMatcher.test('src/nested/a.ts'), true)
  // 非 ts 文件不匹配
  assert.equal(tsMatcher.test('src/a.js'), false)
  // 单星号不跨目录
  const topMatcher = globToRegExp('*.md')
  // 根目录匹配
  assert.equal(topMatcher.test('readme.md'), true)
  // 子目录不匹配
  assert.equal(topMatcher.test('docs/readme.md'), false)
  // 花括号分支匹配
  const braceMatcher = globToRegExp('**/*.{ts,tsx}')
  // ts 命中
  assert.equal(braceMatcher.test('src/a.ts'), true)
  // tsx 命中
  assert.equal(braceMatcher.test('src/a.tsx'), true)
  // js 不命中
  assert.equal(braceMatcher.test('src/a.js'), false)
  // 空模式抛错
  assert.throws(() => globToRegExp(''))
  // HTML 实体解码（命名与数字）
  assert.equal(decodeHtmlEntities('A &amp; B &lt;C&gt; &#39;x&#x4e2d;'), `A & B <C> 'x中`)
  // HTML 清洗：移除脚本样式并把块级标签转行
  const readable = htmlToReadableText(
    '<html><head><title>标题</title><style>.a{color:red}</style></head><body><h1>主标题</h1><p>第一段 &amp; 内容</p><script>alert(1)</script></body></html>'
  )
  // 不含脚本与样式
  assert.equal(readable.includes('alert'), false)
  assert.equal(readable.includes('color:red'), false)
  // 保留正文并解码实体
  assert.equal(readable.includes('主标题'), true)
  assert.equal(readable.includes('第一段 & 内容'), true)
  // 私网与保留地址识别
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    // 必须判定为私网或保留地址
    assert.equal(isPrivateIpAddress(address), true, `${address} 应被识别为内网/保留地址`)
  }
  // 公网地址不误判
  for (const address of ['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111']) {
    // 必须判定为公网地址
    assert.equal(isPrivateIpAddress(address), false, `${address} 应判定为公网地址`)
  }
})

test('阶段19A file_glob 与 file_grep：工作区限定、受保护路径跳过与过滤能力', async () => {
  // 准备测试环境
  const env = createEnv()
  try {
    // 本地工具包含新工具
    const names = createLocalTools({ sandbox: env.sandbox }).map((tool) => tool.name)
    // 三个新增工具全部注册
    for (const name of ['file_glob', 'file_grep', 'web_fetch']) assert.equal(names.includes(name), true)
    // 取得工具
    const globTool = env.tools.get('file_glob')
    const grepTool = env.tools.get('file_grep')
    // glob 查找全部 ts 文件
    const globResult = await globTool.execute({ pattern: '**/*.ts' }, { callId: 'glob-1', signal: new AbortController().signal })
    // 必须成功
    assert.equal(globResult.ok, true)
    // 只命中 src/a.ts（node_modules 与 dist 跳过）
    assert.deepEqual(globResult.data.files.map((item) => item.path), ['src/a.ts'])
    // 检索 TODO 内容
    const grepResult = await grepTool.execute({ pattern: 'TODO' }, { callId: 'grep-1', signal: new AbortController().signal })
    // 必须成功
    assert.equal(grepResult.ok, true)
    // 命中 src/a.ts、src/b.js、docs/readme.md，跳过 .env/node_modules/dist
    assert.deepEqual(
      grepResult.data.matches.map((item) => item.path),
      ['docs/readme.md', 'src/a.ts', 'src/b.js']
    )
    // 行号校验
    const readmeMatch = grepResult.data.matches.find((item) => item.path === 'docs/readme.md')
    // TODO 位于第 3 行
    assert.equal(readmeMatch.line, 3)
    // include 仅保留 ts 文件
    const includeResult = await grepTool.execute(
      { pattern: 'TODO', include: '*.ts' },
      { callId: 'grep-2', signal: new AbortController().signal }
    )
    // 只命中 src/a.ts
    assert.deepEqual(includeResult.data.matches.map((item) => item.path), ['src/a.ts'])
    // literal + 忽略大小写搜索
    const literalResult = await grepTool.execute(
      { pattern: 'HELLO WORLD', literal: true, case_sensitive: false },
      { callId: 'grep-3', signal: new AbortController().signal }
    )
    // 命中 docs/readme.md 第 2 行
    assert.equal(literalResult.data.matches.length, 1)
    assert.equal(literalResult.data.matches[0].path, 'docs/readme.md')
    assert.equal(literalResult.data.matches[0].line, 2)
    // 正则语法错误给出可读提示
    const badRegex = await grepTool.execute({ pattern: '(' }, { callId: 'grep-4', signal: new AbortController().signal })
    // 必须失败
    assert.equal(badRegex.ok, false)
    assert.equal(String(badRegex.error).includes('正则表达式不合法'), true)
    // 上下文行返回
    const contextResult = await grepTool.execute(
      { pattern: 'TODO 修复搜索', path: 'src/a.ts', context_lines: 1 },
      { callId: 'grep-5', signal: new AbortController().signal }
    )
    // 命中一行且带前后上下文
    assert.equal(contextResult.data.matches.length, 1)
    assert.deepEqual(contextResult.data.matches[0].before, ['const hello = 1'])
    assert.deepEqual(contextResult.data.matches[0].after, ['const world = 2'])
    // 越界目录未授权必须拒绝
    const outsideGlob = await globTool.execute({ pattern: '**/*', path: env.outside }, { callId: 'glob-out', signal: new AbortController().signal })
    // 返回失败
    assert.equal(outsideGlob.ok, false)
    assert.equal(String(outsideGlob.error).includes('超出工作区且未获得授权'), true)
    // 显式访问受保护 .env 必须拒绝
    const protectedGrep = await grepTool.execute({ pattern: 'TODO', path: '.env' }, { callId: 'grep-env', signal: new AbortController().signal })
    // 返回失败
    assert.equal(protectedGrep.ok, false)
  } finally {
    // 清理临时环境
    env.cleanup()
  }
})

test('阶段19A web_fetch：SSRF 防护、重定向、文本清洗与截断', async () => {
  // 准备测试环境
  const env = createEnv()
  try {
    // 记录假 fetch 调用次数
    let fetchCalls = 0
    // 假 fetch 实现：按 URL 返回重定向或 HTML
    const fakeFetch = async (input) => {
      // 调用次数加一
      fetchCalls += 1
      // 目标 URL
      const url = String(input)
      // 首次请求返回重定向
      if (url === 'https://public.example/start') {
        // 302 重定向到最终页
        return new Response('', { status: 302, headers: { location: '/final' } })
      }
      // 图片类型用于验证不支持内容拒绝
      if (url === 'https://public.example/image') {
        // 二进制类型响应
        return new Response('binary', { status: 200, headers: { 'content-type': 'image/png' } })
      }
      // 未声明 charset 的 GBK 页面：用于验证 web_fetch 能按 meta 正确解码中文
      if (url === 'https://public.example/gbk') {
        // 拼接 GBK 字节：「中文」= D6 D0 CE C4
        const gbkBytes = new Uint8Array([
          ...Buffer.from('<html><head><meta charset="gbk"><title>', 'ascii'),
          0xd6, 0xd0, 0xce, 0xc4,
          ...Buffer.from('</title></head><body>ok</body></html>', 'ascii')
        ])
        // 返回响应头不带 charset 的响应，迫使解码逻辑依赖 meta 嗅探
        return new Response(gbkBytes, { status: 200, headers: { 'content-type': 'text/html' } })
      }
      // 默认返回 HTML 页面
      return new Response(
        '<html><head><title>测试页面</title><style>.hidden{display:none}</style></head><body><h1>标题</h1><p>正文内容 &amp; 说明</p><script>evil()</script></body></html>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }
      )
    }
    // 假 DNS：公网域名返回公网地址，内网域名返回私网地址
    const fakeLookup = async (hostname) => {
      // 内网域名解析到私网
      if (hostname === 'internal.example') return ['192.168.1.20']
      // 其他域名返回公网地址
      return ['93.184.216.34']
    }
    // 创建带注入依赖的工具
    const webFetchTool = new Map(
      createSearchTools({ sandbox: env.sandbox, webFetchDeps: { fetchImpl: fakeFetch, lookupHost: fakeLookup } }).map((tool) => [tool.name, tool])
    ).get('web_fetch')
    // 构造上下文
    const context = { callId: 'fetch-1', signal: new AbortController().signal }
    // 本机回环地址必须拒绝且不发起 fetch
    const loopback = await webFetchTool.execute({ url: 'http://127.0.0.1:8080/admin' }, context)
    // 返回失败
    assert.equal(loopback.ok, false)
    assert.equal(fetchCalls, 0)
    // localhost 域名拒绝
    const localhost = await webFetchTool.execute({ url: 'http://localhost/test' }, context)
    // 返回失败
    assert.equal(localhost.ok, false)
    // 云元数据地址拒绝
    const metadata = await webFetchTool.execute({ url: 'http://169.254.169.254/latest/meta-data/' }, context)
    // 返回失败
    assert.equal(metadata.ok, false)
    // IPv6 回环地址拒绝
    const ipv6Loopback = await webFetchTool.execute({ url: 'http://[::1]/' }, context)
    // 返回失败
    assert.equal(ipv6Loopback.ok, false)
    // 非 HTTP 协议拒绝
    const ftp = await webFetchTool.execute({ url: 'ftp://public.example/file' }, context)
    // 返回失败
    assert.equal(ftp.ok, false)
    // 解析到内网的域名拒绝
    const internal = await webFetchTool.execute({ url: 'https://internal.example/data' }, context)
    // 返回失败
    assert.equal(internal.ok, false)
    // 全为拒绝场景，fetch 不应被调用
    assert.equal(fetchCalls, 0)
    // 正常抓取并跟随重定向
    const success = await webFetchTool.execute({ url: 'https://public.example/start' }, context)
    // 必须成功
    assert.equal(success.ok, true)
    // 最终 URL 指向 /final
    assert.equal(success.data.url, 'https://public.example/final')
    // 记录一次重定向
    assert.equal(success.data.redirects, 1)
    // 提取页面标题
    assert.equal(success.data.title, '测试页面')
    // 正文已清洗
    assert.equal(success.data.content.includes('正文内容 & 说明'), true)
    assert.equal(success.data.content.includes('evil'), false)
    assert.equal(success.data.content.includes('display:none'), false)
    // 不支持的图片类型拒绝
    const image = await webFetchTool.execute({ url: 'https://public.example/image' }, context)
    // 返回失败
    assert.equal(image.ok, false)
    assert.equal(String(image.error).includes('不支持的内容类型'), true)
    // 字符截断
    const limited = await webFetchTool.execute({ url: 'https://public.example/plain', max_chars: 500 }, context)
    // 成功且正文长度不超过 500
    assert.equal(limited.ok, true)
    assert.ok(limited.data.content.length <= 500)
    // HTML 原样格式
    const htmlResult = await webFetchTool.execute({ url: 'https://public.example/plain', format: 'html' }, context)
    // 返回原始 HTML 且包含 script 标签
    assert.equal(htmlResult.ok, true)
    assert.equal(htmlResult.data.content.includes('<script>evil()</script>'), true)
    // GBK 网页按 meta 声明解码，中文不能乱码
    const gbkResult = await webFetchTool.execute({ url: 'https://public.example/gbk', format: 'html' }, context)
    // 抓取成功且中文正常
    assert.equal(gbkResult.ok, true)
    assert.equal(gbkResult.data.content.includes('中文'), true)
    assert.equal(gbkResult.data.encoding, 'gb18030')
  } finally {
    // 清理临时环境
    env.cleanup()
  }
})

test('阶段19A 权限门控与模式：工作区检索按需放行、越界授权、web_fetch 需确认且规划模式可用', async () => {
  // 准备测试环境
  const env = createEnv()
  try {
    // 取得本地工具
    const tools = new Map(createLocalTools({ sandbox: env.sandbox }).map((tool) => [tool.name, tool]))
    // 按需确认权限门控
    const gate = new DefaultPermissionGate({ sandbox: env.sandbox, mode: 'on_demand', rules: [] })
    // 工作区内 file_glob 只读自动放行
    const globDecision = await gate.check(tools.get('file_glob'), { pattern: '**/*.ts' }, 'gate-glob')
    // 不需要确认
    assert.equal(globDecision.allowed, true)
    assert.equal(globDecision.requiresConfirmation, false)
    // 工作区内 file_grep 只读自动放行
    const grepDecision = await gate.check(tools.get('file_grep'), { pattern: 'TODO', path: 'src' }, 'gate-grep')
    // 不需要确认
    assert.equal(grepDecision.allowed, true)
    assert.equal(grepDecision.requiresConfirmation, false)
    // 越界路径触发工作区授权
    const outsideDecision = await gate.check(tools.get('file_grep'), { pattern: 'TODO', path: env.outside }, 'gate-out')
    // 需要工作区授权
    assert.equal(outsideDecision.allowed, true)
    assert.equal(outsideDecision.requiresConfirmation, true)
    assert.equal(outsideDecision.kind, 'workspace')
    // web_fetch 访问外部网络按需模式下需要确认
    const fetchDecision = await gate.check(tools.get('web_fetch'), { url: 'https://public.example/a' }, 'gate-fetch')
    // 需要普通工具确认
    assert.equal(fetchDecision.allowed, true)
    assert.equal(fetchDecision.requiresConfirmation, true)
    assert.equal(fetchDecision.kind, 'tool')
    assert.equal(String(fetchDecision.reason).includes('外部网络'), true)
    // 规划模式允许三个只读工具
    assert.equal(isToolAllowedInMode(tools.get('file_glob'), 'plan'), true)
    assert.equal(isToolAllowedInMode(tools.get('file_grep'), 'plan'), true)
    assert.equal(isToolAllowedInMode(tools.get('web_fetch'), 'plan'), true)
    // 问答模式仍不暴露任何工具
    assert.equal(isToolAllowedInMode(tools.get('file_glob'), 'ask'), false)
  } finally {
    // 清理临时环境
    env.cleanup()
  }
})