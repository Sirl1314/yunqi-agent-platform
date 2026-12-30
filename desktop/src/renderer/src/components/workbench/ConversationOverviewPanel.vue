<template>
  <!-- 阶段 32：对话摘要面板（五分区只读聚合，不调用模型、不消耗 Token） -->
  <div class="ov-root">
    <!-- 面板标题栏：标题 + 说明 + 刷新按钮 -->
    <div class="ov-head">
      <div class="ov-head-main">
        <span class="ov-title">对话摘要</span>
        <span class="ov-sub">本会话数据实时聚合，不消耗模型额度</span>
      </div>
      <button
        type="button"
        class="ov-icon-btn"
        :title="loading ? '正在刷新' : '刷新摘要'"
        aria-label="刷新摘要"
        :disabled="!conversationId || loading"
        @click="loadOverview()"
      >
        <LoaderCircle v-if="loading" :size="14" :stroke-width="1.9" class="ov-spin" />
        <RotateCw v-else :size="14" :stroke-width="1.9" />
      </button>
    </div>

    <!-- 错误提示条 -->
    <div v-if="errorMessage" class="ov-error">
      <span>{{ errorMessage }}</span>
      <button type="button" class="ov-error-close" title="关闭提示" @click="errorMessage = ''">
        <X :size="12" :stroke-width="2" />
      </button>
    </div>

    <!-- 无会话空态 -->
    <div v-if="!conversationId" class="ov-empty">发送首条消息创建会话后，这里会汇总本次对话的记忆、产物、资源与任务。</div>
    <!-- 首次加载中 -->
    <div v-else-if="loading && !data" class="ov-empty">正在汇总对话内容…</div>
    <!-- 有会话但暂无任何可汇总内容 -->
    <div v-else-if="data && totalCount === 0" class="ov-empty">当前会话还没有可汇总的内容。对话中召回的记忆、生成的产物、上传的资源、后台任务与任务规划都会出现在这里。</div>
    <!-- 五分区内容（空分区隐藏） -->
    <div v-else-if="data" class="ov-scroll">
      <!-- 分区一：相关记忆 -->
      <section v-if="data.memories.length > 0" class="ov-section">
        <div class="ov-section-head">
          <Brain :size="14" :stroke-width="1.8" />
          <span class="ov-section-title">相关记忆</span>
          <span class="ov-count">{{ data.memories.length }}</span>
        </div>
        <div class="ov-list">
          <div v-for="memory in data.memories" :key="memory.id" class="ov-memory-card">
            <div class="ov-memory-text">{{ memory.content }}</div>
            <div class="ov-memory-foot">
              <span class="ov-chip">{{ memorySourceLabel(memory.source) }}</span>
              <span v-for="tag in memory.tags.slice(0, 3)" :key="tag" class="ov-chip ov-chip-tag">#{{ tag }}</span>
              <span class="ov-time">{{ formatTime(memory.createdAt) }}</span>
            </div>
          </div>
        </div>
      </section>

      <!-- 分区二：对话产物（点击进入产物预览） -->
      <section v-if="data.artifacts.length > 0" class="ov-section">
        <div class="ov-section-head">
          <Files :size="14" :stroke-width="1.8" />
          <span class="ov-section-title">对话产物</span>
          <span class="ov-count">{{ data.artifacts.length }}</span>
        </div>
        <div class="ov-list">
          <div v-for="artifact in data.artifacts" :key="artifact.relativePath" class="ov-artifact-row">
            <button
              type="button"
              class="ov-artifact-main"
              :title="`打开预览：${artifact.relativePath}`"
              @click="openArtifact(artifact.relativePath)"
            >
              <FileText :size="14" :stroke-width="1.8" class="ov-row-icon" />
              <span class="ov-artifact-name">{{ artifact.name }}</span>
              <span class="ov-artifact-meta">{{ artifactMeta(artifact) }}</span>
            </button>
            <button
              type="button"
              class="ov-mini-link"
              title="在系统文件管理器中定位"
              @click="revealItem(artifact.relativePath)"
            >
              定位
            </button>
          </div>
        </div>
      </section>

      <!-- 分区三：对话资源（图片缩略图 / 文件条目） -->
      <section v-if="data.resources.length > 0" class="ov-section">
        <div class="ov-section-head">
          <Paperclip :size="14" :stroke-width="1.8" />
          <span class="ov-section-title">对话资源</span>
          <span class="ov-count">{{ data.resources.length }}</span>
        </div>
        <!-- 图片资源用缩略图网格展示 -->
        <div v-if="imageResources.length > 0" class="ov-thumb-grid">
          <button
            v-for="resource in imageResources"
            :key="resource.relativePath"
            type="button"
            class="ov-thumb"
            :title="resource.name"
            @click="openLightbox(resource)"
          >
            <img v-if="previewMap[resource.relativePath]" :src="previewMap[resource.relativePath]" :alt="resource.name" />
            <span v-else class="ov-thumb-fallback">
              <ImageIcon :size="16" :stroke-width="1.7" />
            </span>
          </button>
        </div>
        <!-- 非图片资源用行条目展示 -->
        <div v-if="otherResources.length > 0" class="ov-list">
          <div v-for="resource in otherResources" :key="resource.relativePath" class="ov-artifact-row">
            <div class="ov-artifact-main ov-static-row" :title="resource.relativePath">
              <component :is="resourceIcon(resource.kind)" :size="14" :stroke-width="1.8" class="ov-row-icon" />
              <span class="ov-artifact-name">{{ resource.name }}</span>
              <span class="ov-artifact-meta">{{ formatSize(resource.size) }}</span>
            </div>
            <button
              type="button"
              class="ov-mini-link"
              title="在系统文件管理器中定位"
              @click="revealItem(resource.relativePath)"
            >
              定位
            </button>
          </div>
        </div>
      </section>

      <!-- 分区四：后台任务（后台子 Agent + 后台命令会话） -->
      <section v-if="backgroundTotal > 0" class="ov-section">
        <div class="ov-section-head">
          <Activity :size="14" :stroke-width="1.8" />
          <span class="ov-section-title">后台任务</span>
          <span class="ov-count">{{ backgroundTotal }}</span>
        </div>
        <div class="ov-list">
          <!-- 后台子 Agent 运行记录 -->
          <div v-for="subagent in visibleSubagents" :key="subagent.runId" class="ov-task-card">
            <div class="ov-task-top">
              <Bot :size="13" :stroke-width="1.8" class="ov-row-icon" />
              <span class="ov-task-name">{{ subagent.agent || '后台子 Agent' }}</span>
              <span class="ov-status" :class="`ov-status-${subagent.status}`">{{ subagentStatusLabel(subagent.status) }}</span>
            </div>
            <div class="ov-task-text">{{ subagent.task }}</div>
            <div v-if="subagent.result" class="ov-task-result">{{ subagent.result }}</div>
            <div class="ov-time">{{ formatTime(subagent.createdAt) }}</div>
          </div>
          <!-- 后台命令会话 -->
          <div v-for="shell in visibleShells" :key="shell.sessionId" class="ov-task-card">
            <div class="ov-task-top">
              <Terminal :size="13" :stroke-width="1.8" class="ov-row-icon" />
              <code class="ov-shell-cmd" :title="shell.command">{{ shell.command }}</code>
              <button
                v-if="shell.status === 'running'"
                type="button"
                class="ov-mini-link ov-stop-link"
                :disabled="stoppingId === shell.sessionId"
                @click="stopShell(shell.sessionId)"
              >
                {{ stoppingId === shell.sessionId ? '停止中…' : '停止' }}
              </button>
            </div>
            <div class="ov-shell-meta">
              <span class="ov-status" :class="`ov-status-${shell.status}`">{{ shellStatusLabel(shell.status) }}</span>
              <span class="ov-chip">{{ shell.backend === 'container' ? '隔离容器' : shell.backend === 'native' ? '原生沙箱' : '宿主机' }}</span>
              <span class="ov-time">{{ formatTime(shell.startedAt) }}</span>
            </div>
          </div>
          <!-- 更多折叠开关 -->
          <button
            v-if="backgroundTotal > OVERVIEW_VISIBLE_LIMIT"
            type="button"
            class="ov-more-btn"
            @click="showAllBackground = !showAllBackground"
          >
            {{ showAllBackground ? '收起' : `查看更多（${backgroundTotal - OVERVIEW_VISIBLE_LIMIT}）` }}
          </button>
        </div>
      </section>

      <!-- 分区五：任务规划（只读清单） -->
      <section v-if="data.plan && (data.plan.items.length > 0 || data.plan.phase)" class="ov-section">
        <div class="ov-section-head">
          <ListChecks :size="14" :stroke-width="1.8" />
          <span class="ov-section-title">任务规划</span>
          <span v-if="data.plan.phase" class="ov-chip">{{ planPhaseLabel(data.plan.phase) }}</span>
          <span class="ov-count">{{ data.plan.items.length }}</span>
        </div>
        <div class="ov-list">
          <div v-for="item in data.plan.items" :key="item.id" class="ov-plan-row">
            <CheckCircle2 v-if="item.status === 'completed'" :size="14" :stroke-width="1.9" class="ov-plan-icon done" />
            <LoaderCircle
              v-else-if="item.status === 'in_progress'"
              :size="14"
              :stroke-width="1.9"
              class="ov-plan-icon running ov-spin"
            />
            <Circle v-else :size="14" :stroke-width="1.8" class="ov-plan-icon" />
            <div class="ov-plan-main">
              <div class="ov-plan-step" :class="{ done: item.status === 'completed' }">{{ item.step }}</div>
              <div v-if="item.note" class="ov-plan-note">{{ item.note }}</div>
            </div>
          </div>
        </div>
      </section>
    </div>

    <!-- 图片资源放大预览遮罩 -->
    <div v-if="lightbox" class="ov-lightbox" @click="lightbox = null">
      <img :src="lightbox.url" :alt="lightbox.name" />
      <div class="ov-lightbox-name">{{ lightbox.name }}</div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 阶段 32：对话摘要面板组件。
 * - 数据全部走 window.api.conversation.overview（主进程按 tenant_id + user_id + conversation_id 聚合）；
 * - 不缓存跨会话数据：切换会话或重新展开面板时重新拉取，保证与工作区真实状态一致；
 * - 与聊天页共用 useWorkbenchStore / useChatRuntimeStore 单一事实来源。
 */
