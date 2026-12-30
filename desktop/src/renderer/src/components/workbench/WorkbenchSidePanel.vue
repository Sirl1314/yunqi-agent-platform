<template>
  <aside v-show="workbenchStore.visible" class="wb-panel" aria-label="侧边工作台">
    <!-- 工作台顶部：页签 + 全屏/关闭 -->
    <div class="wb-head">
      <div class="wb-seg" role="tablist" aria-label="工作台页签">
        <button
          type="button"
          class="wb-seg-btn"
          :class="{ active: workbenchStore.tab === 'browser' }"
          @click="switchPanelTab('browser')"
        >
          <Globe :size="14" :stroke-width="1.8" />
          <span>浏览器</span>
        </button>
        <button
          type="button"
          class="wb-seg-btn"
          :class="{ active: workbenchStore.tab === 'artifacts' }"
          @click="switchPanelTab('artifacts')"
        >
          <Files :size="14" :stroke-width="1.8" />
          <span>产物</span>
        </button>
        <!-- 阶段 32：对话摘要页签（五分区只读聚合面板） -->
        <button
          type="button"
          class="wb-seg-btn"
          :class="{ active: workbenchStore.tab === 'overview' }"
          @click="switchPanelTab('overview')"
        >
          <ListTree :size="14" :stroke-width="1.8" />
          <span>摘要</span>
        </button>
      </div>
      <div class="wb-head-actions">
        <button
          type="button"
          class="wb-icon-btn"
          :title="workbenchStore.maximized ? '还原分栏' : '展开工作台'"
          :aria-label="workbenchStore.maximized ? '还原分栏' : '展开工作台'"
          @click="workbenchStore.maximized = !workbenchStore.maximized"
        >
          <Minimize2 v-if="workbenchStore.maximized" :size="14" :stroke-width="1.8" />
          <Maximize2 v-else :size="14" :stroke-width="1.8" />
        </button>
        <button type="button" class="wb-icon-btn" title="关闭工作台" aria-label="关闭工作台" @click="workbenchStore.close()">
          <X :size="15" :stroke-width="1.8" />
        </button>
      </div>
    </div>

    <!-- 浏览器页签 -->
    <div v-show="workbenchStore.tab === 'browser'" class="wb-browser">
      <!-- 标签栏：多标签切换 + 新建 -->
      <div class="wb-tabbar">
        <div class="wb-tab-list">
          <button
            v-for="tab in browserState.tabs"
            :key="tab.tabId"
            type="button"
            class="wb-tab"
            :class="{ active: tab.tabId === browserState.activeTabId && !newTabDraft }"
            :title="tab.title || tab.url || '新标签页'"
            @click="selectTab(tab.tabId)"
          >
            <LoaderCircle v-if="tab.loading" :size="12" :stroke-width="2" class="wb-spin" />
            <Globe v-else :size="12" :stroke-width="1.8" />
            <span class="wb-tab-title">{{ browserTabLabel(tab) }}</span>
            <span
              class="wb-tab-close"
              role="button"
              title="关闭标签页"
              @click.stop="closeTab(tab.tabId)"
            >
              <X :size="11" :stroke-width="2" />
            </span>
          </button>
        </div>
        <button type="button" class="wb-newtab-btn" title="新建标签页" aria-label="新建标签页" @click="startNewTab">
          <Plus :size="14" :stroke-width="2" />
        </button>
      </div>

      <!-- 工具栏：前进/后退/刷新/停止 + 地址栏 + 系统浏览器打开 -->
      <div class="wb-toolbar">
        <button
          type="button"
          class="wb-tool-btn"
          title="后退"
          aria-label="后退"
          :disabled="!activeTab?.canGoBack || newTabDraft"
          @click="runNavAction('back')"
        >
          <ArrowLeft :size="15" :stroke-width="1.8" />
        </button>
        <button
          type="button"
          class="wb-tool-btn"
          title="前进"
          aria-label="前进"
          :disabled="!activeTab?.canGoForward || newTabDraft"
          @click="runNavAction('forward')"
        >
          <ArrowRight :size="15" :stroke-width="1.8" />
        </button>
        <button
          v-if="activeTab?.loading"
          type="button"
          class="wb-tool-btn"
          title="停止加载"
          aria-label="停止加载"
          @click="runNavAction('stop')"
        >
          <X :size="15" :stroke-width="1.8" />
        </button>
        <button
          v-else
          type="button"
          class="wb-tool-btn"
          title="刷新"
          aria-label="刷新"
          :disabled="!activeTab || newTabDraft"
          @click="runNavAction('reload')"
        >
          <RotateCw :size="14" :stroke-width="1.8" />
        </button>
        <form class="wb-address-wrap" @submit.prevent="submitAddress">
          <input
            ref="addressInputRef"
            v-model="addressInput"
            class="wb-address"
            type="text"
            spellcheck="false"
            autocomplete="off"
            placeholder="输入网址，例如 example.com"
            aria-label="地址栏"
          />
        </form>
        <button
          type="button"
          class="wb-tool-btn"
          title="在系统浏览器打开"
          aria-label="在系统浏览器打开"
          :disabled="!activeTab && !normalizedDraftUrl"
          @click="openInSystemBrowser"
        >
          <ExternalLink :size="14" :stroke-width="1.8" />
        </button>
      </div>

      <!-- 浏览器错误提示条 -->
      <div v-if="browserError" class="wb-error">
        <span>{{ browserError }}</span>
        <button type="button" class="wb-error-close" title="关闭提示" @click="browserError = ''">
          <X :size="12" :stroke-width="2" />
        </button>
      </div>

      <!-- 浏览器内容区：原生 WebContentsView 覆盖在 host 占位区域上；新标签页时隐藏原生视图显示下方 DOM -->
      <div class="wb-browser-stage">
        <div ref="browserHostRef" class="wb-browser-host"></div>
        <div v-if="showNewTabPage" class="wb-newtab">
          <div class="wb-newtab-brand">
            <Globe :size="22" :stroke-width="1.7" />
          </div>
          <div class="wb-newtab-title">内置浏览器</div>
          <p class="wb-newtab-desc">输入网址开始浏览；智能体调用浏览器时会自动显示在这里，操作过程实时可见。</p>
          <div class="wb-quick-grid">
            <button type="button" class="wb-quick-item" @click="focusAddress">
              <Globe :size="15" :stroke-width="1.8" />
              <span>打开浏览器</span>
            </button>
            <button type="button" class="wb-quick-item" @click="switchPanelTab('artifacts')">
              <Files :size="15" :stroke-width="1.8" />
              <span>查看产物</span>
            </button>
            <!-- 阶段 32：新标签页快捷打开对话摘要 -->
            <button type="button" class="wb-quick-item" @click="switchPanelTab('overview')">
              <ListTree :size="15" :stroke-width="1.8" />
              <span>对话摘要</span>
            </button>
            <button type="button" class="wb-quick-item" @click="openWorkspaceFolder">
              <FolderOpen :size="15" :stroke-width="1.8" />
              <span>查看文件夹</span>
            </button>
            <button type="button" class="wb-quick-item" @click="openFileChanges">
              <History :size="15" :stroke-width="1.8" />
              <span>查看变更</span>
            </button>
          </div>
          <p v-if="!convStore.currentId" class="wb-newtab-foot">发送首条消息创建会话后，浏览器页面会按会话独立保存。</p>
        </div>
      </div>
    </div>

    <!-- 产物页签：当前会话工作区产物列表 + 渲染预览 -->
    <div v-show="workbenchStore.tab === 'artifacts'" class="wb-artifacts">
      <div class="wb-artifacts-bar">
        <span class="wb-artifacts-count">
          产物（{{ artifactItems.length }}）
          <!-- 任务运行中状态标记：明确告诉用户当前任务尚未结束、产物仍在更新 -->
          <span v-if="conversationRunning" class="wb-running-pill">
            <LoaderCircle :size="11" :stroke-width="2" class="wb-spin" />
            任务进行中
          </span>
        </span>
        <div class="wb-artifacts-bar-actions">
          <button type="button" class="wb-mini-btn" :disabled="!convStore.currentId" @click="openWorkspaceFolder">打开工作区</button>
          <button type="button" class="wb-mini-btn" :disabled="artifactsLoading" @click="refreshArtifacts()">
            {{ artifactsLoading ? '加载中…' : '刷新' }}
          </button>
        </div>
      </div>
      <div v-if="artifactsMessage" class="wb-artifacts-msg">{{ artifactsMessage }}</div>
      <div v-if="!convStore.currentId" class="wb-empty">发送首条消息创建会话后，智能体生成的文件会出现在这里。</div>
      <div v-else-if="artifactItems.length === 0 && !artifactsLoading" class="wb-empty">
        当前会话工作区还没有文件。可以让智能体生成 HTML、报告或图片后再来查看。
      </div>
      <template v-else>
        <div class="wb-artifacts-list">
          <button
            v-for="item in artifactItems"
            :key="item.relativePath"
            type="button"
            class="wb-artifact-item"
            :class="{ active: selectedArtifact?.relativePath === item.relativePath, generating: isArtifactGenerating(item) }"
            :title="item.relativePath"
            @click="selectArtifactItem(item)"
          >
            <FileText :size="14" :stroke-width="1.8" class="wb-artifact-icon" />
            <span class="wb-artifact-name">{{ item.name }}</span>
            <!-- 生成中条目用旋转图标 + 文案明确区分过程版本，避免用户误以为任务已完成 -->
            <span class="wb-artifact-meta">
              <LoaderCircle v-if="isArtifactGenerating(item)" :size="11" :stroke-width="2" class="wb-spin wb-artifact-meta-icon" />
              {{ formatSize(item.size) }} · {{ item.source === 'upload' ? '上传' : isArtifactGenerating(item) ? '生成中…' : '生成' }}
            </span>
          </button>
        </div>
        <div v-if="selectedArtifact" class="wb-artifacts-preview">
          <div class="wb-preview-head">
            <span class="wb-preview-name" :title="selectedArtifact.relativePath">{{ selectedArtifact.relativePath }}</span>
            <div class="wb-preview-actions">
              <button type="button" class="wb-mini-btn" @click="revealSelectedArtifact">定位</button>
              <!-- 生成中禁用导出，避免把半成品当最终结果带走 -->
              <button
                type="button"
                class="wb-mini-btn"
                :disabled="selectedArtifactGenerating"
                :title="selectedArtifactGenerating ? '任务仍在处理中，完成后可导出最终版本' : '导出'"
                @click="exportSelectedArtifact"
              >
                导出
              </button>
            </div>
          </div>
          <!-- 过程版本提示条：任务结束后自动刷新为最终结果 -->
          <div v-if="selectedArtifactGenerating" class="wb-preview-draft">
            <LoaderCircle :size="12" :stroke-width="2" class="wb-spin" />
            <span>任务仍在处理中，当前为过程版本，完成后会自动刷新为最终结果</span>
          </div>
          <div class="wb-preview-stage">
            <ArtifactPreviewBody
              :artifact="artifactPreview"
              :file-name="selectedArtifact.name"
              :loading="artifactPreviewLoading"
              :error="artifactPreviewError"
            />
          </div>
        </div>
        <div v-else class="wb-empty wb-empty-inline">点击上方文件查看渲染预览</div>
      </template>
    </div>

    <!-- 阶段 32：对话摘要页签：当前会话的相关记忆/产物/资源/后台任务/任务规划 -->
    <div v-show="workbenchStore.tab === 'overview'" class="wb-overview">
      <ConversationOverviewPanel
        :conversation-id="convStore.currentId"
        :active="workbenchStore.visible && workbenchStore.tab === 'overview'"
      />
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import {
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  FileText,
  Files,
  FolderOpen,
  Globe,
  History,
  // 阶段 32：对话摘要页签与快捷入口图标
  ListTree,
  LoaderCircle,
  Maximize2,
  Minimize2,
  Plus,
  RotateCw,
  X
} from 'lucide-vue-next'
import type { ArtifactItemView, ArtifactReadResult } from '@shared/models'
import {
  createEmptyBrowserPanelState,
  type BrowserPanelState,
  type BrowserPanelTab
} from '@shared/browser-panel'
import { useConversationsStore } from '../../stores/conversations'
// 会话运行态仓库：产物面板需要区分「生成中」与「已完成」，并在完成后自动刷新
import { useChatRuntimeStore } from '../../stores/chatRuntime'
import { useWorkbenchStore } from '../../stores/workbench'
// 共享产物状态判定：与产物弹窗保持同一套「过程版本」判定逻辑
import { isArtifactInProgress } from '@shared/artifact-preview'
import type { WorkbenchTab } from '../../stores/workbench'
import ArtifactPreviewBody from '../common/ArtifactPreviewBody.vue'
// 阶段 32：对话摘要面板组件（五分区聚合展示）
import ConversationOverviewPanel from './ConversationOverviewPanel.vue'

