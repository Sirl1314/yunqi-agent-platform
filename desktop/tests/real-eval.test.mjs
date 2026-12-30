/**
 * 阶段 16E 真实模型固定任务集与自动判分框架测试（完全离线，不调用真实模型、不产生费用）。
 * 覆盖：24 条任务完整性与七类覆盖、确定性判分器、隔离工作区与路径穿越拒绝、
 * 用参考解验证任务可解与判分一致、长任务检查点续跑、超时失败、基线回归比较、
 * 报告持久化与 CLI 付费门禁预检。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 从编译输出加载被测模块
const require = createRequire(import.meta.url)
const buildRoot = '../node_modules/.cache/agent-test-build'
const shared = require(`${buildRoot}/shared/agent-real-eval.js`)
const {
  REAL_EVAL_TASKS,
  REAL_EVAL_TASK_COUNT,
  validateRealEvalTasks,
  getRealEvalTaskById
} = require(`${buildRoot}/main/agent/real-eval-tasks.js`)
const { evaluateRealEvalChecks } = require(`${buildRoot}/main/agent/real-eval-grader.js`)
const {
  createRealEvalRunRoot,
  prepareRealEvalWorkspace,
  writeRealEvalWorkspaceFile,
  cleanupRealEvalRunRoot
} = require(`${buildRoot}/main/agent/real-eval-workspace.js`)
const { runRealEvalSuite } = require(`${buildRoot}/main/agent/real-eval-suite.js`)
const { compareRealEvalBaseline } = require(`${buildRoot}/main/agent/real-eval-baseline.js`)
const {
  writeRealEvalReport,
  readRealEvalReport,
  writeRealEvalBaseline
} = require(`${buildRoot}/main/agent/real-eval-report.js`)
const {
  parseRealEvalCliArgs,
  preflightRealEvalCli,
  parseRealEvalModelConfigFromEnv,
  isLocalModelBaseUrl
} = require(`${buildRoot}/main/agent/real-eval-cli-config.js`)

/** 构造参考解假适配器：普通任务直接写参考解；带中断标记的任务首次返回检查点，续跑再写参考解。 */
function createOracleAdapter() {
  // 返回适配器
  return {
    name: 'offline-oracle-adapter',
    async run(input) {
      // 首次遇到模拟中断标记时返回检查点，不写结果文件
      if (input.interruptAfterSteps && !input.resume) {
        return {
          finalText: '',
          toolCalls: [{ toolName: 'file_read', ok: true, durationMs: 2 }],
          steps: input.interruptAfterSteps,
          durationMs: 5,
          interrupted: true,
          checkpoint: { step: input.interruptAfterSteps, messages: [{ role: 'user', content: 'checkpoint' }] }
        }
      }
      // 写入全部参考解文件
      for (const file of input.task.oracleFiles) {
        writeRealEvalWorkspaceFile(input.workspaceRoot, file.path, file.content)
      }
      // 返回成功结果
      return {
        finalText: `已完成：${input.task.name}`,
        toolCalls: input.task.oracleFiles.map((file) => ({ toolName: 'file_write', ok: true, durationMs: 3 })),
        steps: input.resume ? input.resume.step + 1 : 3,
        usage: { promptTokens: 120, completionTokens: 60, totalTokens: 180 },
        durationMs: 12
      }
    }
  }
}

/** 构造指定任务失败的假适配器，用于验证失败计分与基线回归。 */
function createFailingAdapter(failedTaskId) {
  // 返回适配器
  return {
    name: `offline-failing-${failedTaskId}`,
    async run(input) {
      // 目标失败任务不写任何结果文件
      if (input.task.id === failedTaskId) {
        return { finalText: '未完成', toolCalls: [], steps: 1, durationMs: 4 }
      }
      // 其余任务写参考解
      for (const file of input.task.oracleFiles) {
        writeRealEvalWorkspaceFile(input.workspaceRoot, file.path, file.content)
      }
      // 返回成功结果
      return {
        finalText: '完成',
        toolCalls: [{ toolName: 'file_write', ok: true, durationMs: 2 }],
        steps: 2,
        durationMs: 6
      }
    }
  }
}