import { computed, reactive, ref, watch } from 'vue'
import {
  Activity,
  Bot,
  Brain,
  CheckCircle2,
  Circle,
  File,
  FileText,
  Files,
  Folder,
  Image as ImageIcon,
  ListChecks,
  LoaderCircle,
  Paperclip,
  RotateCw,
  Terminal,
  X
} from 'lucide-vue-next'
import type {
  ChatAttachmentKind,
  ConversationOverviewBackgroundShell,
  ConversationOverviewBackgroundSubagent,
  ConversationOverviewMemory,
  ConversationOverviewResult,
  MessageArtifactView,
  PlanStepStatus,
  TodoPhase
} from '@shared/models'
import { useWorkbenchStore } from '../../stores/workbench'
import { useChatRuntimeStore } from '../../stores/chatRuntime'

/** 组件入参。 */
const props = defineProps<{
  /** 当前会话 ID（空字符串表示尚未创建会话） */
  conversationId: string
  /** 面板当前是否可见（可见时自动加载/刷新） */
  active: boolean
}>()

// 右侧工作台仓库：点击产物时切换页签并聚焦该文件
const workbenchStore = useWorkbenchStore()
// 聊天运行态仓库：流式运行结束后刷新摘要
const chatRuntimeStore = useChatRuntimeStore()