// 会话仓库：右侧工作台跟随当前会话展示浏览器与产物
const convStore = useConversationsStore()
// 当前路由：仅聊天页自动拉起浏览器面板，避免在设置/管理页突然挤出工作台
const route = useRoute()
// 工作台 UI 仓库（展开状态、当前页签、产物聚焦请求）
const workbenchStore = useWorkbenchStore()
// 会话运行态仓库：当前会话是否在生成、本轮运行开始时间
const chatRuntime = useChatRuntimeStore()

// 当前会话浏览器状态（由主进程 browser:state 事件持续更新）
const browserState = ref<BrowserPanelState>(createEmptyBrowserPanelState(''))
// 地址栏输入值
const addressInput = ref('')
// 地址栏输入框引用，用于判断聚焦状态与新标签页自动聚焦
const addressInputRef = ref<HTMLInputElement | null>(null)
// 浏览器操作错误提示
const browserError = ref('')
// 是否正在显示“新标签页”DOM 覆盖层（此时必须隐藏原生 WebContentsView）
const newTabDraft = ref(false)
// 浏览器内容区 DOM 占位引用，用于计算原生视图位置
const browserHostRef = ref<HTMLDivElement | null>(null)
// 最近一次下发给主进程 bounds 的会话 ID（切到新对话草稿时也用它隐藏旧会话原生视图）
let lastBoundConversationId = ''
// 最近一次下发给主进程的 bounds 缓存键，避免重复 IPC
let lastBoundsKey = ''
// 是否有全屏弹窗遮罩（如聊天产物预览弹窗、外部确认弹窗）需要临时隐藏原生视图
const viewSuppressed = ref(false)
// 页面是否被全屏模态框/遮罩挡住（阶段 23 体验修复：统一识别所有弹窗与路由切换）
const overlayBlocked = ref(false)
// 下一帧 bounds 同步句柄
let boundsRaf = 0
// 浏览器可见期间的持续对齐循环句柄
let boundsLoopRaf = 0
// 持续对齐循环帧计数（低频同步遮罩状态）
let boundsLoopFrame = 0
// 低频兜底巡检定时器（页面隐藏/切页签时也保证显隐一致）
let exposureTimer: ReturnType<typeof setInterval> | null = null
// 浏览器内容区 ResizeObserver
let hostResizeObserver: ResizeObserver | null = null
// 主进程状态事件取消订阅函数
let unsubscribeBrowserState: (() => void) | null = null

