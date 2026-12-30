/**
 * 阶段 21I 测试：斜杠技能指令解析（node --test，无外部依赖）。
 * 覆盖：行首/空白后匹配、去重保序、忽略路径与普通文本、连字符下划线名称。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 从 tsc 编译产物加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { extractSkillInvocations } = require(`${buildRoot}/main/agent/skills/invoke.js`)

test('extractSkillInvocations：识别行首与空白后的 /技能名', () => {
  // 行首直接调用
  assert.deepEqual(extractSkillInvocations('/housing-loan-helper 帮我算月供'), ['housing-loan-helper'])
  // 句中空白后调用
  assert.deepEqual(extractSkillInvocations('请用 /housing-valuation-report 生成报告'), [
    'housing-valuation-report'
  ])
  // 下划线名称也合法
  assert.deepEqual(extractSkillInvocations('/loan_helper'), ['loan_helper'])
})

test('extractSkillInvocations：多个指令去重且保持首次出现顺序', () => {
  const text = '/alpha 先做，然后 /beta，再回到 /alpha'
  assert.deepEqual(extractSkillInvocations(text), ['alpha', 'beta'])
})

test('extractSkillInvocations：不匹配普通文本、路径与未完成片段边界外的符号', () => {
  // 没有斜杠指令
  assert.deepEqual(extractSkillInvocations('普通问题，没有技能'), [])
  // 斜杠前不是空白（如 URL 路径片段）不匹配
  assert.deepEqual(extractSkillInvocations('https://example.com/foo/bar'), [])
  // 空字符串
  assert.deepEqual(extractSkillInvocations(''), [])
})

test('extractSkillInvocations：指令后紧跟标点时名称在标点处结束', () => {
  // 正则只吃名称字符，中文标点自然截断
  assert.deepEqual(extractSkillInvocations('请调用 /alpha。'), ['alpha'])
})