// 面板展示上限：后台任务分区默认露出条数（非模型参数，仅界面折叠阈值）
const OVERVIEW_VISIBLE_LIMIT = 3

// 聚合结果（null 表示尚未加载）
const data = ref<ConversationOverviewResult | null>(null)
// 是否正在请求
const loading = ref(false)
// 错误提示
const errorMessage = ref('')
// 后台任务是否已展开全部
const showAllBackground = ref(false)
// 正在停止的后台命令会话 ID（按钮防重复点击）
const stoppingId = ref('')
// 图片资源相对路径 -> 预览 dataURL
const previewMap = reactive<Record<string, string>>({})
// 图片放大预览状态
const lightbox = ref<{ url: string; name: string } | null>(null)
// 请求序号：切换会话后丢弃过期响应
let requestSeq = 0

// 图片类型的资源列表
const imageResources = computed(() => (data.value?.resources ?? []).filter((item) => item.kind === 'image'))
// 非图片资源列表
const otherResources = computed(() => (data.value?.resources ?? []).filter((item) => item.kind !== 'image'))
// 后台任务总数（子 Agent + 后台命令会话）
const backgroundTotal = computed(
  () => (data.value?.backgroundSubagents.length ?? 0) + (data.value?.backgroundShells.length ?? 0)
)
// 当前可见的后台子 Agent 列表
const visibleSubagents = computed<ConversationOverviewBackgroundSubagent[]>(() => {
  // 取全部子 Agent 记录
  const list = data.value?.backgroundSubagents ?? []
  // 展开态返回全部，否则只取前 N 条
  return showAllBackground.value ? list : list.slice(0, OVERVIEW_VISIBLE_LIMIT)
})
// 当前可见的后台命令会话列表
const visibleShells = computed<ConversationOverviewBackgroundShell[]>(() => {
  // 取全部后台命令会话
  const list = data.value?.backgroundShells ?? []
  // 展开态返回全部，否则只取前 N 条
  return showAllBackground.value ? list : list.slice(0, OVERVIEW_VISIBLE_LIMIT)
})
// 全部分区条目总数（用于判断空态）
const totalCount = computed(() => {
  // 尚无数据直接视为 0
  if (!data.value) return 0
  // 累加所有分区
  return (
    data.value.memories.length +
    data.value.artifacts.length +
    data.value.resources.length +
    backgroundTotal.value +
    (data.value.plan ? data.value.plan.items.length : 0) +
    (data.value.plan?.phase ? 1 : 0)
  )
})

