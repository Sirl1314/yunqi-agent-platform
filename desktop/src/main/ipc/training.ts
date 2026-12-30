/**
 * 阶段 46 / Stage B：员工培训中心 IPC。
 * 所有入口先校验登录会话；权限与租户隔离由云端强校验，主进程只转发当前会话令牌。
 */
import { ipcMain } from 'electron'
// 阶段 75：陪练模型跟随主对话当前模型，需要读取当前会话归属与网关 baseUrl
import { CLOUD_BASE_URL, ensureValidSession } from './auth'
import { createSessionCloudClient } from '../cloud-client/session-client'
import type { CloudTrainingObject } from '../cloud-client/http'
import { getModelProfileSecret, resolveProfileSecret, type ModelOwner } from '../models/store'
// 阶段 75：识别云端网关目录虚拟模型 ID（gateway:scope:modelId）
import { parseGatewayProfileId } from '../../shared/models'
import { createRoleplayTextInvoker, generateRoleplayReply, gradeRoleplayTranscript } from '../training/roleplay'
import { parseTrainingRoleplayScenario } from '../../shared/training-roleplay'

/** 校验已登录并返回云端客户端。 */
async function requireClient() {
  // 取当前有效会话
  const session = await ensureValidSession()
  // 未登录直接拒绝
  if (!session?.accessToken) throw new Error('请先登录后再使用培训中心')
  // 返回会话客户端
  return createSessionCloudClient()
}

/** 阶段 75：校验已登录并同时返回会话与云端客户端（陪练模型需要会话归属解析主对话模型配置）。 */
async function requireSessionAndClient() {
  // 取当前有效会话
  const session = await ensureValidSession()
  // 未登录或缺少令牌直接拒绝
  if (!session?.accessToken) throw new Error('请先登录后再使用培训中心')
  // 返回会话与客户端
  return { session, client: createSessionCloudClient() }
}

/** 阶段 75：按主对话当前选中的模型 ID 解析与主对话一致的运行时模型配置。 */
function resolveTrainingModelInvoker(session: Awaited<ReturnType<typeof ensureValidSession>>, profileId: string) {
  // 没有传模型 ID 时提示先在主对话选模型，不再静默回退到云端固定模型/额度
  if (!session || !profileId.trim()) throw new Error('请先在主对话选择模型后再使用 AI 陪练')
  // 模型配置归属当前登录账号
  const owner: ModelOwner = { tenantId: session.tenantId, userId: session.userId }
  // 判断是否为云端网关目录虚拟模型 ID
  const isGatewayCatalog = Boolean(parseGatewayProfileId(profileId))
  // 目录模型用当前会话令牌在内存中构造配置，本地模型读当前账号自己的加密配置
  const secret = isGatewayCatalog
    ? resolveProfileSecret(owner, profileId, session.accessToken)
    : getModelProfileSecret(owner, profileId)
  // 配置不存在时给出可读提示
  if (!secret) throw new Error('主对话当前模型配置不存在，请回到主对话重新选择模型')
  // 默认沿用用户配置的协议、地址与解密 Key
  let provider = secret.profile.provider
  // 默认沿用用户配置的 API 根地址
  let baseUrl = secret.profile.baseUrl
  // 默认使用用户自己的 API Key（自有 Key 计费）
  let apiKey = secret.apiKey
  // 云端网关模型与主对话保持同一网关地址和动态令牌机制
  if (provider === 'cloud-gateway') {
    // 网关统一走 OpenAI 兼容协议
    provider = 'cloud-gateway'
    // 地址取桌面端统一云端配置
    baseUrl = `${CLOUD_BASE_URL}/llm/v1`
    // 使用当前有效登录令牌（网关 fetch 适配器还会在每次请求前动态续期）
    apiKey = session.accessToken
  }
  // 模型展示名优先用配置名称，缺省用模型 ID
  const modelName = secret.profile.name || secret.profile.modelId
  // 返回统一模型调用器与实际使用的模型信息
  return {
    invoker: createRoleplayTextInvoker({
      modelLabel: modelName,
      clientConfig: {
        id: secret.profile.id,
        provider,
        baseUrl,
        apiKey,
        modelId: secret.profile.modelId,
        reasoningLevels: secret.profile.reasoningLevels ?? null
      }
    }),
    modelId: profileId,
    modelName
  }
}

