<script setup lang="ts">
/**
 * 阶段 58：培训中心学员端。
 * 只保留学习闭环：学习概览、课程学习、考试测验（独立专注答题视图）、错题本、AI 陪练、培训任务。
 * 管理功能全部移到 /training-manage，普通员工看不到管理入口。
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import PageContainer from '../../components/layout/PageContainer.vue'
import { desktopApi } from '../../api'
import { askConfirm } from '../../composables/confirm'
import { useModels } from '../../composables/useModels'
import { renderMarkdown } from '../../utils/markdown'

type Row = Record<string, unknown>
type TabKey = 'overview' | 'courses' | 'exams' | 'wrong' | 'roleplay' | 'assignments'

const tabs: Array<{ key: TabKey; label: string }> = [
  { key: 'overview', label: '学习概览' },
  { key: 'courses', label: '课程学习' },
  { key: 'exams', label: '考试测验' },
  { key: 'wrong', label: '错题本' },
  { key: 'roleplay', label: 'AI 陪练' },
  { key: 'assignments', label: '培训任务' }
]
const activeTab = ref<TabKey>('overview')
const loading = ref(false)
const actionLoading = ref(false)
const errorText = ref('')
const noticeText = ref('')

// 题型中文标签（与云端题型枚举一一对应）
const TYPE_LABELS: Record<string, string> = {
  single: '单选题',
  multiple: '多选题',
  judge: '判断题',
  concept: '概念题',
  essay: '问答题',
  case: '案例分析题',
  report_fix: '报告改错题'
}
// 答卷状态中文标签
const ATTEMPT_STATUS_LABELS: Record<string, string> = {
  in_progress: '作答中',
  grading: 'AI 阅卷中',
  pending_review: '待人工复核',
  graded: '已出分'
}
// 判分方式中文标签
const GRADING_LABELS: Record<string, string> = {
  rule: '规则判分',
  ai: 'AI 评分',
  fallback: '降级评分',
  manual: '人工复核',
  manual_pending: '待人工复核'
}
// 考试窗口中文标签
const WINDOW_LABELS: Record<string, string> = { open: '进行中', upcoming: '未开始', closed: '已截止' }
// 任务状态中文标签
const ASSIGNMENT_LABELS: Record<string, string> = {
  open: '待开始',
  in_progress: '进行中',
  passed: '已完成',
  overdue: '已逾期'
}

// 个人数据
const progress = ref<Row | null>(null)
const positions = ref<Row[]>([])
const knowledgePoints = ref<Row[]>([])
const selectedPosition = ref('')
const learningPath = ref<Row | null>(null)
const courses = ref<Row[]>([])
const courseDetail = ref<Row | null>(null)
const exams = ref<Row[]>([])
const attempts = ref<Row[]>([])
const wrongQuestions = ref<Row[]>([])
const assignments = ref<Row[]>([])
const scenarios = ref<Row[]>([])
const myPositionCodes = ref<string[]>([])

// ===== 考试作答状态 =====
const activeExam = ref<Row | null>(null)
const activeQuestions = ref<Row[]>([])
const activeAnswers = reactive<Record<string, unknown>>({})
const activeAttemptId = ref('')
const activeDeadline = ref<Date | null>(null)
const nowTick = ref(Date.now())
const currentQuestionIndex = ref(0)
const focusViolations = ref(0)
const focusEvents = ref<Array<Record<string, unknown>>>([])
const savingDraft = ref(false)
const lastSavedAt = ref('')
const submittingExam = ref(false)
const resultData = ref<Row | null>(null)
let examTimer: number | null = null
let autosaveTimer: number | null = null
let lastExamMode = 'standard'

/** 剥离 Electron IPC 包装前缀，提取云端可读错误。 */
function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const cloudMatch = raw.match(/CloudApiError:\s*(.+)$/)
  if (cloudMatch) return cloudMatch[1].trim()
  const remoteMatch = raw.match(/^Error invoking remote method '[^']+':\s*(.+)$/)
  if (remoteMatch) return remoteMatch[1].trim()
  return raw
}

/** 统一操作包装。 */
async function runAction(task: () => Promise<void>, successText = ''): Promise<void> {
  errorText.value = ''
  noticeText.value = ''
  actionLoading.value = true
  try {
    await task()
    if (successText) noticeText.value = successText
  } catch (error) {
    errorText.value = errorMessage(error)
  } finally {
    actionLoading.value = false
  }
}

/** 知识点标题查表。 */
function kpTitle(id: unknown): string {
  const kp = knowledgePoints.value.find((item) => String(item.id) === String(id))
  return kp ? String(kp.title) : String(id || '')
}

/** 格式化时间。 */
function formatTime(value: unknown): string {
  if (!value) return '-'
  const date = new Date(String(value))
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString('zh-CN', { hour12: false })
}

/** 切页并加载该页数据。 */
function switchTab(tab: TabKey): void {
  activeTab.value = tab
  void loadCurrentTab()
}

/** 加载当前页签所需数据。 */
async function loadCurrentTab(): Promise<void> {
  await runAction(async () => {
    await loadBase()
    if (activeTab.value === 'overview') await loadOverview()
    else if (activeTab.value === 'courses') await loadCourses()
    else if (activeTab.value === 'exams') await loadExams()
    else if (activeTab.value === 'wrong') await loadWrong()
    else if (activeTab.value === 'roleplay') await loadScenarios()
    else if (activeTab.value === 'assignments') await loadAssignments()
  })
}

/** 加载公共基础数据（岗位/知识点）。 */
async function loadBase(): Promise<void> {
  const [pos, kps] = await Promise.all([desktopApi.training.positions(), desktopApi.training.knowledgePoints()])
  positions.value = pos
  knowledgePoints.value = kps
  if (!selectedPosition.value && positions.value.length > 0) {
    selectedPosition.value = String(positions.value[0].code || '')
  }
}

/** 加载学习概览。 */
async function loadOverview(): Promise<void> {
  progress.value = await desktopApi.training.progress()
  if (selectedPosition.value) {
    learningPath.value = await desktopApi.training.learningPath(selectedPosition.value)
  }
}

/** 保存本人岗位并刷新学习路径。 */
async function saveMyPosition(code: string): Promise<void> {
  selectedPosition.value = code
  await runAction(async () => {
    await desktopApi.training.setMyPositions({ positionCodes: code ? [code] : [] })
    myPositionCodes.value = code ? [code] : []
    learningPath.value = await desktopApi.training.learningPath(code)
  }, '已保存岗位，学习路径与岗位考试范围已同步')
}

/** 加载课程列表（学员只看已发布）。 */
async function loadCourses(): Promise<void> {
  courses.value = await desktopApi.training.courses()
}