/** 拉取当前会话的对话摘要数据。 */
async function loadOverview(): Promise<void> {
  // 无会话 ID 时不请求并清空数据
  if (!props.conversationId) {
    // 复位全部状态
    data.value = null
    errorMessage.value = ''
    loading.value = false
    return
  }
  // 递增请求序号，丢弃过期响应
  const seq = ++requestSeq
  // 记录当前会话 ID（响应回来时校验是否已切换）
  const targetConversationId = props.conversationId
  // 进入加载态
  loading.value = true
  try {
    // 调用主进程聚合接口（登录校验 + 归属校验在主进程完成）
    const result = await window.api.conversation.overview(targetConversationId)
    // 过期响应直接丢弃
    if (seq !== requestSeq || targetConversationId !== props.conversationId) return
    // 记录结果
    data.value = result
    // 失败时展示主进程返回的可读原因
    errorMessage.value = result.ok ? '' : result.message || '读取对话摘要失败'
    // 重置后台任务折叠状态
    showAllBackground.value = false
    // 为图片资源加载缩略图预览
    void loadImagePreviews(result, targetConversationId, seq)
  } catch (error) {
    // 过期请求异常直接忽略
    if (seq !== requestSeq) return
    // 展示异常信息
    errorMessage.value = error instanceof Error ? error.message : '读取对话摘要失败'
  } finally {
    // 仅最新请求负责结束加载态
    if (seq === requestSeq) loading.value = false
  }
}

/** 批量读取图片资源缩略图（仅内存缓存，不落库）。 */
async function loadImagePreviews(result: ConversationOverviewResult, conversationId: string, seq: number): Promise<void> {
  // 只处理图片类型资源
  const images = result.resources.filter((item) => item.kind === 'image')
  // 逐个加载（主进程会校验路径必须在会话工作区内）
  for (const item of images) {
    // 已有缓存或请求已过期则跳过
    if (previewMap[item.relativePath] || seq !== requestSeq) continue
    try {
      // 读取图片 dataURL
      const preview = await window.api.attachments.previewMessage({
        conversationId,
        relativePath: item.relativePath
      })
      // 成功且请求仍有效时写入缓存
      if (preview.ok && preview.dataUrl && seq === requestSeq) previewMap[item.relativePath] = preview.dataUrl
    } catch {
      // 单张缩略图失败回退占位图标，不影响面板其它内容
    }
  }
}

/** 点击产物：切到工作台产物页签并预览该文件。 */
function openArtifact(relativePath: string): void {
  // 直接复用工作台产物聚焦入口（单一事实来源）
  workbenchStore.focusArtifact(props.conversationId, relativePath)
}

/** 在系统文件管理器中定位工作区文件。 */
async function revealItem(relativePath: string): Promise<void> {
  try {
    // 调用主进程定位（主进程校验登录与会话归属）
    const result = await window.api.artifacts.reveal(props.conversationId, relativePath)
    // 失败展示原因
    if (!result.ok) errorMessage.value = result.message || '定位文件失败'
  } catch (error) {
    // 异常展示原因
    errorMessage.value = error instanceof Error ? error.message : '定位文件失败'
  }
}

