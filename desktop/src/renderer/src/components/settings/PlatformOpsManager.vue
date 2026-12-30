<template>
  <!-- 阶段 27：平台运营管理（Token 发放 + 官方公告），仅平台授权账号可见具体分区 -->
  <div class="po-panel">
    <!-- Token 发放区：拥有平台 Token 发放权限才展示 -->
    <section v-if="canGrantTokens" class="po-section">
      <div class="po-section-head">
        <div>
          <div class="po-section-title">Token 发放</div>
          <div class="po-section-desc">给全平台活跃用户、指定租户或单个用户追加发放试用 Token，不覆盖已用额度；到账后用户会收到信息中心通知。</div>
        </div>
      </div>

      <!-- 发放表单 -->
      <div class="po-form">
        <!-- 发放范围选择 -->
        <div class="po-row">
          <label class="po-field">
            <span>发放范围</span>
            <select v-model="grantForm.scope" class="po-select" @change="onScopeChange">
              <option value="all">全平台所有活跃用户</option>
              <option value="tenant">指定租户全部活跃用户</option>
              <option value="user">指定单个用户</option>
            </select>
          </label>
          <!-- 指定租户 -->
          <label v-if="grantForm.scope === 'tenant'" class="po-field">
            <span>目标租户</span>
            <select v-model="grantForm.tenantId" class="po-select">
              <option value="">请选择租户</option>
              <option v-for="tenant in recipients.tenants" :key="tenant.id" :value="tenant.id">
                {{ tenant.name }}（{{ tenant.userCount }} 人）
              </option>
            </select>
          </label>
          <!-- 指定用户 -->
          <label v-if="grantForm.scope === 'user'" class="po-field po-field-wide">
            <span>目标用户</span>
            <select v-model="grantForm.userId" class="po-select">
              <option value="">请选择用户</option>
              <option v-for="user in recipients.users" :key="user.id" :value="user.id">
                {{ user.name || user.account }} · {{ user.account }} · {{ user.tenantName }}
              </option>
            </select>
          </label>
        </div>
        <!-- 数量与原因 -->
        <div class="po-row">
          <label class="po-field">
            <span>每人发放数量（Token）</span>
            <input v-model="grantForm.amount" class="po-input" type="number" min="1" max="1000000000" step="1" placeholder="例如 100000" />
          </label>
          <label class="po-field po-field-wide">
            <span>发放说明（用户通知中可见）</span>
            <input v-model="grantForm.reason" class="po-input" type="text" maxlength="200" placeholder="例如：新用户体验活动赠送" />
          </label>
          <button class="po-primary po-self-end" type="button" :disabled="granting" @click="submitGrant">
            {{ granting ? '发放中…' : '确认发放' }}
          </button>
        </div>
        <!-- 发放结果提示 -->
        <div v-if="grantMessage" class="po-message" :class="{ error: grantError }">{{ grantMessage }}</div>
      </div>

      <!-- 发放批次历史 -->
      <div class="po-list-title">
        最近发放记录（{{ grantHistory.length }}）
        <span v-if="grantHistory.length >= GRANT_HISTORY_LIMIT" class="po-list-tip">仅显示最近 {{ GRANT_HISTORY_LIMIT }} 条</span>
      </div>
      <div v-if="historyLoading" class="po-empty">正在读取发放记录…</div>
      <div v-else-if="grantHistory.length === 0" class="po-empty">还没有发放记录。</div>
      <div v-else class="po-table">
        <div v-for="item in grantHistory" :key="item.id" class="po-item">
          <div class="po-item-main">
            <div class="po-item-title">{{ item.scopeLabel }} · 每人 {{ formatNumber(item.amountPerUser) }} Token</div>
            <div class="po-item-meta">
              <span>共 {{ item.recipientCount }} 人，合计 {{ formatNumber(item.totalAmount) }}</span>
              <span>发放人：{{ item.grantedByName }}</span>
              <span>{{ formatDate(item.createdAt) }}</span>
            </div>
            <div v-if="item.reason" class="po-item-note">说明：{{ item.reason }}</div>
          </div>
        </div>
      </div>
    </section>

    <!-- 官方公告区：拥有公告管理权限才展示 -->
    <section v-if="canManageAnnouncements" class="po-section">
      <div class="po-section-head">
        <div>
          <div class="po-section-title">官方公告</div>
          <div class="po-section-desc">发布后所有用户在信息中心可见；勾选「登录弹窗」后，未读用户在下次登录时弹窗提醒（已读不重复弹）。</div>
        </div>
        <button class="po-primary" type="button" @click="toggleAnnouncementForm">
          {{ announcementFormOpen ? '收起表单' : '发布公告' }}
        </button>
      </div>

      <!-- 公告操作提示：放在表单外，保证表单收起时发布成功、删除结果与读取失败都可见 -->
      <div v-if="announcementMessage" class="po-message po-section-message" :class="{ error: announcementError }">{{ announcementMessage }}</div>

      <!-- 发布公告表单 -->
      <div v-if="announcementFormOpen" class="po-form">
        <div class="po-row">
          <label class="po-field po-field-wide">
            <span>公告标题</span>
            <input v-model="announcementForm.title" class="po-input" type="text" maxlength="120" placeholder="例如：平台服务升级通知" />
          </label>
          <label class="po-field">
            <span>重要级别</span>
            <select v-model="announcementForm.level" class="po-select">
              <option value="normal">普通</option>
              <option value="important">重要</option>
              <option value="warning">警告</option>
            </select>
          </label>
          <label class="po-field">
            <span>可见范围</span>
            <select v-model="announcementForm.audienceType" class="po-select" @change="onAudienceChange">
              <option value="all">全平台用户</option>
              <option value="tenant">指定租户</option>
              <option value="user">指定单个用户</option>
            </select>
          </label>
        </div>
        <div v-if="announcementForm.audienceType !== 'all'" class="po-row">
          <!-- 指定租户 -->
          <label v-if="announcementForm.audienceType === 'tenant'" class="po-field">
            <span>目标租户</span>
            <select v-model="announcementForm.audienceTenantId" class="po-select">
              <option value="">请选择租户</option>
              <option v-for="tenant in recipients.tenants" :key="tenant.id" :value="tenant.id">{{ tenant.name }}</option>
            </select>
          </label>
          <!-- 指定用户 -->
          <label v-if="announcementForm.audienceType === 'user'" class="po-field po-field-wide">
            <span>目标用户</span>
            <select v-model="announcementForm.audienceUserId" class="po-select">
              <option value="">请选择用户</option>
              <option v-for="user in recipients.users" :key="user.id" :value="user.id">
                {{ user.name || user.account }} · {{ user.account }} · {{ user.tenantName }}
              </option>
            </select>
          </label>
        </div>
        <label class="po-field">
          <span>公告正文</span>
          <textarea v-model="announcementForm.content" class="po-textarea" rows="4" maxlength="5000" placeholder="填写公告详细内容" />
        </label>
        <div class="po-row">
          <label class="po-check">
            <input v-model="announcementForm.pinned" type="checkbox" />
            <span>置顶展示</span>
          </label>
          <label class="po-check">
            <input v-model="announcementForm.showOnLogin" type="checkbox" />
            <span>未读用户登录时弹窗提醒</span>
          </label>
          <label class="po-field">
            <span>过期时间（可空）</span>
            <input v-model="announcementForm.expiresAt" class="po-input" type="datetime-local" />
          </label>
          <button class="po-primary po-self-end" type="button" :disabled="publishing" @click="submitAnnouncement">
            {{ publishing ? '发布中…' : '确认发布' }}
          </button>
        </div>
      </div>

      <!-- 公告列表 -->
      <div class="po-list-title">
        已发布公告（{{ announcements.length }}）
      </div>
      <div v-if="announcementsLoading" class="po-empty">正在读取公告…</div>
      <div v-else-if="announcements.length === 0" class="po-empty">还没有官方公告。</div>
      <div v-else class="po-table">
        <div v-for="item in announcements" :key="item.id" class="po-item">
          <div class="po-item-main">
            <div class="po-item-title">
              <span class="po-level" :class="item.level">{{ levelLabel(item.level) }}</span>
              <span>{{ item.title }}</span>
              <span v-if="item.pinned" class="po-tag">置顶</span>
              <span v-if="item.showOnLogin" class="po-tag">登录弹窗</span>
            </div>
            <div class="po-item-meta">
              <span>范围：{{ item.audienceLabel || '全平台用户' }}</span>
              <span>已读 {{ item.readCount }} 人</span>
              <span>发布人：{{ item.publisherName || '-' }}</span>
              <span>{{ formatDate(item.publishedAt || '') }}</span>
            </div>
            <div class="po-item-note">{{ item.content }}</div>
          </div>
          <button class="po-danger" type="button" @click="removeAnnouncement(item)">删除</button>
        </div>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