/** 打开课程详情。 */
async function openCourse(courseId: string): Promise<void> {
  await runAction(async () => {
    courseDetail.value = await desktopApi.training.courseDetail({ courseId })
  })
}

/** 标记课时完成。 */
async function completeLesson(lessonId: string): Promise<void> {
  if (!courseDetail.value) return
  await runAction(async () => {
    await desktopApi.training.completeLesson(lessonId)
    await openCourse(String(courseDetail.value?.id))
    await loadCourses()
  }, '课时已完成')
}

/** 加载考试列表与本人答卷记录。 */
async function loadExams(): Promise<void> {
  const [examList, attemptList] = await Promise.all([
    desktopApi.training.exams(),
    desktopApi.training.listAttempts({})
  ])
  exams.value = examList
  attempts.value = attemptList
}

/** 加载错题本。 */
async function loadWrong(): Promise<void> {
  wrongQuestions.value = await desktopApi.training.wrongQuestions()
}

/** 加载陪练场景。 */
async function loadScenarios(): Promise<void> {
  scenarios.value = await desktopApi.training.scenarios()
}

/** 加载我的任务。 */
async function loadAssignments(): Promise<void> {
  assignments.value = await desktopApi.training.assignments()
}

/** 任务推进为进行中。 */
async function startAssignment(item: Row): Promise<void> {
  if (String(item.status) !== 'open') return
  await runAction(async () => {
    await desktopApi.training.updateAssignment(String(item.id), 'in_progress')
    await loadAssignments()
  }, '任务已标记为进行中')
}

// 阶段 75：AI 陪练默认跟随主对话当前选中的模型（与主对话共用同一份 useModels 数据源）
const { activeModel, loadModels } = useModels()
// 当前主对话模型展示名，用于陪练面板提示
const roleplayModelLabel = computed(() => {
  // 主对话已选模型时展示名称，未选时给出操作提示
  return activeModel.value ? activeModel.value.name || activeModel.value.modelId : '未选择主对话模型'
})
// ===== 陪练对话 =====
const activeScenario = ref<Row | null>(null)
const roleplayInput = ref('')
const roleplayReplying = ref(false)
const roleplayMessages = ref<Array<{ role: 'assistant' | 'user'; content: string }>>([])
const roleplayResult = ref<Row | null>(null)

/** 打开陪练场景。 */
function openScenario(item: Row): void {
  activeScenario.value = item
  roleplayInput.value = ''
  roleplayResult.value = null
  const script = (item.script as Row | undefined) || {}
  const opening = String(script.opening || script.opener || '')
  roleplayMessages.value = opening ? [{ role: 'assistant', content: opening }] : []
}

/** 陪练回复输入框按键：回车发送，Shift+回车保留换行，输入法组合态不误触发送。 */
function onRoleplayKeydown(event: KeyboardEvent): void {
  // 非回车或按住 Shift 换行时交给浏览器默认行为
  if (event.key !== 'Enter' || event.shiftKey) return
  // 中文输入法选词回车不触发发送
  if (event.isComposing) return
  // 阻止默认换行
  event.preventDefault()
  // 复用发送逻辑
  void sendRoleplayMessage()
}

/** 发送陪练消息并获取 AI 回复。 */
async function sendRoleplayMessage(): Promise<void> {
  if (!activeScenario.value || !roleplayInput.value.trim() || roleplayReplying.value) return
  // 先确保主对话模型列表已加载，避免刚进页面时 activeModel 尚未同步
  try {
    // 加载/同步模型列表
    await loadModels()
  } catch (error) {
    // 模型列表加载失败时展示可读错误且保留输入内容
    errorText.value = errorMessage(error)
    return
  }
  // 取主对话当前模型 ID，未选则提示而不是回退云端额度
  const profileId = activeModel.value?.id || ''
  // 没选模型时保留输入内容并提示
  if (!profileId) {
    errorText.value = '请先在主对话选择模型后再使用 AI 陪练'
    return
  }
  const text = roleplayInput.value.trim()
  roleplayInput.value = ''
  roleplayMessages.value.push({ role: 'user', content: text })
  roleplayReplying.value = true
  try {
    // 传主对话当前选中的模型 ID，主进程按同一配置与计费渠道调用
    const res = await desktopApi.training.roleplayReply({
      scenarioId: String(activeScenario.value.id),
      transcript: roleplayMessages.value,
      profileId
    })
    roleplayMessages.value.push({ role: 'assistant', content: String(res.reply || '') })
  } catch (error) {
    errorText.value = errorMessage(error)
  } finally {
    roleplayReplying.value = false
  }
}

/** 提交陪练评分。 */
async function submitRoleplay(): Promise<void> {
  if (!activeScenario.value) return
  // 提前取场景 ID，避免异步回调中空值收窄失效
  const scenarioId = String(activeScenario.value.id)
  await runAction(async () => {
    // 评分同样跟随主对话当前模型，先确保模型列表已同步
    await loadModels()
    // 取当前主对话模型 ID
    const profileId = activeModel.value?.id || ''
    // 没选模型时给出明确提示
    if (!profileId) throw new Error('请先在主对话选择模型后再使用 AI 陪练评分')
    roleplayResult.value = await desktopApi.training.submitRoleplay({
      scenarioId,
      transcript: roleplayMessages.value,
      profileId
    })
  })
}

// ===== 考试作答流程 =====
/** 剩余时间毫秒。 */
const remainingMs = computed(() => {
  if (!activeDeadline.value) return 0
  return Math.max(0, activeDeadline.value.getTime() - nowTick.value)
})

/** 倒计时文本。 */
const countdownText = computed(() => {
  const total = Math.floor(remainingMs.value / 1000)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  return [hours, minutes, seconds].map((n) => String(n).padStart(2, '0')).join(':')
})

/** 当前题目。 */
const currentQuestion = computed(() => activeQuestions.value[currentQuestionIndex.value] || null)

/** 切换多选选项。 */
function toggleMultipleAnswer(questionId: string, key: string): void {
  const current = activeAnswers[questionId]
  const list = Array.isArray(current) ? [...(current as string[])] : []
  const index = list.indexOf(key)
  if (index >= 0) list.splice(index, 1)
  else list.push(key)
  activeAnswers[questionId] = list
}

/** 某题是否已作答。 */
function isAnswered(question: Row | null): boolean {
  if (!question) return false
  const value = activeAnswers[String(question.id)]
  if (Array.isArray(value)) return value.length > 0
  return value !== undefined && value !== null && String(value).trim() !== ''
}

/** 已作答题数。 */
const answeredCount = computed(() => activeQuestions.value.filter((q) => isAnswered(q)).length)