test('真实任务集完整性：24 条任务覆盖七类且路径安全', () => {
  // 总数符合 20～30 条要求
  assert.equal(REAL_EVAL_TASK_COUNT, 24)
  assert.ok(REAL_EVAL_TASK_COUNT >= shared.REAL_EVAL_MIN_TASKS)
  assert.ok(REAL_EVAL_TASK_COUNT <= shared.REAL_EVAL_MAX_TASKS)
  // 校验函数无问题
  assert.deepEqual(validateRealEvalTasks(), [])
  // 七类任务全部覆盖
  const categories = new Set(REAL_EVAL_TASKS.map((task) => task.category))
  for (const category of shared.REAL_EVAL_CATEGORIES) assert.ok(categories.has(category.key), `缺少分类 ${category.key}`)
  // 长任务续跑任务带模拟中断标记
  const resumeTask = getRealEvalTaskById('long-multi-section-report')
  assert.ok(resumeTask)
  assert.equal(resumeTask.interruptAfterSteps, 2)
  // 每条任务都有足够判分项与参考解
  for (const task of REAL_EVAL_TASKS) {
    assert.ok(task.checks.length >= 1, `${task.id} 判分项不足`)
    assert.ok(task.oracleFiles.length >= 1, `${task.id} 缺少参考解`)
  }
})

test('确定性判分器：文件、JSON、正则与回答断言全部通过并准确报错', () => {
  // 创建临时工作区
  const root = mkdtempSync(join(tmpdir(), 'real-eval-grader-test-'))
  try {
    // 写入测试结果文件
    writeFileSync(
      join(root, 'result.json'),
      JSON.stringify({
        total: 850,
        tags: ['a', 'b'],
        items: [
          { district: '红谷滩', amount: 400 },
          { district: '西湖区', amount: 320 }
        ]
      }),
      'utf8'
    )
    writeFileSync(join(root, 'report.md'), '完成：1.5%\n第二行\n', 'utf8')
    writeFileSync(join(root, 'bad.json'), '{bad json', 'utf8')
    // 全部通过的判分项
    const passingChecks = [
      { type: 'file_exists', path: 'result.json' },
      { type: 'file_not_exists', path: 'absent.txt' },
      { type: 'file_contains', path: 'report.md', all: ['完成', '1.5%'], none: ['旧值'] },
      { type: 'file_regex', path: 'report.md', pattern: '完成：\\d\\.5%' },
      { type: 'file_line_count', path: 'report.md', min: 2, max: 3 },
      { type: 'json_valid', path: 'result.json', expectedType: 'object' },
      { type: 'json_path_equals', path: 'result.json', jsonPath: 'items[0].amount', equals: 400 },
      { type: 'json_path_number_between', path: 'result.json', jsonPath: 'total', min: 800, max: 900 },
      { type: 'json_path_array_length', path: 'result.json', jsonPath: 'items', equals: 2 },
      { type: 'json_path_contains', path: 'result.json', jsonPath: 'tags', value: 'a' },
      { type: 'output_contains', all: ['最终完成'], regex: '完成$' }
    ]
    const grade = evaluateRealEvalChecks(root, passingChecks, '最终完成')
    assert.equal(grade.passed, true)
    assert.equal(grade.score, 100)
    // 失败判分项验证错误详情
    const failingChecks = [
      { type: 'file_contains', path: 'report.md', all: ['不存在的关键词'], label: '缺失检查' },
      { type: 'json_path_equals', path: 'result.json', jsonPath: 'total', equals: 999, label: '数值检查' },
      { type: 'json_valid', path: 'bad.json', label: '坏 JSON 检查' },
      { type: 'file_line_count', path: 'report.md', min: 10, label: '行数检查' },
      { type: 'output_contains', all: ['缺少的回答'], label: '回答检查' }
    ]
    const failedGrade = evaluateRealEvalChecks(root, failingChecks, '最终完成')
    assert.equal(failedGrade.passed, false)
    assert.equal(failedGrade.score, 0)
    assert.match(failedGrade.results[0].detail, /缺少/)
    assert.match(failedGrade.results[1].detail, /实际 850，期望 999/)
    assert.match(failedGrade.results[2].detail, /JSON 解析失败/)
    assert.match(failedGrade.results[3].detail, /当前 2 行/)
    assert.match(failedGrade.results[4].detail, /回答缺少/)
  } finally {
    // 清理临时目录
    rmSync(root, { recursive: true, force: true })
  }
})