// 阶段 27：平台运营管理组件逻辑
import { computed, onMounted, reactive, ref } from 'vue'
// 共享类型
import type { AnnouncementView, TokenGrantBatchView } from '@shared/models'
// 主进程 API 代理
import { desktopApi } from '../../api'
// 全局确认弹窗
import { askConfirm } from '../../composables/confirm'
// 当前登录账号权限
import { useAuthStore } from '../../stores/auth'
// 平台额度仓库：发放成功后刷新共享余额，保证侧栏与云端模型页同步
import { usePlatformQuotaStore } from '../../stores/platformQuota'

// 发放记录列表最多展示条数（与云端接口默认 limit 一致）
const GRANT_HISTORY_LIMIT = 50
// 单次发放数量上限（与云端校验保持一致，防止前端放过非法大数）
const MAX_GRANT_AMOUNT = 1_000_000_000

// 认证仓库
const auth = useAuthStore()
// 平台额度仓库实例
const quotaStore = usePlatformQuotaStore()
// 是否有 Token 发放权限
const canGrantTokens = computed(() => auth.hasPermission('platform.token.grant'))
// 是否有官方公告管理权限
const canManageAnnouncements = computed(() => auth.hasPermission('platform.announcement.manage'))

// Token 发放表单
const grantForm = reactive({
  scope: 'all' as 'all' | 'tenant' | 'user',
  tenantId: '',
  userId: '',
  amount: '',
  reason: ''
})
// 发放对象（租户与用户）
const recipients = reactive({
  tenants: [] as Array<{ id: string; name: string; userCount: number }>,
  users: [] as Array<{ id: string; name: string; account: string; tenantId: string; tenantName: string; status: string }>
})
// 发放请求中
const granting = ref(false)
// 发放结果提示
const grantMessage = ref('')
// 发放结果是否错误
const grantError = ref(false)
// 发放批次历史
const grantHistory = ref<TokenGrantBatchView[]>([])
// 历史读取中
const historyLoading = ref(false)

