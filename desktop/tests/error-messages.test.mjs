/**
 * 阶段 21A 测试：全局错误文案映射与归一化（node --test，无外部依赖）。
 * 覆盖：IPC 前缀剥离、结构化错误 code 优先、片段匹配、未知错误兜底。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 从编译输出加载被测模块（tsc -p tests/tsconfig.agent-test.json 的产物）
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { extractErrorMessage, normalizeError, formatCloudValidationDetail } = require(`${buildRoot}/shared/error-messages.js`)

test('extractErrorMessage：剥离 Electron IPC 包装前缀', () => {
  // 标准 invoke 异常形态
  const raw = new Error("Error invoking remote method 'agent:stream': Error: 额度不足，请联系管理员")
  assert.equal(extractErrorMessage(raw), '额度不足，请联系管理员')
  // 双引号变体
  const raw2 = new Error('Error invoking remote method "users:getMe": Error: 未登录')
  assert.equal(extractErrorMessage(raw2), '未登录')
  // 无包装的普通错误原样返回
  const plain = new Error('网络连接失败')
  assert.equal(extractErrorMessage(plain), '网络连接失败')
  // 字符串直接返回
  assert.equal(extractErrorMessage('参数错误'), '参数错误')
  // 非错误类型安全兜底
  assert.equal(extractErrorMessage(123), '123')
})

test('normalizeError：结构化对象按 code 优先映射', () => {
  // {ok:false, code, message} 形态
  const structured = { ok: false, code: 'INSUFFICIENT_QUOTA', message: 'raw detail' }
  const result = normalizeError(structured)
  assert.equal(result.known, true)
  assert.equal(result.code, 'INSUFFICIENT_QUOTA')
  assert.equal(result.message, '额度不足，请联系管理员或补充额度')
  assert.equal(result.detail, 'raw detail')
  // 未知 code 回落到 message 片段匹配
  const unknownCode = { ok: false, code: 'SOMETHING_NEW', message: '当前账号没有权限执行此操作' }
  const result2 = normalizeError(unknownCode)
  assert.equal(result2.known, true)
  assert.equal(result2.message, '没有权限执行此操作')
})

test('normalizeError：文本片段匹配（大小写不敏感）', () => {
  // 网络错误片段
  const net = normalizeError(new Error('connect ECONNREFUSED 127.0.0.1:8000'))
  assert.equal(net.known, true)
  assert.equal(net.message, '无法连接到服务器，请确认云端服务已启动')
  // 超时片段（英文）
  const timeout = normalizeError(new Error('request timed out after 30s'))
  assert.equal(timeout.known, true)
  assert.equal(timeout.message, '请求超时，请稍后重试')
  // 中文片段
  const quota = normalizeError(new Error('当前租户额度不足，无法继续'))
  assert.equal(quota.message, '额度不足，请联系管理员或补充额度')
})

test('normalizeError：错误码全集精确匹配', () => {
  const result = normalizeError(new Error('NOT_LOGGED_IN'))
  assert.equal(result.known, true)
  assert.equal(result.code, 'NOT_LOGGED_IN')
  assert.equal(result.message, '尚未登录，请先登录后再操作')
})

test('normalizeError：未知错误保留原文并标记 unknown', () => {
  const result = normalizeError(new Error('数据库约束冲突：唯一键重复'))
  assert.equal(result.known, false)
  assert.equal(result.code, 'unknown')
  assert.equal(result.message, '数据库约束冲突：唯一键重复')
})

test('normalizeError：空消息走兜底文案', () => {
  const result = normalizeError(new Error(''), '自定义兜底')
  assert.equal(result.message, '自定义兜底')
  // 未传 fallback 用默认文案
  const result2 = normalizeError(new Error(''))
  assert.equal(result2.message, '操作失败，请稍后重试')
})

test('normalizeError：null/undefined/非对象安全处理', () => {
  const result = normalizeError(undefined)
  assert.equal(result.message, '操作失败，请稍后重试')
  const result2 = normalizeError(null)
  assert.equal(result2.message, '操作失败，请稍后重试')
  const result3 = normalizeError({})
  assert.equal(result3.message, '操作失败，请稍后重试')
})

test('formatCloudValidationDetail：FastAPI 校验错误数组翻译成中文', () => {
  // 复现线上平台账号建号：密码 6 位，云端 422 返回 string_too_short 数组
  const detail = [
    {
      type: 'string_too_short',
      loc: ['body', 'password'],
      msg: 'String should have at least 8 characters',
      input: '123456',
      ctx: { min_length: 8 }
    }
  ]
  assert.equal(formatCloudValidationDetail(detail), '密码至少 8 个字符')
  // 多条错误用中文分号拼接
  const multi = [
    { type: 'string_too_long', loc: ['body', 'name'], msg: 'too long', ctx: { max_length: 100 } },
    { type: 'missing', loc: ['body', 'email'], msg: 'Field required' }
  ]
  assert.equal(formatCloudValidationDetail(multi), '名称不能超过 100 个字符；缺少必填项：邮箱')
  // 自定义 value_error 剥掉英文前缀，直接展示后端中文提示
  const valueError = [{ type: 'value_error', loc: ['body', 'email'], msg: 'Value error, 请输入正确的邮箱地址' }]
  assert.equal(formatCloudValidationDetail(valueError), '请输入正确的邮箱地址')
  // 字符串 detail 原样返回
  assert.equal(formatCloudValidationDetail('自助注册已关闭'), '自助注册已关闭')
  // 未知错误类型走通用中文兜底，不泄露原始 JSON
  const unknown = [{ type: 'something_new', loc: ['body', 'password'], msg: 'weird error' }]
  assert.equal(formatCloudValidationDetail(unknown), '密码：weird error')
  // 空数组给通用中文提示
  assert.equal(formatCloudValidationDetail([]), '请求参数不合法')
})