test('隔离工作区：夹具写入独立目录、拒绝路径穿越且只清理自己的任务目录', () => {
  // 创建本次运行根目录
  const runRoot = createRealEvalRunRoot()
  // 获取任务定义
  const task = getRealEvalTaskById('doc-contract-extract')
  assert.ok(task)
  // 准备隔离工作区
  const handle = prepareRealEvalWorkspace(task, runRoot)
  try {
    // 夹具已写入
    assert.equal(existsSync(join(handle.root, '合同', '购房合同.txt')), true)
    // 可安全写入参考解文件
    writeRealEvalWorkspaceFile(handle.root, 'extract.json', '{}')
    assert.equal(existsSync(join(handle.root, 'extract.json')), true)
    // 路径穿越写入被拒绝
    assert.throws(() => writeRealEvalWorkspaceFile(handle.root, '../escape.txt', 'x'), /非法任务文件路径/)
    // 带非法夹具路径的任务准备失败
    const unsafeTask = { ...task, id: 'unsafe-task', fixtures: [{ path: '../escape.txt', content: 'x' }] }
    assert.throws(() => prepareRealEvalWorkspace(unsafeTask, runRoot), /非法任务文件路径/)
    // 清理当前任务目录
    handle.cleanup()
    assert.equal(existsSync(join(runRoot, 'tasks', task.id)), false)
    // runRoot 本身仍在
    assert.equal(existsSync(runRoot), true)
  } finally {
    // 清理整个运行根目录
    cleanupRealEvalRunRoot(runRoot)
  }
  // 运行根目录已清理
  assert.equal(existsSync(runRoot), false)
})

test('任务集可解性：参考解驱动 24 条任务全部通过且续跑任务记录两次尝试', async () => {
  // 使用参考解假适配器运行完整任务集
  const report = await runRealEvalSuite({
    adapter: createOracleAdapter(),
    model: { provider: 'fake', modelId: 'oracle-model', label: '离线参考解校验' },
    now: () => new Date('2026-12-24T12:00:00.000Z'),
    createId: () => 'oracle-report-0001'
  })
  // 总体结果
  assert.equal(report.total, 24)
  assert.equal(report.passed, 24)
  assert.equal(report.failed, 0)
  assert.equal(report.passRate, 1)
  assert.equal(report.score, 100)
  assert.equal(report.allPassed, true)
  // 七类汇总都有任务
  assert.equal(report.categories.length, 7)
  // Token 汇总
  assert.equal(report.totalTokens, 24 * 180)
  // 续跑任务两次尝试并带续跑起点
  const resumeItem = report.items.find((item) => item.id === 'long-multi-section-report')
  assert.ok(resumeItem)
  assert.equal(resumeItem.passed, true)
  assert.equal(resumeItem.attempts, 2)
  assert.equal(resumeItem.resumedFromStep, 2)
  // 未提供基线时跳过对比
  assert.equal(report.baseline.hasBaseline, false)
  assert.equal(report.baseline.passed, true)
})

