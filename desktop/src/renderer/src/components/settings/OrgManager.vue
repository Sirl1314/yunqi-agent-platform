<template>
  <!-- 组织管理（阶段 21G）：平台管理员视角——客户管理与平台内部账号 -->
  <div class="org-panel">
    <!-- 客户管理 -->
    <div class="org-section">
      <div class="org-section-head">
        <div>
          <div class="org-section-title">客户管理</div>
          <div class="org-section-desc">开客户 = 建银行租户 + 客户管理员账号；停用后该银行全员禁止登录。</div>
        </div>
        <button class="org-primary" type="button" @click="openCustomerForm = !openCustomerForm">
          {{ openCustomerForm ? '收起表单' : '开通客户' }}
        </button>
      </div>

      <!-- 开客户表单 -->
      <div v-if="openCustomerForm" class="org-form">
        <div class="org-form-row">
          <input v-model="customerDraft.tenantName" class="org-input" type="text" placeholder="客户公司名（如：某某银行）" maxlength="200" />
          <input v-model="customerDraft.contactName" class="org-input" type="text" placeholder="商务联系人（可空）" maxlength="100" />
          <input v-model="customerDraft.contactPhone" class="org-input" type="text" placeholder="联系人电话（可空）" maxlength="20" />
        </div>
        <div class="org-form-row">
          <input v-model="customerDraft.adminAccount" class="org-input" type="email" placeholder="客户管理员邮箱（如 admin@qq.com）" maxlength="320" />
          <input v-model="customerDraft.adminName" class="org-input" type="text" placeholder="管理员显示名（可空）" maxlength="100" />
          <input v-model="customerDraft.adminPassword" class="org-input" type="password" :placeholder="`初始密码（可空自动生成，${PASSWORD_MIN_LENGTH_TEXT}）`" maxlength="64" autocomplete="new-password" />
          <select v-model="customerDraft.status" class="org-select">
            <option value="active">正式</option>
            <option value="trial">试用</option>
          </select>
        </div>
        <div class="org-form-foot">
          <button class="org-primary" type="button" :disabled="creatingCustomer || !customerDraft.tenantName.trim() || !isEmail(customerDraft.adminAccount)" @click="createCustomer">
            {{ creatingCustomer ? '开通中…' : '确认开通' }}
          </button>
        </div>
      </div>

      <!-- 一次性初始密码回执 -->
      <div v-if="customerReceipt" class="org-receipt">
        <div class="org-receipt-title">开通成功，以下初始密码只展示这一次，请立即交付给客户并提醒其首次登录修改：</div>
        <div class="org-receipt-row">
          <span>账号：{{ customerReceipt.adminAccount }}</span>
          <span>初始密码：<code class="org-code">{{ customerReceipt.adminPassword }}</code></span>
        </div>
        <!-- 阶段 28：自动发送开通通知邮件的发送结果 -->
        <div v-if="customerReceipt.emailSent" class="org-receipt-mail">开通通知邮件已发送到 {{ customerReceipt.adminAccount }}，对方可在邮件中查看初始密码。</div>
        <div v-else-if="customerReceipt.emailError" class="org-receipt-warn">通知邮件未发送（{{ customerReceipt.emailError }}），请手动转告初始密码。</div>
        <button class="org-plain" type="button" @click="copyCustomerReceipt">复制账号与密码</button>
        <button class="org-plain" type="button" @click="customerReceipt = null">我已记录，关闭</button>
      </div>

      <!-- 客户列表（阶段 80：默认隐藏已删除，可勾选查看已删除并恢复） -->
      <div class="org-list-head">
        <span>客户（{{ customers.length }}）</span>
        <label class="org-toggle">
          <input v-model="showDeletedCustomers" type="checkbox" @change="loadCustomers" />
          <span>显示已删除</span>
        </label>
      </div>
      <div v-if="loadingCustomers" class="org-empty">正在读取客户列表…</div>
      <div v-else-if="customers.length === 0" class="org-empty">还没有客户。点「开通客户」创建第一家银行租户。</div>
      <div v-else class="org-list">
        <div v-for="tenant in customers" :key="tenant.id" class="org-item" :class="{ deleted: tenant.deletedAt }">
          <div class="org-item-main">
            <div class="org-item-title">
              <span class="org-name">{{ tenant.name }}</span>
              <!-- 阶段 80：已删除客户展示「已删除」徽标，未删除展示租户状态 -->
              <span v-if="tenant.deletedAt" class="org-status deleted">已删除</span>
              <span v-else class="org-status" :class="tenant.status">
                {{ tenant.status === 'suspended' ? '已停用' : tenant.status === 'trial' ? '试用' : '正式' }}
              </span>
            </div>
            <div class="org-item-meta">
              <span v-if="tenant.contactName">{{ tenant.contactName }} {{ tenant.contactPhone || '' }}</span>
              <span v-else>未录入联系人</span>
              <span>开通于 {{ formatDate(tenant.createdAt) }}</span>
              <!-- 阶段 80：展示软删除时间 -->
              <span v-if="tenant.deletedAt">删除于 {{ formatDate(tenant.deletedAt) }}</span>
            </div>
          </div>
          <!-- 阶段 80：已删除客户只能恢复；未删除客户可停用/恢复、删除 -->
          <div class="org-actions">
            <template v-if="tenant.deletedAt">
              <button
                class="org-restore"
                type="button"
                :disabled="busyCustomerId === tenant.id"
                @click="restoreCustomer(tenant)"
              >
                恢复
              </button>
            </template>
            <template v-else>
              <button
                v-if="tenant.status !== 'suspended'"
                class="org-danger"
                type="button"
                :disabled="busyCustomerId === tenant.id"
                @click="toggleCustomerStatus(tenant, 'suspended')"
              >
                停用
              </button>
              <button
                v-else
                class="org-restore"
                type="button"
                :disabled="busyCustomerId === tenant.id"
                @click="toggleCustomerStatus(tenant, 'active')"
              >
                恢复
              </button>
              <button
                class="org-delete"
                type="button"
                :disabled="busyCustomerId === tenant.id"
                @click="openDeleteCustomer(tenant)"
              >
                删除
              </button>
            </template>
          </div>
        </div>
      </div>
    </div>

    <!-- 平台内部账号 -->
    <div class="org-section">
      <div class="org-section-head">
        <div>
          <div class="org-section-title">平台账号</div>
          <div class="org-section-desc">普通用户仅可使用智能体；开发者负责上传官方 MCP / Skill（上传会记录账号名）；管理员拥有全平台权限。</div>
        </div>
        <button class="org-primary" type="button" @click="openAccountForm = !openAccountForm">
          {{ openAccountForm ? '收起表单' : '新建账号' }}
        </button>
      </div>

      <!-- 建号表单 -->
      <div v-if="openAccountForm" class="org-form">
        <div class="org-form-row">
          <input v-model="accountDraft.account" class="org-input" type="email" placeholder="登录邮箱（如 name@qq.com）" maxlength="320" />
          <input v-model="accountDraft.name" class="org-input" type="text" placeholder="显示名（可空，默认账号）" maxlength="100" />
          <input v-model="accountDraft.password" class="org-input" type="password" :placeholder="`初始密码（可空自动生成，${PASSWORD_MIN_LENGTH_TEXT}）`" maxlength="64" autocomplete="new-password" />
          <select v-model="accountDraft.role" class="org-select">
            <!-- 普通用户：平台内部普通成员，仅可使用智能体 -->
            <option value="用户">普通用户</option>
            <!-- 开发者：可上传官方 MCP / Skill -->
            <option value="开发者">开发者</option>
            <!-- 管理员：全平台权限 -->
            <option value="管理员">管理员</option>
          </select>
        </div>
        <div class="org-form-foot">
          <button class="org-primary" type="button" :disabled="creatingAccount || !isEmail(accountDraft.account)" @click="createAccount">
            {{ creatingAccount ? '创建中…' : '确认创建' }}
          </button>
        </div>
      </div>

      <!-- 一次性初始密码回执 -->
      <div v-if="accountReceipt" class="org-receipt">
        <div class="org-receipt-title">创建成功，以下初始密码只展示这一次：</div>
        <div class="org-receipt-row">
          <span>账号：{{ accountReceipt.account.account }}</span>
          <span>角色：{{ accountReceipt.account.role }}</span>
          <span>初始密码：<code class="org-code">{{ accountReceipt.password }}</code></span>
        </div>
        <!-- 阶段 28：自动发送开通通知邮件的发送结果 -->
        <div v-if="accountReceipt.emailSent" class="org-receipt-mail">开通通知邮件已发送到 {{ accountReceipt.account.account }}，对方可在邮件中查看初始密码。</div>
        <div v-else-if="accountReceipt.emailError" class="org-receipt-warn">通知邮件未发送（{{ accountReceipt.emailError }}），请手动转告初始密码。</div>
        <button class="org-plain" type="button" @click="copyAccountReceipt">复制账号与密码</button>
        <button class="org-plain" type="button" @click="accountReceipt = null">我已记录，关闭</button>
      </div>

      <!-- 平台账号列表（阶段 80：默认隐藏已删除，可勾选查看已删除并恢复） -->
      <div class="org-list-head">
        <span>平台内部账号（{{ accounts.length }}）</span>
        <label class="org-toggle">
          <input v-model="showDeletedAccounts" type="checkbox" @change="loadAccounts" />
          <span>显示已删除</span>
        </label>
      </div>
      <div v-if="loadingAccounts" class="org-empty">正在读取账号…</div>
      <div v-else-if="accounts.length === 0" class="org-empty">还没有平台账号。</div>
      <div v-else class="org-list">
        <div v-for="account in accounts" :key="account.userId" class="org-item" :class="{ deleted: account.deletedAt }">
          <div class="org-item-main">
            <div class="org-item-title">
              <span class="org-name">{{ account.name }}</span>
              <span class="org-role" :class="account.role">{{ account.role }}</span>
              <!-- 阶段 80：账号状态徽标：已删除 / 已停用 / 当前账号 -->
              <span v-if="account.deletedAt" class="org-status deleted">已删除</span>
              <span v-else-if="account.userId === auth.userId" class="org-status self">当前账号</span>
              <span v-else-if="account.status === 'suspended'" class="org-status suspended">已停用</span>
            </div>
            <div class="org-item-meta">
              <span>{{ account.account }}</span>
              <span>创建于 {{ formatDate(account.createdAt) }}</span>
              <!-- 阶段 80：展示软删除时间 -->
              <span v-if="account.deletedAt">删除于 {{ formatDate(account.deletedAt) }}</span>
            </div>
          </div>
          <!-- 阶段 80：已删除账号只能恢复；当前登录账号与未删除账号可停用/恢复、删除 -->
          <div class="org-actions">
            <template v-if="account.deletedAt">
              <button
                class="org-restore"
                type="button"
                :disabled="busyAccountId === account.userId"
                @click="restoreAccount(account)"
              >
                恢复
              </button>
            </template>
            <template v-else-if="account.userId !== auth.userId">
              <button
                v-if="account.status !== 'suspended'"
                class="org-danger"
                type="button"
                :disabled="busyAccountId === account.userId"
                @click="toggleAccountStatus(account, 'suspended')"
              >
                停用
              </button>
              <button
                v-else
                class="org-restore"
                type="button"
                :disabled="busyAccountId === account.userId"
                @click="toggleAccountStatus(account, 'active')"
              >
                恢复
              </button>
              <button
                class="org-delete"
                type="button"
                :disabled="busyAccountId === account.userId"
                @click="deleteAccount(account)"
              >
                删除
              </button>
            </template>
          </div>
        </div>
      </div>
    </div>

    <!-- 操作反馈 -->
    <div v-if="message" class="org-message" :class="{ error: messageError }">{{ message }}</div>

    <!-- 阶段 80：删除客户二次确认弹窗（需输入客户名称才可确认） -->
    <Teleport to="body">
      <div v-if="deleteTarget" class="org-dialog-mask" @mousedown.self="closeDeleteDialog">
        <div class="org-dialog" role="alertdialog" aria-modal="true" aria-label="删除客户">
          <h3 class="org-dialog-title">删除客户</h3>
          <p class="org-dialog-desc">
            删除「{{ deleteTarget.name }}」后，该客户全部账号将立即无法登录与调用；数据会保留，可在「显示已删除」中恢复。
          </p>
          <label class="org-dialog-label">请输入客户名称「{{ deleteTarget.name }}」确认：</label>
          <input
            v-model="deleteConfirmName"
            class="org-input org-dialog-input"
            type="text"
            :placeholder="deleteTarget.name"
            maxlength="200"
            @keyup.enter="confirmDeleteCustomer"
          />
          <div class="org-dialog-actions">
            <button class="org-dialog-btn" type="button" @click="closeDeleteDialog">取消</button>
            <button
              class="org-dialog-btn danger"
              type="button"
              :disabled="deletingCustomer || deleteConfirmName.trim() !== deleteTarget.name"
              @click="confirmDeleteCustomer"
            >
              {{ deletingCustomer ? '删除中…' : '确认删除' }}
            </button>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
