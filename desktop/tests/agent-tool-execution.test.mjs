/**
 * 阶段 16A 统一工具执行契约单元测试：
 * 覆盖取消优先返回、工具超时、同步异常结构化、业务错误透传、子进程取消终止与容器预取消。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

// 从测试构建目录加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const { executeToolWithContract, resolveToolTimeoutMs, TOOL_ERROR_CODES } = require(
  `${buildRoot}/main/agent/tool-execution.js`
)
const { AGENT_RUNTIME_LIMITS } = require(`${buildRoot}/shared/agent-runtime-limits.js`)
const { runSkillScript } = require(`${buildRoot}/main/agent/skills/runner.js`)
const { runInContainer } = require(`${buildRoot}/main/agent/security/container-sandbox.js`)

/** 构造最小工具定义，测试统一执行契约。 */
function makeTool(overrides = {}) {
  // 合并默认工具字段与用例覆盖字段
  return {
    name: 'test_tool',
    description: '测试工具',
    source: 'local',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ({ ok: true }),
    ...overrides
  }
}

test('外层取消时立即返回 TOOL_CANCELLED，且工具收到的 signal 同步中止', async () => {
  // 创建外层取消控制器
  const controller = new AbortController()
  // 记录工具收到的信号
  let receivedSignal
  // 构造永不返回且不主动响应信号的“顽固工具”，验证框架层不会卡死
  const tool = makeTool({
    name: 'stubborn_tool',
    execute: async (_args, context) => {
      // 保存工具上下文信号
      receivedSignal = context.signal
      // 永不完成，只能靠外层取消竞争返回
      await new Promise(() => {})
      // 不可达返回
      return { ok: true }
    }
  })
  // 记录开始时间
  const startedAt = Date.now()
  // 30ms 后触发用户取消
  setTimeout(() => controller.abort(), 30)
  // 执行工具
  const outcome = await executeToolWithContract(tool, {}, { callId: 'cancel-1', signal: controller.signal })
  // 必须标记为取消
  assert.equal(outcome.cancelled, true)
  // 必须返回标准取消错误码
  assert.equal(outcome.errorCode, TOOL_ERROR_CODES.CANCELLED)
  // 结果必须是 ok:false
  assert.equal(outcome.ok, false)
  // 工具收到的信号必须已中止
  assert.equal(receivedSignal.aborted, true)
  // 必须在取消后快速返回，而不是等待工具自己结束
  assert.ok(Date.now() - startedAt < 1000)
})

test('外层已取消时直接短路，不启动工具执行', async () => {
  // 预先取消的控制器
  const controller = new AbortController()
  // 触发取消
  controller.abort()
  // 记录工具是否被调用
  let called = false
  // 构造工具
  const tool = makeTool({
    execute: async () => {
      // 标记被调用
      called = true
      // 返回成功
      return { ok: true }
    }
  })
  // 执行工具
  const outcome = await executeToolWithContract(tool, {}, { callId: 'cancel-2', signal: controller.signal })
  // 不应调用工具
  assert.equal(called, false)
  // 必须返回取消结果
  assert.equal(outcome.cancelled, true)
})

test('工具超时后中止 signal 并返回 TOOL_TIMEOUT，超时配置从工具声明读取', async () => {
  // 记录工具收到的信号
  let receivedSignal
  // 构造 40ms 超时的永不完成工具
  const tool = makeTool({
    name: 'slow_tool',
    timeoutMs: 40,
    execute: async (_args, context) => {
      // 保存信号
      receivedSignal = context.signal
      // 永不完成，等待外层超时竞争
      await new Promise(() => {})
      // 不可达返回
      return { ok: true }
    }
  })
  // 执行工具
  const outcome = await executeToolWithContract(tool, {}, { callId: 'timeout-1' })
  // 必须标记超时
  assert.equal(outcome.timedOut, true)
  // 必须返回标准超时错误码
  assert.equal(outcome.errorCode, TOOL_ERROR_CODES.TIMEOUT)
  // 记录实际超时配置
  assert.equal(outcome.timeoutMs, 40)
  // 工具信号必须被中止，以便清理子进程/网络请求
  assert.equal(receivedSignal.aborted, true)
  // 错误结果需带可读超时毫秒数
  assert.equal(outcome.result.error.timeoutMs, 40)
  // 解析后的工具超时与声明一致
  assert.equal(resolveToolTimeoutMs(tool), 40)
  // 未声明超时时使用集中配置默认值
  assert.equal(resolveToolTimeoutMs(makeTool()), AGENT_RUNTIME_LIMITS.toolDefaultTimeoutMs)
})

