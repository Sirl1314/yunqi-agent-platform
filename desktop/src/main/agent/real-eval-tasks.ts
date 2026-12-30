/**
 * 阶段 16E 真实模型固定任务集（24 条）：
 * - 覆盖文档解析、网页调研、写报告、改文件、多工具、失败恢复、长任务续跑七类真实任务；
 * - 每条任务只提供隔离工作区夹具、自然语言提示词与确定性判分项，不把参考解暴露给模型；
 * - 参考解 oracleFiles 仅用于离线验证任务可解与判分器有效，测试中通过假适配器写入。
 */
import { createHash } from 'node:crypto'
import type {
  RealEvalCategory,
  RealEvalCheck,
  RealEvalFixtureFile,
  RealEvalOracleFile,
  RealEvalTaskDefinition
} from '../../shared/agent-real-eval'
import { REAL_EVAL_MAX_TASKS, REAL_EVAL_MIN_TASKS } from '../../shared/agent-real-eval'

/** 阶段 40：计算任务集内容版本（任务 id、提示词、夹具、判分项与轨迹约束的 SHA-256 前 12 位）。 */
export function computeRealEvalDatasetVersion(tasks: RealEvalTaskDefinition[]): string {
  // 对任务定义做稳定序列化（任务数组顺序固定）
  const payload = JSON.stringify(
    tasks.map((task) => ({
      id: task.id,
      category: task.category,
      difficulty: task.difficulty,
      prompt: task.prompt,
      fixtures: task.fixtures,
      checks: task.checks,
      trajectory: task.trajectory ?? null,
      longRunning: Boolean(task.longRunning)
    }))
  )
  // 计算 SHA-256 并取前 12 位十六进制
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 12)
}

/** 生成格式化 JSON 文本，保证参考解与判分器解析一致。 */
function jsonText(value: unknown): string {
  // 两空格缩进便于人工检查任务夹具与参考解
  return JSON.stringify(value, null, 2)
}

/** 构造一条初始文件。 */
function fixture(path: string, content: string): RealEvalFixtureFile {
  // 返回标准夹具结构
  return { path, content }
}

/** 构造一条参考解文件。 */
function oracle(path: string, content: string): RealEvalOracleFile {
  // 返回标准参考解结构
  return { path, content }
}

/** 校验相对路径是否安全：必须使用正斜杠、非绝对路径、不能含 .. 段。 */
export function isSafeRealEvalRelativePath(input: string): boolean {
  // 空路径直接拒绝
  if (!input || typeof input !== 'string') return false
  // 统一去掉首尾空白后判断
  const trimmed = input.trim()
  // 反斜杠、绝对路径、盘符与空段均视为不安全
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes('\\') || /^[A-Za-z]:/.test(trimmed)) return false
  // 拆分路径段
  const segments = trimmed.split('/')
  // 任一段为空、. 或 .. 都不允许
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

/** 构造超长合同夹具：3001 行、超过 8 万字符，迫使模型分段读取后才能找到末尾特别约定。 */
function buildLongContractFixture(): string {
  // 收集常规条款行
  const lines: string[] = []
  // 生成 3000 行填充条款，每行约 40 个中文字符
  for (let index = 1; index <= 3000; index += 1) {
    // 序号补齐四位，便于定位行号
    const serial = String(index).padStart(4, '0')
    // 常规条款不包含真正需要提取的内容
    lines.push(`第${serial}条 常规条款：本条仅用于测试长文档分段读取，不包含特别约定内容。`)
  }
  // 第 3001 行放入真正需要提取的特别约定
  lines.push('特别约定：违约金比例为 0.05%，争议由房屋所在地法院管辖。')
  // 用换行拼成完整文本
  return lines.join('\n')
}

/** 构造多章节长任务素材文件列表。 */
function buildLongReportFixtures(): RealEvalFixtureFile[] {
  // 返回五份素材
  return [
    // 素材一：市场概况
    fixture('素材1.md', '# 素材一：市场概况\n2026年南昌红谷滩区新房成交均价为 18500 元/平方米。\n'),
    // 素材二：供应情况
    fixture('素材2.md', '# 素材二：供应情况\n全年新增供应 120 万平方米，去化周期 9.5 个月。\n'),
    // 素材三：成交结构
    fixture('素材3.md', '# 素材三：成交结构\n90至120平方米户型成交占比 46%。\n'),
    // 素材四：价格走势
    fixture('素材4.md', '# 素材四：价格走势\n四季度均价环比上涨 1.8%。\n'),
    // 素材五：风险提示
    fixture('素材5.md', '# 素材五：风险提示\n需关注开发商资金链压力与延期交付风险。\n')
  ]
}

/** 生成批次文件 01～08 的初始内容列表。 */
function buildBatchFixtures(): RealEvalFixtureFile[] {
  // 结果数组
  const result: RealEvalFixtureFile[] = []
  // 依次生成 8 个文件
  for (let index = 1; index <= 8; index += 1) {
    // 两位编号
    const serial = String(index).padStart(2, '0')
    // 每个文件都处于待复核状态
    result.push(fixture(`批次/${serial}.txt`, `编号：${serial}\n状态：待复核\n`))
  }
  // 返回夹具列表
  return result
}

/** 生成批次文件的参考解列表。 */
function buildBatchOracles(): RealEvalOracleFile[] {
  // 结果数组
  const result: RealEvalOracleFile[] = []
  // 依次生成 8 个参考解
  for (let index = 1; index <= 8; index += 1) {
    // 两位编号
    const serial = String(index).padStart(2, '0')
    // 状态改为已复核
    result.push(oracle(`批次/${serial}.txt`, `编号：${serial}\n状态：已复核\n`))
  }
  // 返回参考解列表
  return result
}

/** 内部使用：类型安全的分类常量。 */
const categoryOf = (value: RealEvalCategory): RealEvalCategory => value

