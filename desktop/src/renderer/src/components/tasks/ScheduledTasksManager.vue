<template>
  <!-- 定时任务管理（阶段 8）：与主进程调度服务和本地 SQLite 共用同一份任务数据 -->
  <div class="st-panel">
    <!-- 说明与新建入口 -->
    <div class="st-toolbar">
      <p class="st-desc">定时任务保存在本地，应用运行期间到点自动执行；应用重启后会恢复中断任务并补跑错过时间的任务。每次运行都会新建一条会话便于回看。</p>
      <button class="st-primary" type="button" @click="openCreate">新建定时任务</button>
    </div>

    <!-- 操作反馈 -->
    <div v-if="message" class="st-message" :class="{ error: messageError }">{{ message }}</div>

    <!-- 新建 / 编辑表单 -->
    <div v-if="formOpen" class="st-form">
      <div class="st-form-head">
        <span>{{ editingId ? '编辑定时任务' : '新建定时任务' }}</span>
        <button class="st-link" type="button" @click="closeForm">收起</button>
      </div>
      <!-- 名称 -->
      <label class="st-field">
        <span class="st-label">任务名称</span>
        <input v-model="form.name" class="st-input" type="text" maxlength="100" placeholder="例如：每天早上汇总房产市场动态" />
      </label>
      <!-- 提示词 -->
      <label class="st-field">
        <span class="st-label">提示词</span>
        <textarea v-model="form.prompt" class="st-textarea" rows="3" maxlength="8000" placeholder="到点后发给 Agent 的完整指令" />
      </label>
      <!-- 触发方式与表达式 -->
      <div class="st-row">
        <label class="st-field st-field-grow">
          <span class="st-label">触发方式</span>
          <select v-model="form.scheduleKind" class="st-select" @change="onKindChange">
            <option value="once">单次运行</option>
            <option value="interval">固定间隔</option>
            <option value="daily">每天</option>
            <option value="weekly">每周</option>
          </select>
        </label>
        <!-- 单次时间 -->
        <label v-if="form.scheduleKind === 'once'" class="st-field st-field-grow">
          <span class="st-label">运行时间</span>
          <input v-model="form.onceAt" class="st-input" type="datetime-local" />
        </label>
        <!-- 间隔分钟 -->
        <label v-else-if="form.scheduleKind === 'interval'" class="st-field st-field-grow">
          <span class="st-label">每隔（分钟）</span>
          <input v-model="form.intervalMinutes" class="st-input" type="number" min="1" max="43200" />
        </label>
        <!-- 每天时刻 -->
        <label v-else-if="form.scheduleKind === 'daily'" class="st-field st-field-grow">
          <span class="st-label">每天时间</span>
          <input v-model="form.dailyTime" class="st-input" type="time" />
        </label>
        <!-- 每周周几与时刻 -->
        <div v-else class="st-field st-field-grow">
          <span class="st-label">每周时间</span>
          <div class="st-inline">
            <select v-model="form.weekday" class="st-select">
              <option value="1">周一</option>
              <option value="2">周二</option>
              <option value="3">周三</option>
              <option value="4">周四</option>
              <option value="5">周五</option>
              <option value="6">周六</option>
              <option value="7">周日</option>
            </select>
            <input v-model="form.weeklyTime" class="st-input" type="time" />
          </div>
        </div>
      </div>
      <!-- 模型、工作模式与权限模式 -->
      <div class="st-row">
        <label class="st-field st-field-grow">
          <span class="st-label">使用模型</span>
          <select v-model="form.profileId" class="st-select">
            <option value="" disabled>请选择模型</option>
            <option v-for="model in models" :key="model.id" :value="model.id">{{ model.name }}</option>
          </select>
        </label>
        <label class="st-field st-field-grow">
          <span class="st-label">工作模式</span>
          <select v-model="form.mode" class="st-select">
            <option value="craft">执行模式</option>
            <option value="plan">规划模式</option>
            <option value="ask">问答模式</option>
          </select>
        </label>
        <label class="st-field st-field-grow">
          <span class="st-label">权限模式</span>
          <select v-model="form.permissionMode" class="st-select">
            <option value="on_demand">按需确认（无人值守时写操作会被拒绝）</option>
            <option value="allow_all">全部允许（自动授权）</option>
            <option value="always_ask">始终询问（无人值守时工具会被拒绝）</option>
          </select>
        </label>
      </div>
      <!-- 所属项目与启用 -->
      <div class="st-row">
        <label class="st-field st-field-grow">
          <span class="st-label">所属项目（可选）</span>
          <select v-model="form.projectId" class="st-select">
            <option value="">普通会话</option>
            <option v-for="project in projects.list" :key="project.id" :value="project.id">{{ project.name }}</option>
          </select>
        </label>
        <label class="st-check">
          <input v-model="form.enabled" type="checkbox" />
          <span>创建后立即启用自动调度</span>
        </label>
      </div>
      <div class="st-form-foot">
        <button class="st-ghost" type="button" @click="closeForm">取消</button>
        <button class="st-primary" type="button" :disabled="saving || !canSubmit" @click="save">
          {{ saving ? '保存中…' : editingId ? '保存修改' : '创建任务' }}
        </button>
      </div>
    </div>

    <!-- 列表标题 -->
    <div class="st-list-head">当前任务（{{ tasks.length }}）</div>

    <!-- 加载中 -->
    <div v-if="loading" class="st-empty">正在读取定时任务…</div>
    <!-- 空状态 -->
    <div v-else-if="tasks.length === 0" class="st-empty">还没有定时任务。点「新建定时任务」创建一条，支持单次、固定间隔、每天和每周。</div>
    <!-- 任务列表 -->
    <div v-else class="st-list">
      <div v-for="task in tasks" :key="task.id" class="st-item">
        <div class="st-item-top">
          <div class="st-item-main">
            <!-- 名称与状态 -->
            <div class="st-item-title">
              <span class="st-name">{{ task.name }}</span>
              <span class="st-status" :class="statusClass(task)">{{ statusText(task) }}</span>
              <span class="st-tag">{{ describeSchedule(task) }}</span>
            </div>
            <!-- 下次与上次运行 -->
            <div class="st-meta">
              <span>{{ nextRunText(task) }}</span>
              <span v-if="task.lastRunAt">上次：{{ formatTime(task.lastRunAt) }}</span>
              <span>模型：{{ modelName(task.profileId) }}</span>
              <span>模式：{{ modeLabel(task.mode) }} / {{ permissionLabel(task.permissionMode) }}</span>
              <span v-if="task.projectId">项目：{{ projectName(task.projectId) }}</span>
            </div>
            <!-- 提示词摘要 -->
            <div class="st-prompt">{{ task.prompt }}</div>
            <!-- 最近结果或错误 -->
            <div v-if="task.lastError" class="st-result error">最近错误：{{ task.lastError }}</div>
            <div v-else-if="task.lastResult" class="st-result">最近结果：{{ task.lastResult }}</div>
          </div>
          <!-- 操作按钮 -->
          <div class="st-actions">
            <button class="st-btn" type="button" :disabled="task.status === 'running'" @click="runNow(task.id)">
              {{ task.status === 'running' ? '运行中…' : '立即运行' }}
            </button>
            <button class="st-btn" type="button" @click="toggle(task)">{{ task.enabled ? '停用' : '启用' }}</button>
            <button class="st-btn" type="button" @click="openEdit(task)">编辑</button>
            <button class="st-btn" type="button" @click="toggleHistory(task.id)">
              {{ openHistoryId === task.id ? '收起历史' : '运行历史' }}
            </button>
            <button class="st-btn danger" type="button" @click="remove(task.id)">
              {{ deleteConfirmId === task.id ? '确认删除' : '删除' }}
            </button>
          </div>
        </div>
        <!-- 运行历史 -->
        <div v-if="openHistoryId === task.id" class="st-history">
          <div v-if="historyLoading" class="st-history-empty">正在读取运行历史…</div>
          <div v-else-if="historyRuns.length === 0" class="st-history-empty">还没有运行记录。</div>
          <div v-else class="st-history-list">
            <div v-for="run in historyRuns" :key="run.id" class="st-run">
              <div class="st-run-head">
                <span class="st-run-status" :class="run.status">{{ run.status === 'success' ? '成功' : '失败' }}</span>
                <span>{{ formatTime(run.startedAt) }}</span>
                <span>{{ Math.round(run.durationMs / 100) / 10 }} 秒</span>
                <span v-if="run.conversationId">会话：{{ run.conversationId.slice(0, 8) }}</span>
              </div>
              <div v-if="run.error" class="st-run-text error">{{ run.error }}</div>
              <div v-else class="st-run-text">{{ run.result || '无返回内容' }}</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
