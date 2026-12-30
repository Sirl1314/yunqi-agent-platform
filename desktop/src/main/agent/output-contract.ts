/**
 * 阶段 29：用户输出契约解析与校验（纯函数，离线可测）。
 * - 从用户自然语言中识别明确的输出约束：字数上限、条数上限、JSON 格式、禁止额外解释；
 * - 为模型提供约束提示词与违约修正提示词；
 * - 确定性校验最终回答，避免“只输出 3 条要点却多写一段说明”这类失分。
 */

/** 从用户消息解析出的输出契约。 */
export interface OutputContract {
  /** 正文字数上限（不计空白）。 */
  maxChars?: number
  /** 要点/条目数量上限。 */
  maxItems?: number
  /** 强制输出合法 JSON。 */
  format?: 'json'
  /** 不允许开场白、结尾客套或额外说明。 */
  noExtraNotes?: boolean
}

/** 输出契约校验结果。 */
export interface OutputContractValidation {
  /** 是否满足全部约束。 */
  ok: boolean
  /** 违约原因列表（可直接反馈给模型或测试断言）。 */
  violations: string[]
  /** 实测指标，便于 Trace 与回归比较。 */
  metrics: {
    /** 非空白字符数。 */
    chars: number
    /** 识别到的条目数。 */
    items: number
    /** 是否为合法 JSON；未要求 JSON 时为 null。 */
    jsonValid: boolean | null
  }
}

/** 中文数字字符映射（支持常见 0~9999 的简写）。 */
const CHINESE_DIGITS: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9
}

/** 把“3 / 三 / 十二 / 一百”这类数字文本解析为整数；失败返回 null。 */
export function parseNumberText(raw: string): number | null {
  // 去掉首尾空白
  const text = String(raw ?? '').trim()
  // 空文本直接失败
  if (!text) return null
  // 纯阿拉伯数字
  if (/^\d+$/.test(text)) return Number(text)
  // 中文数字解析
  let total = 0
  let current = 0
  // 逐个字符处理
  for (const char of text) {
    // 数字字符累加
    if (char in CHINESE_DIGITS) {
      current = CHINESE_DIGITS[char]
      continue
    }
    // 十位：当前值缺省为 1
    if (char === '十') {
      total += (current || 1) * 10
      current = 0
      continue
    }
    // 百位
    if (char === '百') {
      total += (current || 1) * 100
      current = 0
      continue
    }
    // 千位
    if (char === '千') {
      total += (current || 1) * 1000
      current = 0
      continue
    }
    // 出现无法识别的字符即失败
    return null
  }
  // 合并个位
  total += current
  // 至少为 1
  return total > 0 ? total : null
}

/**
 * 从用户输入中解析明确的输出约束。
 * 仅在用户写出具体数字/格式要求时生效，避免把普通“简洁一点”误判为硬约束。
 */