// 产物页签状态：列表、选中项、预览与加载错误
const artifactItems = ref<ArtifactItemView[]>([])
const selectedArtifact = ref<ArtifactItemView | null>(null)
const artifactPreview = ref<ArtifactReadResult | null>(null)
const artifactsLoading = ref(false)
const artifactPreviewLoading = ref(false)
const artifactPreviewError = ref('')
const artifactsMessage = ref('')
// 当前会话是否正在运行（用于把落盘产物区分为过程版本还是最终版本）
const conversationRunning = computed(() => (convStore.currentId ? chatRuntime.isRunning(convStore.currentId) : false))
// 当前会话本轮运行开始时间戳（毫秒，未运行时为 0）
const conversationStartedAt = computed(() => (convStore.currentId ? chatRuntime.runningSince(convStore.currentId) : 0))

/** 判断产物是否为本轮任务仍在写入的过程版本（与产物弹窗共用同一判定）。 */
function isArtifactGenerating(item: ArtifactItemView | null | undefined): boolean {
  // 运行中 + 本轮开始后修改的生成产物才算生成中
  return isArtifactInProgress(item, conversationRunning.value, conversationStartedAt.value)
}

// 当前选中的产物是否仍在生成中（生成中禁止导出并显示草稿提示条）
const selectedArtifactGenerating = computed(() => isArtifactGenerating(selectedArtifact.value))

// 当前活动标签页
const activeTab = computed<BrowserPanelTab | null>(() => {
  // 从状态列表中找 active 标记的标签
  return browserState.value.tabs.find((tab) => tab.active) ?? browserState.value.tabs.find((tab) => tab.tabId === browserState.value.activeTabId) ?? null
})

// 是否显示新标签页覆盖层：正在新建草稿或当前会话没有任何标签
const showNewTabPage = computed(() => newTabDraft.value || browserState.value.tabs.length === 0)

// 地址栏草稿是否可解析成规范 URL（用于系统浏览器打开按钮禁用态）
const normalizedDraftUrl = computed(() => {
  // 去掉首尾空白
  const raw = addressInput.value.trim()
  // 空值视为不可用
  if (!raw) return ''
  // 有协议直接返回，否则补 https://
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) ? raw : `https://${raw}`
})

/** 标签页展示标题：优先页面标题，其次域名/地址，最后兜底“新标签页”。 */
function browserTabLabel(tab: BrowserPanelTab): string {
  // 页面标题非空直接使用
  if (tab.title && tab.title.trim()) return tab.title.trim()
  // 尝试从 URL 提取主机名
  try {
    // 解析地址
    const parsed = new URL(tab.url)
    // 返回主机名
    return parsed.hostname || tab.url
  } catch {
    // 解析失败时兜底标题
    return tab.url ? tab.url : '新标签页'
  }
}

/** 格式化产物大小，保持与主工作台一致的紧凑展示。 */
function formatSize(size: number): string {
  // 小于 1KB 显示字节
  if (size < 1024) return `${size} B`
  // 小于 1MB 显示 KB
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  // 其余显示 MB
  return `${(size / 1024 / 1024).toFixed(2)} MB`
}

/** 切换工作台页签（浏览器 / 产物）。 */
function switchPanelTab(tab: WorkbenchTab): void {
  // 更新全局仓库页签
  workbenchStore.tab = tab
  // 切到产物页时刷新产物列表
  if (tab === 'artifacts') void refreshArtifacts()
  // 切换页签后重新计算原生视图显隐
  schedulePushBounds()
}

/** 聚焦地址栏并选中全部文本，方便直接输入新网址。 */
function focusAddress(): void {
  // 下一帧等待 DOM 可见后聚焦
  void nextTick(() => {
    // 聚焦输入框
    addressInputRef.value?.focus()
    // 选中已有地址
    addressInputRef.value?.select()
  })
}

/** 新建标签页：展示 DOM 新标签页并隐藏原生视图，等待输入网址。 */
function startNewTab(): void {
  // 进入新标签草稿态
  newTabDraft.value = true
  // 清空地址栏
  addressInput.value = ''
  // 清除错误提示
  browserError.value = ''
  // 立即隐藏原生视图露出覆盖层
  schedulePushBounds()
  // 聚焦地址栏
  focusAddress()
}

/** 点击标签切换活动标签页。 */
async function selectTab(tabId: string): Promise<void> {
  // 若点击的就是当前活动标签且不在草稿态，无需切换
  if (!convStore.currentId) return
  // 清空错误
  browserError.value = ''
  // 退出新标签草稿态
  newTabDraft.value = false
  // 若点击当前活动标签只恢复显示
  if (tabId === browserState.value.activeTabId) {
    // 同步地址栏
    addressInput.value = activeTab.value?.url || ''
    // 恢复原生视图
    schedulePushBounds()
    // 结束
    return
  }
  // 调用主进程切换活动标签
  const result = await window.api.browser.switchTab(convStore.currentId, tabId)
  // 失败展示错误
  if (!result.ok) browserError.value = result.message || '切换标签页失败'
  // 应用返回状态
  if (result.state && result.state.conversationId === convStore.currentId) {
    // 更新状态
    browserState.value = result.state
    // 同步地址栏到新活动标签
    addressInput.value = activeTab.value?.url || ''
  }
  // 原生视图切到新标签
  schedulePushBounds()
}