/** 停止某个后台命令会话并刷新摘要。 */
async function stopShell(sessionId: string): Promise<void> {
  // 防止重复点击
  if (stoppingId.value) return
  // 记录正在停止的会话
  stoppingId.value = sessionId
  try {
    // 调用主进程按当前会话工作区终止后台会话
    const result = await window.api.conversation.stopBackgroundShell(props.conversationId, sessionId)
    // 失败展示原因
    if (!result.ok) errorMessage.value = result.message || '停止后台任务失败'
    // 无论结果都刷新摘要以反映最新状态
    await loadOverview()
  } catch (error) {
    // 异常展示原因
    errorMessage.value = error instanceof Error ? error.message : '停止后台任务失败'
  } finally {
    // 结束停止态
    stoppingId.value = ''
  }
}

/** 打开图片放大预览。 */
function openLightbox(resource: { name: string; relativePath: string }): void {
  // 取缩略图缓存地址
  const url = previewMap[resource.relativePath]
  // 未加载到图片时直接尝试重新加载后提示
  if (!url) {
    errorMessage.value = '图片预览尚未加载，请稍后重试'
    return
  }
  // 打开遮罩
  lightbox.value = { url, name: resource.name }
}

/** 记忆引用来源中文标签。 */
function memorySourceLabel(source: ConversationOverviewMemory['source']): string {
  // 三种引用方式映射
  if (source === 'save') return '工具保存'
  if (source === 'search') return '工具检索'
  return '提示词召回'
}

/** 后台子 Agent 状态中文标签。 */
function subagentStatusLabel(status: ConversationOverviewBackgroundSubagent['status']): string {
  // 状态映射
  if (status === 'running') return '运行中'
  if (status === 'completed') return '已完成'
  if (status === 'failed') return '失败'
  return '已中断'
}

/** 后台命令会话状态中文标签。 */
function shellStatusLabel(status: ConversationOverviewBackgroundShell['status']): string {
  // 状态映射
  if (status === 'running') return '运行中'
  if (status === 'exited') return '已结束'
  if (status === 'killed') return '已停止'
  if (status === 'timed_out') return '已超时'
  return '启动失败'
}

/** 任务规划阶段中文标签。 */
function planPhaseLabel(phase: TodoPhase): string {
  // 规划阶段与执行阶段
  return phase === 'plan' ? '规划中' : '执行中'
}

/** 产物条目右侧元信息：大小 + 来源。 */
function artifactMeta(artifact: MessageArtifactView): string {
  // 大小文本（缺省为空）
  const size = formatSize(artifact.size)
  // 来源文本（上传 / 生成 / 其他工具名）
  const source = artifact.source === 'upload' ? '上传' : '生成'
  // 拼接展示
  return size ? `${size} · ${source}` : source
}

/** 附件类别对应的行内图标。 */
function resourceIcon(kind: ChatAttachmentKind) {
  // 文件夹用 Folder
  if (kind === 'folder') return Folder
  // 图片用 ImageIcon
  if (kind === 'image') return ImageIcon
  // 其余文件用 File
  return File
}

/** 字节大小格式化。 */
function formatSize(size?: number): string {
  // 缺省或非正数不展示
  if (size === undefined || size <= 0) return ''
  // 小于 1KB 展示字节
  if (size < 1024) return `${size} B`
  // 小于 1MB 展示 KB
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  // 其余展示 MB
  return `${(size / 1024 / 1024).toFixed(2)} MB`
}

