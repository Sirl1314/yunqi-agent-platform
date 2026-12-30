/**
 * 运行时上下文补强测试：
 * - 北京时间注入与格式化；
 * - web_search query 自动补具体日期、重复搜索上限、服务端搜索上限识别；
 * - 模型上下文窗口接口字段提取与主流型号自动识别。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
// 本测试的独立编译目录
const buildRoot = '../node_modules/.cache/context-test-build'
// 北京时间工具
const { getBeijingTimeParts, formatBeijingDate, formatBeijingDateTime } = require(`${buildRoot}/shared/time.js`)
// 模型上下文自动识别工具
const {
  extractContextWindow,
  inferContextWindow,
  resolveContextWindow,
  formatContextWindow,
  deriveMessageTokenBudget,
  resolveMessageTokenBudget,
  resolveMaxMessageTokenBudget,
  normalizeContextCompressionMode,
  CONTEXT_BUDGET_PRESETS,
  formatMessageTokenBudget
} = require(`${buildRoot}/shared/model-context.js`)
// 提示词构建器
const { buildCurrentTimePrompt, buildSystemPrompt } = require(`${buildRoot}/main/agent/prompt-builder.js`)
// 联网搜索工具与查询规范化函数
const { createWebSearchTools, normalizeSearchQuery } = require(`${buildRoot}/main/agent/tools/web-search-tool.js`)

// 固定测试时间：UTC 2026-12-23 16:13 对应北京时间 2026-12-24 00:13（星期四）
const fixedNow = new Date('2026-12-23T16:13:00.000Z')

test('北京时间：固定 Asia/Shanghai 时区拆解并格式化', () => {
  // 拆解结果应为北京时间次日凌晨
  const parts = getBeijingTimeParts(fixedNow)
  assert.equal(parts.year, 2026)
  assert.equal(parts.month, 12)
  assert.equal(parts.day, 24)
  assert.equal(parts.hour, 0)
  assert.equal(parts.minute, 13)
  assert.equal(parts.weekday, '星期四')
  // 日期格式化用于搜索 query 补全
  assert.equal(formatBeijingDate(fixedNow), '2026年12月24日')
  // 完整日期时间用于系统提示词
  assert.match(formatBeijingDateTime(fixedNow), /^2026年12月24日 星期四 00:13$/)
})

test('动态时间提示词：每步注入北京时间并说明搜索 query 要带具体日期', () => {
  // 生成时间提示
  const timePrompt = buildCurrentTimePrompt(fixedNow)
  // 应包含具体日期时间与 query 规则
  assert.match(timePrompt, /当前时间（北京时间，UTC\+8）：2026年12月24日 星期四 00:13/)
  assert.match(timePrompt, /联网搜索的 query 必须写出具体日期/)
  // 拼进系统提示词后应排在基础提示词之后、待办之前
  const prompt = buildSystemPrompt({
    agentSystemPrompt: '基础提示词',
    skillSummaries: [],
    messages: [],
    timeContext: timePrompt,
    todoContext: '待办上下文'
  })
  assert.match(prompt, /基础提示词\n\n当前时间/)
  assert.ok(prompt.indexOf('当前时间') < prompt.indexOf('待办上下文'))
})

test('搜索 query 规范化：相对时间词自动补北京时间日期，已有日期不改写', () => {
  // 原始问题没有日期，应补成 2026年12月24日
  const normalized = normalizeSearchQuery('今日新闻 2026年 最新要闻', fixedNow)
  assert.equal(normalized, '2026年12月24日 今日新闻 2026年 最新要闻')
  // 英文相对时间词也补日期
  assert.equal(normalizeSearchQuery('latest AI release', fixedNow), '2026年12月24日 latest AI release')
  // 已写完整日期时不重复补
  assert.equal(normalizeSearchQuery('2026-12-24 今日新闻', fixedNow), '2026-12-24 今日新闻')
  // 已写月日时不重复补
  assert.equal(normalizeSearchQuery('12月24日 国内新闻', fixedNow), '12月24日 国内新闻')
  // 与时间无关的查询保持原样
  assert.equal(normalizeSearchQuery('万科小区成交案例', fixedNow), '万科小区成交案例')
})

test('web_search：执行时使用补齐日期后的 query，并限制同一轮最多两次搜索', async () => {
  // 记录每次发往模型的搜索请求
  const captured = []
  // 创建 DeepSeek 联网搜索工具
  const tools = createWebSearchTools({
    modelConfig: {
      provider: 'openai-compatible',
      baseUrl: 'https://relay.example/v1',
      apiKey: 'test-key',
      modelId: 'deepseek-v4.1-flash-1214'
    },
    fetchImpl: async (url, init) => {
      // 记录请求体里的搜索 query
      captured.push(JSON.parse(String(init.body)))
      // 返回一个带来源的成功响应
      return new Response(
        JSON.stringify({
          model: 'deepseek-v4.1-flash-1214',
          choices: [
            {
              message: {
                content: '新闻摘要',
                annotations: [
                  { type: 'url_citation', url_citation: { url: 'https://example.com/news', title: '示例新闻' } }
                ]
              }
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
  })
  // 第一次搜索：模型给了没有日期的空泛 query
  const first = await tools[0].execute({ query: '今日新闻 2026年 最新要闻' })
  // 请求成功且记录原始 query 与实际使用的 query
  assert.equal(first.ok, true)
  assert.equal(first.requestedQuery, '今日新闻 2026年 最新要闻')
  assert.match(first.query, /^\d{4}年\d{1,2}月\d{1,2}日 今日新闻 2026年 最新要闻$/)
  // 发给搜索子模型的用户消息必须带具体日期
  const firstUserMessage = captured[0].messages.find((item) => item.role === 'user')
  assert.equal(firstUserMessage.content, first.query)
  // 工具描述必须写明日期与默认只调一次的限制
  assert.match(tools[0].description, /具体日期/)
  assert.match(tools[0].description, /默认只调用 1 次/)
  // 第二次搜索仍允许
  const second = await tools[0].execute({ query: '2026年12月24日 国内要闻' })
  assert.equal(second.ok, true)
  // 第三次同轮搜索被拦截，不再发请求
  const third = await tools[0].execute({ query: '2026年12月24日 财经新闻' })
  assert.equal(third.ok, false)
  assert.match(third.error, /最多调用 web_search 2 次/)
  // 只应发出两次网络请求
  assert.equal(captured.length, 2)
})

test('web_search：识别 DeepSeek 单次请求内部检索上限，不误判为账户余额或配额不足', async () => {
  // 统计真实发出的搜索请求次数
  let fetchCount = 0
  // 创建先返回单次请求上限兜底句、后返回正常成功的工具
  const tools = createWebSearchTools({
    modelConfig: {
      provider: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'test-key',
      modelId: 'deepseek-v4.1-flash-1214'
    },
    fetchImpl: async () => {
      // 每次调用计数
      fetchCount += 1
      // 第一次返回 DeepSeek 单次请求达到 3 次内部检索的英文兜底句
      if (fetchCount === 1) {
        // 返回带 usage 与来源的上限响应
        return new Response(
          JSON.stringify({
            model: 'deepseek-v4.1-flash-1214',
            choices: [
              {
                message: {
                  content: "I couldn't finish this answer within the web search limit for this request. Please ask again with a narrower question.",
                  annotations: [
                    { type: 'url_citation', url_citation: { url: 'https://example.com/a', title: '来源一' } }
                  ]
                }
              }
            ],
            usage: { prompt_tokens: 7890, completion_tokens: 399, total_tokens: 8289, server_tool_use_details: { web_search_requests: 3 } }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      // 第二次返回正常摘要与真实来源，验证可以换更窄 query 补搜
      return new Response(
        JSON.stringify({
          model: 'deepseek-v4.1-flash-1214',
          choices: [
            {
              message: {
                content: '国内新闻摘要',
                annotations: [{ type: 'url_citation', url_citation: { url: 'https://example.com/news', title: '新闻来源' } }]
              }
            }
          ],
          usage: { server_tool_use_details: { web_search_requests: 1 } }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
  })
  // 首次搜索：范围过宽，命中 DeepSeek 单次请求上限
  const first = await tools[0].execute({ query: '2026年12月24日 今日新闻 国内 国际 财经' })
  // 工具本身执行成功，但标记部分结果与请求级上限原因
  assert.equal(first.ok, true)
  assert.equal(first.partial, true)
  assert.equal(first.limitReason, 'per_request_search_limit')
  assert.equal(first.searchRequests, 3)
  // 提示必须说明这是单次请求上限，不代表账户余额不足，且英文兜底句不应被当成摘要正文
  assert.ok(first.content.includes('单次请求的内部检索次数上限'))
  assert.ok(first.content.includes('不代表账户余额不足'))
  assert.ok(first.content.includes('仅返回以下来源'))
  assert.ok(!first.content.includes("I couldn't finish this answer"))
  // 工具描述必须写明 per_request_search_limit 的准确语义
  assert.ok(tools[0].description.includes('per_request_search_limit'))
  // 第二次换更窄的单一主题 query 允许补搜
  const second = await tools[0].execute({ query: '2026年12月24日 国内新闻' })
  assert.equal(second.ok, true)
  assert.equal(second.partial, false)
  // 第三次同轮搜索仍按总次数上限拦截
  const third = await tools[0].execute({ query: '2026年12月24日 国际新闻' })
  assert.equal(third.ok, false)
  assert.match(third.error, /最多调用 web_search 2 次/)
  // 一共发出两次网络请求
  assert.equal(fetchCount, 2)
})

test('web_search：识别中文检索上限提示并归类为单次请求上限，允许换窄 query 再试一次', async () => {
  // 统计实际发出的搜索请求次数
  let fetchCount = 0
  // 创建返回中文检索上限提示的工具
  const tools = createWebSearchTools({
    modelConfig: {
      provider: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'test-key',
      modelId: 'deepseek-v4.1-flash-1214'
    },
    fetchImpl: async () => {
      // 每次调用计数
      fetchCount += 1
      // 模拟中转站返回的中文上限提示
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '以下内容来自本次检索能够获取到的信息，检索次数已用完，部分条目只有昨日内容。',
                annotations: [{ type: 'url_citation', url_citation: { url: 'https://example.com/a', title: '来源一' } }]
              }
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
  })
  // 首次搜索应成功并识别为单次请求上限导致的部分结果
  const first = await tools[0].execute({ query: '2026年12月24日 今日新闻 国内 国际 财经' })
  // 校验部分结果与原因字段
  assert.equal(first.ok, true)
  assert.equal(first.partial, true)
  assert.equal(first.limitReason, 'per_request_search_limit')
  // 正文必须明确不是账户余额/配额不足
  assert.ok(first.content.includes('不代表账户余额不足'))
  // 模型换更窄 query 补搜一次时应允许真实发出请求
  const second = await tools[0].execute({ query: '2026年12月24日 国内新闻' })
  assert.equal(second.ok, true)
  assert.equal(fetchCount, 2)
  // 第三次仍受同一轮总次数上限拦截
  const third = await tools[0].execute({ query: '2026年12月24日 财经新闻' })
  assert.equal(third.ok, false)
  assert.match(third.error, /最多调用 web_search 2 次/)
  // 真实请求总数不超过 2
  assert.equal(fetchCount, 2)
})

test('上下文窗口自动识别：接口字段优先，主流型号兜底，格式化展示', () => {
  // 解析常见接口字段
  assert.equal(extractContextWindow({ context_window: 1000000 }), 1000000)
  assert.equal(extractContextWindow({ context_length: '128000' }), 128000)
  assert.equal(extractContextWindow({ top_provider: { context_length: 200000 } }), 200000)
  assert.equal(extractContextWindow({ inputTokenLimit: 1048576 }), 1048576)
  assert.equal(extractContextWindow({ id: 'no-context-field' }), null)
  // DeepSeek v4.1 中转模型即使 /models 不返回上下文也能自动识别为 1M
  assert.equal(inferContextWindow('deepseek-v4.1-flash-1214', 'https://coding101.site/v1'), 1_000_000)
  // OpenRouter 带厂商前缀也按底层型号识别
  assert.equal(inferContextWindow('anthropic/claude-sonnet-4.5', 'https://openrouter.ai/api/v1'), 200_000)
  // 未知模型不猜测
  assert.equal(inferContextWindow('custom-unknown-model', 'https://relay.example/v1'), null)
  // 明确保存的值优先于型号推断
  assert.equal(resolveContextWindow('deepseek-v4.1-flash-1214', 'https://relay.example/v1', 64000), 64000)
  // 缺失时自动用型号推断
  assert.equal(resolveContextWindow('deepseek-v4.1-flash-1214', 'https://relay.example/v1', null), 1_000_000)
  // 格式化展示
  assert.equal(formatContextWindow(1000000), '1M')
  assert.equal(formatContextWindow(128000), '128K')
  assert.equal(formatContextWindow(null), '未识别')
})

test('上下文预算：窗口自动分级，用户预算可覆盖并收敛到安全上限', () => {
  // 未识别上下文时使用默认 24K
  assert.equal(deriveMessageTokenBudget(null), 24000)
  // 32K 小模型保留原有可用窗口预算（32768 - 8000）
  assert.equal(deriveMessageTokenBudget(32768), 24768)
  // 64K 模型按（窗口 - 8000）的 90% 分配，兼顾系统提示与工具输出
  assert.equal(deriveMessageTokenBudget(64000), 50400)
  // 128K 模型默认 96K 历史预算，留 25% 给系统提示与工具输出
  assert.equal(deriveMessageTokenBudget(128000), 96000)
  // 200K 模型默认 160K 历史预算
  assert.equal(deriveMessageTokenBudget(200000), 160000)
  // 256K 模型默认 200K 历史预算，对齐豆包等主流 256K 窗口智能体
  assert.equal(deriveMessageTokenBudget(256000), 200000)
  // 1M 模型按窗口 80% 动态放大到 800K，不再把大窗口压死在 320K
  assert.equal(deriveMessageTokenBudget(1000000), 800000)
  // 用户显式预算优先；未超过安全上限时原样生效
  assert.equal(resolveMessageTokenBudget(128000, 96000), 96000)
  // 用户预算超过模型安全上限时收敛到上限（128K 窗口保留 20% 给系统提示与输出：102400）
  assert.equal(resolveMessageTokenBudget(128000, 180000), 102400)
  // 低于最小预算时收敛到 4K
  assert.equal(resolveMessageTokenBudget(128000, 1000), 4000)
  // 空预算回退自动推导（1M 窗口动态 800K）
  assert.equal(resolveMessageTokenBudget(1000000, null), 800000)
  // 1M 模型自定义 400K 原样生效，520K 也不会再被旧的 400K 上限压死
  assert.equal(resolveMessageTokenBudget(1000000, 400000), 400000)
  assert.equal(resolveMessageTokenBudget(1000000, 520000), 520000)
  // 256K 模型安全上限留 20%：204800，自定义 300K 收敛到 204800
  assert.equal(resolveMessageTokenBudget(256000, 300000), 204800)
  // 最大安全预算：未知窗口保守 200K；128K 窗口留 20% 为 102400；1M 窗口按 80% 为 800K
  assert.equal(resolveMaxMessageTokenBudget(null), 200000)
  assert.equal(resolveMaxMessageTokenBudget(128000), 102400)
  assert.equal(resolveMaxMessageTokenBudget(256000), 204800)
  assert.equal(resolveMaxMessageTokenBudget(1000000), 800000)
  // 压缩方式只接受三档，非法或缺失回退智能摘要
  assert.equal(normalizeContextCompressionMode('fast'), 'fast')
  assert.equal(normalizeContextCompressionMode('off'), 'off')
  assert.equal(normalizeContextCompressionMode('unknown'), 'smart')
  assert.equal(normalizeContextCompressionMode(undefined), 'smart')
  // 预算预设包含自动、三档固定和自定义
  assert.deepEqual(
    CONTEXT_BUDGET_PRESETS.map((item) => item.id),
    ['auto', 'eco', 'balanced', 'long', 'custom']
  )
  // 预算展示文本
  assert.equal(formatMessageTokenBudget(400000), '400K')
  assert.equal(formatMessageTokenBudget(200000), '200K')
  assert.equal(formatMessageTokenBudget(24000), '24K')
})