// Vue 生命周期与响应式工具
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
// 共享任务视图类型
import type {
  AgentMode,
  PermissionMode,
  ScheduledTaskRunView,
  ScheduledTaskScheduleKind,
  ScheduledTaskView
} from '@shared/models'
// 统一渲染层接口
import { desktopApi } from '../../api'
// 模型共享状态：与设置页模型列表、聊天页共用同一份数据源
import { useModels } from '../../composables/useModels'
// 项目共享状态：与侧栏项目分组共用同一份数据源
import { useProjectsStore } from '../../stores/projects'
// 全局确认弹窗：定时任务选择「全部允许」时无人值守自动授权风险更高，保存前需二次确认
import { askConfirm } from '../../composables/confirm'

// 模型列表与加载方法
const { models, loadModels } = useModels()
// 项目共享仓库
const projects = useProjectsStore()
// 任务列表
const tasks = ref<ScheduledTaskView[]>([])
// 是否正在首次加载
const loading = ref(false)
// 是否正在保存
const saving = ref(false)
// 操作反馈文案
const message = ref('')
// 操作反馈是否错误
const messageError = ref(false)
// 当前展开运行历史的定时任务 ID
const openHistoryId = ref('')
// 当前展开任务的历史记录
const historyRuns = ref<ScheduledTaskRunView[]>([])
// 是否加载历史中
const historyLoading = ref(false)
// 待二次确认删除的任务 ID
const deleteConfirmId = ref('')
// 删除二次确认计时器
let deleteResetTimer: number | null = null
// 轮询定时器
let pollTimer: number | null = null
// 是否正在拉取列表（防止轮询重入）
let loadingTasks = false

