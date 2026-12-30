/**
 * 阶段 62 企业知识库内置工具单测：
 * 验证 knowledge_search / knowledge_fetch 的请求体构造、引用字段保留、空命中提示、错误可读化与参数校验。
 * 全部使用注入的假云端调用，不访问网络、不调用模型。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 从测试构建目录加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { createKnowledgeTools } = require(`${buildRoot}/main/agent/tools/knowledge-tools.js`)

// 构造带引用字段的假命中块
function makeChunk(overrides = {}) {
  // 返回完整命中块结构
  return {
    marker: '[K1]',
    citation: {
      document_id: 'doc-1',
      version_id: 'ver-1',
      chunk_id: 'chunk-1',
      title: '深圳经济特区房地产转让条例',
      doc_no: '深圳市人大常委会公告',
      article_no: '第一条',
      issuer: '深圳市人大常委会',
      jurisdiction: '深圳',
      effective_from: '1993-01-01',
      effective_to: null,
      source_url: 'https://example.gov.cn/law/1',
      quote: '第一条 为了...',
      score: 0.91234
    },
    content: '第一条 为了规范深圳经济特区房地产转让行为，保护当事人的合法权益，制定本条例。',
    parent_content: '',
    heading_path: '第一章 总则',
    retrieval_source: 'dense',
    ...overrides
  }
}

test('knowledge_search 正确构造请求并返回带引用的命中片段', async () => {
  // 记录请求体
  let captured = null
  // 构建工具集合
  const [search] = createKnowledgeTools({
    // 假检索：返回一条命中
    search: async (payload) => {
      captured = payload
      return {
        chunks: [makeChunk()],
        context: '[K1] 第一条 为了规范...',
        trace_id: 'trace-1',
        degraded: false,
        degraded_reasons: [],
        filters: { jurisdiction: '深圳' }
      }
    },
    // fetch 不应被调用
    fetchChunk: async () => ({})
  })
  // 断言工具名与常驻标记
  assert.equal(search.name, 'knowledge_search')
  assert.equal(search.alwaysLoad, true)
  // 调用工具
  const result = await search.execute({ query: ' 深圳经济特区房地产转让条例总则 ', jurisdiction: '深圳', top_k: 99 })
  // 参数裁剪到最大条数
  assert.equal(captured.top_k, 12)
  // 查询去空白
  assert.equal(captured.query, '深圳经济特区房地产转让条例总则')
  // 地域过滤透传
  assert.equal(captured.jurisdiction, '深圳')
  // 返回结构
  assert.equal(result.ok, true)
  assert.equal(result.total, 1)
  // 引用字段齐全
  const passage = result.passages[0]
  assert.equal(passage.marker, '[K1]')
  assert.equal(passage.chunk_id, 'chunk-1')
  assert.equal(passage.title, '深圳经济特区房地产转让条例')
  assert.equal(passage.article_no, '第一条')
  assert.equal(passage.source_url, 'https://example.gov.cn/law/1')
  // 分数保留三位小数
  assert.equal(passage.score, 0.912)
  // 正文保留
  assert.match(passage.content, /深圳经济特区房地产转让行为/)
})

test('knowledge_search 空命中与空查询给出明确提示', async () => {
  // 构建工具
  const [search] = createKnowledgeTools({
    // 假检索返回空列表
    search: async () => ({ chunks: [], context: '', degraded: true, degraded_reasons: ['no_vector'] }),
    // 不会调用
    fetchChunk: async () => ({})
  })
  // 空查询直接返回错误
  const emptyQuery = await search.execute({ query: '   ' })
  assert.equal(emptyQuery.ok, false)
  // 空命中返回 ok=true 加提示，而不是抛错
  const empty = await search.execute({ query: '不存在的主题' })
  assert.equal(empty.ok, true)
  assert.equal(empty.total, 0)
  assert.match(empty.message, /没有检索到相关片段/)
  // 降级原因透传
  assert.deepEqual(empty.degraded_reasons, ['no_vector'])
})

test('knowledge_search 云端权限错误转成可读提示', async () => {
  // 构建工具
  const [search] = createKnowledgeTools({
    // 抛 403 风格错误
    search: async () => {
      throw new Error('403 knowledge.read required')
    },
    // 不会调用
    fetchChunk: async () => ({})
  })
  // 调用并断言
  const result = await search.execute({ query: '条例' })
  assert.equal(result.ok, false)
  assert.match(result.error, /企业知识库检索失败/)
  assert.match(result.hint, /没有知识库访问权限/)
})

test('knowledge_fetch 按 chunk_id 获取原文、相邻条款与文档元数据', async () => {
  // 记录传入的块 ID
  let capturedId = ''
  // 构建工具
  const [, fetchTool] = createKnowledgeTools({
    // 不会调用
    search: async () => ({}),
    // 假取数
    fetchChunk: async (chunkId) => {
      capturedId = chunkId
      return {
        chunk: makeChunk(),
        neighbors: [makeChunk({ marker: '[K2]', citation: { ...makeChunk().citation, chunk_id: 'chunk-2', article_no: '第二条' } })],
        document: { id: 'doc-1', title: '深圳经济特区房地产转让条例' }
      }
    }
  })
  // 调用工具
  const result = await fetchTool.execute({ chunk_id: 'chunk-1' })
  // 断言
  assert.equal(fetchTool.alwaysLoad, true)
  assert.equal(capturedId, 'chunk-1')
  assert.equal(result.ok, true)
  assert.equal(result.chunk.chunk_id, 'chunk-1')
  assert.equal(result.neighbors.length, 1)
  assert.equal(result.neighbors[0].article_no, '第二条')
  assert.equal(result.document.title, '深圳经济特区房地产转让条例')
  // 空 chunk_id 错误
  const missing = await fetchTool.execute({})
  assert.equal(missing.ok, false)
})

test('阶段 68 knowledge_search 透传归一化后的 document_ids 作用域', async () => {
  // 记录请求体
  let captured = null
  // 构建工具
  const [search] = createKnowledgeTools({
    // 假检索：记录请求并返回空命中
    search: async (payload) => {
      captured = payload
      return { chunks: [], context: '', degraded: false, degraded_reasons: [] }
    },
    // 不会调用
    fetchChunk: async () => ({})
  })
  // 传入含空白、重复与空值的 document_ids
  await search.execute({ query: '契税', document_ids: [' doc-1 ', 'doc-1', '', 'doc-2'] })
  // 断言去空去重保序后透传
  assert.deepEqual(captured.document_ids, ['doc-1', 'doc-2'])
  // 不传 document_ids 时请求体不带该字段
  await search.execute({ query: '契税' })
  assert.equal('document_ids' in captured, false)
})

test('阶段 68 knowledge_catalog 分页参数归一化、目录条目裁剪与 facets 返回', async () => {
  // 记录 GET 查询参数
  let capturedQuery = null
  // 构建工具
  const tools = createKnowledgeTools({
    // 不会调用
    search: async () => ({}),
    // 不会调用
    fetchChunk: async () => ({}),
    // 假目录接口
    listCatalog: async (query) => {
      capturedQuery = query
      return {
        total: 2,
        limit: 1,
        offset: 0,
        has_more: true,
        items: [
          {
            id: 'doc-1',
            title: '深圳经济特区房地产转让条例',
            summary: '深圳经济特区房地产转让应当遵循合法自愿公平原则'.repeat(20),
            doc_no: '深圳市人大常委会公告',
            issuer: '深圳市人大常委会',
            jurisdiction: '深圳市',
            scope: 'tenant',
            space: 'policy',
            doc_type: 'regulation',
            status: 'published',
            effective_from: '1993-01-01',
            effective_to: null,
            updated_at: '2026-12-29T00:00:00Z'
          }
        ],
        facets: {
          spaces: [{ value: 'policy', label: '政策法规', count: 1 }],
          doc_types: [{ value: 'regulation', label: '法规', count: 1 }],
          scopes: [{ value: 'tenant', label: '本租户资料库', count: 1 }]
        }
      }
    }
  })
  // 取第三个工具（目录）
  assert.equal(tools.length, 4)
  const catalogTool = tools[2]
  // 断言工具名与常驻标记
  assert.equal(catalogTool.name, 'knowledge_catalog')
  assert.equal(catalogTool.alwaysLoad, true)
  // 调用：limit 超上限应裁剪、offset 透传、空白字段不传
  const result = await catalogTool.execute({
    keyword: '  转让条例  ',
    space: 'policy',
    scope: 'tenant',
    limit: 999,
    offset: 20
  })
  // 分页上限裁剪
  assert.equal(capturedQuery.limit, 50)
  // 偏移透传
  assert.equal(capturedQuery.offset, 20)
  // 关键词去空白
  assert.equal(capturedQuery.keyword, '转让条例')
  // 返回结构
  assert.equal(result.ok, true)
  assert.equal(result.total, 2)
  assert.equal(result.has_more, true)
  // 条目改为 document_id 字段并裁剪摘要
  assert.equal(result.items[0].document_id, 'doc-1')
  assert.equal(result.items[0].title, '深圳经济特区房地产转让条例')
  assert.ok(result.items[0].summary.length <= 320)
  assert.match(result.items[0].summary, /已截断/)
  // facets 保留中文标签
  assert.equal(result.facets.spaces[0].label, '政策法规')
  assert.equal(result.facets.spaces[0].count, 1)
})

test('阶段 68 knowledge_catalog 空目录给出可执行提示而不是报错', async () => {
  // 构建工具
  const tools = createKnowledgeTools({
    // 不会调用
    search: async () => ({}),
    // 不会调用
    fetchChunk: async () => ({}),
    // 目录返回空
    listCatalog: async () => ({ total: 0, items: [], facets: {} })
  })
  // 调用目录
  const result = await tools[2].execute({ keyword: '不存在的制度' })
  // 空目录是正常结果
  assert.equal(result.ok, true)
  assert.equal(result.total, 0)
  assert.match(result.message, /没有已发布文档/)
})

test('阶段 68 knowledge_outline 返回章节条目并在缺少 document_id 时报错', async () => {
  // 记录传入的文档 ID 与查询参数
  let captured = null
  // 构建工具
  const tools = createKnowledgeTools({
    // 不会调用
    search: async () => ({}),
    // 不会调用
    fetchChunk: async () => ({}),
    // 假大纲接口
    getOutline: async (documentId, query) => {
      captured = { documentId, query }
      return {
        document: { id: 'doc-1', title: '房地产估价规范' },
        version_id: 'ver-1',
        version_no: 1,
        total_sections: 3,
        offset: 0,
        limit: 60,
        has_more: false,
        total_chars: 1200,
        sections: [
          {
            index: 0,
            chunk_id: 'chunk-1',
            article_no: '第一条',
            heading_path: '第一章 总则',
            preview: '比较法适用于同类房地产交易案例较多的估价对象。'.repeat(10),
            char_count: 120,
            chunk_count: 1
          }
        ]
      }
    }
  })
  // 取第四个工具（大纲）
  const outlineTool = tools[3]
  // 断言工具名与常驻标记
  assert.equal(outlineTool.name, 'knowledge_outline')
  assert.equal(outlineTool.alwaysLoad, true)
  // 调用大纲
  const result = await outlineTool.execute({ document_id: ' doc-1 ', limit: 999 })
  // 参数与文档 ID 去空白
  assert.equal(captured.documentId, 'doc-1')
  // 条目上限裁剪
  assert.equal(captured.query.limit, 120)
  // 返回结构
  assert.equal(result.ok, true)
  assert.equal(result.total_sections, 3)
  assert.equal(result.sections[0].chunk_id, 'chunk-1')
  assert.equal(result.sections[0].article_no, '第一条')
  assert.ok(result.sections[0].preview.length <= 140)
  assert.match(result.sections[0].preview, /已截断/)
  // 缺少 document_id 直接报错
  const missing = await outlineTool.execute({})
  assert.equal(missing.ok, false)
  assert.match(missing.error, /缺少 document_id/)
})

test('阶段 68 未注入目录/大纲依赖时给出明确错误', async () => {
  // 仅提供阶段 62 的两个依赖
  const tools = createKnowledgeTools({
    // 不会调用
    search: async () => ({}),
    // 不会调用
    fetchChunk: async () => ({})
  })
  // 目录工具
  const catalogResult = await tools[2].execute({})
  assert.equal(catalogResult.ok, false)
  assert.match(catalogResult.error, /知识库目录接口未接入/)
  // 大纲工具
  const outlineResult = await tools[3].execute({ document_id: 'doc-1' })
  assert.equal(outlineResult.ok, false)
  assert.match(outlineResult.error, /知识库大纲接口未接入/)
})