/** 开始/恢复考试。 */
async function startExam(exam: Row): Promise<void> {
  await runAction(async () => {
    const res = await desktopApi.training.startExam(String(exam.id))
    activeExam.value = res.exam as Row
    activeQuestions.value = (res.questions as Row[]) || []
    Object.keys(activeAnswers).forEach((key) => delete activeAnswers[key])
    const draft = (res.draft_answers as Record<string, unknown>) || {}
    Object.entries(draft).forEach(([key, value]) => {
      activeAnswers[key] = value
    })
    activeAttemptId.value = String(res.attempt_id)
    activeDeadline.value = res.deadline_at ? new Date(String(res.deadline_at)) : null
    focusViolations.value = Number(res.focus_violations || 0)
    focusEvents.value = []
    currentQuestionIndex.value = 0
    lastSavedAt.value = ''
    resultData.value = null
    lastExamMode = String((res.exam as Row)?.exam_mode || 'standard')
    nowTick.value = Date.now()
    startExamClock()
    if (lastExamMode === 'focus') attachFocusWatchers()
  })
}

/** 启动倒计时。 */
function startExamClock(): void {
  stopExamClock()
  examTimer = window.setInterval(() => {
    nowTick.value = Date.now()
    if (activeDeadline.value && Date.now() >= activeDeadline.value.getTime()) {
      void submitCurrentExam(true)
    }
  }, 1000)
}

/** 停止计时器。 */
function stopExamClock(): void {
  if (examTimer) {
    window.clearInterval(examTimer)
    examTimer = null
  }
}

/** 离开考试视图清理监听与计时器。 */
function cleanupExamSession(): void {
  stopExamClock()
  if (autosaveTimer) {
    window.clearTimeout(autosaveTimer)
    autosaveTimer = null
  }
  detachFocusWatchers()
  activeExam.value = null
  activeQuestions.value = []
  activeAttemptId.value = ''
  activeDeadline.value = null
  Object.keys(activeAnswers).forEach((key) => delete activeAnswers[key])
}

/** 专注模式切屏监听：页面隐藏。 */
function onVisibilityChange(): void {
  if (document.visibilityState === 'hidden' && activeExam.value) recordFocusViolation('visibility_hidden')
}

/** 专注模式切屏监听：窗口失焦。 */
function onWindowBlur(): void {
  if (activeExam.value) recordFocusViolation('window_blur')
}

/** 绑定专注模式监听。 */
function attachFocusWatchers(): void {
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('blur', onWindowBlur)
}

/** 解绑专注模式监听。 */
function detachFocusWatchers(): void {
  document.removeEventListener('visibilitychange', onVisibilityChange)
  window.removeEventListener('blur', onWindowBlur)
}

/** 记录一次切屏事件并立即保存上报，达到阈值强制交卷。 */
function recordFocusViolation(type: string): void {
  focusViolations.value += 1
  focusEvents.value.push({ type, at: new Date().toISOString() })
  const limit = Number((activeExam.value?.focus_violation_limit as number) || 3)
  if (focusViolations.value >= limit) {
    void submitCurrentExam(true)
    return
  }
  void saveDraft()
}

/** 跳转题目。 */
function goToQuestion(index: number): void {
  currentQuestionIndex.value = Math.max(0, Math.min(index, activeQuestions.value.length - 1))
}

/** 答案变化自动保存（防抖 1.5 秒）。 */
watch(
  () => [JSON.stringify(activeAnswers), currentQuestionIndex.value],
  () => {
    if (!activeExam.value) return
    if (autosaveTimer) window.clearTimeout(autosaveTimer)
    autosaveTimer = window.setTimeout(() => {
      void saveDraft()
    }, 1500)
  }
)

/** 组装作答数组。 */
function buildAnswerList(): Array<{ question_id: string; answer: unknown }> {
  return activeQuestions.value.map((q) => ({
    question_id: String(q.id),
    answer: activeAnswers[String(q.id)] ?? ''
  }))
}

/** 自动保存草稿。 */
async function saveDraft(): Promise<void> {
  if (!activeExam.value || !activeAttemptId.value || savingDraft.value) return
  savingDraft.value = true
  try {
    const res = await desktopApi.training.saveExamDraft({
      examId: String(activeExam.value.id),
      answers: buildAnswerList(),
      focusViolations: focusViolations.value,
      focusEvents: focusEvents.value.slice(-10)
    })
    if (res.submitted && res.result) {
      finishExamWithResult(res.result as Row)
      return
    }
    lastSavedAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false })
    if (res.focus_violations !== undefined) focusViolations.value = Number(res.focus_violations)
  } catch (error) {
    errorText.value = errorMessage(error)
  } finally {
    savingDraft.value = false
  }
}

/** 交卷（支持手动/超时/切屏强制自动交卷）。 */
async function submitCurrentExam(auto = false): Promise<void> {
  if (!activeExam.value || submittingExam.value) return
  if (!auto) {
    const unanswered = activeQuestions.value.length - answeredCount.value
    const tip = unanswered > 0 ? `还有 ${unanswered} 题未作答，确定交卷吗？交卷后只能提交一次。` : '确定交卷吗？交卷后只能提交一次。'
    if (!(await askConfirm({ title: '确认交卷', message: tip, confirmText: '确认交卷', danger: false }))) return
  }
  submittingExam.value = true
  try {
    const res = await desktopApi.training.submitExam({
      examId: String(activeExam.value.id),
      answers: buildAnswerList(),
      autoSubmitted: auto,
      focusViolations: focusViolations.value,
      focusEvents: focusEvents.value
    })
    finishExamWithResult(res)
  } catch (error) {
    errorText.value = errorMessage(error)
  } finally {
    submittingExam.value = false
  }
}

/** 交卷成功后：客观题立即展示成绩；含主观题后台评分，直接返回列表并提示关注消息中心。 */
function finishExamWithResult(res: Row): void {
  cleanupExamSession()
  // 后台阅卷或待复核：不再停留在成绩页等待轮询
  const status = String(res.status || 'graded')
  if (status === 'grading' || status === 'pending_review') {
    // 清空旧成绩详情，回到考试列表
    resultData.value = null
    activeTab.value = 'exams'
    // 明确告知交卷成功与后续通知方式
    noticeText.value = status === 'pending_review'
      ? '交卷成功，主观题已转人工复核，最终成绩出来后会在右上角消息中心通知你。'
      : '交卷成功，主观题将由 AI 在后台自动评分，成绩出来后会在右上角消息中心通知你，可先离开本页面。'
    // 刷新考试记录列表
    void loadExams()
    return
  }
  resultData.value = {
    attempt: {
      id: String(res.attempt_id),
      exam_id: String(res.exam_id),
      score: res.score,
      passed: res.passed,
      status: res.status,
      needs_manual_review: res.needs_manual_review,
      auto_submitted: res.auto_submitted
    },
    answers: res.answers || [],
    weak_points: []
  }
  activeTab.value = 'exams'
  void loadExams()
}

