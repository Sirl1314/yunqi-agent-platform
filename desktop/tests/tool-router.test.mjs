/**
 * 阶段 21V-1 工具目录与确定性路由器离线测试。
 * 不调用模型、不连接 MCP，只验证分组、策略阈值、意图选择、轨迹粘滞和检索兜底。
 */
import test from 'node:test' // Node 内置测试框架
import assert from 'node:assert/strict' // Node 内置断言
import { createRequire } from 'node:module' // 从 CommonJS 编译产物加载 TS 模块

// 创建当前测试文件的 require
const require = createRequire(import.meta.url)
// 与其他 agent 测试共用 tsc 输出目录
const buildRoot = '../node_modules/.cache/agent-test-build'
// 加载工具目录构建器
const { buildToolCatalog, TOOL_SEARCH_TOOL_NAME } = require(`${buildRoot}/main/agent/tool-catalog.js`)
// 加载路由纯函数
const {
  shouldEnableToolRouting,
  routeTools,
  searchToolCatalog,
  formatToolSearchResults,
  extractRecentToolNames
} = require(`${buildRoot}/main/agent/tool-router.js`)

/** 创建测试用工具定义；execute 不会被路由器调用。 */
function tool(name, description, extra = {}) {
  // 返回满足 ToolDefinition 结构的最小对象
  return {
    name, // 暴露给模型的工具名
    description, // 工具描述
    source: extra.source ?? 'local', // 来源默认内置工具
    inputSchema: { type: 'object', properties: {} }, // 最小 JSON Schema
    execute: async () => ({ ok: true }), // 路由测试不执行工具
    ...extra // 允许覆盖 serverId/originalName 等字段
  }
}

/** 构造覆盖主要工具组的 90+ 工具目录，模拟真实桌面端 schema 膨胀。 */
function buildLargeCatalog() {
  // 固定的代表性工具
  const fixed = [
    tool(TOOL_SEARCH_TOOL_NAME, '按需检索并加载延迟工具'), // 元工具
    tool('web_search', '联网搜索网页信息'), // 搜索
    tool('mcp__srv__tavily_search', '联网搜索 Tavily results', { source: 'mcp', serverId: 'srv', originalName: 'tavily_search' }), // MCP 搜索
    tool('browser_open', '打开网页并返回页面状态'), // 浏览器打开
    tool('browser_snapshot', '读取当前页面可交互元素和快照'), // 浏览器快照
    tool('browser_click', '点击网页元素'), // 浏览器点击
    tool('browser_type', '在输入框填写文本'), // 浏览器输入
    tool('run_python_script', '运行 Python 脚本，可执行数学计算和数据处理'), // 计算执行
    tool('file_read', '读取工作区文件内容'), // 文件读取
    tool('housing_search_project', '查询楼盘、成交案例和房产字段', { source: 'mcp', serverId: 'house', originalName: 'housing_search_project' }), // 房产 MCP
    tool('housing_report_submit', '提交房产估价报告'), // 房产报告
    tool('memory_search', '搜索长期记忆'), // 记忆
    tool('todo_create', '创建任务待办'), // 待办
    tool('scheduled_task_manage', '管理定时任务'), // 系统管理
    tool('mcp_server_manage', '管理 MCP 服务配置') // MCP 管理
  ]
  // 补齐到 90 个其他工具，模拟大量 MCP/内置 schema
  const fillers = Array.from({ length: 75 }, (_, index) =>
    tool(`mcp__bulk__tool_${index}`, `批量第三方 MCP 工具 ${index}`, {
      source: 'mcp', // 标记 MCP 来源
      serverId: 'bulk', // 同一大 MCP 服务
      originalName: `tool_${index}` // 原始工具名
    })
  )
  // 构建目录
  return buildToolCatalog([...fixed, ...fillers])
}