/** 关闭指定标签页。 */
async function closeTab(tabId: string): Promise<void> {
  // 无会话直接返回
  if (!convStore.currentId) return
  // 调用主进程关闭
  const result = await window.api.browser.closeTab(convStore.currentId, tabId)
  // 失败提示
  if (!result.ok) browserError.value = result.message || '关闭标签页失败'
  // 应用状态
  if (result.state && result.state.conversationId === convStore.currentId) {
    // 更新状态
    browserState.value = result.state
  }
  // 关闭后若没有剩余标签则显示新标签页
  if (browserState.value.tabs.length === 0) newTabDraft.value = false
  // 同步地址栏
  addressInput.value = activeTab.value?.url || ''
  // 重新布局原生视图
  schedulePushBounds()
}

/** 提交地址栏：草稿/无标签时新建标签页，否则在当前标签内导航。 */
async function submitAddress(): Promise<void> {
  // 无会话或空地址忽略
  if (!convStore.currentId || !addressInput.value.trim()) return
  // 清空旧错误
  browserError.value = ''
  // 判断是否新建标签
  const createNew = newTabDraft.value || browserState.value.tabs.length === 0
  // 调用对应 IPC
  const result = createNew
    ? await window.api.browser.newTab(convStore.currentId, addressInput.value.trim())
    : await window.api.browser.navigate(convStore.currentId, addressInput.value.trim())
  // 失败提示并保留输入
  if (!result.ok) {
    browserError.value = result.message || '打开网页失败'
    return
  }
  // 成功后退出草稿态
  newTabDraft.value = false
  // 应用最新状态
  if (result.state && result.state.conversationId === convStore.currentId) {
    // 更新浏览器状态
    browserState.value = result.state
    // 同步地址栏为规范化后的活动地址
    addressInput.value = activeTab.value?.url || normalizedDraftUrl.value
  }
  // 显示原生视图
  schedulePushBounds()
}

/** 执行前进/后退/刷新/停止加载动作。 */
async function runNavAction(action: 'back' | 'forward' | 'reload' | 'stop'): Promise<void> {
  // 无会话直接返回
  if (!convStore.currentId) return
  // 调用主进程动作
  const result = await window.api.browser.navAction(convStore.currentId, action)
  // 失败提示
  if (!result.ok) browserError.value = result.message || '浏览器操作失败'
  // 更新状态
  if (result.state && result.state.conversationId === convStore.currentId) {
    // 应用状态
    browserState.value = result.state
  }
}

/** 用系统默认浏览器打开当前页面或地址栏草稿地址。 */
async function openInSystemBrowser(): Promise<void> {
  // 无会话直接返回
  if (!convStore.currentId) return
  // 优先使用地址栏里已修改的地址，否则交给主进程取当前活动页
  const target = addressInput.value.trim() && addressInput.value.trim() !== activeTab.value?.url ? addressInput.value.trim() : undefined
  // 调用主进程在系统浏览器打开
  const result = await window.api.browser.openExternal(convStore.currentId, target)
  // 失败展示原因
  if (!result.ok) browserError.value = result.message || '无法打开系统浏览器'
}

/** 打开当前会话工作区文件夹（复用产物 reveal 接口，内部校验登录与会话归属）。 */
async function openWorkspaceFolder(): Promise<void> {
  // 无会话提示
  if (!convStore.currentId) {
    artifactsMessage.value = '请先创建会话'
    return
  }
  try {
    // 不传 relativePath 表示打开工作区根目录
    const result = await window.api.artifacts.reveal(convStore.currentId)
    // 失败提示
    if (!result.ok) artifactsMessage.value = result.message || '打开工作区失败'
  } catch (error) {
    // 异常提示
    artifactsMessage.value = error instanceof Error ? error.message : '打开工作区失败'
  }
}

/** 请求主窗口打开“文件修改”弹窗（复用 AppLayout 已有能力，不重复实现）。 */
function openFileChanges(): void {
  // 通知外层布局打开文件修改记录
  window.dispatchEvent(new CustomEvent('fang:open-file-history'))
}

/** 从主进程读取当前会话浏览器状态（不创建新驱动）。 */
async function loadBrowserState(): Promise<void> {
  // 取当前会话 ID
  const conversationId = convStore.currentId
  // 无会话清空状态
  if (!conversationId) {
    browserState.value = createEmptyBrowserPanelState('')
    addressInput.value = ''
    newTabDraft.value = false
    schedulePushBounds()
    return
  }
  try {
    // 读取状态
    const result = await window.api.browser.getState(conversationId)
    // 期间切换会话则丢弃旧结果
    if (convStore.currentId !== conversationId) return
    // 应用状态或空状态
    if (result.state) browserState.value = result.state
    // 新会话无标签时展示新标签页，有标签时退出草稿态显示活动页
    newTabDraft.value = false
    // 同步地址栏
    addressInput.value = activeTab.value?.url || ''
  } catch {
    // 读取失败保持空状态
    browserState.value = createEmptyBrowserPanelState(conversationId)
  }
  // 布局原生视图
  schedulePushBounds()
}

/** 判断页面上是否存在覆盖大半个窗口的 fixed 遮罩/弹窗；有则必须隐藏原生 WebContentsView。 */
function hasBlockingOverlay(): boolean {
  // 当前窗口视口尺寸
  const vw = window.innerWidth
  const vh = window.innerHeight
  // 视口无效时按无遮罩处理
  if (vw <= 0 || vh <= 0) return false
  // 覆盖常见弹窗/遮罩命名：设置、搜索、房产复核、文件修改、项目、确认框、权限确认、拖拽上传、窄屏侧栏遮罩
  const candidates = document.querySelectorAll<HTMLElement>(
    '[role="dialog"], [class*="mask"], [class*="overlay"], [class*="backdrop"]'
  )
  // 遍历候选元素，只看 fixed 且接近铺满窗口的节点，避免小浮层误隐藏浏览器
  for (const el of candidates) {
    // 工作台自身内部节点不视为遮挡
    if (el.closest('.wb-panel')) continue
    // 读取计算样式
    const style = window.getComputedStyle(el)
    // 隐藏或不可见节点跳过
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue
    // 只有 fixed 定位的模态层才会盖住侧边工作台区域
    if (style.position !== 'fixed') continue
    // 读取节点尺寸
    const rect = el.getBoundingClientRect()
    // 尺寸无效跳过
    if (rect.width <= 0 || rect.height <= 0) continue
    // 覆盖面积和宽高都达到窗口 20%/40% 以上才视为全屏模态遮罩
    const areaRatio = (rect.width * rect.height) / (vw * vh)
    if (areaRatio >= 0.2 && rect.width >= vw * 0.4 && rect.height >= vh * 0.4) return true
  }
  // 没有发现全屏遮罩
  return false
}

