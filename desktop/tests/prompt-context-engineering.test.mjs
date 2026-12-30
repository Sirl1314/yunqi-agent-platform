/**
 * 阶段 21S 提示词工程与上下文工程离线测试（node:test，不调用任何模型）。
 * 覆盖：模型提示词档位、分区顺序、事实查询识别与搜索工具选择、搜索输出塑形、
 * 头尾截断、结构化压缩摘要、工具 schema token 估算、本机 Ollama num_ctx 适配。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { resolvePromptModelTier, parseModelBillionParams, formatPromptSection } = require(`${buildRoot}/main/agent/prompt-registry.js`)
const {
  isFactualLookupQuery,
  isWebSearchToolName,
  findSearchToolNames,
  buildFactualSearchDirective,
  buildForcedSearchQuery,
  buildForcedSearchAnswerGuide
} = require(`${buildRoot}/main/agent/search-policy.js`)
const { buildDefaultAgentPrompt, DEFAULT_AGENT_SYSTEM_PROMPT, AGENT_CORE_RULES } = require(`${buildRoot}/main/agent/default-prompt.js`)
const { buildSystemPrompt } = require(`${buildRoot}/main/agent/prompt-builder.js`)
const {
  shapeToolOutputForModel,
  truncateToolOutput,
  compactModelMessages,
  estimateToolSchemaTokens,
  COMPACTION_SUMMARY_SYSTEM_PROMPT,
  clipTextWithHeadTail,
  buildModelCompactionSummaryInput
} = require(`${buildRoot}/main/agent/context-budget.js`)
const { wrapUntrustedContent } = require(`${buildRoot}/main/agent/security/untrusted-content.js`)
const { inferContextWindow, deriveMessageTokenBudget, isOllamaEndpoint } = require(`${buildRoot}/shared/model-context.js`)
const { buildOllamaNativePayload, createOllamaNativeFetch } = require(`${buildRoot}/main/models/ollama-native.js`)

// 1. 模型档位：本地小模型走 compact，云端大模型走 full
test('提示词模型分档：本地 3B 模型精简，云端大模型完整', () => {
  // 本地 Ollama 小模型
  assert.equal(resolvePromptModelTier({ provider: 'openai-compatible', modelId: 'qwen2.5:3b-instruct', baseUrl: 'http://127.0.0.1:11434/v1' }), 'compact')
  // 本地 8B 模型也在精简档位
  assert.equal(resolvePromptModelTier({ modelId: 'llama3.1:8b', baseUrl: 'http://localhost:11434/v1' }), 'compact')
  // 云端 DeepSeek 模型走完整档
  assert.equal(resolvePromptModelTier({ modelId: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1' }), 'full')
  // 云端 Claude 模型走完整档
  assert.equal(resolvePromptModelTier({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' }), 'full')
  // 参数量解析
  assert.equal(parseModelBillionParams('qwen2.5:3b-instruct'), 3)
  assert.equal(parseModelBillionParams('deepseek-chat'), null)
})

// 2. 默认提示词：核心规则在前，compact 明显短于 full，并保留安全与搜索规则
test('提示词分区：核心规则在最前且精简档更短', () => {
  // 组装完整与精简两档
  const full = buildDefaultAgentPrompt('full')
  const compact = buildDefaultAgentPrompt('compact')
  // 两个分区标签都存在
  assert.ok(full.startsWith('<core_rules>\n'))
  assert.ok(full.includes('<tool_and_workflow_rules>'))
  assert.ok(compact.startsWith('<core_rules>\n'))
  // 精简档显著更短
  assert.ok(compact.length < full.length * 0.75, `compact=${compact.length} full=${full.length}`)
  // 关键规则放最前
  assert.ok(full.indexOf('真实性原则') < full.indexOf('平台自管理规则'))
  assert.ok(full.indexOf('联网搜索规则') < full.indexOf('任务规划规则'))
  // 旧测试依赖的兼容入口仍保留关键安全规则
  assert.ok(DEFAULT_AGENT_SYSTEM_PROMPT.includes('外部内容安全规则'))
  assert.ok(DEFAULT_AGENT_SYSTEM_PROMPT.includes('联网搜索规则'))
  assert.ok(AGENT_CORE_RULES.includes('最新工具结果优先'))
  // 空分区不输出标签
  assert.equal(formatPromptSection('empty', '   '), '')
})

// 3. 系统提示词顺序：稳定前缀在前，动态上下文在后，时间文本兼容旧断言
test('系统提示词分层：稳定前缀在动态记忆、时间与待办之前', () => {
  // 构造带全部动态字段的上下文
  const prompt = buildSystemPrompt({
    agentSystemPrompt: '<core_rules>\n核心\n</core_rules>',
    skillSummaries: ['技能A'],
    invokedSkillBlocks: ['技能全文'],
    memoryContext: '记忆内容',
    backgroundContext: '后台结果',
    compactionContext: '早期摘要',
    timeContext: '当前时间：2026-12-25',
    todoContext: '待办：步骤一'
  })
  // 关键分区顺序
  const order = ['<core_rules>', '<available_skills>', '<invoked_skills>', '<long_term_memory>', '<background_subagents>', '<conversation_summary>', '当前时间：', '待办：']
  // 逐个确认递增出现
  for (let i = 1; i < order.length; i += 1) {
    assert.ok(prompt.indexOf(order[i - 1]) < prompt.indexOf(order[i]), `顺序错误：${order[i - 1]} 应在 ${order[i]} 前`)
  }
  // 兼容旧测试：只有基础提示词和时间时仍以纯文本拼接
  assert.equal(buildSystemPrompt({ agentSystemPrompt: '基础提示词', skillSummaries: [], timeContext: '当前时间' }), '基础提示词\n\n当前时间')
})

// 4. 事实查询识别与搜索工具识别
test('搜索策略：事实型问题触发强制搜索，内部检索工具不误判', () => {
  // 事实查询命中
  assert.equal(isFactualLookupQuery('知道华东交通大学嘛'), true)
  assert.equal(isFactualLookupQuery('华东交通大学在哪'), true)
  // 明确纠错也触发
  assert.equal(isFactualLookupQuery('华东交通大学不是在南昌嘛'), true)
  // 普通问候与创作任务不触发
  assert.equal(isFactualLookupQuery('你好'), false)
  assert.equal(isFactualLookupQuery('帮我写一个排序函数'), false)
  // 工具名识别
  assert.equal(isWebSearchToolName('web_search'), true)
  assert.equal(isWebSearchToolName('mcp__srv_6a1c2b__tavily_search'), true)
  // 阶段 21S 热修：Tavily 的抽取/爬取/地图/研究工具不是联网搜索工具，不参与首选搜索工具
  assert.equal(isWebSearchToolName('mcp__srv_6a1c2b__tavily_extract'), false)
  assert.equal(isWebSearchToolName('mcp__srv_6a1c2b__tavily_crawl'), false)
  assert.equal(isWebSearchToolName('mcp__srv_6a1c2b__tavily_map'), false)
  assert.equal(isWebSearchToolName('mcp__srv_6a1c2b__tavily_research'), false)
  // 带重名后缀的搜索工具仍可识别
  assert.equal(isWebSearchToolName('mcp__srv_6a1c2b__tavily_search_2'), true)
  assert.equal(isWebSearchToolName('memory_search'), false)
  assert.equal(isWebSearchToolName('file_grep'), false)
  // 搜索工具排序：内置 web_search 优先，非搜索类 Tavily 工具被排除
  const names = findSearchToolNames([
    { name: 'memory_search', description: '记忆检索' },
    { name: 'mcp__srv__tavily_extract', description: 'Extract content from URLs' },
    { name: 'mcp__srv__tavily_search', description: '联网搜索' },
    { name: 'web_search', description: '网页搜索' }
  ])
  assert.deepEqual(names, ['web_search', 'mcp__srv__tavily_search'])
  // 强制搜索指令包含首选工具名
  assert.ok(buildFactualSearchDirective(names).includes('`web_search`'))
})

// 4.1 阶段 21S 热修：系统代调搜索的 query 清洗与精简回答提示
test('系统代调搜索：口语问题清洗为精准 query，时效问题自动补日期', () => {
  // 固定北京时间基准，保证测试结果不随运行日期变化
  const fixedNow = new Date('2026-12-25T10:00:00+08:00')
  // 去掉“你知道/吗/？”前缀与语气词，保留核心实体
  assert.equal(buildForcedSearchQuery('你知道华东交通大学吗？', fixedNow), '华东交通大学')
  // “帮我查一下……在哪”保留事实问法
  assert.equal(buildForcedSearchQuery('帮我查一下华东交通大学在哪？', fixedNow), '华东交通大学在哪')
  // 相对时间问题自动补北京时间日期
  assert.ok(buildForcedSearchQuery('今天北京天气怎么样？', fixedNow).startsWith('2026年12月25日 '))
  // 空问题返回空串，由调用方跳过系统代搜
  assert.equal(buildForcedSearchQuery('   ', fixedNow), '')
  // 回答提示强调依据真实结果、保留链接与禁止编造
  const guide = buildForcedSearchAnswerGuide()
  assert.ok(guide.includes('系统已完成联网搜索'))
  assert.ok(guide.includes('来源链接'))
  assert.ok(guide.includes('不要编造链接'))
})

// 5. 搜索输出塑形：Tavily 大 JSON 只保留 top5 与截断片段并保留不可信边界
test('工具输出塑形：搜索 JSON 压缩为 top5 并保留不可信边界', () => {
  // 构造 10 条超长结果
  const hugeResults = Array.from({ length: 10 }, (_, index) => ({
    title: `标题${index}`,
    url: `https://example.com/${index}`,
    content: `长内容${index}`.repeat(500)
  }))
  // 原始 JSON
  const rawJson = JSON.stringify({ query: '华东交通大学', answer: '学校在南昌', results: hugeResults })
  // 按 MCP 真实包装方式加上不可信边界
  const wrapped = wrapUntrustedContent('mcp_tool_result', '联网搜索/tavily_search', rawJson, { maxChars: 30000 })
  // 模拟 MCP 外层返回
  const value = { ok: true, data: { untrusted: true, source: '联网搜索/tavily_search', content: wrapped } }
  // 执行塑形
  const shaped = shapeToolOutputForModel('mcp__srv_6a1c2b__tavily_search', value)
  // 取出塑形后的内容
  const content = shaped.data.content
  // 总长度受集中配置限制
  assert.ok(content.length <= 4500, `长度 ${content.length}`)
  // 仍带不可信边界
  assert.ok(content.includes('<untrusted_content'))
  assert.ok(content.includes('</untrusted_content>'))
  // 保留前 5 条 URL，不包含第 6 条以后
  assert.ok(content.includes('https://example.com/0'))
  assert.ok(content.includes('https://example.com/4'))
  assert.ok(!content.includes('https://example.com/5'))
  // 不再包含整页长正文
  assert.ok(!content.includes('长内容0'.repeat(100)))
  // 普通非搜索输出超长时保留开头与结尾
  const longText = `${'开'.repeat(4000)}${'尾'.repeat(2000)}`
  const truncated = truncateToolOutput(longText, 1000)
  assert.equal(typeof truncated, 'string')
  assert.ok(truncated.length <= 1000)
  assert.ok(truncated.startsWith('开'))
  assert.ok(truncated.endsWith('尾'))
  assert.ok(truncated.includes('输出已截断'))
  // 带落盘路径时的截断提示应指向工作区文件
  const spilledHint = truncateToolOutput(longText, 1000, { relativePath: '.tool-results/call-1.json' })
  assert.ok(spilledHint.includes('.tool-results/call-1.json'))
})

// 5b. 搜索输出塑形：Tavily include_images 返回的 images 字段必须保留高信号字段，不能被压缩丢掉
test('工具输出塑形：搜索 images 字段保留且整体不超集中上限', () => {
  // 构造 10 条超长结果与 12 张带标题的图片（模拟 Tavily include_images + include_image_descriptions）
  const results = Array.from({ length: 10 }, (_, index) => ({
    title: `厦门景点${index}`,
    url: `https://example.com/xiamen/${index}`,
    content: `正文${index}`.repeat(300)
  }))
  const images = Array.from({ length: 12 }, (_, index) => ({
    url: `https://img.example.com/xiamen-${index}.jpg`,
    title: `鼓浪屿风景${index}`
  }))
  // 原始 JSON（images 在 results 前，与 Tavily 返回顺序一致）
  const rawJson = JSON.stringify({ query: '鼓浪屿 日光岩 风景', answer: null, images, results })
  // 按 MCP 真实包装方式加上不可信边界
  const wrapped = wrapUntrustedContent('mcp_tool_result', '联网搜索/tavily_search', rawJson, { maxChars: 100000 })
  // 模拟 MCP 外层返回
  const value = { ok: true, data: { untrusted: true, source: '联网搜索/tavily_search', content: wrapped } }
  // 执行塑形
  const shaped = shapeToolOutputForModel('mcp__srv_6a1c2b__tavily_search', value)
  // 取出塑形后的内容
  const content = shaped.data.content
  // 总长度仍受集中配置约束
  assert.ok(content.length <= 4500, `长度 ${content.length}`)
  // 仍带不可信边界
  assert.ok(content.includes('<untrusted_content'))
  assert.ok(content.includes('</untrusted_content>'))
  // 未触发截断时内部 JSON 完整可解析
  const inner = content.match(/<untrusted_content\b[^>]*source="[^"]*"[^>]*>([\s\S]*?)<\/untrusted_content>/i)[1]
  const parsed = JSON.parse(inner)
  // images 字段保留，最多 8 条，URL 与标题都在
  assert.ok(Array.isArray(parsed.images))
  assert.equal(parsed.images.length, 8)
  assert.equal(parsed.images[0].url, 'https://img.example.com/xiamen-0.jpg')
  assert.equal(parsed.images[0].title, '鼓浪屿风景0')
  assert.equal(parsed.images[7].url, 'https://img.example.com/xiamen-7.jpg')
  // 结果仍保留 top 5，第 6 条以后被裁掉
  assert.equal(parsed.results.length, 5)
  assert.equal(parsed.results[0].url, 'https://example.com/xiamen/0')
  // 字符串数组形态的 images（不传 include_image_descriptions 时）同样保留
  const stringJson = JSON.stringify({ query: '厦门', images: ['https://img.example.com/a.jpg', 'https://img.example.com/b.jpg'], results })
  const stringWrapped = wrapUntrustedContent('mcp_tool_result', '联网搜索/tavily_search', stringJson, { maxChars: 100000 })
  const stringShaped = shapeToolOutputForModel('mcp__srv_6a1c2b__tavily_search', {
    ok: true,
    data: { untrusted: true, source: '联网搜索/tavily_search', content: stringWrapped }
  })
  const stringInner = stringShaped.data.content.match(/<untrusted_content\b[^>]*source="[^"]*"[^>]*>([\s\S]*?)<\/untrusted_content>/i)[1]
  const stringParsed = JSON.parse(stringInner)
  assert.deepEqual(stringParsed.images, [{ url: 'https://img.example.com/a.jpg' }, { url: 'https://img.example.com/b.jpg' }])
})

// 5c. P0：搜索压缩改为字段级高保真，未知高信号顶层字段保留、超长值裁剪、超预算字段名进入 _omittedFields
test('工具输出塑形：搜索未知扩展字段按预算保留并标注省略字段', () => {
  // 构造 10 条超长结果（正文需要压缩）
  const results = Array.from({ length: 10 }, (_, index) => ({
    title: `结果${index}`,
    url: `https://example.com/r/${index}`,
    content: `正文内容${index}`.repeat(400)
  }))
  // 构造 Tavily 图片、引用、视频、知识图谱与两个超长未知字段
  const payload = {
    query: '厦门 鼓浪屿 攻略',
    answer: '鼓浪屿是厦门标志性景点',
    images: [
      { url: 'https://img.example.com/1.jpg', title: '日光岩' },
      { url: 'https://img.example.com/2.jpg', title: '菽庄花园' }
    ],
    citations: [{ title: '引用1', url: 'https://cite.example.com/1' }],
    videos: [{ title: '视频1', url: 'https://video.example.com/1' }],
    knowledgeGraph: { title: '鼓浪屿', paragraphs: ['简介'] },
    overflowFieldA: '甲'.repeat(1000),
    overflowFieldB: '乙'.repeat(1000),
    overflowFieldC: '丙'.repeat(1000),
    overflowFieldD: '丁'.repeat(1000),
    results
  }
  // 按 MCP 真实包装方式加上不可信边界
  const wrapped = wrapUntrustedContent('mcp_tool_result', '联网搜索/tavily_search', JSON.stringify(payload), { maxChars: 100000 })
  // 执行塑形
  const shaped = shapeToolOutputForModel('mcp__srv_6a1c2b__tavily_search', {
    ok: true,
    data: { untrusted: true, source: '联网搜索/tavily_search', content: wrapped }
  })
  // 取出塑形后的内容
  const content = shaped.data.content
  // 总长度受集中配置限制
  assert.ok(content.length <= 4500, `长度 ${content.length}`)
  // 未触发头部截断时内部 JSON 应完整可解析
  const inner = content.match(/<untrusted_content\b[^>]*source="[^"]*"[^>]*>([\s\S]*?)<\/untrusted_content>/i)[1]
  const parsed = JSON.parse(inner)
  // 已知高信号字段 images 与 top5 结果仍保留
  assert.equal(parsed.images.length, 2)
  assert.deepEqual(parsed.results.map((row) => row.url), Array.from({ length: 5 }, (_, index) => `https://example.com/r/${index}`))
  // 未知扩展字段 citations / videos / knowledgeGraph 被保留而不是整字段丢弃
  assert.equal(parsed.citations[0].url, 'https://cite.example.com/1')
  assert.equal(parsed.videos[0].title, '视频1')
  assert.equal(parsed.knowledgeGraph.title, '鼓浪屿')
  // 超长扩展字段值被裁剪到集中上限以内（clipText 截断时会附加一个省略号，最多 maxChars+1 字符）
  assert.ok(typeof parsed.overflowFieldA === 'string' && parsed.overflowFieldA.length <= 301 && parsed.overflowFieldA.endsWith('…'))
  // 超出扩展字段总预算的字段只保留字段名，进入 _omittedFields（前部字段保留、后部字段省略）
  assert.ok(Array.isArray(parsed._omittedFields) && parsed._omittedFields.length > 0, JSON.stringify(parsed._omittedFields))
  assert.ok(parsed._omittedFields.every((name) => name.startsWith('overflowField')))
  // 后面的字段因预算耗尽不再保留字段值
  assert.equal(parsed.overflowFieldD, undefined)
})

// 5d. 修复：主循环模型压缩——compactModelMessages 返回 droppedMessages，并生成保留工具调用/结果与数据文件路径的模型摘要输入
test('运行中模型压缩输入：保留被裁早期消息原文、工具调用与 .agent-data 路径', () => {
  // 构造早期长对话 + 模型消息格式的工具调用/结果（AI SDK 结构）
  const messages = [
    { role: 'user', content: `帮我整理全部房源成交记录并导出报告，目标文件 .agent-data/rows-1.json。${'早期长需求说明'.repeat(900)}` },
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', toolName: 'file_write', input: { path: 'report.md' } },
        { type: 'tool-result', toolName: 'file_write', output: { type: 'text', value: '已写入 report.md；完整数据 .agent-data/rows-1.json' } }
      ]
    },
    { role: 'assistant', content: '已生成报告，等待下一步指示。' },
    { role: 'user', content: '当前保留的最新问题' }
  ]
  // 小预算触发摘要压缩，至少保留最近 2 条
  const result = compactModelMessages(messages, { maxTokens: 1000, minKeepMessages: 2 })
  // 必须发生摘要压缩
  assert.equal(result.compacted, true)
  // 修复：结果应暴露被裁掉的原始模型消息
  assert.ok(Array.isArray(result.droppedMessages) && result.droppedMessages.length > 0)
  // 用模型消息版输入构造器拼摘要输入，并带上旧摘要
  const input = buildModelCompactionSummaryInput('旧摘要：用户偏好表格输出', result.droppedMessages)
  // 旧摘要被保留用于增量合并
  assert.ok(input.includes('旧摘要：用户偏好表格输出'))
  // 用户目标和数据文件路径保留
  assert.ok(input.includes('.agent-data/rows-1.json'))
  // 工具调用/结果消息单独作为被裁消息时也能转成可读工具描述并保留数据路径
  const toolInput = buildModelCompactionSummaryInput('', [messages[1]])
  assert.ok(toolInput.includes('调用工具 file_write'))
  assert.ok(toolInput.includes('工具 file_write 返回'))
  assert.ok(toolInput.includes('.agent-data/rows-1.json'))
})

test('大规模宽表工具结果：预算内原样透传，超预算无损转列式表格，再超预算完整摘要+文件引用', () => {
  // 模拟房产估值包：两个大数组与关键预计算标量字段
  const packet = {
    ok: true,
    data: {
      project: { name: '新世界四季御园', district: '罗湖区' },
      _sold_cases: Array.from({ length: 603 }, (_, i) => ({
        id: i,
        dealPrice: 45000 + i,
        remark: 'x'.repeat(40)
      })),
      _precomputed: { anchor: 51234.5, confidence: 0.82 },
      _listed_cases: Array.from({ length: 100 }, (_, i) => ({ id: i, asking: 52000 + i }))
    }
  }
  // 原始结果超过旧的 8000 字符硬上限
  assert.ok(JSON.stringify(packet).length > 8000)
  // 1M 大窗口模型：token 预算充足，完整原样透传（只附加数据文件引用，不压缩数组、不丢字段）
  const fullShaped = shapeToolOutputForModel('mcp__x__get_valuation_packet', packet, false, {
    relativePath: '.agent-data/call-9.json',
    contextTokenBudget: 800000
  })
  // 仍是对象
  assert.equal(typeof fullShaped, 'object')
  // 603 条成交数组完整保留
  assert.equal(fullShaped.data._sold_cases.length, 603)
  // 100 条挂牌数组完整保留
  assert.equal(fullShaped.data._listed_cases.length, 100)
  // 关键预计算字段保留
  assert.equal(fullShaped.data._precomputed.anchor, 51234.5)
  // 附带完整数据文件引用
  assert.equal(fullShaped._dataFile.path, '.agent-data/call-9.json')
  // 不再出现旧的截断标记
  assert.equal(fullShaped._outputTruncated, undefined)
  // 128K 窗口预算下仍超出单条工具结果 token 预算：无损转列式表格（全部记录保留）
  const tableShaped = shapeToolOutputForModel('mcp__x__get_valuation_packet', packet, false, {
    relativePath: '.agent-data/call-9.json',
    contextTokenBudget: 128000,
    maxTokens: 4000
  })
  // 表格转换后仍是对象且包含数据文件引用
  assert.equal(typeof tableShaped, 'object')
  assert.equal(tableShaped._dataFile.path, '.agent-data/call-9.json')
  // 关键预计算字段保留
  assert.equal(tableShaped.data._precomputed.confidence, 0.82)
  // 603 条成交数组转成无损列式表格，行数不丢
  assert.equal(tableShaped.data._sold_cases._format, 'table')
  assert.equal(tableShaped.data._sold_cases.rowCount, 603)
  assert.equal(tableShaped.data._sold_cases.rows.length, 603)
  // 100 条挂牌数组同样无损转表
  assert.equal(tableShaped.data._listed_cases.rowCount, 100)
  // 更小预算触发完整摘要：保留元数据、字段、总条数、少量预览与文件引用
  const summaryBudget = 900
  const summaryShaped = shapeToolOutputForModel('mcp__x__get_valuation_packet', packet, false, {
    relativePath: '.agent-data/call-9.json',
    maxTokens: summaryBudget
  })
  // 摘要结果中成交数组保留总数与字段
  assert.equal(summaryShaped.data._sold_cases.rowCount, 603)
  assert.ok(summaryShaped.data._sold_cases.fields.includes('dealPrice'))
  // 预览行数受集中配置约束，不把全量数据塞回上下文
  assert.ok((summaryShaped.data._sold_cases.previewRows?.length ?? 0) <= 20)
  // 中段标量字段与文件引用必须保留
  assert.equal(summaryShaped.data._precomputed.anchor, 51234.5)
  assert.equal(summaryShaped._dataFile.path, '.agent-data/call-9.json')
})

// 6. 上下文压缩：超限摘要保留开头目标与结尾最新进展
test('结构化压缩：摘要超限保留开头目标与结尾最新内容', () => {
  // 固定摘要模板包含关键字段
  for (const field of ['用户目标与当前请求', '必须遵守的约束', '已确认事实与决定', '产物与文件路径', '未完成事项', '失败方案与原因']) {
    assert.ok(COMPACTION_SUMMARY_SYSTEM_PROMPT.includes(field), `缺少字段 ${field}`)
  }
  // 头尾裁剪函数
  const clipped = clipTextWithHeadTail(`开头目标${'甲'.repeat(1000)}结尾进展`, 200, 0.35)
  assert.ok(clipped.startsWith('开头目标'))
  assert.ok(clipped.endsWith('结尾进展'))
  assert.ok(clipped.length <= 200)
  // 构造多条长消息触发压缩
  const messages = [
    { role: 'user', content: `开头目标${'甲'.repeat(2000)}` },
    { role: 'assistant', content: `中间过程${'乙'.repeat(2000)}` },
    { role: 'user', content: `继续过程${'丙'.repeat(2000)}` },
    { role: 'assistant', content: `最新进展${'丁'.repeat(2000)}结尾标记` },
    { role: 'user', content: '最后问题' },
    { role: 'assistant', content: '最后回答' }
  ]
  // 预算很小强制丢弃早期消息
  const result = compactModelMessages(messages, { maxTokens: 500, minKeepMessages: 2, summaryMaxChars: 320 })
  // 确认发生压缩
  assert.equal(result.compacted, true)
  // 摘要同时保留最早目标与最新丢弃进展
  assert.ok(result.summary.includes('开头目标'))
  assert.ok(result.summary.includes('结尾标记'))
  assert.ok(result.summary.length <= 320)
  // 保留最近消息
  assert.ok(result.messages.some((item) => JSON.stringify(item).includes('最后问题')))
})

// 7. 工具 schema token 估算随工具数量增长
test('工具 schema token 估算：数量增长时占用上升', () => {
  // 0 个工具不占 token
  assert.equal(estimateToolSchemaTokens([]), 0)
  // 单工具
  const one = estimateToolSchemaTokens([{ name: 'web_search', description: '联网搜索', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }])
  // 三个工具
  const three = estimateToolSchemaTokens([
    { name: 'web_search', description: '联网搜索', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
    { name: 'file_read', description: '读取文件', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'file_write', description: '写入文件', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } }
  ])
  assert.ok(one > 0)
  assert.ok(three > one)
})

// 8. 本地模型上下文窗口与本机 Ollama 地址识别
test('上下文窗口：Qwen2.5 识别 32K 并推导合理预算', () => {
  assert.equal(inferContextWindow('qwen2.5:3b-instruct', 'http://127.0.0.1:11434/v1'), 32768)
  assert.equal(deriveMessageTokenBudget(32768), 24768)
  assert.equal(isOllamaEndpoint('http://127.0.0.1:11434/v1'), true)
  assert.equal(isOllamaEndpoint('https://api.openai.com/v1'), false)
})

// 9. Ollama 原生协议适配：注入 num_ctx 并把 NDJSON 流转回 OpenAI SSE
test('Ollama 适配：请求注入 num_ctx，响应流转换为 OpenAI SSE', async () => {
  // 构造带图片与工具结果的 OpenAI 请求
  const nativePayload = buildOllamaNativePayload({
    model: 'qwen2.5:3b-instruct',
    stream: true,
    temperature: 0.2,
    messages: [
      { role: 'system', content: '系统' },
      { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'web_search', arguments: '{"query":"南昌"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '搜索结果' }
    ],
    tools: [{ type: 'function', function: { name: 'web_search', parameters: { type: 'object' } } }]
  }, 32768)
  // num_ctx 已注入
  assert.equal(nativePayload.options.num_ctx, 32768)
  assert.equal(nativePayload.options.temperature, 0.2)
  // 图片转为 Ollama images 字段
  assert.deepEqual(nativePayload.messages[1].images, ['AAAA'])
  // 工具结果补上 tool_name
  assert.equal(nativePayload.messages[3].tool_name, 'web_search')
  // 工具调用参数转为对象
  assert.deepEqual(nativePayload.messages[2].tool_calls[0].function.arguments, { query: '南昌' })

  // 记录适配层转发的原生请求
  let capturedUrl = ''
  let capturedBody = null
  // 伪造本机 Ollama 响应：NDJSON 流
  const ndjson = [
    JSON.stringify({ message: { role: 'assistant', content: '正在' }, done: false }),
    JSON.stringify({ message: { role: 'assistant', content: '查询' }, done: false }),
    JSON.stringify({ message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'web_search', arguments: { query: '南昌' } } }] }, done: false }),
    JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 120, eval_count: 30 })
  ].join('\n') + '\n'
  // 伪造 fetch 捕获请求并返回 NDJSON
  const fakeFetch = async (input, init) => {
    capturedUrl = String(input)
    capturedBody = JSON.parse(String(init?.body ?? '{}'))
    return new Response(ndjson, { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
  }
  // 创建适配 fetch
  const ollamaFetch = createOllamaNativeFetch(32768, fakeFetch)
  // 发起 OpenAI 兼容流式请求
  const response = await ollamaFetch('http://127.0.0.1:11434/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'qwen2.5:3b-instruct', stream: true, messages: [{ role: 'user', content: '华东交通大学在哪' }] })
  })
  // 读取 SSE 文本
  const sseText = await response.text()
  // 原生地址改写正确
  assert.equal(capturedUrl, 'http://127.0.0.1:11434/api/chat')
  // 原生请求带 num_ctx
  assert.equal(capturedBody.options.num_ctx, 32768)
  // SSE 包含文本增量
  assert.ok(sseText.includes('正在'))
  assert.ok(sseText.includes('查询'))
  // SSE 包含工具调用增量与参数 JSON 字符串
  assert.ok(sseText.includes('"name":"web_search"'))
  assert.ok(sseText.includes('{\\"query\\":\\"南昌\\"}'))
  // SSE 结束块与 usage
  assert.ok(sseText.includes('"finish_reason":"tool_calls"'))
  assert.ok(sseText.includes('"prompt_tokens":120'))
  assert.ok(sseText.includes('data: [DONE]'))
})