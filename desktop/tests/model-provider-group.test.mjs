/**
 * 模型提供商分组离线测试（node:test，不调用任何模型与云端接口）。
 * 覆盖：提供商预设保存与旧数据推断、模型选择器分组键/分组顺序/组内顺序、分组名称与条目副标题。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 从编译输出加载共享模型与分组纯函数
const require = createRequire(import.meta.url)
// 测试编译产物目录
const buildRoot = '../node_modules/.cache/agent-test-build'
// 加载预设解析纯函数
const { resolveProviderPresetId, providerPresetLabel } = require(`${buildRoot}/shared/models.js`)
// 加载选择器分组纯函数
const { resolveModelGroupKey, groupModelsForPicker, modelPickerMetaLabel } = require(`${buildRoot}/shared/model-groups.js`)

// 构造渲染层模型视图：只填分组需要用的字段，其余给默认值
function view(overrides) {
  // 合并默认字段与覆盖字段
  return {
    // 配置 ID
    id: overrides.id ?? overrides.modelId ?? 'id',
    // 显示名
    name: overrides.name ?? overrides.modelId ?? '模型',
    // 接口协议默认 OpenAI 兼容
    provider: overrides.provider ?? 'openai-compatible',
    // API 根地址默认 DeepSeek 官方地址
    baseUrl: overrides.baseUrl ?? 'https://api.deepseek.com/v1',
    // 真实模型 ID
    modelId: overrides.modelId ?? 'deepseek-chat',
    // 其余视图字段不是本次分组测试关注点，给兜底值
    hasApiKey: true,
    apiKeyHint: '',
    contextWindow: null,
    contextWindowOverride: null,
    contextBudget: null,
    contextCompressionMode: 'smart',
    supportsTools: true,
    supportsReasoning: true,
    defaultReasoningEffort: 'medium',
    isDefault: false,
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:00.000Z',
    reasoningLevels: null,
    // 覆盖字段放最后，允许覆盖以上任意字段
    ...overrides
  }
}

// 1. 提供商预设解析：保存值优先，旧数据按协议与地址兜底推断
test('提供商预设解析：DeepSeek 官方保存与旧数据推断都不归自定义', () => {
  // 新数据：用户在下拉框选了 DeepSeek，按保存的预设 ID 解析
  assert.equal(
    resolveProviderPresetId({ providerPresetId: 'deepseek', provider: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1' }),
    'deepseek'
  )
  // 旧数据：没有保存 providerPresetId，按 DeepSeek 官方地址推断
  assert.equal(
    resolveProviderPresetId({ provider: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1' }),
    'deepseek'
  )
  // 旧数据带末尾斜杠与大小写差异也能推断
  assert.equal(
    resolveProviderPresetId({ provider: 'openai-compatible', baseUrl: 'https://API.DeepSeek.com/v1/' }),
    'deepseek'
  )
  // OpenAI 官方协议与地址命中 openai 预设
  assert.equal(resolveProviderPresetId({ provider: 'openai', baseUrl: 'https://api.openai.com/v1' }), 'openai')
  // Ollama 本机地址命中 ollama 预设
  assert.equal(resolveProviderPresetId({ provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1' }), 'ollama')
  // 任意中转站地址匹配不到预设，归为自定义
  assert.equal(resolveProviderPresetId({ provider: 'openai-compatible', baseUrl: 'https://my-proxy.example.com/v1' }), 'custom')
  // 保存的预设 ID 与协议冲突（DeepSeek 预设却是 anthropic 协议）时丢弃保存值按地址兜底，防止串组
  assert.equal(
    resolveProviderPresetId({ providerPresetId: 'deepseek', provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' }),
    'anthropic'
  )
  // 未知预设 ID 也按协议与地址兜底
  assert.equal(
    resolveProviderPresetId({ providerPresetId: 'not-exist', provider: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1' }),
    'deepseek'
  )
})

// 2. 分组键：云端、本地、各官方提供商各自成组
test('模型分组键：DeepSeek 归 DeepSeek 组，不再全部归自定义', () => {
  // 云端目录模型归云端组
  assert.equal(resolveModelGroupKey(view({ provider: 'cloud-gateway', catalogScope: 'platform', baseUrl: 'http://1.2.3.4:8081/api/v1/llm/v1' })), 'cloud')
  // 手动云栖网关配置也归云端组
  assert.equal(resolveModelGroupKey(view({ provider: 'cloud-gateway', providerPresetId: 'cloud-gateway', baseUrl: 'http://localhost:8000/api/v1/llm/v1' })), 'cloud')
  // DeepSeek 官方模型按保存预设归 deepseek（即使地址是 localhost 反代也先看云端/预设）
  assert.equal(
    resolveModelGroupKey(view({ providerPresetId: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', modelId: 'deepseek-flash' })),
    'deepseek'
  )
  // 旧数据没有 providerPresetId 时按地址推断也归 deepseek
  assert.equal(resolveModelGroupKey(view({ baseUrl: 'https://api.deepseek.com/v1', modelId: 'deepseek-chat' })), 'deepseek')
  // 用户自己加的 OpenAI 兼容中转站归自定义组
  assert.equal(resolveModelGroupKey(view({ providerPresetId: 'custom', baseUrl: 'https://my-proxy.example.com/v1', modelId: 'gpt-4.1' })), 'custom')
  // Ollama 预设归本地组
  assert.equal(resolveModelGroupKey(view({ providerPresetId: 'ollama', baseUrl: 'http://localhost:11434/v1', modelId: 'qwen2.5:14b' })), 'local')
  // 自定义预设但填了本机地址也归本地组（LM Studio / vLLM 等本机服务）
  assert.equal(resolveModelGroupKey(view({ providerPresetId: 'custom', baseUrl: 'http://127.0.0.1:1234/v1', modelId: 'local-llm' })), 'local')
})

// 3. 分组结果：顺序固定（云端 → 本地 → 官方提供商 → 自定义），组内保持原顺序
test('模型分组结果：顺序固定且组内保持原顺序', () => {
  // 构造乱序输入：自定义、OpenAI、DeepSeek 两个、云端、Ollama 本地
  const items = [
    // 自定义中转
    view({ id: 'proxy', modelId: 'proxy-model', providerPresetId: 'custom', baseUrl: 'https://proxy.example.com/v1', name: '中转' }),
    // OpenAI 官方
    view({ id: 'oai', modelId: 'gpt-4.1', provider: 'openai', providerPresetId: 'openai', baseUrl: 'https://api.openai.com/v1', name: 'GPT' }),
    // DeepSeek 第二个模型（应排在第一个 DeepSeek 之后）
    view({ id: 'ds2', modelId: 'deepseek-flash', providerPresetId: 'deepseek', name: 'DeepSeek-Flash' }),
    // 云端目录模型
    view({ id: 'gateway:platform:cloud-chat', modelId: 'cloud-chat', provider: 'cloud-gateway', catalogScope: 'platform', baseUrl: 'http://1.2.3.4:8081/api/v1/llm/v1', name: '云端对话' }),
    // Ollama 本地模型
    view({ id: 'ollama', modelId: 'qwen2.5:14b', providerPresetId: 'ollama', baseUrl: 'http://localhost:11434/v1', name: '本地千问' }),
    // DeepSeek 第一个模型
    view({ id: 'ds1', modelId: 'deepseek-v4.1-flash-1214', providerPresetId: 'deepseek', name: 'DeepSeek-V4.1-Flash' })
  ]
  // 生成分组
  const groups = groupModelsForPicker(items)
  // 分组顺序：云端 → 本地 → DeepSeek → OpenAI → 自定义
  assert.deepEqual(groups.map((group) => group.key), ['cloud', 'local', 'deepseek', 'openai', 'custom'])
  // 分组展示名取真实提供商名称
  assert.deepEqual(groups.map((group) => group.label), ['云端模型', '本地', 'DeepSeek 深度求索', 'OpenAI', '自定义 OpenAI 兼容接口'])
  // DeepSeek 组内保持输入顺序
  assert.deepEqual(groups.find((group) => group.key === 'deepseek').items.map((item) => item.id), ['ds2', 'ds1'])
  // 没有任何模型属于误分类的自定义组，只有真正选手自定义预设的中转模型
  assert.deepEqual(groups.find((group) => group.key === 'custom').items.map((item) => item.id), ['proxy'])
  // 空列表返回空分组
  assert.deepEqual(groupModelsForPicker([]), [])
})

// 4. 分组展示名与条目副标题
test('分组名与条目副标题：组头是提供商名，条目只补充真实模型 ID', () => {
  // DeepSeek 预设展示名
  assert.equal(providerPresetLabel('deepseek'), 'DeepSeek 深度求索')
  // 自定义预设展示名
  assert.equal(providerPresetLabel('custom'), '自定义 OpenAI 兼容接口')
  // 未知预设按协议兜底
  assert.equal(providerPresetLabel('unknown', 'anthropic'), 'Anthropic')
  // 本地组条目副标题标明本地运行
  assert.equal(modelPickerMetaLabel(view({ modelId: 'qwen2.5:14b' }), 'local'), '本地 · qwen2.5:14b')
  // 官方提供商组条目副标题只展示真实模型 ID
  assert.equal(modelPickerMetaLabel(view({ modelId: 'deepseek-flash' }), 'deepseek'), 'deepseek-flash')
})