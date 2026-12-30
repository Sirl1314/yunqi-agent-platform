/**
 * 阶段 29：最终回答隔离器（纯函数，离线可测）。
 * - 工具失败、策略拒绝、预算耗尽属于内部运行状态，不应把错误码/堆栈/接口报错原文直接倒给用户；
 * - 面向用户的回答做句子级过滤：用户没问排障时丢弃包含原始技术错误特征的句子，其余内容照常保留；
 * - 提供流式过滤器（按句子边界缓冲）与整段清洗函数，流式与非流式共用同一套判定。
 */

/** 工具失败隔离提示：回填给模型，要求不要把内部报错原文写进最终回答。 */
export function buildToolFailureIsolationNote(toolName: string): string {
  // 返回内部状态提示
  return [
    `【内部状态·禁止外泄】工具 ${toolName} 调用失败或被系统拦截，失败详情仅用于你调整策略。`,
    '不要在最终回答中输出错误码、堆栈、接口报错原文、“工具调用失败/搜索接口报错”等内部细节，也不要为工具失败道歉或反复解释。',
    '请继续完成任务：能换工具或改参数就继续；确实无法完成时，用用户能理解的一句话说明缺少什么信息或能力，并给出可行的替代方案。'
  ].join('\n')
}

/** 全部回答都被隔离时使用的安全兜底文案（不暴露内部失败细节）。 */
export const FAILURE_SAFE_FALLBACK_ANSWER = '当前暂时无法完成这个请求，请稍后重试，或者换一种方式提问。'

/** 判断用户是否在询问排障/错误细节（此时允许保留具体报错用于排查）。 */
export function isTroubleshootingRequest(text: string): boolean {
  // 匹配排障类关键词
  return /(?:报错|错误信息|错误码|异常信息|失败原因|为什么[^。\n]{0,12}(?:失败|不行|报错|打不开)|排查|调试|debug|日志|堆栈|stack\s*trace|traceback|interface\s*error)/i.test(
    String(text ?? '')
  )
}

/** 原始技术错误特征：命中任一即视为“内部失败细节”句子。 */
const FAILURE_LEAK_PATTERNS: RegExp[] = [
  // 常见网络/系统错误码
  /\b(?:ECONNREFUSED|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ENOENT|EPERM|EACCES|EHOSTUNREACH)\b/,
  // HTTP 状态码与标准状态短语
  /\bHTTP\s*[45]\d\d\b/i,
  /\b[45]\d\d\s*(?:Bad Gateway|Gateway Timeout|Service Unavailable|Too Many Requests|Unauthorized|Forbidden|Internal Server Error)\b/i,
  /\bstatus(?:\s*code)?\s*[:=]?\s*[45]\d\d\b/i,
  // 内部策略/预算/路由错误码
  /\b(?:POLICY_DENIED|TOOL_BUDGET_EXHAUSTED|TOOL_NOT_LOADED|TOOL_NOT_FOUND|HOOK_BLOCKED|NO_PROGRESS|PERMISSION_DENIED)\b/,
  // 原始异常与堆栈
  /Traceback \(most recent call last\)/,
  /\bat\s+\S+\s+\([^)\n]*:\d+:\d+\)/,
  /\bError:\s*[A-Za-z_]/,
  /"error"\s*:/i,
  // 常见上游/网络失败原文
  /\b(?:fetch failed|socket hang up|rate limit(?:ed)?|too many requests|service unavailable|bad gateway|gateway timeout|request failed|connection refused|connection reset)\b/i,
  // 中文工具/搜索失败原始措辞
  /(?:工具(?:调用|执行)?失败|调用工具[^。\n]{0,8}失败|工具[^。\n]{0,12}(?:报错|异常)|搜索(?:工具|接口|服务|调用)?[^。\n]{0,10}(?:失败|报错)|联网搜索[^。\n]{0,10}(?:失败|报错)|接口报错|请求失败[：:]|调用失败[：:]|工具返回失败|系统拦截了工具|权限被拒绝[：:]|MCP[^。\n]{0,16}(?:错误|失败|error|failed))/i,
  // 模型/鉴权/配额内部报错原文
  /(?:模型鉴权失败|模型账号配额不足|API\s*Key[^。\n]{0,12}(?:无效|错误|缺失)|未配置\s*API\s*Key|上下文超过模型窗口|上游服务[^。\n]{0,8}(?:错误|失败|异常))/i
]

/** 判断单个句子是否泄漏内部工具失败细节。 */
export function isFailureLeakSentence(sentence: string): boolean {
  // 去掉首尾空白
  const text = String(sentence ?? '').trim()
  // 空句子不算
  if (!text) return false
  // 任一特征命中即判定为泄漏
  return FAILURE_LEAK_PATTERNS.some((pattern) => pattern.test(text))
}

/** 判断整段文本是否包含内部失败细节（供轨迹断言使用）。 */
export function containsFailureLeak(text: string): boolean {
  // 按句子切分后逐句判定
  return splitSentences(String(text ?? '')).some((sentence) => isFailureLeakSentence(sentence))
}