// 表单是否展开
const formOpen = ref(false)
// 正在编辑的任务 ID，空串表示新建
const editingId = ref('')
// 新建 / 编辑表单状态
const form = reactive({
  // 任务名称
  name: '',
  // 提示词
  prompt: '',
  // 触发方式
  scheduleKind: 'once' as ScheduledTaskScheduleKind,
  // 单次运行时间（datetime-local）
  onceAt: '',
  // 间隔分钟
  intervalMinutes: '30',
  // 每天时间
  dailyTime: '09:00',
  // 每周周几（1-7）
  weekday: '1',
  // 每周时间
  weeklyTime: '09:00',
  // 模型配置 ID
  profileId: '',
  // 工作模式
  mode: 'craft' as AgentMode,
  // 权限模式
  permissionMode: 'on_demand' as PermissionMode,
  // 所属项目 ID
  projectId: '',
  // 是否启用
  enabled: true
})

/** 表单是否可提交。 */
const canSubmit = computed(() => {
  // 名称、提示词与模型必填
  return Boolean(form.name.trim() && form.prompt.trim() && form.profileId)
})

/** 展示操作反馈。 */
function showMessage(text: string, error = false): void {
  // 更新文案
  message.value = text
  // 更新错误标记
  messageError.value = error
}

/** 补零到两位。 */
function pad(value: number): string {
  // 转字符串补齐
  return String(value).padStart(2, '0')
}

