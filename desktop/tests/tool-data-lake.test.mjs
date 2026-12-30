/**
 * 工作区大数据中间层与长任务专家看门狗离线回归测试（node:test，不调用任何模型）。
 * 覆盖：.agent-data 完整落盘/CSV/manifest、MCP 包装提取、按模型窗口 token 预算塑形、
 * 500/5000 条宽表数据不丢失、file_read 分块无损续读、历史微压缩保留数据文件引用、
 * 多智能体委派长任务超时配置与无进展看门狗。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import Module, { createRequire } from 'node:module'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 测试编译产物根目录
const testDir = dirname(fileURLToPath(import.meta.url))
const buildRoot = join(testDir, '../node_modules/.cache/agent-test-build')
// 映射 @shared/* 别名到编译产物，兼容共享模块导入
const originalResolveFilename = Module._resolveFilename
Module._resolveFilename = function resolveWithSharedAlias(request, parent, isMain, options) {
  if (typeof request === 'string' && request.startsWith('@shared/')) {
    return join(buildRoot, 'shared', `${request.slice('@shared/'.length)}.js`)
  }
  return originalResolveFilename.call(this, request, parent, isMain, options)
}
// 复用 require 加载编译后的主进程模块
const require = createRequire(import.meta.url)
const { persistToolData } = require(join(buildRoot, 'main/agent/tool-data-store.js'))
const {
  shapeToolOutputForModel,
  resolveToolOutputTokenBudget,
  microCompactModelMessages,
  extractModelMessageText
} = require(join(buildRoot, 'main/agent/context-budget.js'))
const { wrapUntrustedContent } = require(join(buildRoot, 'main/agent/security/untrusted-content.js'))
const { normalizeMultiAgentSettings, MULTI_AGENT_DEFAULTS } = require(join(buildRoot, 'shared/multi-agent-config.js'))

/** 构造贴近真实房产业务的宽表成交/挂牌记录。 */
function makeRows(count, fields = 20) {
  return Array.from({ length: count }, (_, index) => ({
    caseId: `CASE-${String(index + 1).padStart(5, '0')}`,
    projectName: `四季御园${index % 7}期`,
    city: '深圳市',
    district: index % 2 === 0 ? '罗湖区' : '福田区',
    areaSqm: 80 + (index % 50),
    unitPriceYuanSqm: 48000 + (index % 3000),
    totalPriceYuan: 4200000 + (index % 200) * 1000,
    layout: index % 3 === 0 ? '三室两厅' : '两室一厅',
    orientation: index % 2 === 0 ? '南北通透' : '朝南',
    floorNo: 5 + (index % 25),
    totalFloors: 32,
    areaSegment: index % 4 === 0 ? '90-120㎡' : '60-90㎡',
    buildingType: '高层住宅',
    decoration: index % 2 === 0 ? '精装修' : '简装修',
    usage: '住宅',
    caseDate: `2026-${String((index % 12) + 1).padStart(2, '0')}-${String((index % 27) + 1).padStart(2, '0')}`,
    projectId: `P-${index % 120}`,
    caseType: 'transaction',
    dataTime: '2026-12-01 10:00:00',
    ingestChannel: 'mock-api',
    ...(fields > 20 ? { extraField: `extra-${index}` } : {})
  }))
}

/** 构造真实 MCP 外层包装结构（与 loop resultJsonValue 一致）。 */
function makeMcpWrapped(callSource, payload) {
  // 内部业务 JSON 文本
  const rawJson = JSON.stringify(payload)
  // 统一不可信边界包装
  const wrapped = wrapUntrustedContent('mcp_tool_result', callSource, rawJson)
  // 返回与 mcp-tools.ts 一致的 { ok, data } 外层结构
  return { ok: true, data: { untrusted: true, source: callSource, content: wrapped } }
}

/** 从不可信包装文本中解析内部业务 JSON。 */
function parseWrappedPayload(content) {
  // 匹配带 source 属性的真实包装边界（跳过安全声明里的示例标签）
  const matched = content.match(/<untrusted_content\b[^>]*source="[^"]*"[^>]*>([\s\S]*?)<\/untrusted_content>/i)
  // 必须命中包装
  assert.ok(matched, '结果必须仍保留不可信边界')
  // 解析内部 JSON
  return JSON.parse(matched[1].trim())
}