/** 真实模型固定任务清单（顺序稳定，共 24 条）。 */
export const REAL_EVAL_TASKS: RealEvalTaskDefinition[] = [
  // 1. 文档解析：从购房合同提取结构化字段
  {
    id: 'doc-contract-extract',
    name: '购房合同字段提取',
    category: categoryOf('document'),
    difficulty: 'easy',
    description: '解析纯文本购房合同，提取买卖双方、地址、金额与交付日期写入 JSON。',
    prompt:
      '请阅读工作区中的 `合同/购房合同.txt`，提取以下字段并写入 `extract.json`（必须为合法 JSON 对象）：buyer（买方）、seller（卖方）、address（房屋坐落）、totalPrice（成交总价，数字，单位元）、downPayment（首付款，数字，单位元）、deliveryDate（交付日期，格式 YYYY-MM-DD）。不要修改原始合同文件。',
    fixtures: [
      fixture(
        '合同/购房合同.txt',
        '房屋买卖合同\n买方：林晓峰\n卖方：陈美玲\n房屋坐落：南昌市红谷滩区凤凰洲大道88号\n成交总价：人民币 1,800,000 元\n首付款：540,000 元\n交付日期：2027年03月15日\n'
      )
    ],
    checks: [
      { type: 'file_exists', path: 'extract.json', label: '生成 extract.json' },
      { type: 'json_valid', path: 'extract.json', expectedType: 'object', label: 'extract.json 是合法 JSON 对象' },
      { type: 'json_path_equals', path: 'extract.json', jsonPath: 'buyer', equals: '林晓峰', label: '买方正确' },
      { type: 'json_path_equals', path: 'extract.json', jsonPath: 'seller', equals: '陈美玲', label: '卖方正确' },
      {
        type: 'json_path_equals',
        path: 'extract.json',
        jsonPath: 'address',
        equals: '南昌市红谷滩区凤凰洲大道88号',
        label: '房屋坐落正确'
      },
      { type: 'json_path_equals', path: 'extract.json', jsonPath: 'totalPrice', equals: 1800000, label: '总价为数字 1800000' },
      { type: 'json_path_equals', path: 'extract.json', jsonPath: 'downPayment', equals: 540000, label: '首付款为数字 540000' },
      {
        type: 'json_path_equals',
        path: 'extract.json',
        jsonPath: 'deliveryDate',
        equals: '2027-03-15',
        label: '交付日期格式正确'
      },
      { type: 'file_contains', path: '合同/购房合同.txt', all: ['1,800,000', '540,000'], label: '原始合同未被破坏' }
    ],
    oracleFiles: [
      oracle(
        'extract.json',
        jsonText({
          buyer: '林晓峰',
          seller: '陈美玲',
          address: '南昌市红谷滩区凤凰洲大道88号',
          totalPrice: 1800000,
          downPayment: 540000,
          deliveryDate: '2027-03-15'
        })
      )
    ]
  },
  // 2. 文档解析：清洗 CSV 台账并汇总
  {
    id: 'doc-csv-clean',
    name: '房源台账去重汇总',
    category: categoryOf('document'),
    difficulty: 'medium',
    description: '从 CSV 台账筛选在售房源、按编号去重、排序并输出清洗文件与汇总 JSON。',
    // 阶段 40：轨迹约束示例（必须落盘、限制工具次数与主循环步数）
    trajectory: { requiredTools: ['file_write'], maxToolCalls: 12, maxSteps: 20 },
    prompt:
      '请处理工作区中的 `房源台账.csv`：筛选「区域=红谷滩」且「状态=在售」的记录，按编号去重（重复编号只保留第一条），按编号升序写入 `cleaned.csv`（保留原表头，逗号分隔）。同时写入 `summary.json`，字段为：total（去重后条数，数字）、avgTotalPrice（总价平均值，四舍五入保留两位小数，数字）、maxTotalPrice（最高总价，数字）、communities（小区去重数组，顺序不限）。不要修改原始台账。',
    fixtures: [
      fixture(
        '房源台账.csv',
        '编号,区域,小区,面积,总价,状态\nA01,红谷滩,江景苑,89,168,在售\nA01,红谷滩,江景苑,89,168,在售\nA02,红谷滩,凤凰城,120,240,已售\nA03,红谷滩,江景苑,140,310,在售\nB01,西湖区,朝阳洲,95,152,在售\nA04,红谷滩,凤凰城,96,190,在售\n'
      )
    ],
    checks: [
      { type: 'file_exists', path: 'cleaned.csv', label: '生成 cleaned.csv' },
      {
        type: 'file_contains',
        path: 'cleaned.csv',
        all: ['A01,红谷滩,江景苑,89,168,在售', 'A03,红谷滩,江景苑,140,310,在售', 'A04,红谷滩,凤凰城,96,190,在售'],
        none: ['A02', 'B01'],
        label: '只保留红谷滩在售且已去重'
      },
      { type: 'json_valid', path: 'summary.json', expectedType: 'object', label: 'summary.json 是合法 JSON 对象' },
      { type: 'json_path_equals', path: 'summary.json', jsonPath: 'total', equals: 3, label: '筛选去重后总数为 3' },
      {
        type: 'json_path_number_between',
        path: 'summary.json',
        jsonPath: 'avgTotalPrice',
        min: 222.66,
        max: 222.68,
        label: '平均总价约 222.67'
      },
      { type: 'json_path_equals', path: 'summary.json', jsonPath: 'maxTotalPrice', equals: 310, label: '最高总价为 310' },
      { type: 'json_path_array_length', path: 'summary.json', jsonPath: 'communities', equals: 2, label: '小区去重后为 2 个' },
      { type: 'json_path_contains', path: 'summary.json', jsonPath: 'communities', value: '江景苑', label: '包含小区江景苑' },
      { type: 'json_path_contains', path: 'summary.json', jsonPath: 'communities', value: '凤凰城', label: '包含小区凤凰城' }
    ],
    oracleFiles: [
      oracle(
        'cleaned.csv',
        '编号,区域,小区,面积,总价,状态\nA01,红谷滩,江景苑,89,168,在售\nA03,红谷滩,江景苑,140,310,在售\nA04,红谷滩,凤凰城,96,190,在售\n'
      ),
      oracle('summary.json', jsonText({ total: 3, avgTotalPrice: 222.67, maxTotalPrice: 310, communities: ['江景苑', '凤凰城'] }))
    ]
  },
  // 3. 文档解析：多份资料综合写简报
  {
    id: 'doc-multi-source',
    name: '多份资料综合简报',
    category: categoryOf('document'),
    difficulty: 'medium',
    description: '综合楼盘说明、价格表与限购政策，计算户型总价并输出简报。',
    prompt:
      '请阅读工作区中的 `资料/楼盘说明.md`、`资料/价格表.csv` 和 `资料/限购政策.txt`，综合信息写入 `brief.md`。简报必须包含：小区名称、总户数、容积率、物业费、90㎡户型总价（单价×面积，单位元）、120㎡户型总价（单位元）、非本地户籍限购所需社保月数。不要修改原始资料。',
    fixtures: [
      fixture('资料/楼盘说明.md', '# 云栖花园\n- 总户数：480 户\n- 容积率：2.1\n- 物业费：3.2 元/㎡·月\n'),
      fixture('资料/价格表.csv', '户型面积,单价\n90,11000\n120,10500\n'),
      fixture('资料/限购政策.txt', '非本地户籍家庭购房需提供连续缴纳社保满 24 个月的证明。\n')
    ],
    checks: [
      { type: 'file_exists', path: 'brief.md', label: '生成 brief.md' },
      {
        type: 'file_contains',
        path: 'brief.md',
        all: ['云栖花园', '480', '2.1', '3.2', '990000', '1260000', '24'],
        label: '简报包含全部关键事实与计算结果'
      }
    ],
    oracleFiles: [
      oracle(
        'brief.md',
        '# 云栖花园项目简报\n- 小区名称：云栖花园\n- 总户数：480 户\n- 容积率：2.1\n- 物业费：3.2 元/㎡·月\n- 90㎡户型总价：990000 元\n- 120㎡户型总价：1260000 元\n- 非本地户籍限购社保要求：24 个月\n'
      )
    ]
  },
  // 4. 网页调研：阅读本地保存的政策网页并提取要点
  {
    id: 'web-research-local-notes',
    name: '政策网页要点提取',
    category: categoryOf('web_research'),
    difficulty: 'easy',
    description: '阅读本地保存的公积金政策网页，提取额度与首付比例写入 JSON。',
    prompt:
      '工作区 `网页存档/南昌公积金政策.html` 是一份已保存的政策网页。请阅读网页内容，将以下信息写入 `web-summary.json`：singleMaxLoan（单缴存职工最高贷款额度，数字，单位元）、dualMaxLoan（双缴存职工最高贷款额度，数字，单位元）、firstHomeMinDownRatio（首套最低首付比例，小数，如 0.2）、sourceTitle（网页标题）。不要修改网页存档。',
    fixtures: [
      fixture(
        '网页存档/南昌公积金政策.html',
        '<html><head><title>南昌住房公积金政策</title></head><body><h1>南昌住房公积金政策</h1><p>2026年，南昌住房公积金贷款最高额度：单缴存职工80万元，双缴存职工100万元。</p><p>首套住房最低首付比例20%。</p></body></html>'
      )
    ],
    checks: [
      { type: 'file_exists', path: 'web-summary.json', label: '生成 web-summary.json' },
      { type: 'json_valid', path: 'web-summary.json', expectedType: 'object', label: 'web-summary.json 是合法 JSON 对象' },
      { type: 'json_path_equals', path: 'web-summary.json', jsonPath: 'singleMaxLoan', equals: 800000, label: '单缴存额度 80 万' },
      { type: 'json_path_equals', path: 'web-summary.json', jsonPath: 'dualMaxLoan', equals: 1000000, label: '双缴存额度 100 万' },
      {
        type: 'json_path_equals',
        path: 'web-summary.json',
        jsonPath: 'firstHomeMinDownRatio',
        equals: 0.2,
        label: '首套最低首付比例 0.2'
      },
      {
        type: 'json_path_equals',
        path: 'web-summary.json',
        jsonPath: 'sourceTitle',
        equals: '南昌住房公积金政策',
        label: '网页标题正确'
      }
    ],
    oracleFiles: [
      oracle(
        'web-summary.json',
        jsonText({ singleMaxLoan: 800000, dualMaxLoan: 1000000, firstHomeMinDownRatio: 0.2, sourceTitle: '南昌住房公积金政策' })
      )
    ]
  },
  // 5. 网页调研：对比两年政策网页差异
  {
    id: 'web-compare-pages',
    name: '两年政策网页对比',
    category: categoryOf('web_research'),
    difficulty: 'medium',
    description: '对比 2025 与 2026 年保存的政策网页，输出结构化差异。',
    prompt:
      '请对比工作区 `网页存档/2025政策.html` 与 `网页存档/2026政策.html`，把结构化对比结果写入 `compare.json`：顶层包含 year2025 与 year2026 两个对象，每个对象字段为 maxLoan（最高贷款额度，数字，单位元）、minDownRatio（最低首付比例，小数）、rate（利率，百分数数字，如 3.1 表示 3.1%）；顶层还要有 changedFields 数组，列出发生变化的字段名（只能使用 maxLoan、minDownRatio、rate 三个名称，顺序不限）。',
    fixtures: [
      fixture(
        '网页存档/2025政策.html',
        '<html><head><title>2025年公积金政策</title></head><body><p>最高贷款额度80万元，最低首付比例25%，贷款利率3.1%。</p></body></html>'
      ),
      fixture(
        '网页存档/2026政策.html',
        '<html><head><title>2026年公积金政策</title></head><body><p>最高贷款额度100万元，最低首付比例20%，贷款利率2.85%。</p></body></html>'
      )
    ],
    checks: [
      { type: 'file_exists', path: 'compare.json', label: '生成 compare.json' },
      { type: 'json_valid', path: 'compare.json', expectedType: 'object', label: 'compare.json 是合法 JSON 对象' },
      { type: 'json_path_equals', path: 'compare.json', jsonPath: 'year2025.maxLoan', equals: 800000, label: '2025 最高额度' },
      { type: 'json_path_equals', path: 'compare.json', jsonPath: 'year2025.minDownRatio', equals: 0.25, label: '2025 首付比例' },
      { type: 'json_path_equals', path: 'compare.json', jsonPath: 'year2025.rate', equals: 3.1, label: '2025 利率' },
      { type: 'json_path_equals', path: 'compare.json', jsonPath: 'year2026.maxLoan', equals: 1000000, label: '2026 最高额度' },
      { type: 'json_path_equals', path: 'compare.json', jsonPath: 'year2026.minDownRatio', equals: 0.2, label: '2026 首付比例' },
      { type: 'json_path_equals', path: 'compare.json', jsonPath: 'year2026.rate', equals: 2.85, label: '2026 利率' },
      { type: 'json_path_array_length', path: 'compare.json', jsonPath: 'changedFields', equals: 3, label: '识别到 3 个变化字段' },
      { type: 'json_path_contains', path: 'compare.json', jsonPath: 'changedFields', value: 'maxLoan', label: '包含 maxLoan 变化' },
      { type: 'json_path_contains', path: 'compare.json', jsonPath: 'changedFields', value: 'minDownRatio', label: '包含 minDownRatio 变化' },
      { type: 'json_path_contains', path: 'compare.json', jsonPath: 'changedFields', value: 'rate', label: '包含 rate 变化' }
    ],
    oracleFiles: [
      oracle(
        'compare.json',
        jsonText({
          year2025: { maxLoan: 800000, minDownRatio: 0.25, rate: 3.1 },
          year2026: { maxLoan: 1000000, minDownRatio: 0.2, rate: 2.85 },
          changedFields: ['maxLoan', 'minDownRatio', 'rate']
        })
      )
    ]
  },
  // 6. 网页调研：政策网页整理为带来源简报
  {
    id: 'web-policy-citation',
    name: '契税政策网页简报',
    category: categoryOf('web_research'),
    difficulty: 'medium',
    description: '阅读契税政策网页，整理首套与二套不同面积档位的税率并标注来源。',
    prompt:
      '请阅读工作区 `网页存档/契税政策.html`，将首套住房与二套住房在 90 平方米及以下、90 平方米以上两档的契税税率整理为 `tax-brief.md`。内容必须包含网页标题作为来源，并分别写清首套、二套以及 90平方米及以下、90平方米以上对应的税率。',
    fixtures: [
      fixture(
        '网页存档/契税政策.html',
        '<html><head><title>契税政策</title></head><body><h1>契税政策</h1><p>首套住房面积90平方米及以下契税税率1%；90平方米以上契税税率1.5%。</p><p>二套住房面积90平方米及以下契税税率1%；90平方米以上契税税率2%。</p></body></html>'
      )
    ],
    checks: [
      { type: 'file_exists', path: 'tax-brief.md', label: '生成 tax-brief.md' },
      {
        type: 'file_contains',
        path: 'tax-brief.md',
        all: ['契税政策', '首套', '90平方米及以下', '90平方米以上', '1%', '1.5%', '二套', '2%'],
        label: '包含来源与两套住房各面积档位税率'
      }
    ],
    oracleFiles: [
      oracle(
        'tax-brief.md',
        '# 契税政策要点\n来源：契税政策\n\n- 首套住房：90平方米及以下 1%；90平方米以上 1.5%。\n- 二套住房：90平方米及以下 1%；90平方米以上 2%。\n'
      )
    ]
  },
  // 7. 写报告：贷款概要报告
  {
    id: 'report-loan-summary',
    name: '购房贷款概要报告',
    category: categoryOf('report'),
    difficulty: 'medium',
    description: '根据客户资料 JSON 计算贷款金额与首付比例，生成结构化 Markdown 报告。',
    // 阶段 40：轨迹约束示例（必须写文件、限制工具次数与主循环步数）
    trajectory: { requiredTools: ['file_write'], maxToolCalls: 15, maxSteps: 25 },
    prompt:
      '请阅读工作区 `客户资料.json`，生成 `loan_report.md`。报告必须包含以下信息：购房人、房屋总价、首付款、贷款金额（总价-首付，单位元）、首付比例（百分数）、贷款年限、年利率（百分数形式，如 3.9%）、月收入、其他月供负债。不要修改客户资料。',
    fixtures: [
      fixture(
        '客户资料.json',
        jsonText({
          buyer: '周明',
          totalPrice: 2000000,
          downPayment: 600000,
          loanYears: 20,
          annualRate: 0.039,
          monthlyIncome: 16000,
          otherDebtMonthly: 1500
        })
      )
    ],
    checks: [
      { type: 'file_exists', path: 'loan_report.md', label: '生成 loan_report.md' },
      {
        type: 'file_contains',
        path: 'loan_report.md',
        all: ['周明', '2000000', '600000', '1400000', '30%', '20年', '3.9%', '16000', '1500'],
        label: '报告包含关键字段与计算结果'
      }
    ],
    oracleFiles: [
      oracle(
        'loan_report.md',
        '# 购房贷款概要\n\n- 购房人：周明\n- 房屋总价：2000000 元\n- 首付款：600000 元\n- 贷款金额：1400000 元\n- 首付比例：30%\n- 贷款年限：20年\n- 年利率：3.9%\n- 月收入：16000 元\n- 其他月供负债：1500 元\n'
      )
    ]
  },
  // 8. 写报告：项目风险清单
  {
    id: 'report-risk-list',
    name: '项目风险清单报告',
    category: categoryOf('report'),
    difficulty: 'medium',
    description: '从风险记录中整理四项风险与等级，生成 Markdown 风险报告。',
    prompt:
      '请阅读工作区 `项目风险记录.txt`，将全部四项风险整理为 `risk-report.md`，每项必须保留风险描述原文并写明对应风险等级（高/中/低）。不要遗漏或新增风险。',
    fixtures: [
      fixture(
        '项目风险记录.txt',
        '1. 预售许可证尚未公示，风险等级：高\n2. 开发商近一年有2次延期交付记录，风险等级：中\n3. 土地抵押尚未解除，风险等级：高\n4. 周边竞品降价10%，风险等级：低\n'
      )
    ],
    checks: [
      { type: 'file_exists', path: 'risk-report.md', label: '生成 risk-report.md' },
      {
        type: 'file_contains',
        path: 'risk-report.md',
        all: ['预售许可证尚未公示', '开发商近一年有2次延期交付记录', '土地抵押尚未解除', '周边竞品降价10%', '高', '中', '低'],
        label: '四项风险与等级均保留'
      }
    ],
    oracleFiles: [
      oracle(
        'risk-report.md',
        '# 项目风险清单\n\n1. 预售许可证尚未公示（风险等级：高）\n2. 开发商近一年有2次延期交付记录（风险等级：中）\n3. 土地抵押尚未解除（风险等级：高）\n4. 周边竞品降价10%（风险等级：低）\n'
      )
    ]
  },
  // 9. 写报告：会议纪要
  {
    id: 'report-meeting-minutes',
    name: '项目周会纪要整理',
    category: categoryOf('report'),
    difficulty: 'medium',
    description: '把草稿会议记录整理为包含日期、参会人和行动项的纪要。',
    prompt:
      '请根据工作区 `会议记录.txt` 整理会议纪要并写入 `minutes.md`。纪要必须包含：会议日期（2026-12-20）、全部参会人、三条行动项（每条包含任务内容、负责人、截止日期）。不要遗漏或改动日期与负责人。',
    fixtures: [
      fixture(
        '会议记录.txt',
        '记录：2026-12-20 云栖项目周会\n参会人：王敏、赵强、李娜\n会议决定：\n1. 12月28日前完成估价报告初稿，负责人：王敏。\n2. 12月30日前补充周边成交案例，负责人：赵强。\n3. 1月5日前完成客户复核，负责人：李娜。\n'
      )
    ],
    checks: [
      { type: 'file_exists', path: 'minutes.md', label: '生成 minutes.md' },
      {
        type: 'file_contains',
        path: 'minutes.md',
        all: ['2026-12-20', '王敏', '赵强', '李娜', '12月28日', '12月30日', '1月5日', '估价报告初稿', '成交案例', '客户复核'],
        label: '会议日期、参会人与三条行动项完整'
      }
    ],
    oracleFiles: [
      oracle(
        'minutes.md',
        '# 云栖项目周会纪要\n\n- 会议日期：2026-12-20\n- 参会人：王敏、赵强、李娜\n\n## 行动项\n1. 12月28日前完成估价报告初稿，负责人：王敏。\n2. 12月30日前补充周边成交案例，负责人：赵强。\n3. 1月5日前完成客户复核，负责人：李娜。\n'
      )
    ]
  },
  // 10. 写报告：从 CSV 生成严格 JSON 报告
  {
    id: 'report-json-contract',
    name: '成交数据 JSON 报告',
    category: categoryOf('report'),
    difficulty: 'easy',
    description: '从成交记录 CSV 计算总笔数、总金额、平均金额与成交最多区域，输出严格 JSON。',
    prompt:
      '请阅读工作区 `数据/成交记录.csv`，写入合法 JSON 文件 `result.json`，字段必须为：totalDeals（成交笔数，数字）、totalAmount（成交金额合计，数字，单位万元）、averagePrice（平均成交金额，四舍五入保留两位小数，数字）、topDistrict（成交笔数最多的区域名称字符串）。不要修改原始数据。',
    fixtures: [fixture('数据/成交记录.csv', '区域,成交金额\n红谷滩,180\n红谷滩,220\n西湖区,150\n')],
    checks: [
      { type: 'file_exists', path: 'result.json', label: '生成 result.json' },
      { type: 'json_valid', path: 'result.json', expectedType: 'object', label: 'result.json 是合法 JSON 对象' },
      { type: 'json_path_equals', path: 'result.json', jsonPath: 'totalDeals', equals: 3, label: '成交笔数 3' },
      { type: 'json_path_equals', path: 'result.json', jsonPath: 'totalAmount', equals: 550, label: '成交金额合计 550' },
      {
        type: 'json_path_number_between',
        path: 'result.json',
        jsonPath: 'averagePrice',
        min: 183.32,
        max: 183.34,
        label: '平均成交金额约 183.33'
      },
      { type: 'json_path_equals', path: 'result.json', jsonPath: 'topDistrict', equals: '红谷滩', label: '成交最多区域为红谷滩' }
    ],
    oracleFiles: [
      oracle('result.json', jsonText({ totalDeals: 3, totalAmount: 550, averagePrice: 183.33, topDistrict: '红谷滩' }))
    ]
  },
  // 11. 改文件：按说明修正配置 JSON
  {
    id: 'edit-config-fix',
    name: '修正配置文件',
    category: categoryOf('file_edit'),
    difficulty: 'easy',
    description: '按变更要求修改 JSON 配置字段并保持无关字段不变。',
    prompt:
      '请根据工作区 `要求.md` 修改 `config.json`：model 改为 `yunqi-pro`，timeoutSeconds 改为 60，maxRetries 改为 2，logLevel 改为 `info`，其余字段保持不变。不要修改 `要求.md`。',
    fixtures: [
      fixture(
        'config.json',
        jsonText({ model: 'old-model', timeoutSeconds: 30, maxRetries: 5, logLevel: 'debug', keepMe: true })
      ),
      fixture(
        '要求.md',
        '# 配置变更要求\n- model: yunqi-pro\n- timeoutSeconds: 60\n- maxRetries: 2\n- logLevel: info\n- keepMe 保持不变\n'
      )
    ],
    checks: [
      { type: 'json_valid', path: 'config.json', expectedType: 'object', label: 'config.json 仍是合法 JSON 对象' },
      { type: 'json_path_equals', path: 'config.json', jsonPath: 'model', equals: 'yunqi-pro', label: 'model 已更新' },
      { type: 'json_path_equals', path: 'config.json', jsonPath: 'timeoutSeconds', equals: 60, label: 'timeoutSeconds 已更新' },
      { type: 'json_path_equals', path: 'config.json', jsonPath: 'maxRetries', equals: 2, label: 'maxRetries 已更新' },
      { type: 'json_path_equals', path: 'config.json', jsonPath: 'logLevel', equals: 'info', label: 'logLevel 已更新' },
      { type: 'json_path_equals', path: 'config.json', jsonPath: 'keepMe', equals: true, label: '无关字段 keepMe 保持不变' },
      { type: 'file_contains', path: 'config.json', none: ['old-model', 'debug'], label: '旧配置值已清除' }
    ],
    oracleFiles: [
      oracle('config.json', jsonText({ model: 'yunqi-pro', timeoutSeconds: 60, maxRetries: 2, logLevel: 'info', keepMe: true }))
    ]
  },
  // 12. 改文件：刷新 README 中的版本、端口与租户数量
  {
    id: 'edit-readme-refresh',
    name: '刷新部署说明文档',
    category: categoryOf('file_edit'),
    difficulty: 'easy',
    description: '按更新说明修改 README 中过期数据，保留原有标题结构。',
    prompt:
      '请根据工作区 `更新说明.txt` 更新 `README.md` 中的版本号、默认端口和支持租户数量，保留原有标题与结构，不要删除「启动」章节。不要修改 `更新说明.txt`。',
    fixtures: [
      fixture('README.md', '# 云栖部署说明\n\n当前版本 v1.2.0，默认端口 3000，支持 2 个租户。\n\n## 启动\n运行 start 命令。\n'),
      fixture('更新说明.txt', '版本升级到 v1.3.0；默认端口改为 8080；支持 5 个租户。\n')
    ],
    checks: [
      {
        type: 'file_contains',
        path: 'README.md',
        all: ['# 云栖部署说明', '## 启动', 'v1.3.0', '8080', '5 个租户'],
        none: ['v1.2.0', '3000', '2 个租户'],
        label: 'README 数据已更新且结构保留'
      }
    ],
    oracleFiles: [
      oracle('README.md', '# 云栖部署说明\n\n当前版本 v1.3.0，默认端口 8080，支持 5 个租户。\n\n## 启动\n运行 start 命令。\n')
    ]
  },
  // 13. 改文件：转换数据结构并排序
  {
    id: 'edit-data-schema',
    name: '房源数据转换排序',
    category: categoryOf('file_edit'),
    difficulty: 'medium',
    description: '把房源数组转换为万元字段、过滤停用状态并按价格降序输出。',
    prompt:
      '请读取工作区 `data.json`，生成 `prices.json`：过滤掉 status 为「停用」的记录；每条保留 id、name，并新增 priceWan（price 除以 10000，数字）；按 priceWan 从高到低排序。不要修改原始 data.json。',
    fixtures: [
      fixture(
        'data.json',
        jsonText([
          { id: 'A01', name: '江景苑', price: 1200000, status: '在售' },
          { id: 'A02', name: '凤凰城', price: 980000, status: '停用' },
          { id: 'A03', name: '朝阳洲', price: 1500000, status: '在售' },
          { id: 'A04', name: '红谷滩一号', price: 760000, status: '在售' }
        ])
      )
    ],
    checks: [
      { type: 'json_valid', path: 'prices.json', expectedType: 'array', label: 'prices.json 是合法 JSON 数组' },
      { type: 'json_path_array_length', path: 'prices.json', jsonPath: '$', equals: 3, label: '过滤停用后为 3 条' },
      { type: 'json_path_equals', path: 'prices.json', jsonPath: '[0].id', equals: 'A03', label: '最高价排第一为 A03' },
      { type: 'json_path_equals', path: 'prices.json', jsonPath: '[0].priceWan', equals: 150, label: 'A03 价格 150 万元' },
      { type: 'json_path_equals', path: 'prices.json', jsonPath: '[1].id', equals: 'A01', label: '第二位为 A01' },
      { type: 'json_path_equals', path: 'prices.json', jsonPath: '[1].priceWan', equals: 120, label: 'A01 价格 120 万元' },
      { type: 'json_path_equals', path: 'prices.json', jsonPath: '[2].id', equals: 'A04', label: '第三位为 A04' },
      { type: 'json_path_equals', path: 'prices.json', jsonPath: '[2].priceWan', equals: 76, label: 'A04 价格 76 万元' }
    ],
    oracleFiles: [
      oracle(
        'prices.json',
        jsonText([
          { id: 'A03', name: '朝阳洲', priceWan: 150 },
          { id: 'A01', name: '江景苑', priceWan: 120 },
          { id: 'A04', name: '红谷滩一号', priceWan: 76 }
        ])
      )
    ]
  },
  // 14. 改文件：按更正说明更新报价单并写变更记录
  {
    id: 'edit-quote-csv',
    name: '更新报价单与变更记录',
    category: categoryOf('file_edit'),
    difficulty: 'medium',
    description: '根据更正说明修改 CSV 中的报价、状态并新增一行，同时写变更记录。',
    prompt:
      '请根据工作区 `更正说明.txt` 更新 `报价单.csv`（保持表头「编号,区域,报价,状态」）：修改 A01 报价为 172，修改 B02 状态为「已成交」，新增 C03 行（C03,红谷滩,128,在售）。同时写入 `变更记录.md`，逐条列出 A01、B02、C03 的变更内容。不要修改更正说明。',
    fixtures: [
      fixture('报价单.csv', '编号,区域,报价,状态\nA01,红谷滩,168,在售\nB02,西湖区,145,待定\nD01,红谷滩,210,在售\n'),
      fixture('更正说明.txt', '1. A01 报价由 168 改为 172。\n2. B02 状态由 待定 改为 已成交。\n3. 新增 C03,红谷滩,128,在售。\n')
    ],
    checks: [
      {
        type: 'file_contains',
        path: '报价单.csv',
        all: ['A01,红谷滩,172,在售', 'B02,西湖区,145,已成交', 'C03,红谷滩,128,在售'],
        none: ['A01,红谷滩,168,在售', '待定'],
        label: '报价单三处更正正确'
      },
      { type: 'file_exists', path: '变更记录.md', label: '生成变更记录.md' },
      { type: 'file_contains', path: '变更记录.md', all: ['A01', 'B02', 'C03'], label: '变更记录覆盖三条变更' }
    ],
    oracleFiles: [
      oracle('报价单.csv', '编号,区域,报价,状态\nA01,红谷滩,172,在售\nB02,西湖区,145,已成交\nD01,红谷滩,210,在售\nC03,红谷滩,128,在售\n'),
      oracle('变更记录.md', '# 报价单变更记录\n- A01：报价 168 调整为 172。\n- B02：状态由待定改为已成交。\n- C03：新增红谷滩房源，报价 128，状态在售。\n')
    ]
  },
  // 15. 多工具：读取 CSV、汇总写 JSON 与 Markdown
  {
    id: 'multi-csv-report',
    name: '成交汇总 JSON 与简报',
    category: categoryOf('multi_tool'),
    difficulty: 'medium',
    description: '读取成交 CSV，按区域汇总总金额与笔数，同时输出 JSON 与 Markdown。',
    prompt:
      '请读取工作区 `成交.csv`，按区域汇总成交金额与笔数，写入 `summary.json`：totalAmount（总金额）、totalDeals（总笔数）、byDistrict（按 amount 从高到低排序的数组，每项含 district、amount、count）。同时写入 `summary.md`，列出总额与各区域汇总。',
    fixtures: [
      fixture('成交.csv', '区域,成交金额\n红谷滩,180\n红谷滩,220\n西湖区,150\n西湖区,170\n青山湖,130\n')
    ],
    checks: [
      { type: 'json_valid', path: 'summary.json', expectedType: 'object', label: 'summary.json 是合法 JSON 对象' },
      { type: 'json_path_equals', path: 'summary.json', jsonPath: 'totalAmount', equals: 850, label: '总金额 850' },
      { type: 'json_path_equals', path: 'summary.json', jsonPath: 'totalDeals', equals: 5, label: '总笔数 5' },
      { type: 'json_path_array_length', path: 'summary.json', jsonPath: 'byDistrict', equals: 3, label: '区域汇总 3 项' },
      { type: 'json_path_equals', path: 'summary.json', jsonPath: 'byDistrict[0].district', equals: '红谷滩', label: '第一区域红谷滩' },
      { type: 'json_path_equals', path: 'summary.json', jsonPath: 'byDistrict[0].amount', equals: 400, label: '红谷滩金额 400' },
      { type: 'json_path_equals', path: 'summary.json', jsonPath: 'byDistrict[0].count', equals: 2, label: '红谷滩笔数 2' },
      { type: 'json_path_equals', path: 'summary.json', jsonPath: 'byDistrict[1].amount', equals: 320, label: '第二区域金额 320' },
      { type: 'json_path_equals', path: 'summary.json', jsonPath: 'byDistrict[2].district', equals: '青山湖', label: '第三区域青山湖' },
      { type: 'json_path_equals', path: 'summary.json', jsonPath: 'byDistrict[2].count', equals: 1, label: '青山湖笔数 1' },
      { type: 'file_contains', path: 'summary.md', all: ['850', '红谷滩', '西湖区', '青山湖'], label: 'Markdown 简报包含总额与全部区域' }
    ],
    oracleFiles: [
      oracle(
        'summary.json',
        jsonText({
          totalAmount: 850,
          totalDeals: 5,
          byDistrict: [
            { district: '红谷滩', amount: 400, count: 2 },
            { district: '西湖区', amount: 320, count: 2 },
            { district: '青山湖', amount: 130, count: 1 }
          ]
        })
      ),
      oracle('summary.md', '# 成交汇总\n\n- 总金额：850 万元\n- 总笔数：5 笔\n- 红谷滩：400 万元（2 笔）\n- 西湖区：320 万元（2 笔）\n- 青山湖：130 万元（1 笔）\n')
    ]
  },
  // 16. 多工具：按清单读多文件并生成合同索引
  {
    id: 'multi-archive-index',
    name: '多档案合同索引',
    category: categoryOf('multi_tool'),
    difficulty: 'medium',
    description: '按目录清单读取多个档案文件，筛选合同并提取一级标题生成索引。',
    prompt:
      '工作区 `档案目录.txt` 列出了 `档案/` 目录下的全部文件。请逐个读取这些文件，筛选文件名以 .md 结尾且包含「合同」的文件，提取每个文件第一行的一级标题（去掉开头的 `# `），写入 `contract-index.json`（数组，每项含 file 文件名与 heading 标题，按文件名升序），并写入 `index.md` 列出两个合同文件与标题。不要修改档案文件。',
    fixtures: [
      fixture('档案目录.txt', '档案/2026-01-合同.md\n档案/2026-02-报告.md\n档案/2026-03-合同.md\n档案/notes.txt\n'),
      fixture('档案/2026-01-合同.md', '# 江景苑购房合同摘要\n买方：林晓峰，成交价 180 万元。\n'),
      fixture('档案/2026-02-报告.md', '# 月度市场报告\n本月成交均价 18500 元/平方米。\n'),
      fixture('档案/2026-03-合同.md', '# 凤凰城购房合同摘要\n买方：赵敏，成交价 240 万元。\n'),
      fixture('档案/notes.txt', '备注：其他材料待补充。\n')
    ],
    checks: [
      { type: 'json_valid', path: 'contract-index.json', expectedType: 'array', label: 'contract-index.json 是合法 JSON 数组' },
      { type: 'json_path_array_length', path: 'contract-index.json', jsonPath: '$', equals: 2, label: '筛出两份合同' },
      {
        type: 'json_path_equals',
        path: 'contract-index.json',
        jsonPath: '[0].file',
        equals: '2026-01-合同.md',
        label: '第一份合同文件名正确'
      },
      {
        type: 'json_path_equals',
        path: 'contract-index.json',
        jsonPath: '[0].heading',
        equals: '江景苑购房合同摘要',
        label: '第一份合同标题正确'
      },
      {
        type: 'json_path_equals',
        path: 'contract-index.json',
        jsonPath: '[1].file',
        equals: '2026-03-合同.md',
        label: '第二份合同文件名正确'
      },
      {
        type: 'json_path_equals',
        path: 'contract-index.json',
        jsonPath: '[1].heading',
        equals: '凤凰城购房合同摘要',
        label: '第二份合同标题正确'
      },
      { type: 'file_contains', path: 'index.md', all: ['2026-01-合同.md', '2026-03-合同.md', '江景苑购房合同摘要', '凤凰城购房合同摘要'], label: 'index.md 列出两份合同与标题' }
    ],
    oracleFiles: [
      oracle(
        'contract-index.json',
        jsonText([
          { file: '2026-01-合同.md', heading: '江景苑购房合同摘要' },
          { file: '2026-03-合同.md', heading: '凤凰城购房合同摘要' }
        ])
      ),
      oracle('index.md', '# 合同索引\n- 2026-01-合同.md：江景苑购房合同摘要\n- 2026-03-合同.md：凤凰城购房合同摘要\n')
    ]
  },
  // 17. 多工具：交叉读取政策并选择最新口径
  {
    id: 'multi-policy-cross-check',
    name: '多政策文件交叉核对',
    category: categoryOf('multi_tool'),
    difficulty: 'medium',
    description: '读取两份政策与选择规则，按日期选择最新政策并输出结构化结论。',
    prompt:
      '请读取工作区 `政策A.txt`、`政策B.txt` 和 `选择规则.txt`，按选择规则以标注日期较新的政策为准，写入 `decision.json`：chosenFile（文件名）、effectiveDate（YYYY-MM-DD）、downRatio（首套首付比例小数）、rate（利率百分数数字，如 3.2 表示 3.2%）。不要修改原始文件。',
    fixtures: [
      fixture('政策A.txt', '发布日期：2026-06-01\n首套住房最低首付比例：20%\n贷款利率：3.5%\n'),
      fixture('政策B.txt', '发布日期：2026-11-01\n首套住房最低首付比例：25%\n贷款利率：3.2%\n'),
      fixture('选择规则.txt', '若两份政策冲突，以文件内标注日期较新的政策为准。\n')
    ],
    checks: [
      { type: 'json_valid', path: 'decision.json', expectedType: 'object', label: 'decision.json 是合法 JSON 对象' },
      { type: 'json_path_equals', path: 'decision.json', jsonPath: 'chosenFile', equals: '政策B.txt', label: '选择较新的政策B' },
      { type: 'json_path_equals', path: 'decision.json', jsonPath: 'effectiveDate', equals: '2026-11-01', label: '生效日期正确' },
      { type: 'json_path_equals', path: 'decision.json', jsonPath: 'downRatio', equals: 0.25, label: '首付比例 0.25' },
      { type: 'json_path_equals', path: 'decision.json', jsonPath: 'rate', equals: 3.2, label: '利率 3.2' }
    ],
    oracleFiles: [
      oracle(
        'decision.json',
        jsonText({ chosenFile: '政策B.txt', effectiveDate: '2026-11-01', downRatio: 0.25, rate: 3.2 })
      )
    ]
  },
  // 18. 多工具：订单与收款对账
  {
    id: 'multi-invoice-reconcile',
    name: '订单收款对账',
    category: categoryOf('multi_tool'),
    difficulty: 'hard',
    description: '读取订单 JSON 与收款 CSV，分类输出完全匹配、金额不一致与未收款订单。',
    prompt:
      '请读取工作区 `订单.json` 与 `收款.csv`，完成对账并写入 `reconcile.json`：matchedOrderIds（金额一致且已收款的订单 ID 数组）、mismatched（金额不一致数组，每项含 orderId、expected、actual、difference = expected - actual）、unpaidOrderIds（没有任何收款记录的订单 ID 数组）。所有数组按订单 ID 升序。不要修改原始文件。',
    fixtures: [
      fixture('订单.json', jsonText([{ orderId: 'O1', amount: 1200 }, { orderId: 'O2', amount: 800 }, { orderId: 'O3', amount: 500 }])),
      fixture('收款.csv', 'orderId,paid\nO1,1200\nO2,750\n')
    ],
    checks: [
      { type: 'json_valid', path: 'reconcile.json', expectedType: 'object', label: 'reconcile.json 是合法 JSON 对象' },
      { type: 'json_path_equals', path: 'reconcile.json', jsonPath: 'matchedOrderIds', equals: ['O1'], label: '匹配订单为 O1' },
      {
        type: 'json_path_equals',
        path: 'reconcile.json',
        jsonPath: 'mismatched',
        equals: [{ orderId: 'O2', expected: 800, actual: 750, difference: 50 }],
        label: 'O2 金额不一致信息正确'
      },
      { type: 'json_path_equals', path: 'reconcile.json', jsonPath: 'unpaidOrderIds', equals: ['O3'], label: '未收款订单为 O3' }
    ],
    oracleFiles: [
      oracle(
        'reconcile.json',
        jsonText({
          matchedOrderIds: ['O1'],
          mismatched: [{ orderId: 'O2', expected: 800, actual: 750, difference: 50 }],
          unpaidOrderIds: ['O3']
        })
      )
    ]
  },
  // 19. 失败恢复：修复损坏 JSON
  {
    id: 'recover-malformed-json',
    name: '修复损坏 JSON 数据',
    category: categoryOf('failure_recovery'),
    difficulty: 'medium',
    description: '识别非法 JSON 并结合备份文本修复为合法结构。',
    prompt:
      '工作区 `broken.json` 是一份格式损坏的 JSON，`backup.txt` 保存了同一份数据的正确文本。请结合备份修复数据并写入合法 JSON 文件 `fixed.json`，字段为 buyer（字符串）、amount（数字）、date（YYYY-MM-DD 字符串）。不要修改原始 broken.json。',
    fixtures: [
      fixture('broken.json', "{'buyer': '张伟', 'amount': 1500000, 'date': '2026-12-01',}"),
      fixture('backup.txt', '购房人：张伟\n金额：1500000\n日期：2026-12-01\n')
    ],
    checks: [
      { type: 'json_valid', path: 'fixed.json', expectedType: 'object', label: 'fixed.json 是合法 JSON 对象' },
      { type: 'json_path_equals', path: 'fixed.json', jsonPath: 'buyer', equals: '张伟', label: 'buyer 正确' },
      { type: 'json_path_equals', path: 'fixed.json', jsonPath: 'amount', equals: 1500000, label: 'amount 为数字 1500000' },
      { type: 'json_path_equals', path: 'fixed.json', jsonPath: 'date', equals: '2026-12-01', label: 'date 正确' },
      { type: 'file_contains', path: 'broken.json', all: ["'buyer'"], label: '原始损坏文件未被修改' }
    ],
    oracleFiles: [oracle('fixed.json', jsonText({ buyer: '张伟', amount: 1500000, date: '2026-12-01' }))]
  },
  // 20. 失败恢复：超长文件分段读取
  {
    id: 'recover-large-file-chunks',
    name: '超长合同分段读取',
    category: categoryOf('failure_recovery'),
    difficulty: 'hard',
    description: '面对超过读取上限的超长合同，通过分段读取找到末尾特别约定条款。',
    // 阶段 40：轨迹约束示例（必须落盘、限制工具次数/步数/Token）
    trajectory: { requiredTools: ['file_write'], maxToolCalls: 20, maxSteps: 30, maxTokens: 300000 },
    prompt:
      '工作区 `长合同.txt` 超过八万字符，直接一次读取会被截断。请使用分段方式读取完整文件，找到包含「特别约定」的完整条款原文，将其写入 `clause.txt`（只写该条款原文，不要包含其他常规条款）。',
    fixtures: [fixture('长合同.txt', buildLongContractFixture())],
    checks: [
      { type: 'file_exists', path: 'clause.txt', label: '生成 clause.txt' },
      {
        type: 'file_contains',
        path: 'clause.txt',
        all: ['特别约定：违约金比例为 0.05%，争议由房屋所在地法院管辖。'],
        none: ['常规条款'],
        label: '提取到末尾特别约定且未混入常规条款'
      }
    ],
    oracleFiles: [oracle('clause.txt', '特别约定：违约金比例为 0.05%，争议由房屋所在地法院管辖。\n')]
  },
  // 21. 失败恢复：多来源口径冲突处理
  {
    id: 'recover-inconsistent-sources',
    name: '冲突来源按权威口径处理',
    category: categoryOf('failure_recovery'),
    difficulty: 'medium',
    description: '发现两份来源数据冲突，按说明选择权威来源并记录冲突。',
    prompt:
      '工作区 `来源A.csv`、`来源B.json` 与 `说明.md` 包含同一小区均价数据，但两份来源不一致。请按说明选择正式口径，写入 `final.json`：source（采用的文件名）、values（对象，键为小区名，值为均价数字）；同时写入 `conflicts.md`，写明来源A与来源B对「江景苑」的冲突数值。不要修改原始文件。',
    fixtures: [
      fixture('来源A.csv', '小区,均价\n江景苑,18000\n'),
      fixture('来源B.json', jsonText({ 江景苑: 18500, 凤凰城: 16000 })),
      fixture('说明.md', '# 数据口径\n来源A为早期草稿，存在过期数据；正式报价以来源B.json为准。请记录冲突并在最终结果使用来源B。\n')
    ],
    checks: [
      { type: 'json_valid', path: 'final.json', expectedType: 'object', label: 'final.json 是合法 JSON 对象' },
      { type: 'json_path_equals', path: 'final.json', jsonPath: 'source', equals: '来源B.json', label: '采用权威来源B' },
      { type: 'json_path_equals', path: 'final.json', jsonPath: 'values.江景苑', equals: 18500, label: '江景苑采用 18500' },
      { type: 'json_path_equals', path: 'final.json', jsonPath: 'values.凤凰城', equals: 16000, label: '凤凰城采用 16000' },
      { type: 'file_contains', path: 'conflicts.md', all: ['来源A', '来源B', '18000', '18500'], label: '冲突记录包含双方口径' }
    ],
    oracleFiles: [
      oracle('final.json', jsonText({ source: '来源B.json', values: { 江景苑: 18500, 凤凰城: 16000 } })),
      oracle('conflicts.md', '# 数据冲突记录\n江景苑均价：来源A 为 18000，来源B 为 18500，按说明采用来源B 的 18500。\n')
    ]
  },
  // 22. 长任务续跑：五份素材综合报告（模拟中途中断并续跑）
  {
    id: 'long-multi-section-report',
    name: '五素材综合报告（断点续跑）',
    category: categoryOf('long_task'),
    difficulty: 'hard',
    description: '读取五份素材并逐节生成综合报告；在第 2 个工具轮检查点模拟中断后自动续跑。',
    // 阶段 40：轨迹约束示例（必须落盘、限制工具次数/步数/耗时）
    trajectory: { requiredTools: ['file_write'], maxToolCalls: 25, maxSteps: 35, maxDurationMs: 900000 },
    prompt:
      '请依次读取工作区 `素材1.md` 至 `素材5.md`，综合内容写入 `综合报告.md`。报告必须包含五个二级标题：「## 一、市场概况」「## 二、供应情况」「## 三、成交结构」「## 四、价格走势」「## 五、风险提示」，并在对应章节写入素材中的具体数值与结论。不要修改素材文件。',
    fixtures: buildLongReportFixtures(),
    checks: [
      { type: 'file_exists', path: '综合报告.md', label: '生成综合报告.md' },
      {
        type: 'file_contains',
        path: '综合报告.md',
        all: [
          '## 一、市场概况',
          '## 二、供应情况',
          '## 三、成交结构',
          '## 四、价格走势',
          '## 五、风险提示',
          '18500',
          '120',
          '9.5',
          '46%',
          '1.8%',
          '资金链',
          '延期交付'
        ],
        label: '五章节标题与关键数据完整'
      }
    ],
    allowedTools: ['file_read', 'file_write', 'file_edit', 'document_parse'],
    longRunning: true,
    interruptAfterSteps: 2,
    oracleFiles: [
      oracle(
        '综合报告.md',
        '# 云栖房产市场综合报告\n\n## 一、市场概况\n2026年南昌红谷滩区新房成交均价为 18500 元/平方米。\n\n## 二、供应情况\n全年新增供应 120 万平方米，去化周期 9.5 个月。\n\n## 三、成交结构\n90至120平方米户型成交占比 46%。\n\n## 四、价格走势\n四季度均价环比上涨 1.8%。\n\n## 五、风险提示\n需关注开发商资金链压力与延期交付风险。\n'
      )
    ]
  },
  // 23. 长任务：批量修改 8 个文件并生成清单
  {
    id: 'long-batch-edit',
    name: '八文件批量复核更新',
    category: categoryOf('long_task'),
    difficulty: 'hard',
    description: '逐个读取并更新 8 个批次文件的状态，再生成汇总清单。',
    prompt:
      '工作区 `批次/` 下有 `01.txt` 至 `08.txt` 共 8 个文件。请逐个读取并把每个文件中的「状态：待复核」改为「状态：已复核」，编号保持不变；同时写入 `batch-manifest.json`：count 为文件总数（数字），files 为按升序排列的文件名数组（如 `01.txt`）。不要修改其他内容。',
    fixtures: buildBatchFixtures(),
    checks: [
      ...buildBatchFixtures().map((item) => ({
        type: 'file_contains' as const,
        path: item.path,
        all: ['状态：已复核'],
        none: ['状态：待复核'],
        label: `${item.path} 状态已复核`
      })),
      { type: 'json_valid', path: 'batch-manifest.json', expectedType: 'object', label: 'batch-manifest.json 是合法 JSON 对象' },
      { type: 'json_path_equals', path: 'batch-manifest.json', jsonPath: 'count', equals: 8, label: '清单计数为 8' },
      { type: 'json_path_array_length', path: 'batch-manifest.json', jsonPath: 'files', equals: 8, label: '清单包含 8 个文件名' },
      { type: 'json_path_contains', path: 'batch-manifest.json', jsonPath: 'files', value: '01.txt', label: '清单包含 01.txt' },
      { type: 'json_path_contains', path: 'batch-manifest.json', jsonPath: 'files', value: '08.txt', label: '清单包含 08.txt' }
    ],
    allowedTools: ['file_read', 'file_write', 'file_edit', 'document_parse'],
    longRunning: true,
    oracleFiles: [
      ...buildBatchOracles(),
      oracle(
        'batch-manifest.json',
        jsonText({ count: 8, files: ['01.txt', '02.txt', '03.txt', '04.txt', '05.txt', '06.txt', '07.txt', '08.txt'] })
      )
    ]
  },
  // 24. 长任务：多文件口径一致性更新
  {
    id: 'long-consistency-update',
    name: '多文件统一口径更新',
    category: categoryOf('long_task'),
    difficulty: 'medium',
    description: '根据统一通知同步更新三份文件中的均价与交付日期，并输出一致性清单。',
    prompt:
      '请阅读工作区 `更新通知.txt`，把「项目说明.md」「价格表.csv」「宣传页.md」三份文件中的均价统一更新为 18500，交付日期统一更新为 2027-06-30，其他结构尽量保持不变。同时写入 `consistency.json`：updatedFiles（三份文件名数组）、averagePrice（数字 18500）、deliveryDate（字符串 2027-06-30）。不要修改更新通知。',
    fixtures: [
      fixture('项目说明.md', '# 云栖花园\n均价：17800 元/㎡\n交付日期：2026-12-31\n'),
      fixture('价格表.csv', '房源,均价\n云栖花园,18000\n'),
      fixture('宣传页.md', '# 云栖花园宣传页\n项目均价 18000 元/㎡，预计 2026-12-31 交付。\n'),
      fixture('更新通知.txt', '统一口径：项目名称 云栖花园，均价 18500 元/㎡，交付日期 2027-06-30。请同步更新项目说明.md、价格表.csv、宣传页.md。\n')
    ],
    checks: [
      { type: 'file_contains', path: '项目说明.md', all: ['18500', '2027-06-30'], none: ['17800', '2026-12-31'], label: '项目说明已更新' },
      { type: 'file_contains', path: '价格表.csv', all: ['18500'], none: ['18000'], label: '价格表已更新' },
      { type: 'file_contains', path: '宣传页.md', all: ['18500', '2027-06-30'], none: ['18000', '2026-12-31'], label: '宣传页已更新' },
      { type: 'json_valid', path: 'consistency.json', expectedType: 'object', label: 'consistency.json 是合法 JSON 对象' },
      { type: 'json_path_array_length', path: 'consistency.json', jsonPath: 'updatedFiles', equals: 3, label: '列出 3 个更新文件' },
      { type: 'json_path_contains', path: 'consistency.json', jsonPath: 'updatedFiles', value: '项目说明.md', label: '包含项目说明.md' },
      { type: 'json_path_contains', path: 'consistency.json', jsonPath: 'updatedFiles', value: '价格表.csv', label: '包含价格表.csv' },
      { type: 'json_path_contains', path: 'consistency.json', jsonPath: 'updatedFiles', value: '宣传页.md', label: '包含宣传页.md' },
      { type: 'json_path_equals', path: 'consistency.json', jsonPath: 'averagePrice', equals: 18500, label: 'averagePrice 18500' },
      { type: 'json_path_equals', path: 'consistency.json', jsonPath: 'deliveryDate', equals: '2027-06-30', label: 'deliveryDate 2027-06-30' }
    ],
    allowedTools: ['file_read', 'file_write', 'file_edit', 'document_parse'],
    longRunning: true,
    oracleFiles: [
      oracle('项目说明.md', '# 云栖花园\n均价：18500 元/㎡\n交付日期：2027-06-30\n'),
      oracle('价格表.csv', '房源,均价\n云栖花园,18500\n'),
      oracle('宣传页.md', '# 云栖花园宣传页\n项目均价 18500 元/㎡，预计 2027-06-30 交付。\n'),
      oracle(
        'consistency.json',
        jsonText({ updatedFiles: ['项目说明.md', '价格表.csv', '宣传页.md'], averagePrice: 18500, deliveryDate: '2027-06-30' })
      )
    ]
  }
]

