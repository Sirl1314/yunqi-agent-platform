/**
 * 阶段 21S：联网搜索触发与强制搜索策略。
 * 参考 ReAct（外部 Observation 纠正参数记忆错误）与 Anthropic 工具使用建议：
 * 不把“要不要查”完全交给小模型自觉，系统识别事实型查询并优先要求/触发搜索工具。
 */
// 阶段 21S 热修：引入集中上限配置，约束系统代调搜索的 query 长度与精简回答字数
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
// 复用统一北京时间日期格式化，保证时效性 query 与提示词时间基准一致
import { formatBeijingDate } from '../../shared/time'

/**
 * 搜索工具名识别正则：覆盖内置 web_search 与 MCP tavily_search 等真正的搜索工具。
 * 阶段 21S 热修：收紧匹配边界，避免把 tavily_extract / tavily_crawl / tavily_map / tavily_research 误当搜索工具。
 */
const SEARCH_TOOL_PATTERN =
  /(^|__)(web[_-]?search|search[_-]?web|bing[_-]?search|google[_-]?search|duckduckgo[_-]?search|brave[_-]?search|serpapi[_-]?search|tavily[_-]?search)(_\d+)?$/i

/** 不应被误判为联网搜索的内部检索工具名正则。 */
const NON_WEB_SEARCH_PATTERN = /memory|skill_search|file_grep|file_glob|code_search/i

/** 对具体事实提问的问法关键词。 */
const FACTUAL_QUESTION_PATTERN =
  /(在哪|哪里|哪儿|位于|坐落|属于|是谁|谁是|是哪|什么大学|什么学校|哪个省|哪个市|哪座城市|哪所|地址|官网|电话|邮编|成立于|创办于|建于|始建于|什么时候成立|哪一年|哪年|多大|多高|多少|几月|几号|现任|校长|书记|院长|董事长|创始人|总经理|排名|第几|天气|气温|汇率|股价|票价|房价|价格|政策|法规|最新|新闻|版本|发布时间|上映|获奖|冠军|比分|赛况)/

/** 具体机构/地点/人物/产品等实体类别词。 */
const ENTITY_TERM_PATTERN =
  /(大学|学院|学校|中学|小学|医院|公司|企业|集团|银行|政府|博物馆|图书馆|公园|景区|酒店|机场|车站|大楼|机构|组织|协会|品牌|产品|型号|电影|电视剧|小说|歌曲|演员|歌手|明星|人物|总统|主席|教授|专家|城市|省份|县|区|街道)/

/** 用户用“知道/了解/认识……”询问实体知识的模式。 */
const ENTITY_KNOWLEDGE_PATTERN = /(知道|了解|认识|听说过|介绍一下|介绍下).*(吗|嘛|么|呢|？|\?|$)/

/** 用户质疑、纠正或反问实体事实的模式（例如“不是在南昌嘛”“你答错了”）。 */
const FACTUAL_REBUTTAL_PATTERN = /(不是|不对|应该是|答错|说错|搞错|错了吧).*(吗|嘛|么|呢|？|\?|$)|(?:不是|不对|应该是).*(?:吗|嘛|么)/

/** 用户明确要求联网搜索的模式。 */
const EXPLICIT_SEARCH_PATTERN = /(联网搜索|联网查|网页搜索|搜索一下|搜一下|查一下|帮我查|帮我搜|用\s*mcp.*搜|mcp.*搜索)/i

/** 明显的非事实任务开头，避免把写代码/创作任务误判成联网搜索。 */
const NON_FACTUAL_TASK_PATTERN = /^(帮我|请|麻烦)?\s*(写|编写|实现|开发|重构|修复|翻译|润色|生成|画|设计|总结|整理|安排|规划)(一个|一下|份|段|个)?/