// 共享视图类型
import type { CreateCustomerResult, CreatePlatformAccountResult, CustomerTenantView, PlatformAccountView } from '@shared/models'
// 渲染层统一 API 封装
import { desktopApi } from '../../api'
// 全局确认弹窗：停用客户属于高风险操作，需要二次确认
import { askConfirm } from '../../composables/confirm'
// 阶段 28：统一密码规则（最小长度与提示文案），与云端 password_min_length 保持一致
import { PASSWORD_MIN_LENGTH_TEXT, isPasswordLongEnough, passwordTooShortMessage } from '@shared/password-policy'
// 阶段 28：统一邮箱格式规则，与云端 validate_email_format 保持一致
import { INVALID_EMAIL_MESSAGE, isValidEmail as isEmail } from '@shared/email-policy'
// 阶段 80：登录态 store（取当前登录用户 ID，用于隐藏当前账号的停用/删除按钮并标注「当前账号」）
import { useAuthStore } from '../../stores/auth'

// 阶段 80：当前登录会话（单一事实来源）
const auth = useAuthStore()

// 客户列表
const customers = ref<CustomerTenantView[]>([])
// 平台账号列表
const accounts = ref<PlatformAccountView[]>([])
// 客户列表加载态
const loadingCustomers = ref(false)
// 平台账号加载态
const loadingAccounts = ref(false)
// 开客户请求中
const creatingCustomer = ref(false)
// 建号请求中
const creatingAccount = ref(false)
// 开客户表单是否展开
const openCustomerForm = ref(false)
// 建号表单是否展开
const openAccountForm = ref(false)
// 开客户一次性回执（初始密码只展示一次）
const customerReceipt = ref<CreateCustomerResult | null>(null)
// 建号一次性回执
const accountReceipt = ref<CreatePlatformAccountResult | null>(null)
// 操作反馈
const message = ref('')
// 反馈是否错误
const messageError = ref(false)
// 开客户草稿
const customerDraft = reactive({
  tenantName: '',
  contactName: '',
  contactPhone: '',
  adminAccount: '',
  adminName: '',
  adminPassword: '',
  status: 'active'
})
// 建号草稿
const accountDraft = reactive({
  account: '',
  name: '',
  password: '',
  role: '用户'
})
// 阶段 80：客户列表是否包含已删除（默认隐藏已软删除客户）
const showDeletedCustomers = ref(false)
// 阶段 80：平台账号列表是否包含已删除（默认隐藏已软删除账号）
const showDeletedAccounts = ref(false)
// 阶段 80：正在操作的客户 ID（停用/恢复/删除防重复点击）
const busyCustomerId = ref('')
// 阶段 80：正在操作的平台账号 ID（停用/恢复/删除防重复点击）
const busyAccountId = ref('')
// 阶段 80：删除客户确认弹窗目标（为空表示弹窗关闭）
const deleteTarget = ref<CustomerTenantView | null>(null)
// 阶段 80：删除确认弹窗里输入的客户名称
const deleteConfirmName = ref('')
// 阶段 80：删除客户请求中
const deletingCustomer = ref(false)