// 发布公告表单展开状态
const announcementFormOpen = ref(false)
// 公告表单
const announcementForm = reactive({
  title: '',
  content: '',
  level: 'normal' as 'normal' | 'important' | 'warning',
  audienceType: 'all' as 'all' | 'tenant' | 'user',
  audienceTenantId: '',
  audienceUserId: '',
  pinned: false,
  showOnLogin: false,
  expiresAt: ''
})
// 公告发布中
const publishing = ref(false)
// 公告提示
const announcementMessage = ref('')
// 公告提示是否错误
const announcementError = ref(false)
// 公告列表
const announcements = ref<AnnouncementView[]>([])
// 公告读取中
const announcementsLoading = ref(false)

/** 切换发放范围时清理无关选择，避免提交错误的目标。 */
function onScopeChange(): void {
  // 非指定租户清空租户
  if (grantForm.scope !== 'tenant') grantForm.tenantId = ''
  // 非指定用户清空用户
  if (grantForm.scope !== 'user') grantForm.userId = ''
}

/** 千分位格式化数字，便于读大额 Token。 */
function formatNumber(value: number): string {
  // 用本地化数字格式
  return Number(value || 0).toLocaleString('zh-CN')
}

/** 格式化时间为本地可读字符串。 */
function formatDate(value: string): string {
  // 空值返回占位
  if (!value) return '-'
  // 尝试转日期
  const date = new Date(value)
  // 非法日期原样返回
  if (Number.isNaN(date.getTime())) return value
  // 输出本地时间
  return date.toLocaleString('zh-CN', { hour12: false })
}