test('工具未捕获异常转为结构化 TOOL_ERROR，业务错误结果原样透传', async () => {
  // 抛出异常的工具
  const throwingTool = makeTool({
    name: 'broken_tool',
    execute: async () => {
      // 模拟运行时异常
      throw new Error('模拟执行异常')
    }
  })
  // 执行并检查结构化错误
  const failed = await executeToolWithContract(throwingTool, {}, { callId: 'error-1' })
  // 标记失败
  assert.equal(failed.ok, false)
  // 错误码为标准执行异常
  assert.equal(failed.errorCode, TOOL_ERROR_CODES.EXECUTION_FAILED)
  // 错误信息包含原始原因
  assert.match(failed.result.error.message, /模拟执行异常/)
  // 构造返回业务错误的工具
  const originalError = { ok: false, error: { code: 'MCP_TOOL_ERROR', message: '远端返回失败' } }
  // 原样返回业务错误的工具
  const businessTool = makeTool({
    name: 'business_tool',
    execute: async () => originalError
  })
  // 执行并检查透传
  const business = await executeToolWithContract(businessTool, {}, { callId: 'error-2' })
  // 结果对象保持同一引用，避免改写既有工具协议
  assert.equal(business.result, originalError)
  // 失败状态保持
  assert.equal(business.ok, false)
  // 提取出业务错误码
  assert.equal(business.errorCode, 'MCP_TOOL_ERROR')
})

test('Skill 子进程收到取消信号后被终止并返回 cancelled', async () => {
  // 创建临时脚本工作目录
  const dir = mkdtempSync(join(tmpdir(), 'fang-skill-abort-'))
  try {
    // 创建取消控制器
    const controller = new AbortController()
    // 启动长时间运行的 Node 脚本，带取消信号
    const task = runSkillScript(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], dir, {
      timeoutMs: 20_000,
      signal: controller.signal
    })
    // 100ms 后触发用户取消
    setTimeout(() => controller.abort(), 100)
    // 等待脚本执行器返回
    const result = await task
    // 必须标记为取消
    assert.equal(result.cancelled, true)
    // 取消统一使用 -1 退出码
    assert.equal(result.exitCode, -1)
    // 不应误判为超时
    assert.equal(result.timedOut, false)
  } finally {
    // 清理临时目录
    rmSync(dir, { recursive: true, force: true })
  }
})

test('容器执行器在进入前已取消时直接返回 cancelled，不启动运行时探测与容器', async () => {
  // 创建已取消控制器
  const controller = new AbortController()
  // 触发取消
  controller.abort()
  // 创建临时目录作为工作区
  const dir = mkdtempSync(join(tmpdir(), 'fang-container-abort-'))
  try {
    // 调用容器执行器
    const result = await runInContainer({
      command: 'sh',
      args: ['-c', 'echo hi'],
      cwd: dir,
      workspaceRoot: dir,
      timeoutMs: 1000,
      signal: controller.signal
    })
    // 必须返回取消状态
    assert.equal(result.cancelled, true)
    // 统一 -1 退出码
    assert.equal(result.exitCode, -1)
    // 未超时
    assert.equal(result.timedOut, false)
  } finally {
    // 清理临时目录
    rmSync(dir, { recursive: true, force: true })
  }
})