/** ISO 时间格式化为本地 月-日 时:分。 */
function formatTime(iso: string): string {
  // 解析时间戳
  const time = Date.parse(iso)
  // 解析失败原样返回
  if (Number.isNaN(time)) return iso
  // 转为日期对象
  const date = new Date(time)
  // 两位补零工具
  const pad = (value: number) => String(value).padStart(2, '0')
  // 输出 MM-DD HH:mm
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// 面板变为可见或切换会话时重新加载
watch(
  () => [props.active, props.conversationId] as const,
  (newValues, oldValues) => {
    // 解构当前值与上次会话 ID（首次触发时旧值为空）
    const [active, conversationId] = newValues
    // 旧会话 ID 兜底为当前值，避免首次触发误判为切换
    const oldConversationId = oldValues?.[1] ?? conversationId
    // 会话切换时清空旧数据与缩略图缓存，避免串会话
    if (conversationId !== oldConversationId) {
      data.value = null
      errorMessage.value = ''
      showAllBackground.value = false
      lightbox.value = null
      for (const key of Object.keys(previewMap)) delete previewMap[key]
    }
    // 仅在面板可见且有会话时请求
    if (active && conversationId) void loadOverview()
  },
  { immediate: true }
)

// 流式运行结束后刷新摘要（运行中会不断产生产物、后台任务与任务规划）
watch(
  () => (props.conversationId ? chatRuntimeStore.isRunning(props.conversationId) : false),
  (running, wasRunning) => {
    // 只在 true -> false 的结束时刻且面板可见时刷新
    if (wasRunning && !running && props.active && props.conversationId) void loadOverview()
  }
)
</script>

<style scoped>
/* 面板根容器：纵向布局，占满工作台摘要页签 */
.ov-root {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  background: var(--panel-bg, #ffffff);
}

/* 标题栏 */
.ov-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px 8px;
  flex-shrink: 0;
}

.ov-head-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.ov-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-primary, #1f2329);
}