/** 公告级别中文标签。 */
function levelLabel(level: string): string {
  // 重要
  if (level === 'important') return '重要'
  // 警告
  if (level === 'warning') return '警告'
  // 默认普通
  return '普通'
}

/** 生成公告可见范围的中文描述，用于发布前二次确认。 */
function audienceScopeLabel(): string {
  // 全平台
  if (announcementForm.audienceType === 'all') return '全平台用户'
  // 指定租户：优先带出租户名称
  if (announcementForm.audienceType === 'tenant') {
    // 在已加载租户列表里匹配名称
    const tenant = recipients.tenants.find((item) => item.id === announcementForm.audienceTenantId)
    // 找到名称用名称，否则保留占位
    return `指定租户：${tenant?.name || '未选择'}`
  }
  // 指定用户：优先带出用户名
  const user = recipients.users.find((item) => item.id === announcementForm.audienceUserId)
  // 找到用户用显示名，否则保留占位
  return `指定用户：${user ? user.name || user.account : '未选择'}`
}

/** 切换公告可见范围时清理无关目标，避免把上一条公告的选择带到下一条。 */
function onAudienceChange(): void {
  // 非指定租户清空租户 ID
  if (announcementForm.audienceType !== 'tenant') announcementForm.audienceTenantId = ''
  // 非指定用户清空用户 ID
  if (announcementForm.audienceType !== 'user') announcementForm.audienceUserId = ''
}

/** 展开或收起公告表单：展开时清空旧提示，避免上一次结果残留。 */
function toggleAnnouncementForm(): void {
  // 切换展开状态
  announcementFormOpen.value = !announcementFormOpen.value
  // 打开表单时清掉旧提示
  if (announcementFormOpen.value) announcementMessage.value = ''
}

/** 读取发放对象（租户与用户）。 */
async function loadRecipients(): Promise<void> {
  // 无 Token 权限不请求
  if (!canGrantTokens.value) return
  try {
    // 调主进程接口
    const result = await desktopApi.tokens.recipients()
    // 失败提示
    if (!result.ok) {
      grantMessage.value = result.message || '读取发放对象失败'
      grantError.value = true
      return
    }
    // 写入租户
    recipients.tenants = result.tenants || []
    // 写入用户
    recipients.users = result.users || []
  } catch (error) {
    // 异常时给出可见提示，避免控制台未捕获错误
    grantMessage.value = error instanceof Error ? error.message : '读取发放对象失败'
    grantError.value = true
  }
}

/** 读取发放历史；silent 为 true 时失败不覆盖当前成功提示。 */
async function loadHistory(silent = false): Promise<void> {
  // 无权限不请求
  if (!canGrantTokens.value) return
  // 标记加载中
  historyLoading.value = true
  try {
    // 调主进程
    const result = await desktopApi.tokens.history()
    // 失败提示
    if (!result.ok) {
      // 静默模式下保留调用方提示
      if (!silent) {
        grantMessage.value = result.message || '读取发放记录失败'
        grantError.value = true
      }
      return
    }
    // 更新历史
    grantHistory.value = result.items || []
  } catch (error) {
    // 异常提示
    if (!silent) {
      grantMessage.value = error instanceof Error ? error.message : '读取发放记录失败'
      grantError.value = true
    }
  } finally {
    // 结束加载状态
    historyLoading.value = false
  }
}