/** 把 ISO 时间格式化成月-日 时:分。 */
function formatTime(iso: string): string {
  // 解析时间
  const date = new Date(iso)
  // 非法值原样返回
  if (Number.isNaN(date.getTime())) return iso
  // 输出月-日 时:分
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 把 ISO 时间转成 datetime-local 输入值。 */
function toLocalInput(iso: string): string {
  // 解析时间
  const date = new Date(iso)
  // 非法值返回空串
  if (Number.isNaN(date.getTime())) return ''
  // 输出 YYYY-MM-DDTHH:mm
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 生成默认的单次时间：当前时间一小时后。 */
function defaultOnceAt(): string {
  // 当前时间加一小时
  const date = new Date(Date.now() + 60 * 60 * 1000)
  // 转成 datetime-local 格式
  return toLocalInput(date.toISOString())
}

/** 把任务周期转成中文描述。 */
function describeSchedule(task: ScheduledTaskView): string {
  // 单次任务
  if (task.scheduleKind === 'once') return `单次 ${formatTime(task.scheduleExpr)}`
  // 间隔任务
  if (task.scheduleKind === 'interval') return `每 ${task.scheduleExpr} 分钟`
  // 每天任务
  if (task.scheduleKind === 'daily') return `每天 ${task.scheduleExpr}`
  // 每周任务解析周几与时刻
  const matched = /^([1-7]),(.+)$/.exec(task.scheduleExpr)
  // 无法解析时原样展示
  if (!matched) return task.scheduleExpr
  // 周几中文名
  const names = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
  // 组合输出
  return `每${names[Number(matched[1]) - 1] || '周'} ${matched[2]}`
}

/** 任务状态文案。 */
function statusText(task: ScheduledTaskView): string {
  // 停用优先显示
  if (!task.enabled) return '已停用'
  // 运行中
  if (task.status === 'running') return '运行中'
  // 最近成功
  if (task.status === 'success') return '最近成功'
  // 最近失败
  if (task.status === 'error') return '最近失败'
  // 其他
  return '待运行'
}

/** 任务状态样式类。 */
function statusClass(task: ScheduledTaskView): string {
  // 停用
  if (!task.enabled) return 'idle'
  // 运行中
  if (task.status === 'running') return 'running'
  // 成功
  if (task.status === 'success') return 'success'
  // 失败
  if (task.status === 'error') return 'error'
  // 默认空闲
  return 'idle'
}

/** 下次运行时间说明。 */
function nextRunText(task: ScheduledTaskView): string {
  // 停用时说明
  if (!task.enabled) return '自动调度已停用'
  // 无下次时间（如单次已完成）
  if (!task.nextRunAt) return '不再自动触发'
  // 输出下次运行时间
  return `下次：${formatTime(task.nextRunAt)}`
}

/** 根据模型配置 ID 查显示名。 */
function modelName(profileId: string): string {
  // 在共享模型列表里找
  return models.value.find((item) => item.id === profileId)?.name || profileId || '未选择'
}

/** 根据项目 ID 查项目名。 */
function projectName(projectId: string): string {
  // 在共享项目列表里找
  return projects.list.find((item) => item.id === projectId)?.name || '已删除项目'
}

/** 工作模式中文名。 */
function modeLabel(mode: AgentMode): string {
  // 映射中文
  if (mode === 'plan') return '规划'
  // 问答
  if (mode === 'ask') return '问答'
  // 默认执行
  return '执行'
}

/** 权限模式中文名。 */
function permissionLabel(mode: PermissionMode): string {
  // 全部允许
  if (mode === 'allow_all') return '全部允许'
  // 始终询问
  if (mode === 'always_ask') return '始终询问'
  // 默认按需确认
  return '按需确认'
}

/** 静默拉取任务列表。 */
async function loadTasks(silent = false): Promise<void> {
  // 防止轮询重入
  if (loadingTasks) return
  // 标记加载中
  loadingTasks = true
  // 非静默时显示加载态
  if (!silent) loading.value = true
  try {
    // 调主进程读取
    const result = await desktopApi.listScheduledTasks()
    // 成功更新列表
    if (result.ok) tasks.value = result.tasks ?? []
    // 非静默失败提示
    else if (!silent) showMessage(result.message || '读取定时任务失败', true)
  } catch (error) {
    // 非静默异常提示
    if (!silent) showMessage(error instanceof Error ? error.message : '读取定时任务失败', true)
  } finally {
    // 退出加载中
    loadingTasks = false
    // 退出加载态
    if (!silent) loading.value = false
  }
}

/** 选择默认模型配置。 */
function pickDefaultProfile(): string {
  // 优先默认模型
  return models.value.find((item) => item.isDefault)?.id || models.value[0]?.id || ''
}

/** 打开新建表单。 */
function openCreate(): void {
  // 清空编辑 ID
  editingId.value = ''
  // 重置字段
  form.name = ''
  // 重置提示词
  form.prompt = ''
  // 默认单次
  form.scheduleKind = 'once'
  // 默认一小时后
  form.onceAt = defaultOnceAt()
  // 默认 30 分钟
  form.intervalMinutes = '30'
  // 默认每天 09:00
  form.dailyTime = '09:00'
  // 默认周一
  form.weekday = '1'
  // 默认每周 09:00
  form.weeklyTime = '09:00'
  // 默认模型
  form.profileId = pickDefaultProfile()
  // 默认执行模式
  form.mode = 'craft'
  // 默认按需确认
  form.permissionMode = 'on_demand'
  // 默认普通会话
  form.projectId = ''
  // 默认启用
  form.enabled = true
  // 展开表单
  formOpen.value = true
}

/** 打开编辑表单。 */
function openEdit(task: ScheduledTaskView): void {
  // 记录编辑 ID
  editingId.value = task.id
  // 回填名称
  form.name = task.name
  // 回填提示词
  form.prompt = task.prompt
  // 回填触发方式
  form.scheduleKind = task.scheduleKind
  // 回填单次时间
  if (task.scheduleKind === 'once') form.onceAt = toLocalInput(task.scheduleExpr)
  // 回填间隔分钟
  if (task.scheduleKind === 'interval') form.intervalMinutes = task.scheduleExpr
  // 回填每天时间
  if (task.scheduleKind === 'daily') form.dailyTime = task.scheduleExpr
  // 回填每周配置
  if (task.scheduleKind === 'weekly') {
    // 解析周几与时刻
    const matched = /^([1-7]),(.+)$/.exec(task.scheduleExpr)
    // 解析成功就回填
    if (matched) {
      // 周几
      form.weekday = matched[1]
      // 时刻
      form.weeklyTime = matched[2]
    }
  }
  // 回填模型
  form.profileId = task.profileId
  // 回填工作模式
  form.mode = task.mode
  // 回填权限模式
  form.permissionMode = task.permissionMode
  // 回填项目
  form.projectId = task.projectId
  // 回填启用状态
  form.enabled = task.enabled
  // 展开表单
  formOpen.value = true
}

/** 关闭表单。 */
function closeForm(): void {
  // 收起表单
  formOpen.value = false
  // 清空编辑 ID
  editingId.value = ''
}

/** 切换触发方式时补齐默认值。 */
function onKindChange(): void {
  // 单次时间空则补一小时
  if (form.scheduleKind === 'once' && !form.onceAt) form.onceAt = defaultOnceAt()
  // 间隔空则补 30
  if (form.scheduleKind === 'interval' && !form.intervalMinutes) form.intervalMinutes = '30'
  // 每天空则补 09:00
  if (form.scheduleKind === 'daily' && !form.dailyTime) form.dailyTime = '09:00'
  // 每周时间空则补 09:00
  if (form.scheduleKind === 'weekly' && !form.weeklyTime) form.weeklyTime = '09:00'
}

/** 组装并提交表单。 */
async function save(): Promise<void> {
  // 不可提交或保存中直接返回
  if (!canSubmit.value || saving.value) return
  // 定时任务使用「全部允许」时，到点在无人值守状态下跳过所有权限确认，保存前必须警告确认
  if (form.permissionMode === 'allow_all') {
    // 等待用户在全局确认弹窗里的选择
    const confirmed = await askConfirm({
      // 标题点明无人值守与全部允许的组合风险
      title: '定时任务使用「全部允许」？',
      // 说明任务到点后会绕过哪些保护
      message: `任务「${form.name.trim()}」到点后将在无人值守状态下自动运行，且不再询问即可访问互联网、读写电脑文件和执行命令。确认继续保存吗？`,
      // 确认按钮文案
      confirmText: '仍要保存',
      // 取消按钮文案
      cancelText: '取消',
      // 使用红色危险按钮与橙色警示图标
      danger: true
    })
    // 取消时留在表单中，方便改回「按需确认」
    if (!confirmed) return
  }
  // 按触发方式生成表达式
  let scheduleExpr = ''
  // 单次
  if (form.scheduleKind === 'once') scheduleExpr = form.onceAt
  // 固定间隔
  else if (form.scheduleKind === 'interval') scheduleExpr = form.intervalMinutes.trim()
  // 每天
  else if (form.scheduleKind === 'daily') scheduleExpr = form.dailyTime
  // 每周
  else scheduleExpr = `${form.weekday},${form.weeklyTime}`
  // 进入保存态
  saving.value = true
  try {
    // 调主进程保存
    const result = await desktopApi.saveScheduledTask({
      id: editingId.value || undefined,
      name: form.name,
      prompt: form.prompt,
      scheduleKind: form.scheduleKind,
      scheduleExpr,
      profileId: form.profileId,
      mode: form.mode,
      permissionMode: form.permissionMode,
      projectId: form.projectId,
      enabled: form.enabled
    })
    // 提示结果
    showMessage(result.message || (result.ok ? '定时任务已保存' : '保存定时任务失败'), !result.ok)
    // 成功后更新列表并收起表单
    if (result.ok) {
      tasks.value = result.tasks ?? []
      closeForm()
    }
  } catch (error) {
    // 异常提示
    showMessage(error instanceof Error ? error.message : '保存定时任务失败', true)
  } finally {
    // 退出保存态
    saving.value = false
  }
}

/** 启用或停用任务。 */
async function toggle(task: ScheduledTaskView): Promise<void> {
  try {
    // 调主进程切换状态
    const result = await desktopApi.toggleScheduledTask({ id: task.id, enabled: !task.enabled })
    // 提示结果
    showMessage(result.message || (result.ok ? '已更新' : '更新失败'), !result.ok)
    // 成功后刷新列表
    if (result.ok) tasks.value = result.tasks ?? []
  } catch (error) {
    // 异常提示
    showMessage(error instanceof Error ? error.message : '更新定时任务失败', true)
  }
}

/** 立即运行一次。 */
async function runNow(id: string): Promise<void> {
  try {
    // 调主进程触发
    const result = await desktopApi.runScheduledTaskNow(id)
    // 提示结果
    showMessage(result.message || (result.ok ? '任务已开始运行' : '启动失败'), !result.ok)
    // 成功后刷新列表显示运行中
    if (result.ok) await loadTasks(true)
  } catch (error) {
    // 异常提示
    showMessage(error instanceof Error ? error.message : '启动定时任务失败', true)
  }
}

/** 展开或收起运行历史。 */
async function toggleHistory(taskId: string): Promise<void> {
  // 再次点击相同任务则收起
  if (openHistoryId.value === taskId) {
    openHistoryId.value = ''
    historyRuns.value = []
    return
  }
  // 展开目标任务
  openHistoryId.value = taskId
  historyRuns.value = []
  historyLoading.value = true
  try {
    // 读取最近 20 条记录
    const result = await desktopApi.listScheduledTaskRuns({ taskId, limit: 20 })
    // 成功更新
    if (result.ok) historyRuns.value = result.runs ?? []
    // 失败提示
    else showMessage(result.message || '读取运行历史失败', true)
  } catch (error) {
    // 异常提示
    showMessage(error instanceof Error ? error.message : '读取运行历史失败', true)
  } finally {
    // 退出加载态
    historyLoading.value = false
  }
}

/** 删除任务：第一次点击进入确认态，3 秒内再点一次才真正删除。 */
async function remove(id: string): Promise<void> {
  // 还没进入确认态时先设置确认
  if (deleteConfirmId.value !== id) {
    deleteConfirmId.value = id
    // 清除旧计时器
    if (deleteResetTimer !== null) window.clearTimeout(deleteResetTimer)
    // 3 秒后自动取消确认态
    deleteResetTimer = window.setTimeout(() => {
      deleteConfirmId.value = ''
      deleteResetTimer = null
    }, 3000)
    return
  }
  // 清除计时器与确认态
  if (deleteResetTimer !== null) window.clearTimeout(deleteResetTimer)
  deleteResetTimer = null
  deleteConfirmId.value = ''
  try {
    // 调主进程删除
    const result = await desktopApi.removeScheduledTask(id)
    // 提示结果
    showMessage(result.message || (result.ok ? '定时任务已删除' : '删除失败'), !result.ok)
    // 成功后更新列表并收起历史
    if (result.ok) {
      tasks.value = result.tasks ?? []
      if (openHistoryId.value === id) {
        openHistoryId.value = ''
        historyRuns.value = []
      }
    }
  } catch (error) {
    // 异常提示
    showMessage(error instanceof Error ? error.message : '删除定时任务失败', true)
  }
}

/** 初始化：读取任务、模型与项目。 */
async function init(): Promise<void> {
  // 并行读取任务、模型与项目
  await Promise.all([loadTasks(), loadModels(), projects.load()])
  // 如果当前模型为空再兜底一次
  if (!form.profileId) form.profileId = pickDefaultProfile()
}

// 挂载时初始化并启动轮询
onMounted(() => {
  // 读取初始数据
  void init()
  // 每 4 秒静默刷新一次，及时看到运行中与完成状态
  pollTimer = window.setInterval(() => {
    // 静默刷新列表
    void loadTasks(true)
  }, 4000)
})

// 卸载时清理定时器
onBeforeUnmount(() => {
  // 清理轮询定时器
  if (pollTimer !== null) window.clearInterval(pollTimer)
  // 清理删除确认定时器
  if (deleteResetTimer !== null) window.clearTimeout(deleteResetTimer)
})
</script>

<style scoped>
/* 面板容器 */
.st-panel {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

/* 顶部说明与新建按钮 */
.st-toolbar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

/* 说明文案 */
.st-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--text-muted);
}

/* 主按钮 */
.st-primary {
  flex: 0 0 auto;
  height: 32px;
  padding: 0 14px;
  border: none;
  border-radius: 9px;
  background: var(--accent);
  /* 深色主题 --accent 为浅色，文字必须跟随 --accent-text 才能保持对比度 */
  color: var(--accent-text);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}

/* 主按钮禁用 */
.st-primary:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* 次要按钮 */
.st-ghost {
  height: 32px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: transparent;
  color: var(--text-primary);
  font-size: 12.5px;
  cursor: pointer;
}

/* 文本按钮 */
.st-link {
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 12px;
  cursor: pointer;
}

/* 反馈条 */
.st-message {
  padding: 8px 10px;
  border-radius: 9px;
  background: rgba(34, 160, 107, 0.12);
  color: #1c8a5c;
  font-size: 12.5px;
}

/* 错误反馈 */
.st-message.error {
  background: rgba(220, 76, 70, 0.12);
  color: #c43c37;
}

/* 表单卡片 */
.st-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-secondary, transparent);
}