/** 阶段 75：读取并解析陪练场景（云端为唯一数据源，避免信任渲染层传入的场景设定）。 */
async function loadRoleplayScenario(client: ReturnType<typeof createSessionCloudClient>, scenarioId: string) {
  // 场景 ID 去空白
  const id = scenarioId.trim()
  // 缺 ID 直接拒绝
  if (!id) throw new Error('缺少陪练场景 ID')
  // 从云端读取已发布场景
  const raw = await client.trainingGet<Record<string, unknown>>(`/training/scenarios/${encodeURIComponent(id)}`)
  // 转换为稳定内部结构
  const scenario = parseTrainingRoleplayScenario(raw)
  // 场景非法时中止
  if (!scenario) throw new Error('陪练场景不存在或已下架')
  // 返回场景
  return scenario
}

/** 注册培训中心 IPC（training:*）。 */
export function registerTrainingIpc(): void {
  // 培训管理概览
  ipcMain.handle('training:overview', async () => {
    // 登录校验 + 云端读取
    const client = await requireClient()
    return client.trainingGet('/training/overview')
  })
  // 岗位与能力模型
  ipcMain.handle('training:positions', async () => {
    // 登录校验 + 云端读取
    const client = await requireClient()
    return client.trainingGet('/training/positions')
  })
  // 知识点
  ipcMain.handle('training:knowledgePoints', async () => {
    // 登录校验 + 云端读取
    const client = await requireClient()
    return client.trainingGet('/training/knowledge-points')
  })
  // 课程列表
  ipcMain.handle('training:courses', async (_event, payload?: { includeDraft?: boolean }) => {
    // 登录校验
    const client = await requireClient()
    // 查询课程
    return client.trainingGet('/training/courses', { include_draft: payload?.includeDraft ? 'true' : undefined })
  })
  // 课程详情
  ipcMain.handle('training:courseDetail', async (_event, payload: { courseId: string; includeDraft?: boolean }) => {
    // 登录校验
    const client = await requireClient()
    // 查询详情
    return client.trainingGet(`/training/courses/${encodeURIComponent(payload.courseId)}`, {
      include_draft: payload.includeDraft ? 'true' : undefined
    })
  })
  // 完成课时（阶段 52：不发送请求体，避免 {} 触发云端必填字段 422）
  ipcMain.handle('training:completeLesson', async (_event, payload: { lessonId: string }) => {
    // 登录校验
    const client = await requireClient()
    // 调完成接口，不传 body
    return client.trainingSend(`/training/lessons/${encodeURIComponent(payload.lessonId)}/complete`, 'POST')
  })
  // 试卷列表
  ipcMain.handle('training:exams', async (_event, payload?: { includeDraft?: boolean }) => {
    // 登录校验
    const client = await requireClient()
    // 查询试卷
    return client.trainingGet('/training/exams', { include_draft: payload?.includeDraft ? 'true' : undefined })
  })
  // 试卷详情
  ipcMain.handle('training:examDetail', async (_event, payload: { examId: string; includeDraft?: boolean }) => {
    // 登录校验
    const client = await requireClient()
    // 查询详情
    return client.trainingGet(`/training/exams/${encodeURIComponent(payload.examId)}`, {
      include_draft: payload.includeDraft ? 'true' : undefined
    })
  })
  // 提交整卷
  ipcMain.handle(
    'training:submitExam',
    async (
      _event,
      payload: {
        examId: string
        answers: unknown[]
        autoSubmitted?: boolean
        focusViolations?: number
        focusEvents?: unknown[]
      }
    ) => {
      // 登录校验
      const client = await requireClient()
      // 提交整卷（阶段 58：透传自动交卷标记与切屏上报）
      return client.trainingSend(`/training/exams/${encodeURIComponent(payload.examId)}/submit`, 'POST', {
        answers: payload.answers,
        auto_submitted: payload.autoSubmitted === true,
        focus_violations: payload.focusViolations ?? 0,
        focus_events: payload.focusEvents ?? []
      })
    }
  )
  // 组卷（管理端）
  ipcMain.handle('training:createExam', async (_event, payload: unknown) => {
    // 登录校验
    const client = await requireClient()
    // 调组卷接口
    return client.trainingSend('/training/exams', 'POST', payload)
  })
  // 创建课程（管理端）
  ipcMain.handle('training:createCourse', async (_event, payload: unknown) => {
    // 登录校验
    const client = await requireClient()
    // 调创建课程接口
    return client.trainingSend('/training/courses', 'POST', payload)
  })
  // 创建题目（管理端录入，服务端强制先进入草稿，审核通过后才能入卷）
  ipcMain.handle('training:createQuestion', async (_event, payload: unknown) => {
    // 登录校验
    const client = await requireClient()
    // 调用云端新增题目接口
    return client.trainingSend('/training/questions', 'POST', payload)
  })
  // 更新课程信息（管理端）
  ipcMain.handle('training:updateCourse', async (_event, payload: { courseId: string } & Record<string, unknown>) => {
    // 登录校验
    const client = await requireClient()
    // 拆出路径参数与请求体
    const { courseId, ...body } = payload
    // 调用课程更新接口
    return client.trainingSend(`/training/courses/${encodeURIComponent(courseId)}`, 'PATCH', body)
  })
  // 新增课时（管理端）
  ipcMain.handle('training:createLesson', async (_event, payload: { courseId: string } & Record<string, unknown>) => {
    // 登录校验
    const client = await requireClient()
    // 拆出课程 ID 与课时字段
    const { courseId, ...body } = payload
    // 调用新增课时接口
    return client.trainingSend(`/training/courses/${encodeURIComponent(courseId)}/lessons`, 'POST', body)
  })
  // 题库列表（管理端）
  ipcMain.handle('training:questions', async (_event, payload?: { status?: string; knowledgePointId?: string }) => {
    // 登录校验
    const client = await requireClient()
    // 查询题库
    return client.trainingGet('/training/questions', {
      status: payload?.status,
      knowledge_point_id: payload?.knowledgePointId
    })
  })
  // 题目审核（管理端）
  ipcMain.handle('training:reviewQuestion', async (_event, payload: { questionId: string; status: string }) => {
    // 登录校验
    const client = await requireClient()
    // 审核题目
    return client.trainingSend(`/training/questions/${encodeURIComponent(payload.questionId)}/review`, 'PATCH', {
      status: payload.status
    })
  })
  // 单题练习
  ipcMain.handle('training:practice', async (_event, payload: { questionId: string; answer: unknown }) => {
    // 登录校验
    const client = await requireClient()
    // 提交练习
    return client.trainingSend('/training/practice', 'POST', {
      question_id: payload.questionId,
      answer: payload.answer
    })
  })
  // 学习路径
  ipcMain.handle('training:learningPath', async (_event, payload?: { positionCode?: string }) => {
    // 登录校验
    const client = await requireClient()
    // 获取学习路径
    return client.trainingGet('/training/learning-path', { position_code: payload?.positionCode })
  })
  // 本人进度
  ipcMain.handle('training:progress', async () => {
    // 登录校验
    const client = await requireClient()
    // 读进度
    return client.trainingGet('/training/me/progress')
  })
  // 本人错题
  ipcMain.handle('training:wrongQuestions', async () => {
    // 登录校验
    const client = await requireClient()
    // 读错题
    return client.trainingGet('/training/me/wrong-questions')
  })
  // 培训任务
  ipcMain.handle('training:assignments', async () => {
    // 登录校验
    const client = await requireClient()
    // 读任务
    return client.trainingGet('/training/assignments')
  })
  // 创建培训任务（管理端显式指派）
  ipcMain.handle('training:createAssignment', async (_event, payload: unknown) => {
    // 登录校验
    const client = await requireClient()
    // 调用云端创建任务接口
    return client.trainingSend('/training/assignments', 'POST', payload)
  })
  // 更新任务状态
  ipcMain.handle('training:updateAssignment', async (_event, payload: { assignmentId: string; status: string }) => {
    // 登录校验
    const client = await requireClient()
    // 更新状态
    return client.trainingSend(`/training/assignments/${encodeURIComponent(payload.assignmentId)}`, 'PATCH', {
      status: payload.status
    })
  })
  // 上报业务事件
  ipcMain.handle('training:ingestEvent', async (_event, payload: unknown) => {
    // 登录校验
    const client = await requireClient()
    // 写事件并生成任务
    return client.trainingSend('/training/events', 'POST', payload)
  })
  // 陪练场景列表（阶段 61：支持 includeDraft 让管理端看到草稿与归档场景）
  ipcMain.handle('training:scenarios', async (_event, payload?: { includeDraft?: boolean }) => {
    // 登录校验
    const client = await requireClient()
    // 读场景
    return client.trainingGet('/training/scenarios', { include_draft: payload?.includeDraft ? 'true' : undefined })
  })
  // 阶段 75：提交陪练对话（评分也跟随主对话模型，本地算分后把结果交给云端持久化，避免占用云端陪练模型额度）
  ipcMain.handle(
    'training:submitRoleplay',
    async (
      _event,
      payload: { scenarioId?: string; scenario_id?: string; transcript?: unknown[]; profileId?: string }
    ) => {
      // 登录校验并拿到会话/客户端
      const { session, client } = await requireSessionAndClient()
      // 场景 ID（兼容两种命名）
      const scenarioId = String(payload.scenarioId ?? payload.scenario_id ?? '')
      // 从云端加载权威场景
      const scenario = await loadRoleplayScenario(client, scenarioId)
      // 对话记录
      const transcript = Array.isArray(payload.transcript) ? payload.transcript : []
      // 按主对话当前选中的模型解析调用器
      const active = resolveTrainingModelInvoker(session, String(payload.profileId ?? ''))
      // 用当前主对话模型做语义评分，模型异常时自动降级关键词估算
      const evaluation = await gradeRoleplayTranscript(scenario, transcript, active.invoker)
      // 提交云端：携带本地评分结果，云端不再调用自己的陪练模型/额度
      return client.trainingSend('/training/roleplay/submit', 'POST', {
        // 场景 ID
        scenario_id: scenario.id,
        // 对话记录
        transcript,
        // 评分结果（camelCase 转 snake_case）
        evaluation: {
          score: evaluation.score,
          criteria: evaluation.criteria,
          feedback: evaluation.feedback,
          grading_method: evaluation.gradingMethod
        }
      })
    }
  )
  // 阶段 75：AI 陪练多轮回复（默认跟随主对话当前模型，不再走云端固定陪练模型/平台额度）
  ipcMain.handle(
    'training:roleplayReply',
    async (
      _event,
      payload: { scenarioId?: string; scenario_id?: string; transcript?: unknown[]; profileId?: string }
    ) => {
      // 登录校验并拿到会话/客户端
      const { session, client } = await requireSessionAndClient()
      // 场景 ID（兼容两种命名）
      const scenarioId = String(payload.scenarioId ?? payload.scenario_id ?? '')
      // 从云端加载权威场景
      const scenario = await loadRoleplayScenario(client, scenarioId)
      // 按主对话当前选中的模型解析调用器
      const active = resolveTrainingModelInvoker(session, String(payload.profileId ?? ''))
      // 组装历史对话
      const transcript = Array.isArray(payload.transcript) ? payload.transcript : []
      // 用当前主对话模型生成下一条回复
      const reply = await generateRoleplayReply(scenario, transcript, active.invoker)
      // 保持云端返回字段兼容，并附带实际使用的模型名供界面展示
      return {
        scenario_id: scenario.id,
        role: scenario.role,
        reply,
        model_id: active.modelId,
        model_name: active.modelName
      }
    }
  )
  // 知识库检索测试台：调用云端知识库 API（复用当前会话令牌）
  ipcMain.handle('training:knowledgeSearch', async (_event, payload: unknown) => {
    // 登录校验
    const client = await requireClient()
    // 调知识库普通检索接口
    return client.trainingSend('/knowledge/search', 'POST', payload)
  })
  // 阶段 52：知识库筛选项与中文标签（space/doc_type/降级原因），前端不再写死枚举
  ipcMain.handle('training:knowledgeOptions', async () => {
    // 登录校验
    const client = await requireClient()
    // 读取选项
    return client.trainingGet('/knowledge/options')
  })
  // 报告质检工作流启动（Stage C，阶段 52：统一映射为云端 snake_case 字段）
  ipcMain.handle('training:workflowStart', async (_event, payload: Record<string, unknown>) => {
    // 登录校验
    const client = await requireClient()
    // 兼容 camelCase 与 snake_case 两种入参，统一构造云端请求体
    const body = {
      report_id: String(payload.reportId ?? payload.report_id ?? ''),
      report_title: String(payload.reportTitle ?? payload.report_title ?? '估价报告'),
      report_text: String(payload.reportText ?? payload.report_text ?? ''),
      report_meta: (payload.reportMeta ?? payload.report_meta ?? {}) as Record<string, unknown>,
      author_user_id: (payload.authorUserId ?? payload.author_user_id ?? null) as string | null,
      review_id: String(payload.reviewId ?? payload.review_id ?? ''),
      policy_evidence:
        (payload.policyEvidence ?? payload.policy_evidence ?? []) as Array<Record<string, unknown>>
    }
    // 启动工作流
    return client.trainingSend('/workflows/report-review/start', 'POST', body)
  })
  // 报告质检工作流恢复（Stage C）：需要 runId 走 /report-review/{run_id}/resume
  ipcMain.handle(
    'training:workflowResume',
    async (_event, payload: { runId: string; decision: string; note?: string; assigneeUserId?: string; dueDays?: number }) => {
      // 登录校验
      const client = await requireClient()
      // 拆出路径参数并映射为云端 snake_case 请求体
      const { runId, decision, note, assigneeUserId, dueDays } = payload
      // 构造请求体
      const body: Record<string, unknown> = {
        decision,
        note: note ?? '',
        assignee_user_id: assigneeUserId ?? null,
        due_days: dueDays ?? null
      }
      // 恢复工作流
      return client.trainingSend(`/workflows/report-review/${encodeURIComponent(runId)}/resume`, 'POST', body)
    }
  )
  // 报告质检工作流列表（Stage C）
  ipcMain.handle('training:workflowList', async () => {
    // 登录校验
    const client = await requireClient()
    // 读取列表
    return client.trainingGet('/workflows/report-review')
  })
  // 报告质检工作流状态（Stage C）
  ipcMain.handle('training:workflowGet', async (_event, payload: { runId: string }) => {
    // 登录校验
    const client = await requireClient()
    // 读取状态
    return client.trainingGet(`/workflows/report-review/${encodeURIComponent(payload.runId)}`)
  })
  // ===== 阶段 58：考试状态机、智能阅卷、人工复核与管理端 CRUD =====
  // 开始或恢复考试
  ipcMain.handle('training:startExam', async (_event, payload: { examId: string }) => {
    // 登录校验
    const client = await requireClient()
    // 调用开始接口
    return client.trainingSend(`/training/exams/${encodeURIComponent(payload.examId)}/start`, 'POST', {})
  })
  // 自动保存草稿与切屏上报
  ipcMain.handle(
    'training:saveExamDraft',
    async (
      _event,
      payload: { examId: string; answers: unknown[]; focusViolations?: number; focusEvents?: unknown[] }
    ) => {
      // 登录校验
      const client = await requireClient()
      // 调用草稿接口
      return client.trainingSend(`/training/exams/${encodeURIComponent(payload.examId)}/draft`, 'PUT', {
        answers: payload.answers ?? [],
        focus_violations: payload.focusViolations ?? 0,
        focus_events: payload.focusEvents ?? []
      })
    }
  )
  // 答卷列表
  ipcMain.handle(
    'training:listAttempts',
    async (_event, payload?: { examId?: string; userId?: string; allUsers?: boolean }) => {
      // 登录校验
      const client = await requireClient()
      // 查询答卷
      return client.trainingGet('/training/attempts', {
        exam_id: payload?.examId,
        user_id: payload?.userId,
        all_users: payload?.allUsers ? 'true' : undefined
      })
    }
  )
  // 成绩页详情
  ipcMain.handle('training:getAttempt', async (_event, payload: { attemptId: string }) => {
    // 登录校验
    const client = await requireClient()
    // 查询详情
    return client.trainingGet(`/training/attempts/${encodeURIComponent(payload.attemptId)}`)
  })
  // 主观题待复核列表
  ipcMain.handle('training:listManualReviews', async (_event, payload?: { examId?: string }) => {
    // 登录校验
    const client = await requireClient()
    // 查询待复核
    return client.trainingGet('/training/manual-reviews', { exam_id: payload?.examId })
  })
  // 人工复核定分
  ipcMain.handle(
    'training:reviewAnswer',
    async (_event, payload: { answerId: string; score: number; note?: string }) => {
      // 登录校验
      const client = await requireClient()
      // 调用复核接口
      return client.trainingSend(`/training/manual-reviews/${encodeURIComponent(payload.answerId)}`, 'POST', {
        score: payload.score,
        note: payload.note ?? ''
      })
    }
  )
  // 更新试卷
  ipcMain.handle('training:updateExam', async (_event, payload: { examId: string } & Record<string, unknown>) => {
    // 登录校验
    const client = await requireClient()
    // 拆出路径参数与请求体
    const { examId, ...body } = payload
    // 调用更新接口
    return client.trainingSend(`/training/exams/${encodeURIComponent(examId)}`, 'PATCH', body)
  })
  // 删除试卷
  ipcMain.handle('training:deleteExam', async (_event, payload: { examId: string }) => {
    // 登录校验
    const client = await requireClient()
    // 调用删除接口
    return client.trainingSend(`/training/exams/${encodeURIComponent(payload.examId)}`, 'DELETE')
  })
  // 更新题目
  ipcMain.handle('training:updateQuestion', async (_event, payload: { questionId: string } & Record<string, unknown>) => {
    // 登录校验
    const client = await requireClient()
    // 拆出路径参数与请求体
    const { questionId, ...body } = payload
    // 调用更新接口
    return client.trainingSend(`/training/questions/${encodeURIComponent(questionId)}`, 'PATCH', body)
  })
  // 删除题目
  ipcMain.handle('training:deleteQuestion', async (_event, payload: { questionId: string }) => {
    // 登录校验
    const client = await requireClient()
    // 调用删除接口
    return client.trainingSend(`/training/questions/${encodeURIComponent(payload.questionId)}`, 'DELETE')
  })
  // 更新课时
  ipcMain.handle('training:updateLesson', async (_event, payload: { lessonId: string } & Record<string, unknown>) => {
    // 登录校验
    const client = await requireClient()
    // 拆出路径参数与请求体
    const { lessonId, ...body } = payload
    // 调用更新接口
    return client.trainingSend(`/training/lessons/${encodeURIComponent(lessonId)}`, 'PATCH', body)
  })
  // 删除课时
  ipcMain.handle('training:deleteLesson', async (_event, payload: { lessonId: string }) => {
    // 登录校验
    const client = await requireClient()
    // 调用删除接口
    return client.trainingSend(`/training/lessons/${encodeURIComponent(payload.lessonId)}`, 'DELETE')
  })
  // 删除课程
  ipcMain.handle('training:deleteCourse', async (_event, payload: { courseId: string }) => {
    // 登录校验
    const client = await requireClient()
    // 调用删除接口
    return client.trainingSend(`/training/courses/${encodeURIComponent(payload.courseId)}`, 'DELETE')
  })
  // 租户员工列表
  ipcMain.handle('training:listUsers', async () => {
    // 登录校验
    const client = await requireClient()
    // 查询员工
    return client.trainingGet('/training/users')
  })
  // 管理员设置员工岗位
  ipcMain.handle(
    'training:setUserPositions',
    async (_event, payload: { userId: string; positionCodes: string[] }) => {
      // 登录校验
      const client = await requireClient()
      // 调用设置接口
      return client.trainingSend(`/training/users/${encodeURIComponent(payload.userId)}/positions`, 'PUT', {
        position_codes: payload.positionCodes ?? []
      })
    }
  )
  // 员工设置自己的岗位
  ipcMain.handle('training:setMyPositions', async (_event, payload: { positionCodes: string[] }) => {
    // 登录校验
    const client = await requireClient()
    // 调用设置接口
    return client.trainingSend('/training/me/positions', 'PUT', { position_codes: payload.positionCodes ?? [] })
  })
  // ===== 阶段 61：培训目录与陪练场景管理端 CRUD（camelCase 入参映射为云端 snake_case） =====
  // 新增知识点
  ipcMain.handle('training:createKnowledgePoint', async (_event, payload: Record<string, unknown>) => {
    // 登录校验
    const client = await requireClient()
    // 构造云端请求体
    const body: Record<string, unknown> = {
      // 知识点标题
      title: String(payload.title ?? ''),
      // 知识点说明
      description: String(payload.description ?? ''),
      // 所属空间
      space: String(payload.space ?? 'training'),
      // 关联知识库文档 ID 列表
      source_document_ids: Array.isArray(payload.sourceDocumentIds) ? payload.sourceDocumentIds : []
    }
    // 编码非空才传，否则由云端生成
    if (payload.code) body.code = String(payload.code)
    // 调云端创建接口
    return client.trainingSend('/training/knowledge-points', 'POST', body)
  })
  // 更新知识点
  ipcMain.handle('training:updateKnowledgePoint', async (_event, payload: Record<string, unknown>) => {
    // 登录校验
    const client = await requireClient()
    // 拆出路径参数
    const knowledgePointId = String(payload.knowledgePointId ?? '')
    // 构造仅包含已传字段的请求体
    const body: Record<string, unknown> = {}
    // 标题
    if (payload.title !== undefined) body.title = String(payload.title)
    // 说明
    if (payload.description !== undefined) body.description = String(payload.description)
    // 所属空间
    if (payload.space !== undefined) body.space = String(payload.space)
    // 关联知识库文档
    if (payload.sourceDocumentIds !== undefined) {
      body.source_document_ids = Array.isArray(payload.sourceDocumentIds) ? payload.sourceDocumentIds : []
    }
    // 调云端更新接口
    return client.trainingSend(`/training/knowledge-points/${encodeURIComponent(knowledgePointId)}`, 'PATCH', body)
  })
  // 删除知识点
  ipcMain.handle('training:deleteKnowledgePoint', async (_event, payload: { knowledgePointId: string }) => {
    // 登录校验
    const client = await requireClient()
    // 调云端删除接口
    return client.trainingSend(`/training/knowledge-points/${encodeURIComponent(payload.knowledgePointId)}`, 'DELETE')
  })
  // 新增岗位（含岗位能力要求）
  ipcMain.handle('training:createPosition', async (_event, payload: Record<string, unknown>) => {
    // 登录校验
    const client = await requireClient()
    // 构造云端请求体
    const body: Record<string, unknown> = {
      // 岗位名称
      name: String(payload.name ?? ''),
      // 岗位说明
      description: String(payload.description ?? ''),
      // 岗位能力要求列表
      points: Array.isArray(payload.points)
        ? payload.points.map((item) => {
            // 单条要求映射为 snake_case
            const point = item as Record<string, unknown>
            // 返回云端结构
            return {
              // 知识点 ID
              knowledge_point_id: String(point.knowledgePointId ?? ''),
              // 要求等级 1/2/3
              required_level: Number(point.requiredLevel ?? 2)
            }
          })
        : []
    }
    // 编码非空才传
    if (payload.code) body.code = String(payload.code)
    // 调云端创建接口
    return client.trainingSend('/training/positions', 'POST', body)
  })
  // 更新岗位
  ipcMain.handle('training:updatePosition', async (_event, payload: Record<string, unknown>) => {
    // 登录校验
    const client = await requireClient()
    // 拆出路径参数
    const positionId = String(payload.positionId ?? '')
    // 构造仅包含已传字段的请求体
    const body: Record<string, unknown> = {}
    // 岗位名称
    if (payload.name !== undefined) body.name = String(payload.name)
    // 岗位说明
    if (payload.description !== undefined) body.description = String(payload.description)
    // 岗位能力要求
    if (payload.points !== undefined) {
      body.points = Array.isArray(payload.points)
        ? payload.points.map((item) => {
            // 单条要求映射为 snake_case
            const point = item as Record<string, unknown>
            // 返回云端结构
            return {
              // 知识点 ID
              knowledge_point_id: String(point.knowledgePointId ?? ''),
              // 要求等级 1/2/3
              required_level: Number(point.requiredLevel ?? 2)
            }
          })
        : []
    }
    // 调云端更新接口
    return client.trainingSend(`/training/positions/${encodeURIComponent(positionId)}`, 'PATCH', body)
  })
  // 删除岗位
  ipcMain.handle('training:deletePosition', async (_event, payload: { positionId: string }) => {
    // 登录校验
    const client = await requireClient()
    // 调云端删除接口
    return client.trainingSend(`/training/positions/${encodeURIComponent(payload.positionId)}`, 'DELETE')
  })
  // 新增陪练场景
  ipcMain.handle('training:createScenario', async (_event, payload: Record<string, unknown>) => {
    // 登录校验
    const client = await requireClient()
    // 构造云端请求体
    const body: Record<string, unknown> = {
      // 场景标题
      title: String(payload.title ?? ''),
      // AI 扮演角色
      role: String(payload.role ?? ''),
      // 学员扮演角色
      customer_role: String(payload.customerRole ?? ''),
      // 场景背景
      background: String(payload.background ?? ''),
      // 开场白
      opening: String(payload.opening ?? ''),
      // 建议对话轮数
      turns: Number(payload.turns ?? 4),
      // 评分项列表
      criteria: mapScenarioCriteria(payload.criteria),
      // 关联知识点 ID
      knowledge_point_ids: Array.isArray(payload.knowledgePointIds) ? payload.knowledgePointIds : [],
      // 状态：草稿/已发布
      status: String(payload.status ?? 'draft')
    }
    // 编码非空才传
    if (payload.code) body.code = String(payload.code)
    // 调云端创建接口
    return client.trainingSend('/training/scenarios', 'POST', body)
  })
  // 更新陪练场景
  ipcMain.handle('training:updateScenario', async (_event, payload: Record<string, unknown>) => {
    // 登录校验
    const client = await requireClient()
    // 拆出路径参数
    const scenarioId = String(payload.scenarioId ?? '')
    // 构造仅包含已传字段的请求体
    const body: Record<string, unknown> = {}
    // 标题
    if (payload.title !== undefined) body.title = String(payload.title)
    // AI 扮演角色
    if (payload.role !== undefined) body.role = String(payload.role)
    // 学员角色
    if (payload.customerRole !== undefined) body.customer_role = String(payload.customerRole)
    // 背景
    if (payload.background !== undefined) body.background = String(payload.background)
    // 开场白
    if (payload.opening !== undefined) body.opening = String(payload.opening)
    // 对话轮数
    if (payload.turns !== undefined) body.turns = Number(payload.turns)
    // 评分项
    if (payload.criteria !== undefined) body.criteria = mapScenarioCriteria(payload.criteria)
    // 关联知识点
    if (payload.knowledgePointIds !== undefined) {
      body.knowledge_point_ids = Array.isArray(payload.knowledgePointIds) ? payload.knowledgePointIds : []
    }
    // 状态
    if (payload.status !== undefined) body.status = String(payload.status)
    // 调云端更新接口
    return client.trainingSend(`/training/scenarios/${encodeURIComponent(scenarioId)}`, 'PATCH', body)
  })
  // 删除陪练场景
  ipcMain.handle('training:deleteScenario', async (_event, payload: { scenarioId: string }) => {
    // 登录校验
    const client = await requireClient()
    // 调云端删除接口
    return client.trainingSend(`/training/scenarios/${encodeURIComponent(payload.scenarioId)}`, 'DELETE')
  })
}

