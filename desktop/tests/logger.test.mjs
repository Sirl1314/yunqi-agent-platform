/**
 * 阶段 70 桌面端日志离线测试（node:test，不依赖 Electron、不调用任何模型）。
 * 覆盖：JSON Lines 写入与级别过滤、脱敏（文本与结构化字段）、大小轮转与保留份数、
 * 渲染层上报规范化、尾部读取与诊断包生成、日志级别解析。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const {
  DesktopFileLogger,
  countLogFiles,
  normalizeRendererReport,
  redactText,
  redactValue,
  resolveLogLevel
} = require(`${buildRoot}/main/logger/core.js`)

/** 创建临时日志目录，测试结束后清理。 */
function withTempDir(fn) {
  // 独立临时目录避免用例间互相影响
  const dir = mkdtempSync(join(tmpdir(), 'yunqi-logger-'))
  try {
    // 执行用例
    return fn(dir)
  } finally {
    // 递归删除临时目录
    rmSync(dir, { recursive: true, force: true })
  }
}

test('DesktopFileLogger：写入 JSON Lines、过滤低级别日志', () => {
  withTempDir((dir) => {
    // 默认 info 级别
    const logger = new DesktopFileLogger({ dir, level: 'info', now: () => new Date('2026-12-29T00:00:00.000Z') })
    // info 写入成功
    assert.equal(logger.write('info', 'main', 'console', '应用启动'), true)
    // debug 被过滤
    assert.equal(logger.write('debug', 'main', 'console', '调试细节'), false)
    // 带附加数据写入
    assert.equal(logger.write('warn', 'renderer', 'ui', '按钮异常', { code: 500 }), true)
    // 主日志文件应存在
    assert.equal(existsSync(logger.mainFilePath), true)
    // 逐行解析 JSON
    const lines = readFileSync(logger.mainFilePath, 'utf8').trim().split('\n')
    assert.equal(lines.length, 2)
    const first = JSON.parse(lines[0])
    assert.equal(first.ts, '2026-12-29T00:00:00.000Z')
    assert.equal(first.level, 'info')
    assert.equal(first.scope, 'main')
    assert.equal(first.message, '应用启动')
    const second = JSON.parse(lines[1])
    assert.equal(second.level, 'warn')
    assert.equal(second.scope, 'renderer')
    assert.equal(second.data.code, 500)
  })
})

test('脱敏：文本密钥与结构化敏感字段都不落盘', () => {
  // 文本脱敏覆盖 Bearer / 内联 key=value / URL 凭据 / 厂商 Key
  assert.ok(!redactText('Authorization: Bearer abcdef1234567890').includes('abcdef1234567890'))
  assert.ok(!redactText('api_key=sk-1234567890abcdef').includes('sk-1234567890abcdef'))
  assert.ok(!redactText('postgres://user:supersecret@host/db').includes('supersecret'))
  // 结构化脱敏：敏感键替换，统计字段不误伤
  const sanitized = redactValue({
    api_key: 'plain-key',
    nested: { password: 'p@ss', tokens: 42 },
    note: 'Bearer abcdefghijklmnop',
    deep: { a: { b: { c: { d: { e: 1 } } } } }
  })
  assert.equal(sanitized.api_key, '[REDACTED]')
  assert.equal(sanitized.nested.password, '[REDACTED]')
  assert.equal(sanitized.nested.tokens, 42)
  assert.equal(sanitized.note, 'Bearer [REDACTED]')
  // 超过最大深度的值被截断
  assert.equal(sanitized.deep.a.b.c, '[Truncated]')
})

test('DesktopFileLogger：写入文件前脱敏敏感字段与密钥文本', () => {
  withTempDir((dir) => {
    // 建日志器
    const logger = new DesktopFileLogger({ dir, level: 'debug' })
    // 故意塞入密钥与密码
    logger.write('error', 'main', 'http', '请求失败 Authorization: Bearer leak-token-123456', {
      apiKey: 'sk-leak-1234567890abcdef',
      password: 'my-secret-pass'
    })
    // 读取落盘内容检查
    const content = readFileSync(logger.mainFilePath, 'utf8')
    assert.ok(!content.includes('leak-token-123456'))
    assert.ok(!content.includes('sk-leak-1234567890abcdef'))
    assert.ok(!content.includes('my-secret-pass'))
    const entry = JSON.parse(content.trim())
    assert.equal(entry.data.apiKey, '[REDACTED]')
    assert.equal(entry.data.password, '[REDACTED]')
  })
})