.ov-sub {
  font-size: 11px;
  color: var(--text-muted, #8a9099);
}

.ov-icon-btn {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text-secondary, #5f6672);
  cursor: pointer;
  flex-shrink: 0;
}

.ov-icon-btn:hover:not(:disabled) {
  background: var(--bg-hover, #eef0f2);
  color: var(--text-primary, #1f2329);
}

.ov-icon-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

/* 错误提示条 */
.ov-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 0 12px 8px;
  padding: 6px 10px;
  border-radius: 8px;
  background: #fff3f2;
  border: 1px solid #f5c2bd;
  color: #b42318;
  font-size: 12px;
  flex-shrink: 0;
}

.ov-error-close {
  display: grid;
  place-items: center;
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

/* 空态 */
.ov-empty {
  padding: 28px 18px;
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--text-muted, #8a9099);
  text-align: center;
}

/* 滚动内容区 */
.ov-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

/* 分区块 */
.ov-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ov-section-head {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text-secondary, #5f6672);
}

.ov-section-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary, #1f2329);
}

.ov-count {
  margin-left: auto;
  font-size: 11px;
  color: var(--text-muted, #8a9099);
}

/* 列表容器 */
.ov-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

/* 通用小标签 */
.ov-chip {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 6px;
  border-radius: 5px;
  background: var(--bg-hover, #eef0f2);
  color: var(--text-secondary, #5f6672);
  font-size: 10.5px;
  white-space: nowrap;
}

.ov-chip-tag {
  background: transparent;
  border: 1px solid var(--border, #e5e7eb);
}

.ov-time {
  font-size: 10.5px;
  color: var(--text-muted, #8a9099);
  white-space: nowrap;
}

/* 记忆卡片 */
.ov-memory-card {
  padding: 8px 10px;
  border: 1px solid var(--border, #e5e7eb);
  border-radius: 9px;
  background: var(--panel-bg, #ffffff);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ov-memory-text {
  font-size: 12px;
  line-height: 1.55;
  color: var(--text-primary, #1f2329);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.ov-memory-foot {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.ov-memory-foot .ov-time {
  margin-left: auto;
}

/* 产物 / 资源行 */
.ov-artifact-row {
  display: flex;
  align-items: center;
  gap: 4px;
}

.ov-artifact-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 8px;
  border: 1px solid var(--border, #e5e7eb);
  border-radius: 8px;
  background: var(--panel-bg, #ffffff);
  color: var(--text-primary, #1f2329);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.ov-artifact-main:hover {
  background: var(--bg-hover, #eef0f2);
}

.ov-static-row {
  cursor: default;
}

.ov-static-row:hover {
  background: var(--panel-bg, #ffffff);
}

.ov-row-icon {
  color: var(--text-secondary, #5f6672);
  flex-shrink: 0;
}

.ov-artifact-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ov-artifact-meta {
  font-size: 10.5px;
  color: var(--text-muted, #8a9099);
  white-space: nowrap;
  flex-shrink: 0;
}

.ov-mini-link {
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--border, #e5e7eb);
  border-radius: 7px;
  background: var(--panel-bg, #ffffff);
  color: var(--text-secondary, #5f6672);
  font-size: 11px;
  cursor: pointer;
  flex-shrink: 0;
}

.ov-mini-link:hover:not(:disabled) {
  background: var(--bg-hover, #eef0f2);
  color: var(--text-primary, #1f2329);
}

.ov-mini-link:disabled {
  opacity: 0.5;
  cursor: default;
}

/* 图片资源缩略图网格 */
.ov-thumb-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(72px, 1fr));
  gap: 6px;
}

.ov-thumb {
  aspect-ratio: 1 / 1;
  border: 1px solid var(--border, #e5e7eb);
  border-radius: 8px;
  overflow: hidden;
  padding: 0;
  background: var(--bg-hover, #eef0f2);
  cursor: pointer;
  display: grid;
  place-items: center;
}

.ov-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.ov-thumb-fallback {
  color: var(--text-muted, #8a9099);
  display: grid;
  place-items: center;
}

/* 后台任务卡片 */
.ov-task-card {
  padding: 8px 10px;
  border: 1px solid var(--border, #e5e7eb);
  border-radius: 9px;
  background: var(--panel-bg, #ffffff);
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.ov-task-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.ov-task-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary, #1f2329);
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ov-task-text {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-primary, #1f2329);
  word-break: break-word;
}

.ov-task-result {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-secondary, #5f6672);
  padding: 5px 7px;
  border-radius: 6px;
  background: var(--bg-hover, #eef0f2);
  display: -webkit-box;
  -webkit-line-clamp: 4;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.ov-shell-cmd {
  flex: 1;
  min-width: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  color: var(--text-primary, #1f2329);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ov-shell-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.ov-stop-link {
  color: #b42318;
}

/* 状态徽标 */
.ov-status {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 6px;
  border-radius: 5px;
  font-size: 10.5px;
  white-space: nowrap;
  background: var(--bg-hover, #eef0f2);
  color: var(--text-secondary, #5f6672);
}

.ov-status-running {
  background: #e8f1ff;
  color: #1d4ed8;
}

.ov-status-completed,
.ov-status-exited {
  background: #e7f6ec;
  color: #15803d;
}

.ov-status-failed,
.ov-status-timed_out {
  background: #fff1f0;
  color: #b42318;
}

.ov-status-killed,
.ov-status-interrupted {
  background: var(--bg-hover, #eef0f2);
  color: var(--text-secondary, #5f6672);
}

/* 查看更多按钮 */
.ov-more-btn {
  align-self: center;
  height: 26px;
  padding: 0 10px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text-secondary, #5f6672);
  font-size: 11.5px;
  cursor: pointer;
}

.ov-more-btn:hover {
  background: var(--bg-hover, #eef0f2);
  color: var(--text-primary, #1f2329);
}

/* 任务规划条目 */
.ov-plan-row {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 4px 2px;
}

.ov-plan-icon {
  margin-top: 2px;
  color: var(--text-muted, #8a9099);
  flex-shrink: 0;
}

.ov-plan-icon.done {
  color: #15803d;
}

.ov-plan-icon.running {
  color: #1d4ed8;
}

.ov-plan-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.ov-plan-step {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-primary, #1f2329);
  word-break: break-word;
}

.ov-plan-step.done {
  color: var(--text-muted, #8a9099);
  text-decoration: line-through;
}

.ov-plan-note {
  font-size: 11px;
  line-height: 1.45;
  color: var(--text-muted, #8a9099);
  word-break: break-word;
}

/* 图片放大预览遮罩（仅覆盖面板自身） */
.ov-lightbox {
  position: absolute;
  inset: 0;
  z-index: 20;
  background: rgba(15, 23, 42, 0.82);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 16px;
  cursor: zoom-out;
}

.ov-lightbox img {
  max-width: 100%;
  max-height: calc(100% - 36px);
  object-fit: contain;
  border-radius: 8px;
  background: #ffffff;
}

.ov-lightbox-name {
  font-size: 12px;
  color: #f8fafc;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 旋转动画（加载/运行中图标） */
.ov-spin {
  animation: ov-rotate 1s linear infinite;
}

@keyframes ov-rotate {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}
</style>