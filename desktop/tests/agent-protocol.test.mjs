/**
 * 阶段 18C 多入口、SDK 协议与插件签名离线测试（node:test，不调用任何模型）。
 * 覆盖：Headless 参数解析与输出格式、Thread/Turn/Item 事件映射、
 * App Server JSON-RPC/NDJSON 传输与中断、插件 Ed25519 签名校验与版本比较。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const {
  AgentEventItemMapper,
  parseHeadlessCliArgs,
  getHeadlessHelpText,
  HEADLESS_READ_ONLY_TOOLS,
  HEADLESS_WRITE_TOOLS
} = require(`${buildRoot}/shared/agent-protocol.js`)
const { AgentAppServer, attachJsonlTransport, normalizeTurnInput, parseJsonRpcLine } = require(`${buildRoot}/main/agent/app-server.js`)
const { runHeadlessEvents, resolveHeadlessWorkspace, resolveHeadlessTools } = require(`${buildRoot}/main/agent/headless-runner.js`)
const {
  signPluginDirectory,
  verifyPluginSignature,
  computePluginManifest,
  comparePluginVersions,
  isPluginUpgrade
} = require(`${buildRoot}/main/agent/plugin-signature.js`)

// 收集输出文本的测试 IO
function createIo() {
  let out = ''
  let err = ''
  return {
    stdout: (text) => {
      out += text
    },
    stderr: (text) => {
      err += text
    },
    get out() {
      return out
    },
    get err() {
      return err
    }
  }
}

// 构造异步事件流
async function* fromArray(events) {
  for (const event of events) yield event
}

test('Headless 参数解析：输出格式、权限档位、工作目录与非法参数', () => {
  // 默认解析
  const base = parseHeadlessCliArgs(['检查当前目录', '--output-format=json', '--cwd', '.', '--allow-write', '--max-steps=5'])
  assert.equal(base.prompt, '检查当前目录')
  assert.equal(base.outputFormat, 'json')
  assert.equal(base.cwd, '.')
  assert.equal(base.permissionMode, 'workspace-write')
  assert.equal(base.maxSteps, 5)
  // 默认只读
  const readOnly = parseHeadlessCliArgs(['--prompt', '读取文件'])
  assert.equal(readOnly.permissionMode, 'read-only')
  assert.equal(readOnly.outputFormat, 'text')
  assert.equal(readOnly.prompt, '读取文件')
  // 工具白名单
  assert.deepEqual(resolveHeadlessTools('read-only'), [...HEADLESS_READ_ONLY_TOOLS])
  assert.deepEqual(resolveHeadlessTools('workspace-write'), [...HEADLESS_WRITE_TOOLS])
  // 非法格式与未知参数报错
  assert.throws(() => parseHeadlessCliArgs(['--output-format', 'xml']), /不支持的输出格式/)
  assert.throws(() => parseHeadlessCliArgs(['--unknown']), /未知参数/)
  assert.throws(() => parseHeadlessCliArgs(['--max-steps', '0']), /正整数/)
  // 帮助文本包含用法与环境变量
  assert.match(getHeadlessHelpText(), /YUNQI_AGENT_MODEL_ID/)
  // 不存在的工作区目录被拒绝
  assert.throws(() => resolveHeadlessWorkspace(join(tmpdir(), 'definitely-missing-dir-xyz')), /工作区目录不存在/)
})

test('AgentEventItemMapper：Thread/Turn/Item 生命周期与错误兜底关闭', () => {
  const mapper = new AgentEventItemMapper('thread-1', 'turn-1')
  const notifications = [...mapper.start('写报告')]
  // 文本增量、工具调用、权限请求、工具结果、推理、完成
  const events = [
    { type: 'token', text: '先读取' },
    { type: 'tool_call', callId: 'c1', toolName: 'file_read', args: { path: 'a.txt' } },
    { type: 'permission_request', callId: 'c1', toolName: 'file_read', summary: '读取文件' },
    { type: 'tool_result', callId: 'c1', toolName: 'file_read', result: { ok: true }, ok: true, durationMs: 12 },
    { type: 'reasoning', text: '分析文件内容' },
    { type: 'plan', phase: 'execute', items: [{ step: '读取文件', status: 'completed' }] },
    { type: 'token', text: '完成报告' },
    { type: 'done', messageId: 'm1', durationMs: 100, usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } }
  ]
  for (const event of events) notifications.push(...mapper.push(event))
  // 基础断言
  assert.equal(notifications[0].method, 'turn/started')
  assert.equal(notifications[1].method, 'item/completed')
  assert.equal(notifications[1].params.item.type, 'userMessage')
  // 找到工具完成通知
  const toolCompleted = notifications.find((item) => item.method === 'item/completed' && item.params.item.type === 'toolCall')
  assert.equal(toolCompleted.params.item.status, 'completed')
  assert.equal(toolCompleted.params.item.durationMs, 12)
  // 权限审批完成
  const approvalCompleted = notifications.find((item) => item.method === 'item/completed' && item.params.item.type === 'approvalRequest')
  assert.equal(approvalCompleted.params.item.status, 'completed')
  // Agent 文本最终完成
  const agentCompleted = notifications.find((item) => item.method === 'item/completed' && item.params.item.type === 'agentMessage')
  assert.equal(agentCompleted.params.item.text, '先读取完成报告')
  assert.equal(agentCompleted.params.item.phase, 'final_answer')
  // 回合完成通知
  const turnCompleted = notifications.find((item) => item.method === 'turn/completed')
  assert.equal(turnCompleted.params.status, 'completed')
  assert.equal(turnCompleted.params.usage.totalTokens, 15)
  // 终态后事件被忽略
  assert.equal(mapper.push({ type: 'token', text: '多余' }).length, 0)

  // 错误路径：未完成的工具与审批被关闭，回合标记 failed
  const errorMapper = new AgentEventItemMapper('thread-2', 'turn-2')
  const errorEvents = [...errorMapper.start('任务')]
  errorEvents.push(...errorMapper.push({ type: 'tool_call', callId: 'c2', toolName: 'file_write', args: {} }))
  errorEvents.push(...errorMapper.push({ type: 'permission_request', callId: 'c2', toolName: 'file_write', summary: '写入' }))
  errorEvents.push(...errorMapper.push({ type: 'error', code: 'X', message: '模型失败', durationMs: 9 }))
  const closedTool = errorEvents.find((item) => item.method === 'item/completed' && item.params.item.type === 'toolCall')
  assert.equal(closedTool.params.item.status, 'failed')
  const closedApproval = errorEvents.find((item) => item.method === 'item/completed' && item.params.item.type === 'approvalRequest')
  assert.equal(closedApproval.params.item.status, 'failed')
  const failedTurn = errorEvents.find((item) => item.method === 'turn/completed')
  assert.equal(failedTurn.params.status, 'failed')
  assert.equal(failedTurn.params.error, '模型失败')
})

test('Headless 输出格式：text / json / stream-json 与错误退出码', async () => {
  const events = [
    { type: 'start', messageId: 'm1', startedAt: new Date().toISOString() },
    { type: 'token', text: '你好' },
    { type: 'token', text: '，世界' },
    { type: 'done', messageId: 'm1', durationMs: 50, usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 } }
  ]
  const options = parseHeadlessCliArgs(['--output-format', 'stream-json', '测试'])
  const io = createIo()
  const outcome = await runHeadlessEvents(options, fromArray(events), io, { modelId: 'test-model', sessionId: 's1' })
  assert.equal(outcome.exitCode, 0)
  const lines = io.out.trim().split('\n').map((line) => JSON.parse(line))
  // init 首行
  assert.equal(lines[0].type, 'system')
  assert.equal(lines[0].subtype, 'init')
  assert.equal(lines[0].model, 'test-model')
  // 存在 item/delta 与 result
  assert.ok(lines.some((line) => line.type === 'item/delta' && line.delta === '你好'))
  const final = lines[lines.length - 1]
  assert.equal(final.type, 'result')
  assert.equal(final.subtype, 'success')
  assert.equal(final.result, '你好，世界')
  assert.equal(final.is_error, false)
  assert.equal(final.usage.totalTokens, 5)

  // text 模式直接输出正文
  const textIo = createIo()
  const textOutcome = await runHeadlessEvents(parseHeadlessCliArgs(['测试']), fromArray(events), textIo, { modelId: 'm', sessionId: 's2' })
  assert.equal(textOutcome.exitCode, 0)
  assert.equal(textIo.out.trim(), '你好，世界')

  // json 模式输出单个 result 对象
  const jsonIo = createIo()
  const jsonOutcome = await runHeadlessEvents(parseHeadlessCliArgs(['--output-format', 'json', '测试']), fromArray(events), jsonIo, { modelId: 'm', sessionId: 's3' })
  assert.equal(jsonOutcome.exitCode, 0)
  const json = JSON.parse(jsonIo.out.trim())
  assert.equal(json.result, '你好，世界')

  // 错误事件返回退出码 1
  const errorIo = createIo()
  const errorOutcome = await runHeadlessEvents(
    parseHeadlessCliArgs(['--output-format', 'json', '测试']),
    fromArray([{ type: 'error', code: 'FAIL', message: '模型异常', durationMs: 1 }]),
    errorIo,
    { modelId: 'm', sessionId: 's4' }
  )
  assert.equal(errorOutcome.exitCode, 1)
  const errorJson = JSON.parse(errorIo.out.trim())
  assert.equal(errorJson.subtype, 'error_during_execution')
  assert.equal(errorJson.is_error, true)
})

test('App Server：JSON-RPC 握手、线程、回合事件流、插件列表与中断', async () => {
  // 校验输入归一化与解析错误
  assert.equal(normalizeTurnInput([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\nb')
  assert.equal(parseJsonRpcLine('not-json').error.error.code, -32700)
  assert.equal(parseJsonRpcLine('{"id":1,"method":"x"}').error.error.code, -32600)

  // 假执行器：监听取消信号，依次产出文本与工具事件
  let aborted = false
  const server = new AgentAppServer({
    runTurn: ({ signal }) =>
      (async function* () {
        signal.addEventListener('abort', () => {
          aborted = true
        })
        yield { type: 'token', text: '处理中' }
        yield { type: 'tool_call', callId: 'tc1', toolName: 'file_read', args: { path: 'a.txt' } }
        yield { type: 'tool_result', callId: 'tc1', toolName: 'file_read', result: 'ok', ok: true, durationMs: 3 }
        await new Promise((resolve) => setTimeout(resolve, 20))
        yield { type: 'done', messageId: 'm1', durationMs: 25 }
      })(),
    listPlugins: async () => [
      { id: 'skill-1', name: '贷款计算', kind: 'skill', version: '1.2.0', trustLevel: 'official', enabled: true, signatureStatus: 'verified' }
    ]
  })
  const input = new PassThrough()
  const output = new PassThrough()
  const notifications = []
  const responses = []
  let outputBuffer = ''
  output.on('data', (chunk) => {
    outputBuffer += chunk.toString()
    // 按行解析所有收到的 JSON，并区分响应与通知
    const lines = outputBuffer.split('\n')
    outputBuffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      const message = JSON.parse(line)
      if ('id' in message) responses.push(message)
      else notifications.push(message)
    }
  })
  const close = attachJsonlTransport(server, input, output)
  const send = (message) => input.write(`${JSON.stringify(message)}\n`)
  // 握手
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'test' } } })
  // 建线程
  send({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { cwd: '/tmp/ws', agentId: 'default' } })
  // 插件列表
  send({ jsonrpc: '2.0', id: 3, method: 'plugin/list', params: {} })
  // 未知方法
  send({ jsonrpc: '2.0', id: 4, method: 'unknown/method', params: {} })
  // 等响应
  await new Promise((resolve) => setTimeout(resolve, 50))
  // 传输层握手、建线程、插件列表与未知方法均应返回对应 JSON-RPC 响应
  assert.equal(responses.find((item) => item.id === 1)?.result?.protocolVersion, '1.0.0')
  assert.ok(responses.find((item) => item.id === 2)?.result?.thread?.id)
  assert.equal(responses.find((item) => item.id === 3)?.result?.plugins?.[0]?.id, 'skill-1')
  assert.equal(responses.find((item) => item.id === 4)?.error?.code, -32601)
  // 用单独的核心调用验证响应内容（不依赖流式时序）
  const initResponse = await server.handleRequest({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} })
  assert.equal(initResponse.result.protocolVersion, '1.0.0')
  const threadResponse = await server.handleRequest({ jsonrpc: '2.0', id: 11, method: 'thread/start', params: { cwd: '/tmp/ws' } })
  const threadId = threadResponse.result.thread.id
  const pluginResponse = await server.handleRequest({ jsonrpc: '2.0', id: 12, method: 'plugin/list', params: {} })
  assert.equal(pluginResponse.result.plugins[0].signatureStatus, 'verified')
  const unknownResponse = await server.handleRequest({ jsonrpc: '2.0', id: 13, method: 'unknown/method', params: {} })
  assert.equal(unknownResponse.error.code, -32601)
  // turn/start
  const turnResponse = await server.handleRequest({ jsonrpc: '2.0', id: 14, method: 'turn/start', params: { threadId, input: '读取文件' } })
  const turnId = turnResponse.result.turn.id
  await new Promise((resolve) => setTimeout(resolve, 80))
  // 收到通知
  const collected = notifications.filter((item) => item.params?.threadId === threadId)
  assert.ok(collected.some((item) => item.method === 'turn/started' && item.params.turnId === turnId))
  assert.ok(collected.some((item) => item.method === 'item/completed' && item.params.item.type === 'toolCall'))
  assert.ok(collected.some((item) => item.method === 'turn/completed' && item.params.status === 'completed'))
  // 并发 turn/start 被拒绝前先清理完成；这里另起一个慢回合测试中断
  const abortServer = new AgentAppServer({
    runTurn: ({ signal }) =>
      (async function* () {
        signal.addEventListener('abort', () => {
          aborted = true
        })
        yield { type: 'token', text: '慢任务' }
        await new Promise((resolve) => setTimeout(resolve, 200))
        yield { type: 'error', code: 'ABORTED', message: '已取消', durationMs: 200 }
      })()
  })
  abortServer.setEmitter((notification) => {
    if (notification.method === 'turn/completed') notifications.push(notification)
  })
  const slowThread = await abortServer.handleRequest({ jsonrpc: '2.0', id: 20, method: 'thread/start', params: {} })
  const slowThreadId = slowThread.result.thread.id
  const slowTurn = await abortServer.handleRequest({ jsonrpc: '2.0', id: 21, method: 'turn/start', params: { threadId: slowThreadId, input: '慢任务' } })
  // 活动回合期间再次 start 被拒绝
  const duplicate = await abortServer.handleRequest({ jsonrpc: '2.0', id: 22, method: 'turn/start', params: { threadId: slowThreadId, input: '再来' } })
  assert.equal(duplicate.error.code, -32602)
  // 中断
  await abortServer.handleRequest({ jsonrpc: '2.0', id: 23, method: 'turn/interrupt', params: { threadId: slowThreadId, turnId: slowTurn.result.turn.id } })
  assert.equal(aborted, true)
  await new Promise((resolve) => setTimeout(resolve, 260))
  // 清理传输监听
  close()
})

test('插件签名与版本：Ed25519 验签、篡改检测、未知密钥与语义化版本比较', () => {
  const root = mkdtempSync(join(tmpdir(), 'ac-plugin-'))
  try {
    // 生成密钥对
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    // 写插件文件
    mkdirSync(join(root, 'scripts'), { recursive: true })
    writeFileSync(join(root, 'SKILL.md'), '# 示例技能\n', 'utf8')
    writeFileSync(join(root, 'scripts', 'run.js'), 'console.log(1)\n', 'utf8')
    // 未签名状态
    const unsigned = verifyPluginSignature(root, { k1: publicPem })
    assert.equal(unsigned.status, 'unverified')
    assert.equal(unsigned.fileCount, 2)
    // 签名后校验通过
    const signed = signPluginDirectory(root, 'k1', privatePem)
    assert.match(signed.digest, /^sha256:[0-9a-f]{64}$/)
    const verified = verifyPluginSignature(root, { k1: publicPem })
    assert.equal(verified.status, 'verified')
    assert.equal(verified.keyId, 'k1')
    // 使用未知 keyId
    const unknownKey = verifyPluginSignature(root, { other: publicPem })
    assert.equal(unknownKey.status, 'invalid')
    assert.match(unknownKey.reason, /未知签名密钥/)
    // 篡改文件内容后摘要不一致
    writeFileSync(join(root, 'SKILL.md'), '# 被改过的技能\n', 'utf8')
    const tampered = verifyPluginSignature(root, { k1: publicPem })
    assert.equal(tampered.status, 'tampered')
    // 篡改签名文本本身
    const manifest = computePluginManifest(root)
    writeFileSync(
      join(root, '.yunqi-signature.json'),
      JSON.stringify({ version: 1, algorithm: 'ed25519', keyId: 'k1', signature: 'AAAA', digest: manifest.digest }),
      'utf8'
    )
    const invalid = verifyPluginSignature(root, { k1: publicPem })
    assert.equal(invalid.status, 'invalid')
    // 版本比较
    assert.equal(comparePluginVersions('1.2.0', '1.10.0'), -1)
    assert.equal(comparePluginVersions('2.0.0', '1.9.9'), 1)
    assert.equal(comparePluginVersions('1.0.0', '1.0.0'), 0)
    assert.equal(comparePluginVersions('1.0.0', '1.0.0-beta.1'), 1)
    assert.equal(isPluginUpgrade('1.0.0', '1.0.1'), true)
    assert.equal(isPluginUpgrade('1.0.0', '1.0.0'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})