/** 展示操作反馈。 */
function showMessage(text: string, error = false): void {
  // 写入反馈文案
  message.value = text
  // 标记是否错误
  messageError.value = error
}

/** 把 ISO 时间转成本地短日期。 */
function formatDate(iso: string): string {
  // 解析失败返回原值
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  // 只展示年月日
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** 读取客户列表（阶段 80：按「显示已删除」开关决定是否包含已软删除客户）。 */
async function loadCustomers(): Promise<void> {
  // 进入加载态
  loadingCustomers.value = true
  try {
    // 调主进程读取
    const result = await desktopApi.listCustomers({ includeDeleted: showDeletedCustomers.value })
    // 成功更新列表
    if (result.ok) customers.value = result.customers
    // 失败提示
    else showMessage(result.message || '读取客户列表失败', true)
  } catch (error) {
    // 异常提示
    showMessage(error instanceof Error ? error.message : '读取客户列表失败', true)
  } finally {
    // 结束加载态
    loadingCustomers.value = false
  }
}

/** 读取平台内部账号（阶段 80：按「显示已删除」开关决定是否包含已软删除账号）。 */
async function loadAccounts(): Promise<void> {
  // 进入加载态
  loadingAccounts.value = true
  try {
    // 调主进程读取
    const result = await desktopApi.listPlatformAccounts({ includeDeleted: showDeletedAccounts.value })
    // 成功更新列表
    if (result.ok) accounts.value = result.accounts
    // 失败提示
    else showMessage(result.message || '读取平台账号失败', true)
  } catch (error) {
    // 异常提示
    showMessage(error instanceof Error ? error.message : '读取平台账号失败', true)
  } finally {
    // 结束加载态
    loadingAccounts.value = false
  }
}

/** 阶段 28：校验账号是否为合法邮箱（管理员下发账号统一使用邮箱）。 */

/** 开客户：建租户 + 客户管理员，返回一次性初始密码。 */
async function createCustomer(): Promise<void> {
  // 请求中不允许重复提交
  if (creatingCustomer.value) return
  // 阶段 28：账号必须是邮箱，避免下发手机号账号
  if (!isEmail(customerDraft.adminAccount)) {
    // 错误提示（统一邮箱规则文案）
    showMessage(INVALID_EMAIL_MESSAGE, true)
    // 结束
    return
  }
  // 阶段 28：读取去空格后的初始密码，空字符串表示交给云端自动生成
  const customAdminPassword = customerDraft.adminPassword.trim()
  // 阶段 28：填了初始密码但不足全站最小长度时在本地拦截，不再发给云端触发 422
  if (customAdminPassword && !isPasswordLongEnough(customAdminPassword)) {
    // 展示统一的中文长度提示
    showMessage(passwordTooShortMessage('初始密码'), true)
    // 结束，不发起请求
    return
  }
  // 进入请求态
  creatingCustomer.value = true
  // 清空反馈
  message.value = ''
  try {
    // 调主进程开客户
    const result = await desktopApi.createCustomer({
      tenantName: customerDraft.tenantName.trim(),
      contactName: customerDraft.contactName.trim() || undefined,
      contactPhone: customerDraft.contactPhone.trim() || undefined,
      adminAccount: customerDraft.adminAccount.trim(),
      adminName: customerDraft.adminName.trim() || undefined,
      adminPassword: customerDraft.adminPassword.trim() || undefined,
      status: customerDraft.status
    })
    if (result.ok && result.result) {
      // 展示一次性回执
      customerReceipt.value = result.result
      // 重置表单
      customerDraft.tenantName = ''
      customerDraft.contactName = ''
      customerDraft.contactPhone = ''
      customerDraft.adminAccount = ''
      customerDraft.adminName = ''
      customerDraft.adminPassword = ''
      customerDraft.status = 'active'
      // 刷新列表
      await loadCustomers()
    } else {
      // 失败提示
      showMessage(result.message || '开通客户失败', true)
    }
  } catch (error) {
    // 异常提示
    showMessage(error instanceof Error ? error.message : '开通客户失败', true)
  } finally {
    // 结束请求态
    creatingCustomer.value = false
  }
}

/** 停用/恢复客户租户（停用属于高风险操作，先二次确认）。 */
async function toggleCustomerStatus(tenant: CustomerTenantView, status: string): Promise<void> {
  // 已有操作进行中时忽略重复点击
  if (busyCustomerId.value) return
  // 停用客户会禁止该银行全员登录，必须二次确认
  if (status === 'suspended') {
    const confirmed = await askConfirm({
      title: '停用客户',
      message: `停用「${tenant.name}」后，该银行全部账号将立即禁止登录与调用。确认停用？`,
      confirmText: '停用',
      danger: true
    })
    // 用户取消
    if (!confirmed) return
  }
  // 标记该客户操作中，防止重复提交
  busyCustomerId.value = tenant.id
  try {
    // 调主进程更新状态
    const result = await desktopApi.updateCustomerStatus({ tenantId: tenant.id, status })
    // 展示结果
    showMessage(result.ok ? (status === 'suspended' ? '已停用该客户' : '已恢复该客户') : result.message || '更新客户状态失败', !result.ok)
    // 成功刷新列表
    if (result.ok) await loadCustomers()
  } catch (error) {
    // 异常提示
    showMessage(error instanceof Error ? error.message : '更新客户状态失败', true)
  } finally {
    // 清空操作中标记
    busyCustomerId.value = ''
  }
}

/** 阶段 80：打开删除客户二次确认弹窗（清空上一次输入）。 */
function openDeleteCustomer(tenant: CustomerTenantView): void {
  // 记录待删除客户
  deleteTarget.value = tenant
  // 清空确认输入
  deleteConfirmName.value = ''
}

/** 阶段 80：关闭删除客户确认弹窗（删除请求中不允许关闭）。 */
function closeDeleteDialog(): void {
  // 请求中不允许关闭，避免误以为已取消
  if (deletingCustomer.value) return
  // 清空目标与输入
  deleteTarget.value = null
  deleteConfirmName.value = ''
}

/** 阶段 80：确认软删除客户（必须先输入与客户名称完全一致的确认名）。 */
async function confirmDeleteCustomer(): Promise<void> {
  // 取当前待删除客户
  const target = deleteTarget.value
  // 没有目标或正在请求时直接返回
  if (!target || deletingCustomer.value) return
  // 输入名称必须与客户名称完全一致（去首尾空格）才允许提交
  if (deleteConfirmName.value.trim() !== target.name) return
  // 进入请求态
  deletingCustomer.value = true
  try {
    // 调主进程软删除客户
    const result = await desktopApi.deleteCustomer({ tenantId: target.id, confirmName: deleteConfirmName.value.trim() })
    // 展示结果
    showMessage(result.ok ? result.message || '已删除该客户' : result.message || '删除客户失败', !result.ok)
    if (result.ok) {
      // 关闭弹窗并清空输入
      deleteTarget.value = null
      deleteConfirmName.value = ''
      // 刷新列表
      await loadCustomers()
    }
  } catch (error) {
    // 异常提示
    showMessage(error instanceof Error ? error.message : '删除客户失败', true)
  } finally {
    // 结束请求态
    deletingCustomer.value = false
  }
}

/** 阶段 80：恢复已软删除的客户租户。 */
async function restoreCustomer(tenant: CustomerTenantView): Promise<void> {
  // 已有操作进行中时忽略重复点击
  if (busyCustomerId.value) return
  // 标记该客户操作中
  busyCustomerId.value = tenant.id
  try {
    // 调主进程恢复客户
    const result = await desktopApi.restoreCustomer({ tenantId: tenant.id })
    // 展示结果
    showMessage(result.ok ? '客户已恢复为正式状态' : result.message || '恢复客户失败', !result.ok)
    // 成功刷新列表
    if (result.ok) await loadCustomers()
  } catch (error) {
    // 异常提示
    showMessage(error instanceof Error ? error.message : '恢复客户失败', true)
  } finally {
    // 清空操作中标记
    busyCustomerId.value = ''
  }
}

/** 阶段 80：停用/恢复平台内部账号（停用前二次确认；当前账号与最后管理员由云端兜底保护）。 */
async function toggleAccountStatus(account: PlatformAccountView, status: string): Promise<void> {
  // 已有操作进行中时忽略重复点击
  if (busyAccountId.value) return
  // 停用账号前二次确认
  if (status === 'suspended') {
    const confirmed = await askConfirm({
      title: '停用平台账号',
      message: `停用「${account.name}（${account.account}）」后，该账号将立即无法登录与调用。确认停用？`,
      confirmText: '停用',
      danger: true
    })
    // 用户取消
    if (!confirmed) return
  }
  // 标记该账号操作中
  busyAccountId.value = account.userId
  try {
    // 调主进程更新账号状态
    const result = await desktopApi.updatePlatformAccountStatus({ userId: account.userId, status })
    // 展示结果
    showMessage(result.ok ? (status === 'suspended' ? '已停用该账号' : '已恢复该账号') : result.message || '更新平台账号状态失败', !result.ok)
    // 成功刷新列表
    if (result.ok) await loadAccounts()
  } catch (error) {
    // 异常提示
    showMessage(error instanceof Error ? error.message : '更新平台账号状态失败', true)
  } finally {
    // 清空操作中标记
    busyAccountId.value = ''
  }
}

/** 阶段 80：软删除平台内部账号（二次确认后调用）。 */
async function deleteAccount(account: PlatformAccountView): Promise<void> {
  // 已有操作进行中时忽略重复点击
  if (busyAccountId.value) return
  // 删除前二次确认，明确说明可恢复
  const confirmed = await askConfirm({
    title: '删除平台账号',
    message: `删除「${account.name}（${account.account}）」后，该账号将立即无法登录与调用；数据会保留，可在「显示已删除」中恢复。确认删除？`,
    confirmText: '删除',
    danger: true
  })
  // 用户取消
  if (!confirmed) return
  // 标记该账号操作中
  busyAccountId.value = account.userId
  try {
    // 调主进程软删除账号
    const result = await desktopApi.deletePlatformAccount({ userId: account.userId })
    // 展示结果
    showMessage(result.ok ? '平台账号已删除，可在「显示已删除」中恢复' : result.message || '删除平台账号失败', !result.ok)
    // 成功刷新列表
    if (result.ok) await loadAccounts()
  } catch (error) {
    // 异常提示
    showMessage(error instanceof Error ? error.message : '删除平台账号失败', true)
  } finally {
    // 清空操作中标记
    busyAccountId.value = ''
  }
}

/** 阶段 80：恢复已软删除的平台内部账号。 */
async function restoreAccount(account: PlatformAccountView): Promise<void> {
  // 已有操作进行中时忽略重复点击
  if (busyAccountId.value) return
  // 标记该账号操作中
  busyAccountId.value = account.userId
  try {
    // 调主进程恢复账号
    const result = await desktopApi.restorePlatformAccount({ userId: account.userId })
    // 展示结果
    showMessage(result.ok ? '平台账号已恢复' : result.message || '恢复平台账号失败', !result.ok)
    // 成功刷新列表
    if (result.ok) await loadAccounts()
  } catch (error) {
    // 异常提示
    showMessage(error instanceof Error ? error.message : '恢复平台账号失败', true)
  } finally {
    // 清空操作中标记
    busyAccountId.value = ''
  }
}

/** 建平台内部账号：普通用户 / 开发者 / 管理员，返回一次性初始密码。 */
async function createAccount(): Promise<void> {
  // 请求中不允许重复提交
  if (creatingAccount.value) return
  // 阶段 28：账号必须是邮箱
  if (!isEmail(accountDraft.account)) {
    // 错误提示（统一邮箱规则文案）
    showMessage(INVALID_EMAIL_MESSAGE, true)
    // 结束
    return
  }
  // 阶段 28：读取去空格后的初始密码，空字符串表示交给云端自动生成
  const customAccountPassword = accountDraft.password.trim()
  // 阶段 28：填了初始密码但不足全站最小长度时在本地拦截，不再发给云端触发 422
  if (customAccountPassword && !isPasswordLongEnough(customAccountPassword)) {
    // 展示统一的中文长度提示
    showMessage(passwordTooShortMessage('初始密码'), true)
    // 结束，不发起请求
    return
  }
  // 进入请求态
  creatingAccount.value = true
  // 清空反馈
  message.value = ''
  try {
    // 调主进程建号
    const result = await desktopApi.createPlatformAccount({
      account: accountDraft.account.trim(),
      name: accountDraft.name.trim() || undefined,
      password: accountDraft.password.trim() || undefined,
      role: accountDraft.role
    })
    if (result.ok && result.result) {
      // 展示一次性回执
      accountReceipt.value = result.result
      // 重置表单
      accountDraft.account = ''
      accountDraft.name = ''
      accountDraft.password = ''
      accountDraft.role = '用户'
      // 刷新列表
      await loadAccounts()
    } else {
      // 失败提示
      showMessage(result.message || '创建平台账号失败', true)
    }
  } catch (error) {
    // 异常提示
    showMessage(error instanceof Error ? error.message : '创建平台账号失败', true)
  } finally {
    // 结束请求态
    creatingAccount.value = false
  }
}

/** 复制开客户回执到剪贴板。 */
async function copyCustomerReceipt(): Promise<void> {
  // 没有回执直接返回
  if (!customerReceipt.value) return
  try {
    // 写剪贴板
    await navigator.clipboard.writeText(
      `账号：${customerReceipt.value.adminAccount}\n初始密码：${customerReceipt.value.adminPassword}`
    )
    // 提示已复制
    showMessage('已复制账号与初始密码')
  } catch {
    // 剪贴板不可用提示
    showMessage('复制失败，请手动记录', true)
  }
}

/** 复制建号回执到剪贴板。 */
async function copyAccountReceipt(): Promise<void> {
  // 没有回执直接返回
  if (!accountReceipt.value) return
  try {
    // 写剪贴板
    await navigator.clipboard.writeText(
      `账号：${accountReceipt.value.account.account}\n初始密码：${accountReceipt.value.password}`
    )
    // 提示已复制
    showMessage('已复制账号与初始密码')
  } catch {
    // 剪贴板不可用提示
    showMessage('复制失败，请手动记录', true)
  }
}

// 进入组件时读取两个列表
onMounted(() => {
  void loadCustomers()
  void loadAccounts()
})
</script>

<style scoped>
.org-panel {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.org-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.org-section-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.org-section-title {
  font-size: 14px;
  font-weight: 600;
}

.org-section-desc {
  margin-top: 2px;
  font-size: 12px;
  color: var(--text-secondary, #8a8f98);
}

.org-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--border, #e6e8ec);
  border-radius: 8px;
}

.org-form-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.org-input {
  flex: 1 1 180px;
  min-width: 140px;
  padding: 6px 10px;
  font-size: 13px;
  border: 1px solid var(--border, #e6e8ec);
  border-radius: 6px;
  background: var(--bg-input, #ffffff);
  color: var(--text-primary, #1f2329);
  outline: none;
}

.org-input:focus {
  border-color: var(--accent, #3b82f6);
}

.org-select {
  padding: 6px 8px;
  font-size: 13px;
  border: 1px solid var(--border, #e6e8ec);
  border-radius: 6px;
  background: var(--bg-input, #ffffff);
  color: var(--text-primary, #1f2329);
  outline: none;
}

.org-form-foot {
  display: flex;
  justify-content: flex-end;
}

.org-primary {
  padding: 6px 14px;
  font-size: 13px;
  line-height: 1.4;
  /* 深色主题 --accent 为浅色，文字必须跟随 --accent-text */
  color: var(--accent-text, #ffffff);
  background: var(--accent, #3b82f6);
  border: none;
  border-radius: 6px;
  cursor: pointer;
  /* 按钮文案不换行、不被挤压，宽度随文字拉长 */
  white-space: nowrap;
  flex-shrink: 0;
}

.org-primary:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.org-plain {
  padding: 4px 10px;
  font-size: 12px;
  color: var(--accent, #3b82f6);
  background: none;
  border: 1px solid var(--accent, #3b82f6);
  border-radius: 6px;
  cursor: pointer;
  /* 按钮文案不换行、不被挤压 */
  white-space: nowrap;
  flex-shrink: 0;
}

.org-receipt {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid #f5c518;
  border-radius: 8px;
  background: #fff8e1;
}

.org-receipt-title {
  font-size: 13px;
  font-weight: 600;
  color: #8a6d00;
}

/* 阶段 28：开通通知邮件发送成功提示 */
.org-receipt-mail {
  font-size: 12px;
  line-height: 1.5;
  color: #15803d;
}

/* 阶段 28：开通通知邮件发送失败提示 */
.org-receipt-warn {
  font-size: 12px;
  line-height: 1.5;
  color: #b45309;
}

.org-receipt-row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 13px;
}

.org-code {
  padding: 1px 6px;
  font-family: monospace;
  background: #ffffff;
  border: 1px solid #e6d37f;
  border-radius: 4px;
}

.org-list-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary, #8a8f98);
}

/* 阶段 80：列表头的「显示已删除」开关（弱化为辅助操作，不抢主按钮视觉） */
.org-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 400;
  color: var(--text-secondary, #8a8f98);
  cursor: pointer;
  user-select: none;
}

.org-toggle input {
  margin: 0;
  cursor: pointer;
}

.org-empty {
  padding: 14px;
  font-size: 13px;
  color: var(--text-secondary, #8a8f98);
  text-align: center;
  border: 1px dashed var(--border, #e6e8ec);
  border-radius: 8px;
}

.org-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.org-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--border, #e6e8ec);
  border-radius: 8px;
}

/* 阶段 80：已软删除条目整体降低视觉权重，与在用条目区分 */
.org-item.deleted {
  opacity: 0.78;
}

/* 阶段 80：条目右侧操作按钮组（停用/恢复/删除横排且不挤压） */
.org-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.org-item-main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.org-item-title {
  display: flex;
  align-items: center;
  gap: 8px;
}

.org-name {
  font-size: 13px;
  font-weight: 600;
}

.org-status {
  padding: 1px 8px;
  font-size: 11px;
  border-radius: 999px;
}

.org-status.active {
  color: #0e9f6e;
  background: rgba(14, 159, 110, 0.12);
}

.org-status.trial {
  color: #8a6d00;
  background: rgba(245, 197, 24, 0.16);
}

.org-status.suspended {
  color: #d33;
  background: rgba(221, 51, 51, 0.12);
}

/* 阶段 80：已软删除徽标（中性灰，区别于停用红） */
.org-status.deleted {
  color: var(--text-secondary, #8a8f98);
  background: rgba(138, 143, 152, 0.16);
}

/* 阶段 80：当前登录账号徽标（主题色，仅作身份标识） */
.org-status.self {
  color: var(--accent, #3b82f6);
  background: rgba(59, 130, 246, 0.12);
}

.org-role {
  padding: 1px 8px;
  font-size: 11px;
  color: #4a5568;
  background: rgba(74, 85, 104, 0.1);
  border-radius: 999px;
}

.org-item-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 12px;
  color: var(--text-secondary, #8a8f98);
}

.org-danger {
  padding: 5px 12px;
  font-size: 12px;
  color: #d33;
  background: none;
  border: 1px solid #d33;
  border-radius: 6px;
  cursor: pointer;
}

.org-restore {
  padding: 5px 12px;
  font-size: 12px;
  color: #0e9f6e;
  background: none;
  border: 1px solid #0e9f6e;
  border-radius: 6px;
  cursor: pointer;
}

/* 阶段 80：删除按钮（红底白字实心，与停用/恢复的红框/绿框形成主次区分） */
.org-delete {
  padding: 5px 12px;
  font-size: 12px;
  color: #ffffff;
  background: #d33;
  border: 1px solid #d33;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}

/* 阶段 80：操作进行中禁用态，防止重复点击 */
.org-danger:disabled,
.org-restore:disabled,
.org-delete:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.org-message {
  padding: 8px 12px;
  font-size: 12px;
  color: #0e9f6e;
  border-radius: 6px;
  background: rgba(14, 159, 110, 0.1);
}

.org-message.error {
  color: #d33;
  background: rgba(221, 51, 51, 0.1);
}

/* 阶段 80：删除客户二次确认弹窗（沿用全局确认弹窗的视觉语言：遮罩 + 圆角面板 + 右对齐按钮） */
.org-dialog-mask {
  position: fixed;
  inset: 0;
  z-index: 300;
  display: grid;
  place-items: center;
  padding: 24px;
  background: rgba(15, 17, 21, 0.42);
  backdrop-filter: blur(2px);
}

.org-dialog {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 420px;
  max-width: calc(100vw - 40px);
  padding: 22px 24px 20px;
  border-radius: 18px;
  background: var(--panel-bg, #ffffff);
  border: 1px solid var(--border, #e6e8ec);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.22);
}

.org-dialog-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary, #1f2329);
}

.org-dialog-desc {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-secondary, #8a8f98);
}

.org-dialog-label {
  font-size: 12px;
  color: var(--text-secondary, #8a8f98);
}

/* 弹窗内输入框：取消表单行里的自适应宽度，占满弹窗宽度 */
.org-dialog-input {
  flex: none;
  width: 100%;
  box-sizing: border-box;
}

.org-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 8px;
}

.org-dialog-btn {
  min-width: 76px;
  height: 36px;
  padding: 0 18px;
  border-radius: 10px;
  border: 1px solid var(--border-strong, var(--border, #e6e8ec));
  background: var(--panel-bg, #ffffff);
  color: var(--text-primary, #1f2329);
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
}

.org-dialog-btn:hover {
  background: var(--bg-hover, rgba(128, 128, 128, 0.08));
}

.org-dialog-btn.danger {
  background: #e5484d;
  border-color: #e5484d;
  color: #ffffff;
}

.org-dialog-btn.danger:hover {
  opacity: 0.88;
  background: #e5484d;
}

.org-dialog-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>