/** 把文本切成保留标点与换行的句子数组。 */
function splitSentences(text: string): string[] {
  // 结果数组
  const sentences: string[] = []
  // 当前累积
  let current = ''
  // 逐字符扫描
  for (const char of text) {
    // 累积字符
    current += char
    // 句末标点或换行作为边界
    if ('。！？!?；;\n'.includes(char)) {
      // 记录完整句子
      sentences.push(current)
      // 重置
      current = ''
    }
  }
  // 收尾残句
  if (current) sentences.push(current)
  // 返回句子
  return sentences
}

/** 整段回答清洗选项。 */
export interface AnswerSanitizeOptions {
  /** 本轮是否发生过工具失败或策略拦截。 */
  hadToolFailure: boolean
  /** 用户是否明确在问排障/错误信息。 */
  troubleshooting: boolean
}

/**
 * 清洗完整回答：未发生工具失败或用户在排障时原样返回；
 * 否则丢弃包含内部错误特征的句子，保留其余正常内容（可能返回空串，由调用方兜底）。
 */
export function sanitizeCompleteAnswer(text: string, options: AnswerSanitizeOptions): string {
  // 原文
  const raw = String(text ?? '')
  // 不需要过滤时原样返回
  if (!options.hadToolFailure || options.troubleshooting) return raw
  // 按句过滤
  const kept = splitSentences(raw).filter((sentence) => !isFailureLeakSentence(sentence))
  // 合并并压缩多余空行
  return kept.join('').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * 流式回答过滤器：未启用时直接透传；
 * 启用时按句缓存，句末检查是否泄漏内部失败细节，泄漏句子直接丢弃，正常句子照常输出。
 */
export class AnswerStreamFilter {
  // 是否启用过滤
  private readonly enabled: boolean
  // 当前未到句末的缓冲
  private buffer = ''
  // 是否丢弃过泄漏句子
  private droppedAny = false

  constructor(enabled: boolean) {
    // 保存开关
    this.enabled = enabled
  }

  /** 是否已经丢弃过至少一个泄漏句子。 */
  get dropped(): boolean {
    // 返回标记
    return this.droppedAny
  }

  /** 接收一个流式增量，返回可以安全展示的文本（可能为空串）。 */
  push(delta: string): string {
    // 未启用直接透传
    if (!this.enabled) return delta
    // 追加缓冲
    this.buffer += delta
    // 输出安全内容
    let output = ''
    // 循环提取完整句子
    for (;;) {
      // 查找最近句子边界
      const boundary = this.findBoundary(this.buffer)
      // 没有边界时检查是否过长需要强制切分
      if (boundary < 0) {
        // 超长缓冲强制切出安全段，避免一直不显示
        if (this.buffer.length > 240) {
          // 取安全前缀判断
          const slice = this.buffer.slice(0, 240)
          // 泄漏则整段丢弃
          if (isFailureLeakSentence(slice)) {
            this.droppedAny = true
          } else {
            output += slice
          }
          // 保留剩余
          this.buffer = this.buffer.slice(240)
          continue
        }
        break
      }
      // 完整句子
      const sentence = this.buffer.slice(0, boundary + 1)
      // 移除已处理部分
      this.buffer = this.buffer.slice(boundary + 1)
      // 泄漏句子丢弃
      if (isFailureLeakSentence(sentence)) {
        this.droppedAny = true
        continue
      }
      // 正常句子保留
      output += sentence
    }
    // 返回安全文本
    return output
  }

  /** 流结束时刷出剩余缓冲，返回安全文本。 */
  flush(): string {
    // 未启用无缓冲
    if (!this.enabled) return ''
    // 取剩余文本
    const rest = this.buffer
    // 清空缓冲
    this.buffer = ''
    // 空文本直接返回
    if (!rest) return ''
    // 泄漏则丢弃
    if (isFailureLeakSentence(rest)) {
      this.droppedAny = true
      return ''
    }
    // 正常残句返回
    return rest
  }

  /** 查找缓冲中最早的句子边界下标。 */
  private findBoundary(text: string): number {
    // 句末标点集合
    const marks = '。！？!?；;\n'
    // 逐字符查找
    for (let index = 0; index < text.length; index += 1) {
      // 命中边界
      if (marks.includes(text[index])) return index
    }
    // 没找到
    return -1
  }
}

/** 生成失败隔离后的兜底展示文本：清洗结果为空时返回安全文案。 */
export function finalizeUserVisibleAnswer(text: string, options: AnswerSanitizeOptions): string {
  // 清洗
  const cleaned = sanitizeCompleteAnswer(text, options)
  // 有内容用内容
  if (cleaned.trim()) return cleaned
  // 原文本来为空时保持空，由上层空响应保护处理
  if (!String(text ?? '').trim()) return ''
  // 清洗后为空说明全是内部失败细节，用安全兜底
  return FAILURE_SAFE_FALLBACK_ANSWER
}