/** 阶段 61：把渲染层评分项 camelCase 数组映射为云端 snake_case 结构。 */
function mapScenarioCriteria(raw: unknown): Array<Record<string, unknown>> {
  // 非数组返回空列表
  if (!Array.isArray(raw)) return []
  // 逐项映射
  return raw.map((item, index) => {
    // 当前评分项对象
    const criterion = (item ?? {}) as Record<string, unknown>
    // 关键词解析：数组直接用，字符串按中英文逗号/顿号拆分
    let keywords: string[] = []
    // 数组形式
    if (Array.isArray(criterion.keywords)) {
      keywords = criterion.keywords.map((kw) => String(kw).trim()).filter(Boolean)
    } else if (typeof criterion.keywords === 'string') {
      // 字符串形式分隔
      keywords = criterion.keywords
        .split(/[,，、\s]+/)
        .map((kw) => kw.trim())
        .filter(Boolean)
    }
    // 返回云端评分项结构
    return {
      // 已有 ID 保留，新增留空由云端生成
      id: criterion.id ? String(criterion.id) : undefined,
      // 评分项名称
      name: String(criterion.name ?? '').trim() || `评分项${index + 1}`,
      // 权重
      weight: Number(criterion.weight ?? 1),
      // 评分要点描述
      description: String(criterion.description ?? ''),
      // 关键词
      keywords
    }
  })
}

// 保持类型导出供后续扩展使用
export type { CloudTrainingObject }