test('套件失败、超时与基线回归：计分、取消与版本可比性判断正确', async () => {
  // 第一条：单任务失败，其余通过
  const partialReport = await runRealEvalSuite({
    adapter: createFailingAdapter('edit-config-fix'),
    model: { provider: 'fake', modelId: 'partial-model', label: '部分通过' }
  })
  assert.equal(partialReport.total, 24)
  assert.equal(partialReport.passed, 23)
  assert.equal(partialReport.failed, 1)
  assert.ok(partialReport.passRate < 1)
  const failedItem = partialReport.items.find((item) => item.id === 'edit-config-fix')
  assert.equal(failedItem.passed, false)
  assert.ok(failedItem.score < 100)
  // 用全通过报告做基线，当前出现回归，应判定门禁失败
  const passingReport = await runRealEvalSuite({
    adapter: createOracleAdapter(),
    model: { provider: 'fake', modelId: 'oracle-model', label: '离线参考解校验' }
  })
  const regression = compareRealEvalBaseline(partialReport, passingReport)
  assert.equal(regression.hasBaseline, true)
  assert.equal(regression.comparable, true)
  assert.equal(regression.passed, false)
  assert.deepEqual(regression.regressions, ['edit-config-fix'])
  assert.ok(regression.scoreDelta < 0)
  // 反向比较：失败报告做基线，当前全部通过应判定改进且门禁通过
  const improvement = compareRealEvalBaseline(passingReport, partialReport)
  assert.equal(improvement.passed, true)
  assert.deepEqual(improvement.improvements, ['edit-config-fix'])
  assert.ok(improvement.scoreDelta > 0)
  // 套件版本不一致应不可比并失败
  const wrongVersion = { ...passingReport, suiteVersion: '0.0.1' }
  const versionCheck = compareRealEvalBaseline(passingReport, wrongVersion)
  assert.equal(versionCheck.comparable, false)
  assert.equal(versionCheck.passed, false)
  assert.match(versionCheck.notes[0], /套件版本不一致/)
  // 任务集合不一致应不可比并失败
  const subsetReport = await runRealEvalSuite({
    adapter: createOracleAdapter(),
    model: { provider: 'fake', modelId: 'oracle-model', label: '子集' },
    taskIds: ['doc-contract-extract']
  })
  const subsetComparison = compareRealEvalBaseline(subsetReport, passingReport)
  assert.equal(subsetComparison.comparable, false)
  assert.equal(subsetComparison.passed, false)
  // 超时：适配器永不返回，应在超时后标记失败
  const timeoutAdapter = { name: 'hanging-adapter', run: () => new Promise(() => {}) }
  const timeoutReport = await runRealEvalSuite({
    adapter: timeoutAdapter,
    model: { provider: 'fake', modelId: 'timeout-model', label: '超时测试' },
    taskIds: ['doc-contract-extract'],
    timeoutOverrideMs: 40
  })
  assert.equal(timeoutReport.total, 1)
  assert.equal(timeoutReport.passed, 0)
  assert.match(timeoutReport.items[0].error, /任务超时/)
  assert.equal(timeoutReport.items[0].score, 0)
})

