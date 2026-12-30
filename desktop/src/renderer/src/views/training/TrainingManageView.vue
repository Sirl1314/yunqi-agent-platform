<script setup lang="ts">
/**
 * 阶段 58：培训管理端（仅具备 training.manage / training.review 权限的管理员可见）。
 * 覆盖团队概览、课程管理、题库管理、试卷与考试管理、主观题复核、培训任务、员工岗位，以及报告质检与知识检索调试工具。
 */
import { computed, nextTick, onMounted, ref } from 'vue'
import PageContainer from '../../components/layout/PageContainer.vue'
import { desktopApi } from '../../api'
import { askConfirm } from '../../composables/confirm'
import { useAuthStore } from '../../stores/auth'

type Row = Record<string, unknown>
type TabKey =
  | 'dashboard'
  | 'courses'
  | 'questions'
  | 'exams'
  | 'reviews'
  | 'assignments'
  | 'scenarios'
  | 'catalog'
  | 'users'
  | 'workflow'
  | 'knowledge'

const authStore = useAuthStore()
// 是否有培训管理/审核权限（接口仍由云端强校验）
const canManage = computed(
  () => authStore.hasPermission('training.manage') || authStore.hasPermission('training.review') || authStore.isAdmin
)
// 阶段 61：写操作权限与云端 training.manage 保持一致，仅审核权限角色不展示写按钮，避免点击 403
const canWrite = computed(() => authStore.hasPermission('training.manage') || authStore.isAdmin)

const tabs: Array<{ key: TabKey; label: string }> = [
  { key: 'dashboard', label: '团队概览' },
  { key: 'courses', label: '课程管理' },
  { key: 'questions', label: '题库管理' },
  { key: 'exams', label: '试卷与考试管理' },
  { key: 'reviews', label: '主观题复核' },
  { key: 'assignments', label: '培训任务' },
  // 阶段 61：陪练场景与岗位知识点目录管理
  { key: 'scenarios', label: '陪练场景' },
  { key: 'catalog', label: '岗位与知识点' },
  { key: 'users', label: '员工岗位' },
  { key: 'workflow', label: '报告质检工作台' },
  { key: 'knowledge', label: '知识检索测试台' }
]
const activeTab = ref<TabKey>('dashboard')
const actionLoading = ref(false)
const errorText = ref('')
const noticeText = ref('')

// 中文标签映射
/** 阶段 60：把答案对象转成可读文本，禁止管理端直接展示原始 JSON 或 [object Object]。 */
function readableAnswer(value: unknown): string {
  // 空值处理
  if (value === null || value === undefined || value === '') return '未作答'
  // 数组递归拼接
  if (Array.isArray(value)) return value.map((item) => readableAnswer(item)).filter((text) => text && text !== '未作答').join('；') || '未作答'
  // 对象优先取结构化字段
  if (typeof value === 'object') {
    // 转字典读取
    const obj = value as Row
    // 按常见答案字段顺序递归提取
    for (const key of ['reference_answer', 'reference', 'standard_answer', 'answer', 'text', 'content', 'value']) {
      // 跳过空字段
      if (obj[key] === null || obj[key] === undefined || obj[key] === '') continue
      // 递归解析字段
      const parsed = readableAnswer(obj[key])
      // 返回首个有效文本
      if (parsed && parsed !== '未作答') return parsed
    }
    // 无可用字段时返回中性提示
    return '见参考答案与评分要点'
  }
  // 标量字符串化
  return String(value)
}

/** 阶段 60：格式化主观题评分要点。 */
function pointLabel(value: unknown): string {
  // 支持对象或字符串要点
  if (value && typeof value === 'object') {
    // 转字典
    const obj = value as Row
    // 取要点与权重
    const text = String(obj.point || obj.text || obj.name || '')
    // 权重
    const weight = Number(obj.weight ?? 1)
    // 权重展示
    return weight > 0 ? `${text}（权重 ${weight}）` : text
  }
  // 标量直接转字符串
  return String(value)
}

const TYPE_LABELS: Record<string, string> = {
  single: '单选题',
  multiple: '多选题',
  judge: '判断题',
  concept: '概念题',
  essay: '问答题',
  case: '案例分析题',
  report_fix: '报告改错题'
}
const STATUS_LABELS: Record<string, string> = { draft: '草稿', published: '已发布', archived: '已归档' }
const QUESTION_STATUS_LABELS: Record<string, string> = { draft: '待审核', approved: '已通过', expired: '已停用' }
const ATTEMPT_LABELS: Record<string, string> = {
  in_progress: '作答中',
  grading: 'AI 阅卷中',
  pending_review: '待人工复核',
  graded: '已出分'
}
// 培训任务状态中文标签
const ASSIGNMENT_STATUS_LABELS: Record<string, string> = {
  open: '待开始',
  in_progress: '进行中',
  passed: '已完成',
  overdue: '已逾期'
}
// 培训任务来源中文标签
const ASSIGNMENT_SOURCE_LABELS: Record<string, string> = {
  manual: '手动指派',
  exam_failed: '考试未通过补学',
  report_review: '报告质检',
  policy_update: '政策更新'
}
// 判分方式中文标签
const GRADING_METHOD_LABELS: Record<string, string> = {
  rule: '规则判分',
  ai: 'AI 评分',
  fallback: '降级评分',
  manual: '人工复核',
  manual_pending: '待人工复核'
}
// 报告质检状态中文标签
const WORKFLOW_STATUS_LABELS: Record<string, string> = {
  running: '进行中',
  completed: '已完成',
  failed: '失败',
  pending: '待处理',
  waiting_review: '待复核',
  waiting: '待复核',
  waiting_approval: '待人工复核',
  approved: '已通过',
  passed: '已通过',
  rejected: '已退回',
  training_assigned: '已触发培训'
}
// 质检问题严重级别中文标签
const SEVERITY_LABELS: Record<string, string> = {
  high: '高风险',
  medium: '中风险',
  low: '低风险'
}
const JOB_TYPES = ['single', 'multiple', 'judge', 'concept', 'essay', 'case', 'report_fix']

// 公共基础数据
const overview = ref<Row | null>(null)
const positions = ref<Row[]>([])
const knowledgePoints = ref<Row[]>([])
const users = ref<Row[]>([])
const allUsers = ref<Row[]>([])
const scenarios = ref<Row[]>([])

// 概览/答卷
const recentAttempts = ref<Row[]>([])
const activeAttemptDetail = ref<Row | null>(null)

// 课程管理
const courses = ref<Row[]>([])
const courseDetail = ref<Row | null>(null)
const newCourse = ref({ title: '', code: '', description: '', status: 'published', lessonTitle: '', lessonContent: '' })
const newLesson = ref({ title: '', content_md: '', duration_minutes: 15 })
const editingLesson = ref<Row | null>(null)
const editingLessonForm = ref({ title: '', content_md: '', duration_minutes: 15 })

// 题库管理
const questions = ref<Row[]>([])
const questionFilter = ref({ status: '', type: '' })
const showQuestionForm = ref(false)
const editingQuestionId = ref('')
const questionForm = ref({
  type: 'single',
  stem: '',
  optionsText: 'A|选项一\nB|选项二',
  answerText: 'A',
  rubricText: '{"reference_answer":"","points":[{"point":"","weight":1}],"keywords":[]}',
  explanation: '',
  difficulty: 1,
  kpCodes: ''
})

// 试卷管理
const exams = ref<Row[]>([])
const showExamForm = ref(false)
const editingExamId = ref('')
const examBuildMode = ref<'manual' | 'blueprint'>('manual')
const examForm = ref({
  title: '',
  description: '',
  pass_score: 60,
  duration_minutes: 30,
  status: 'published',
  exam_mode: 'standard',
  shuffle_questions: false,
  shuffle_options: false,
  start_at: '',
  end_at: '',
  max_attempts: 0,
  scope_type: 'all',
  focus_violation_limit: 3,
  blueprint_count: 5
})
const selectedQuestionIds = ref<string[]>([])
const blueprintCounts = ref<Record<string, number>>({})
const selectedTargetUserIds = ref<string[]>([])
const selectedTargetPositions = ref<string[]>([])

// 主观题复核
const pendingReviews = ref<Row[]>([])
const reviewForms = ref<Record<string, { score: number; note: string }>>({})

// 培训任务
const assignments = ref<Row[]>([])
const newAssignment = ref({
  user_id: '',
  title: '专项学习任务',
  due_days: 7,
  course_ids: [] as string[],
  question_ids: [] as string[],
  scenario_ids: [] as string[]
})

// 员工岗位
const userPositionDrafts = ref<Record<string, string[]>>({})

// ===== 阶段 61：陪练场景与岗位/知识点管理 =====
// 管理端场景列表（含草稿与归档）
const manageScenarios = ref<Row[]>([])
// 可关联的知识库文档列表（企业库 + 平台公共库）
const libraryDocuments = ref<Row[]>([])
// 知识点编辑表单：id 为空表示新增
const kpForm = ref({
  id: '',
  code: '',
  title: '',
  description: '',
  space: 'training',
  sourceDocumentIds: [] as string[]
})
// 知识点表单是否展开
const showKpForm = ref(false)
// 岗位编辑表单：id 为空表示新增
const posForm = ref({
  id: '',
  code: '',
  name: '',
  description: '',
  points: [] as Array<{ knowledgePointId: string; requiredLevel: number }>
})
// 岗位表单是否展开
const showPosForm = ref(false)
// 陪练场景编辑表单：id 为空表示新增
const scenarioForm = ref({
  id: '',
  code: '',
  title: '',
  role: '',
  customerRole: '',
  background: '',
  opening: '',
  turns: 4,
  status: 'draft',
  knowledgePointIds: [] as string[],
  criteria: [] as Array<{ id: string; name: string; weight: number; description: string; keywords: string }>
})
// 陪练场景表单是否展开
const showScenarioForm = ref(false)
// 知识点空间中文标签（未知值回退原值）
const SPACE_LABELS: Record<string, string> = {
  training: '培训',
  policy: '法规政策',
  standard: '规范标准',
  manual: '内部业务',
  case: '案例'
}
// 岗位知识点要求等级中文标签
const LEVEL_LABELS: Record<number, string> = { 1: '了解', 2: '掌握', 3: '精通' }
// 陪练场景状态中文标签（沿用 STATUS_LABELS 草稿/已发布/已归档）

// 报告质检
const workflowList = ref<Row[]>([])
const workflowForm = ref({ reportId: '', reportTitle: '估价报告', reportText: '' })
const activeWorkflow = ref<Row | null>(null)
const workflowDecision = ref({ decision: 'approve', note: '' })

// 知识检索
const knowledgeOptions = ref<{ spaces: Array<{ value: string; label: string }>; degraded_reasons: Record<string, string> }>({
  spaces: [],
  degraded_reasons: {}
})
const knowledgeQuery = ref('')
const knowledgeSpace = ref('')
const knowledgeResult = ref<Row | null>(null)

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

/** 岗位名称查表。 */
function positionName(code: string): string {
  const pos = positions.value.find((item) => String(item.code) === code)
  return pos ? `${String(pos.name)}（${code}）` : code
}

/** 格式化时间。 */
function formatTime(value: unknown): string {
  if (!value) return '-'
  const date = new Date(String(value))
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString('zh-CN', { hour12: false })
}

/** 切页并加载数据。 */
function switchTab(tab: TabKey): void {
  activeTab.value = tab
  void loadCurrentTab()
}

/** 加载公共基础数据。 */
async function loadBase(): Promise<void> {
  const [pos, kps, scen] = await Promise.all([
    desktopApi.training.positions(),
    desktopApi.training.knowledgePoints(),
    desktopApi.training.scenarios()
  ])
  positions.value = pos
  knowledgePoints.value = kps
  scenarios.value = scen
  if (canManage.value) {
    try {
      users.value = await desktopApi.training.listUsers()
    } catch {
      users.value = []
    }
  }
}

/** 加载当前页签数据。 */
async function loadCurrentTab(): Promise<void> {
  await runAction(async () => {
    await loadBase()
    if (activeTab.value === 'dashboard') await loadDashboard()
    else if (activeTab.value === 'courses') await loadCourses()
    else if (activeTab.value === 'questions') await loadQuestions()
    else if (activeTab.value === 'exams') await loadExams()
    else if (activeTab.value === 'reviews') await loadReviews()
    else if (activeTab.value === 'assignments') await loadAssignments()
    else if (activeTab.value === 'scenarios') await loadScenarios()
    else if (activeTab.value === 'catalog') await loadCatalog()
    else if (activeTab.value === 'users') await loadUsers()
    else if (activeTab.value === 'workflow') await loadWorkflows()
    else if (activeTab.value === 'knowledge') await loadKnowledgeOptions()
  })
}