/** 合并空白并去掉首尾空格，便于规则匹配。 */
function normalizeQuery(text: string): string {
  // 压缩连续空白
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * 判断用户消息是否属于应该先联网核实的具体事实查询。
 * 规则偏保守：纯问候、代码实现、创作任务不触发；实体 + 事实问法、时效性问题、明确要求搜索会触发。
 */
export function isFactualLookupQuery(text: string): boolean {
  // 规范化文本
  const query = normalizeQuery(text)
  // 空文本不触发
  if (!query) return false
  // 纯问候不触发
  if (/^(你好|您好|hi|hello|嗨|在吗|谢谢|感谢|好的|ok)[!！。.\s]*$/i.test(query)) return false
  // 用户明确要求联网/搜索时无条件触发
  if (EXPLICIT_SEARCH_PATTERN.test(query)) return true
  // 显式代码/创作任务且没有事实问法时不触发
  if (NON_FACTUAL_TASK_PATTERN.test(query) && !FACTUAL_QUESTION_PATTERN.test(query)) return false
  // 含具体实体且是“知道…吗/在哪里/哪个省”等问法时触发
  if (
    ENTITY_TERM_PATTERN.test(query) &&
    (FACTUAL_QUESTION_PATTERN.test(query) ||
      ENTITY_KNOWLEDGE_PATTERN.test(query) ||
      FACTUAL_REBUTTAL_PATTERN.test(query))
  ) {
    return true
  }
  // 明显时效性问题也触发
  if (/(最新|今天|今日|当前|最近|现在).*(新闻|政策|法规|价格|行情|天气|比分|排名|版本|汇率|股价)/.test(query)) return true
  // 其余不触发
  return false
}

/** 判断单个工具名是否属于联网搜索工具。 */
export function isWebSearchToolName(name: string): boolean {
  // 规范化工具名
  const text = String(name ?? '').trim()
  // 空名不算
  if (!text) return false
  // 内部检索工具排除
  if (NON_WEB_SEARCH_PATTERN.test(text)) return false
  // 名称命中搜索模式即算
  return SEARCH_TOOL_PATTERN.test(text)
}

/** 从当前可用工具中找出联网搜索工具名，按确定性优先排序（内置 web_search 优先）。 */
export function findSearchToolNames(tools: Array<{ name: string; description?: string }>): string[] {
  // 收集命中的工具名
  const names: string[] = []
  // 遍历可用工具
  for (const item of tools) {
    // 读取工具名
    const name = String(item.name ?? '').trim()
    // 空名跳过
    if (!name) continue
    // 内部检索工具不算联网搜索
    if (NON_WEB_SEARCH_PATTERN.test(name)) continue
    // 工具名命中搜索模式，或描述明确说明是联网搜索工具
    const matchedByName = SEARCH_TOOL_PATTERN.test(name)
    // 描述兜底只接受明确写联网/网页搜索的工具，避免误伤业务查询工具
    const matchedByDescription = /(联网搜索|网页搜索|web\s*search)/i.test(String(item.description ?? ''))
    // 命中就收集
    if (matchedByName || matchedByDescription) names.push(name)
  }
  // 内置 web_search 排最前，其余保持原顺序
  return names.sort((left, right) => {
    // web_search 权重更高
    const leftRank = left === 'web_search' ? 0 : 1
    // 右侧权重
    const rightRank = right === 'web_search' ? 0 : 1
    // 权重差即排序
    return leftRank - rightRank
  })
}

/** 构造事实查询的强制联网搜索提示，放入每步系统上下文顶部附近。 */
export function buildFactualSearchDirective(searchTools: string[]): string {
  // 列出一个首选工具即可，避免让模型在多个搜索工具间犹豫
  const preferred = searchTools[0] ?? 'web_search'
  // 返回强约束指令
  return [
    '【本轮强制联网搜索】系统判断当前问题是具体事实查询。',
    `在你给出最终回答前，必须先调用联网搜索工具 \`${preferred}\` 获取真实资料；未得到搜索结果前不得凭记忆直接下结论。`,
    '搜索完成后，回答中保留来源链接；如果最新搜索结果与历史回答或你的记忆冲突，必须以最新搜索结果为准并明确纠正。',
    '只有搜索工具失败或不可用时，才允许说明“无法联网核实”并给出已知信息。'
  ].join('\n')
}

/** 模型未调用搜索就直接回答时的系统纠偏消息（触发一次强制重试）。 */
export const FACTUAL_SEARCH_RETRY_MESSAGE =
  '【系统纠偏】这是具体事实查询，但你刚才没有调用联网搜索工具。现在必须立即调用搜索工具核实后再回答，不要复述刚才未核实的结论；若搜索工具调用失败，请如实说明无法核实的原因。'

/**
 * 阶段 21S 热修：为系统代调搜索构造简洁、明确的 query。
 * 小模型常把“你知道……吗？”这类口语问法原样传给搜索或被前缀稀释，这里去掉礼貌前缀与语气词，
 * 时效性问题自动补北京时间日期，并限制最大长度，避免 query 过长导致检索偏移。
 */
export function buildForcedSearchQuery(userQuery: string, now: Date = new Date()): string {
  // 合并空白并去掉首尾空格
  const original = normalizeQuery(userQuery)
  // 空问题直接返回空串，由调用方决定是否跳过系统代搜
  if (!original) return ''
  // 清理口语开头与结尾语气词，保留实体和事实问法
  let query = original
    // 去掉开头问候语与标点
    .replace(/^(?:请问|你好|喂)[，,\s]*/g, '')
    // 去掉“你知道/帮我搜一下”等口语引导词
    .replace(/^(?:你知道|你了解|你听说过|帮我查一下|帮我查查|帮我查|帮我搜一下|帮我搜|搜索一下|搜一下|查一下|联网搜索|网页搜索|告诉我)\s*/g, '')
    // 去掉结尾“吗/嘛/么/呢”及标点
    .replace(/[吗嘛么呢]\s*[？?。.!！]*$/g, '')
    // 去掉残留句末标点
    .replace(/[？?。.!！]+$/g, '')
    // 去掉首尾空白
    .trim()
  // 清理后过短或为空时回退原问题，避免把“介绍一下吗”之类清成空串
  if (query.length < 2) query = original
  // 相对时间问题且没有明确日期时补北京时间当天日期，提升搜索时效准确性
  if (
    /(今天|今日|最新|当前|最近|刚才|today|latest|current|recent)/i.test(query) &&
    !/\d{4}\s*[-/年]\s*\d{1,2}/.test(query)
  ) {
    // 在 query 开头补中文日期
    query = `${formatBeijingDate(now)} ${query}`
  }
  // 按集中配置截断，避免超长 query 影响检索质量
  return query.slice(0, AGENT_RUNTIME_LIMITS.searchQueryMaxChars)
}

/**
 * 阶段 21S 热修：系统代调搜索完成后的回答提示。
 * 本地小模型在无工具 schema 的精简步骤里直接依据真实搜索结果作答，要求先给结论、短回答并保留来源链接，
 * 同时明确禁止声称“无法提供链接”，避免再次出现答对事实却拒绝给链接的退化输出。
 */
export function buildForcedSearchAnswerGuide(): string {
  // 拼装强约束回答要求，作为系统提示词尾部高注意力段落
  return [
    '【系统已完成联网搜索】系统已代替你调用联网搜索工具并拿到真实结果（见上方工具结果）。',
    `请直接依据这些结果用简体中文回答：先给明确结论，再列出 2~3 条来源链接，全文控制在 ${AGENT_RUNTIME_LIMITS.compactSearchAnswerMaxChars} 字以内。`,
    '必须保留搜索结果中的完整 http/https 链接；不要声称无法搜索、无法提供链接或让用户自行复制；不要编造链接；如果工具结果失败或信息不足，如实说明无法确认的部分。'
  ].join('\n')
}