/** 查看历史答卷成绩。 */
async function viewAttempt(attempt: Row): Promise<void> {
  await runAction(async () => {
    resultData.value = await desktopApi.training.getAttempt(String(attempt.id))
  })
}

/** 关闭成绩详情。 */
function closeResult(): void {
  resultData.value = null
}

/** 把任意结构的答案/参考答案转成可读纯文本，避免出现 [object Object]。 */
function displayReference(value: unknown): string {
  // 空值
  if (value === null || value === undefined || value === '') return ''
  // 数组逐项递归合并
  if (Array.isArray(value)) return value.map((item) => displayReference(item)).filter(Boolean).join('；')
  // 对象优先读取标准字段
  if (typeof value === 'object') {
    // 转字典
    const obj = value as Row
    // 常见字段顺序
    for (const key of ['reference_answer', 'reference', 'standard_answer', 'answer', 'text', 'content', 'value']) {
      // 跳过空值
      if (obj[key] === null || obj[key] === undefined || obj[key] === '') continue
      // 递归解析字段并返回首个非空值
      const parsed = displayReference(obj[key])
      // 有内容直接返回
      if (parsed) return parsed
    }
    // 对象没有任何可读字段时给出中性提示
    return ''
  }
  // 标量转文本
  return String(value)
}

/** 展示答案可读文本。 */
function displayAnswer(value: unknown): string {
  // 空作答
  if (value === null || value === undefined || value === '') return '未作答'
  // 复用答案提取逻辑，空结果时给出中性提示
  return displayReference(value) || '见参考答案与评分要点'
}

/** 阶段 60：读取主观题评分要点文本。 */
function scoringPointText(point: Row): string {
  // 要点内容
  const text = String(point.point || point.text || point.name || '')
  // 权重数值（静态配置的权重，不是单题分值）
  const weight = Number(point.weight ?? 1)
  return weight > 0 ? `${text}（权重 ${weight}）` : text
}

/** 计算选项显示文本。 */
function optionText(opt: Row): string {
  return `${String(opt.key || '')}. ${String(opt.text || opt.label || '')}`
}

onMounted(() => {
  // 确保模型列表已加载，陪练页可直接展示当前主对话模型
  void loadModels()
  void loadCurrentTab()
})

onBeforeUnmount(() => {
  // 离开页面时清理考试计时器
  cleanupExamSession()
})
</script>