/** 提交 Token 发放。 */
async function submitGrant(): Promise<void> {
  // 清空旧提示
  grantMessage.value = ''
  // 数量转整数
  const amount = Number(grantForm.amount)
  // 数量校验
  if (!Number.isInteger(amount) || amount <= 0) {
    grantMessage.value = '请输入正整数 Token 数量'
    grantError.value = true
    return
  }
  // 上限校验：与云端校验保持一致
  if (amount > MAX_GRANT_AMOUNT) {
    grantMessage.value = '发放数量必须在 1 到 10 亿之间'
    grantError.value = true
    return
  }
  // 指定租户时必须选择
  if (grantForm.scope === 'tenant' && !grantForm.tenantId) {
    grantMessage.value = '请选择目标租户'
    grantError.value = true
    return
  }
  // 指定用户时必须选择
  if (grantForm.scope === 'user' && !grantForm.userId) {
    grantMessage.value = '请选择目标用户'
    grantError.value = true
    return
  }
  // 二次确认
  const confirmed = await askConfirm({
    title: '确认发放 Token',
    message: `将按所选范围每人追加发放 ${formatNumber(amount)} Token，确认继续？`,
    confirmText: '确认发放',
    danger: false
  })
  // 用户取消
  if (!confirmed) return
  // 标记请求中
  granting.value = true
  try {
    // 调主进程发放
    const result = await desktopApi.tokens.grant({
      scope: grantForm.scope,
      tenantId: grantForm.scope === 'tenant' ? grantForm.tenantId : '',
      userId: grantForm.scope === 'user' ? grantForm.userId : '',
      amount,
      reason: grantForm.reason.trim()
    })
    // 失败提示
    if (!result.ok) {
      grantMessage.value = result.message || '发放失败'
      grantError.value = true
      return
    }
    // 组装成功提示文案
    const successMessage = `已向 ${result.recipientCount} 人发放，每人 ${formatNumber(result.amountPerUser || amount)} Token，合计 ${formatNumber(result.totalAmount || 0)}`
    // 清空数量和原因，保留范围方便继续发放
    grantForm.amount = ''
    grantForm.reason = ''
    // 刷新历史与共享额度余额（若发放范围包含自己，主界面余额立即同步）
    await Promise.all([loadHistory(true), quotaStore.refresh(true)])
    // 最后再写入成功提示，避免刷新历史失败时覆盖成功结果
    grantMessage.value = successMessage
    grantError.value = false
  } finally {
    // 结束请求状态
    granting.value = false
  }
}

/** 读取官方公告列表；silent 为 true 时失败不覆盖当前操作提示。 */
async function loadAnnouncements(silent = false): Promise<void> {
  // 无权限不请求
  if (!canManageAnnouncements.value) return
  // 标记加载中
  announcementsLoading.value = true
  try {
    // 调主进程
    const result = await desktopApi.announcements.list()
    // 失败提示
    if (!result.ok) {
      // 静默模式下保留调用方提示
      if (!silent) {
        announcementMessage.value = result.message || '读取公告失败'
        announcementError.value = true
      }
      return
    }
    // 更新列表
    announcements.value = result.items || []
  } catch (error) {
    // 异常提示
    if (!silent) {
      announcementMessage.value = error instanceof Error ? error.message : '读取公告失败'
      announcementError.value = true
    }
  } finally {
    // 结束加载
    announcementsLoading.value = false
  }
}

