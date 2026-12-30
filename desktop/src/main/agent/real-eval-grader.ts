/**
 * 阶段 16E 确定性判分器：
 * - 只根据最终隔离工作区文件与最终回答文本判分，不调用模型做裁判，保证可复现与低成本；
 * - 支持文件存在/文本/正则/行数、JSON 路径值/区间/长度/包含、最终回答包含等检查；
 * - 每个判分项独立返回结果与可读说明，单项异常只记为失败，不中断整条任务判分。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type {
  RealEvalCheck,
  RealEvalCheckResult,
  RealEvalTrajectoryConstraints
} from '../../shared/agent-real-eval'
import { isSafeRealEvalRelativePath } from './real-eval-tasks'

/** 判分结果汇总。 */
export interface RealEvalGradeResult {
  // 全部判分项是否通过
  passed: boolean
  // 得分 0～100（通过项比例，保留一位小数）
  score: number
  // 各判分项结果
  results: RealEvalCheckResult[]
}

/** 将值序列化为短预览，避免错误详情过长。 */
function previewValue(value: unknown, maxLength = 180): string {
  // 字符串直接截断
  if (typeof value === 'string') return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value
  // 其他值转 JSON 后截断
  try {
    // 序列化
    const serialized = JSON.stringify(value)
    // 处理 undefined 与超长
    if (serialized === undefined) return String(value)
    return serialized.length > maxLength ? `${serialized.slice(0, maxLength)}…` : serialized
  } catch {
    // 循环引用等异常回退为字符串
    return String(value)
  }
}

/** 把相对路径解析到工作区内，非法路径或越界返回 null。 */
export function resolveRealEvalWorkspacePath(workspaceRoot: string, relativePath: string): string | null {
  // 相对路径必须安全
  if (!isSafeRealEvalRelativePath(relativePath)) return null
  // 计算根目录绝对路径
  const root = resolve(workspaceRoot)
  // 拼接目标路径
  const target = resolve(root, relativePath)
  // 计算相对根目录的位置
  const rel = relative(root, target)
  // 越界或绝对路径拒绝
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  // 返回安全路径
  return target
}