<template>
  <PageContainer class="ui-scope">
    <header class="training-head">
      <div>
        <h1>培训中心</h1>
        <p>按岗位学习课程、参加考试、复盘错题、开展 AI 陪练，并完成企业培训任务。</p>
      </div>
    </header>

    <div class="training-tabs" role="tablist">
      <button
        v-for="tab in tabs"
        :key="tab.key"
        type="button"
        class="tab-btn"
        :class="{ active: activeTab === tab.key }"
        @click="switchTab(tab.key)"
      >
        {{ tab.label }}
      </button>
    </div>

    <div v-if="errorText" class="training-alert error">{{ errorText }}</div>
    <div v-if="noticeText" class="training-alert ok">{{ noticeText }}</div>

    <!-- 学习概览 -->
    <section v-if="activeTab === 'overview'" class="panel">
      <div class="stat-grid" v-if="progress">
        <div class="stat-card"><span>课程完成进度</span><strong>{{ progress.lessons_completed }} / {{ progress.lessons_total }}</strong></div>
        <div class="stat-card"><span>考试通过</span><strong>{{ progress.attempts_passed }} / {{ progress.attempts_total }}</strong></div>
        <div class="stat-card"><span>错题数</span><strong>{{ progress.wrong_count }}</strong></div>
        <div class="stat-card"><span>待办任务</span><strong>{{ progress.assignments_open }}</strong></div>
        <div class="stat-card"><span>累计学时</span><strong>{{ progress.hours_total }}</strong></div>
        <div class="stat-card"><span>陪练平均分</span><strong>{{ progress.roleplay_avg_score }}</strong></div>
      </div>

      <div class="card">
        <h2>我的岗位</h2>
        <p class="muted">设置本人的培训岗位后，岗位范围考试与学习路径会自动匹配；管理员也可在管理端统一配置。</p>
        <div class="inline-form">
          <select class="native-select" :value="selectedPosition" @change="saveMyPosition(($event.target as HTMLSelectElement).value)">
            <option value="">未设置岗位</option>
            <option v-for="pos in positions" :key="String(pos.code)" :value="String(pos.code)">{{ String(pos.name) }}（{{ String(pos.code) }}）</option>
          </select>
          <span v-if="myPositionCodes.length" class="tag">已保存：{{ myPositionCodes.join('、') }}</span>
        </div>
      </div>

      <div class="card" v-if="learningPath">
        <h2>推荐学习路径（{{ String(learningPath.position_code || selectedPosition) }}）</h2>
        <p class="muted">预计学习时长 {{ learningPath.estimated_minutes }} 分钟</p>
        <div v-if="Array.isArray(learningPath.weak_points) && (learningPath.weak_points as Row[]).length" class="weak-list">
          <span v-for="wp in (learningPath.weak_points as Row[])" :key="String(wp.id)" class="tag warn">薄弱：{{ String(wp.title) }}（错 {{ String(wp.wrong_count) }} 次）</span>
        </div>
        <h3>推荐课程</h3>
        <ul class="simple-list">
          <li v-for="c in ((learningPath.courses as Row[]) || [])" :key="String(c.id)">
            {{ String(c.title) }} <span class="muted">（{{ String(c.lesson_count) }} 课时）</span>
          </li>
        </ul>
      </div>

      <div class="card" v-if="progress && Array.isArray(progress.certificates)">
        <h2>我的证书与学时</h2>
        <div v-if="(progress.certificates as Row[]).length === 0" class="muted">暂无证书，考试通过后自动发放。</div>
        <ul class="simple-list">
          <li v-for="cert in (progress.certificates as Row[])" :key="String(cert.id)">{{ String(cert.title) }} · {{ String(cert.hours) }} 学时</li>
        </ul>
      </div>
    </section>

    <!-- 课程学习 -->
    <section v-if="activeTab === 'courses'" class="panel">
      <div class="panel-head">
        <h2>课程学习</h2>
        <button type="button" class="btn" :disabled="loading || actionLoading" @click="loadCurrentTab">刷新</button>
      </div>
      <div class="card-grid">
        <article v-for="course in courses" :key="String(course.id)" class="card clickable" @click="openCourse(String(course.id))">
          <h3>{{ String(course.title) }}</h3>
          <p class="muted">{{ String(course.description || '') }}</p>
          <div class="progress-line">已完成 {{ String(course.completed_lessons) }} / {{ String(course.lesson_count) }} 课时</div>
        </article>
      </div>
      <div v-if="courseDetail" class="card">
        <div class="panel-head">
          <h2>{{ String(courseDetail.title) }}</h2>
          <button type="button" class="btn" @click="courseDetail = null">关闭</button>
        </div>
        <div v-for="lesson in ((courseDetail.lessons as Row[]) || [])" :key="String(lesson.id)" class="lesson-card">
          <div class="lesson-head">
            <h3>{{ String(lesson.title) }}</h3>
            <div class="lesson-actions">
              <span class="muted">{{ String(lesson.duration_minutes) }} 分钟</span>
              <button v-if="!lesson.completed" type="button" class="btn primary" :disabled="actionLoading" @click="completeLesson(String(lesson.id))">标记完成</button>
              <span v-else class="tag ok">已完成</span>
            </div>
          </div>
          <div class="markdown-content" v-html="renderMarkdown(String(lesson.content_md || ''))"></div>
        </div>
      </div>
    </section>

    <!-- 考试测验 -->
    <section v-if="activeTab === 'exams' && !resultData" class="panel">
      <div class="panel-head">
        <h2>考试测验</h2>
        <button type="button" class="btn" :disabled="actionLoading" @click="loadCurrentTab">刷新</button>
      </div>
      <div class="muted exam-tip">
        普通测验可查阅资料；专注模式考试会进入独立答题界面、隐藏侧边栏与主对话、限制复制粘贴，切屏或离开窗口会记录并上报，超过阈值自动交卷。请独立完成。
      </div>
      <div class="card-grid">
        <article v-for="exam in exams" :key="String(exam.id)" class="card">
          <h3>{{ String(exam.title) }}</h3>
          <p class="muted">{{ String(exam.description || '') }}</p>
          <div class="tag-row">
            <span class="tag">{{ String(exam.question_count) }} 题</span>
            <span class="tag">{{ String(exam.duration_minutes) }} 分钟</span>
            <span class="tag">及格 {{ String(exam.pass_score) }} 分</span>
            <span class="tag" :class="exam.exam_mode === 'focus' ? 'warn' : ''">{{ exam.exam_mode === 'focus' ? '专注模式' : '普通测验' }}</span>
            <span class="tag" :class="String(exam.window_state)">{{ WINDOW_LABELS[String(exam.window_state)] || String(exam.window_state) }}</span>
            <span class="tag">{{ Number(exam.max_attempts || 0) > 0 ? `已考 ${exam.attempts_used}/${exam.max_attempts} 次` : `已考 ${exam.attempts_used} 次` }}</span>
            <span v-if="exam.start_at" class="tag">开考：{{ formatTime(exam.start_at) }}</span>
            <span v-if="exam.end_at" class="tag">截止：{{ formatTime(exam.end_at) }}</span>
          </div>
          <div class="card-actions">
            <button
              type="button"
              class="btn primary"
              :disabled="actionLoading || String(exam.window_state) !== 'open' || (Number(exam.max_attempts || 0) > 0 && Number(exam.attempts_used) >= Number(exam.max_attempts))"
              @click="startExam(exam)"
            >
              {{ String(exam.window_state) !== 'open' ? (String(exam.window_state) === 'upcoming' ? '未到开考时间' : '已截止') : '开始考试' }}
            </button>
          </div>
        </article>
      </div>
      <div v-if="exams.length === 0" class="empty-box">暂无分配给您的考试。</div>

      <div class="card" style="margin-top: 16px">
        <h2>我的考试记录</h2>
        <div v-if="attempts.length === 0" class="muted">暂无考试记录。</div>
        <table v-else class="data-table">
          <thead>
            <tr><th>试卷</th><th>状态</th><th>分数</th><th>是否通过</th><th>提交时间</th><th>操作</th></tr>
          </thead>
          <tbody>
            <tr v-for="item in attempts" :key="String(item.id)">
              <td>{{ String(item.exam_title || item.exam_id) }}</td>
              <td><span class="tag" :class="String(item.status)">{{ ATTEMPT_STATUS_LABELS[String(item.status)] || String(item.status) }}</span></td>
              <td>{{ item.status === 'in_progress' ? '-' : String(item.score) }}</td>
              <td>{{ item.status === 'graded' ? (item.passed ? '通过' : '未通过') : '-' }}</td>
              <td>{{ formatTime(item.submitted_at) }}</td>
              <td><button type="button" class="btn" @click="viewAttempt(item)">查看成绩</button></td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 成绩详情 -->
    <section v-if="activeTab === 'exams' && resultData" class="panel">
      <div class="panel-head">
        <h2>考试成绩</h2>
        <button type="button" class="btn" @click="closeResult">返回考试列表</button>
      </div>
      <div class="card result-summary">
        <div>
          <span class="muted">{{ String((resultData.attempt as Row).exam_title || '') }}</span>
          <h2 v-if="(resultData.attempt as Row).status === 'grading'">正在后台阅卷…</h2>
          <h2 v-else>{{ String((resultData.attempt as Row).score) }} 分</h2>
        </div>
        <div class="tag-row">
          <span class="tag" :class="String((resultData.attempt as Row).status)">{{ ATTEMPT_STATUS_LABELS[String((resultData.attempt as Row).status)] || String((resultData.attempt as Row).status) }}</span>
          <span v-if="(resultData.attempt as Row).status === 'graded'" class="tag" :class="(resultData.attempt as Row).passed ? 'ok' : 'danger'">
            {{ (resultData.attempt as Row).passed ? '已通过' : '未通过' }}
          </span>
          <span v-if="(resultData.attempt as Row).auto_submitted" class="tag warn">自动交卷</span>
          <span v-if="Number((resultData.attempt as Row).focus_violations || 0) > 0" class="tag warn">切屏 {{ String((resultData.attempt as Row).focus_violations) }} 次</span>
        </div>
        <p v-if="(resultData.attempt as Row).status === 'grading'" class="muted">
          答卷已提交成功，客观题与主观题正在后台自动阅卷。你可以先离开本页面，成绩出来后会在右上角消息中心通知你。
        </p>
        <p v-if="(resultData.attempt as Row).status === 'pending_review'" class="muted">
          主观题 AI 低置信度或接近及格线，已转管理员人工复核。页面会自动刷新最新结果，复核完成前暂不发放证书。
        </p>
      </div>

      <div v-if="Array.isArray(resultData.weak_points) && (resultData.weak_points as Row[]).length" class="card">
        <h2>薄弱知识点</h2>
        <div class="weak-list">
          <span v-for="wp in (resultData.weak_points as Row[])" :key="String(wp.id)" class="tag warn">{{ String(wp.title) }}（错 {{ String(wp.wrong_count) }} 次）</span>
        </div>
      </div>

      <div v-for="(ans, idx) in ((resultData.answers as Row[]) || [])" :key="String(ans.question_id)" class="card answer-card">
        <div class="answer-head">
          <h3>第 {{ idx + 1 }} 题 · {{ TYPE_LABELS[String(ans.question_type)] || String(ans.question_type) }}</h3>
          <div class="tag-row">
            <span class="tag" :class="ans.correct ? 'ok' : 'danger'">{{ ans.correct ? '正确' : '错误' }}</span>
            <span class="tag">{{ Number(ans.score).toFixed(1) }} / {{ Number(ans.max_score).toFixed(1) }} 分</span>
            <span class="tag">{{ GRADING_LABELS[String(ans.grading_method)] || String(ans.grading_method) }}</span>
            <span v-if="ans.needs_manual_review" class="tag warn">待人工复核</span>
          </div>
        </div>
        <p class="question-stem">{{ String(ans.stem || '') }}</p>
        <div v-if="Array.isArray(ans.options) && (ans.options as Row[]).length" class="option-list">
          <div v-for="opt in (ans.options as Row[])" :key="String(opt.key)" class="option-line">{{ optionText(opt) }}</div>
        </div>
        <div class="answer-lines">
          <p><strong>你的作答：</strong>{{ displayAnswer(ans.answer) }}</p>
          <p v-if="ans.question_type === 'concept' || ans.question_type === 'essay' || ans.question_type === 'report_fix'"><strong>参考答案：</strong>{{ displayReference(ans.reference_answer || ans.standard_answer) || '未配置参考答案' }}</p>
          <p v-else><strong>正确答案：</strong>{{ displayAnswer(ans.standard_answer) }}</p>
          <div v-if="Array.isArray(ans.scoring_points) && (ans.scoring_points as Row[]).length" class="scoring-points">
            <strong>评分要点：</strong>
            <ul>
              <li v-for="(pt, pidx) in (ans.scoring_points as Row[])" :key="pidx">{{ scoringPointText(pt) }}</li>
            </ul>
          </div>
          <p v-if="ans.explanation"><strong>解析：</strong>{{ String(ans.explanation) }}</p>
          <p v-if="ans.feedback"><strong>评分反馈：</strong>{{ String(ans.feedback) }}</p>
        </div>
      </div>
    </section>

    <!-- 错题本 -->
    <section v-if="activeTab === 'wrong'" class="panel">
      <div class="panel-head">
        <h2>错题本</h2>
        <button type="button" class="btn" :disabled="actionLoading" @click="loadCurrentTab">刷新</button>
      </div>
      <div v-if="wrongQuestions.length === 0" class="empty-box">暂无错题，继续加油。</div>
      <div v-for="(item, idx) in wrongQuestions" :key="String(item.question_id)" class="card answer-card">
        <div class="answer-head">
          <h3>错题 {{ idx + 1 }} · {{ TYPE_LABELS[String(item.type)] || String(item.type) }} · 错 {{ String(item.wrong_count) }} 次</h3>
        </div>
        <p class="question-stem">{{ String(item.stem) }}</p>
        <div v-if="Array.isArray(item.options) && (item.options as Row[]).length" class="option-list">
          <div v-for="opt in (item.options as Row[])" :key="String(opt.key)" class="option-line">{{ optionText(opt) }}</div>
        </div>
        <div class="answer-lines">
          <p><strong>正确答案：</strong>{{ displayAnswer(item.answer) }}</p>
          <p v-if="item.explanation"><strong>解析：</strong>{{ String(item.explanation) }}</p>
          <p v-if="item.last_feedback"><strong>上次反馈：</strong>{{ String(item.last_feedback) }}</p>
        </div>
      </div>
    </section>

    <!-- AI 陪练 -->
    <section v-if="activeTab === 'roleplay'" class="panel">
      <div class="panel-head">
        <h2>AI 陪练</h2>
        <button type="button" class="btn" :disabled="actionLoading" @click="loadCurrentTab">刷新</button>
      </div>
      <div class="card-grid">
        <article v-for="item in scenarios" :key="String(item.id)" class="card clickable" @click="openScenario(item)">
          <h3>{{ String(item.title) }}</h3>
          <p class="muted">AI 扮演：{{ String(item.role) }} · 你扮演：{{ String(item.customer_role) }}</p>
          <p class="muted">{{ String(item.background) }}</p>
        </article>
      </div>
      <p class="muted">AI 陪练模型跟随主对话当前模型：{{ roleplayModelLabel }}</p>
      <div v-if="activeScenario" class="card">
        <div class="panel-head">
          <h2>{{ String(activeScenario.title) }}</h2>
          <button type="button" class="btn" @click="activeScenario = null; roleplayMessages = []; roleplayResult = null">关闭</button>
        </div>
        <p class="muted">AI 扮演「{{ String(activeScenario.role) }}」，你扮演「{{ String(activeScenario.customer_role) }}」。{{ String(activeScenario.background) }}</p>
        <div class="chat-box">
          <div v-for="(msg, idx) in roleplayMessages" :key="idx" class="chat-line" :class="msg.role">
            <strong>{{ msg.role === 'assistant' ? String(activeScenario.role) : String(activeScenario.customer_role) }}：</strong>{{ msg.content }}
          </div>
        </div>
        <div class="inline-form">
          <textarea v-model="roleplayInput" class="native-textarea" rows="2" placeholder="输入你的回复，回车发送，Shift+回车换行…" @keydown="onRoleplayKeydown"></textarea>
          <button type="button" class="btn primary" :disabled="roleplayReplying" @click="sendRoleplayMessage">{{ roleplayReplying ? '回复中…' : '发送' }}</button>
          <button type="button" class="btn" :disabled="actionLoading || roleplayMessages.length === 0" @click="submitRoleplay">结束并评分</button>
        </div>
        <div v-if="roleplayResult" class="training-alert ok">
          得分 {{ String(roleplayResult.score) }}，{{ roleplayResult.passed ? '通过' : '未通过' }}。{{ String(roleplayResult.feedback || '') }}
        </div>
      </div>
    </section>

    <!-- 培训任务 -->
    <section v-if="activeTab === 'assignments'" class="panel">
      <div class="panel-head">
        <h2>我的培训任务</h2>
        <button type="button" class="btn" :disabled="actionLoading" @click="loadCurrentTab">刷新</button>
      </div>
      <div v-if="assignments.length === 0" class="empty-box">暂无培训任务。</div>
      <div v-for="item in assignments" :key="String(item.id)" class="card">
        <div class="panel-head">
          <h3>{{ String(item.title) }}</h3>
          <span class="tag" :class="String(item.status)">{{ ASSIGNMENT_LABELS[String(item.status)] || String(item.status) }}</span>
        </div>
        <p class="muted">截止时间：{{ formatTime(item.due_at) }}</p>
        <div class="tag-row">
          <span v-if="Array.isArray(item.knowledge_point_ids) && (item.knowledge_point_ids as string[]).length" class="tag">知识点：{{ (item.knowledge_point_ids as string[]).map(kpTitle).join('、') }}</span>
          <span v-if="Array.isArray(item.course_ids) && (item.course_ids as string[]).length" class="tag">课程 {{ (item.course_ids as string[]).length }} 门</span>
          <span v-if="Array.isArray(item.question_ids) && (item.question_ids as string[]).length" class="tag">题目 {{ (item.question_ids as string[]).length }} 道</span>
          <span v-if="Array.isArray(item.scenario_ids) && (item.scenario_ids as string[]).length" class="tag">陪练 {{ (item.scenario_ids as string[]).length }} 个</span>
        </div>
        <div class="card-actions">
          <button v-if="String(item.status) === 'open'" type="button" class="btn primary" :disabled="actionLoading" @click="startAssignment(item)">开始任务</button>
          <button v-if="String(item.status) === 'in_progress'" type="button" class="btn" :disabled="actionLoading" @click="switchTab('courses')">去学习课程</button>
        </div>
      </div>
    </section>

    <!-- 阶段 58：独立考试作答视图（覆盖整个应用，专注模式隐藏侧栏与主对话） -->
    <div
      v-if="activeExam"
      class="exam-overlay"
      @copy.prevent
      @cut.prevent
      @paste.prevent
      @contextmenu.prevent
    >
      <header class="exam-topbar">
        <div>
          <strong>{{ String(activeExam.title) }}</strong>
          <span class="tag" :class="activeExam.exam_mode === 'focus' ? 'warn' : ''">{{ activeExam.exam_mode === 'focus' ? '专注模式' : '普通测验' }}</span>
        </div>
        <div class="exam-timer" :class="{ danger: remainingMs < 300000 }">剩余时间 {{ countdownText }}</div>
        <div class="exam-top-actions">
          <span v-if="activeExam.exam_mode === 'focus'" class="tag warn">切屏 {{ focusViolations }} / {{ Number(activeExam.focus_violation_limit || 3) }} 次</span>
          <span class="muted">{{ savingDraft ? '保存中…' : lastSavedAt ? `已自动保存 ${lastSavedAt}` : '自动保存已开启' }}</span>
          <button type="button" class="btn primary" :disabled="submittingExam" @click="submitCurrentExam(false)">{{ submittingExam ? '交卷中…' : '交卷' }}</button>
        </div>
      </header>
      <div v-if="activeExam.exam_mode === 'focus'" class="focus-banner">
        专注模式：已隐藏侧边栏与主对话入口，禁止复制粘贴；切屏/窗口失焦会被记录并上报，超过 {{ String(activeExam.focus_violation_limit) }} 次将自动交卷。
      </div>
      <main class="exam-body">
        <aside class="exam-card-panel">
          <h3>答题卡</h3>
          <div class="answer-card-grid">
            <button
              v-for="(q, idx) in activeQuestions"
              :key="String(q.id)"
              type="button"
              class="answer-card-btn"
              :class="{ active: idx === currentQuestionIndex, answered: isAnswered(q) }"
              @click="goToQuestion(idx)"
            >
              {{ idx + 1 }}
            </button>
          </div>
          <p class="muted">已答 {{ answeredCount }} / {{ activeQuestions.length }} 题</p>
          <p class="muted">本场共 {{ activeQuestions.length }} 题，满分 100 分，及格 {{ String(activeExam.pass_score) }} 分。</p>
        </aside>
        <section class="exam-question-panel" v-if="currentQuestion">
          <div class="question-meta">
            <span class="tag">第 {{ currentQuestionIndex + 1 }} / {{ activeQuestions.length }} 题</span>
            <span class="tag">{{ TYPE_LABELS[String(currentQuestion.type)] || String(currentQuestion.type) }}</span>
            <span class="tag">分值 {{ Number(currentQuestion.score || 0).toFixed(1) }}</span>
            <span v-if="currentQuestion.type === 'multiple'" class="tag warn">多选题，少选/多选均不得分</span>
          </div>
          <h2 class="exam-stem">{{ String(currentQuestion.stem) }}</h2>

          <div v-if="currentQuestion.type === 'single' || currentQuestion.type === 'judge'" class="choice-list">
            <label v-for="opt in ((currentQuestion.options as Row[]) || [])" :key="String(opt.key)" class="choice-item" :class="{ selected: activeAnswers[String(currentQuestion.id)] === String(opt.key) }">
              <input v-model="activeAnswers[String(currentQuestion.id)]" type="radio" :value="String(opt.key)" />
              <span>{{ optionText(opt) }}</span>
            </label>
          </div>
          <div v-else-if="currentQuestion.type === 'multiple'" class="choice-list">
            <label
              v-for="opt in ((currentQuestion.options as Row[]) || [])"
              :key="String(opt.key)"
              class="choice-item"
              :class="{ selected: Array.isArray(activeAnswers[String(currentQuestion.id)]) && (activeAnswers[String(currentQuestion.id)] as string[]).includes(String(opt.key)) }"
            >
              <input
                type="checkbox"
                :checked="Array.isArray(activeAnswers[String(currentQuestion.id)]) && (activeAnswers[String(currentQuestion.id)] as string[]).includes(String(opt.key))"
                @change="toggleMultipleAnswer(String(currentQuestion.id), String(opt.key))"
              />
              <span>{{ optionText(opt) }}</span>
            </label>
          </div>
          <div v-else class="subjective-box">
            <textarea
              class="native-textarea"
              rows="8"
              placeholder="请输入你的作答，概念题/问答题将按评分要点由 AI 评分，请尽量写出完整要点…"
              :value="String(activeAnswers[String(currentQuestion.id)] || '')"
              @input="activeAnswers[String(currentQuestion.id)] = ($event.target as HTMLTextAreaElement).value"
            ></textarea>
          </div>

          <div class="exam-nav">
            <button type="button" class="btn" :disabled="currentQuestionIndex === 0" @click="goToQuestion(currentQuestionIndex - 1)">上一题</button>
            <button type="button" class="btn" :disabled="currentQuestionIndex >= activeQuestions.length - 1" @click="goToQuestion(currentQuestionIndex + 1)">下一题</button>
            <button type="button" class="btn primary" :disabled="submittingExam" @click="submitCurrentExam(false)">交卷</button>
          </div>
        </section>
      </main>
    </div>
  </PageContainer>