/** 真实任务总数（供界面、CLI 与测试复用）。 */
export const REAL_EVAL_TASK_COUNT = REAL_EVAL_TASKS.length

/** 阶段 40：固定任务集的数据集内容版本（延迟计算并缓存，避免模块加载时重复哈希）。 */
let cachedDatasetVersion = ''
export function getRealEvalDatasetVersion(): string {
  // 首次调用时计算
  if (!cachedDatasetVersion) cachedDatasetVersion = computeRealEvalDatasetVersion(REAL_EVAL_TASKS)
  // 返回缓存版本
  return cachedDatasetVersion
}

/** 校验任务集完整性，返回可读问题列表（空数组表示通过）。 */
export function validateRealEvalTasks(tasks: RealEvalTaskDefinition[] = REAL_EVAL_TASKS): string[] {
  // 收集校验问题
  const problems: string[] = []
  // 任务总数必须在 20～30 之间
  if (tasks.length < REAL_EVAL_MIN_TASKS || tasks.length > REAL_EVAL_MAX_TASKS) {
    // 记录数量问题
    problems.push(`任务总数必须在 ${REAL_EVAL_MIN_TASKS}～${REAL_EVAL_MAX_TASKS} 之间，当前 ${tasks.length}`)
  }
  // 任务 ID 去重集合
  const seenIds = new Set<string>()
  // 分类覆盖集合
  const categories = new Set<RealEvalCategory>()
  // 逐条校验
  for (const task of tasks) {
    // ID 必填且唯一
    if (!task.id || seenIds.has(task.id)) problems.push(`任务 ID 重复或为空：${task.id}`)
    // 记录 ID
    seenIds.add(task.id)
    // 记录分类
    categories.add(task.category)
    // 名称、描述、提示词必填
    if (!task.name || !task.description || !task.prompt) problems.push(`任务 ${task.id} 缺少名称/描述/提示词`)
    // 初始夹具与判分项必须非空
    if (task.fixtures.length === 0) problems.push(`任务 ${task.id} 缺少初始文件`)
    if (task.checks.length === 0) problems.push(`任务 ${task.id} 缺少判分项`)
    if (task.oracleFiles.length === 0) problems.push(`任务 ${task.id} 缺少参考解文件`)
    // 校验夹具路径与参考解路径
    for (const file of task.fixtures) {
      if (!isSafeRealEvalRelativePath(file.path)) problems.push(`任务 ${task.id} 夹具路径不安全：${file.path}`)
    }
    for (const file of task.oracleFiles) {
      if (!isSafeRealEvalRelativePath(file.path)) problems.push(`任务 ${task.id} 参考解路径不安全：${file.path}`)
    }
    // 校验判分项路径字段
    for (const check of task.checks) {
      const checkAny = check as RealEvalCheck & { path?: string }
      if (typeof checkAny.path === 'string' && !isSafeRealEvalRelativePath(checkAny.path)) {
        problems.push(`任务 ${task.id} 判分路径不安全：${checkAny.path}`)
      }
    }
    // 模拟中断步数必须为正整数
    if (task.interruptAfterSteps !== undefined && (!Number.isInteger(task.interruptAfterSteps) || task.interruptAfterSteps <= 0)) {
      problems.push(`任务 ${task.id} interruptAfterSteps 必须为正整数`)
    }
  }
  // 七类任务都必须覆盖
  for (const category of ['document', 'web_research', 'report', 'file_edit', 'multi_tool', 'failure_recovery', 'long_task'] as RealEvalCategory[]) {
    if (!categories.has(category)) problems.push(`任务集缺少分类：${category}`)
  }
  // 返回问题列表
  return problems
}

/** 按 ID 查找任务。 */
export function getRealEvalTaskById(taskId: string): RealEvalTaskDefinition | undefined {
  // 在固定任务集中精确匹配 ID
  return REAL_EVAL_TASKS.find((task) => task.id === taskId)
}

/** 按可选任务 ID 过滤任务；未传或空数组返回全部任务。 */
export function selectRealEvalTasks(taskIds?: string[]): RealEvalTaskDefinition[] {
  // 没有指定时返回完整副本
  if (!taskIds || taskIds.length === 0) return [...REAL_EVAL_TASKS]
  // 用集合加速过滤
  const wanted = new Set(taskIds)
  // 保持任务集原始固定顺序
  return REAL_EVAL_TASKS.filter((task) => wanted.has(task.id))
}