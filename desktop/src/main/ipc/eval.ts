/**
 * Agent 性能评测 IPC（阶段 14E）：
 * - eval:summary 按当前登录账号聚合最近 N 天真实运行指标；
 * - 入口做登录校验，数据按 tenant_id + user_id 隔离；
 * - 阈值与评分公式全部来自 shared/agent-eval.ts，不在 IPC 内硬编码。
 * 阶段 21M：性能评测与调用追踪面板只给平台最高管理员（用于迭代产品），入口增加平台权限门控。
 */
import { app, dialog, ipcMain } from 'electron'
import { writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { readSession, type Session } from '../auth/session-store'
import { CLOUD_BASE_URL, ensureValidSession, syncSessionName } from './auth'
import { openDatabase } from '../local-db/client'
import { getAgentEvalSummary } from '../local-db/repositories/agent-eval'
// 阶段 18B：Trace 查询仓储与 OTLP 兼容导出
import { getAgentTrace, listAgentTraces } from '../local-db/repositories/traces'
import { exportTraceAsOtlpJson } from '../agent/tracing'
import {
  getAgentRegressionReportPath,
  readAgentRegressionState,
  runAndSaveAgentRegression
} from '../agent/regression-store'
// 阶段 40：线上质量诊断汇总仓储（确定性规则评估结果 + 用户反馈）
import { backfillAgentQualityEvaluations, getAgentQualitySummary } from '../local-db/repositories/agent-quality'
// 阶段 42：离线 Dataset 沉淀与 LLM 评审运行记录仓储
import {
  deleteDatasetTask,
  listDatasetTasks,
  listJudgeRuns,
  readIssueMessageContext,
  readQualityEvaluationForMessage,
  saveDatasetTask,
  saveJudgeRun
} from '../local-db/repositories/agent-eval-dataset'
// 阶段 42：失败运行一键沉淀离线任务构建器
import { buildIssueDatasetTask } from '../agent/eval-dataset-builder'
// 阶段 42：LLM-as-judge 付费开关配置与受控运行入口
import { JUDGE_CALIBRATION_CASES, getJudgePaidConfig } from '../../shared/agent-judge'
import { createJudgeInvokerFromClientConfig, runPaidJudgeSuite } from '../agent/llm-judge'
// 阶段 42 补强：界面持久化付费评审总开关（默认关闭、按账号隔离）
import { readJudgeStoredEnabled, writeJudgeStoredEnabled } from '../agent/judge-settings'
// 阶段 42 补强：评审模型复用桌面端同一份模型配置（目录 + 本地）与密钥解析
import { parseGatewayProfileId } from '../../shared/models'
import { fetchGatewayCatalog, listMergedProfiles } from '../models/gateway-catalog'
import { getModelProfileSecret, resolveProfileSecret } from '../models/store'
// 阶段 42：云端集中评测报表同步/拉取
import { createSessionCloudClient } from '../cloud-client/session-client'

/** 阶段 21M：访问性能评测所需的平台最高权限点（只有平台管理员角色拥有，客户管理员/开发者/普通用户都没有）。 */
const EVAL_ACCESS_PERMISSION = 'platform.audit.view'

/** 阶段 21M：性能评测无权限时的统一提示文案。 */
const EVAL_FORBIDDEN_MESSAGE = '性能评测仅平台最高管理员可用'

/**
 * 校验当前会话能否访问性能评测面板。
 * 返回 { session } 表示放行，返回 { message } 表示拒绝并给出可读原因。
 */
async function requireEvalSession(): Promise<{ session: Session } | { message: string }> {
  // 读本地登录会话
  let session = readSession()
  // 未登录直接拒绝
  if (!session) return { message: '请先登录后再查看性能评测' }
  // 旧会话文件没有权限点信息时同步云端资料补齐（与新登录会话同源）
  if (!Array.isArray(session.permissions) || session.permissions.length === 0) {
    // 同步最新昵称、角色与权限点
    session = await syncSessionName(session)
  }
  // 必须拥有平台最高权限点才放行，避免客户管理员/开发者/普通用户越权查看
  if (!(session.permissions || []).includes(EVAL_ACCESS_PERMISSION)) {
    // 无权限返回统一拒绝文案
    return { message: EVAL_FORBIDDEN_MESSAGE }
  }
  // 返回通过校验的会话
  return { session }
}

/** 汇总当前账号 LLM 评审付费开关状态：环境变量优先，其次读取界面持久化开关。 */
function buildJudgeStatus(session: Session): {
  enabled: boolean
  storedEnabled: boolean
  envForced: boolean
  reason: string
  calibrationCount: number
} {
  // 当前账号作用域，用于隔离界面开关文件
  const owner = { tenantId: session.tenantId, userId: session.userId }
  // 读取界面持久化总开关（默认关闭）
  const storedEnabled = readJudgeStoredEnabled(app.getPath('userData'), owner)
  // 合并环境变量与界面开关得到最终状态
  const config = getJudgePaidConfig(process.env, storedEnabled)
  // 判断是否由环境变量强制开启（用于界面提示）
  const envForced = getJudgePaidConfig(process.env, false).enabled
  // 返回统一状态
  return {
    enabled: config.enabled,
    storedEnabled,
    envForced,
    reason: config.reason,
    calibrationCount: JUDGE_CALIBRATION_CASES.length
  }
}

/** 按账号当前可用模型解析 LLM 评审调用器：与聊天共用桌面模型配置，不依赖评测环境变量。 */
async function createJudgeInvokerForSession(
  session: Session,
  profileId?: string
): Promise<ReturnType<typeof createJudgeInvokerFromClientConfig>> {
  // 当前账号作用域
  const scope = { tenantId: session.tenantId, userId: session.userId }
  // 先刷新云端模型目录缓存（失败静默降级为本地模型）
  await fetchGatewayCatalog(scope)
  // 合并目录条目与本地模型（与聊天输入区选择器同源）
  const profiles = listMergedProfiles(scope)
  // 依次按指定 ID、默认模型、第一个可用模型选择评审模型
  const selected =
    profiles.find((item) => item.id === profileId) ??
    profiles.find((item) => item.isDefault) ??
    profiles[0]
  // 没有任何可用模型时给出可操作提示
  if (!selected) throw new Error('未找到可用模型，请先到「模型设置」添加模型后再运行 LLM 评审')
  // 判断是否为云端网关目录虚拟 ID
  const isCatalog = Boolean(parseGatewayProfileId(selected.id))
  // 目录模型需要当前有效登录令牌
  let gatewaySession: Session | null = null
  // 目录模型先确保会话有效
  if (isCatalog) {
    // 自动刷新过期令牌
    gatewaySession = await ensureValidSession()
    // 登录失效时给出可读原因
    if (!gatewaySession) throw new Error('登录状态已失效，请重新登录后再运行云端网关模型评审')
  }
  // 只在当前账号自己的配置中解析密钥（目录模型用动态令牌构造）
  const secret = isCatalog
    ? resolveProfileSecret(scope, selected.id, gatewaySession!.accessToken)
    : getModelProfileSecret(scope, selected.id)
  // 配置不存在或无权访问时拒绝运行
  if (!secret) throw new Error('所选评审模型不存在或无权访问，请重新选择模型')
  // 默认沿用模型配置的协议、地址与密钥
  let provider = secret.profile.provider
  // 运行时 API 根地址
  let baseUrl = secret.profile.baseUrl
  // 运行时 API Key
  let apiKey = secret.apiKey
  // 云端网关统一走当前登录令牌与云端网关地址
  if (provider === 'cloud-gateway') {
    // 本地手动配置的网关模型尚未取会话时补取一次
    if (!isCatalog) gatewaySession = await ensureValidSession()
    // 登录失效时给出可读原因
    if (!gatewaySession) throw new Error('登录状态已失效，请重新登录后再运行云端网关模型评审')
    // 固定使用云端网关协议
    provider = 'cloud-gateway'
    // 使用云端网关的 LLM 兼容地址
    baseUrl = `${CLOUD_BASE_URL}/llm/v1`
    // 使用动态登录令牌作为鉴权
    apiKey = gatewaySession.accessToken
  }
  // 非本地模型缺少接口地址时给出可读原因
  if (!baseUrl) throw new Error('所选评审模型缺少 API 地址，请到「模型设置」补全后重试')
  // 用统一模型工厂创建评审调用器
  return createJudgeInvokerFromClientConfig({
    modelLabel: `LLM评审 · ${selected.name}`,
    clientConfig: {
      id: selected.id,
      provider,
      baseUrl,
      apiKey,
      modelId: selected.modelId,
      reasoningLevels: selected.reasoningLevels ?? null
    }
  })
}

/** 注册评测指标 IPC。 */
export function registerEvalIpc(): void {
  // 查询当前账号评测汇总
  ipcMain.handle('eval:summary', async (_event, payload: { rangeDays?: number }) => {
    // 校验登录态与平台最高权限
    const guard = await requireEvalSession()
    // 未通过校验直接返回可读原因
    if ('message' in guard) return { ok: false, message: guard.message }
    // 取出通过校验的会话
    const session = guard.session
    try {
      // 打开当前租户本地库
      const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
      // 聚合当前账号最近 N 天运行指标（仓储内部限制范围并强制账号隔离）
      const summary = getAgentEvalSummary(
        db,
        { tenantId: session.tenantId, userId: session.userId },
        Number(payload?.rangeDays ?? 30)
      )
      // 返回汇总
      return { ok: true, summary }
    } catch (error) {
      // 异常返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '计算性能评测失败' }
    }
  })

  // 读取当前账号最近两次固定回归集报告
  ipcMain.handle('eval:regression', async () => {
    // 校验登录态与平台最高权限
    const guard = await requireEvalSession()
    // 未通过校验直接返回可读原因
    if ('message' in guard) return { ok: false, message: guard.message }
    // 取出通过校验的会话
    const session = guard.session
    try {
      // 解析当前账号报告路径（按租户与账号隔离）
      const filePath = getAgentRegressionReportPath(app.getPath('userData'), {
        tenantId: session.tenantId,
        userId: session.userId
      })
      // 读取最近两次报告
      const state = readAgentRegressionState(filePath)
      // 返回状态
      return { ok: true, state }
    } catch (error) {
      // 异常返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '读取固定回归集失败' }
    }
  })

  // 运行当前账号固定回归集并保存报告
  ipcMain.handle('eval:runRegression', async () => {
    // 校验登录态与平台最高权限
    const guard = await requireEvalSession()
    // 未通过校验直接返回可读原因
    if ('message' in guard) return { ok: false, message: guard.message }
    // 取出通过校验的会话
    const session = guard.session
    try {
      // 解析当前账号报告路径
      const filePath = getAgentRegressionReportPath(app.getPath('userData'), {
        tenantId: session.tenantId,
        userId: session.userId
      })
      // 执行并保存
      const state = await runAndSaveAgentRegression(filePath)
      // 返回最新状态
      return { ok: true, state }
    } catch (error) {
      // 异常返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '运行固定回归集失败' }
    }
  })

  // 阶段 40：查询当前账号最近 N 天线上质量诊断（标签分布、失败工具、反馈、问题运行）
  ipcMain.handle('eval:quality', async (_event, payload: { rangeDays?: number }) => {
    // 校验登录态与平台最高权限
    const guard = await requireEvalSession()
    // 未通过校验直接返回可读原因
    if ('message' in guard) return { ok: false, message: guard.message }
    // 取出通过校验的会话
    const session = guard.session
    try {
      // 打开当前租户本地库
      const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
      // 阶段 42 补强：先幂等回填历史运行缺失的质量评估，避免覆盖率长期停留在个位数
      try {
        // 回填窗口内缺失评估的终态运行（不调用模型，只读运行事件与助手正文）
        backfillAgentQualityEvaluations(
          db,
          { tenantId: session.tenantId, userId: session.userId },
          Number(payload?.rangeDays ?? 30)
        )
      } catch {
        // 回填失败不阻塞质量汇总读取
      }
      // 聚合当前账号质量汇总（仓储内部强制 tenant_id + user_id 过滤）
      const quality = getAgentQualitySummary(
        db,
        { tenantId: session.tenantId, userId: session.userId },
        Number(payload?.rangeDays ?? 30)
      )
      // 返回汇总
      return { ok: true, quality }
    } catch (error) {
      // 异常返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '计算质量诊断失败' }
    }
  })

  // 阶段 18B：列出当前账号最近的调用追踪（可按会话过滤）
  ipcMain.handle('eval:traces', async (_event, payload?: { conversationId?: string; limit?: number }) => {
    // 校验登录态与平台最高权限
    const guard = await requireEvalSession()
    // 未通过校验直接返回可读原因与空列表
    if ('message' in guard) return { ok: false, message: guard.message, traces: [] }
    // 取出通过校验的会话
    const session = guard.session
    try {
      // 打开当前租户本地库
      const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
      // 查询当前账号 Trace 摘要（仓储内部强制 tenant_id + user_id 过滤）
      const traces = listAgentTraces(
        db,
        { tenantId: session.tenantId, userId: session.userId },
        { conversationId: payload?.conversationId, limit: payload?.limit }
      )
      // 返回列表
      return { ok: true, traces }
    } catch (error) {
      // 异常返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '读取调用追踪失败', traces: [] }
    }
  })

  // 阶段 18B：读取单条调用追踪详情（含 Span 调用树）
  ipcMain.handle('eval:trace', async (_event, payload: { traceId?: string }) => {
    // 校验登录态与平台最高权限
    const guard = await requireEvalSession()
    // 未通过校验直接返回可读原因
    if ('message' in guard) return { ok: false, message: guard.message }
    // 取出通过校验的会话
    const session = guard.session
    try {
      // traceId 必填
      const traceId = String(payload?.traceId ?? '')
      // 缺失直接拒绝
      if (!traceId) return { ok: false, message: '缺少 traceId' }
      // 打开当前租户本地库
      const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
      // 按当前账号读取详情
      const trace = getAgentTrace(db, { tenantId: session.tenantId, userId: session.userId }, traceId)
      // 不存在或不属于当前账号统一返回未找到，避免泄露存在性
      if (!trace) return { ok: false, message: '未找到该调用追踪记录' }
      // 返回详情
      return { ok: true, trace }
    } catch (error) {
      // 异常返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '读取调用追踪详情失败' }
    }
  })

  // 阶段 18B：把单条追踪导出为 OTLP 兼容 JSON 文件
  ipcMain.handle('eval:exportTrace', async (_event, payload: { traceId?: string }) => {
    // 校验登录态与平台最高权限
    const guard = await requireEvalSession()
    // 未通过校验直接返回可读原因
    if ('message' in guard) return { ok: false, message: guard.message }
    // 取出通过校验的会话
    const session = guard.session
    try {
      // traceId 必填
      const traceId = String(payload?.traceId ?? '')
      // 缺失直接拒绝
      if (!traceId) return { ok: false, message: '缺少 traceId' }
      // 打开当前租户本地库
      const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
      // 按当前账号读取详情
      const trace = getAgentTrace(db, { tenantId: session.tenantId, userId: session.userId }, traceId)
      // 不存在或不属于当前账号统一返回未找到
      if (!trace) return { ok: false, message: '未找到该调用追踪记录' }
      // 弹出保存对话框
      const result = await dialog.showSaveDialog({
        title: '导出调用追踪',
        defaultPath: `agent-trace-${traceId.slice(0, 8)}.json`,
        filters: [{ name: 'OpenTelemetry JSON', extensions: ['json'] }]
      })
      // 用户取消返回取消状态
      if (result.canceled || !result.filePath) return { ok: true, cancelled: true }
      // 写入 OTLP 兼容 JSON
      await writeFile(result.filePath, exportTraceAsOtlpJson(trace), 'utf8')
      // 返回导出路径
      return { ok: true, path: result.filePath }
    } catch (error) {
      // 异常返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '导出调用追踪失败' }
    }
  })

  // 阶段 42：把一条失败运行一键沉淀为离线评测 Dataset 任务（幂等 upsert）
  ipcMain.handle('eval:promoteIssue', async (_event, payload: { messageId?: string }) => {
    // 校验登录态与平台最高权限
    const guard = await requireEvalSession()
    // 未通过校验直接返回可读原因
    if ('message' in guard) return { ok: false, message: guard.message }
    // 取出会话
    const session = guard.session
    // 归属作用域
    const scope = { tenantId: session.tenantId, userId: session.userId }
    try {
      // 消息 ID 必填
      const messageId = String(payload?.messageId ?? '')
      // 缺失直接拒绝
      if (!messageId) return { ok: false, message: '缺少消息 ID' }
      // 打开当前租户本地库
      const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
      // 读取该消息的质量评估上下文
      const quality = readQualityEvaluationForMessage(db, scope, messageId)
      // 未评估过的消息不能沉淀
      if (!quality) return { ok: false, message: '该消息暂无质量评估记录，无法沉淀为评测任务' }
      // 读取原始用户提问与助手回答
      const context = readIssueMessageContext(db, scope, messageId)
      // 消息不存在或无权访问直接拒绝
      if (!context.ok) return { ok: false, message: context.message }
      // 构造可复用的离线任务
      const built = buildIssueDatasetTask({
        messageId,
        conversationId: context.conversationId,
        traceId: quality.traceId,
        prompt: context.prompt,
        response: context.response,
        labels: quality.labels,
        metrics: quality.metrics,
        createdAt: context.createdAt
      })
      // 保存并返回任务视图
      const saved = saveDatasetTask(db, scope, {
        ...built,
        source: 'issue',
        sourceMessageId: messageId,
        sourceTraceId: quality.traceId
      })
      // 保存失败返回原因
      if (!saved.ok) return saved
      // 返回结果
      return { ok: true, task: saved.task }
    } catch (error) {
      // 异常返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '沉淀离线评测任务失败' }
    }
  })

  // 阶段 42：列出当前账号已沉淀的离线 Dataset 任务
  ipcMain.handle('eval:datasetTasks', async (_event, payload?: { limit?: number }) => {
    // 校验登录态与平台最高权限
    const guard = await requireEvalSession()
    // 未通过校验返回原因与空列表
    if ('message' in guard) return { ok: false, message: guard.message, tasks: [] }
    // 取出会话
    const session = guard.session
    try {
      // 打开当前租户本地库
      const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
      // 查询当前账号任务
      const tasks = listDatasetTasks(
        db,
        { tenantId: session.tenantId, userId: session.userId },
        Number(payload?.limit ?? 50)
      )
      // 返回列表
      return { ok: true, tasks }
    } catch (error) {
      // 异常返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '读取离线任务失败', tasks: [] }
    }
  })

  // 阶段 42：删除一条沉淀的离线 Dataset 任务
  ipcMain.handle('eval:deleteDatasetTask', async (_event, payload: { taskId?: string }) => {
    // 校验登录态与平台最高权限
    const guard = await requireEvalSession()
    // 未通过校验直接返回原因
    if ('message' in guard) return { ok: false, message: guard.message }
    // 取出会话
    const session = guard.session
    try {
      // 任务 ID 必填
      const taskId = String(payload?.taskId ?? '')
      // 缺失拒绝
      if (!taskId) return { ok: false, message: '缺少任务 ID' }
      // 打开本地库
      const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
      // 按归属删除
      const deleted = deleteDatasetTask(db, { tenantId: session.tenantId, userId: session.userId }, taskId)
      // 返回结果
      return deleted ? { ok: true } : { ok: false, message: '未找到该任务或无权删除' }
    } catch (error) {
      // 异常返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '删除离线任务失败' }
    }
  })

  // 阶段 42：把当前账号沉淀的离线 Dataset 导出为 JSON 文件（标准 RealEvalTaskDefinition 数组）
  ipcMain.handle('eval:exportDataset', async () => {
    // 校验登录态与平台最高权限
    const guard = await requireEvalSession()
    // 未通过校验返回原因
    if ('message' in guard) return { ok: false, message: guard.message }
    // 取出会话
    const session = guard.session
    try {
      // 打开本地库
      const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
      // 读取当前账号全部沉淀任务
      const tasks = listDatasetTasks(db, { tenantId: session.tenantId, userId: session.userId }, 200)
      // 空数据集直接提示
      if (tasks.length === 0) return { ok: false, message: '当前还没有沉淀的离线任务' }
      // 弹出保存对话框
      const result = await dialog.showSaveDialog({
        title: '导出离线评测 Dataset',
        defaultPath: 'agent-eval-dataset.json',
        filters: [{ name: 'JSON', extensions: ['json'] }]
      })
      // 取消返回取消状态
      if (result.canceled || !result.filePath) return { ok: true, cancelled: true }
      // 解析每条任务 JSON 并组装导出结构
      const exported = {
        exportedAt: new Date().toISOString(),
        version: '1.0.0',
        count: tasks.length,
        tasks: tasks.map((task) => {
          // 解析失败时保留原始文本字段兜底
          try {
            return JSON.parse(task.taskJson)
          } catch {
            return { id: task.id, name: task.name, prompt: task.prompt }
          }
        })
      }
      // 写入文件
      await writeFile(result.filePath, JSON.stringify(exported, null, 2), 'utf8')
      // 返回导出结果
      return { ok: true, path: result.filePath, count: tasks.length }
    } catch (error) {
      // 异常返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '导出离线数据集失败' }
    }
  })

  // 阶段 42：查询 LLM 评审总开关状态（默认关闭）与 rubric 信息
  ipcMain.handle('eval:judgeStatus', async () => {
    // 校验登录态与平台最高权限
    const guard = await requireEvalSession()
    // 未通过校验返回原因
    if ('message' in guard) return { ok: false, message: guard.message }
    // 读取当前账号的界面开关与环境变量状态
    return { ok: true, ...buildJudgeStatus(guard.session) }
  })

  // 阶段 42 补强：平台最高管理员在界面切换付费评审总开关（默认关闭、按账号持久化）
  ipcMain.handle('eval:setJudgeEnabled', async (_event, payload: { enabled?: boolean }) => {
    // 校验登录态与平台最高权限
    const guard = await requireEvalSession()
    // 未通过校验返回原因
    if ('message' in guard) return { ok: false, message: guard.message }
    try {
      // 只接受布尔值，避免渲染层误传对象导致开关异常
      const enabled = payload?.enabled === true
      // 写入当前账号设置文件
      writeJudgeStoredEnabled(
        app.getPath('userData'),
        { tenantId: guard.session.tenantId, userId: guard.session.userId },
        enabled
      )
      // 返回最新状态
      return { ok: true, ...buildJudgeStatus(guard.session) }
    } catch (error) {
      // 异常返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '更新 LLM 评审开关失败' }
    }
  })

  // 阶段 42：运行一次 LLM-as-judge 人工校准集评审（必须开启开关并显式确认付费）
  ipcMain.handle(
    'eval:runJudge',
    async (_event, payload: { confirmPaid?: boolean; profileId?: string }) => {
      // 校验登录态与平台最高权限
      const guard = await requireEvalSession()
      // 未通过校验返回原因
      if ('message' in guard) return { ok: false, message: guard.message }
      // 取出会话
      const session = guard.session
      try {
        // 读取当前账号持久化开关
        const storedEnabled = readJudgeStoredEnabled(app.getPath('userData'), {
          tenantId: session.tenantId,
          userId: session.userId
        })
        // 合并环境变量与界面开关判断是否允许运行
        const config = getJudgePaidConfig(process.env, storedEnabled)
        // 未开启直接拒绝且不创建模型
        if (!config.enabled) return { ok: false, message: config.reason }
        // 未勾选确认付费直接拒绝
        if (payload?.confirmPaid !== true) {
          return { ok: false, message: 'LLM 评审会调用付费模型，请勾选“确认本次评审将产生模型费用”后再运行' }
        }
        // 用当前账号所选模型（默认取默认模型）创建真实评审调用器
        const invoker = await createJudgeInvokerForSession(
          session,
          typeof payload?.profileId === 'string' ? payload.profileId : undefined
        )
        // 运行人工校准集评审
        const result = await runPaidJudgeSuite({
          env: process.env,
          storedEnabled,
          confirmPaid: true,
          cases: JUDGE_CALIBRATION_CASES,
          invoker
        })
        // 生成运行记录 ID
        const id = `judge_${randomUUID()}`
        // 打开本地库
        const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
        // 保存运行记录（按账号隔离）
        saveJudgeRun(db, { tenantId: session.tenantId, userId: session.userId }, {
          id,
          modelLabel: result.modelLabel,
          paid: true,
          summary: result.summary
        })
        // 返回运行结果
        return {
          ok: true,
          run: {
            id,
            modelLabel: result.modelLabel,
            paid: true,
            summary: result.summary,
            createdAt: new Date().toISOString()
          }
        }
      } catch (error) {
        // 异常返回可读原因
        return { ok: false, message: error instanceof Error ? error.message : 'LLM 评审失败' }
      }
    }
  )

  // 阶段 42：列出当前账号最近的 LLM 评审运行记录
  ipcMain.handle('eval:judgeRuns', async (_event, payload?: { limit?: number }) => {
    // 校验登录态与平台最高权限
    const guard = await requireEvalSession()
    // 未通过校验返回原因与空列表
    if ('message' in guard) return { ok: false, message: guard.message, runs: [] }
    // 取出会话
    const session = guard.session
    try {
      // 打开本地库
      const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
      // 查询运行记录
      const runs = listJudgeRuns(
        db,
        { tenantId: session.tenantId, userId: session.userId },
        Number(payload?.limit ?? 20)
      )
      // 返回列表
      return { ok: true, runs }
    } catch (error) {
      // 异常返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '读取评审记录失败', runs: [] }
    }
  })

  // 阶段 42：把当前账号的质量诊断汇总（含告警）与最近一次 LLM 评审同步到云端集中报表
  ipcMain.handle('eval:cloudSync', async (_event, payload?: { rangeDays?: number }) => {
    // 校验登录态与平台最高权限
    const guard = await requireEvalSession()
    // 未通过校验返回原因
    if ('message' in guard) return { ok: false, message: guard.message }
    // 取出会话
    const session = guard.session
    try {
      // 打开本地库
      const db = openDatabase({ userDataDir: app.getPath('userData'), tenantId: session.tenantId })
      // 归属作用域
      const scope = { tenantId: session.tenantId, userId: session.userId }
      // 统计窗口天数
      const rangeDays = Number(payload?.rangeDays ?? 30)
      // 生成质量汇总
      const quality = getAgentQualitySummary(db, scope, rangeDays)
      // 创建带会话鉴权的云端客户端
      const client = createSessionCloudClient()
      // 当天日期作为业务键的一部分，同一天同窗口重复同步覆盖
      const today = new Date().toISOString().slice(0, 10)
      // 同步质量汇总
      const syncedIds: string[] = []
      // 云端写入
      const qualityRecord = await client.syncEvalReport({
        report_type: 'quality_summary',
        report_key: `${rangeDays}d-${today}`,
        title: `质量诊断汇总（最近 ${rangeDays} 天）`,
        payload: quality as unknown as Record<string, unknown>
      })
      // 记录同步 ID
      syncedIds.push(qualityRecord.id)
      // 读取最近一次 LLM 评审并一并同步
      const latestJudge = listJudgeRuns(db, scope, 1)[0]
      // 存在则同步
      if (latestJudge) {
        const judgeRecord = await client.syncEvalReport({
          report_type: 'judge_run',
          report_key: latestJudge.id,
          title: `LLM 评审（${latestJudge.modelLabel}）`,
          payload: latestJudge as unknown as Record<string, unknown>
        })
        // 记录同步 ID
        syncedIds.push(judgeRecord.id)
      }
      // 返回同步结果
      return { ok: true, synced: syncedIds.length, syncedIds }
    } catch (error) {
      // 异常返回可读原因
      return { ok: false, message: error instanceof Error ? error.message : '同步云端评测报表失败' }
    }
  })

  // 阶段 42：拉取云端评测报表（mine 跨设备自己的 / tenant 租户管理 / platform 跨租户平台视图）
  ipcMain.handle('eval:cloudReports', async (_event, payload?: { scope?: string; tenantId?: string; limit?: number }) => {
    // 校验登录态与平台最高权限
    const guard = await requireEvalSession()
    // 未通过校验返回原因与空列表
    if ('message' in guard) return { ok: false, message: guard.message, reports: [] }
    try {
      // 创建带会话鉴权的云端客户端
      const client = createSessionCloudClient()
      // 视图范围
      const scope = String(payload?.scope ?? 'mine')
      // 按范围拉取
      let reports
      if (scope === 'platform') {
        // 平台跨租户视图
        reports = await client.listPlatformEvalReports(payload?.tenantId, Number(payload?.limit ?? 200))
      } else if (scope === 'tenant') {
        // 租户管理员视图
        reports = await client.listTenantEvalReports(Number(payload?.limit ?? 100))
      } else {
        // 默认当前账号自己的跨设备视图
        reports = await client.listMyEvalReports(Number(payload?.limit ?? 50))
      }
      // 返回列表
      return { ok: true, reports }
    } catch (error) {
      // 异常返回可读原因
      return {
        ok: false,
        message: error instanceof Error ? error.message : '读取云端评测报表失败',
        reports: []
      }
    }
  })
}