/** 同步遮罩状态：任意模态框/路由变化后立即触发原生视图显隐重算。 */
function syncOverlayBlocked(): void {
  // 检测当前是否存在全屏模态遮罩
  const blocked = hasBlockingOverlay()
  // 状态变化时才更新并触发重算，避免无意义刷新
  if (blocked !== overlayBlocked.value) {
    // 更新遮罩阻止显示标记
    overlayBlocked.value = blocked
    // 下一帧重新下发 bounds
    schedulePushBounds()
  }
}

/** 计算并下发浏览器原生视图位置/显隐给主进程。 */
function pushBoundsNow(): void {
  // 取当前会话
  const conversationId = convStore.currentId
  // 新对话草稿没有会话 ID：显式隐藏上一个会话的原生视图，避免浏览器残留在欢迎页上
  if (!conversationId) {
    // 之前有绑定过会话且还残留显示时需要隐藏
    if (lastBoundConversationId) {
      // 记录要隐藏的旧会话
      const previousConversationId = lastBoundConversationId
      // 清空最近绑定会话
      lastBoundConversationId = ''
      // 清空缓存键，确保下次同会话重新下发
      lastBoundsKey = ''
      // 通知主进程挂起全部会话视图
      void window.api.browser.setBounds(previousConversationId, null).catch(() => undefined)
    }
    // 结束
    return
  }
  // 是否应该显示原生视图：聊天路由 + 面板可见 + 浏览器页签 + 非新标签覆盖层 + 无遮罩 + 有活动标签
  const shouldShowNative =
    route.path === '/chat' &&
    workbenchStore.visible &&
    workbenchStore.tab === 'browser' &&
    !showNewTabPage.value &&
    !viewSuppressed.value &&
    !overlayBlocked.value &&
    activeTab.value !== null
  // 默认下发 null 隐藏
  let bounds: { x: number; y: number; width: number; height: number } | null = null
  // 需要显示时读取 DOM 占位区域
  if (shouldShowNative && browserHostRef.value) {
    // 取占位区域相对视口的矩形
    const rect = browserHostRef.value.getBoundingClientRect()
    // 宽高足够才显示，避免闪烁或 0 尺寸视图
    if (rect.width >= 8 && rect.height >= 8) {
      // 转为整数 DIP
      bounds = {
        x: Math.max(0, Math.round(rect.left)),
        y: Math.max(0, Math.round(rect.top)),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      }
    }
  }
  // 构造缓存键，重复相同值不重复 IPC
  const key = `${conversationId}|${bounds ? JSON.stringify(bounds) : 'null'}`
  // 命中缓存直接返回
  if (key === lastBoundsKey) return
  // 记录最新键
  lastBoundsKey = key
  // 记录最近绑定会话，供新对话草稿/卸载时隐藏旧视图
  lastBoundConversationId = conversationId
  // 异步下发，忽略异常（窗口切换/退出时可能销毁）
  void window.api.browser.setBounds(conversationId, bounds).catch(() => undefined)
}

/** 合并同一帧内的多次布局变化，只下发一次 bounds。 */
function schedulePushBounds(): void {
  // 取消上一帧未执行回调
  if (boundsRaf) cancelAnimationFrame(boundsRaf)
  // 下一帧读取最终布局
  boundsRaf = requestAnimationFrame(() => {
    // 重置句柄
    boundsRaf = 0
    // 下发位置与显隐
    pushBoundsNow()
  })
}

/** 浏览器页签可见期间持续逐帧对齐原生视图，修复拖拽/布局过渡/隐藏后残留错位。 */
function boundsLoopTick(): void {
  // 清空当前帧句柄
  boundsLoopRaf = 0
  // 面板收起或切到产物页后自动停止循环
  if (!workbenchStore.visible || workbenchStore.tab !== 'browser') return
  // 帧计数自增
  boundsLoopFrame += 1
  // 约每 5 帧（80ms 左右）同步一次遮罩与路由状态，弹窗一出现就尽快隐藏原生视图
  if (boundsLoopFrame % 5 === 0) syncOverlayBlocked()
  // 每帧推送一次当前位置，同值经缓存去重不产生 IPC
  pushBoundsNow()
  // 继续下一帧
  boundsLoopRaf = requestAnimationFrame(boundsLoopTick)
}

/** 根据面板是否可见启动或停止持续对齐循环。 */
function syncBoundsLoop(): void {
  // 面板可见且处于浏览器页签时才需要持续对齐
  if (workbenchStore.visible && workbenchStore.tab === 'browser') {
    // 已在循环中则不重复启动
    if (boundsLoopRaf) return
    // 启动前先同步遮罩状态
    syncOverlayBlocked()
    // 重置帧计数
    boundsLoopFrame = 0
    // 启动循环
    boundsLoopRaf = requestAnimationFrame(boundsLoopTick)
    // 结束
    return
  }
  // 已停止或不需要循环时确保句柄取消
  if (boundsLoopRaf) {
    // 取消未执行帧
    cancelAnimationFrame(boundsLoopRaf)
    // 清空句柄
    boundsLoopRaf = 0
  }
}

/**
 * 刷新当前会话产物列表。
 * @param silent 静默刷新（运行中轮询使用）：不切换「加载中」状态，避免按钮文字闪烁
 */
async function refreshArtifacts(silent = false): Promise<void> {
  // 取当前会话
  const conversationId = convStore.currentId
  // 无会话清空列表
  if (!conversationId) {
    artifactItems.value = []
    selectedArtifact.value = null
    artifactPreview.value = null
    return
  }
  // 非静默刷新才进入加载态
  if (!silent) artifactsLoading.value = true
  try {
    // 调主进程扫描工作区（内部鉴权）
    const result = await window.api.artifacts.list(conversationId)
    // 期间切换会话丢弃结果
    if (convStore.currentId !== conversationId) return
    // 成功更新列表
    if (result.ok) {
      artifactItems.value = result.items || []
      artifactsMessage.value = ''
      // 保留仍存在的选中项
      if (selectedArtifact.value) {
        // 查找同路径项
        const still = artifactItems.value.find((item) => item.relativePath === selectedArtifact.value?.relativePath)
        // 已删除则清空预览
        if (!still) {
          selectedArtifact.value = null
          artifactPreview.value = null
        }
      }
    } else {
      // 失败提示
      artifactsMessage.value = result.message || '读取产物列表失败'
    }
  } catch (error) {
    // 异常提示
    artifactsMessage.value = error instanceof Error ? error.message : '读取产物列表失败'
  } finally {
    // 非静默刷新才结束加载态
    if (!silent) artifactsLoading.value = false
  }
}

