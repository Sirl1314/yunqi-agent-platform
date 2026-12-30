/**
 * 阶段 28 测试：桌面端统一邮箱格式规则（与云端 validate_email_format 对齐）。
 * 覆盖：合法邮箱、大小写归一化、长度/字符/域名标签/顶级域名/IP 形式等非法样例。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 从编译输出加载被测模块（tsc -p tests/tsconfig.agent-test.json 的产物）
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { EMAIL_MAX_LENGTH, EMAIL_LOCAL_PART_MAX_LENGTH, INVALID_EMAIL_MESSAGE, normalizeEmail, isValidEmail } = require(
  `${buildRoot}/shared/email-policy.js`
)

test('email-policy：常量与提示文案', () => {
  // RFC 5321 长度上限
  assert.equal(EMAIL_MAX_LENGTH, 254)
  assert.equal(EMAIL_LOCAL_PART_MAX_LENGTH, 64)
  // 统一中文提示
  assert.equal(INVALID_EMAIL_MESSAGE, '请输入正确的邮箱地址')
})

test('email-policy：合法邮箱通过并统一小写', () => {
  // 常见 QQ 邮箱地址
  assert.equal(isValidEmail('user@example.com'), true)
  // 大小写与首尾空格归一化
  assert.equal(normalizeEmail('  Boss@QQ.COM '), 'boss@qq.com')
  assert.equal(isValidEmail('  Boss@QQ.COM '), true)
  // 带加号与多级子域名
  assert.equal(isValidEmail('user.name+tag@mail.example.co.uk'), true)
})

test('email-policy：非法邮箱全部拒绝', () => {
  // 基础格式错误
  for (const raw of ['', 'plainaddress', 'a@b', 'a@@qq.com', 'a b@qq.com']) {
    assert.equal(isValidEmail(raw), false, `应拒绝 ${raw}`)
  }
  // 本地部分点号与字符错误
  for (const raw of ['.a@qq.com', 'a..b@qq.com', 'a.@qq.com', 'a@-qq.com', 'a@qq-.com', 'a@qq..com']) {
    assert.equal(isValidEmail(raw), false, `应拒绝 ${raw}`)
  }
  // 顶级域名与 IP 形式
  for (const raw of ['a@qq.c', 'a@qq.c1', 'a@127.0.0.1']) {
    assert.equal(isValidEmail(raw), false, `应拒绝 ${raw}`)
  }
  // 本地部分超长（65 位）与总长度超长（64 + 1 + 193 > 254）
  assert.equal(isValidEmail(`${'a'.repeat(65)}@qq.com`), false)
  assert.equal(isValidEmail(`${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(60)}.com`), false)
})