test('中间数据层：MCP 15 条 20 字段业务结果完整落盘，1M 窗口完整透传且不再截断', () => {
  // 临时工作区
  const workspace = mkdtempSync(join(tmpdir(), 'fang-agent-data-'))
  try {
    // 15 条真实结构成交记录
    const rows = makeRows(15)
    // 业务载荷结构对齐 get_sold_case_info
    const payload = {
      status: 'ok',
      summary: '成交案例查询：共 15 条，本页 15 条',
      data: { caseType: 'transaction', total: 15, page: 1, pageSize: 200, cases: rows }
    }
    // 模拟 MCP 外层结果
    const raw = makeMcpWrapped('住宅案例查询/get_sold_case_info', payload)
    // 完整落盘
    const meta = persistToolData({
      workspaceRoot: workspace,
      callId: 'call-15',
      toolName: 'mcp__fangchan__get_sold_case_info',
      args: { areaSegment: '全选', pageSize: 200 },
      rawValue: raw
    })
    // 原始数据和 CSV、manifest 必须存在
    assert.equal(existsSync(join(workspace, meta.relativePath)), true)
    assert.ok(meta.tablePath)
    assert.equal(existsSync(join(workspace, meta.tablePath)), true)
    assert.equal(existsSync(join(workspace, '.agent-data/manifest.json')), true)
    // 元信息准确
    assert.equal(meta.recordCount, 15)
    assert.equal(meta.fields.length, 20)
    assert.equal(meta.source, '住宅案例查询/get_sold_case_info')
    // 原始 JSON 文件可完整还原所有记录和字段
    const saved = JSON.parse(readFileSync(join(workspace, meta.relativePath), 'utf8'))
    assert.equal(saved.data.cases.length, 15)
    assert.equal(Object.keys(saved.data.cases[0]).length, 20)
    assert.deepEqual(saved, payload)
    // CSV 表头 + 15 行完整数据
    const csvLines = readFileSync(join(workspace, meta.tablePath), 'utf8').split('\n')
    assert.equal(csvLines.length, 16)
    assert.ok(csvLines[0].includes('projectName'))
    // manifest 记录来源、条数、字段与路径
    const manifest = JSON.parse(readFileSync(join(workspace, '.agent-data/manifest.json'), 'utf8'))
    assert.equal(manifest.files.length, 1)
    assert.equal(manifest.files[0].callId, 'call-15')
    assert.equal(manifest.files[0].recordCount, 15)
    assert.equal(manifest.files[0].relativePath, meta.relativePath)
    // 1M 窗口（历史预算 800K → 单工具结果 160K token）完整透传全部 15 条，不截断、不折叠
    const shaped = shapeToolOutputForModel('mcp__fangchan__get_sold_case_info', raw, false, {
      contextTokenBudget: 800000,
      relativePath: meta.relativePath,
      tablePath: meta.tablePath,
      originalChars: meta.originalChars,
      recordCount: meta.recordCount,
      fields: meta.fields
    })
    // 外层仍为 { ok, data: { content, _dataFile } }
    assert.equal(shaped.ok, true)
    // 附加数据文件引用
    assert.equal(shaped.data._dataFile.path, meta.relativePath)
    assert.equal(shaped.data._dataFile.tablePath, meta.tablePath)
    // 不可信内容没有被安全包装层截断
    assert.ok(!shaped.data.content.includes('外部内容已截断'))
    // 内部业务 JSON 完整保留 15 条、20 字段
    const inner = parseWrappedPayload(shaped.data.content)
    assert.equal(inner.data.cases.length, 15)
    assert.equal(Object.keys(inner.data.cases[0]).length, 20)
    // 不再出现旧的截断说明
    assert.equal(shaped._outputTruncated, undefined)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('中间数据层：500 条宽表在 32K 小窗口下无损转表或摘要，完整记录仍可从文件读取', () => {
  // 临时工作区
  const workspace = mkdtempSync(join(tmpdir(), 'fang-agent-data-'))
  try {
    // 500 条挂牌记录
    const rows = makeRows(500)
    // 业务载荷
    const payload = { status: 'ok', summary: '挂牌案例查询：共 500 条', data: { total: 500, page: 1, cases: rows } }
    // MCP 外层包装
    const raw = makeMcpWrapped('住宅案例查询/get_listed_case_info', payload)
    // 落盘
    const meta = persistToolData({
      workspaceRoot: workspace,
      callId: 'call-500',
      toolName: 'mcp__fangchan__get_listed_case_info',
      rawValue: raw
    })
    // 落盘统计
    assert.equal(meta.recordCount, 500)
    // 32K 模型推导历史预算 24768，单工具结果约 4953 token，远小于 500 条全量 JSON
    const budget = resolveToolOutputTokenBudget({ contextTokenBudget: 24768 })
    assert.ok(budget >= 4096 && budget < 6000)
    // 塑形回填模型
    const shaped = shapeToolOutputForModel('mcp__fangchan__get_listed_case_info', raw, false, {
      contextTokenBudget: 24768,
      relativePath: meta.relativePath,
      tablePath: meta.tablePath,
      recordCount: meta.recordCount,
      fields: meta.fields,
      originalChars: meta.originalChars
    })
    // 外层数据文件引用存在
    assert.equal(shaped.data._dataFile.path, meta.relativePath)
    // 内部结构保留总条数与字段
    const inner = parseWrappedPayload(shaped.data.content)
    assert.equal(inner.data.cases.rowCount, 500)
    // 无损表格保留全部 500 行；摘要模式则预览行受上限约束
    if (inner.data.cases._format === 'table') {
      assert.equal(inner.data.cases.rows.length, 500)
    } else {
      assert.equal(inner.data.cases._format, 'array_summary')
      assert.ok((inner.data.cases.previewRows?.length ?? 0) <= 21)
    }
    // 完整原始文件仍保留 500 条，不随上下文缩小而丢失
    const saved = JSON.parse(readFileSync(join(workspace, meta.relativePath), 'utf8'))
    assert.equal(saved.data.cases.length, 500)
    // CSV 同样完整 500 行 + 表头
    const csvLines = readFileSync(join(workspace, meta.tablePath), 'utf8').split('\n')
    assert.equal(csvLines.length, 501)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('中间数据层：5000 条 20 字段大表落盘不丢记录，回填上下文只给完整摘要与 Python 分析入口', () => {
  // 临时工作区
  const workspace = mkdtempSync(join(tmpdir(), 'fang-agent-data-'))
  try {
    // 5000 条 20 字段记录
    const rows = makeRows(5000)
    // 业务载荷
    const payload = { status: 'ok', summary: '成交案例查询：共 5000 条', data: { total: 5000, cases: rows } }
    // MCP 包装
    const raw = makeMcpWrapped('住宅案例查询/get_sold_case_info', payload)
    // 落盘
    const meta = persistToolData({
      workspaceRoot: workspace,
      callId: 'call-5000',
      toolName: 'mcp__fangchan__get_sold_case_info',
      rawValue: raw
    })
    // 原始文件包含全部 5000 条
    const saved = JSON.parse(readFileSync(join(workspace, meta.relativePath), 'utf8'))
    assert.equal(saved.data.cases.length, 5000)
    // CSV 完整 5000 行 + 表头
    const csvText = readFileSync(join(workspace, meta.tablePath), 'utf8')
    assert.equal(csvText.split('\n').length, 5001)
    // 小窗口下塑形，必须给出总条数、字段、文件路径，不把全量记录塞回上下文
    const shaped = shapeToolOutputForModel('mcp__fangchan__get_sold_case_info', raw, false, {
      contextTokenBudget: 24768,
      relativePath: meta.relativePath,
      tablePath: meta.tablePath,
      recordCount: 5000,
      fields: meta.fields,
      originalChars: meta.originalChars
    })
    // 必须仍包含 .agent-data 文件引用
    assert.equal(shaped.data._dataFile.path, meta.relativePath)
    // 解析内部摘要
    const inner = parseWrappedPayload(shaped.data.content)
    // 记录总数完整可见
    assert.equal(inner.data.cases.rowCount, 5000)
    // 字段列表完整
    assert.ok(inner.data.cases.fields.includes('unitPriceYuanSqm'))
    // 只在摘要模式下限制预览行，避免上下文爆炸
    if (inner.data.cases._format === 'array_summary') {
      assert.ok((inner.data.cases.previewRows?.length ?? 0) <= 21)
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('file_read 无损分块：按 token 预算切片并可用 nextCharOffset 完整回读', () => {
  // 构造包含中文与英文的超长文件内容
  const original = `${'房产业务数据-'.repeat(180)}${'1234567890'.repeat(220)}`
  // 起始偏移
  let start = 0
  // 收集完整回读片段
  let collected = ''
  // 最多循环 100 次，防止实现异常死循环
  for (let guard = 0; guard < 100; guard += 1) {
    // 构造当前 file_read 返回结构
    const input = {
      ok: true,
      data: {
        path: '.agent-data/big.json',
        mode: 'char',
        charOffset: start,
        startCharOffset: start,
        totalChars: original.length,
        totalLines: 1,
        truncated: start < original.length,
        nextCharOffset: start < original.length ? original.length : null,
        content: original.slice(start)
      }
    }
    // 以较小 token 预算塑形
    const shaped = shapeToolOutputForModel('file_read', input, false, { maxTokens: 500 })
    // 取回本次内容
    const piece = shaped.data.content
    // 必须拿到非空内容
    assert.ok(piece.length > 0)
    // 累积片段
    collected += piece
    // 下一段偏移
    const next = shaped.data.nextCharOffset
    // 没有下一段或已经到文件末尾则结束
    if (next === null || next === undefined || next >= original.length) break
    // 校验游标推进
    assert.equal(next, start + piece.length)
    // 更新起点
    start = next
    // 防止异常
    assert.ok(start <= original.length)
  }
  // 拼接后与原文完全一致，无任何字符丢失
  assert.equal(collected, original)
})

test('历史微压缩：旧工具输出裁剪后仍保留 .agent-data 数据文件路径引用', () => {
  // 构造 5 条工具消息，前几条会被微压缩
  const messages = Array.from({ length: 5 }, (_, index) => ({
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: `call-${index}`,
        toolName: 'mcp__fangchan__get_sold_case_info',
        output: {
          type: 'json',
          value: {
            ok: true,
            data: {
              _dataFile: { path: `.agent-data/call-${index}.json`, tablePath: `.agent-data/call-${index}.csv` },
              padding: 'x'.repeat(3000)
            }
          }
        }
      }
    ]
  }))
  // 只保留最近 4 条完整，第 1 条被微压缩
  const result = microCompactModelMessages(messages, { keepRecentToolOutputs: 4, maxChars: 120 })
  // 发生压缩
  assert.ok(result.changedCount >= 1)
  // 取第一条被压缩后的文本
  const firstText = JSON.stringify(result.messages[0])
  // 必须保留数据文件路径
  assert.ok(firstText.includes('.agent-data/call-0.json'))
  assert.ok(firstText.includes('旧工具输出已微压缩'))
  // extractModelMessageText 摘要也必须保留数据文件入口
  assert.ok(extractModelMessageText(result.messages[0]).includes('.agent-data/call-0.json'))
  // 最近 4 条保持原文
  assert.equal(JSON.stringify(result.messages[4]).includes('旧工具输出已微压缩'), false)
})

test('长任务超时配置：旧 120 秒总超时失效，默认无进展 5 分钟 + 最长 8 小时', () => {
  // 默认配置
  assert.equal(MULTI_AGENT_DEFAULTS.delegationIdleTimeoutMs, 300000)
  assert.equal(MULTI_AGENT_DEFAULTS.delegationMaxDurationMs, 8 * 60 * 60_000)
  // 历史保存的 120 秒 delegationTimeoutMs 不再影响新配置
  const normalized = normalizeMultiAgentSettings({ delegationTimeoutMs: 120000 })
  assert.equal(normalized.delegationIdleTimeoutMs, 300000)
  assert.equal(normalized.delegationMaxDurationMs, 8 * 60 * 60_000)
  // 越界值按合法区间收敛
  const low = normalizeMultiAgentSettings({ delegationIdleTimeoutMs: 1, delegationMaxDurationMs: 1 })
  assert.equal(low.delegationIdleTimeoutMs, 30000)
  assert.equal(low.delegationMaxDurationMs, 300000)
  const high = normalizeMultiAgentSettings({ delegationIdleTimeoutMs: 99999999, delegationMaxDurationMs: 999999999 })
  assert.equal(high.delegationIdleTimeoutMs, 30 * 60_000)
  assert.equal(high.delegationMaxDurationMs, 12 * 60 * 60_000)
})