/** 选中产物并读取预览。 */
async function selectArtifactItem(item: ArtifactItemView): Promise<void> {
  // 取当前会话
  const conversationId = convStore.currentId
  // 无会话返回
  if (!conversationId) return
  // 记录选中项并重置状态
  selectedArtifact.value = item
  artifactPreview.value = null
  artifactPreviewError.value = ''
  // 进入预览加载态
  artifactPreviewLoading.value = true
  try {
    // 读取产物预览
    const result = await window.api.artifacts.read(conversationId, item.relativePath)
    // 已切换文件或会话丢弃结果
    if (selectedArtifact.value?.relativePath !== item.relativePath || convStore.currentId !== conversationId) return
    // 成功保存预览
    if (result.ok) artifactPreview.value = result
    // 失败展示原因
    else artifactPreviewError.value = result.message || '无法预览该文件'
  } catch (error) {
    // 异常展示原因
    artifactPreviewError.value = error instanceof Error ? error.message : '读取预览失败'
  } finally {
    // 结束加载态
    artifactPreviewLoading.value = false
  }
}

/** 在系统文件管理器中定位当前选中产物。 */
async function revealSelectedArtifact(): Promise<void> {
  // 无会话或选中项返回
  if (!convStore.currentId || !selectedArtifact.value) return
  // 调用定位接口
  const result = await window.api.artifacts.reveal(convStore.currentId, selectedArtifact.value.relativePath)
  // 失败写提示
  if (!result.ok) artifactsMessage.value = result.message || '定位文件失败'
}

/** 导出当前选中产物。 */
async function exportSelectedArtifact(): Promise<void> {
  // 无会话或选中项返回
  if (!convStore.currentId || !selectedArtifact.value) return
  try {
    // 调用另存导出
    const result = await window.api.artifacts.export(convStore.currentId, selectedArtifact.value.relativePath)
    // 失败且非用户取消时提示
    if (!result.ok && !result.cancelled) artifactsMessage.value = result.message || '导出失败'
  } catch (error) {
    // 异常提示
    artifactsMessage.value = error instanceof Error ? error.message : '导出失败'
  }
}

// 监听当前会话运行态变化：运行结束时自动刷新产物列表与当前预览，避免用户停留在过程版本
watch(
  () => (convStore.currentId ? chatRuntime.isRunning(convStore.currentId) : false),
  async (running, wasRunning) => {
    // 状态未发生真实翻转时忽略
    if (running === wasRunning) return
    // 面板未展开或不在产物页时无需刷新（切回产物页会重新加载）
    if (!workbenchStore.visible || workbenchStore.tab !== 'artifacts') return
    // 运行开始：静默刷新一次列表，让新落盘的过程产物及时出现
    if (running) {
      // 静默刷新列表
      void refreshArtifacts(true)
      // 结束本次监听
      return
    }
    // 运行结束：刷新列表并重新读取当前选中产物的最终版本
    await refreshArtifacts(true)
    // 取刷新后仍保留的选中项
    const target = selectedArtifact.value
    // 有选中项时重新读取最终版预览
    if (target) {
      // 查找同路径最新条目（大小与修改时间已更新）
      const latest = artifactItems.value.find((item) => item.relativePath === target.relativePath)
      // 仍存在则重新加载预览，触发 iframe 换版本号刷新
      if (latest) await selectArtifactItem(latest)
    }
  }
)

// 监听当前会话切换：重新读取浏览器状态并清空产物页
watch(
  () => convStore.currentId,
  () => {
    // 切换前清掉旧状态缓存键，确保新会话一定下发 bounds/隐藏
    lastBoundsKey = ''
    // 清空产物选择与预览
    artifactItems.value = []
    selectedArtifact.value = null
    artifactPreview.value = null
    artifactPreviewError.value = ''
    artifactsMessage.value = ''
    // 结束草稿态
    newTabDraft.value = false
    // 读取新会话浏览器状态
    void loadBrowserState()
    // 若当前在产物页则刷新产物
    if (workbenchStore.visible && workbenchStore.tab === 'artifacts') void refreshArtifacts()
  }
)

// 监听活动标签地址/切换变化：同步地址栏（用户正在输入时不打断）
watch(
  () => [activeTab.value?.tabId, activeTab.value?.url] as const,
  () => {
    // 地址栏获得焦点时不覆盖用户输入
    if (document.activeElement === addressInputRef.value) return
    // 同步当前活动标签地址
    addressInput.value = activeTab.value?.url || ''
  }
)

// 监听面板显隐、页签、全屏状态与草稿态变化：重新计算原生视图边界并启停持续对齐循环
watch(
  () => [workbenchStore.visible, workbenchStore.tab, workbenchStore.maximized, newTabDraft.value, viewSuppressed.value, activeTab.value?.tabId] as const,
  () => {
    // 切到产物页时刷新一次列表
    if (workbenchStore.visible && workbenchStore.tab === 'artifacts') void refreshArtifacts()
    // 面板/页签变化时同步持续对齐循环
    syncBoundsLoop()
    // 下一帧布局稳定后下发 bounds
    schedulePushBounds()
  }
)

// 监听路由切换：离开聊天页立即隐藏原生视图，回到聊天页再按需恢复
watch(
  () => route.path,
  () => {
    // 同步遮罩状态（路由变化本身也在 pushBoundsNow 中判断）
    syncOverlayBlocked()
    // 重新布局原生视图
    schedulePushBounds()
  }
)

// 监听全屏遮罩状态变化：出现遮罩立即隐藏，消失后自动恢复
watch(overlayBlocked, () => schedulePushBounds())

// 监听 ChatView / 其他入口发来的产物聚焦请求
watch(
  () => workbenchStore.artifactFocus?.nonce,
  async () => {
    // 取请求
    const focus = workbenchStore.artifactFocus
    // 无请求或非当前会话忽略
    if (!focus || focus.conversationId !== convStore.currentId) return
    // 刷新列表
    await refreshArtifacts()
    // 查找目标文件
    const target = artifactItems.value.find((item) => item.relativePath === focus.relativePath)
    // 存在则选中并加载预览
    if (target) await selectArtifactItem(target)
  }
)

/** 处理聊天产物弹窗等全屏遮罩对原生视图的临时隐藏请求。 */
function onSuppressWorkbenchView(event: Event): void {
  // 读取事件 detail 中的 suppressed 字段
  const detail = (event as CustomEvent<{ suppressed?: boolean }>).detail
  // 更新遮罩状态
  viewSuppressed.value = detail?.suppressed === true
  // 重新计算原生视图显隐
  schedulePushBounds()
}

// 交互后下一帧同步遮罩状态：模态框刚由点击/键盘打开时也能在绘制前隐藏原生视图
let interactionCheckRaf = 0
function scheduleInteractionCheck(): void {
  // 已有待执行帧则复用
  if (interactionCheckRaf) return
  // 下一帧 Vue 已更新 DOM，检测遮罩并重新下发 bounds
  interactionCheckRaf = requestAnimationFrame(() => {
    // 清空句柄
    interactionCheckRaf = 0
    // 同步遮罩状态
    syncOverlayBlocked()
    // 重新下发 bounds
    schedulePushBounds()
  })
}