</template>

<style scoped>
.training-head h1 {
  margin: 0 0 6px;
  font-size: 22px;
}
.training-head p {
  margin: 0 0 14px;
  color: var(--text-secondary);
  font-size: 13px;
}
.training-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 14px;
}
.tab-btn {
  border: 1px solid var(--border);
  background: var(--panel-bg);
  border-radius: 999px;
  padding: 6px 14px;
  cursor: pointer;
  font-size: 13px;
}
.tab-btn.active {
  border-color: var(--text-primary);
  background: var(--bg-surface);
  color: var(--text-primary);
}
.training-alert {
  padding: 10px 12px;
  border-radius: 8px;
  margin-bottom: 12px;
  font-size: 13px;
}
.training-alert.error {
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  color: var(--danger);
}
.training-alert.ok {
  background: color-mix(in srgb, var(--ok) 12%, transparent);
  color: var(--ok);
}
.panel-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}
.panel-head h2,
.panel-head h3 {
  margin: 0;
}
.stat-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px;
  margin-bottom: 12px;
}
.stat-card {
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 12px;
  background: var(--panel-bg);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.stat-card span {
  color: var(--text-secondary);
  font-size: 12px;
}
.stat-card strong {
  font-size: 20px;
}
.card {
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 14px;
  background: var(--panel-bg);
  margin-bottom: 12px;
}
.card.clickable {
  cursor: pointer;
}
.card.clickable:hover {
  border-color: var(--border-strong);
}
.card h2 {
  margin: 0 0 8px;
  font-size: 16px;
}
.card h3 {
  margin: 0 0 6px;
  font-size: 15px;
}
.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 12px;
  margin-bottom: 12px;
}
.card-grid .card {
  margin-bottom: 0;
}
.inline-form {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  margin-top: 8px;
}
.inline-form .native-textarea {
  flex: 1 1 320px;
}
.weak-list,
.tag-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  margin: 6px 0;
}
.tag {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: 12px;
}
.tag.ok,
.tag.graded,
.tag.passed,
.tag.open,
.tag.published {
  background: color-mix(in srgb, var(--ok) 12%, transparent);
  color: var(--ok);
}
.tag.warn,
.tag.pending_review,
.tag.in_progress,
.tag.upcoming,
.tag.draft {
  background: var(--panel-bg)beb;
  color: var(--warn);
}
.tag.danger,
.tag.failed,
.tag.closed,
.tag.overdue {
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  color: var(--danger);
}
.progress-line {
  font-size: 13px;
  color: var(--text-primary);
}
.lesson-card {
  border-top: 1px solid var(--bg-surface);
  padding-top: 12px;
  margin-top: 12px;
}
.lesson-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-bottom: 8px;
}
.lesson-actions {
  display: flex;
  gap: 8px;
  align-items: center;
}
.markdown-content {
  font-size: 14px;
  line-height: 1.75;
  color: var(--text-secondary);
}
.exam-tip {
  font-size: 12px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 12px;
  line-height: 1.6;
}
.card-actions {
  margin-top: 10px;
  display: flex;
  gap: 8px;
}
.empty-box {
  border: 1px dashed var(--border-strong);
  border-radius: 10px;
  padding: 28px;
  text-align: center;
  color: var(--text-secondary);
  font-size: 13px;
}
.data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.data-table th,
.data-table td {
  border-bottom: 1px solid var(--bg-surface);
  padding: 8px 6px;
  text-align: left;
}
.result-summary {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 12px;
  align-items: center;
}
.result-summary h2 {
  margin: 4px 0 0;
  font-size: 30px;
}
.answer-card {
  margin-bottom: 10px;
}
.answer-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 8px;
  align-items: center;
}
.question-stem {
  font-size: 15px;
  font-weight: 600;
  margin: 8px 0;
  line-height: 1.6;
}
.option-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 8px;
}
.option-line {
  font-size: 13px;
  color: var(--text-secondary);
}
.answer-lines p {
  margin: 4px 0;
  font-size: 13px;
  line-height: 1.6;
}
.chat-box {
  max-height: 320px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px;
  margin: 10px 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.chat-line {
  font-size: 13px;
  line-height: 1.6;
}
.chat-line.assistant {
  color: var(--text-primary);
}
.chat-line.user {
  color: var(--text-primary);
}
.simple-list {
  margin: 6px 0;
  padding-left: 20px;
  font-size: 13px;
  line-height: 1.7;
}
.exam-overlay {
  position: fixed;
  inset: 0;
  z-index: 200;
  background: var(--bg-surface);
  display: flex;
  flex-direction: column;
}
.exam-topbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  padding: 12px 20px;
  background: var(--panel-bg);
  border-bottom: 1px solid var(--border);
}
.exam-timer {
  font-size: 18px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--text-primary);
}
.exam-timer.danger {
  color: var(--danger);
}
.exam-top-actions {
  display: flex;
  gap: 10px;
  align-items: center;
}
.focus-banner {
  background: var(--panel-bg)beb;
  color: var(--warn);
  font-size: 12px;
  padding: 8px 20px;
  border-bottom: 1px solid color-mix(in srgb, var(--warn) 40%, transparent);
}
.exam-body {
  flex: 1;
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr);
  gap: 16px;
  padding: 20px;
  overflow: auto;
}
.exam-card-panel {
  background: var(--panel-bg);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 14px;
  height: fit-content;
  position: sticky;
  top: 0;
}
.answer-card-grid {
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  gap: 6px;
  margin: 10px 0;
}
.answer-card-btn {
  border: 1px solid var(--border-strong);
  background: var(--panel-bg);
  border-radius: 6px;
  padding: 6px 0;
  cursor: pointer;
  font-size: 12px;
}
.answer-card-btn.answered {
  background: var(--bg-surface);
  border-color: var(--border-strong);
}
.answer-card-btn.active {
  border-color: var(--text-primary);
  box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.2);
}
.exam-question-panel {
  background: var(--panel-bg);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 20px;
  max-width: 960px;
}
.question-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}
.exam-stem {
  font-size: 17px;
  line-height: 1.7;
  margin: 0 0 16px;
}
.choice-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.choice-item {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  cursor: pointer;
  font-size: 14px;
  line-height: 1.6;
}
.choice-item.selected {
  border-color: var(--text-primary);
  background: var(--bg-surface);
}
.subjective-box .native-textarea {
  width: 100%;
  box-sizing: border-box;
}
.exam-nav {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}
@media (max-width: 800px) {
  .exam-body {
    grid-template-columns: 1fr;
  }
  .exam-card-panel {
    position: static;
  }
}
</style>