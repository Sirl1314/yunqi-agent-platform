/**
 * 固定回归集执行器（阶段 15B）：
 * - 内置 13 条固定可重复的离线验收任务，覆盖文档解析工具、上下文压缩、运行约束、
 *   错误分类、权限规则、检查点隔离、文件回滚、记忆维护、浏览器工具与评测聚合；
 * - 不调用真实模型、不访问外网、不读写用户工作区（仅使用内存库与临时目录）；
 * - 每条任务独立计时与捕获异常，最终生成统一报告供看板展示与前后对比。
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
// 集中维护的运行约束
import { AGENT_RUNTIME_LIMITS } from '../../shared/agent-runtime-limits'
// 回归集报告类型
import type { AgentRegressionItemResult, AgentRegressionReport } from '../../shared/agent-regression'
// 文档解析纯工具
import { detectDocumentKind, truncateDocumentText } from '../documents/parse-utils'
// 上下文估算、压缩与工具输出截断
import { compactMessages, compactModelMessages, truncateToolOutput } from './context-budget'
// 模型错误分类与临时工具错误判断
import { classifyModelError, isContextLengthError, isTransientToolFailure } from './model-error'
// 权限规则匹配
import { findMatchingPermissionRule } from './permission-gate'
// 本地库建表 SQL 与检查点仓储
import { SCHEMA_SQL } from '../local-db/schema'
import { clearAgentCheckpoint, getAgentCheckpoint, saveAgentCheckpoint } from '../local-db/repositories/agent-checkpoints'
// 评测指标聚合仓储
import { getAgentEvalSummary } from '../local-db/repositories/agent-eval'
// 文件修改历史与回滚
import { FileHistoryStore } from './file-history'
// 记忆自动维护纯函数
import { isNearDuplicateMemory, parseMaintenanceJson, shouldTriggerMemoryMaintenance } from './memory-maintenance'
// 浏览器工具（使用假驱动验证工具契约）
import { createBrowserTools } from './tools/browser-tools'
// 阶段 15C：多维无进展检测器
import { ProgressMonitor } from './progress-monitor'

/** 单条固定回归任务定义。 */
interface RegressionTask {
  // 稳定 ID
  id: string
  // 展示名称
  name: string
  // 分类
  category: string
  // 说明
  description: string
  // 执行函数：通过时返回结果说明，失败时抛错
  run: () => Promise<string> | string
}

/** 断言条件成立，否则抛出带可读说明的错误。 */
function assertCondition(condition: unknown, message: string): asserts condition {
  // 条件不成立直接抛错，由外层记录失败详情
  if (!condition) throw new Error(message)
}

/** 创建带完整 schema 的内存数据库，供回归任务使用。 */
function createMemoryDb(): DatabaseSync {
  // 内存 SQLite，不落盘
  const db = new DatabaseSync(':memory:')
  // 建全部表
  db.exec(SCHEMA_SQL)
  // 返回连接
  return db
}