export function parseOutputContract(text: string): OutputContract {
  // 规范化空白
  const query = String(text ?? '').replace(/\s+/g, ' ').trim()
  // 结果对象
  const contract: OutputContract = {}
  // 空文本不解析
  if (!query) return contract
  // 字数上限：不超过/最多/控制在/精简到 N 字（字符/词）
  const charMatch =
    query.match(/(?:不超过|不多于|最多|控制在|限制在|限|精简到|压缩到|缩到)\s*([0-9零一二两三四五六七八九十百千]+)\s*(?:个)?(?:字|字符|词)/) ??
    query.match(/([0-9零一二两三四五六七八九十百千]+)\s*(?:个)?(?:字|字符)\s*(?:以内|之内|以下|左右限制)/)
  // 解析字数
  if (charMatch) {
    const value = parseNumberText(charMatch[1])
    if (value !== null) contract.maxChars = value
  }
  // 可计数的输出对象：要点/结论/建议/理由/项；“建议”排除“建议价/建议方案/建议书”等名词短语
  const itemNoun = '(?:要点|结论|建议(?![价方案书])|理由|项)'
  // 条数上限：显式输出动词 + 数量 + 可选量词 + 对象（覆盖“只输出3条要点”“给出2个建议”）
  const explicitItemMatch = query.match(
    new RegExp(
      `(?:只输出|仅输出|只列出|仅列出|只列|只给(?:出)?|只写出|只写|列出|给出|输出|写)\\s*([0-9零一二两三四五六七八九十百千]+)\\s*(?:条|点|个|项)?\\s*${itemNoun}`
    )
  )
  // 条数上限兜底：只认“N条/N项 + 对象”，避免把“一个建议价”这类名词短语误判为 1 条要点
  const quantifiedItemMatch = query.match(
    /([0-9零一二两三四五六七八九十百千]+)\s*(?:条|项)\s*(?:要点|结论|建议(?![价方案书])|理由)/
  )
  // 优先使用带显式动词的匹配结果
  const itemMatch = explicitItemMatch ?? quantifiedItemMatch
  // 解析条数
  if (itemMatch) {
    const value = parseNumberText(itemMatch[1])
    if (value !== null) contract.maxItems = value
  }
  // JSON 格式要求
  if (/(?:只输出|仅输出|用|以|按)\s*json|json\s*(?:格式|输出|数组|对象)/i.test(query)) {
    contract.format = 'json'
  }
  // 禁止额外解释/说明/客套
  if (
    /(?:不要|无需|别|禁止|不允许)\s*(?:任何)?\s*(?:额外|多余)?\s*(?:的)?\s*(?:解释|说明|补充|备注|前言|后记|客套|寒暄)/.test(query) ||
    /只输出[^。\n]{0,20}(?:不要|无需)[^。\n]*(?:解释|说明)/.test(query)
  ) {
    contract.noExtraNotes = true
  }
  // 返回解析结果
  return contract
}

/** 契约是否包含可确定性校验的约束。 */
export function hasEnforceableContract(contract: OutputContract | null | undefined): boolean {
  if (!contract) return false
  return contract.maxChars !== undefined || contract.maxItems !== undefined || !!contract.format || contract.noExtraNotes === true
}

/** 统计非空白字符数（中文按单字、英文按字符计）。 */
export function countVisibleChars(text: string): number {
  // 去掉所有空白后按 Unicode 字符计数，避免代理对算错
  return Array.from(String(text ?? '').replace(/\s+/g, '')).length
}

/** 统计回答条目数：优先统计项目符号/编号条目，否则按非空行计数。 */
export function countAnswerItems(text: string): number {
  // 去掉首尾空白
  const trimmed = String(text ?? '').trim()
  // 空文本 0 条
  if (!trimmed) return 0
  // 行首列表符号（- * • · / 1. / 1、/ 一、）
  const bulletRegex = /(?:^|\n)\s*(?:[-*•·]|\d+[.、)）]|[一二三四五六七八九十]+[、.])\s*\S/g
  // 收集匹配
  const bullets = trimmed.match(bulletRegex) ?? []
  // 有列表条目时按列表计数
  if (bullets.length > 0) return bullets.length
  // 同一行内联编号 "1. xx 2. xx 3. xx"
  const inline = trimmed.match(/(?:^|\s)\d+[.、)）]\s*\S/g) ?? []
  // 内联编号至少 2 个才按编号计数（避免把普通数字当条目）
  if (inline.length >= 2) return inline.length
  // 否则按非空行数计数
  return trimmed.split(/\n+/).map((line) => line.trim()).filter(Boolean).length
}

/** 去掉外层 markdown 代码块围栏，便于校验 JSON。 */
function stripCodeFence(text: string): string {
  // 去掉首尾空白
  const trimmed = String(text ?? '').trim()
  // 匹配 ```json ... ``` 或 ``` ... ```
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
  // 命中围栏返回内部文本
  if (fenced) return fenced[1].trim()
  // 未命中返回原文
  return trimmed
}