/** 发布官方公告。 */
async function submitAnnouncement(): Promise<void> {
  // 清空旧提示
  announcementMessage.value = ''
  // 标题正文必填
  if (!announcementForm.title.trim() || !announcementForm.content.trim()) {
    announcementMessage.value = '请填写公告标题和正文'
    announcementError.value = true
    return
  }
  // 范围校验
  if (announcementForm.audienceType === 'tenant' && !announcementForm.audienceTenantId) {
    announcementMessage.value = '请选择目标租户'
    announcementError.value = true
    return
  }
  // 范围校验
  if (announcementForm.audienceType === 'user' && !announcementForm.audienceUserId) {
    announcementMessage.value = '请选择目标用户'
    announcementError.value = true
    return
  }
  // 过期时间校验：有填写时必须晚于当前时间，避免发布即过期
  let expiresAtIso = ''
  if (announcementForm.expiresAt) {
    // 解析本地时间输入
    const expiresDate = new Date(announcementForm.expiresAt)
    // 非法日期或已过去的时间直接拦截
    if (Number.isNaN(expiresDate.getTime()) || expiresDate.getTime() <= Date.now()) {
      announcementMessage.value = '过期时间需要晚于当前时间'
      announcementError.value = true
      return
    }
    // 转成 UTC ISO 字符串提交
    expiresAtIso = expiresDate.toISOString()
  }
  // 发布前二次确认，说明标题、级别与可见范围，避免误发全平台公告
  const confirmed = await askConfirm({
    title: '发布官方公告',
    message: `确认发布「${announcementForm.title.trim()}」？级别：${levelLabel(announcementForm.level)}，可见范围：${audienceScopeLabel()}。发布后所有目标用户信息中心可见。`,
    confirmText: '确认发布',
    danger: false
  })
  // 用户取消直接返回
  if (!confirmed) return
  // 标记发布中
  publishing.value = true
  try {
    // 调主进程发布
    const result = await desktopApi.announcements.create({
      title: announcementForm.title.trim(),
      content: announcementForm.content.trim(),
      level: announcementForm.level,
      audienceType: announcementForm.audienceType,
      audienceTenantId: announcementForm.audienceType === 'tenant' ? announcementForm.audienceTenantId : '',
      audienceUserId: announcementForm.audienceType === 'user' ? announcementForm.audienceUserId : '',
      pinned: announcementForm.pinned,
      showOnLogin: announcementForm.showOnLogin,
      expiresAt: expiresAtIso
    })
    // 失败提示
    if (!result.ok) {
      announcementMessage.value = result.message || '发布公告失败'
      announcementError.value = true
      return
    }
    // 重置全部表单字段，避免下一条公告沿用上一条的级别、范围与目标
    announcementForm.title = ''
    announcementForm.content = ''
    announcementForm.level = 'normal'
    announcementForm.audienceType = 'all'
    announcementForm.audienceTenantId = ''
    announcementForm.audienceUserId = ''
    announcementForm.pinned = false
    announcementForm.showOnLogin = false
    announcementForm.expiresAt = ''
    // 收起表单
    announcementFormOpen.value = false
    // 刷新列表（静默失败，保留发布成功提示）
    await loadAnnouncements(true)
    // 成功提示（显示在分区顶部，收起表单后依然可见）
    announcementMessage.value = '官方公告已发布'
    announcementError.value = false
  } catch (error) {
    // 异常在分区顶部提示
    announcementMessage.value = error instanceof Error ? error.message : '发布公告失败'
    announcementError.value = true
  } finally {
    // 结束发布状态
    publishing.value = false
  }
}

/** 删除官方公告。 */
async function removeAnnouncement(item: AnnouncementView): Promise<void> {
  // 二次确认
  const confirmed = await askConfirm({
    title: '删除官方公告',
    message: `删除「${item.title}」后用户信息中心将不再展示，确认删除？`,
    confirmText: '删除'
  })
  // 用户取消
  if (!confirmed) return
  // 调主进程删除
  const result = await desktopApi.announcements.remove(item.id)
  // 失败提示（显示在分区顶部）
  if (!result.ok) {
    announcementMessage.value = result.message || '删除公告失败'
    announcementError.value = true
    return
  }
  // 刷新列表（静默失败，保留删除成功提示）
  await loadAnnouncements(true)
  // 成功提示
  announcementMessage.value = '公告已删除'
  announcementError.value = false
}

// 挂载后按权限加载对应数据
onMounted(async () => {
  // 加载发放对象与历史
  await Promise.all([loadRecipients(), loadHistory()])
  // 加载公告列表
  await loadAnnouncements()
})
</script>

<style scoped>
/* 运营面板容器：纵向堆叠分区 */
.po-panel {
  display: flex;
  flex-direction: column;
  gap: 18px;
}
/* 单个运营分区卡片：统一走全局设计变量，自动适配浅色/暗色主题 */
.po-section {
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 16px;
  background: var(--panel-bg);
}