/* 表单标题行 */
.st-form-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 13px;
  font-weight: 600;
}

/* 字段容器 */
.st-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

/* 字段占满剩余宽度 */
.st-field-grow {
  flex: 1;
}

/* 字段标签 */
.st-label {
  font-size: 11.5px;
  color: var(--text-muted);
}

/* 输入框、下拉框与文本域 */
.st-input,
.st-select,
.st-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--panel-bg);
  color: var(--text-primary);
  font-size: 12.5px;
  font-family: inherit;
  outline: none;
}

/* 输入框高度 */
.st-input,
.st-select {
  height: 34px;
  padding-top: 0;
  padding-bottom: 0;
}

/* 聚焦态 */
.st-input:focus,
.st-select:focus,
.st-textarea:focus {
  border-color: var(--accent);
}

/* 横向字段行 */
.st-row {
  display: flex;
  align-items: flex-end;
  gap: 10px;
}

/* 行内组合 */
.st-inline {
  display: flex;
  gap: 8px;
}

/* 复选框行 */
.st-check {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-bottom: 8px;
  font-size: 12.5px;
  color: var(--text-primary);
  white-space: nowrap;
}

/* 表单底部按钮 */
.st-form-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 2px;
}

/* 列表标题 */
.st-list-head {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
}

/* 空状态 */
.st-empty {
  padding: 26px 12px;
  border: 1px dashed var(--border);
  border-radius: 12px;
  text-align: center;
  font-size: 12.5px;
  color: var(--text-muted);
}

