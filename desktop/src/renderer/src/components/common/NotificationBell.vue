<template>
  <!-- 阶段 27：顶栏信息中心铃铛：未读角标 + 消息抽屉 + 登录未读重要公告弹窗 -->
  <div class="nc-wrap">
    <!-- 铃铛按钮 -->
    <button class="nc-bell" type="button" title="信息中心" aria-label="信息中心" @click="toggleDrawer">
      <Bell :size="16" :stroke-width="1.8" />
      <!-- 未读角标 -->
      <span v-if="unreadCount > 0" class="nc-badge">{{ unreadCount > 99 ? '99+' : unreadCount }}</span>
    </button>

    <!-- 抽屉遮罩 -->
    <div v-if="drawerOpen" class="nc-backdrop" @click="drawerOpen = false" />
    <!-- 信息中心抽屉 -->
    <aside v-if="drawerOpen" class="nc-drawer" role="dialog" aria-label="信息中心">
      <header class="nc-head">
        <div>
          <h3>信息中心</h3>
          <p>{{ unreadCount > 0 ? `还有 ${unreadCount} 条未读消息` : '暂无未读消息' }}</p>
        </div>
        <div class="nc-head-actions">
          <button v-if="unreadCount > 0" class="nc-link" type="button" @click="markAllRead">全部已读</button>
          <button class="nc-icon-btn" type="button" title="关闭" @click="drawerOpen = false">
            <X :size="16" :stroke-width="1.9" />
          </button>
        </div>
      </header>
      <!-- 内容区 -->
      <div class="nc-body">
        <!-- 加载中 -->
        <div v-if="loading" class="nc-empty">正在读取消息…</div>
        <template v-else>
          <!-- 官方公告 -->
          <div class="nc-section-title">官方公告</div>
          <div v-if="center.announcements.length === 0" class="nc-empty">暂无官方公告</div>
          <button
            v-for="item in center.announcements"
            :key="item.id"
            class="nc-item"
            :class="{ unread: !item.read }"
            type="button"
            @click="openAnnouncement(item)"
          >
            <div class="nc-item-head">
              <span class="nc-level" :class="item.level">{{ levelLabel(item.level) }}</span>
              <span class="nc-item-title">{{ item.title }}</span>
              <span v-if="!item.read" class="nc-dot" />
            </div>
            <div class="nc-item-content">{{ item.content }}</div>
            <div class="nc-item-meta">{{ formatDate(item.publishedAt || '') }}</div>
          </button>

          <!-- 个人通知 -->
          <div class="nc-section-title">个人通知</div>
          <div v-if="center.notifications.length === 0" class="nc-empty">暂无个人通知</div>
          <button
            v-for="item in center.notifications"
            :key="item.id"
            class="nc-item"
            :class="{ unread: !item.read }"
            type="button"
            @click="openNotification(item)"
          >
            <div class="nc-item-head">
              <span class="nc-item-title">{{ item.title }}</span>
              <span v-if="!item.read" class="nc-dot" />
            </div>
            <div class="nc-item-content">{{ item.content }}</div>
            <div class="nc-item-meta">{{ formatDate(item.createdAt) }}</div>
          </button>
        </template>
      </div>
    </aside>

    <!-- 登录未读官方公告弹窗：一次展示一条，全部确认后标记已读 -->
    <div v-if="popupItems.length > 0" class="nc-popup-mask">
      <div class="nc-popup" role="dialog" aria-modal="true" aria-label="官方公告">
        <div class="nc-popup-head">
          <span class="nc-level" :class="popupItems[0].level">{{ levelLabel(popupItems[0].level) }}</span>
          <span class="nc-popup-count" v-if="popupItems.length > 1">{{ popupItems.length }} 条待查看</span>
        </div>
        <h3>{{ popupItems[0].title }}</h3>
        <div class="nc-popup-content">{{ popupItems[0].content }}</div>
        <div class="nc-popup-meta">{{ formatDate(popupItems[0].publishedAt || '') }}</div>
        <div class="nc-popup-foot">
          <button class="nc-primary" type="button" :disabled="popupBusy" @click="confirmPopup">
            {{ popupItems.length > 1 ? '下一条' : '我知道了' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
// 阶段 27：信息中心铃铛组件逻辑
import { onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
// 图标
import { Bell, X } from 'lucide-vue-next'
// 共享类型
import type { AnnouncementView, UserNotificationView } from '@shared/models'
// 主进程接口
import { desktopApi } from '../../api'
// 当前登录状态
import { useAuthStore } from '../../stores/auth'

// 认证仓库
const auth = useAuthStore()
// 抽屉是否打开
const drawerOpen = ref(false)
// 加载中
const loading = ref(false)
// 未读数
const unreadCount = ref(0)
// 信息中心内容
const center = reactive({
  announcements: [] as AnnouncementView[],
  notifications: [] as UserNotificationView[]
})
// 登录弹窗待展示公告列表
const popupItems = ref<AnnouncementView[]>([])
// 弹窗确认请求中
const popupBusy = ref(false)
// 未读汇总轮询定时器，保证后台阅卷完成等个人通知能自动亮起角标
let summaryPollTimer: number | null = null

/** 格式化时间。 */
function formatDate(value: string): string {
  // 空值
  if (!value) return ''
  // 转日期
  const date = new Date(value)
  // 非法值原样返回
  if (Number.isNaN(date.getTime())) return value
  // 本地时间
  return date.toLocaleString('zh-CN', { hour12: false })
}

/** 公告级别中文名。 */
function levelLabel(level: string): string {
  // 重要
  if (level === 'important') return '重要'
  // 警告
  if (level === 'warning') return '警告'
  // 普通
  return '普通'
}

/** 读取汇总并触发登录未读公告弹窗。 */
async function loadSummary(): Promise<void> {
  // 未登录不请求
  if (!auth.userId) {
    // 清空状态
    unreadCount.value = 0
    popupItems.value = []
    return
  }
  // 调主进程汇总
  const result = await desktopApi.notifications.summary()
  // 失败静默，不打断主流程
  if (!result.ok) return
  // 更新未读数
  unreadCount.value = result.unreadCount || 0
  // 登录后仅弹未读且需要弹窗的官方公告
  if (result.loginPopups && result.loginPopups.length > 0) {
    popupItems.value = result.loginPopups
  }
}

/** 读取信息中心完整列表。 */
async function loadCenter(): Promise<void> {
  // 未登录不请求
  if (!auth.userId) return
  // 标记加载中
  loading.value = true
  try {
    // 调主进程中心接口
    const result = await desktopApi.notifications.center()
    // 失败提示
    if (!result.ok) return
    // 更新未读数
    unreadCount.value = result.unreadCount || 0
    // 更新公告
    center.announcements = result.announcements || []
    // 更新个人通知
    center.notifications = result.notifications || []
  } finally {
    // 结束加载
    loading.value = false
  }
}

/** 打开或收起信息中心抽屉。 */
async function toggleDrawer(): Promise<void> {
  // 切换状态
  drawerOpen.value = !drawerOpen.value
  // 打开时刷新列表
  if (drawerOpen.value) await loadCenter()
}

/** 抽屉里点击官方公告：未读则标记已读。 */
async function openAnnouncement(item: AnnouncementView): Promise<void> {
  // 已读不重复请求
  if (item.read) return
  // 调主进程标记已读
  const result = await desktopApi.notifications.readAnnouncement(item.id)
  // 成功后更新本地状态
  if (result.ok) {
    // 标记已读
    item.read = true
    // 未读数减一
    unreadCount.value = Math.max(0, unreadCount.value - 1)
  }
}

/** 抽屉里点击个人通知：未读则标记已读。 */
async function openNotification(item: UserNotificationView): Promise<void> {
  // 已读不重复请求
  if (item.read) return
  // 调主进程标记已读
  const result = await desktopApi.notifications.readNotification(item.id)
  // 成功后更新本地状态
  if (result.ok) {
    // 标记已读
    item.read = true
    // 未读数减一
    unreadCount.value = Math.max(0, unreadCount.value - 1)
  }
}

/** 全部标记已读。 */
async function markAllRead(): Promise<void> {
  // 调主进程
  const result = await desktopApi.notifications.readAll()
  // 失败不更新界面
  if (!result.ok) return
  // 更新公告状态
  for (const item of center.announcements) item.read = true
  // 更新通知状态
  for (const item of center.notifications) item.read = true
  // 未读清零
  unreadCount.value = 0
}

/** 登录弹窗确认：标记当前公告已读后展示下一条。 */
async function confirmPopup(): Promise<void> {
  // 当前公告
  const current = popupItems.value[0]
  // 没有则返回
  if (!current) return
  // 标记请求中
  popupBusy.value = true
  try {
    // 调主进程标记已读，失败也继续关闭弹窗避免卡死登录
    const result = await desktopApi.notifications.readAnnouncement(current.id)
    // 成功则同步未读数
    if (result.ok) unreadCount.value = Math.max(0, unreadCount.value - 1)
    // 移除当前公告
    popupItems.value = popupItems.value.slice(1)
    // 若抽屉正打开则刷新列表
    if (drawerOpen.value) await loadCenter()
  } finally {
    // 结束请求状态
    popupBusy.value = false
  }
}

// 账号切换/登录变化时刷新汇总并触发登录弹窗
watch(
  () => auth.userId,
  async (next, prev) => {
    // 切到未登录清空
    if (!next) {
      // 未读清零
      unreadCount.value = 0
      // 清空中心
      center.announcements = []
      center.notifications = []
      // 清空弹窗
      popupItems.value = []
      // 关闭抽屉
      drawerOpen.value = false
      return
    }
    // 新登录或切换账号时读取汇总
    if (next !== prev) await loadSummary()
  }
)

// 组件挂载时如果已登录立即读取一次，并定时刷新未读通知
onMounted(async () => {
  // 已登录才请求
  if (auth.userId) await loadSummary()
  // 每 15 秒刷新一次未读汇总，失败静默
  summaryPollTimer = window.setInterval(() => {
    // 仅登录态轮询
    if (!auth.userId) return
    // 拉取最新未读角标
    void loadSummary().catch(() => undefined)
  }, 15000)
})

// 组件卸载时清理轮询定时器
onBeforeUnmount(() => {
  // 有定时器则清除
  if (summaryPollTimer !== null) {
    // 清理定时器
    window.clearInterval(summaryPollTimer)
    // 重置引用
    summaryPollTimer = null
  }
})
</script>

<style scoped>
/* 铃铛外层定位 */
.nc-wrap {
  position: relative;
  display: inline-flex;
}
/* 铃铛按钮 */
.nc-bell {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
/* 悬停背景 */
.nc-bell:hover {
  background: var(--bg-hover, rgba(0, 0, 0, 0.06));
}
/* 未读角标 */
.nc-badge {
  position: absolute;
  top: 1px;
  right: 0;
  min-width: 15px;
  height: 15px;
  padding: 0 3px;
  box-sizing: border-box;
  border-radius: 999px;
  background: #ef4444;
  color: #fff;
  font-size: 10px;
  line-height: 15px;
  text-align: center;
}
/* 抽屉遮罩 */
.nc-backdrop {
  position: fixed;
  inset: 0;
  z-index: 240;
  background: transparent;
}
/* 信息中心抽屉 */
.nc-drawer {
  position: fixed;
  top: 52px;
  right: 16px;
  z-index: 250;
  width: 380px;
  max-width: calc(100vw - 32px);
  max-height: calc(100vh - 80px);
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border-color, #e5e7eb);
  border-radius: 14px;
  background: var(--bg-panel, #fff);
  color: var(--text-primary, #111827);
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.18);
  overflow: hidden;
}
/* 抽屉头 */
.nc-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  padding: 14px 16px 10px;
  border-bottom: 1px solid var(--border-color, #e5e7eb);
}
/* 标题 */
.nc-head h3 {
  margin: 0;
  font-size: 15px;
}
/* 副标题 */
.nc-head p {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--text-secondary, #6b7280);
}
/* 头部操作 */
.nc-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
/* 文字按钮 */
.nc-link {
  border: none;
  background: transparent;
  color: var(--accent, #2563eb);
  font-size: 12px;
  cursor: pointer;
}
/* 图标按钮 */
.nc-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
/* 内容区滚动 */
.nc-body {
  padding: 10px 12px 14px;
  overflow-y: auto;
}
/* 分区标题 */
.nc-section-title {
  margin: 8px 4px 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary, #6b7280);
}
/* 空状态 */
.nc-empty {
  padding: 12px;
  text-align: center;
  font-size: 12px;
  color: var(--text-tertiary, #9ca3af);
}
/* 单条消息 */
.nc-item {
  display: block;
  width: 100%;
  margin-bottom: 8px;
  padding: 10px 12px;
  border: 1px solid var(--border-color, #e5e7eb);
  border-radius: 10px;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
/* 未读高亮 */
.nc-item.unread {
  border-color: rgba(37, 99, 235, 0.35);
  background: rgba(37, 99, 235, 0.04);
}
/* 单条头部 */
.nc-item-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
/* 标题 */
.nc-item-title {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 未读小圆点 */
.nc-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #ef4444;
  flex-shrink: 0;
}
/* 正文 */
.nc-item-content {
  margin-top: 5px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-secondary, #6b7280);
  white-space: pre-wrap;
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
/* 时间 */
.nc-item-meta {
  margin-top: 5px;
  font-size: 11px;
  color: var(--text-tertiary, #9ca3af);
}
/* 级别徽标 */
.nc-level {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  background: #e5e7eb;
  color: #374151;
  flex-shrink: 0;
}
/* 重要 */
.nc-level.important {
  background: #dbeafe;
  color: #1d4ed8;
}
/* 警告 */
.nc-level.warning {
  background: #fee2e2;
  color: #b91c1c;
}
/* 登录弹窗遮罩 */
.nc-popup-mask {
  position: fixed;
  inset: 0;
  z-index: 320;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(15, 23, 42, 0.45);
}
/* 登录弹窗主体 */
.nc-popup {
  width: 440px;
  max-width: calc(100vw - 40px);
  max-height: calc(100vh - 80px);
  overflow-y: auto;
  padding: 20px;
  border-radius: 14px;
  background: var(--bg-panel, #fff);
  color: var(--text-primary, #111827);
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.28);
}
/* 弹窗头部 */
.nc-popup-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
/* 待查看数量 */
.nc-popup-count {
  font-size: 12px;
  color: var(--text-secondary, #6b7280);
}
/* 弹窗标题 */
.nc-popup h3 {
  margin: 12px 0 10px;
  font-size: 17px;
}
/* 弹窗正文 */
.nc-popup-content {
  font-size: 13px;
  line-height: 1.75;
  color: var(--text-secondary, #4b5563);
  white-space: pre-wrap;
  word-break: break-word;
}
/* 弹窗时间 */
.nc-popup-meta {
  margin-top: 10px;
  font-size: 12px;
  color: var(--text-tertiary, #9ca3af);
}
/* 弹窗底部 */
.nc-popup-foot {
  margin-top: 18px;
  display: flex;
  justify-content: flex-end;
}
/* 主按钮 */
.nc-primary {
  border: none;
  border-radius: 8px;
  padding: 8px 18px;
  font-size: 13px;
  /* 深色主题 --accent 为浅色，文字必须跟随 --accent-text */
  color: var(--accent-text, #fff);
  background: var(--accent, #2563eb);
  cursor: pointer;
}
/* 禁用 */
.nc-primary:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
</style>