// 1. 分组：内置工具、MCP 服务和搜索特例被正确识别
test('工具目录：识别浏览器、房产、系统和 MCP 分组', () => {
  // 构建目录
  const catalog = buildLargeCatalog()
  // 按名称取条目
  const byName = new Map(catalog.map((entry) => [entry.name, entry]))
  // 浏览器前缀进入 browser 组
  assert.equal(byName.get('browser_open').catalog.groupId, 'browser')
  // 房产工具进入 housing 组，即使来自 MCP
  assert.equal(byName.get('housing_search_project').catalog.groupId, 'housing')
  // 系统管理进入 system 组
  assert.equal(byName.get('mcp_server_manage').catalog.groupId, 'system')
  // 普通 MCP 按 serverId 独立成组
  assert.equal(byName.get('mcp__bulk__tool_0').catalog.groupId, 'mcp:bulk')
  // tool_search 默认常驻
  assert.equal(byName.get(TOOL_SEARCH_TOOL_NAME).catalog.alwaysLoad, true)
  // 浏览器打开声明快照伴随工具
  assert.ok(byName.get('browser_open').catalog.companions.includes('browser_snapshot'))
})

// 2. 策略：compact 小模型和高 schema 占比云端模型启用，少量工具不启用
test('路由策略：按模型档位、工具数量和上下文占比启用', () => {
  // 本地 compact + 90 工具启用
  assert.equal(
    shouldEnableToolRouting({
      tier: 'compact', // 本地小模型
      toolCount: 90, // 工具数超过下限
      toolSchemaTokens: 18000, // 实测约 19.6K
      contextWindowTokens: 32768 // Ollama 上下文
    }).enabled,
    true
  )
  // 工具数太少时不启用，避免增加检索往返
  assert.equal(
    shouldEnableToolRouting({ tier: 'compact', toolCount: 5, toolSchemaTokens: 1000 }).enabled,
    false
  )
  // 云端大模型 schema 占比低时不启用，保护全量工具和 prompt cache
  assert.equal(
    shouldEnableToolRouting({
      tier: 'full', // 云端模型
      toolCount: 20, // 超过最小数量
      toolSchemaTokens: 5000, // 占 1M 窗口很低
      contextWindowTokens: 1_000_000
    }).enabled,
    false
  )
  // 云端大模型 schema 占比超过 10% 时启用
  assert.equal(
    shouldEnableToolRouting({
      tier: 'full', // 云端模型
      toolCount: 120, // 大量 MCP
      toolSchemaTokens: 120_000, // 12% 上下文
      contextWindowTokens: 1_000_000
    }).enabled,
    true
  )
  // 回归：1M 大窗口下 69 个工具 / 18,327 schema tokens 占比仅 1.8%，仍须按绝对阈值启用按需路由
  const fullLargeWindow = shouldEnableToolRouting({
    tier: 'full', // 云端 long-window 模型
    toolCount: 69, // 实测会话的工具数
    toolSchemaTokens: 18327, // 实测会话的全量 schema token
    contextWindowTokens: 1_000_000 // deepseek-v4 等 1M 窗口
  })
  // 必须启用
  assert.equal(fullLargeWindow.enabled, true)
  // 原因标明绝对 schema 阈值命中
  assert.ok(fullLargeWindow.reason.startsWith('schema-absolute-'))
  // 窗口未知时，只要 schema 绝对量超阈值也应启用
  assert.equal(
    shouldEnableToolRouting({ tier: 'full', toolCount: 69, toolSchemaTokens: 18327 }).enabled,
    true
  )
  // 显式关闭优先
  assert.equal(
    shouldEnableToolRouting({ tier: 'compact', toolCount: 90, toolSchemaTokens: 1, enabled: false }).enabled,
    false
  )
})

// 3. 首轮意图：计算器问题只注入执行组和 tool_search，不注入 90 个工具
test('确定性路由：计算问题激活代码执行工具并延迟无关 MCP', () => {
  // 准备目录
  const catalog = buildLargeCatalog()
  // 执行路由
  const result = routeTools({
    entries: catalog, // 全量目录
    query: '帮我算一下 12 加 30', // 计算意图
    enabled: true, // 启用路由
    reason: 'test' // 测试原因
  })
  // 活动工具包含 Python 执行器
  assert.ok(result.activeNames.has('run_python_script'))
  // 元工具始终存在
  assert.ok(result.activeNames.has(TOOL_SEARCH_TOOL_NAME))
  // 无关浏览器工具不应首轮注入
  assert.equal(result.activeNames.has('browser_click'), false)
  // 大量 MCP filler 不应注入
  assert.equal(result.activeNames.has('mcp__bulk__tool_10'), false)
  // 活动数量受上限约束，显著小于 90
  assert.ok(result.activeTools.length <= 16, `active=${result.activeTools.length}`)
  // 延迟列表包含未激活工具
  assert.ok(result.deferredTools.length > 50)
  // 记录了 workspace 命中组
  assert.ok(result.matchedGroups.includes('workspace'))
})