/** 加载团队概览与最近答卷。 */
async function loadDashboard(): Promise<void> {
  overview.value = await desktopApi.training.overview()
  recentAttempts.value = await desktopApi.training.listAttempts({ allUsers: true })
  allUsers.value = await desktopApi.training.listUsers()
}

/** 查看答卷详情。 */
async function viewAttemptDetail(attemptId: string): Promise<void> {
  await runAction(async () => {
    activeAttemptDetail.value = await desktopApi.training.getAttempt(attemptId)
  })
}

// ===== 课程管理 =====
/** 加载课程（含草稿）。 */
async function loadCourses(): Promise<void> {
  courses.value = await desktopApi.training.courses({ includeDraft: true })
}

/** 创建课程与首个课时。 */
async function createCourse(): Promise<void> {
  await runAction(async () => {
    const form = newCourse.value
    if (!form.title.trim()) throw new Error('请填写课程标题')
    const payload: Record<string, unknown> = {
      title: form.title.trim(),
      code: form.code.trim() || undefined,
      description: form.description.trim(),
      status: form.status,
      lessons: form.lessonTitle.trim()
        ? [{ title: form.lessonTitle.trim(), content_md: form.lessonContent, order_no: 0, duration_minutes: 15 }]
        : []
    }
    await desktopApi.training.createCourse(payload)
    newCourse.value = { title: '', code: '', description: '', status: 'published', lessonTitle: '', lessonContent: '' }
    await loadCourses()
  }, '课程已创建')
}

/** 打开课程详情。 */
async function openCourse(courseId: string): Promise<void> {
  await runAction(async () => {
    courseDetail.value = await desktopApi.training.courseDetail({ courseId, includeDraft: true })
    editingLesson.value = null
  })
}

/** 切换课程发布状态。 */
async function toggleCourseStatus(course: Row): Promise<void> {
  const next = String(course.status) === 'published' ? 'draft' : 'published'
  await runAction(async () => {
    await desktopApi.training.updateCourse({ courseId: String(course.id), status: next })
    await loadCourses()
  }, next === 'published' ? '课程已发布' : '课程已转为草稿')
}

/** 删除课程。 */
async function removeCourse(course: Row): Promise<void> {
  if (!(await askConfirm({ title: '删除课程', message: `确定删除课程《${String(course.title)}》及其全部课时吗？`, confirmText: '删除' }))) return
  await runAction(async () => {
    await desktopApi.training.deleteCourse(String(course.id))
    if (courseDetail.value && String(courseDetail.value.id) === String(course.id)) courseDetail.value = null
    await loadCourses()
  }, '课程已删除')
}

/** 新增课时。 */
async function addLesson(): Promise<void> {
  if (!courseDetail.value) return
  await runAction(async () => {
    if (!newLesson.value.title.trim()) throw new Error('请填写课时标题')
    await desktopApi.training.createLesson({
      courseId: String(courseDetail.value?.id),
      title: newLesson.value.title.trim(),
      content_md: newLesson.value.content_md,
      duration_minutes: Number(newLesson.value.duration_minutes || 15)
    })
    newLesson.value = { title: '', content_md: '', duration_minutes: 15 }
    await openCourse(String(courseDetail.value?.id))
  }, '课时已新增')
}

/** 进入课时编辑。 */
function editLesson(lesson: Row): void {
  editingLesson.value = lesson
  editingLessonForm.value = {
    title: String(lesson.title || ''),
    content_md: String(lesson.content_md || ''),
    duration_minutes: Number(lesson.duration_minutes || 15)
  }
}

/** 保存课时编辑。 */
async function saveLessonEdit(): Promise<void> {
  if (!editingLesson.value || !courseDetail.value) return
  await runAction(async () => {
    await desktopApi.training.updateLesson({
      lessonId: String(editingLesson.value?.id),
      title: editingLessonForm.value.title.trim(),
      content_md: editingLessonForm.value.content_md,
      duration_minutes: Number(editingLessonForm.value.duration_minutes || 15)
    })
    editingLesson.value = null
    await openCourse(String(courseDetail.value?.id))
  }, '课时已保存')
}

/** 删除课时。 */
async function removeLesson(lesson: Row): Promise<void> {
  if (!courseDetail.value) return
  if (!(await askConfirm({ title: '删除课时', message: `确定删除课时《${String(lesson.title)}》吗？`, confirmText: '删除' }))) return
  await runAction(async () => {
    await desktopApi.training.deleteLesson(String(lesson.id))
    await openCourse(String(courseDetail.value?.id))
  }, '课时已删除')
}

// ===== 题库管理 =====
/** 加载题库（按状态筛选）。 */
async function loadQuestions(): Promise<void> {
  questions.value = await desktopApi.training.questions(questionFilter.value.status ? { status: questionFilter.value.status } : {})
}

/** 按类型筛选题库。 */
const filteredQuestions = computed(() =>
  questionFilter.value.type ? questions.value.filter((q) => String(q.type) === questionFilter.value.type) : questions.value
)

/** 打开新增或编辑题目表单，并自动滚动到表单位置避免点击后看不到变化。 */
async function openQuestionForm(question?: Row): Promise<void> {
  errorText.value = ''
  noticeText.value = ''
  if (question) {
    editingQuestionId.value = String(question.id)
    const options = Array.isArray(question.options) ? (question.options as Row[]) : []
    const answer = question.answer
    const isSubjective = ['concept', 'essay', 'case', 'report_fix'].includes(String(question.type))
    questionForm.value = {
      type: String(question.type),
      stem: String(question.stem),
      optionsText: options.map((opt) => `${String(opt.key || '')}|${String(opt.text || opt.label || '')}`).join('\n'),
      answerText: isSubjective ? '' : Array.isArray(answer) ? (answer as string[]).join(',') : String(answer ?? ''),
      rubricText: isSubjective ? JSON.stringify(answer ?? {}, null, 2) : '{"reference_answer":"","points":[{"point":"","weight":1}],"keywords":[]}',
      explanation: String(question.explanation || ''),
      difficulty: Number(question.difficulty || 1),
      kpCodes: Array.isArray(question.knowledge_point_ids)
        ? (question.knowledge_point_ids as string[]).map((id) => {
            const kp = knowledgePoints.value.find((item) => String(item.id) === String(id))
            return kp ? String(kp.code) : ''
          }).filter(Boolean).join(',')
        : ''
    }
  } else {
    editingQuestionId.value = ''
    questionForm.value = {
      type: 'single',
      stem: '',
      optionsText: 'A|选项一\nB|选项二',
      answerText: 'A',
      rubricText: '{"reference_answer":"","points":[{"point":"","weight":1}],"keywords":[]}',
      explanation: '',
      difficulty: 1,
      kpCodes: ''
    }
  }
  showQuestionForm.value = true
  // 等待表单渲染后滚动到可见位置
  await nextTick()
  // 查找题目编辑表单节点
  const formEl = document.querySelector('.question-edit-box')
  // 存在节点时滚动到表单顶部
  if (formEl) formEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

/** 解析选项文本为选项数组。 */
function parseOptions(text: string): Array<{ key: string; text: string }> {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split('|')
      if (parts.length >= 2) return { key: parts[0].trim(), text: parts.slice(1).join('|').trim() }
      return { key: line.slice(0, 1), text: line }
    })
}

/** 保存新增/编辑题目。 */
async function saveQuestion(): Promise<void> {
  await runAction(async () => {
    const form = questionForm.value
    if (!form.stem.trim()) throw new Error('请填写题干')
    const isSubjective = ['concept', 'essay', 'case', 'report_fix'].includes(form.type)
    let answer: unknown = form.answerText.trim()
    if (form.type === 'multiple') {
      answer = form.answerText.split(/[,，]/).map((item) => item.trim()).filter(Boolean)
    }
    if (isSubjective) {
      try {
        answer = JSON.parse(form.rubricText)
      } catch {
        throw new Error('主观题评分要点必须是合法 JSON')
      }
    }
    const kpCodes = form.kpCodes.split(/[,，]/).map((item) => item.trim()).filter(Boolean)
    const payload: Record<string, unknown> = {
      type: form.type,
      stem: form.stem.trim(),
      options: form.type === 'single' || form.type === 'multiple' || form.type === 'judge' ? parseOptions(form.optionsText) : [],
      answer,
      explanation: form.explanation.trim(),
      difficulty: Number(form.difficulty || 1),
      knowledge_point_codes: kpCodes
    }
    if (editingQuestionId.value) {
      await desktopApi.training.updateQuestion({ questionId: editingQuestionId.value, ...payload })
      noticeText.value = '题目已更新'
    } else {
      const created = await desktopApi.training.createQuestion(payload)
      // 新增默认进入草稿，保存后自动提交审核通过（如需复核可改为手动审核）
      if (await askConfirm({ title: '审核通过题目', message: '题目已保存为草稿。是否立即审核通过并可用于组卷？', confirmText: '通过', danger: false })) {
        await desktopApi.training.reviewQuestion({ questionId: String(created.id), status: 'approved' })
      }
      noticeText.value = '题目已创建'
    }
    showQuestionForm.value = false
    await loadQuestions()
  })
}

/** 审核题目。 */
async function reviewQuestion(question: Row, status: string): Promise<void> {
  await runAction(async () => {
    await desktopApi.training.reviewQuestion({ questionId: String(question.id), status })
    await loadQuestions()
  }, `题目状态已更新为「${QUESTION_STATUS_LABELS[status] || status}」`)
}

/** 删除题目。 */
async function removeQuestion(question: Row): Promise<void> {
  if (!(await askConfirm({ title: '删除题目', message: '确定删除该题目吗？已被试卷引用的题目无法删除。', confirmText: '删除' }))) return
  await runAction(async () => {
    await desktopApi.training.deleteQuestion(String(question.id))
    await loadQuestions()
  }, '题目已删除')
}

// ===== 试卷与考试管理 =====
/** 加载试卷（含草稿）与题库（用于组卷）。 */
async function loadExams(): Promise<void> {
  const [examList, questionList] = await Promise.all([
    desktopApi.training.exams({ includeDraft: true }),
    desktopApi.training.questions({ status: 'approved' })
  ])
  exams.value = examList
  questions.value = questionList
}

/** 打开新建/编辑试卷表单。 */
function openExamForm(exam?: Row): void {
  errorText.value = ''
  noticeText.value = ''
  editingExamId.value = exam ? String(exam.id) : ''
  examBuildMode.value = 'manual'
  selectedQuestionIds.value = []
  blueprintCounts.value = {}
  selectedTargetUserIds.value = exam && Array.isArray(exam.target_user_ids) ? [...(exam.target_user_ids as string[])] : []
  selectedTargetPositions.value = exam && Array.isArray(exam.target_position_codes) ? [...(exam.target_position_codes as string[])] : []
  examForm.value = {
    title: exam ? String(exam.title || '') : '',
    description: exam ? String(exam.description || '') : '',
    pass_score: exam ? Number(exam.pass_score || 60) : 60,
    duration_minutes: exam ? Number(exam.duration_minutes || 30) : 30,
    status: exam ? String(exam.status || 'published') : 'published',
    exam_mode: exam ? String(exam.exam_mode || 'standard') : 'standard',
    shuffle_questions: exam ? Boolean(exam.shuffle_questions) : false,
    shuffle_options: exam ? Boolean(exam.shuffle_options) : false,
    start_at: exam && exam.start_at ? String(exam.start_at).slice(0, 16) : '',
    end_at: exam && exam.end_at ? String(exam.end_at).slice(0, 16) : '',
    max_attempts: exam ? Number(exam.max_attempts || 0) : 0,
    scope_type: exam ? String(exam.scope_type || 'all') : 'all',
    focus_violation_limit: exam ? Number(exam.focus_violation_limit || 3) : 3,
    blueprint_count: 5
  }
  showExamForm.value = true
}