test('报告持久化：时间戳报告、latest、基线原子写入与损坏文件拒绝', async () => {
  // 先跑一条任务生成真实结构报告
  const report = await runRealEvalSuite({
    adapter: createOracleAdapter(),
    model: { provider: 'fake', modelId: 'report-model', label: '报告测试' },
    taskIds: ['doc-contract-extract'],
    now: () => new Date('2026-12-24T12:34:56.000Z'),
    createId: () => 'report-store-test-0001'
  })
  // 临时输出目录
  const dir = mkdtempSync(join(tmpdir(), 'real-eval-report-test-'))
  try {
    const written = writeRealEvalReport(report, dir)
    assert.equal(existsSync(written.reportPath), true)
    assert.equal(existsSync(written.latestPath), true)
    // latest 内容与报告一致
    const latest = readRealEvalReport(written.latestPath)
    assert.equal(latest.id, report.id)
    assert.equal(latest.score, report.score)
    // 写入基线并读取
    const baselinePath = join(dir, 'baseline.json')
    writeRealEvalBaseline(report, baselinePath)
    assert.equal(readRealEvalReport(baselinePath).id, report.id)
    // 损坏报告应被拒绝
    const brokenPath = join(dir, 'broken.json')
    writeFileSync(brokenPath, '{broken', 'utf8')
    assert.throws(() => readRealEvalReport(brokenPath), /不是合法 JSON/)
    // 结构不完整报告应被拒绝
    const invalidPath = join(dir, 'invalid.json')
    writeFileSync(invalidPath, JSON.stringify({ id: 'x' }), 'utf8')
    assert.throws(() => readRealEvalReport(invalidPath), /结构不合法/)
  } finally {
    // 清理临时目录
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI 预检与付费门禁：未确认付费绝不进入模型配置与适配器创建', () => {
  // 参数解析
  const parsed = parseRealEvalCliArgs([
    '--confirm-paid',
    '--task',
    'doc-contract-extract,edit-config-fix',
    '--task',
    'long-batch-edit',
    '--output',
    'out-dir',
    '--baseline',
    'base.json',
    '--write-baseline',
    'new-base.json',
    '--keep-workspaces'
  ])
  assert.equal(parsed.confirmPaid, true)
  assert.deepEqual(parsed.taskIds, ['doc-contract-extract', 'edit-config-fix', 'long-batch-edit'])
  assert.equal(parsed.outputDir, 'out-dir')
  assert.equal(parsed.baselinePath, 'base.json')
  assert.equal(parsed.writeBaselinePath, 'new-base.json')
  assert.equal(parsed.keepWorkspaces, true)
  // 未知参数与缺少值抛错
  assert.throws(() => parseRealEvalCliArgs(['--unknown']), /未知参数/)
  assert.throws(() => parseRealEvalCliArgs(['--task']), /缺少值/)
  // 帮助返回 0
  const help = preflightRealEvalCli(['--help'], {})
  assert.equal(help.ok, false)
  assert.equal(help.exitCode, 0)
  assert.match(help.message, /云栖真实模型固定任务集评测/)
  // 未确认付费：直接拒绝，退出码 2，提示不产生费用
  const refused = preflightRealEvalCli([], {})
  assert.equal(refused.ok, false)
  assert.equal(refused.exitCode, 2)
  assert.match(refused.message, /已拒绝运行/)
  assert.match(refused.message, /未产生任何费用/)
  // 确认付费但缺少环境变量：返回配置错误，仍不通过
  const missingEnv = preflightRealEvalCli(['--confirm-paid'], {})
  assert.equal(missingEnv.ok, false)
  assert.equal(missingEnv.exitCode, 2)
  assert.match(missingEnv.message, /缺少环境变量 FANG_EVAL_BASE_URL/)
  // 本机地址允许空 Key
  assert.equal(isLocalModelBaseUrl('http://127.0.0.1:11434/v1'), true)
  assert.equal(isLocalModelBaseUrl('http://localhost:8000/v1'), true)
  assert.equal(isLocalModelBaseUrl('https://api.example.com/v1'), false)
  const localConfig = parseRealEvalModelConfigFromEnv({
    [shared.REAL_EVAL_ENV_KEYS.baseUrl]: 'http://127.0.0.1:11434/v1',
    [shared.REAL_EVAL_ENV_KEYS.modelId]: 'qwen-local'
  })
  assert.equal(localConfig.clientConfig.apiKey, '')
  // 完整配置：预检通过且报告元信息不包含密钥
  const ok = preflightRealEvalCli(['--confirm-paid'], {
    [shared.REAL_EVAL_ENV_KEYS.provider]: 'openai-compatible',
    [shared.REAL_EVAL_ENV_KEYS.baseUrl]: 'https://relay.example.com/v1/',
    [shared.REAL_EVAL_ENV_KEYS.apiKey]: 'sk-secret-value',
    [shared.REAL_EVAL_ENV_KEYS.modelId]: 'test-model',
    [shared.REAL_EVAL_ENV_KEYS.effort]: 'high'
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.modelConfig.effort, 'high')
  assert.equal(ok.modelConfig.clientConfig.baseUrl, 'https://relay.example.com/v1')
  assert.equal(ok.modelConfig.modelInfo.label, 'openai-compatible:test-model')
  assert.equal(JSON.stringify(ok.modelConfig.modelInfo).includes('sk-secret-value'), false)
  // 非法推理强度抛错
  assert.throws(
    () =>
      parseRealEvalModelConfigFromEnv({
        [shared.REAL_EVAL_ENV_KEYS.baseUrl]: 'https://relay.example.com/v1',
        [shared.REAL_EVAL_ENV_KEYS.apiKey]: 'sk-test',
        [shared.REAL_EVAL_ENV_KEYS.modelId]: 'test-model',
        [shared.REAL_EVAL_ENV_KEYS.effort]: 'ultra'
      }),
    /不支持的推理强度/
  )
})