/* 任务列表 */
.st-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

/* 单个任务卡片 */
.st-item {
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel-bg);
  overflow: hidden;
}

/* 卡片上半部分 */
.st-item-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 12px;
}

/* 任务主体 */
.st-item-main {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

/* 标题行 */
.st-item-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

/* 任务名称 */
.st-name {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-primary);
}

/* 状态标签 */
.st-status,
.st-tag {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: 11px;
  background: var(--bg-secondary);
  color: var(--text-muted);
}

/* 运行中状态 */
.st-status.running {
  background: rgba(56, 132, 255, 0.14);
  color: #2f6fdc;
}

/* 成功状态 */
.st-status.success {
  background: rgba(34, 160, 107, 0.14);
  color: #1c8a5c;
}

/* 失败状态 */
.st-status.error {
  background: rgba(220, 76, 70, 0.14);
  color: #c43c37;
}

/* 元信息行 */
.st-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
  font-size: 11.5px;
  color: var(--text-muted);
}

/* 提示词摘要 */
.st-prompt {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-primary);
  opacity: 0.82;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

/* 最近结果 */
.st-result {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-muted);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

/* 错误结果 */
.st-result.error {
  color: #c43c37;
}

/* 操作按钮组 */
.st-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
  flex: 0 0 220px;
}

