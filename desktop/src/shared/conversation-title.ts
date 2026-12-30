/**
 * 会话标题长度与顶栏展示截断的统一约定（单一事实来源）。
 * 新建会话与顶栏展示共用这里的常量，避免两处各写一个魔法数字导致长度不一致。
 */

// 新建会话时从首条用户消息截取并保存的最大字数（原为 30，缩短后侧栏/顶栏更清爽）
export const CONVERSATION_TITLE_MAX_CHARS = 24

// 顶栏标题最多展示的字数（中文字符约 18 个宽，两侧能留出足够空隙保证视觉居中）
export const TOPBAR_TITLE_DISPLAY_MAX_CHARS = 18

/**
 * 顶栏标题显示文案：超过最大展示字数时截取前 N 字并追加省略号。
 * 仅影响顶栏的可见文字，完整标题仍由悬停提示（title 属性）与侧栏展示。
 */
export function truncateTitleForTopbar(title: string): string {
  // 归一化：去掉首尾空白，空标题回退“新对话”
  const normalized = title.trim() || '新对话'
  // 按字符（码点）切分，避免截断 emoji 等代理对字符
  const chars = Array.from(normalized)
  // 未超长时原样返回
  if (chars.length <= TOPBAR_TITLE_DISPLAY_MAX_CHARS) return normalized
  // 超长时截取前 N 字并追加省略号
  return `${chars.slice(0, TOPBAR_TITLE_DISPLAY_MAX_CHARS).join('')}…`
}