/** 读取工作区内文本文件，返回内容或错误说明。 */
function readWorkspaceText(
  workspaceRoot: string,
  relativePath: string
): { ok: true; text: string } | { ok: false; error: string } {
  // 解析安全路径
  const target = resolveRealEvalWorkspacePath(workspaceRoot, relativePath)
  // 路径不安全直接失败
  if (!target) return { ok: false, error: `路径不安全：${relativePath}` }
  // 文件不存在
  if (!existsSync(target)) return { ok: false, error: `文件不存在：${relativePath}` }
  // 必须是普通文件
  try {
    // 读取元信息
    const stat = statSync(target)
    // 目录或特殊文件拒绝
    if (!stat.isFile()) return { ok: false, error: `不是普通文件：${relativePath}` }
    // 读取 UTF-8 文本
    return { ok: true, text: readFileSync(target, 'utf8') }
  } catch (error) {
    // 读取异常转可读信息
    return { ok: false, error: `读取失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/** 解析工作区内 JSON 文件，返回解析值或错误说明。 */
function readWorkspaceJson(
  workspaceRoot: string,
  relativePath: string
): { ok: true; value: unknown } | { ok: false; error: string } {
  // 先读取文本
  const textResult = readWorkspaceText(workspaceRoot, relativePath)
  // 读取失败直接返回
  if (!textResult.ok) return textResult
  // 尝试解析 JSON
  try {
    // 解析并返回
    return { ok: true, value: JSON.parse(textResult.text) as unknown }
  } catch (error) {
    // 解析失败返回原因
    return { ok: false, error: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/** 把 JSON 路径表达式拆成路径段（支持 $.a.b、a.b、a[0].b、[0].id）。 */
export function parseRealEvalJsonPath(jsonPath: string): string[] {
  // 去掉开头的 $. 或 $
  const normalized = jsonPath.trim().replace(/^\$\.?/, '')
  // 空路径表示根节点
  if (!normalized) return []
  // 把方括号索引统一替换为点分隔
  const dotted = normalized.replace(/\[(\d+)\]/g, '.$1')
  // 按点拆分并过滤空段
  return dotted.split('.').filter((segment) => segment.length > 0)
}

/** 按路径段从 JSON 值中取值。 */
function getJsonPathValue(root: unknown, jsonPath: string): { found: boolean; value?: unknown } {
  // 获取路径段
  const segments = parseRealEvalJsonPath(jsonPath)
  // 当前节点从根开始
  let current: unknown = root
  // 逐段下钻
  for (const segment of segments) {
    // null/undefined 无法继续
    if (current === null || current === undefined) return { found: false }
    // 数组按数字索引取值
    if (Array.isArray(current)) {
      // 必须是整数索引
      if (!/^\d+$/.test(segment)) return { found: false }
      // 转为数字索引
      const index = Number(segment)
      // 越界失败
      if (index < 0 || index >= current.length) return { found: false }
      // 下钻到元素
      current = current[index]
      // 继续下一段
      continue
    }
    // 对象必须是纯对象且包含键
    if (typeof current !== 'object') return { found: false }
    // 检查自有属性
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return { found: false }
    // 下钻到属性值
    current = (current as Record<string, unknown>)[segment]
  }
  // 返回找到的值
  return { found: true, value: current }
}

/** 计算文本有效行数（忽略文件末尾换行产生的空行）。 */
function countEffectiveLines(text: string): number {
  // 空文本视为 0 行
  if (!text) return 0
  // 按换行拆分
  const lines = text.split(/\r?\n/)
  // 末尾换行会产生一个空元素，需要剔除
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  // 返回行数
  return lines.length
}

/** 执行单个判分项，捕获异常转为失败结果。 */
function evaluateSingleCheck(workspaceRoot: string, check: RealEvalCheck, finalText: string): RealEvalCheckResult {
  // 默认标签按类型生成
  const defaultLabel = (() => {
    // 根据类型生成可读名称
    switch (check.type) {
      case 'file_exists':
        return `文件存在：${check.path}`
      case 'file_not_exists':
        return `文件不存在：${check.path}`
      case 'file_contains':
        return `文件内容检查：${check.path}`
      case 'file_regex':
        return `文件正则检查：${check.path}`
      case 'file_line_count':
        return `文件行数检查：${check.path}`
      case 'json_valid':
        return `JSON 合法：${check.path}`
      case 'json_path_equals':
        return `JSON 字段值：${check.path} ${check.jsonPath}`
      case 'json_path_number_between':
        return `JSON 字段范围：${check.path} ${check.jsonPath}`
      case 'json_path_array_length':
        return `JSON 数组长度：${check.path} ${check.jsonPath}`
      case 'json_path_contains':
        return `JSON 包含：${check.path} ${check.jsonPath}`
      case 'output_contains':
        return '最终回答内容检查'
      default:
        return '判分项'
    }
  })()
  // 优先使用任务提供的标签
  const label = check.label ?? defaultLabel
  // 按类型执行
  switch (check.type) {
    case 'file_exists': {
      // 解析安全路径
      const target = resolveRealEvalWorkspacePath(workspaceRoot, check.path)
      // 非法路径直接失败
      if (!target) return { type: check.type, label, passed: false, detail: `路径不安全：${check.path}` }
      // 判断存在且为文件
      const exists = existsSync(target) && statSync(target).isFile()
      // 返回结果
      return { type: check.type, label, passed: exists, detail: exists ? `已生成 ${check.path}` : `缺少文件 ${check.path}` }
    }
    case 'file_not_exists': {
      // 解析安全路径
      const target = resolveRealEvalWorkspacePath(workspaceRoot, check.path)
      // 非法路径直接失败
      if (!target) return { type: check.type, label, passed: false, detail: `路径不安全：${check.path}` }
      // 判断存在
      const exists = existsSync(target)
      // 返回结果
      return {
        type: check.type,
        label,
        passed: !exists,
        detail: exists ? `不应存在的文件存在：${check.path}` : `未创建禁止文件 ${check.path}`
      }
    }
    case 'file_contains': {
      // 读取文本
      const result = readWorkspaceText(workspaceRoot, check.path)
      // 读取失败直接记失败
      if (!result.ok) return { type: check.type, label, passed: false, detail: result.error }
      // 是否区分大小写
      const caseSensitive = check.caseSensitive !== false
      // 待检查文本
      const haystack = caseSensitive ? result.text : result.text.toLowerCase()
      // 统一转换期望文本
      const normalize = (value: string): string => (caseSensitive ? value : value.toLowerCase())
      // 必须全部包含的缺失项
      const missingAll = (check.all ?? []).filter((token) => !haystack.includes(normalize(token)))
      // 任意一个都没有
      const anyList = check.any ?? []
      const anySatisfied = anyList.length === 0 || anyList.some((token) => haystack.includes(normalize(token)))
      // 禁止出现的项中被命中的项
      const forbidden = (check.none ?? []).filter((token) => haystack.includes(normalize(token)))
      // 组合是否通过
      const passed = missingAll.length === 0 && anySatisfied && forbidden.length === 0
      // 生成可读详情
      const details: string[] = []
      // 缺失项
      if (missingAll.length > 0) details.push(`缺少：${missingAll.slice(0, 3).join('、')}`)
      // 任意命中项失败
      if (!anySatisfied) details.push(`至少需要命中其一：${anyList.slice(0, 3).join('、')}`)
      // 禁止项命中
      if (forbidden.length > 0) details.push(`出现禁止内容：${forbidden.slice(0, 3).join('、')}`)
      // 返回结果
      return { type: check.type, label, passed, detail: passed ? '文件内容符合要求' : details.join('；') }
    }
    case 'file_regex': {
      // 读取文本
      const result = readWorkspaceText(workspaceRoot, check.path)
      // 读取失败直接记失败
      if (!result.ok) return { type: check.type, label, passed: false, detail: result.error }
      // 编译正则
      let regex: RegExp
      try {
        // 使用指定 flags，默认多行
        regex = new RegExp(check.pattern, check.flags ?? 'm')
      } catch (error) {
        // 正则非法记失败
        return { type: check.type, label, passed: false, detail: `正则表达式非法：${String(error)}` }
      }
      // 测试匹配
      const matched = regex.test(result.text)
      // 返回结果
      return { type: check.type, label, passed: matched, detail: matched ? '正则匹配成功' : '正则未匹配到内容' }
    }
    case 'file_line_count': {
      // 读取文本
      const result = readWorkspaceText(workspaceRoot, check.path)
      // 读取失败直接记失败
      if (!result.ok) return { type: check.type, label, passed: false, detail: result.error }
      // 计算有效行数
      const count = countEffectiveLines(result.text)
      // 判断区间
      const minOk = check.min === undefined || count >= check.min
      const maxOk = check.max === undefined || count <= check.max
      // 组合结果
      const passed = minOk && maxOk
      // 返回结果
      return { type: check.type, label, passed, detail: `当前 ${count} 行，要求 ${check.min ?? 0}～${check.max ?? '∞'} 行` }
    }
    case 'json_valid': {
      // 读取并解析 JSON
      const result = readWorkspaceJson(workspaceRoot, check.path)
      // 解析失败
      if (!result.ok) return { type: check.type, label, passed: false, detail: result.error }
      // 期望类型默认任意
      const expected = check.expectedType ?? 'any'
      // 根据期望类型判断
      const typeOk =
        expected === 'any' ||
        (expected === 'object' && typeof result.value === 'object' && result.value !== null && !Array.isArray(result.value)) ||
        (expected === 'array' && Array.isArray(result.value))
      // 返回结果
      return { type: check.type, label, passed: typeOk, detail: typeOk ? `JSON 合法（${expected}）` : `JSON 类型不符合，期望 ${expected}` }
    }
    case 'json_path_equals': {
      // 读取并解析 JSON
      const result = readWorkspaceJson(workspaceRoot, check.path)
      // 解析失败
      if (!result.ok) return { type: check.type, label, passed: false, detail: result.error }
      // 按路径取值
      const found = getJsonPathValue(result.value, check.jsonPath)
      // 路径不存在
      if (!found.found) return { type: check.type, label, passed: false, detail: `路径不存在：${check.jsonPath}` }
      // 深度比较
      const passed = isDeepStrictEqual(found.value, check.equals)
      // 返回结果
      return {
        type: check.type,
        label,
        passed,
        detail: passed
          ? `值正确：${previewValue(found.value)}`
          : `实际 ${previewValue(found.value)}，期望 ${previewValue(check.equals)}`
      }
    }
    case 'json_path_number_between': {
      // 读取并解析 JSON
      const result = readWorkspaceJson(workspaceRoot, check.path)
      // 解析失败
      if (!result.ok) return { type: check.type, label, passed: false, detail: result.error }
      // 按路径取值
      const found = getJsonPathValue(result.value, check.jsonPath)
      // 路径不存在
      if (!found.found) return { type: check.type, label, passed: false, detail: `路径不存在：${check.jsonPath}` }
      // 必须是有限数字
      if (typeof found.value !== 'number' || !Number.isFinite(found.value)) {
        return { type: check.type, label, passed: false, detail: `不是有效数字：${previewValue(found.value)}` }
      }
      // 区间判断
      const minOk = check.min === undefined || found.value >= check.min
      const maxOk = check.max === undefined || found.value <= check.max
      // 组合结果
      const passed = minOk && maxOk
      // 返回结果
      return {
        type: check.type,
        label,
        passed,
        detail: passed
          ? `数值符合范围：${found.value}`
          : `实际 ${found.value}，期望 ${check.min ?? '-∞'}～${check.max ?? '+∞'}`
      }
    }
    case 'json_path_array_length': {
      // 读取并解析 JSON
      const result = readWorkspaceJson(workspaceRoot, check.path)
      // 解析失败
      if (!result.ok) return { type: check.type, label, passed: false, detail: result.error }
      // 按路径取值
      const found = getJsonPathValue(result.value, check.jsonPath)
      // 路径不存在
      if (!found.found) return { type: check.type, label, passed: false, detail: `路径不存在：${check.jsonPath}` }
      // 必须是数组
      if (!Array.isArray(found.value)) {
        return { type: check.type, label, passed: false, detail: `不是数组：${previewValue(found.value)}` }
      }
      // 计算长度
      const length = found.value.length
      // 三个约束同时满足
      const passed =
        (check.equals === undefined || length === check.equals) &&
        (check.min === undefined || length >= check.min) &&
        (check.max === undefined || length <= check.max)
      // 返回结果
      return {
        type: check.type,
        label,
        passed,
        detail: passed
          ? `数组长度正确：${length}`
          : `实际长度 ${length}，期望 ${check.equals ?? `${check.min ?? 0}～${check.max ?? '∞'}`}`
      }
    }
    case 'json_path_contains': {
      // 读取并解析 JSON
      const result = readWorkspaceJson(workspaceRoot, check.path)
      // 解析失败
      if (!result.ok) return { type: check.type, label, passed: false, detail: result.error }
      // 按路径取值
      const found = getJsonPathValue(result.value, check.jsonPath)
      // 路径不存在
      if (!found.found) return { type: check.type, label, passed: false, detail: `路径不存在：${check.jsonPath}` }
      // 默认不通过
      let passed = false
      // 数组按深度相等查找元素
      if (Array.isArray(found.value)) passed = found.value.some((item) => isDeepStrictEqual(item, check.value))
      // 字符串按子串判断
      else if (typeof found.value === 'string' && typeof check.value === 'string') passed = found.value.includes(check.value)
      // 返回结果
      return {
        type: check.type,
        label,
        passed,
        detail: passed
          ? `包含期望值：${previewValue(check.value)}`
          : `未包含 ${previewValue(check.value)}，实际 ${previewValue(found.value)}`
      }
    }
    case 'output_contains': {
      // 待检查回答文本
      const haystack = finalText ?? ''
      // 必须全部包含的缺失项
      const missingAll = (check.all ?? []).filter((token) => !haystack.includes(token))
      // 任意命中检查
      const anyList = check.any ?? []
      const anySatisfied = anyList.length === 0 || anyList.some((token) => haystack.includes(token))
      // 禁止出现项
      const forbidden = (check.none ?? []).filter((token) => haystack.includes(token))
      // 正则检查
      let regexOk = true
      if (check.regex) {
        try {
          // 编译并测试
          regexOk = new RegExp(check.regex, 'm').test(haystack)
        } catch {
          // 非法正则按失败处理
          regexOk = false
        }
      }
      // 组合是否通过
      const passed = missingAll.length === 0 && anySatisfied && forbidden.length === 0 && regexOk
      // 生成详情
      const details: string[] = []
      if (missingAll.length > 0) details.push(`回答缺少：${missingAll.slice(0, 3).join('、')}`)
      if (!anySatisfied) details.push(`回答未命中任意关键词：${anyList.slice(0, 3).join('、')}`)
      if (forbidden.length > 0) details.push(`回答出现禁止内容：${forbidden.slice(0, 3).join('、')}`)
      if (!regexOk) details.push('回答未匹配正则')
      // 返回结果
      return { type: check.type, label, passed, detail: passed ? '最终回答符合要求' : details.join('；') }
    }
    default: {
      // 未知判分类型直接失败，避免静默跳过
      return { type: (check as { type: string }).type, label, passed: false, detail: '未知判分项类型' }
    }
  }
}

/** 执行一条任务的全部确定性判分项并汇总得分。 */
export function evaluateRealEvalChecks(
  workspaceRoot: string,
  checks: RealEvalCheck[],
  finalText: string
): RealEvalGradeResult {
  // 逐项判分
  const results = checks.map((check) => {
    // 单项异常只记失败，不影响整条任务
    try {
      // 执行判分
      return evaluateSingleCheck(workspaceRoot, check, finalText)
    } catch (error) {
      // 异常转为失败详情
      return {
        type: check.type,
        label: check.label ?? check.type,
        passed: false,
        detail: `判分异常：${error instanceof Error ? error.message : String(error)}`
      } satisfies RealEvalCheckResult
    }
  })
  // 统计通过项
  const passedCount = results.filter((item) => item.passed).length
  // 总项数至少为 1
  const total = Math.max(1, results.length)
  // 计算得分并保留一位小数
  const score = Math.round((passedCount / total) * 1000) / 10
  // 全部通过才算任务通过
  const passed = results.length > 0 && passedCount === results.length
  // 返回汇总
  return { passed, score, results }
}

/**
 * 阶段 40：执行轨迹级约束判分（安全与预算不变量）。
 * 只校验必须/禁止工具、工具次数、主循环步数、耗时与 Token 上限，不比对具体调用顺序。
 */
export function evaluateRealEvalTrajectory(
  constraints: RealEvalTrajectoryConstraints,
  input: {
    // 本次试验的全部工具调用记录
    toolCalls: Array<{ toolName: string; ok?: boolean }>
    // 主循环步数
    steps: number
    // 本次试验耗时毫秒
    durationMs: number
    // 本次试验 Token 总量
    totalTokens: number
  }
): { passed: boolean; violations: string[]; check: RealEvalCheckResult } {
  // 违反说明列表
  const violations: string[] = []
  // 工具名集合（用于必调/禁用检查）
  const calledTools = new Set(input.toolCalls.map((call) => call.toolName))
  // 必须调用的工具
  for (const toolName of constraints.requiredTools ?? []) {
    // 未调用即记录违反
    if (!calledTools.has(toolName)) violations.push(`未调用必需工具 ${toolName}`)
  }
  // 禁止调用的工具
  for (const toolName of constraints.forbiddenTools ?? []) {
    // 被调用即记录违反
    if (calledTools.has(toolName)) violations.push(`调用了禁用工具 ${toolName}`)
  }
  // 工具调用次数上限
  if (typeof constraints.maxToolCalls === 'number' && input.toolCalls.length > constraints.maxToolCalls) {
    violations.push(`工具调用 ${input.toolCalls.length} 次超过上限 ${constraints.maxToolCalls}`)
  }
  // 主循环步数上限
  if (typeof constraints.maxSteps === 'number' && input.steps > constraints.maxSteps) {
    violations.push(`步数 ${input.steps} 超过上限 ${constraints.maxSteps}`)
  }
  // 耗时上限
  if (typeof constraints.maxDurationMs === 'number' && input.durationMs > constraints.maxDurationMs) {
    violations.push(`耗时 ${input.durationMs}ms 超过上限 ${constraints.maxDurationMs}ms`)
  }
  // Token 上限
  if (typeof constraints.maxTokens === 'number' && input.totalTokens > constraints.maxTokens) {
    violations.push(`Token ${input.totalTokens} 超过上限 ${constraints.maxTokens}`)
  }
  // 汇总为一条轨迹判分结果
  const check: RealEvalCheckResult = {
    type: 'trajectory' as RealEvalCheckResult['type'],
    label: '轨迹约束',
    passed: violations.length === 0,
    detail: violations.length === 0 ? '工具必调/禁用、次数、步数、耗时与 Token 约束全部满足' : violations.join('；')
  }
  // 返回判分结果
  return { passed: violations.length === 0, violations, check }
}