test('DesktopFileLogger：超过单文件上限按大小轮转并只保留指定份数', () => {
  withTempDir((dir) => {
    // 极小上限触发频繁轮转：单文件 300 字节、共保留 3 份
    const logger = new DesktopFileLogger({ dir, level: 'info', maxBytes: 300, maxFiles: 3 })
    // 连续写入 12 条较长日志
    for (let i = 0; i < 12; i += 1) {
      logger.write('info', 'main', 'rotate', `第 ${i} 条日志-${'x'.repeat(120)}`)
    }
    // 最多只保留 3 个日志文件
    assert.equal(countLogFiles(dir), 3)
    // 当前主日志与两份轮转文件应存在
    assert.equal(existsSync(join(dir, 'main.log')), true)
    assert.equal(existsSync(join(dir, 'main.1.log')), true)
    assert.equal(existsSync(join(dir, 'main.2.log')), true)
    // 最旧文件（序号 3）已被删除
    assert.equal(existsSync(join(dir, 'main.3.log')), false)
    // 主日志应包含最新的第 11 条
    assert.ok(readFileSync(join(dir, 'main.log'), 'utf8').includes('第 11 条日志'))
    // 文件清单按新到旧返回
    const files = logger.listFiles()
    assert.deepEqual(
      files.map((item) => item.name),
      ['main.log', 'main.1.log', 'main.2.log']
    )
  })
})

test('normalizeRendererReport：规范化合法上报并丢弃空正文/越界字段', () => {
  // 缺正文返回 null
  assert.equal(normalizeRendererReport({ level: 'error' }), null)
  assert.equal(normalizeRendererReport(null), null)
  // 合法上报：级别白名单、默认模块、仅保留定位字段
  const report = normalizeRendererReport({
    level: 'warn',
    message: '界面警告',
    filename: 'app.js',
    lineno: 10,
    arbitrary: 'drop-me'
  })
  assert.equal(report.level, 'warn')
  assert.equal(report.module, 'renderer')
  assert.equal(report.message, '界面警告')
  assert.equal(report.data.filename, 'app.js')
  assert.equal(report.data.lineno, 10)
  assert.equal(report.data.arbitrary, undefined)
  // 非法级别降级为 error
  const fallback = normalizeRendererReport({ level: 'fatal', message: '崩溃' })
  assert.equal(fallback.level, 'error')
})

test('DesktopFileLogger：尾部读取与诊断包包含环境信息并脱敏', () => {
  withTempDir((dir) => {
    // 写 5 条日志
    const logger = new DesktopFileLogger({ dir, level: 'info' })
    for (let i = 0; i < 5; i += 1) logger.write('info', 'renderer', 'ui', `line-${i}`)
    // 尾部读取只返回最后两行
    const recent = logger.readRecentLines(2)
    assert.equal(recent.length, 2)
    assert.ok(recent[1].includes('line-4'))
    // 诊断包正文包含环境信息与全部日志
    const text = logger.buildDiagnosticsText({
      appVersion: '0.1.17',
      api_key: 'should-not-leak',
      logDir: dir
    })
    assert.ok(text.includes('云栖桌面端诊断包'))
    assert.ok(text.includes('0.1.17'))
    assert.ok(text.includes('line-0'))
    assert.ok(text.includes('line-4'))
    assert.ok(!text.includes('should-not-leak'))
  })
})

test('resolveLogLevel：大小写与非法值统一回落 info', () => {
  assert.equal(resolveLogLevel('DEBUG'), 'debug')
  assert.equal(resolveLogLevel(' warn '), 'warn')
  assert.equal(resolveLogLevel('verbose'), 'info')
  assert.equal(resolveLogLevel(undefined), 'info')
  assert.equal(resolveLogLevel(''), 'info')
})

test('DesktopFileLogger：旧日志文件读取失败时诊断包仍可用', () => {
  withTempDir((dir) => {
    // 只创建一个无法按 JSON 解析的旧轮转文件，不应影响诊断包拼接
    writeFileSync(join(dir, 'main.1.log'), 'legacy raw line\n', 'utf8')
    const logger = new DesktopFileLogger({ dir, level: 'info' })
    logger.write('info', 'main', 'console', '当前日志')
    const text = logger.buildDiagnosticsText({ appVersion: 'test' })
    assert.ok(text.includes('legacy raw line'))
    assert.ok(text.includes('当前日志'))
  })
})