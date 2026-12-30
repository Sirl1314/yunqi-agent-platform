/**
 * 会话标题截断测试：验证新建会话标题上限为 24 字、顶栏展示截断为 18 字并追加省略号。
 * 对应改动：shared/conversation-title.ts 供主进程与渲染层共用。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
// 读取共享标题常量与截断函数
const { CONVERSATION_TITLE_MAX_CHARS, TOPBAR_TITLE_DISPLAY_MAX_CHARS, truncateTitleForTopbar } = require(
  `${buildRoot}/shared/conversation-title.js`
)

test('conversation-title：存储上限 24 字、顶栏展示上限 18 字', () => {
  // 新建会话标题截取上限
  assert.equal(CONVERSATION_TITLE_MAX_CHARS, 24)
  // 顶栏可见标题截断上限
  assert.equal(TOPBAR_TITLE_DISPLAY_MAX_CHARS, 18)
})

test('conversation-title：短标题原样返回、长标题截断并加省略号', () => {
  // 未超长原样返回
  assert.equal(truncateTitleForTopbar('新对话'), '新对话')
  // 刚好 18 字不截断
  const exactly18 = '一二三四五六七八九十一二三四五六七八'
  assert.equal(truncateTitleForTopbar(exactly18), exactly18)
  // 超过 18 字截取前 18 字并追加省略号
  const longTitle = '帮我在深圳坪山给一套房做定价分析：招商花园城，89 平三房，'
  assert.equal(truncateTitleForTopbar(longTitle), `${longTitle.slice(0, 18)}…`)
  // 空标题回退新对话
  assert.equal(truncateTitleForTopbar('   '), '新对话')
})