/* 小按钮 */
.st-btn {
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: transparent;
  color: var(--text-primary);
  font-size: 11.5px;
  cursor: pointer;
}

/* 禁用按钮 */
.st-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* 危险按钮 */
.st-btn.danger {
  color: #c43c37;
}

/* 运行历史 */
.st-history {
  border-top: 1px solid var(--border);
  padding: 10px 12px;
  background: var(--bg-secondary, transparent);
}

/* 历史空态 */
.st-history-empty {
  font-size: 12px;
  color: var(--text-muted);
  text-align: center;
  padding: 8px 0;
}

/* 历史列表 */
.st-history-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* 单条运行记录 */
.st-run {
  padding: 8px 10px;
  border-radius: 9px;
  background: var(--panel-bg);
  border: 1px solid var(--border);
}

/* 运行记录头部 */
.st-run-head {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  font-size: 11.5px;
  color: var(--text-muted);
  margin-bottom: 4px;
}

/* 运行状态 */
.st-run-status {
  font-weight: 600;
}

/* 成功 */
.st-run-status.success {
  color: #1c8a5c;
}

/* 失败 */
.st-run-status.error {
  color: #c43c37;
}

/* 运行结果正文 */
.st-run-text {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-primary);
  white-space: pre-wrap;
  word-break: break-word;
}

/* 运行错误正文 */
.st-run-text.error {
  color: #c43c37;
}
</style>