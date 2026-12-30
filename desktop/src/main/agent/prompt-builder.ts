import type { PromptContext } from './tool-registry'
// 引入统一的北京时间格式化工具，保证提示词与联网搜索使用同一时间基准
import { formatBeijingDateTime } from '../../shared/time'
// 引入提示词分区标签，稳定前缀与动态上下文分层清晰
import { formatPromptSection } from './prompt-registry'

/** 生成当前时间上下文，逐步注入系统提示词，避免模型先调 get_current_time 或猜日期。 */
export function buildCurrentTimePrompt(now: Date = new Date()): string {
  // 固定按北京时间格式化当前日期、星期与时分
  const text = formatBeijingDateTime(now)
  // 拼接明确的日期使用规则
  return `当前时间（北京时间，UTC+8）：${text}。涉及“今天、今日、最新、当前、最近”等时间相关问题时，以这个时间为准；联网搜索的 query 必须写出具体日期，不需要为了确认日期调用 get_current_time。`
}

/**
 * 阶段 21S：按“稳定前缀 → 动态后缀”顺序构造系统提示词。
 * 稳定部分（核心规则、角色、项目规则、Skill 摘要）放前面，记忆/后台结果/摘要/时间/待办放后面，
 * 对齐 Anthropic context engineering 与主流模型 prompt cache 的最佳实践。
 */
export function buildSystemPrompt(context: PromptContext): string {
  // 基础提示词（已包含 core_rules 与 tool_and_workflow_rules 分区）放最前面
  const parts = [context.agentSystemPrompt.trim()]

  // 已启用 Skill 摘要存在时追加（同一会话内相对稳定）
  if (context.skillSummaries.length > 0) {
    // 每个 Skill 占一行并包进 available_skills 分区
    parts.push(
      formatPromptSection(
        'available_skills',
        '可用 Skill（需要完整步骤时调用 load_skill 读取）：\n' +
          context.skillSummaries.map((item) => `- ${item}`).join('\n')
      )
    )
  }

  // 阶段 21I：用户斜杠点名的技能全文预注入（属于本轮稳定指令，放在动态记忆之前）
  if (context.invokedSkillBlocks && context.invokedSkillBlocks.length > 0) {
    // 逐块整体追加并包进 invoked_skills 分区
    parts.push(formatPromptSection('invoked_skills', context.invokedSkillBlocks.join('\n\n')))
  }

  // 阶段 21S：长期记忆放在稳定前缀之后，避免记忆变化导致前面大段提示词缓存失效
  if (context.memoryContext && context.memoryContext.trim()) {
    // 包进 long_term_memory 分区
    parts.push(formatPromptSection('long_term_memory', context.memoryContext))
  }

  // 阶段 21S：后台子 Agent 结果属于本轮动态信息
  if (context.backgroundContext && context.backgroundContext.trim()) {
    // 包进 background_subagents 分区
    parts.push(formatPromptSection('background_subagents', context.backgroundContext))
  }

  // 阶段 21S：早期对话压缩摘要属于动态信息，放在时间与待办之前
  if (context.compactionContext && context.compactionContext.trim()) {
    // 包进 conversation_summary 分区
    parts.push(formatPromptSection('conversation_summary', context.compactionContext))
  }

  // 当前时间上下文（逐步动态注入，跨零点也能更新；保持纯文本开头兼容既有测试）
  if (context.timeContext && context.timeContext.trim()) {
    // 追加北京时间说明
    parts.push(context.timeContext.trim())
  }

  // 当前会话待办清单上下文（每步模型调用前动态传入；为空不追加）
  if (context.todoContext && context.todoContext.trim()) {
    // 追加待办清单与 Plan/Execute 阶段说明
    parts.push(context.todoContext.trim())
  }

  // 过滤空段落并用空行拼接
  return parts.filter(Boolean).join('\n\n')
}