/** 把 datetime-local 字符串转成带时区 ISO。 */
function toIsoOrNull(value: string): string | null {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/** 保存试卷（新建或更新）。 */
async function saveExam(): Promise<void> {
  await runAction(async () => {
    const form = examForm.value
    if (!form.title.trim()) throw new Error('请填写试卷标题')
    const payload: Record<string, unknown> = {
      title: form.title.trim(),
      description: form.description.trim(),
      pass_score: Number(form.pass_score),
      duration_minutes: Number(form.duration_minutes),
      status: form.status,
      exam_mode: form.exam_mode,
      shuffle_questions: form.shuffle_questions,
      shuffle_options: form.shuffle_options,
      start_at: toIsoOrNull(form.start_at),
      end_at: toIsoOrNull(form.end_at),
      max_attempts: Number(form.max_attempts || 0),
      scope_type: form.scope_type,
      target_user_ids: form.scope_type === 'users' ? selectedTargetUserIds.value : [],
      target_position_codes: form.scope_type === 'position' ? selectedTargetPositions.value : [],
      focus_violation_limit: Number(form.focus_violation_limit || 3)
    }
    if (form.status === 'published' && examBuildMode.value === 'manual' && selectedQuestionIds.value.length === 0 && !editingExamId.value) {
      throw new Error('手动组卷请至少勾选一道已审核题目，或切换为按蓝图自动抽题')
    }
    if (editingExamId.value) {
      if (examBuildMode.value === 'manual' && selectedQuestionIds.value.length > 0) {
        payload.question_ids = selectedQuestionIds.value
      }
      await desktopApi.training.updateExam({ examId: editingExamId.value, ...payload })
      noticeText.value = '试卷已更新'
    } else {
      if (examBuildMode.value === 'manual') {
        payload.question_ids = selectedQuestionIds.value
        payload.blueprint = {}
      } else {
        const typeCounts: Record<string, number> = {}
        Object.entries(blueprintCounts.value).forEach(([key, count]) => {
          if (Number(count) > 0) typeCounts[key] = Number(count)
        })
        payload.question_ids = []
        payload.blueprint = {
          question_count: Number(form.blueprint_count || 0),
          type_counts: typeCounts
        }
      }
      await desktopApi.training.createExam(payload)
      noticeText.value = '试卷已创建'
    }
    showExamForm.value = false
    await loadExams()
  })
}

/** 快速切换试卷发布状态。 */
async function setExamStatus(exam: Row, status: string): Promise<void> {
  await runAction(async () => {
    await desktopApi.training.updateExam({ examId: String(exam.id), status })
    await loadExams()
  }, `试卷已${STATUS_LABELS[status] || status}`)
}

/** 删除试卷。 */
async function removeExam(exam: Row): Promise<void> {
  if (!(await askConfirm({ title: '删除试卷', message: `确定删除试卷《${String(exam.title)}》吗？已有作答记录的试卷只能归档。`, confirmText: '删除' }))) return
  await runAction(async () => {
    await desktopApi.training.deleteExam(String(exam.id))
    await loadExams()
  }, '试卷已删除')
}

// ===== 主观题复核 =====
/** 加载待复核列表。 */
async function loadReviews(): Promise<void> {
  const list = await desktopApi.training.listManualReviews({})
  pendingReviews.value = list
  const next: Record<string, { score: number; note: string }> = {}
  list.forEach((item) => {
    next[String(item.answer_id)] = {
      score: Number(item.manual_score ?? item.score ?? 0),
      note: String(item.manual_note || '')
    }
  })
  reviewForms.value = next
}

/** 提交人工复核定分。 */
async function submitReview(item: Row): Promise<void> {
  const form = reviewForms.value[String(item.answer_id)]
  if (!form) return
  await runAction(async () => {
    await desktopApi.training.reviewAnswer({
      answerId: String(item.answer_id),
      score: Number(form.score),
      note: form.note
    })
    await loadReviews()
  }, '复核完成，已重新汇总答卷总分与通过状态')
}

// ===== 培训任务 =====
/** 加载全部任务（管理端）。 */
async function loadAssignments(): Promise<void> {
  // 同时加载课程与已审核题目供任务显式指派选择
  const [assignmentList, courseList, questionList] = await Promise.all([
    desktopApi.training.assignments(),
    desktopApi.training.courses({ includeDraft: true }),
    desktopApi.training.questions({ status: 'approved' })
  ])
  assignments.value = assignmentList
  courses.value = courseList
  questions.value = questionList
}

/** 创建培训任务。 */
async function createAssignment(): Promise<void> {
  await runAction(async () => {
    const form = newAssignment.value
    if (!form.user_id) throw new Error('请选择指派员工')
    if (!form.title.trim()) throw new Error('请填写任务标题')
    await desktopApi.training.createAssignment({
      user_id: form.user_id,
      title: form.title.trim(),
      source: 'manual',
      due_days: Number(form.due_days || 7),
      course_ids: form.course_ids,
      question_ids: form.question_ids,
      scenario_ids: form.scenario_ids
    })
    newAssignment.value = {
      user_id: '',
      title: '专项学习任务',
      due_days: 7,
      course_ids: [],
      question_ids: [],
      scenario_ids: []
    }
    await loadAssignments()
  }, '培训任务已指派')
}

// ===== 员工岗位 =====
/** 加载员工与岗位配置。 */
async function loadUsers(): Promise<void> {
  const [userList, pos] = await Promise.all([desktopApi.training.listUsers(), desktopApi.training.positions()])
  users.value = userList
  positions.value = pos
  const drafts: Record<string, string[]> = {}
  userList.forEach((user) => {
    drafts[String(user.id)] = Array.isArray(user.position_codes) ? [...(user.position_codes as string[])] : []
  })
  userPositionDrafts.value = drafts
}

/** 切换员工岗位选项。 */
function toggleUserPosition(userId: string, code: string): void {
  const list = userPositionDrafts.value[userId] || []
  if (list.includes(code)) userPositionDrafts.value[userId] = list.filter((item) => item !== code)
  else userPositionDrafts.value[userId] = [...list, code]
}

/** 保存员工岗位配置。 */
async function saveUserPositions(user: Row): Promise<void> {
  await runAction(async () => {
    await desktopApi.training.setUserPositions({
      userId: String(user.id),
      positionCodes: userPositionDrafts.value[String(user.id)] || []
    })
    await loadUsers()
  }, '员工岗位已保存')
}

// ===== 报告质检工作台 =====
/** 加载工作流列表。 */
async function loadWorkflows(): Promise<void> {
  const res = await desktopApi.training.workflowList()
  // 后端 ReportReviewRunList 使用 items 字段承载列表，同时兼容数组与 runs 旧格式
  const row = res as Row
  workflowList.value = Array.isArray(res)
    ? (res as Row[])
    : Array.isArray(row.items)
      ? (row.items as Row[])
      : Array.isArray(row.runs)
        ? (row.runs as Row[])
        : []
}

/** 启动报告质检。 */
async function startWorkflow(): Promise<void> {
  await runAction(async () => {
    if (!workflowForm.value.reportId.trim() || !workflowForm.value.reportText.trim()) {
      throw new Error('请填写报告 ID 与报告正文')
    }
    const res = await desktopApi.training.workflowStart({
      reportId: workflowForm.value.reportId.trim(),
      reportTitle: workflowForm.value.reportTitle.trim() || '估价报告',
      reportText: workflowForm.value.reportText
    })
    activeWorkflow.value = res
    await loadWorkflows()
  }, '报告质检工作流已启动')
}

/** 查看工作流。 */
async function viewWorkflow(runId: string): Promise<void> {
  await runAction(async () => {
    activeWorkflow.value = await desktopApi.training.workflowGet(runId)
  })
  // 等待详情卡片渲染后滚动到可见位置，避免点击查看后页面无变化
  await nextTick()
  // 查找工作流详情卡片节点
  const detailEl = document.querySelector('.workflow-detail')
  // 存在节点时滚动到详情顶部
  if (detailEl) detailEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

/** 恢复工作流（人工复核决策）。 */
async function resumeWorkflow(): Promise<void> {
  const run = activeWorkflow.value
  if (!run) return
  const runId = String(run.id || run.run_id || '')
  if (!runId) throw new Error('当前工作流缺少运行 ID')
  await runAction(async () => {
    await desktopApi.training.workflowResume({
      runId,
      decision: workflowDecision.value.decision,
      note: workflowDecision.value.note
    })
    activeWorkflow.value = await desktopApi.training.workflowGet(runId)
    await loadWorkflows()
  }, '工作流已恢复')
}

// ===== 知识检索测试台 =====
/** 加载知识库筛选项与中文标签。 */
async function loadKnowledgeOptions(): Promise<void> {
  const res = await desktopApi.training.knowledgeOptions()
  knowledgeOptions.value = {
    spaces: Array.isArray(res.spaces) ? (res.spaces as Array<{ value: string; label: string }>) : [],
    degraded_reasons: (res.degraded_reasons as Record<string, string>) || {}
  }
}

/** 读取检索块的引用元数据，兼容旧版扁平字段。 */
function knowledgeChunkCitation(chunk: Row): Row {
  // 新接口引用对象嵌套在 citation 字段
  if (chunk.citation && typeof chunk.citation === 'object') return chunk.citation as Row
  // 旧接口无 citation 时回退使用块本身
  return chunk
}

/** 读取检索块标题，避免界面显示 undefined。 */
function knowledgeChunkTitle(chunk: Row): string {
  // 取引用元数据
  const citation = knowledgeChunkCitation(chunk)
  // 按标题字段逐级兜底
  return String(citation.title || chunk.document_title || '未命名文档')
}

/** 读取检索块来源信息（文号、条款号、引用标记）。 */
function knowledgeChunkMeta(chunk: Row): string {
  // 取引用元数据
  const citation = knowledgeChunkCitation(chunk)
  // 拼接非空来源片段
  return [String(chunk.marker || ''), String(citation.doc_no || ''), String(citation.article_no || '')].filter(Boolean).join(' · ')
}

/** 读取检索降级原因列表，兼容后端 degraded_reasons 与旧字段 degraded_reason。 */
function knowledgeDegradedReasons(res: Row): string[] {
  // 新接口返回数组
  if (Array.isArray(res.degraded_reasons)) return (res.degraded_reasons as unknown[]).map((item) => String(item))
  // 旧字段返回单字符串时转数组
  if (res.degraded_reason) return [String(res.degraded_reason)]
  // 无降级原因
  return []
}

/** 读取检索总耗时文本，兼容 timings_ms.total 与旧字段 latency_ms。 */
function knowledgeLatencyText(res: Row): string {
  // 旧字段耗时
  if (res.latency_ms) return `${String(res.latency_ms)} ms`
  // 新字段各阶段耗时
  const timings = (res.timings_ms as Row) || {}
  // 优先展示 total 阶段耗时
  if (timings.total !== null && timings.total !== undefined) return `${Math.round(Number(timings.total))} ms`
  // 无耗时信息
  return ''
}

/** 执行知识库检索测试。 */
async function runKnowledgeSearch(): Promise<void> {
  await runAction(async () => {
    if (!knowledgeQuery.value.trim()) throw new Error('请输入检索问题')
    knowledgeResult.value = await desktopApi.training.knowledgeSearch({
      query: knowledgeQuery.value.trim(),
      space: knowledgeSpace.value || undefined,
      top_k: 5
    })
  })
}

// ===== 阶段 61：陪练场景管理 =====
/** 加载管理端陪练场景（含草稿与归档）。 */
async function loadScenarios(): Promise<void> {
  // 管理端带 includeDraft 读取全部状态场景
  manageScenarios.value = await desktopApi.training.scenarios({ includeDraft: true })
}

/** 打开新增/编辑陪练场景表单。 */
function openScenarioForm(scenario?: Row): void {
  // 清空提示
  errorText.value = ''
  noticeText.value = ''
  if (scenario) {
    // 读取场景脚本与评分项
    const script = (scenario.script as Row) || {}
    const rubric = (scenario.rubric as Row) || {}
    const criteria = Array.isArray(rubric.criteria) ? (rubric.criteria as Row[]) : []
    // 填充编辑表单
    scenarioForm.value = {
      id: String(scenario.id),
      code: String(scenario.code || ''),
      title: String(scenario.title || ''),
      role: String(scenario.role || ''),
      customerRole: String(scenario.customer_role || ''),
      background: String(scenario.background || ''),
      opening: String(script.opening || ''),
      turns: Number(script.turns || 4),
      status: String(scenario.status || 'published'),
      knowledgePointIds: Array.isArray(scenario.knowledge_point_ids)
        ? (scenario.knowledge_point_ids as string[]).map(String)
        : [],
      criteria: criteria.map((item, index) => ({
        // 保留已有评分项 ID，便于更新后评分项稳定
        id: String(item.id || `c${index + 1}`),
        name: String(item.name || ''),
        weight: Number(item.weight || 1),
        description: String(item.description || ''),
        keywords: Array.isArray(item.keywords) ? (item.keywords as string[]).join('、') : String(item.keywords || '')
      }))
    }
  } else {
    // 新增场景默认值：草稿状态 + 一个空白评分项
    scenarioForm.value = {
      id: '',
      code: '',
      title: '',
      role: '',
      customerRole: '',
      background: '',
      opening: '',
      turns: 4,
      status: 'draft',
      knowledgePointIds: [],
      criteria: [{ id: '', name: '', weight: 1, description: '', keywords: '' }]
    }
  }
  // 展开表单
  showScenarioForm.value = true
}

/** 陪练场景表单新增评分项。 */
function addScenarioCriterion(): void {
  // 追加空白评分项
  scenarioForm.value.criteria.push({ id: '', name: '', weight: 1, description: '', keywords: '' })
}

/** 陪练场景表单移除评分项。 */
function removeScenarioCriterion(index: number): void {
  // 至少保留一个评分项
  if (scenarioForm.value.criteria.length <= 1) return
  // 移除指定项
  scenarioForm.value.criteria.splice(index, 1)
}

/** 切换陪练场景关联的知识点。 */
function toggleScenarioKp(kpId: string): void {
  // 查找已选位置
  const index = scenarioForm.value.knowledgePointIds.indexOf(kpId)
  // 已选则移除，未选则加入
  if (index >= 0) scenarioForm.value.knowledgePointIds.splice(index, 1)
  else scenarioForm.value.knowledgePointIds.push(kpId)
}

/** 保存陪练场景（新增或编辑）。 */
async function saveScenario(): Promise<void> {
  await runAction(async () => {
    // 取表单
    const form = scenarioForm.value
    // 基础校验
    if (!form.title.trim()) throw new Error('请填写场景标题')
    if (!form.role.trim()) throw new Error('请填写 AI 扮演角色')
    if (!form.customerRole.trim()) throw new Error('请填写学员扮演角色')
    if (!form.criteria.some((item) => item.name.trim())) throw new Error('至少填写一个评分项名称')
    // 组装请求体
    const payload: Record<string, unknown> = {
      title: form.title.trim(),
      role: form.role.trim(),
      customerRole: form.customerRole.trim(),
      background: form.background.trim(),
      opening: form.opening.trim(),
      turns: Number(form.turns || 4),
      status: form.status,
      knowledgePointIds: [...form.knowledgePointIds],
      criteria: form.criteria
        .filter((item) => item.name.trim())
        .map((item) => ({
          id: item.id || undefined,
          name: item.name.trim(),
          weight: Number(item.weight || 1),
          description: item.description.trim(),
          keywords: item.keywords
        }))
    }
    if (form.id) {
      // 更新场景
      await desktopApi.training.updateScenario({ scenarioId: form.id, ...payload })
    } else {
      // 新增场景（编码可空由云端生成）
      await desktopApi.training.createScenario({ ...payload, code: form.code.trim() || undefined })
    }
    // 收起表单并刷新列表
    showScenarioForm.value = false
    await loadScenarios()
    await loadBase()
  }, scenarioForm.value.id ? '陪练场景已保存' : '陪练场景已创建')
}

/** 发布 / 转草稿 / 归档陪练场景。 */
async function setScenarioStatus(scenario: Row, status: string): Promise<void> {
  await runAction(async () => {
    // 调用云端状态更新
    await desktopApi.training.updateScenario({ scenarioId: String(scenario.id), status })
    // 刷新列表
    await loadScenarios()
  }, `场景状态已更新为「${STATUS_LABELS[status] || status}」`)
}

/** 删除陪练场景。 */
async function removeScenario(scenario: Row): Promise<void> {
  // 二次确认
  if (!(await askConfirm({ title: '删除陪练场景', message: `确定删除陪练场景《${String(scenario.title)}》吗？已有陪练记录或被任务引用的场景无法删除。`, confirmText: '删除' }))) return
  await runAction(async () => {
    // 调用云端删除
    await desktopApi.training.deleteScenario(String(scenario.id))
    // 刷新列表
    await loadScenarios()
  }, '陪练场景已删除')
}

// ===== 阶段 61：岗位与知识点目录管理 =====
/** 加载岗位与知识点目录以及可关联的知识库文档。 */
async function loadCatalog(): Promise<void> {
  // 读取知识库文档列表（企业库 + 平台公共库），失败时降级为空列表
  try {
    libraryDocuments.value = await desktopApi.library.documents({ limit: 300, offset: 0 })
  } catch {
    libraryDocuments.value = []
  }
}

/** 知识库文档标题查表。 */
function docTitle(id: unknown): string {
  const doc = libraryDocuments.value.find((item) => String(item.id) === String(id))
  return doc ? String(doc.title) : String(id || '')
}

/** 打开新增/编辑知识点表单。 */
function openKpForm(kp?: Row): void {
  // 清空提示
  errorText.value = ''
  noticeText.value = ''
  if (kp) {
    kpForm.value = {
      id: String(kp.id),
      code: String(kp.code || ''),
      title: String(kp.title || ''),
      description: String(kp.description || ''),
      space: String(kp.space || 'training'),
      sourceDocumentIds: Array.isArray(kp.source_document_ids) ? (kp.source_document_ids as string[]).map(String) : []
    }
  } else {
    kpForm.value = { id: '', code: '', title: '', description: '', space: 'training', sourceDocumentIds: [] }
  }
  // 展开表单
  showKpForm.value = true
}

/** 切换知识点关联的知识库文档。 */
function toggleKpDoc(docId: string): void {
  // 查找已选位置
  const index = kpForm.value.sourceDocumentIds.indexOf(docId)
  // 已选移除，未选加入
  if (index >= 0) kpForm.value.sourceDocumentIds.splice(index, 1)
  else kpForm.value.sourceDocumentIds.push(docId)
}

/** 保存知识点（新增或编辑）。 */
async function saveKp(): Promise<void> {
  await runAction(async () => {
    // 取表单
    const form = kpForm.value
    // 标题必填
    if (!form.title.trim()) throw new Error('请填写知识点标题')
    // 组装请求体
    const payload: Record<string, unknown> = {
      title: form.title.trim(),
      description: form.description.trim(),
      space: form.space || 'training',
      sourceDocumentIds: [...form.sourceDocumentIds]
    }
    if (form.id) {
      // 更新知识点
      await desktopApi.training.updateKnowledgePoint({ knowledgePointId: form.id, ...payload })
    } else {
      // 新增知识点
      await desktopApi.training.createKnowledgePoint({ ...payload, code: form.code.trim() || undefined })
    }
    // 收起表单并刷新
    showKpForm.value = false
    await loadBase()
    await loadCatalog()
  }, kpForm.value.id ? '知识点已保存' : '知识点已创建')
}

/** 删除知识点。 */
async function removeKp(kp: Row): Promise<void> {
  // 二次确认
  if (!(await askConfirm({ title: '删除知识点', message: `确定删除知识点《${String(kp.title)}》吗？被岗位、课程、题库或陪练场景引用时无法删除。`, confirmText: '删除' }))) return
  await runAction(async () => {
    // 调用云端删除
    await desktopApi.training.deleteKnowledgePoint(String(kp.id))
    // 刷新基础数据
    await loadBase()
  }, '知识点已删除')
}

/** 打开新增/编辑岗位表单。 */
function openPosForm(pos?: Row): void {
  // 清空提示
  errorText.value = ''
  noticeText.value = ''
  if (pos) {
    // 解析岗位已绑定知识点
    const points = Array.isArray(pos.knowledge_points) ? (pos.knowledge_points as Row[]) : []
    posForm.value = {
      id: String(pos.id),
      code: String(pos.code || ''),
      name: String(pos.name || ''),
      description: String(pos.description || ''),
      points: points.map((item) => ({
        knowledgePointId: String(item.id || ''),
        requiredLevel: Number(item.required_level || 2)
      }))
    }
  } else {
    posForm.value = { id: '', code: '', name: '', description: '', points: [] }
  }
  // 展开表单
  showPosForm.value = true
}

/** 岗位表单新增一条能力要求。 */
function addPosPoint(): void {
  // 默认选第一个知识点与掌握等级
  posForm.value.points.push({ knowledgePointId: String(knowledgePoints.value[0]?.id || ''), requiredLevel: 2 })
}

/** 岗位表单移除一条能力要求。 */
function removePosPoint(index: number): void {
  // 移除指定要求
  posForm.value.points.splice(index, 1)
}

/** 保存岗位（新增或编辑）。 */
async function savePosition(): Promise<void> {
  await runAction(async () => {
    // 取表单
    const form = posForm.value
    // 名称必填
    if (!form.name.trim()) throw new Error('请填写岗位名称')
    // 过滤未选择知识点的行
    const points = form.points
      .filter((item) => item.knowledgePointId)
      .map((item) => ({ knowledgePointId: item.knowledgePointId, requiredLevel: Number(item.requiredLevel || 2) }))
    // 组装请求体
    const payload: Record<string, unknown> = {
      name: form.name.trim(),
      description: form.description.trim(),
      points
    }
    if (form.id) {
      // 更新岗位
      await desktopApi.training.updatePosition({ positionId: form.id, ...payload })
    } else {
      // 新增岗位
      await desktopApi.training.createPosition({ ...payload, code: form.code.trim() || undefined })
    }
    // 收起表单并刷新
    showPosForm.value = false
    await loadBase()
  }, posForm.value.id ? '岗位已保存' : '岗位已创建')
}

/** 删除岗位。 */
async function removePosition(pos: Row): Promise<void> {
  // 二次确认
  if (!(await askConfirm({ title: '删除岗位', message: `确定删除岗位《${String(pos.name)}》吗？有员工归属或被课程引用时无法删除。`, confirmText: '删除' }))) return
  await runAction(async () => {
    // 调用云端删除
    await desktopApi.training.deletePosition(String(pos.id))
    // 刷新基础数据
    await loadBase()
  }, '岗位已删除')
}

onMounted(() => {
  if (canManage.value) void loadCurrentTab()
})
</script>

<template>
  <PageContainer class="ui-scope">
    <header class="manage-head">
      <div>
        <h1>培训管理</h1>
        <p>面向租户管理员与培训审核员：课程、题库、试卷、人工复核、任务与岗位统一管理。</p>
      </div>
    </header>

    <div v-if="!canManage" class="manage-alert error">当前账号没有培训管理或审核权限，无法进入培训管理端。</div>

    <template v-else>
      <div class="manage-tabs" role="tablist">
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

      <div v-if="errorText" class="manage-alert error">{{ errorText }}</div>
      <div v-if="noticeText" class="manage-alert ok">{{ noticeText }}</div>

      <!-- 团队概览 -->
      <section v-if="activeTab === 'dashboard'" class="panel">
        <div class="stat-grid" v-if="overview">
          <div class="stat-card"><span>课程 / 课时</span><strong>{{ overview.courses }} / {{ overview.lessons }}</strong></div>
          <div class="stat-card"><span>已通过 / 待审题目</span><strong>{{ overview.approved_questions }} / {{ overview.draft_questions }}</strong></div>
          <div class="stat-card"><span>试卷数量</span><strong>{{ overview.exams }}</strong></div>
          <div class="stat-card"><span>考试人次 / 通过率</span><strong>{{ overview.attempts }} / {{ overview.pass_rate }}%</strong></div>
          <div class="stat-card"><span>待人工复核</span><strong>{{ overview.pending_reviews }}</strong></div>
          <div class="stat-card"><span>进行中答卷</span><strong>{{ overview.in_progress_attempts }}</strong></div>
          <div class="stat-card"><span>待办 / 已完成任务</span><strong>{{ overview.assignments_open }} / {{ overview.assignments_passed }}</strong></div>
          <div class="stat-card"><span>陪练场次</span><strong>{{ overview.roleplay_sessions }}</strong></div>
        </div>

        <div class="card">
          <div class="panel-head">
            <h2>最近答卷</h2>
            <button type="button" class="btn" @click="loadDashboard">刷新</button>
          </div>
          <table class="data-table">
            <thead><tr><th>员工</th><th>试卷</th><th>状态</th><th>分数</th><th>通过</th><th>切屏</th><th>提交时间</th><th>操作</th></tr></thead>
            <tbody>
              <tr v-for="item in recentAttempts" :key="String(item.id)">
                <td>{{ String(item.user_name || item.user_id) }}</td>
                <td>{{ String(item.exam_title || item.exam_id) }}</td>
                <td><span class="tag" :class="String(item.status)">{{ ATTEMPT_LABELS[String(item.status)] || String(item.status) }}</span></td>
                <td>{{ String(item.score) }}</td>
                <td>{{ item.passed ? '通过' : '未通过' }}</td>
                <td>{{ String(item.focus_violations || 0) }}</td>
                <td>{{ formatTime(item.submitted_at) }}</td>
                <td><button type="button" class="btn" @click="viewAttemptDetail(String(item.id))">答卷详情</button></td>
              </tr>
            </tbody>
          </table>
          <div v-if="recentAttempts.length === 0" class="muted">暂无答卷记录。</div>
        </div>

        <!-- 阶段 60 E2E 修复：答卷详情改为居中弹窗，避免点击后藏在长表格底部 -->
        <div v-if="activeAttemptDetail" class="modal-mask" @click.self="activeAttemptDetail = null">
          <div class="modal-card attempt-detail-modal">
            <div class="panel-head">
              <h2>答卷详情 · {{ String((activeAttemptDetail.attempt as Row).user_name || '') }} · {{ String((activeAttemptDetail.attempt as Row).score) }} 分</h2>
              <button type="button" class="btn" @click="activeAttemptDetail = null">关闭</button>
            </div>
            <div v-for="(ans, idx) in ((activeAttemptDetail.answers as Row[]) || [])" :key="String(ans.question_id)" class="answer-block">
              <h3>第 {{ idx + 1 }} 题 · {{ TYPE_LABELS[String(ans.question_type)] || String(ans.question_type) }} · {{ Number(ans.score).toFixed(1) }}/{{ Number(ans.max_score).toFixed(1) }}</h3>
              <p>{{ String(ans.stem) }}</p>
              <p class="muted">学员作答：{{ readableAnswer(ans.answer) }}</p>
              <p class="muted">参考答案：{{ readableAnswer(ans.reference_answer || ans.standard_answer) === '未作答' ? '未配置' : readableAnswer(ans.reference_answer || ans.standard_answer) }}</p>
              <div v-if="Array.isArray(ans.scoring_points) && (ans.scoring_points as Row[]).length" class="muted">
                评分要点：
                <ul>
                  <li v-for="(pt, pidx) in (ans.scoring_points as Row[])" :key="pidx">{{ pointLabel(pt) }}</li>
                </ul>
              </div>
              <p v-if="Array.isArray(ans.keywords) && (ans.keywords as string[]).length" class="muted">关键词：{{ (ans.keywords as string[]).join('、') }}</p>
              <p class="muted">评分反馈：{{ String(ans.feedback || '') }}</p>
            </div>
            <div v-if="!((activeAttemptDetail.answers as Row[]) || []).length" class="muted">暂无作答明细。</div>
          </div>
        </div>
      </section>

      <!-- 课程管理 -->
      <section v-if="activeTab === 'courses'" class="panel">
        <div class="card">
          <h2>新建课程</h2>
          <div class="form-grid">
            <label><span>课程标题</span><input v-model="newCourse.title" class="native-input" /></label>
            <label><span>课程编码（可空）</span><input v-model="newCourse.code" class="native-input" /></label>
            <label><span>状态</span>
              <select v-model="newCourse.status" class="native-select">
                <option value="published">已发布</option>
                <option value="draft">草稿</option>
              </select>
            </label>
            <label class="span-2"><span>课程简介</span><input v-model="newCourse.description" class="native-input" /></label>
            <label><span>首个课时标题（可空）</span><input v-model="newCourse.lessonTitle" class="native-input" /></label>
            <label class="span-2"><span>首个课时正文（Markdown）</span><textarea v-model="newCourse.lessonContent" class="native-textarea" rows="4"></textarea></label>
          </div>
          <div class="form-actions"><button type="button" class="btn primary" :disabled="actionLoading" @click="createCourse">创建课程</button></div>
        </div>

        <div class="card">
          <div class="panel-head">
            <h2>课程列表</h2>
            <button type="button" class="btn" @click="loadCourses">刷新</button>
          </div>
          <table class="data-table">
            <thead><tr><th>标题</th><th>编码</th><th>状态</th><th>课时</th><th>操作</th></tr></thead>
            <tbody>
              <tr v-for="course in courses" :key="String(course.id)">
                <td>{{ String(course.title) }}</td>
                <td>{{ String(course.code) }}</td>
                <td><span class="tag" :class="String(course.status)">{{ STATUS_LABELS[String(course.status)] || String(course.status) }}</span></td>
                <td>{{ String(course.lesson_count) }}</td>
                <td class="ops">
                  <button type="button" class="btn" @click="openCourse(String(course.id))">管理课时</button>
                  <button type="button" class="btn" @click="toggleCourseStatus(course)">{{ String(course.status) === 'published' ? '转草稿' : '发布' }}</button>
                  <button type="button" class="btn danger" @click="removeCourse(course)">删除</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div v-if="courseDetail" class="card">
          <div class="panel-head">
            <h2>课时管理 · {{ String(courseDetail.title) }}</h2>
            <button type="button" class="btn" @click="courseDetail = null">关闭</button>
          </div>
          <div v-for="lesson in ((courseDetail.lessons as Row[]) || [])" :key="String(lesson.id)" class="lesson-row">
            <div class="lesson-row-head">
              <strong>{{ String(lesson.title) }}</strong>
              <div class="ops">
                <button type="button" class="btn" @click="editLesson(lesson)">编辑</button>
                <button type="button" class="btn danger" @click="removeLesson(lesson)">删除</button>
              </div>
            </div>
            <div v-if="editingLesson && String(editingLesson.id) === String(lesson.id)" class="edit-box">
              <label><span>标题</span><input v-model="editingLessonForm.title" class="native-input" /></label>
              <label><span>时长（分钟）</span><input v-model.number="editingLessonForm.duration_minutes" type="number" class="native-input" /></label>
              <label><span>正文（Markdown）</span><textarea v-model="editingLessonForm.content_md" class="native-textarea" rows="8"></textarea></label>
              <div class="form-actions">
                <button type="button" class="btn primary" @click="saveLessonEdit">保存课时</button>
                <button type="button" class="btn" @click="editingLesson = null">取消</button>
              </div>
            </div>
          </div>
          <div class="edit-box">
            <h3>新增课时</h3>
            <label><span>课时标题</span><input v-model="newLesson.title" class="native-input" /></label>
            <label><span>时长（分钟）</span><input v-model.number="newLesson.duration_minutes" type="number" class="native-input" /></label>
            <label><span>正文（Markdown）</span><textarea v-model="newLesson.content_md" class="native-textarea" rows="6"></textarea></label>
            <div class="form-actions"><button type="button" class="btn primary" @click="addLesson">新增课时</button></div>
          </div>
        </div>
      </section>

      <!-- 题库管理 -->
      <section v-if="activeTab === 'questions'" class="panel">
        <div class="card">
          <div class="panel-head">
            <h2>题库管理</h2>
            <div class="ops">
              <select v-model="questionFilter.status" class="native-select" @change="loadQuestions">
                <option value="">全部状态</option>
                <option value="draft">待审核</option>
                <option value="approved">已通过</option>
                <option value="expired">已停用</option>
              </select>
              <select v-model="questionFilter.type" class="native-select">
                <option value="">全部题型</option>
                <option v-for="t in JOB_TYPES" :key="t" :value="t">{{ TYPE_LABELS[t] }}</option>
              </select>
              <button type="button" class="btn primary" @click="openQuestionForm()">新增题目</button>
            </div>
          </div>

          <div v-if="showQuestionForm" class="edit-box question-edit-box">
            <h3>{{ editingQuestionId ? '编辑题目' : '新增题目' }}</h3>
            <div class="form-grid">
              <label><span>题型</span>
                <select v-model="questionForm.type" class="native-select">
                  <option v-for="t in JOB_TYPES" :key="t" :value="t">{{ TYPE_LABELS[t] }}</option>
                </select>
              </label>
              <label><span>难度（1-3）</span><input v-model.number="questionForm.difficulty" type="number" min="1" max="3" class="native-input" /></label>
              <label class="span-2"><span>题干</span><textarea v-model="questionForm.stem" class="native-textarea" rows="2"></textarea></label>
              <label v-if="['single', 'multiple', 'judge', 'case', 'report_fix'].includes(questionForm.type)" class="span-2">
                <span>选项（每行一个，格式：键|文本，例如 A|正确）</span>
                <textarea v-model="questionForm.optionsText" class="native-textarea" rows="4"></textarea>
              </label>
              <label v-if="['single', 'multiple', 'judge'].includes(questionForm.type)" class="span-2">
                <span>标准答案（单选如 A，多选如 A,B，判断如 A）</span>
                <input v-model="questionForm.answerText" class="native-input" />
              </label>
              <label v-else class="span-2">
                <span>主观题评分要点 JSON（reference_answer / points[{point,weight}] / keywords）</span>
                <textarea v-model="questionForm.rubricText" class="native-textarea" rows="5"></textarea>
              </label>
              <label class="span-2"><span>解析</span><textarea v-model="questionForm.explanation" class="native-textarea" rows="2"></textarea></label>
              <label><span>知识点编码（逗号分隔，可空）</span><input v-model="questionForm.kpCodes" class="native-input" /></label>
            </div>
            <div class="form-actions">
              <button type="button" class="btn primary" :disabled="actionLoading" @click="saveQuestion">保存题目</button>
              <button type="button" class="btn" @click="showQuestionForm = false">取消</button>
            </div>
          </div>

          <div v-for="q in filteredQuestions" :key="String(q.id)" class="question-row">
            <!-- 阶段 61：题干区独占剩余宽度并允许收缩，操作按钮组固定不换行，避免「删除」被挤到第二行 -->
            <div class="q-main">
              <div class="tag-row">
                <span class="tag">{{ TYPE_LABELS[String(q.type)] || String(q.type) }}</span>
                <span class="tag" :class="String(q.status)">{{ QUESTION_STATUS_LABELS[String(q.status)] || String(q.status) }}</span>
                <span class="tag">难度 {{ String(q.difficulty) }}</span>
                <span v-if="Array.isArray(q.knowledge_point_ids) && (q.knowledge_point_ids as string[]).length" class="tag">知识点：{{ (q.knowledge_point_ids as string[]).map(kpTitle).join('、') }}</span>
              </div>
              <p class="q-stem">{{ String(q.stem) }}</p>
            </div>
            <div class="ops">
              <button type="button" class="btn" @click="openQuestionForm(q)">编辑</button>
              <button v-if="String(q.status) !== 'approved'" type="button" class="btn primary" @click="reviewQuestion(q, 'approved')">通过</button>
              <button v-if="String(q.status) !== 'expired'" type="button" class="btn" @click="reviewQuestion(q, 'expired')">停用</button>
              <button type="button" class="btn danger" @click="removeQuestion(q)">删除</button>
            </div>
          </div>
          <div v-if="filteredQuestions.length === 0" class="muted">暂无符合条件的题目。</div>
        </div>
      </section>

      <!-- 试卷与考试管理 -->
      <section v-if="activeTab === 'exams'" class="panel">
        <div class="card">
          <div class="panel-head">
            <h2>试卷管理</h2>
            <div class="ops">
              <button type="button" class="btn" @click="loadExams">刷新</button>
              <button type="button" class="btn primary" @click="openExamForm()">新建试卷</button>
            </div>
          </div>

          <div v-if="showExamForm" class="edit-box">
            <h3>{{ editingExamId ? '编辑试卷' : '新建试卷' }}</h3>
            <div class="form-grid">
              <label class="span-2"><span>试卷标题</span><input v-model="examForm.title" class="native-input" /></label>
              <label class="span-2"><span>说明</span><input v-model="examForm.description" class="native-input" /></label>
              <label><span>及格分</span><input v-model.number="examForm.pass_score" type="number" class="native-input" /></label>
              <label><span>时长（分钟）</span><input v-model.number="examForm.duration_minutes" type="number" class="native-input" /></label>
              <label><span>考试模式</span>
                <select v-model="examForm.exam_mode" class="native-select">
                  <option value="standard">普通测验（明示可查资料）</option>
                  <option value="focus">专注模式（隐藏侧栏与主对话/切屏限制）</option>
                </select>
              </label>
              <label><span>状态</span>
                <select v-model="examForm.status" class="native-select">
                  <option value="published">已发布</option>
                  <option value="draft">草稿</option>
                  <option value="archived">已归档</option>
                </select>
              </label>
              <label><span>开考时间（可空）</span><input v-model="examForm.start_at" type="datetime-local" class="native-input" /></label>
              <label><span>截止时间（可空）</span><input v-model="examForm.end_at" type="datetime-local" class="native-input" /></label>
              <label><span>可考次数（0 不限）</span><input v-model.number="examForm.max_attempts" type="number" class="native-input" /></label>
              <label><span>发布范围</span>
                <select v-model="examForm.scope_type" class="native-select">
                  <option value="all">全员</option>
                  <option value="users">指定员工</option>
                  <option value="position">指定岗位</option>
                </select>
              </label>
              <label v-if="examForm.scope_type === 'users'" class="span-2"><span>选择员工（可多选）</span>
                <select v-model="selectedTargetUserIds" multiple class="native-select multi-select">
                  <option v-for="u in users" :key="String(u.id)" :value="String(u.id)">{{ String(u.name || u.email) }}</option>
                </select>
              </label>
              <label v-if="examForm.scope_type === 'position'" class="span-2"><span>选择岗位（可多选）</span>
                <select v-model="selectedTargetPositions" multiple class="native-select multi-select">
                  <option v-for="p in positions" :key="String(p.code)" :value="String(p.code)">{{ String(p.name) }}（{{ String(p.code) }}）</option>
                </select>
              </label>
              <label><span>专注模式切屏阈值</span><input v-model.number="examForm.focus_violation_limit" type="number" min="1" class="native-input" /></label>
              <div class="checkbox-group">
                <label><input v-model="examForm.shuffle_questions" type="checkbox" /> 题目乱序</label>
                <label><input v-model="examForm.shuffle_options" type="checkbox" /> 选项乱序</label>
              </div>
            </div>

            <div v-if="!editingExamId" class="build-box">
              <strong>组卷方式</strong>
              <div class="ops">
                <label><input v-model="examBuildMode" type="radio" value="manual" /> 手动勾选题目</label>
                <label><input v-model="examBuildMode" type="radio" value="blueprint" /> 按蓝图自动抽题</label>
              </div>
              <div v-if="examBuildMode === 'manual'" class="question-picker">
                <label v-for="q in questions" :key="String(q.id)" class="pick-line">
                  <input v-model="selectedQuestionIds" type="checkbox" :value="String(q.id)" />
                  <span>[{{ TYPE_LABELS[String(q.type)] || String(q.type) }}] {{ String(q.stem) }}</span>
                </label>
                <div v-if="questions.length === 0" class="muted">题库暂无已审核题目。</div>
              </div>
              <div v-else class="form-grid">
                <label><span>总题数</span><input v-model.number="examForm.blueprint_count" type="number" class="native-input" /></label>
                <label v-for="t in JOB_TYPES" :key="t"><span>{{ TYPE_LABELS[t] }} 数量</span>
                  <input v-model.number="blueprintCounts[t]" type="number" min="0" class="native-input" />
                </label>
              </div>
            </div>

            <div class="form-actions">
              <button type="button" class="btn primary" :disabled="actionLoading" @click="saveExam">保存试卷</button>
              <button type="button" class="btn" @click="showExamForm = false">取消</button>
            </div>
          </div>

          <table class="data-table">
            <thead><tr><th>标题</th><th>状态</th><th>模式</th><th>题数/时长/及格</th><th>范围</th><th>时间窗</th><th>次数</th><th>操作</th></tr></thead>
            <tbody>
              <tr v-for="exam in exams" :key="String(exam.id)">
                <td>{{ String(exam.title) }}</td>
                <td><span class="tag" :class="String(exam.status)">{{ STATUS_LABELS[String(exam.status)] || String(exam.status) }}</span></td>
                <td>{{ exam.exam_mode === 'focus' ? '专注模式' : '普通测验' }}<span v-if="exam.shuffle_questions" class="muted"> · 题乱序</span><span v-if="exam.shuffle_options" class="muted"> · 选项乱序</span></td>
                <td>{{ String(exam.question_count) }} / {{ String(exam.duration_minutes) }}分 / {{ String(exam.pass_score) }}分</td>
                <td>{{ exam.scope_type === 'users' ? `指定 ${(exam.target_user_ids as string[] || []).length} 人` : exam.scope_type === 'position' ? `岗位 ${(exam.target_position_codes as string[] || []).length} 个` : '全员' }}</td>
                <td>{{ exam.start_at ? formatTime(exam.start_at) : '不限' }} ~ {{ exam.end_at ? formatTime(exam.end_at) : '不限' }}</td>
                <td>{{ Number(exam.max_attempts || 0) > 0 ? `${exam.max_attempts} 次` : '不限' }}</td>
                <td class="ops">
                  <button type="button" class="btn" @click="openExamForm(exam)">编辑</button>
                  <button v-if="String(exam.status) !== 'published'" type="button" class="btn primary" @click="setExamStatus(exam, 'published')">发布</button>
                  <button v-if="String(exam.status) !== 'archived'" type="button" class="btn" @click="setExamStatus(exam, 'archived')">归档</button>
                  <button type="button" class="btn danger" @click="removeExam(exam)">删除</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- 主观题复核 -->
      <section v-if="activeTab === 'reviews'" class="panel">
        <div class="card">
          <div class="panel-head">
            <h2>主观题待人工复核</h2>
            <button type="button" class="btn" @click="loadReviews">刷新</button>
          </div>
          <div v-if="pendingReviews.length === 0" class="muted">暂无待复核的主观题作答。</div>
          <div v-for="item in pendingReviews" :key="String(item.answer_id)" class="review-card">
            <h3>{{ String(item.exam_title) }} · {{ String(item.user_name || item.user_id) }} · {{ TYPE_LABELS[String(item.question_type)] || String(item.question_type) }}</h3>
            <p class="q-stem">{{ String(item.stem) }}</p>
            <p><strong>学员作答：</strong>{{ readableAnswer(item.answer) }}</p>
            <p class="muted"><strong>参考答案：</strong>{{ readableAnswer(item.reference_answer || item.standard_answer) === '未作答' ? '未配置' : readableAnswer(item.reference_answer || item.standard_answer) }}</p>
            <div v-if="Array.isArray(item.scoring_points) && (item.scoring_points as Row[]).length" class="muted">
              <strong>评分要点：</strong>
              <ul>
                <li v-for="(pt, pidx) in (item.scoring_points as Row[])" :key="pidx">{{ pointLabel(pt) }}</li>
              </ul>
            </div>
            <p v-if="Array.isArray(item.keywords) && (item.keywords as string[]).length" class="muted"><strong>关键词：</strong>{{ (item.keywords as string[]).join('、') }}</p>
            <p class="muted"><strong>AI 初评：</strong>{{ Number(item.score).toFixed(1) }} / {{ Number(item.max_score).toFixed(1) }} 分（{{ GRADING_METHOD_LABELS[String(item.grading_method)] || String(item.grading_method) }}<span v-if="item.ai_confidence !== null">，置信度 {{ item.ai_confidence }}</span>）· {{ String(item.feedback) }}</p>
            <div class="inline-form">
              <label><span>复核分数（0 - {{ String(item.max_score) }}）</span>
                <input v-model.number="reviewForms[String(item.answer_id)].score" type="number" class="native-input" />
              </label>
              <label class="grow"><span>复核备注</span>
                <input v-model="reviewForms[String(item.answer_id)].note" class="native-input" placeholder="填写改分依据，将留痕" />
              </label>
              <button type="button" class="btn primary" :disabled="actionLoading" @click="submitReview(item)">提交复核</button>
            </div>
          </div>
        </div>
      </section>

      <!-- 培训任务 -->
      <section v-if="activeTab === 'assignments'" class="panel">
        <div class="card">
          <h2>指派培训任务</h2>
          <div class="form-grid">
            <label><span>指派员工</span>
              <select v-model="newAssignment.user_id" class="native-select">
                <option value="">请选择</option>
                <option v-for="u in users" :key="String(u.id)" :value="String(u.id)">{{ String(u.name || u.email) }}</option>
              </select>
            </label>
            <label><span>任务标题</span><input v-model="newAssignment.title" class="native-input" /></label>
            <label><span>截止天数</span><input v-model.number="newAssignment.due_days" type="number" class="native-input" /></label>
            <label class="span-2"><span>指定课程（可多选）</span>
              <select v-model="newAssignment.course_ids" multiple class="native-select multi-select">
                <option v-for="c in courses" :key="String(c.id)" :value="String(c.id)">{{ String(c.title) }}</option>
              </select>
            </label>
            <label class="span-2"><span>指定题目（可多选）</span>
              <select v-model="newAssignment.question_ids" multiple class="native-select multi-select">
                <option v-for="q in questions" :key="String(q.id)" :value="String(q.id)">{{ String(q.stem).slice(0, 40) }}</option>
              </select>
            </label>
            <label class="span-2"><span>指定陪练场景（可多选）</span>
              <select v-model="newAssignment.scenario_ids" multiple class="native-select multi-select">
                <option v-for="s in scenarios" :key="String(s.id)" :value="String(s.id)">{{ String(s.title) }}</option>
              </select>
            </label>
          </div>
          <div class="form-actions"><button type="button" class="btn primary" :disabled="actionLoading" @click="createAssignment">指派任务</button></div>
        </div>

        <div class="card">
          <div class="panel-head">
            <h2>全部培训任务</h2>
            <button type="button" class="btn" @click="loadAssignments">刷新</button>
          </div>
          <table class="data-table">
            <thead><tr><th>员工</th><th>标题</th><th>状态</th><th>来源</th><th>截止时间</th></tr></thead>
            <tbody>
              <tr v-for="item in assignments" :key="String(item.id)">
                <td>{{ String(item.user_name || item.user_id) }}</td>
                <td>{{ String(item.title) }}</td>
                <td><span class="tag" :class="String(item.status)">{{ ASSIGNMENT_STATUS_LABELS[String(item.status)] || String(item.status) }}</span></td>
                <td>{{ ASSIGNMENT_SOURCE_LABELS[String(item.source)] || String(item.source) }}</td>
                <td>{{ formatTime(item.due_at) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- 阶段 61：陪练场景管理 -->
      <section v-if="activeTab === 'scenarios'" class="panel">
        <div class="card">
          <div class="panel-head">
            <h2>陪练场景</h2>
            <div class="ops">
              <button v-if="canWrite" type="button" class="btn primary" @click="openScenarioForm()">新增陪练场景</button>
              <button type="button" class="btn" @click="loadScenarios">刷新</button>
            </div>
          </div>
          <p class="muted">陪练场景是 AI 陪练的任务模板：配置角色、背景、开场白、评分项与关联知识点；草稿/归档场景仅管理端可见，发布后员工端「AI 陪练」与官方智能体「AI 陪练教练」同步生效。</p>
          <div v-if="!canWrite" class="muted">当前账号仅有培训审核权限，不能新增或修改陪练场景。</div>

          <div v-if="showScenarioForm && canWrite" class="edit-box">
            <h3>{{ scenarioForm.id ? '编辑陪练场景' : '新增陪练场景' }}</h3>
            <div class="form-grid">
              <label><span>场景标题</span><input v-model="scenarioForm.title" class="native-input" placeholder="如：客户质疑估价偏低" /></label>
              <label v-if="!scenarioForm.id"><span>场景编码（可空）</span><input v-model="scenarioForm.code" class="native-input" placeholder="留空自动生成" /></label>
              <label><span>AI 扮演角色</span><input v-model="scenarioForm.role" class="native-input" placeholder="如：情绪激动的客户" /></label>
              <label><span>学员扮演角色</span><input v-model="scenarioForm.customerRole" class="native-input" placeholder="如：估价师" /></label>
              <label><span>状态</span>
                <select v-model="scenarioForm.status" class="native-select">
                  <option value="draft">草稿</option>
                  <option value="published">已发布</option>
                  <option value="archived">已归档</option>
                </select>
              </label>
              <label><span>建议对话轮数</span><input v-model.number="scenarioForm.turns" type="number" min="1" max="50" class="native-input" /></label>
              <label class="span-2"><span>场景背景</span><textarea v-model="scenarioForm.background" class="native-textarea" rows="3" placeholder="描述业务场景与冲突点"></textarea></label>
              <label class="span-2"><span>AI 开场白</span><textarea v-model="scenarioForm.opening" class="native-textarea" rows="2" placeholder="陪练开始时 AI 说的第一句话"></textarea></label>
            </div>

            <h3>评分项（Rubric）</h3>
            <div v-for="(item, idx) in scenarioForm.criteria" :key="idx" class="criteria-row">
              <input v-model="item.name" class="native-input" placeholder="评分项名称（如：政策依据）" />
              <input v-model.number="item.weight" type="number" min="0.1" max="10" step="0.1" class="native-input narrow-input" title="权重" placeholder="权重" />
              <input v-model="item.description" class="native-input" placeholder="评分要点描述（供 AI 语义评分参考）" />
              <input v-model="item.keywords" class="native-input" placeholder="关键词（顿号/逗号分隔，用于兜底评分）" />
              <button type="button" class="btn danger" :disabled="scenarioForm.criteria.length <= 1" @click="removeScenarioCriterion(idx)">删除</button>
            </div>
            <div class="form-actions"><button type="button" class="btn" @click="addScenarioCriterion">+ 添加评分项</button></div>

            <h3>关联知识点</h3>
            <div v-if="knowledgePoints.length === 0" class="muted">暂无知识点，请先到「岗位与知识点」页签创建。</div>
            <div v-else class="check-grid">
              <label v-for="kp in knowledgePoints" :key="String(kp.id)">
                <input type="checkbox" :checked="scenarioForm.knowledgePointIds.includes(String(kp.id))" @change="toggleScenarioKp(String(kp.id))" />
                {{ String(kp.title) }}
              </label>
            </div>

            <div class="form-actions">
              <button type="button" class="btn primary" :disabled="actionLoading" @click="saveScenario">保存场景</button>
              <button type="button" class="btn" @click="showScenarioForm = false">取消</button>
            </div>
          </div>

          <table class="data-table">
            <thead><tr><th>场景标题</th><th>编码</th><th>AI 角色</th><th>学员角色</th><th>评分项</th><th>关联知识点</th><th>状态</th><th>操作</th></tr></thead>
            <tbody>
              <tr v-for="sc in manageScenarios" :key="String(sc.id)">
                <td>{{ String(sc.title) }}</td>
                <td>{{ String(sc.code) }}</td>
                <td>{{ String(sc.role) }}</td>
                <td>{{ String(sc.customer_role) }}</td>
                <td>{{ ((sc.rubric as Row)?.criteria as Row[] | undefined)?.length || 0 }} 项</td>
                <td>{{ (sc.knowledge_point_ids as string[] | undefined)?.map((id) => kpTitle(id)).join('、') || '-' }}</td>
                <td><span class="tag" :class="String(sc.status)">{{ STATUS_LABELS[String(sc.status)] || String(sc.status) }}</span></td>
                <td class="ops">
                  <button v-if="canWrite" type="button" class="btn" @click="openScenarioForm(sc)">编辑</button>
                  <button v-if="canWrite && String(sc.status) !== 'published'" type="button" class="btn primary" @click="setScenarioStatus(sc, 'published')">发布</button>
                  <button v-if="canWrite && String(sc.status) === 'published'" type="button" class="btn" @click="setScenarioStatus(sc, 'draft')">转草稿</button>
                  <button v-if="canWrite && String(sc.status) !== 'archived'" type="button" class="btn" @click="setScenarioStatus(sc, 'archived')">归档</button>
                  <button v-if="canWrite" type="button" class="btn danger" @click="removeScenario(sc)">删除</button>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="manageScenarios.length === 0" class="muted">暂无陪练场景。</div>
        </div>
      </section>

      <!-- 阶段 61：岗位与知识点目录管理 -->
      <section v-if="activeTab === 'catalog'" class="panel">
        <div class="card">
          <div class="panel-head">
            <h2>岗位能力模型</h2>
            <div class="ops">
              <button v-if="canWrite" type="button" class="btn primary" @click="openPosForm()">新增岗位</button>
              <button type="button" class="btn" @click="loadCurrentTab">刷新</button>
            </div>
          </div>
          <p class="muted">岗位决定学习路径推荐、岗位范围考试与培训任务匹配；可配置岗位要求的知识点与要求等级。</p>
          <div v-if="!canWrite" class="muted">当前账号仅有培训审核权限，不能新增或修改岗位。</div>

          <div v-if="showPosForm && canWrite" class="edit-box">
            <h3>{{ posForm.id ? '编辑岗位' : '新增岗位' }}</h3>
            <div class="form-grid">
              <label><span>岗位名称</span><input v-model="posForm.name" class="native-input" placeholder="如：估价师" /></label>
              <label v-if="!posForm.id"><span>岗位编码（可空）</span><input v-model="posForm.code" class="native-input" placeholder="留空自动生成" /></label>
              <label class="span-2"><span>岗位说明</span><input v-model="posForm.description" class="native-input" /></label>
            </div>
            <h3>岗位要求知识点</h3>
            <div v-if="knowledgePoints.length === 0" class="muted">暂无知识点，请先在下方创建。</div>
            <div v-for="(pt, idx) in posForm.points" :key="idx" class="criteria-row pos-point-row">
              <select v-model="pt.knowledgePointId" class="native-select">
                <option value="" disabled>选择知识点</option>
                <option v-for="kp in knowledgePoints" :key="String(kp.id)" :value="String(kp.id)">{{ String(kp.title) }}</option>
              </select>
              <select v-model.number="pt.requiredLevel" class="native-select narrow-input">
                <option :value="1">了解</option>
                <option :value="2">掌握</option>
                <option :value="3">精通</option>
              </select>
              <button type="button" class="btn danger" @click="removePosPoint(idx)">移除</button>
            </div>
            <div class="form-actions"><button type="button" class="btn" :disabled="knowledgePoints.length === 0" @click="addPosPoint">+ 添加知识点要求</button></div>
            <div class="form-actions">
              <button type="button" class="btn primary" :disabled="actionLoading" @click="savePosition">保存岗位</button>
              <button type="button" class="btn" @click="showPosForm = false">取消</button>
            </div>
          </div>

          <table class="data-table">
            <thead><tr><th>岗位名称</th><th>编码</th><th>说明</th><th>要求知识点</th><th>操作</th></tr></thead>
            <tbody>
              <tr v-for="pos in positions" :key="String(pos.id)">
                <td>{{ String(pos.name) }}</td>
                <td>{{ String(pos.code) }}</td>
                <td>{{ String(pos.description || '-') }}</td>
                <td>
                  {{ ((pos.knowledge_points as Row[] | undefined) || []).map((item) => `${String(item.title)}（${LEVEL_LABELS[Number(item.required_level)] || String(item.required_level)}）`).join('、') || '-' }}
                </td>
                <td class="ops">
                  <button v-if="canWrite" type="button" class="btn" @click="openPosForm(pos)">编辑</button>
                  <button v-if="canWrite" type="button" class="btn danger" @click="removePosition(pos)">删除</button>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="positions.length === 0" class="muted">暂无岗位。</div>
        </div>

        <div class="card">
          <div class="panel-head">
            <h2>知识点目录</h2>
            <div class="ops">
              <button v-if="canWrite" type="button" class="btn primary" @click="openKpForm()">新增知识点</button>
              <button type="button" class="btn" @click="loadCurrentTab">刷新</button>
            </div>
          </div>
          <p class="muted">知识点贯穿课程、题库、岗位能力模型与陪练场景，并可关联资料库文档作为学习依据。</p>
          <div v-if="!canWrite" class="muted">当前账号仅有培训审核权限，不能新增或修改知识点。</div>

          <div v-if="showKpForm && canWrite" class="edit-box">
            <h3>{{ kpForm.id ? '编辑知识点' : '新增知识点' }}</h3>
            <div class="form-grid">
              <label><span>知识点标题</span><input v-model="kpForm.title" class="native-input" placeholder="如：市场比较法操作要点" /></label>
              <label v-if="!kpForm.id"><span>知识点编码（可空）</span><input v-model="kpForm.code" class="native-input" placeholder="留空自动生成" /></label>
              <label><span>所属空间</span>
                <select v-model="kpForm.space" class="native-select">
                  <option v-for="(label, key) in SPACE_LABELS" :key="key" :value="key">{{ label }}</option>
                </select>
              </label>
              <label class="span-2"><span>知识点说明</span><textarea v-model="kpForm.description" class="native-textarea" rows="2"></textarea></label>
            </div>
            <h3>关联知识库文档</h3>
            <div v-if="libraryDocuments.length === 0" class="muted">暂无可关联的知识库文档，请先在「资料库」上传或导入文档。</div>
            <div v-else class="check-grid check-grid-scroll">
              <label v-for="doc in libraryDocuments" :key="String(doc.id)">
                <input type="checkbox" :checked="kpForm.sourceDocumentIds.includes(String(doc.id))" @change="toggleKpDoc(String(doc.id))" />
                {{ String(doc.title) }}
                <span class="muted">（{{ String(doc.scope) === 'platform' ? '平台公共库' : '企业库' }}）</span>
              </label>
            </div>
            <div class="form-actions">
              <button type="button" class="btn primary" :disabled="actionLoading" @click="saveKp">保存知识点</button>
              <button type="button" class="btn" @click="showKpForm = false">取消</button>
            </div>
          </div>

          <table class="data-table">
            <thead><tr><th>知识点标题</th><th>编码</th><th>所属空间</th><th>说明</th><th>关联资料库文档</th><th>操作</th></tr></thead>
            <tbody>
              <tr v-for="kp in knowledgePoints" :key="String(kp.id)">
                <td>{{ String(kp.title) }}</td>
                <td>{{ String(kp.code) }}</td>
                <td>{{ SPACE_LABELS[String(kp.space)] || String(kp.space) }}</td>
                <td>{{ String(kp.description || '-') }}</td>
                <td>{{ ((kp.source_document_ids as string[] | undefined) || []).map((id) => docTitle(id)).join('、') || '-' }}</td>
                <td class="ops">
                  <button v-if="canWrite" type="button" class="btn" @click="openKpForm(kp)">编辑</button>
                  <button v-if="canWrite" type="button" class="btn danger" @click="removeKp(kp)">删除</button>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="knowledgePoints.length === 0" class="muted">暂无知识点。</div>
        </div>
      </section>

      <!-- 员工岗位 -->
      <section v-if="activeTab === 'users'" class="panel">
        <div class="card">
          <div class="panel-head">
            <h2>员工培训岗位</h2>
            <button type="button" class="btn" @click="loadUsers">刷新</button>
          </div>
          <p class="muted">岗位配置用于岗位范围考试与学习路径推荐；员工本人也可在培训中心自行设置。</p>
          <div v-for="user in users" :key="String(user.id)" class="user-row">
            <div>
              <strong>{{ String(user.name || user.email) }}</strong>
              <span class="muted"> {{ String(user.email || '') }}</span>
            </div>
            <div class="position-checks">
              <label v-for="p in positions" :key="String(p.code)">
                <input
                  type="checkbox"
                  :checked="(userPositionDrafts[String(user.id)] || []).includes(String(p.code))"
                  @change="toggleUserPosition(String(user.id), String(p.code))"
                />
                {{ String(p.name) }}
              </label>
            </div>
            <button type="button" class="btn primary" :disabled="actionLoading" @click="saveUserPositions(user)">保存岗位</button>
          </div>
          <div v-if="users.length === 0" class="muted">暂无可配置员工。</div>
        </div>
      </section>

      <!-- 报告质检工作台 -->
      <section v-if="activeTab === 'workflow'" class="panel">
        <div class="card">
          <h2>发起报告质检</h2>
          <div class="form-grid">
            <label><span>报告 ID</span><input v-model="workflowForm.reportId" class="native-input" /></label>
            <label><span>报告标题</span><input v-model="workflowForm.reportTitle" class="native-input" /></label>
            <label class="span-2"><span>报告正文</span><textarea v-model="workflowForm.reportText" class="native-textarea" rows="6"></textarea></label>
          </div>
          <div class="form-actions"><button type="button" class="btn primary" :disabled="actionLoading" @click="startWorkflow">启动质检</button></div>
        </div>
        <div class="card">
          <div class="panel-head">
            <h2>质检记录</h2>
            <button type="button" class="btn" @click="loadWorkflows">刷新</button>
          </div>
          <div v-for="run in workflowList" :key="String(run.id || run.run_id)" class="workflow-row">
            <div class="workflow-summary">
              <strong>{{ String(run.report_title || '未命名报告') }}</strong>
              <span class="muted">报告编号：{{ String(run.report_id || '-') }} · 运行编号：{{ String(run.id || run.run_id || '').slice(0, 8) }}</span>
            </div>
            <span class="tag">{{ WORKFLOW_STATUS_LABELS[String(run.status || run.stage || '')] || String(run.status || run.stage || '') }}</span>
            <button type="button" class="btn" @click="viewWorkflow(String(run.id || run.run_id))">查看</button>
          </div>
          <div v-if="workflowList.length === 0" class="muted">暂无质检记录。</div>
        </div>
        <div v-if="activeWorkflow" class="card workflow-detail">
          <div class="panel-head">
            <h2>质检详情 · {{ String(activeWorkflow.report_title || '未命名报告') }}</h2>
            <button type="button" class="btn" @click="activeWorkflow = null">关闭</button>
          </div>
          <div class="workflow-meta">
            <span class="tag">{{ WORKFLOW_STATUS_LABELS[String(activeWorkflow.status || '')] || String(activeWorkflow.status || '') }}</span>
            <span class="muted">报告编号：{{ String(activeWorkflow.report_id || '-') }} · 复核编号：{{ String(activeWorkflow.review_id || '-') }}</span>
          </div>
          <h3>发现问题（{{ ((activeWorkflow.issues as Row[]) || []).length }}）</h3>
          <div v-if="((activeWorkflow.issues as Row[]) || []).length === 0" class="muted">未发现规则或审核问题。</div>
          <div v-for="(issue, idx) in ((activeWorkflow.issues as Row[]) || [])" :key="idx" class="issue-card">
            <div class="issue-head">
              <span class="tag" :class="String(issue.severity || 'medium')">{{ SEVERITY_LABELS[String(issue.severity || 'medium')] || '中风险' }}</span>
              <strong>{{ String(issue.title || issue.message || issue.code || '质检问题') }}</strong>
            </div>
            <p v-if="issue.evidence"><strong>依据：</strong>{{ String(issue.evidence) }}</p>
            <p v-if="issue.suggestion"><strong>建议：</strong>{{ String(issue.suggestion) }}</p>
          </div>
          <template v-if="((activeWorkflow.knowledge_points as Row[]) || []).length > 0">
            <h3>薄弱知识点</h3>
            <div class="tag-row">
              <span v-for="(point, idx) in (activeWorkflow.knowledge_points as Row[])" :key="idx" class="tag">{{ String(point.title || point.code || '') }}</span>
            </div>
          </template>
          <p v-if="activeWorkflow.training_assignment_title"><strong>已生成补学任务：</strong>{{ String(activeWorkflow.training_assignment_title) }}</p>
          <p v-if="activeWorkflow.error" class="error-text">{{ String(activeWorkflow.error) }}</p>
          <div v-if="String(activeWorkflow.status) === 'waiting_approval'" class="inline-form">
            <select v-model="workflowDecision.decision" class="native-select">
              <option value="approve">通过</option>
              <option value="reject">退回修改</option>
            </select>
            <input v-model="workflowDecision.note" class="native-input" placeholder="复核备注" />
            <button type="button" class="btn primary" :disabled="actionLoading" @click="resumeWorkflow">提交复核决策</button>
          </div>
          <p v-else class="muted">该流程人工复核已完成，当前状态：{{ WORKFLOW_STATUS_LABELS[String(activeWorkflow.status || '')] || String(activeWorkflow.status || '') }}。</p>
        </div>
      </section>

      <!-- 知识检索测试台 -->
      <section v-if="activeTab === 'knowledge'" class="panel">
        <div class="card">
          <h2>知识检索测试台</h2>
          <p class="muted">调试用：直接检索企业知识库与平台公共库 RAG 结果（Dense 向量 + BM25 + RRF + 重排）。</p>
          <div class="inline-form">
            <input v-model="knowledgeQuery" class="native-input grow" placeholder="输入检索问题" />
            <select v-model="knowledgeSpace" class="native-select">
              <option value="">全部空间</option>
              <option v-for="opt in knowledgeOptions.spaces" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
            </select>
            <button type="button" class="btn primary" :disabled="actionLoading" @click="runKnowledgeSearch">检索</button>
          </div>
          <div v-if="knowledgeResult" class="knowledge-result">
            <div class="tag-row">
              <span v-for="reason in knowledgeDegradedReasons(knowledgeResult)" :key="reason" class="tag warn">降级原因：{{ knowledgeOptions.degraded_reasons[reason] || reason }}</span>
              <span v-if="knowledgeLatencyText(knowledgeResult)" class="tag">耗时 {{ knowledgeLatencyText(knowledgeResult) }}</span>
            </div>
            <div v-for="(chunk, idx) in ((knowledgeResult.chunks as Row[]) || [])" :key="String(knowledgeChunkCitation(chunk).chunk_id || idx)" class="chunk-card">
              <strong>{{ knowledgeChunkTitle(chunk) }}</strong>
              <div v-if="knowledgeChunkMeta(chunk)" class="chunk-meta muted">{{ knowledgeChunkMeta(chunk) }}</div>
              <p>{{ String(chunk.content || '').slice(0, 600) }}</p>
            </div>
            <div v-if="!Array.isArray(knowledgeResult.chunks) || (knowledgeResult.chunks as Row[]).length === 0" class="muted">未检索到相关内容。</div>
          </div>
        </div>
      </section>
    </template>
  </PageContainer>
</template>

<style scoped>
.manage-head h1 {
  margin: 0 0 6px;
  font-size: 22px;
}
.manage-head p {
  margin: 0 0 14px;
  color: var(--text-secondary);
  font-size: 13px;
}
.manage-tabs {
  display: flex;
  /* 阶段 61：页签条固定单行，窗口偏窄时横向滚动，不再换行把最后一个页签单独甩到第二行 */
  flex-wrap: nowrap;
  gap: 8px;
  margin-bottom: 14px;
  overflow-x: auto;
  /* 细滚动条，避免占高度 */
  scrollbar-width: thin;
}
.tab-btn {
  border: 1px solid var(--border);
  background: var(--panel-bg);
  border-radius: 999px;
  padding: 6px 14px;
  cursor: pointer;
  font-size: 13px;
}
/* 阶段 60 E2E 修复：管理端 9 个页签压缩横向内边距，保证同一行展示不再单独掉行 */
.manage-tabs .tab-btn {
  padding: 0 12px;
  font-size: 12.5px;
  /* 阶段 61：页签不参与压缩、文字不折行，宽度不够时由容器横向滚动 */
  flex: 0 0 auto;
  white-space: nowrap;
}
.tab-btn.active {
  border-color: var(--text-primary);
  background: var(--bg-surface);
  color: var(--text-primary);
}
.manage-alert {
  padding: 10px 12px;
  border-radius: 8px;
  margin-bottom: 12px;
  font-size: 13px;
}
.manage-alert.error {
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  color: var(--danger);
}
.manage-alert.ok {
  background: color-mix(in srgb, var(--ok) 12%, transparent);
  color: var(--ok);
}
.card {
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 14px;
  background: var(--panel-bg);
  margin-bottom: 12px;
}
.card h2 {
  margin: 0 0 10px;
  font-size: 16px;
}
.panel-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}
.panel-head h2 {
  margin: 0;
}
.stat-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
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
  font-size: 18px;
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
  vertical-align: top;
}
.ops {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 12px;
}
.form-grid label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--text-secondary);
}
.form-grid .span-2 {
  grid-column: 1 / -1;
}
.form-actions {
  display: flex;
  gap: 8px;
  margin-top: 10px;
}
.edit-box {
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 12px;
  margin: 10px 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.edit-box h3 {
  margin: 0;
  font-size: 14px;
}
.edit-box label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--text-secondary);
}
/* 阶段 60 E2E 修复：答卷详情弹窗加宽以便阅读题目与评分要点 */
.attempt-detail-modal {
  width: min(920px, 100%);
}
.lesson-row,
.question-row,
.review-card,
.workflow-row,
.user-row,
.answer-block {
  border-top: 1px solid var(--bg-surface);
  padding: 10px 0;
}
.lesson-row-head {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  align-items: center;
}
.question-row {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  align-items: flex-start;
}
/* 阶段 61：题干区占据剩余宽度，min-width: 0 允许长文本换行而不是把右侧按钮区挤到换行 */
.question-row .q-main {
  flex: 1;
  min-width: 0;
}
/* 阶段 61：题目行操作按钮固定单行右对齐，不允许被长题干或知识点标签挤成两行 */
.question-row .ops {
  flex-shrink: 0;
  flex-wrap: nowrap;
  justify-content: flex-end;
}
.q-stem {
  margin: 6px 0;
  font-size: 14px;
  line-height: 1.6;
}
.review-card h3 {
  margin: 0 0 6px;
  font-size: 14px;
}
.review-card .inline-form label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}
.review-card .inline-form .grow {
  flex: 1;
}
.checkbox-group {
  display: flex;
  gap: 14px;
  align-items: center;
  font-size: 13px;
}
.build-box {
  margin: 10px 0;
  padding: 10px;
  border: 1px dashed var(--border-strong);
  border-radius: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.question-picker {
  max-height: 220px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.pick-line {
  flex-direction: row !important;
  align-items: flex-start;
  gap: 6px;
  font-size: 12px;
}
.multi-select {
  min-height: 90px;
}
.user-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
  justify-content: space-between;
}
.position-checks {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 12px;
}
.position-checks label {
  display: flex;
  gap: 4px;
  align-items: center;
}
.workflow-row {
  display: flex;
  gap: 10px;
  align-items: center;
}
.workflow-summary {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.workflow-detail {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.workflow-detail h3 {
  margin: 4px 0 0;
  font-size: 14px;
}
.workflow-meta,
.issue-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.issue-card {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px;
  font-size: 13px;
}
.issue-card p {
  margin: 6px 0 0;
  line-height: 1.6;
  color: var(--text-secondary);
}
.error-text {
  color: var(--danger);
  font-size: 13px;
}
.json-box {
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px;
  font-size: 12px;
  max-height: 320px;
  overflow: auto;
}
.knowledge-result {
  margin-top: 12px;
}
.chunk-card {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px;
  margin-top: 8px;
  font-size: 13px;
}
.chunk-card p {
  margin: 6px 0 0;
  line-height: 1.6;
  color: var(--text-secondary);
}
.chunk-meta {
  margin-top: 2px;
  font-size: 12px;
}
.tag-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.tag {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: 12px;
}
.tag.approved,
.tag.published,
.tag.graded {
  background: color-mix(in srgb, var(--ok) 12%, transparent);
  color: var(--ok);
}
.tag.draft,
.tag.expired,
.tag.pending_review,
.tag.archived {
  background: var(--panel-bg)beb;
  color: var(--warn);
}
.tag.error,
.tag.failed {
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  color: var(--danger);
}
.muted {
  color: var(--text-secondary);
  font-size: 12px;
}
.grow {
  flex: 1;
}
.btn.danger {
  border-color: color-mix(in srgb, var(--danger) 40%, var(--border));
  color: var(--danger);
}
/* 阶段 61：陪练评分项、岗位要求与文档多选布局 */
.criteria-row {
  display: grid;
  grid-template-columns: minmax(0, 1.1fr) 88px minmax(0, 1.3fr) minmax(0, 1.3fr) auto;
  gap: 8px;
  align-items: center;
  margin-bottom: 8px;
}
.pos-point-row {
  grid-template-columns: minmax(0, 1fr) 120px auto;
}
.criteria-row .native-input,
.criteria-row .native-select {
  width: 100%;
  min-width: 0;
}
.check-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  margin-bottom: 10px;
  font-size: 13px;
}
.check-grid label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.check-grid-scroll {
  max-height: 180px;
  overflow-y: auto;
}
.data-table td.ops {
  flex-wrap: nowrap;
  white-space: nowrap;
}
@media (max-width: 900px) {
  .form-grid {
    grid-template-columns: 1fr;
  }
  .question-row {
    flex-direction: column;
  }
  .criteria-row,
  .pos-point-row {
    grid-template-columns: 1fr;
  }
}
</style>