/**
 * 校验回答是否满足输出契约。
 * 只校验用户明确提出且可确定性判断的约束（字数、条数、JSON、额外解释）。
 */
export function validateOutputContract(text: string, contract: OutputContract | null | undefined): OutputContractValidation {
  // 原文
  const raw = String(text ?? '')
  // 去掉首尾空白后的正文
  const trimmed = raw.trim()
  // 违约原因
  const violations: string[] = []
  // 字数
  const chars = countVisibleChars(trimmed)
  // 条数
  const items = countAnswerItems(trimmed)
  // JSON 校验状态
  let jsonValid: boolean | null = null
  // 没有契约直接通过
  if (!contract) return { ok: true, violations, metrics: { chars, items, jsonValid } }
  // 字数上限
  if (contract.maxChars !== undefined && chars > contract.maxChars) {
    violations.push(`回答字数 ${chars} 字，超过要求的 ${contract.maxChars} 字以内`)
  }
  // 条数上限
  if (contract.maxItems !== undefined && items > contract.maxItems) {
    violations.push(`回答共 ${items} 条，超过要求的 ${contract.maxItems} 条`)
  }
  // JSON 校验
  if (contract.format === 'json') {
    try {
      // 去掉代码块围栏后解析
      JSON.parse(stripCodeFence(trimmed))
      jsonValid = true
    } catch {
      jsonValid = false
      violations.push('输出不是合法 JSON')
    }
  }
  // 禁止额外开场白/客套结尾
  if (contract.noExtraNotes) {
    // 常见开场白
    if (/^(好的|当然|没问题|以下是|下面是|这是)[，,：:。.\s]/.test(trimmed)) {
      violations.push('包含多余的开场白，只应输出要求的内容')
    }
    // 常见结尾客套
    if (/(希望(以上|这些)?(内容)?对你有帮助|如有(任何)?(其他)?(问题|需要)|如果需要[^。\n]{0,12}(随时|可以|请告诉我)|总的来说[，,])/.test(trimmed)) {
      violations.push('包含多余的结尾说明，只应输出要求的内容')
    }
  }
  // 返回结论
  return { ok: violations.length === 0, violations, metrics: { chars, items, jsonValid } }
}

/** 生成注入系统提示词的输出契约约束段落；无约束返回空串。 */
export function buildOutputContractDirective(contract: OutputContract | null | undefined): string {
  // 没有契约不生成
  if (!contract || !hasEnforceableContract(contract)) return ''
  // 逐条约束
  const rules: string[] = []
  // 字数
  if (contract.maxChars !== undefined) rules.push(`全文不超过 ${contract.maxChars} 字（不含空白）`)
  // 条数
  if (contract.maxItems !== undefined) rules.push(`只输出 ${contract.maxItems} 条要点，不得多写条目`)
  // JSON
  if (contract.format === 'json') rules.push('只输出合法 JSON（不要 markdown 代码围栏或额外文字）')
  // 无额外说明
  if (contract.noExtraNotes) rules.push('不要输出开场白、结尾客套、额外解释或补充说明')
  // 拼装指令
  return [
    '【本轮输出契约（用户明确要求，系统会确定性校验）】',
    ...rules.map((rule) => `- ${rule}`),
    '请严格遵守上述约束；违反时系统会要求你重新输出修正版。'
  ].join('\n')
}

/** 生成输出契约违约后的修正提示词。 */
export function buildContractCorrectionPrompt(violations: string[], contract: OutputContract | null | undefined): string {
  // 列出违约原因
  const reasons = violations.length > 0 ? violations.join('；') : '不符合输出约束'
  // 复用约束清单
  const directive = buildOutputContractDirective(contract)
  // 返回修正要求
  return [
    `【输出约束修正】你刚才的回答不符合用户明确要求：${reasons}。`,
    directive,
    '现在请严格按上述约束重新只输出最终答案，不要解释修正过程，不要复述上次回答。'
  ]
    .filter(Boolean)
    .join('\n')
}