// 运行中产物列表静默轮询定时器（只刷新列表，不重载预览，避免半成品导致预览闪跳）
let artifactPollTimer: ReturnType<typeof setInterval> | null = null

onMounted(() => {
  // 监听全屏遮罩隐藏原生视图事件（保留旧入口兼容）
  window.addEventListener('fang-workbench-suppress-view', onSuppressWorkbenchView)
  // 全局捕获点击与键盘操作，弹窗刚打开时立即隐藏原生视图
  document.addEventListener('pointerdown', scheduleInteractionCheck, true)
  document.addEventListener('keydown', scheduleInteractionCheck, true)
  // 布局过渡结束后再对齐一次（工作台宽度动画、侧栏展开收起等）
  window.addEventListener('transitionend', schedulePushBounds, true)
  // 订阅主进程浏览器状态推送
  unsubscribeBrowserState = window.api.browser.onState((state) => {
    // 只处理当前会话的状态
    if (!state || state.conversationId !== convStore.currentId) return
    // 更新状态
    browserState.value = state
    // 有新标签且出现活动标签时退出新标签草稿态，直接显示页面
    if (state.tabs.some((tab: BrowserPanelTab) => tab.active)) newTabDraft.value = false
    // 地址栏未聚焦时同步当前活动标签地址
    if (document.activeElement !== addressInputRef.value) addressInput.value = activeTab.value?.url || ''
    // 阶段 51：智能体内部浏览器搜索不自动弹出右侧工作台，保持后台安静执行；用户可通过顶栏工作台按钮或任务产物入口主动查看
    // 状态变化后同步原生视图位置/显隐
    schedulePushBounds()
  })
  // 监听浏览器内容占位尺寸变化（窗口缩放、侧栏拖拽、全屏切换）
  if (browserHostRef.value && typeof ResizeObserver !== 'undefined') {
    // 创建尺寸观察器
    hostResizeObserver = new ResizeObserver(() => schedulePushBounds())
    // 观察占位区域
    hostResizeObserver.observe(browserHostRef.value)
  }
  // 窗口尺寸变化也触发一次（覆盖最大化等布局变化）
  window.addEventListener('resize', schedulePushBounds)
  // 低频兜底巡检：任何未捕获的模态框或布局变化最多约 160ms 内纠正
  exposureTimer = setInterval(() => {
    // 同步遮罩状态
    syncOverlayBlocked()
    // 重算显隐与位置（同值经缓存去重）
    schedulePushBounds()
  }, 160)
  // 运行中低频刷新产物列表：让新生成的过程产物及时出现在列表里并标为「生成中」
  artifactPollTimer = setInterval(() => {
    // 面板未展开或不在产物页时跳过
    if (!workbenchStore.visible || workbenchStore.tab !== 'artifacts') return
    // 非运行中或有手动刷新在途时跳过
    if (!conversationRunning.value || artifactsLoading.value) return
    // 静默刷新列表
    void refreshArtifacts(true)
  }, 1500)
  // 初始化同步遮罩并启动持续对齐循环
  syncOverlayBlocked()
  syncBoundsLoop()
  // 初始化读取当前会话浏览器状态
  void loadBrowserState()
  // 若工作台默认在产物页则加载产物
  if (workbenchStore.visible && workbenchStore.tab === 'artifacts') void refreshArtifacts()
})

onBeforeUnmount(() => {
  // 取消未执行的下一帧 bounds 回调
  if (boundsRaf) cancelAnimationFrame(boundsRaf)
  // 取消持续对齐循环
  if (boundsLoopRaf) cancelAnimationFrame(boundsLoopRaf)
  // 取消交互检测帧
  if (interactionCheckRaf) cancelAnimationFrame(interactionCheckRaf)
  // 清理低频巡检定时器
  if (exposureTimer) clearInterval(exposureTimer)
  // 清空定时器引用
  exposureTimer = null
  // 清理运行中产物列表轮询定时器
  if (artifactPollTimer) clearInterval(artifactPollTimer)
  // 清空轮询定时器引用
  artifactPollTimer = null
  // 断开尺寸观察器
  hostResizeObserver?.disconnect()
  // 移除窗口监听
  window.removeEventListener('resize', schedulePushBounds)
  // 移除过渡结束监听
  window.removeEventListener('transitionend', schedulePushBounds, true)
  // 移除全局交互监听
  document.removeEventListener('pointerdown', scheduleInteractionCheck, true)
  document.removeEventListener('keydown', scheduleInteractionCheck, true)
  // 移除全屏遮罩事件监听
  window.removeEventListener('fang-workbench-suppress-view', onSuppressWorkbenchView)
  // 取消浏览器状态订阅
  unsubscribeBrowserState?.()
  // 卸载时隐藏最近绑定的会话原生视图，避免残留覆盖层
  if (lastBoundConversationId || convStore.currentId) {
    // 优先隐藏最近绑定会话，兜底当前会话
    void window.api.browser.setBounds(lastBoundConversationId || convStore.currentId, null).catch(() => undefined)
  }
})
</script>

