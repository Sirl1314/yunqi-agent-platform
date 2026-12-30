/**
 * 阶段 63 回归测试：
 * - 通用智能体配置归一化、仓储隔离与默认值（管理工具包默认关闭、专家优先默认开启）；
 * - 三档工具归属过滤（通用助手/自定义智能体拿不到专家专属业务工具，通用助手按白名单过滤 MCP）；
 * - 提示词按实际工具集动态裁剪（普通员工不注入平台管理规则，知识库/个人工具按存在注入）；
 * - 主流化专家路由：模型主导模式不再用召回/分类器闸门，专家目录全量内联、专家协作工具常驻。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import Module from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 测试编译产物根目录
const testDir = dirname(fileURLToPath(import.meta.url))
const buildRoot = join(testDir, '../node_modules/.cache/agent-test-build')
// 映射 @shared/* 别名到编译产物，供主进程模块加载
const originalResolveFilename = Module._resolveFilename
Module._resolveFilename = function resolveWithSharedAlias(request, parent, isMain, options) {
  if (typeof request === 'string' && request.startsWith('@shared/')) {
    return join(buildRoot, 'shared', `${request.slice('@shared/'.length)}.js`)
  }
  return originalResolveFilename.call(this, request, parent, isMain, options)
}
// 从测试构建目录加载被测模块
const require = createRequire(import.meta.url)
const { SCHEMA_SQL } = require(join(buildRoot, 'main/local-db/schema.js'))
const {
  GENERAL_AGENT_DEFAULTS,
  normalizeGeneralAgentConfig,
  isBuiltinToolEnabled,
  filterMcpToolsByAccess,
  hasTenantAdminAccess,
  withToolAccessBadge
} = require(join(buildRoot, 'shared/general-agent-config.js'))
const { getGeneralAgentConfig, updateGeneralAgentConfig } = require(join(buildRoot, 'main/local-db/repositories/general-agent-settings.js'))
const { buildDefaultAgentPromptForTools } = require(join(buildRoot, 'main/agent/default-prompt.js'))
const { orchestrateTurn, buildLeadSpecialistPrompt } = require(join(buildRoot, 'main/agent/orchestration/orchestrator.js'))

// 动态提示词测试用工具名集合：普通员工（无任何平台管理工具）
const PERSONAL_TOOLS = [
  'knowledge_search',
  'knowledge_fetch',
  'file_read',
  'file_write',
  'bash_tool',
  'scheduled_task_manage',
  'project_manage',
  'permission_rule_manage',
  'agent_config_manage',
  'delegate_to_specialist',
  'delegate_parallel',
  'search_specialists',
  'handoff_to_specialist'
]

test('通用智能体配置归一化：默认值安全、非法值收敛、白名单保留 null 与空数组语义', () => {
  // 默认值：管理工具包关闭、专家优先开启
  assert.equal(GENERAL_AGENT_DEFAULTS.adminToolsEnabled, false)
  assert.equal(GENERAL_AGENT_DEFAULTS.expertFirst, true)
  // 空对象归一化回到默认值
  const normalized = normalizeGeneralAgentConfig({})
  assert.equal(normalized.adminToolsEnabled, false)
  assert.equal(normalized.expertFirst, true)
  assert.equal(normalized.mcpTools, null)
  assert.equal(normalized.skills, null)
  assert.deepEqual(normalized.disabledBuiltinGroups, [])
  // 非法温度收敛/回退
  assert.equal(normalizeGeneralAgentConfig({ temperature: 9 }).temperature, 1)
  assert.equal(normalizeGeneralAgentConfig({ temperature: -3 }).temperature, 0)
  assert.equal(normalizeGeneralAgentConfig({ temperature: 'abc' }).temperature, null)
  // 非法内置组被过滤、重复去重
  const groups = normalizeGeneralAgentConfig({ disabledBuiltinGroups: ['browser', 'browser', 'not-exist', 123] })
  assert.deepEqual(groups.disabledBuiltinGroups, ['browser'])
  // null 表示全部，空数组表示全部禁用 MCP，白名单保留去重
  assert.equal(normalizeGeneralAgentConfig({ mcpTools: null }).mcpTools, null)
  assert.deepEqual(normalizeGeneralAgentConfig({ mcpTools: [] }).mcpTools, [])
  assert.deepEqual(normalizeGeneralAgentConfig({ skills: [' a ', 'a', 'b'] }).skills, ['a', 'b'])
  // 管理工具包仅明确 true 开启、专家优先仅明确 false 关闭
  assert.equal(normalizeGeneralAgentConfig({ adminToolsEnabled: 'true' }).adminToolsEnabled, false)
  assert.equal(normalizeGeneralAgentConfig({ adminToolsEnabled: true }).adminToolsEnabled, true)
  assert.equal(normalizeGeneralAgentConfig({ expertFirst: false }).expertFirst, false)
  // 提示词长度裁剪
  assert.equal(normalizeGeneralAgentConfig({ additionalSystemPrompt: 'x'.repeat(9000) }).additionalSystemPrompt.length, 6000)
})

test('内置工具组开关按组生效，个人定时任务/项目管理属于普通员工默认可用的日常能力', () => {
  // 默认配置全部个人工具组启用
  const config = normalizeGeneralAgentConfig({})
  assert.equal(isBuiltinToolEnabled(config, 'scheduled_task_manage'), true)
  assert.equal(isBuiltinToolEnabled(config, 'project_manage'), true)
  assert.equal(isBuiltinToolEnabled(config, 'knowledge_search'), true)
  assert.equal(isBuiltinToolEnabled(config, 'browser_open'), true)
  // 关闭浏览器组只影响浏览器工具
  const noBrowser = normalizeGeneralAgentConfig({ disabledBuiltinGroups: ['browser'] })
  assert.equal(isBuiltinToolEnabled(noBrowser, 'browser_open'), false)
  assert.equal(isBuiltinToolEnabled(noBrowser, 'knowledge_search'), true)
  // 关闭个人组后个人工具全部不可用
  const noPersonal = normalizeGeneralAgentConfig({ disabledBuiltinGroups: ['personal'] })
  assert.equal(isBuiltinToolEnabled(noPersonal, 'scheduled_task_manage'), false)
})

test('通用助手配置仓储：按租户 + 用户隔离，读写同一份事实来源', () => {
  // 内存建表
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA_SQL)
  const scopeA = { tenantId: 't1', userId: 'u1' }
  const scopeB = { tenantId: 't1', userId: 'u2' }
  // 未保存过返回默认值
  assert.deepEqual(getGeneralAgentConfig(db, scopeA), GENERAL_AGENT_DEFAULTS)
  // 更新 A 账号配置
  const updated = updateGeneralAgentConfig(db, scopeA, {
    additionalSystemPrompt: '你是严谨的房产估价助理',
    adminToolsEnabled: false,
    disabledBuiltinGroups: ['browser']
  })
  assert.equal(updated.additionalSystemPrompt, '你是严谨的房产估价助理')
  // B 账号不受影响
  assert.deepEqual(getGeneralAgentConfig(db, scopeB), GENERAL_AGENT_DEFAULTS)
  // A 账号再次局部更新保留原字段
  const second = updateGeneralAgentConfig(db, scopeA, { temperature: 0.2 })
  assert.equal(second.temperature, 0.2)
  assert.equal(second.additionalSystemPrompt, '你是严谨的房产估价助理')
  assert.deepEqual(second.disabledBuiltinGroups, ['browser'])
})

test('MCP 工具三档归属过滤：通用助手与自定义智能体拿不到专家专属核价/估价工具', () => {
  // 模拟 MCP 配置：核价与估价报告为专家专属，楼盘查询为通用工具
  const configs = [
    { id: 'srv-price', name: '房产核价', marketItemId: 'caaaf7f6-6d55-49d3-9748-a9fbd8c46143' },
    { id: 'srv-report', name: '估价报告', marketItemId: '43f5d589-02e5-4ec3-a247-647fd7bc94d4' },
    { id: 'srv-loupan', name: '住宅楼盘查询', marketItemId: '9d424490-80ff-4642-b4f0-b3f75f4dcbd7' }
  ]
  const tools = [
    { name: 'mcp_price_a', serverId: 'srv-price', originalName: 'get_valuation_packet' },
    { name: 'mcp_report_b', serverId: 'srv-report', originalName: 'generate_valuation_report' },
    { name: 'mcp_loupan_c', serverId: 'srv-loupan', originalName: 'search_projects' }
  ]
  // 通用助手默认：只剩通用楼盘工具
  const lead = filterMcpToolsByAccess(tools, configs, { generalLead: true, expertAgent: false, generalWhitelist: null })
  assert.deepEqual(lead.allowed.map((item) => item.name), ['mcp_loupan_c'])
  assert.equal(lead.blocked.length, 2)
  assert.match(lead.blocked[0].reason, /专家专属业务工具/)
  // 通用助手白名单显式包含核价工具也不能绕过：白名单只对通用可用工具生效
  const leadWhitelist = filterMcpToolsByAccess(tools, configs, {
    generalLead: true,
    expertAgent: false,
    generalWhitelist: ['srv-price:get_valuation_packet', 'srv-loupan:search_projects']
  })
  assert.deepEqual(leadWhitelist.allowed.map((item) => item.name), ['mcp_loupan_c'])
  // 通用助手白名单为空数组：禁用全部 MCP
  const leadNone = filterMcpToolsByAccess(tools, configs, { generalLead: true, expertAgent: false, generalWhitelist: [] })
  assert.equal(leadNone.allowed.length, 0)
  // 垂直专家：保留专家专属工具供后续白名单过滤
  const expert = filterMcpToolsByAccess(tools, configs, { generalLead: false, expertAgent: true, generalWhitelist: null })
  assert.equal(expert.allowed.length, 3)
  assert.equal(expert.blocked.length, 0)
  // 自定义智能体（非垂直专家）：也不能拿专家专属工具
  const custom = filterMcpToolsByAccess(tools, configs, { generalLead: false, expertAgent: false, generalWhitelist: null })
  assert.deepEqual(custom.allowed.map((item) => item.name), ['mcp_loupan_c'])
  // 手动新建同名 MCP（无市场条目 ID）也被名称兜底拦截
  const manual = filterMcpToolsByAccess(
    [{ name: 'x', serverId: 'manual-1', originalName: 'calc' }],
    [{ id: 'manual-1', name: '我自己建的房产核价服务', marketItemId: '' }],
    { generalLead: true, expertAgent: false, generalWhitelist: null }
  )
  assert.equal(manual.allowed.length, 0)
  assert.equal(manual.blocked.length, 1)
})

test('租户管理员判定以云端权限点为准，工具徽标区分只读/写入确认/管理专属', () => {
  // 普通员工：只有基础权限点，即使角色名写错也不当管理员（除非角色名兜底命中）
  assert.equal(hasTenantAdminAccess(['agent.run', 'knowledge.read', 'training.learn'], '用户'), false)
  assert.equal(hasTenantAdminAccess(['mcp.manage'], '管理员'), true)
  assert.equal(hasTenantAdminAccess(undefined, '管理员'), true)
  assert.equal(hasTenantAdminAccess(undefined, '用户'), false)
  // 工具徽标
  assert.match(withToolAccessBadge({ name: 'mcp_server_manage', description: '管理 MCP' }).description, /^\[平台管理·仅管理员·写入需确认\]/)
  assert.match(withToolAccessBadge({ name: 'scheduled_task_manage', description: '管理定时任务' }).description, /^\[个人工具·写入需确认\]/)
  assert.match(
    withToolAccessBadge({ name: 'some_tool', description: '只读工具', annotations: { readOnlyHint: true } }).description,
    /^\[只读\]/
  )
  assert.match(
    withToolAccessBadge({ name: 'some_tool', description: '写工具', annotations: { readOnlyHint: false } }).description,
    /^\[写入·需确认\]/
  )
})

test('普通员工提示词动态裁剪：不注入平台管理规则，知识库规则按工具存在注入', () => {
  // 普通员工工具集
  const prompt = buildDefaultAgentPromptForTools('full', { toolNames: PERSONAL_TOOLS, hasMcpTools: false })
  // 保留核心真实性与知识库强制检索规则
  assert.match(prompt, /真实性原则/)
  assert.match(prompt, /企业知识库检索规则/)
  // 注入个人日常工具规则，明确本人数据边界
  assert.match(prompt, /个人日常工具规则/)
  assert.match(prompt, /scheduled_task_manage（仅当前账号本人的任务）/)
  // 绝不注入平台配置管理规则或管理员工具名
  assert.doesNotMatch(prompt, /平台配置管理规则/)
  assert.doesNotMatch(prompt, /mcp_server_manage/)
  assert.doesNotMatch(prompt, /model_profile_manage/)
  assert.doesNotMatch(prompt, /skill_manage/)
  // 没有知识库工具时不再注入知识库强制检索规则
  const withoutKnowledge = buildDefaultAgentPromptForTools('full', {
    toolNames: PERSONAL_TOOLS.filter((name) => !name.startsWith('knowledge_')),
    hasMcpTools: false
  })
  assert.doesNotMatch(withoutKnowledge, /企业知识库检索规则/)
  // 管理员显式开启工具包、管理工具实际装配后才注入管理规则
  const adminPrompt = buildDefaultAgentPromptForTools('full', {
    toolNames: [...PERSONAL_TOOLS, 'mcp_server_manage', 'model_profile_manage', 'skill_manage'],
    hasMcpTools: false
  })
  assert.match(adminPrompt, /平台配置管理规则（管理员工具包已开启）/)
  assert.match(adminPrompt, /mcp_server_manage/)
})

test('专家协作提示词：专家优先强制规则、完整目录内联与同义词提醒', () => {
  // 构造估价专家卡片（初始元数据为空也要靠名称/摘要与同义词提醒命中）
  const card = {
    id: 'official:valuer',
    source: 'official',
    name: '云栖房产估价专家',
    aliases: ['核价', '估价'],
    domain: '房产估价',
    summary: '房产核价与估价报告测算',
    whenToUse: ['对小区/房源做市场价测算'],
    whenNotToUse: [],
    examples: ['帮我核价'],
    negativeExamples: [],
    capabilities: { tools: [], skills: [], mcp: [] },
    ready: true,
    handoffPolicy: 'auto',
    priority: 10,
    modelProfileId: ''
  }
  // 专家优先（默认）提示词
  const prompt = buildLeadSpecialistPrompt({ cards: [card], inlineCardLimit: 8, mode: 'smart' })
  assert.match(prompt, /专家优先（强制）/)
  assert.match(prompt, /核价、估价、估值、评估、算市场价、出估价报告/)
  assert.match(prompt, /delegate_to_specialist/)
  assert.match(prompt, /严禁自己用零散业务工具替代专家/)
  assert.match(prompt, /id: official:valuer/)
  assert.match(prompt, /aliases: 核价、估价/)
  // 关闭专家优先后语气变建议
  const soft = buildLeadSpecialistPrompt({ cards: [card], inlineCardLimit: 8, mode: 'smart', expertFirst: false })
  assert.match(soft, /建议优先/)
  assert.doesNotMatch(soft, /专家优先（强制）/)
})

test('模型主导专家路由：不再有召回闸门/独立分类器，无词面重叠也把专家目录交给主模型', async () => {
  // 构造“核价”请求与无别名/无关键词的专家，旧词法召回必定 0 命中
  const entry = {
    card: {
      id: 'official:valuer',
      source: 'official',
      name: '云栖房产估价专家',
      aliases: [],
      domain: '官方',
      summary: '测算市场锚点价与基准价',
      whenToUse: [],
      whenNotToUse: [],
      examples: [],
      negativeExamples: [],
      capabilities: { tools: [], skills: [], mcp: [] },
      ready: true,
      handoffPolicy: 'auto',
      priority: 0,
      modelProfileId: ''
    },
    systemPrompt: '',
    profileId: '',
    temperature: 0.7,
    tools: [],
    skills: [],
    mode: 'readonly'
  }
  // 传入一个一旦被调用就抛错的分类器，证明新路径绝不调用独立路由分类器
  const result = await orchestrateTurn(
    {
      message: '对华润城润府三期 — 南山区粤海街道核价',
      cards: [],
      settings: {},
      mode: 'smart',
      classifier: async () => {
        throw new Error('不应调用独立路由分类器')
      },
      embedTexts: async () => {
        throw new Error('不应调用本地向量召回')
      }
    },
    [entry]
  )
  // 仍返回全部可委派专家卡片
  assert.equal(result.cards.length, 1)
  assert.equal(result.cards[0].id, 'official:valuer')
  // 决策为模型主导模式，不产生 lexical/llm 预路由结论
  assert.equal(result.decision.routerKind, 'model_led')
  assert.equal(result.decision.decision, 'general')
})

test('专家协作工具与知识库工具常驻动态工具目录（alwaysLoad=true）', () => {
  // 从编译输出加载工具目录与专家工具
  const { createSpecialistTools } = require(join(buildRoot, 'main/agent/tools/specialist-tools.js'))
  const { buildToolCatalog } = require(join(buildRoot, 'main/agent/tool-catalog.js'))
  const { createKnowledgeTools } = require(join(buildRoot, 'main/agent/tools/knowledge-tools.js'))
  // 假运行时：本测试不触发 execute
  const runtime = { runOne: async () => ({}), runMany: async () => [] }
  const tools = createSpecialistTools({
    cards: [],
    runtime,
    requestHandoff: async () => ({ ok: true, message: '' }),
    timeoutMs: 1000
  })
  const knowledge = createKnowledgeTools({ search: async () => ({}), fetchChunk: async () => ({}) })
  const catalog = buildToolCatalog([...tools, ...knowledge, { name: 'other_tool', description: '其他工具', source: 'local', inputSchema: {}, execute: async () => ({}) }])
  const alwaysLoaded = new Set(catalog.filter((item) => item.catalog.alwaysLoad).map((item) => item.name))
  // 四个专家协作工具全部常驻
  for (const name of ['delegate_to_specialist', 'delegate_parallel', 'handoff_to_specialist', 'search_specialists']) {
    assert.equal(alwaysLoaded.has(name), true, `${name} 应常驻工具目录`)
  }
  // 两个知识库工具全部常驻
  assert.equal(alwaysLoaded.has('knowledge_search'), true)
  assert.equal(alwaysLoaded.has('knowledge_fetch'), true)
  // 普通工具仍走动态目录，不被常驻
  assert.equal(alwaysLoaded.has('other_tool'), false)
})