/* 分区顶部操作提示（发布成功、删除结果、读取失败）：位于表单之外始终可见 */
.po-section-message {
  margin: 0 0 12px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--ok) 30%, transparent);
  background: color-mix(in srgb, var(--ok) 8%, transparent);
}

.po-section-message.error {
  border-color: color-mix(in srgb, var(--danger) 30%, transparent);
  background: color-mix(in srgb, var(--danger) 8%, transparent);
}
/* 分区头：标题在左操作在右 */
.po-section-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 12px;
}
/* 分区标题 */
.po-section-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}
/* 分区说明 */
.po-section-desc {
  margin-top: 4px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-secondary);
}
/* 表单容器 */
.po-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: 10px;
  background: var(--bg-surface);
}
/* 表单行 */
.po-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: flex-end;
}
/* 字段块 */
.po-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 160px;
  font-size: 12px;
  color: var(--text-secondary);
}
/* 宽字段占据更多空间 */
.po-field-wide {
  flex: 1 1 260px;
}
/* 输入框与下拉框 */
.po-input,
.po-select,
.po-textarea {
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  padding: 8px 10px;
  font-size: 13px;
  color: var(--text-primary);
  background: var(--panel-bg);
  outline: none;
}

/* 输入控件聚焦态跟随全局强调色 */
.po-input:focus,
.po-select:focus,
.po-textarea:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 14%, transparent);
}
/* 文本域宽度占满 */
.po-textarea {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  font-family: inherit;
}
/* 复选框标签 */
.po-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: var(--text-primary);
  padding-bottom: 8px;
}
/* 主按钮：背景与文字分别使用 --accent / --accent-text，避免暗色主题下白字白底 */
.po-primary {
  border: none;
  border-radius: 8px;
  padding: 8px 14px;
  font-size: 13px;
  line-height: 1.4;
  color: var(--accent-text);
  background: var(--accent);
  cursor: pointer;
  /* 按钮文案不换行、不被挤压，宽度随文字拉长 */
  white-space: nowrap;
  flex-shrink: 0;
}

/* 主按钮悬停态：轻微向次要文字色混合 */
.po-primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--accent) 86%, var(--text-secondary));
}
/* 禁用态 */
.po-primary:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
/* 让按钮与输入框底部对齐 */
.po-self-end {
  align-self: flex-end;
}
/* 操作提示 */
.po-message {
  font-size: 12px;
  color: var(--ok);
}
/* 错误提示 */
.po-message.error {
  color: var(--danger);
}
/* 列表小标题 */
.po-list-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin: 14px 0 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}
/* 列表条数上限提示 */
.po-list-tip {
  font-weight: 400;
  color: var(--text-muted);
}
/* 空状态 */
.po-empty {
  padding: 16px;
  text-align: center;
  font-size: 12px;
  color: var(--text-muted);
}
/* 列表 */
.po-table {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
/* 列表项 */
.po-item {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--panel-bg);
}
/* 列表项主内容 */
.po-item-main {
  flex: 1;
  min-width: 0;
}
/* 列表项标题 */
.po-item-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
}
/* 元信息行 */
.po-item-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 4px;
  font-size: 12px;
  color: var(--text-secondary);
}
/* 备注正文 */
.po-item-note {
  margin-top: 6px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}
/* 公告级别徽标 */
.po-level {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  background: var(--bg-active);
  color: var(--text-secondary);
}
/* 重要级别 */
.po-level.important {
  background: color-mix(in srgb, #2563eb 16%, transparent);
  color: #2563eb;
}
/* 警告级别 */
.po-level.warning {
  background: color-mix(in srgb, var(--danger) 16%, transparent);
  color: var(--danger);
}
/* 小标签 */
.po-tag {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  background: var(--bg-raised);
  color: var(--text-muted);
}
/* 删除按钮 */
.po-danger {
  border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent);
  border-radius: 8px;
  padding: 6px 10px;
  font-size: 12px;
  color: var(--danger);
  background: transparent;
  cursor: pointer;
  flex-shrink: 0;
}
</style>