<style scoped>
/* 侧边工作台整体容器：占满 AppLayout 分配的右侧区域 */
.wb-panel {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  background: var(--panel-bg, #ffffff);
}

/* 顶部页签栏 */
.wb-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 44px;
  padding: 0 10px;
  border-bottom: 1px solid var(--border, #e5e7eb);
  flex-shrink: 0;
}

.wb-seg {
  display: inline-flex;
  padding: 2px;
  border-radius: 8px;
  background: var(--bg-hover, #eef0f2);
}

.wb-seg-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 27px;
  padding: 0 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary, #5f6672);
  font-size: 12px;
  cursor: pointer;
}

.wb-seg-btn.active {
  background: var(--panel-bg, #ffffff);
  color: var(--text-primary, #1f2329);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.12);
}

.wb-head-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.wb-icon-btn {
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text-secondary, #5f6672);
  cursor: pointer;
}

.wb-icon-btn:hover {
  background: var(--bg-hover, #eef0f2);
  color: var(--text-primary, #1f2329);
}

/* 浏览器区域 */
.wb-browser {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.wb-tabbar {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 36px;
  padding: 4px 8px 0;
  background: var(--panel-bg, #ffffff);
  border-bottom: 1px solid var(--border, #e5e7eb);
  flex-shrink: 0;
}

.wb-tab-list {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 4px;
  overflow-x: auto;
  scrollbar-width: none;
}

.wb-tab-list::-webkit-scrollbar {
  display: none;
}

.wb-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 160px;
  min-width: 76px;
  height: 28px;
  padding: 0 6px 0 9px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--text-secondary, #5f6672);
  font-size: 12px;
  cursor: pointer;
  flex-shrink: 0;
}

.wb-tab:hover {
  background: var(--bg-hover, #eef0f2);
}

.wb-tab.active {
  background: var(--bg-hover, #eef0f2);
  border-color: var(--border, #e5e7eb);
  color: var(--text-primary, #1f2329);
}

.wb-tab-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}

.wb-tab-close {
  width: 16px;
  height: 16px;
  display: grid;
  place-items: center;
  border-radius: 4px;
  flex-shrink: 0;
}

.wb-tab-close:hover {
  background: rgba(15, 23, 42, 0.12);
}

.wb-newtab-btn {
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary, #5f6672);
  cursor: pointer;
  flex-shrink: 0;
}

.wb-newtab-btn:hover {
  background: var(--bg-hover, #eef0f2);
  color: var(--text-primary, #1f2329);
}

.wb-toolbar {
  display: flex;
  align-items: center;
  gap: 2px;
  height: 40px;
  padding: 0 8px;
  border-bottom: 1px solid var(--border, #e5e7eb);
  background: var(--panel-bg, #ffffff);
  flex-shrink: 0;
}

.wb-tool-btn {
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text-secondary, #5f6672);
  cursor: pointer;
  flex-shrink: 0;
}

.wb-tool-btn:hover:not(:disabled) {
  background: var(--bg-hover, #eef0f2);
  color: var(--text-primary, #1f2329);
}

.wb-tool-btn:disabled {
  opacity: 0.35;
  cursor: default;
}

.wb-address-wrap {
  flex: 1;
  min-width: 0;
  margin: 0 4px;
}

.wb-address {
  width: 100%;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--border, #e5e7eb);
  border-radius: 7px;
  background: var(--bg-surface, #f7f8f9);
  color: var(--text-primary, #1f2329);
  font-size: 12px;
  outline: none;
}

.wb-address:focus {
  border-color: var(--accent, #2563eb);
  background: #ffffff;
}

.wb-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  background: #fff3f2;
  color: #b42318;
  font-size: 12px;
  border-bottom: 1px solid #f5c2bd;
  flex-shrink: 0;
}

.wb-error-close {
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  display: grid;
  place-items: center;
}

.wb-browser-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  background: #ffffff;
}

.wb-browser-host {
  position: absolute;
  inset: 0;
  background: #ffffff;
}

/* 新标签页 DOM 覆盖层：没有原生视图覆盖的空白区域才可见 */
.wb-newtab {
  position: absolute;
  inset: 0;
  padding: 28px 20px;
  overflow: auto;
  background: var(--panel-bg, #ffffff);
  display: flex;
  flex-direction: column;
  align-items: center;
}

.wb-newtab-brand {
  width: 42px;
  height: 42px;
  display: grid;
  place-items: center;
  border-radius: 12px;
  background: var(--bg-hover, #eef0f2);
  color: var(--text-secondary, #5f6672);
  margin-bottom: 10px;
}

.wb-newtab-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary, #1f2329);
}

.wb-newtab-desc {
  margin: 8px 0 18px;
  max-width: 320px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-muted, #8a9099);
  text-align: center;
}

.wb-quick-grid {
  width: 100%;
  max-width: 330px;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.wb-quick-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--border, #e5e7eb);
  border-radius: 10px;
  background: var(--panel-bg, #ffffff);
  color: var(--text-primary, #1f2329);
  font-size: 12.5px;
  cursor: pointer;
  text-align: left;
}

.wb-quick-item:hover {
  background: var(--bg-hover, #eef0f2);
  border-color: var(--border-strong, #cfd5dd);
}

.wb-newtab-foot {
  margin-top: 16px;
  font-size: 11.5px;
  color: var(--text-muted, #8a9099);
  text-align: center;
}

/* 阶段 32：对话摘要区域容器（内部滚动交给子组件） */
.wb-overview {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* 产物区域 */
.wb-artifacts {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.wb-artifacts-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 40px;
  padding: 0 10px;
  border-bottom: 1px solid var(--border, #e5e7eb);
  flex-shrink: 0;
}

.wb-artifacts-count {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary, #1f2329);
}

/* 任务进行中胶囊：与产物计数同行，提示当前产物仍可能更新 */
.wb-running-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 18px;
  padding: 0 6px;
  border-radius: 999px;
  background: #eef4ff;
  color: #2b5fd9;
  font-size: 10.5px;
  font-weight: 500;
  white-space: nowrap;
}

.wb-artifacts-bar-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.wb-mini-btn {
  height: 26px;
  padding: 0 9px;
  border: 1px solid var(--border, #e5e7eb);
  border-radius: 7px;
  background: var(--panel-bg, #ffffff);
  color: var(--text-secondary, #5f6672);
  font-size: 11.5px;
  cursor: pointer;
}

.wb-mini-btn:hover:not(:disabled) {
  background: var(--bg-hover, #eef0f2);
  color: var(--text-primary, #1f2329);
}

.wb-mini-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.wb-artifacts-msg {
  padding: 6px 10px;
  font-size: 12px;
  color: #b42318;
  background: #fff3f2;
  border-bottom: 1px solid #f5c2bd;
  flex-shrink: 0;
}

.wb-empty {
  padding: 28px 18px;
  color: var(--text-muted, #8a9099);
  font-size: 12.5px;
  line-height: 1.7;
  text-align: center;
}

.wb-empty-inline {
  padding: 14px 12px;
}

.wb-artifacts-list {
  max-height: 168px;
  overflow: auto;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border, #e5e7eb);
  flex-shrink: 0;
}

.wb-artifact-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 7px 8px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--text-primary, #1f2329);
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}

.wb-artifact-item:hover {
  background: var(--bg-hover, #eef0f2);
}

.wb-artifact-item.active {
  background: var(--bg-hover, #eef0f2);
  border-color: var(--border, #e5e7eb);
}

.wb-artifact-icon {
  color: var(--text-muted, #8a9099);
  flex-shrink: 0;
}

.wb-artifact-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wb-artifact-meta {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--text-muted, #8a9099);
}

/* 生成中条目元信息高亮为品牌蓝，和已完成条目的灰色形成明确区分 */
.wb-artifact-item.generating .wb-artifact-meta {
  color: #2b5fd9;
}

/* 生成中旋转小图标：与文案基线对齐 */
.wb-artifact-meta-icon {
  flex-shrink: 0;
}

/* 预览区过程版本提示条：常驻在预览上方，说明当前内容并非最终结果 */
.wb-preview-draft {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  font-size: 11.5px;
  line-height: 1.5;
  color: #2b5fd9;
  background: #eef4ff;
  border-bottom: 1px solid #d6e4ff;
  flex-shrink: 0;
}

.wb-artifacts-preview {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.wb-preview-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border-bottom: 1px solid var(--border, #e5e7eb);
  flex-shrink: 0;
}

.wb-preview-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
  color: var(--text-secondary, #5f6672);
}

.wb-preview-actions {
  display: flex;
  gap: 5px;
  flex-shrink: 0;
}

.wb-preview-stage {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

.wb-spin {
  animation: wb-rotate 0.9s linear infinite;
}

@keyframes wb-rotate {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}
</style>