// 4. 闲聊不激活业务工具，但保留 tool_search
test('确定性路由：普通闲聊不注入业务工具 schema', () => {
  // 准备目录
  const catalog = buildLargeCatalog()
  // 短问候路由
  const result = routeTools({ entries: catalog, query: '你好', enabled: true })
  // 只有 alwaysLoad 工具
  assert.deepEqual([...result.activeNames], [TOOL_SEARCH_TOOL_NAME])
  // 业务工具全部延迟
  assert.ok(result.deferredTools.some((entry) => entry.name === 'web_search'))
})

// 5. 轨迹粘滞：后续短消息保留最近浏览器工具和快照伴随工具
test('轨迹粘滞：最近调用浏览器后保留伴随快照工具', () => {
  // 准备目录
  const catalog = buildLargeCatalog()
  // 模拟点击后的继续步骤，用户没有新的明确工具关键词
  const result = routeTools({
    entries: catalog, // 目录
    query: '继续', // 短指令
    enabled: true, // 启用
    recentToolNames: ['browser_open'] // 最近打开过网页
  })
  // 最近工具保留
  assert.ok(result.activeNames.has('browser_open'))
  // 强依赖快照保留
  assert.ok(result.activeNames.has('browser_snapshot'))
  // 未使用的房产工具不注入
  assert.equal(result.activeNames.has('housing_report_submit'), false)
})

// 6. 强制工具和显式 pin 不被意图裁剪
test('固定工具：系统代搜和 tool_search 加载的工具始终保留', () => {
  // 准备目录
  const catalog = buildLargeCatalog()
  // 无明确 query，但强制搜索并 pin 一个 MCP 工具
  const result = routeTools({
    entries: catalog, // 目录
    query: '', // 系统合成步骤可无 query
    enabled: true, // 启用
    forcedToolNames: ['mcp__srv__tavily_search'], // 系统代调搜索
    pinnedToolNames: ['mcp__bulk__tool_3'] // 模型通过 tool_search 加载
  })
  // 强制工具存在
  assert.ok(result.activeNames.has('mcp__srv__tavily_search'))
  // pin 工具存在
  assert.ok(result.activeNames.has('mcp__bulk__tool_3'))
})

// 7. tool_search 检索：房产关键词返回房产工具并生成可读结果
test('工具检索：按中文能力描述找到 MCP 房产工具', () => {
  // 准备目录
  const catalog = buildLargeCatalog()
  // 检索房产楼盘
  const matches = searchToolCatalog(catalog, '查询楼盘成交案例', 5)
  // 第一名应是房产查询工具
  assert.equal(matches[0]?.entry.name, 'housing_search_project')
  // 格式化结果包含完整工具名
  const text = formatToolSearchResults(matches)
  assert.ok(text.includes('housing_search_project'))
  assert.ok(text.includes('已加载'))
})

// 8. 历史工具名提取兼容 AI SDK content blocks
test('轨迹重建：从 AI SDK 消息块提取最近工具名', () => {
  // 构造两种消息格式
  const messages = [
    { role: 'assistant', toolCalls: [{ toolName: 'browser_open' }] }, // 旧式 toolCalls
    {
      role: 'assistant', // 助手消息
      content: [{ type: 'tool-call', toolName: 'browser_click' }] // AI SDK content block
    },
    { role: 'user', content: '继续' } // 普通用户消息
  ]
  // 提取结果
  const names = extractRecentToolNames(messages)
  // 按顺序包含两个工具
  assert.deepEqual(names, ['browser_open', 'browser_click'])
})

// 9. 禁用路由时保持全量，避免开关影响现有链路
test('开关关闭：返回全部工具且不计算意图裁剪', () => {
  // 准备目录
  const catalog = buildLargeCatalog()
  // 禁用路由
  const result = routeTools({ entries: catalog, query: '计算', enabled: false })
  // 活动数量等于目录数量
  assert.equal(result.activeTools.length, catalog.length)
  // 无延迟工具
  assert.equal(result.deferredTools.length, 0)
  // 原因可追踪
  assert.equal(result.reason, 'disabled')
})
