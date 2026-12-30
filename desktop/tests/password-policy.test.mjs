/**
 * 阶段 28 测试：桌面端统一密码规则（最小长度 8 位，与云端 password_min_length 对齐）。
 * 覆盖：最小长度常量、长度判断边界（7 位拒绝 / 8 位通过）、统一提示文案。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 从编译输出加载被测模块（tsc -p tests/tsconfig.agent-test.json 的产物）
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { PASSWORD_MIN_LENGTH, PASSWORD_MIN_LENGTH_TEXT, isPasswordLongEnough, passwordTooShortMessage } = require(
  `${buildRoot}/shared/password-policy.js`
)

test('password-policy：最小长度与云端保持一致为 8 位', () => {
  // 最小长度必须是 8，和云端 settings.password_min_length 一致
  assert.equal(PASSWORD_MIN_LENGTH, 8)
  // 复用文案格式统一
  assert.equal(PASSWORD_MIN_LENGTH_TEXT, '至少 8 位')
})

test('password-policy：长度边界判断 7 位拒绝、8 位通过', () => {
  // 复现截图里的 6 位密码：不通过
  assert.equal(isPasswordLongEnough('123456'), false)
  // 差 1 位到下限：不通过
  assert.equal(isPasswordLongEnough('1234567'), false)
  // 刚好 8 位：通过
  assert.equal(isPasswordLongEnough('12345678'), true)
  // 空字符串：不通过
  assert.equal(isPasswordLongEnough(''), false)
})

test('password-policy：统一中文提示文案', () => {
  // 默认标签为「密码」
  assert.equal(passwordTooShortMessage(), '密码至少 8 位')
  // 可按场景替换标签
  assert.equal(passwordTooShortMessage('初始密码'), '初始密码至少 8 位')
  assert.equal(passwordTooShortMessage('新密码'), '新密码至少 8 位')
})