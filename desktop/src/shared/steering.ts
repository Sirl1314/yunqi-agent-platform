/**
 * 阶段 22B：运行中引导消息的共享纯文本工具（主进程与渲染层共用，禁止两边各写一份）。
 */

/**
 * 把等待注入队列里的引导文本与当前输入草稿合并为一次强行引导消息。
 * 规则：按“先排队、后当前草稿”的输入顺序拼接；每段去首尾空白并过滤空串；用换行分隔。
 */
export function combineSteerTexts(pendingTexts: Array<string | null | undefined>, draft: string): string {
  // 收集待发送片段：先待注入队列，后当前草稿
  const parts: string[] = []
  // 逐条归一化待注入文本
  for (const item of pendingTexts) {
    // 只接受字符串并去除首尾空白
    const text = typeof item === 'string' ? item.trim() : ''
    // 非空才保留
    if (text) parts.push(text)
  }
  // 归一化当前草稿
  const draftText = typeof draft === 'string' ? draft.trim() : ''
  // 草稿非空时追加到末尾
  if (draftText) parts.push(draftText)
  // 用换行拼成一条用户消息
  return parts.join('\n')
}