/** 固定回归任务清单：顺序固定、结果可重复、不依赖真实模型。 */
const REGRESSION_TASKS: RegressionTask[] = [
  {
    id: 'document-parse-utils',
    name: '文档类型识别与超长截断',
    category: '文档解析',
    description: '识别 PDF/DOCX/XLSX/PPTX/文本类型，并对超长文档正文截断并保留原长度提示',
    run: () => {
      // 常见扩展名识别
      assertCondition(detectDocumentKind('购房合同.PDF') === 'pdf', 'PDF 扩展名识别失败')
      assertCondition(detectDocumentKind('台账.xlsx') === 'xlsx', 'Excel 扩展名识别失败')
      assertCondition(detectDocumentKind('说明.docx') === 'docx', 'Word 扩展名识别失败')
      assertCondition(detectDocumentKind('介绍.pptx') === 'pptx', 'PPT 扩展名识别失败')
      assertCondition(detectDocumentKind('notes.md') === 'text', '文本扩展名识别失败')
      // 超长文档截断
      const truncated = truncateDocumentText('A'.repeat(120), 100)
      assertCondition(truncated.truncated === true, '超长文本未被标记截断')
      assertCondition(truncated.text.includes('文档内容过长'), '截断提示缺失')
      assertCondition(truncated.text.includes('120'), '截断后未保留原始长度')
      // 短文本不做截断并规范化换行
      const small = truncateDocumentText('第一行\r\n第二行', 100)
      assertCondition(small.truncated === false && small.text === '第一行\n第二行', '短文本规范化失败')
      // 返回结果说明
      return '5 种文档类型识别正确，超长截断与换行规范化符合预期'
    }
  },
  {
    id: 'context-history-compaction',
    name: '历史消息预算压缩',
    category: '上下文管理',
    description: '长历史超出预算时保留最近消息并生成早期摘要，当前问题不丢失',
    run: () => {
      // 构造 40 轮历史
      const messages: Array<{ role: 'user' | 'assistant'; content: string }> = []
      // 逐轮追加
      for (let index = 0; index < 40; index += 1) {
        // 用户问题
        messages.push({ role: 'user', content: `第${index}轮用户问题：请整理房产项目资料并核对户型。` })
        // 助手回答
        messages.push({ role: 'assistant', content: `第${index}轮助手回答：已整理完成，包含户型与价格说明。` })
      }
      // 当前问题
      messages.push({ role: 'user', content: '现在请总结最新结论' })
      // 使用小预算触发压缩
      const result = compactMessages(messages, { maxTokens: 200, minKeepMessages: 2 })
      // 校验压缩行为
      assertCondition(result.compacted, '超预算历史未触发压缩')
      assertCondition(result.droppedCount > 0, '未记录被压缩消息数')
      assertCondition(result.messages[result.messages.length - 1]?.content === '现在请总结最新结论', '当前问题未被保留')
      assertCondition(result.summary.includes('第0轮用户问题'), '早期摘要未包含最早历史')
      // 返回结果说明
      return `压缩 ${result.droppedCount} 条早期消息，当前问题与摘要完整保留`
    }
  },
  {
    id: 'mid-loop-model-compaction',
    name: '运行中工具消息压缩',
    category: '上下文管理',
    description: '运行中压缩 AI SDK 消息时保留工具调用与结果配对，不产生孤立 tool 消息',
    run: () => {
      // 构造早期历史 + 当前工具调用与结果
      const messages: unknown[] = []
      // 追加历史
      for (let index = 0; index < 25; index += 1) {
        // 用户
        messages.push({ role: 'user', content: `第${index}轮问题：读取并分析项目资料。` })
        // 助手
        messages.push({ role: 'assistant', content: `第${index}轮回答：已读取并分析完成。` })
      }
      // 当前助手工具调用
      messages.push({
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'file_read', input: { path: '合同.pdf' } }]
      })
      // 当前工具结果
      messages.push({
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'file_read',
            output: { type: 'json', value: { ok: true, data: '合同正文' } }
          }
        ]
      })
      // 压缩
      const result = compactModelMessages(messages, { maxTokens: 800, minKeepMessages: 2 })
      // 校验
      assertCondition(result.compacted, '运行中消息未触发压缩')
      assertCondition(result.messages[0] && (result.messages[0] as { role?: string }).role !== 'tool', '压缩后出现孤立 tool 消息')
      const lastTwo = result.messages.slice(-2) as Array<{ role?: string }>
      assertCondition(lastTwo[0]?.role === 'assistant' && lastTwo[1]?.role === 'tool', '当前工具调用与结果未成对保留')
      assertCondition(result.summary.includes('第0轮问题'), '运行中压缩摘要未保留早期内容')
      // 返回结果说明
      return `压缩 ${result.droppedCount} 条早期消息，当前工具调用与结果成对保留`
    }
  },
  {
    id: 'tool-output-truncation',
    name: '工具输出截断治理',
    category: '工具治理',
    description: '超长工具结果回填模型前截断并保留原始长度说明',
    run: () => {
      // 短结果原样返回
      assertCondition(truncateToolOutput('短结果', 100) === '短结果', '短工具结果被错误修改')
      // 长文本截断
      const longText = truncateToolOutput('A'.repeat(200), 50)
      assertCondition(typeof longText === 'string' && longText.includes('输出已截断'), '长文本截断提示缺失')
      assertCondition(String(longText).includes('200'), '截断结果未保留原始长度')
      // 对象结果序列化后截断
      const objectText = truncateToolOutput({ data: 'B'.repeat(200) }, 60)
      assertCondition(typeof objectText === 'string' && objectText.includes('输出已截断'), '对象结果截断失败')
      // 返回结果说明
      return '字符串与对象超长输出均截断成功并保留原始长度提示'
    }
  },
  {
    id: 'runtime-limits-contract',
    name: '运行约束与分层退出配置',
    category: '运行约束',
    description: '单段/累计轮次、流式空闲超时、单轮时长保护、收尾轮次与无进展阈值集中配置且关系合法',
    run: () => {
      // 校验轮次上限满足长任务与分段兜底要求
      assertCondition(AGENT_RUNTIME_LIMITS.maxSteps >= 100, '单段最大轮次配置过低')
      assertCondition(AGENT_RUNTIME_LIMITS.maxTotalTaskSteps > AGENT_RUNTIME_LIMITS.maxSteps, '累计步数上限必须大于单段上限')
      assertCondition(AGENT_RUNTIME_LIMITS.subagentMaxSteps >= 20, '子 Agent 轮次配置过低')
      assertCondition(AGENT_RUNTIME_LIMITS.backgroundTaskMaxSteps >= 40, '后台任务轮次配置过低')
      // 校验模型空闲超时与单轮时长保护阈值
      assertCondition(AGENT_RUNTIME_LIMITS.modelIdleTimeoutMs >= 30_000, '模型流式空闲超时配置过低')
      assertCondition(
        AGENT_RUNTIME_LIMITS.softTotalTimeoutMs >= AGENT_RUNTIME_LIMITS.modelIdleTimeoutMs,
        '单轮时长保护线不应小于模型空闲超时'
      )
      assertCondition(
        AGENT_RUNTIME_LIMITS.hardTotalTimeoutMs > AGENT_RUNTIME_LIMITS.softTotalTimeoutMs,
        '单轮时长硬保护上限必须大于收尾保护线'
      )
      // 不再按累计计费 Token 设本地软预算，已移除该配置；保留时长与步数兜底
      assertCondition(AGENT_RUNTIME_LIMITS.wrapUpMaxSteps >= 1, '收尾轮次配置异常')
      assertCondition(AGENT_RUNTIME_LIMITS.maxConvergenceNudges >= 1, '语义收敛提醒次数配置异常')
      // 校验无进展与压缩阈值关系
      assertCondition(AGENT_RUNTIME_LIMITS.noProgressRepeatedCallThreshold >= 2, '重复调用阈值配置过低')
      assertCondition(
        AGENT_RUNTIME_LIMITS.forcedCompactionTargetRatio > 0 &&
          AGENT_RUNTIME_LIMITS.forcedCompactionTargetRatio < AGENT_RUNTIME_LIMITS.midLoopCompactionTargetRatio &&
          AGENT_RUNTIME_LIMITS.midLoopCompactionTargetRatio < 1,
        '压缩比例配置不合理'
      )
      // 返回结果说明
      return `单段 ${AGENT_RUNTIME_LIMITS.maxSteps} 轮/累计 ${AGENT_RUNTIME_LIMITS.maxTotalTaskSteps} 轮，单轮时长保护 ${Math.round(AGENT_RUNTIME_LIMITS.softTotalTimeoutMs / 60000)} 分钟（${Math.round(AGENT_RUNTIME_LIMITS.hardTotalTimeoutMs / 60000)} 分钟硬兜底），不设累计 Token 软预算`
    }
  },
  {
    id: 'layered-exit-progress-monitor',
    name: '无进展检测先提醒后终止',
    category: '循环控制',
    description: '滑动窗口识别重复调用与连续失败，先提醒模型换策略，明确进展后重置状态，再次停滞才终止',
    run: () => {
      // 用集中阈值创建检测器
      const monitor = new ProgressMonitor({
        windowSize: AGENT_RUNTIME_LIMITS.noProgressWindow,
        repeatedCallThreshold: AGENT_RUNTIME_LIMITS.noProgressRepeatedCallThreshold,
        // 阶段 36 修复：成功执行后同参重复调用的拦截阈值
        duplicateSuccessThreshold: AGENT_RUNTIME_LIMITS.noProgressDuplicateSuccessThreshold,
        repeatedResultThreshold: AGENT_RUNTIME_LIMITS.noProgressRepeatedResultThreshold,
        failureThreshold: AGENT_RUNTIME_LIMITS.noProgressFailureThreshold,
        maxReflections: AGENT_RUNTIME_LIMITS.noProgressMaxReflections,
        reflectionMessage: AGENT_RUNTIME_LIMITS.noProgressReflectionMessage,
        // 收敛提醒文案与原提醒一致，供不同查询相同结果场景使用
        variantResultMessage: AGENT_RUNTIME_LIMITS.noProgressVariantResultMessage
      })
      // 交替调用 A-B-A-B-A：同一签名在滑窗内累计出现 3 次即触发提醒
      assertCondition(monitor.beforeCall('toolA:{}').action === 'continue', '首次调用不应触发停滞')
      assertCondition(monitor.beforeCall('toolB:{}').action === 'continue', '不同工具调用不应触发停滞')
      assertCondition(monitor.beforeCall('toolA:{}').action === 'continue', '第二次 A 调用不应触发停滞')
      assertCondition(monitor.beforeCall('toolB:{}').action === 'continue', '第二次 B 调用不应触发停滞')
      assertCondition(monitor.beforeCall('toolA:{}').action === 'reflect', '第三次 A 调用应触发换策略提醒')
      // 提醒后再次重复调用直接终止
      assertCondition(monitor.beforeCall('toolA:{}').action === 'halt', '提醒后仍重复应判定停滞终止')
      // 明确进展后重置状态
      monitor.noteProgress()
      assertCondition(monitor.snapshot().reflections === 0, '明确进展后提醒次数未重置')
      // 阶段 36 修复：同参调用成功一次后再次调用应直接提醒换策略，失败调用不进入成功窗口可正常重试
      const successMonitor = new ProgressMonitor({
        windowSize: AGENT_RUNTIME_LIMITS.noProgressWindow,
        repeatedCallThreshold: AGENT_RUNTIME_LIMITS.noProgressRepeatedCallThreshold,
        duplicateSuccessThreshold: AGENT_RUNTIME_LIMITS.noProgressDuplicateSuccessThreshold,
        repeatedResultThreshold: AGENT_RUNTIME_LIMITS.noProgressRepeatedResultThreshold,
        failureThreshold: AGENT_RUNTIME_LIMITS.noProgressFailureThreshold,
        maxReflections: AGENT_RUNTIME_LIMITS.noProgressMaxReflections,
        reflectionMessage: AGENT_RUNTIME_LIMITS.noProgressReflectionMessage,
        variantResultMessage: AGENT_RUNTIME_LIMITS.noProgressVariantResultMessage
      })
      // 首次调用通过
      assertCondition(successMonitor.beforeCall('packet:{id:1}').action === 'continue', '首次调用应通过')
      // 查询成功后记录调用结果
      successMonitor.afterResult({
        callSignature: 'packet:{id:1}',
        fingerprint: 'fp1',
        ok: true,
        trackResult: true,
        progressed: false
      })
      // 再次使用相同参数查询应触发换策略提醒
      assertCondition(successMonitor.beforeCall('packet:{id:1}').action === 'reflect', '同参成功调用再次出现应提醒')
      // 失败调用不进入成功窗口，重试同一调用不应被提前拦截
      const retryMonitor = new ProgressMonitor({
        windowSize: AGENT_RUNTIME_LIMITS.noProgressWindow,
        repeatedCallThreshold: AGENT_RUNTIME_LIMITS.noProgressRepeatedCallThreshold,
        duplicateSuccessThreshold: AGENT_RUNTIME_LIMITS.noProgressDuplicateSuccessThreshold,
        repeatedResultThreshold: AGENT_RUNTIME_LIMITS.noProgressRepeatedResultThreshold,
        failureThreshold: AGENT_RUNTIME_LIMITS.noProgressFailureThreshold,
        maxReflections: AGENT_RUNTIME_LIMITS.noProgressMaxReflections,
        reflectionMessage: AGENT_RUNTIME_LIMITS.noProgressReflectionMessage,
        variantResultMessage: AGENT_RUNTIME_LIMITS.noProgressVariantResultMessage
      })
      // 首次失败
      retryMonitor.afterResult({
        callSignature: 'packet:{id:2}',
        fingerprint: 'err',
        ok: false,
        trackResult: true,
        progressed: false
      })
      // 失败后重试同一调用不应因成功重复阈值被拦截
      assertCondition(retryMonitor.beforeCall('packet:{id:2}').action === 'continue', '失败后的重试不应被拦截')
      // 连续失败达到阈值触发提醒
      let failureDecision = 'continue'
      for (let index = 0; index < AGENT_RUNTIME_LIMITS.noProgressFailureThreshold; index += 1) {
        failureDecision = monitor.afterResult({
          // 连续失败用例不参与结果重复统计，签名按索引区分
          callSignature: `toolX:${index}`,
          fingerprint: `err-${index}`,
          ok: false,
          trackResult: false,
          progressed: false
        }).action
      }
      assertCondition(failureDecision === 'reflect', '连续失败达到阈值未触发换策略提醒')
      // 成功写入文件视为进展并重置状态
      monitor.afterResult({ callSignature: 'file_write:{}', fingerprint: 'ok', ok: true, trackResult: false, progressed: true })
      assertCondition(monitor.snapshot().consecutiveFailures === 0, '进展工具成功后失败计数未重置')
      // 返回结果说明
      return 'A-B-A-B 交替重复可识别，提醒后仍重复会终止，明确进展可重置状态'
    }
  },
  {
    id: 'model-error-taxonomy',
    name: '模型错误分类与重试判断',
    category: '错误恢复',
    description: '正确区分上下文超长、鉴权、配额、限流、超时、网络、服务端与参数错误',
    run: () => {
      // 上下文超长
      const contextError = new Error("This model's maximum context length is 128000 tokens")
      assertCondition(classifyModelError(contextError).kind === 'context_length', '上下文超长分类失败')
      // 鉴权错误不可重试
      const authError = Object.assign(new Error('invalid api key'), { status: 401 })
      assertCondition(classifyModelError(authError).kind === 'auth' && !classifyModelError(authError).retryable, '鉴权错误分类失败')
      // 配额错误不可重试
      const quotaError = new Error('insufficient_quota: exceeded your current quota')
      assertCondition(classifyModelError(quotaError).kind === 'quota' && !classifyModelError(quotaError).retryable, '配额错误分类失败')
      // 限流可重试
      const rateError = Object.assign(new Error('rate limit exceeded'), { status: 429 })
      assertCondition(classifyModelError(rateError).kind === 'rate_limit' && classifyModelError(rateError).retryable, '限流错误分类失败')
      // 超时可重试
      const timeoutError = Object.assign(new Error('request timed out'), { status: 504 })
      assertCondition(classifyModelError(timeoutError).kind === 'timeout' && classifyModelError(timeoutError).retryable, '超时错误分类失败')
      // 服务端错误可重试
      const serverError = Object.assign(new Error('bad gateway'), { status: 502 })
      assertCondition(classifyModelError(serverError).kind === 'server' && classifyModelError(serverError).retryable, '服务端错误分类失败')
      // 参数错误不可重试
      const invalidError = Object.assign(new Error('invalid request parameter'), { status: 400 })
      assertCondition(classifyModelError(invalidError).kind === 'invalid_request' && !classifyModelError(invalidError).retryable, '参数错误分类失败')
      // 临时工具错误识别
      assertCondition(isTransientToolFailure({ ok: false, error: { message: 'socket hang up' } }), '临时工具错误未识别')
      assertCondition(!isTransientToolFailure({ ok: false, error: { message: '参数不存在' } }), '非临时工具错误被误判')
      // 返回结果说明
      return '已覆盖上下文超长/鉴权/配额/限流/超时/服务端/参数错误与临时工具错误'
    }
  },
  {
    id: 'context-length-error-detection',
    name: '上下文超长错误识别',
    category: '错误恢复',
    description: '识别中英文上下文超限文案，普通错误不误判',
    run: () => {
      // 多供应商英文文案
      assertCondition(isContextLengthError(new Error('prompt is too long for this model')), '英文 prompt too long 未识别')
      assertCondition(isContextLengthError(new Error('context_length_exceeded')), 'context_length_exceeded 未识别')
      // 中文文案
      assertCondition(isContextLengthError(new Error('输入上下文过长，请缩短')), '中文上下文过长未识别')
      // 普通错误不误判
      assertCondition(!isContextLengthError(new Error('rate limit exceeded')), '普通限流错误被误判为上下文超长')
      // 返回结果说明
      return '中英文上下文超长文案识别正确，普通错误未误判'
    }
  },
  {
    id: 'permission-rule-priority',
    name: '细粒度权限规则优先级',
    category: '权限模型',
    description: '多条规则命中时取参数前缀最长的最具体规则',
    run: () => {
      // 构造宽松允许 + 精确拒绝规则
      const rules = [
        { toolName: 'bash_tool', pattern: 'rm', decision: 'allow' as const },
        { toolName: 'bash_tool', pattern: 'rm -rf /', decision: 'deny' as const }
      ]
      // 危险命令命中更长的 deny 规则
      const denied = findMatchingPermissionRule(rules, 'bash_tool', { command: 'rm -rf /' })
      assertCondition(denied?.decision === 'deny', '更具体的 deny 规则未优先生效')
      // 普通命令命中 allow 规则
      const allowed = findMatchingPermissionRule(rules, 'bash_tool', { command: 'rm temp.txt' })
      assertCondition(allowed?.decision === 'allow', '宽松 allow 规则未命中')
      // 不匹配工具返回空
      assertCondition(findMatchingPermissionRule(rules, 'file_read', { path: 'a.txt' }) === undefined, '跨工具规则被误匹配')
      // 返回结果说明
      return '最长参数前缀规则优先生效，deny 覆盖 allow，跨工具不误匹配'
    }
  },
  {
    id: 'checkpoint-persistence-isolation',
    name: '检查点持久化与账号隔离',
    category: '持久化恢复',
    description: '检查点按会话保存读取、按账号隔离，清除后不可续跑',
    run: () => {
      // 内存库
      const db = createMemoryDb()
      // 用户 A 保存检查点
      saveAgentCheckpoint(
        db,
        { tenantId: 't1', userId: 'u1' },
        {
          conversationId: 'c1',
          runId: 'r1',
          messageId: 'm1',
          step: 2,
          messages: [
            { role: 'user', content: '继续写报告' },
            { role: 'assistant', content: '已写入第二章' }
          ]
        }
      )
      // 用户 A 能读取
      const loaded = getAgentCheckpoint(db, { tenantId: 't1', userId: 'u1' }, 'c1')
      assertCondition(loaded?.step === 2, '检查点步数读取失败')
      assertCondition(loaded?.messages.length === 2, '检查点消息读取失败')
      // 用户 B 不能读取
      assertCondition(getAgentCheckpoint(db, { tenantId: 't1', userId: 'u2' }, 'c1') === null, '检查点未按账号隔离')
      // 清除后不可读取
      clearAgentCheckpoint(db, { tenantId: 't1', userId: 'u1' }, 'c1')
      assertCondition(getAgentCheckpoint(db, { tenantId: 't1', userId: 'u1' }, 'c1') === null, '检查点清除失败')
      // 返回结果说明
      return '保存、读取、账号隔离与清除全部通过'
    }
  },
  {
    id: 'file-history-revert',
    name: '文件修改历史与回滚',
    category: '文件操作',
    description: '记录文件编辑并在内容未被后续修改时回滚到修改前版本',
    run: () => {
      // 临时工作区与历史目录
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'fang-reg-ws-'))
      // 临时历史根目录
      const historyDir = mkdtempSync(join(tmpdir(), 'fang-reg-history-'))
      try {
        // 目标文件
        const file = join(workspaceRoot, 'notes.txt')
        // 写入修改前内容
        writeFileSync(file, 'line1\nline2', 'utf8')
        // 创建历史存储
        const store = new FileHistoryStore(historyDir, 'conv-1')
        // 记录一次编辑
        store.record({
          workspaceRoot,
          absPath: file,
          relativePath: 'notes.txt',
          operation: 'edit',
          beforeContent: 'line1\nline2',
          afterContent: 'line1\nline2\nline3'
        })
        // 写入编辑后内容
        writeFileSync(file, 'line1\nline2\nline3', 'utf8')
        // 取最新记录
        const list = store.list()
        assertCondition(list.length === 1, '文件变更记录条数异常')
        // 回滚
        const reverted = store.revert(list[0].id, workspaceRoot)
        assertCondition(reverted.ok, `回滚失败：${reverted.message || '未知原因'}`)
        // 校验文件恢复
        assertCondition(readFileSync(file, 'utf8') === 'line1\nline2', '回滚后文件内容不一致')
        // 返回结果说明
        return '记录编辑并成功回滚到修改前内容'
      } finally {
        // 清理临时目录
        rmSync(workspaceRoot, { recursive: true, force: true })
        rmSync(historyDir, { recursive: true, force: true })
      }
    }
  },
  {
    id: 'memory-maintenance-rules',
    name: '记忆自动维护规则',
    category: '长期记忆',
    description: '仅长期偏好信号触发维护，正确解析模型 JSON 并做近重复过滤',
    run: () => {
      // 长期偏好触发
      assertCondition(shouldTriggerMemoryMaintenance('以后都记住，我喜欢用短句回答'), '长期偏好信号未触发记忆维护')
      // 普通任务不触发
      assertCondition(!shouldTriggerMemoryMaintenance('帮我看看这份 PDF 写了什么'), '普通任务误触发记忆维护')
      // 解析带代码围栏的 JSON
      const plan = parseMaintenanceJson('```json\n{"add":[{"content":"用户偏好短句回答","tags":["偏好"]}]}\n```')
      assertCondition(plan.add?.length === 1 && plan.add?.[0]?.content === '用户偏好短句回答', '带围栏 JSON 解析失败')
      // 近重复判断
      assertCondition(isNearDuplicateMemory('用户偏好短句回答。', '用户偏好短句回答'), '近重复记忆未识别')
      assertCondition(!isNearDuplicateMemory('用户偏好短句回答', '用户职业是软件工程师'), '不相关记忆被误判为重复')
      // 返回结果说明
      return '触发判断、JSON 解析与近重复过滤均通过'
    }
  },
  {
    id: 'browser-tool-contract',
    name: '浏览器工具调用契约',
    category: '浏览器',
    description: '打开、快照、点击、输入、关闭按顺序转发给浏览器驱动',
    run: async () => {
      // 记录调用顺序
      const calls: unknown[][] = []
      // 假页面快照
      const snapshot = {
        title: '示例页',
        url: 'https://example.com',
        text: '正文',
        truncated: false,
        elements: [{ ref: 'e1', tag: 'button', label: '提交' }]
      }
      // 假浏览器驱动
      const driver = {
        async open(url: string) {
          calls.push(['open', url])
          return { ...snapshot, url }
        },
        async snapshot() {
          calls.push(['snapshot'])
          return snapshot
        },
        async click(ref: string) {
          calls.push(['click', ref])
          return snapshot
        },
        async type(ref: string, text: string, submit?: boolean) {
          calls.push(['type', ref, text, submit])
          return snapshot
        },
        async close() {
          calls.push(['close'])
        }
      }
      // 创建浏览器工具
      const tools = createBrowserTools({ driver })
      // 按名称索引
      const byName = new Map(tools.map((item) => [item.name, item]))
      // 阶段 16A：直接调用工具也传入完整执行上下文（callId + 未取消信号）
      const browserContext = { callId: 'c1', signal: new AbortController().signal }
      // 打开网页
      const openResult = await byName.get('browser_open')!.execute({ url: 'https://example.com' }, browserContext)
      assertCondition((openResult as { ok?: boolean }).ok === true, 'browser_open 执行失败')
      // 快照
      const snap = await byName.get('browser_snapshot')!.execute({}, { ...browserContext, callId: 'c2' })
      assertCondition((snap as { title?: string }).title === '示例页', 'browser_snapshot 返回异常')
      // 点击
      await byName.get('browser_click')!.execute({ ref: 'e1' }, { ...browserContext, callId: 'c3' })
      // 输入并提交
      await byName.get('browser_type')!.execute({ ref: 'e2', text: '你好', submit: true }, { ...browserContext, callId: 'c4' })
      // 关闭
      await byName.get('browser_close')!.execute({}, { ...browserContext, callId: 'c5' })
      // 校验调用顺序
      const order = calls.map((item) => item[0]).join(',')
      assertCondition(order === 'open,snapshot,click,type,close', `浏览器调用顺序异常：${order}`)
      // 返回结果说明
      return 'open → snapshot → click → type → close 全部按预期转发'
    }
  },
  {
    id: 'eval-metric-aggregation',
    name: '评测指标聚合与耗时构成',
    category: '性能评测',
    description: '从运行事件聚合完成率、工具成功率、Token 与耗时构成，且账号隔离',
    run: () => {
      // 内存库
      const db = createMemoryDb()
      // 当前时间 SQLite 格式
      const nowSql = new Date().toISOString().slice(0, 19).replace('T', ' ')
      // 写入一条完成运行（带耗时构成）
      db.prepare(
        `INSERT INTO agent_runs (id, tenant_id, user_id, conversation_id, message_id, status, started_at, duration_ms, events_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'run-1',
        't1',
        'u1',
        'c1',
        'm1',
        'completed',
        new Date().toISOString(),
        5000,
        JSON.stringify([
          { type: 'tool_call', toolName: 'file_read' },
          {
            type: 'done',
            usage: { promptTokens: 2000, completionTokens: 500, totalTokens: 2500 },
            timings: { modelMs: 3200, toolMs: 900, compactionCount: 1 }
          }
        ]),
        nowSql,
        nowSql
      )
      // 写入一条成功工具调用
      db.prepare(
        `INSERT INTO tool_calls (id, tenant_id, user_id, conversation_id, message_id, call_id, tool_name, ok, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run('tc-1', 't1', 'u1', 'c1', 'm1', 'call-1', 'file_read', 1, 900, nowSql)
      // 写入另一账号的错误运行，验证隔离
      db.prepare(
        `INSERT INTO agent_runs (id, tenant_id, user_id, conversation_id, message_id, status, started_at, duration_ms, events_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run('run-2', 't1', 'u2', 'c2', 'm2', 'error', new Date().toISOString(), 1000, '[]', nowSql, nowSql)
      // 聚合当前账号
      const summary = getAgentEvalSummary(db, { tenantId: 't1', userId: 'u1' }, 30)
      // 校验核心指标
      assertCondition(summary.totalRuns === 1 && summary.completedRuns === 1, '运行总数或完成数聚合错误')
      assertCondition(Math.round(summary.completionRate * 100) === 100, '完成率聚合错误')
      assertCondition(Math.round(summary.toolSuccessRate * 100) === 100, '工具成功率聚合错误')
      assertCondition(summary.timingSampledRuns === 1 && summary.avgRunModelMs === 3200, '耗时构成聚合错误')
      // 返回结果说明
      return `完成率 ${Math.round(summary.completionRate * 100)}%、工具成功率 ${Math.round(summary.toolSuccessRate * 100)}%、模型耗时 ${summary.avgRunModelMs}ms`
    }
  }
]

/** 执行全部固定回归任务并生成报告。 */
export async function runAgentRegressionSuite(): Promise<AgentRegressionReport> {
  // 整体开始时间
  const startedAt = Date.now()
  // 各任务结果
  const items: AgentRegressionItemResult[] = []
  // 顺序执行固定任务，保证报告顺序稳定
  for (const task of REGRESSION_TASKS) {
    // 单条开始时间
    const itemStartedAt = Date.now()
    // 默认结果
    let passed = false
    // 结果说明
    let detail = ''
    try {
      // 执行任务并拿到成功说明
      detail = await task.run()
      // 无异常即通过
      passed = true
    } catch (error) {
      // 捕获异常并记录可读失败原因
      passed = false
      detail = error instanceof Error ? error.message : String(error)
    }
    // 推入单条结果
    items.push({
      id: task.id,
      name: task.name,
      category: task.category,
      description: task.description,
      passed,
      detail,
      durationMs: Date.now() - itemStartedAt
    })
  }
  // 统计通过数
  const passed = items.filter((item) => item.passed).length
  // 任务总数
  const total = items.length
  // 失败数
  const failed = total - passed
  // 通过率
  const passRate = total > 0 ? passed / total : 0
  // 返回完整报告
  return {
    id: randomUUID(),
    generatedAt: new Date().toISOString(),
    total,
    passed,
    failed,
    passRate,
    score: Math.round(passRate * 100),
    durationMs: Date.now() - startedAt,
    allPassed: failed === 0,
    items
  }
}

/** 固定回归任务数量（供测试与界面展示复用）。 */
export const AGENT_REGRESSION_TASK_COUNT = REGRESSION_TASKS.length