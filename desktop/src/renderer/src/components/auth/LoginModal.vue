<template>
  <div class="lm-overlay" @click.self="emit('close')">
    <div class="lm-card">
      <button class="lm-close" title="关闭" @click="emit('close')">
        <X :size="16" :stroke-width="1.75" />
      </button>

      <div class="brand">
        <!-- 登录弹窗品牌图标：统一换成云栖品牌图标 -->
        <div class="brand-mark">
          <BrandMark :size="40" />
        </div>
        <div>
          <h1>云栖</h1>
          <p>Enterprise Agent</p>
        </div>
      </div>

      <!-- 阶段 28：登录与忘记密码双视图 -->
      <div v-if="mode === 'login'" class="form">
        <!-- 登录方式切换：密码登录 / 验证码登录 -->
        <div class="mode-tabs" role="tablist">
          <button
            type="button"
            class="mode-tab"
            :class="{ active: loginMode === 'password' }"
            role="tab"
            :aria-selected="loginMode === 'password'"
            @click="switchLoginMode('password')"
          >
            密码登录
          </button>
          <button
            type="button"
            class="mode-tab"
            :class="{ active: loginMode === 'code' }"
            role="tab"
            :aria-selected="loginMode === 'code'"
            @click="switchLoginMode('code')"
          >
            验证码登录
          </button>
        </div>

        <!-- 密码登录视图：邮箱 + 密码 -->
        <template v-if="loginMode === 'password'">
          <label class="field">
            <span>邮箱</span>
            <input
              v-model="account"
              type="email"
              placeholder="请输入登录邮箱，如 admin@example.com"
              autocomplete="username"
              @keyup.enter="submit"
            />
          </label>
          <label class="field">
            <span>密码</span>
            <input
              v-model="password"
              type="password"
              placeholder="请输入密码"
              autocomplete="current-password"
              @keyup.enter="submit"
            />
          </label>
        </template>

        <!-- 验证码登录视图：邮箱 + 6 位验证码 -->
        <template v-else>
          <label class="field">
            <span>邮箱</span>
            <input
              v-model="codeEmail"
              type="email"
              placeholder="请输入登录邮箱，如 admin@example.com"
              autocomplete="username"
              @keyup.enter="submit"
            />
          </label>
          <div class="code-row">
            <label class="field code-field">
              <span>邮箱验证码</span>
              <input
                v-model="loginCode"
                type="text"
                inputmode="numeric"
                maxlength="6"
                placeholder="6 位验证码"
                autocomplete="one-time-code"
                @keyup.enter="submit"
              />
            </label>
            <button
              class="code-btn"
              type="button"
              :disabled="codeSending || codeCountdown > 0 || !isEmail(codeEmail)"
              @click="sendLoginCode"
            >
              {{ codeCountdown > 0 ? `${codeCountdown}s 后重发` : codeSending ? '发送中…' : '获取验证码' }}
            </button>
          </div>
        </template>

        <!-- 错误提示 -->
        <p v-if="error" class="error">{{ error }}</p>
        <!-- 登录成功或重置成功后的提示 -->
        <p v-if="notice" class="notice">{{ notice }}</p>
        <button class="submit" :disabled="loading || !canSubmit" @click="submit">
          {{ loading ? '登录中…' : '登录' }}
        </button>
        <!-- 忘记密码入口：切到邮箱验证码重置视图 -->
        <button class="link-btn" type="button" @click="openForgot">忘记密码？</button>
      </div>

      <!-- 阶段 28：邮箱验证码找回密码 -->
      <div v-else class="form">
        <div class="forgot-title">通过邮箱找回密码</div>
        <label class="field">
          <span>注册邮箱</span>
          <input
            v-model="forgotEmail"
            type="email"
            placeholder="请输入注册邮箱，验证码将发送到该邮箱"
            autocomplete="username"
          />
        </label>
        <div class="code-row">
          <label class="field code-field">
            <span>邮箱验证码</span>
            <input
              v-model="forgotCode"
              type="text"
              inputmode="numeric"
              maxlength="6"
              placeholder="6 位验证码"
              autocomplete="one-time-code"
            />
          </label>
          <button class="code-btn" type="button" :disabled="sendingCode || countdown > 0 || !isEmail(forgotEmail)" @click="sendCode">
            {{ countdown > 0 ? `${countdown}s 后重发` : sendingCode ? '发送中…' : '获取验证码' }}
          </button>
        </div>
        <label class="field">
          <span>新密码</span>
          <input
            v-model="newPassword"
            type="password"
            :placeholder="`${PASSWORD_MIN_LENGTH_TEXT}新密码`"
            autocomplete="new-password"
            @keyup.enter="submitReset"
          />
        </label>
        <!-- 错误提示 -->
        <p v-if="error" class="error">{{ error }}</p>
        <!-- 验证码发送成功提示 -->
        <p v-if="codeNotice" class="notice">{{ codeNotice }}</p>
        <button class="submit" :disabled="resetting || !canReset" @click="submitReset">
          {{ resetting ? '重置中…' : '重置密码' }}
        </button>
        <!-- 返回登录 -->
        <button class="link-btn" type="button" @click="backToLogin">返回登录</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue'
// 关闭按钮图标
import { X } from 'lucide-vue-next'
import { desktopApi } from '../../api'
import { useAuthStore } from '../../stores/auth'
// 阶段 28：登录返回类型，供统一写入会话的辅助函数标注
import type { AuthResult } from '@shared/models'
// 云栖统一品牌图标组件：登录弹窗品牌区使用同一份图标资源
import BrandMark from '../common/BrandMark.vue'
// 阶段 28：统一密码规则（最小长度与提示文案），与云端 password_min_length 保持一致
import { PASSWORD_MIN_LENGTH_TEXT, isPasswordLongEnough } from '@shared/password-policy'
// 阶段 28：统一邮箱格式规则，与云端 validate_email_format 保持一致
import { isValidEmail as isEmail } from '@shared/email-policy'

// 向父组件抛关闭事件
const emit = defineEmits<{ (e: 'close'): void }>()

// 认证状态仓库
const auth = useAuthStore()

// 当前视图：login 登录 / forgot 忘记密码
const mode = ref<'login' | 'forgot'>('login')
// 登录方式：password 密码登录 / code 验证码登录
const loginMode = ref<'password' | 'code'>('password')
// 密码登录：邮箱输入
const account = ref('')
// 密码登录：密码输入
const password = ref('')
// 验证码登录：邮箱输入
const codeEmail = ref('')
// 验证码登录：6 位验证码输入
const loginCode = ref('')
// 验证码登录：发送中标记
const codeSending = ref(false)
// 验证码登录：重发倒计时秒数
const codeCountdown = ref(0)
// 登录错误提示
const error = ref('')
// 登录成功/重置成功提示
const notice = ref('')
// 登录提交中标记
const loading = ref(false)
// 验证码登录倒计时定时器句柄
let codeTimer: ReturnType<typeof setInterval> | null = null

// 忘记密码：注册邮箱
const forgotEmail = ref('')
// 忘记密码：邮箱验证码
const forgotCode = ref('')
// 忘记密码：新密码
const newPassword = ref('')
// 发送验证码中标记
const sendingCode = ref(false)
// 重发倒计时秒数
const countdown = ref(0)
// 验证码发送成功提示
const codeNotice = ref('')
// 重置密码提交中标记
const resetting = ref(false)
// 倒计时定时器句柄
let countdownTimer: ReturnType<typeof setInterval> | null = null

// 根据登录方式判断能否提交登录：密码模式要邮箱合法 + 密码非空；验证码模式要邮箱合法 + 验证码 4 位以上
const canSubmit = computed(() => {
  // 验证码登录模式
  if (loginMode.value === 'code') {
    // 邮箱格式正确且验证码已填写
    return isEmail(codeEmail.value) && loginCode.value.trim().length >= 4
  }
  // 密码登录模式：邮箱格式正确
  const hasAccount = isEmail(account.value)
  // 密码非空
  const hasPassword = password.value !== ''
  // 两者都满足才可提交
  return hasAccount && hasPassword
})

// 能否提交重置密码：邮箱合法、验证码 6 位、新密码达到全站统一最小长度
const canReset = computed(() => {
  // 逐项校验
  return isEmail(forgotEmail.value) && forgotCode.value.trim().length >= 4 && isPasswordLongEnough(newPassword.value)
})

// 登录成功后统一写入脱敏会话（密码登录与验证码登录共用同一套收尾）
function applySession(result: NonNullable<AuthResult['session']>): void {
  // 成功，写入脱敏会话
  auth.setSession({
    userId: result.userId,
    tenantId: result.tenantId,
    tenantName: result.tenantName,
    userName: result.name,
    // 登录后写入角色权限，管理员入口据此显示
    role: result.role,
    permissions: result.permissions,
    avatarDataUrl: result.avatarDataUrl,
    // 阶段 21B：同步租户列表，账号菜单切换器据此显示
    memberships: result.memberships
  })
}

// 登录提交（阶段 21L：只保留登录，不再提供自助注册）
async function submit(): Promise<void> {
  // 空值或正在提交就不重复提交
  if (!canSubmit.value || loading.value) return
  // 进入加载态
  loading.value = true
  // 清掉上一次错误
  error.value = ''
  // 清掉成功提示
  notice.value = ''
  try {
    // 按登录方式选择接口：验证码登录走验证码接口，否则走密码登录
    const result = loginMode.value === 'code'
      ? await desktopApi.loginWithCode({ email: codeEmail.value.trim(), code: loginCode.value.trim() })
      : await desktopApi.login({ account: account.value.trim(), password: password.value })
    if (result.ok && result.session) {
      // 写入会话并关闭弹窗
      applySession(result.session)
      // 关闭弹窗
      emit('close')
    } else {
      // 失败展示云端返回的错误
      error.value = result.message || '登录失败'
    }
  } catch (err) {
    // 网络或进程异常兜底提示
    error.value = err instanceof Error ? err.message : '登录失败'
  } finally {
    // 结束加载态
    loading.value = false
  }
}

// 切换登录方式：清空两侧输入与提示，并把已填邮箱带到另一个模式
function switchLoginMode(next: 'password' | 'code'): void {
  // 记录切换目标
  loginMode.value = next
  // 清掉错误与提示
  error.value = ''
  notice.value = ''
  // 切到验证码模式时带入密码框已填的合法邮箱
  if (next === 'code' && isEmail(account.value)) {
    codeEmail.value = account.value.trim()
  }
  // 切到密码模式时带入验证码框已填的合法邮箱
  if (next === 'password' && isEmail(codeEmail.value)) {
    account.value = codeEmail.value.trim()
  }
}

// 启动验证码登录重发倒计时（60 秒，与找回密码倒计时相互独立）
function startCodeCountdown(): void {
  // 先清理旧定时器，避免重复叠加
  if (codeTimer) clearInterval(codeTimer)
  // 从 60 秒开始
  codeCountdown.value = 60
  // 每秒减一
  codeTimer = setInterval(() => {
    // 递减倒计时
    codeCountdown.value -= 1
    // 到 0 停止并清理定时器
    if (codeCountdown.value <= 0) {
      // 清掉定时器
      if (codeTimer) clearInterval(codeTimer)
      // 重置句柄
      codeTimer = null
    }
  }, 1000)
}

// 发送登录验证码
async function sendLoginCode(): Promise<void> {
  // 正在发送、倒计时未结束或邮箱不合法时不重复发送
  if (codeSending.value || codeCountdown.value > 0 || !isEmail(codeEmail.value)) return
  // 进入发送态
  codeSending.value = true
  // 清空错误
  error.value = ''
  // 清空旧提示
  notice.value = ''
  try {
    // 调主进程请求云端发送登录验证码邮件
    const result = await desktopApi.sendLoginCode({ email: codeEmail.value.trim() })
    // 失败展示原因（如邮件服务未配置、格式错误）
    if (!result.ok) {
      error.value = result.message || '验证码发送失败'
      return
    }
    // 展示统一成功提示
    notice.value = result.message || '验证码已发送，请查收邮箱（含垃圾箱）'
    // 启动 60 秒重发倒计时
    startCodeCountdown()
  } catch (err) {
    // 异常兜底
    error.value = err instanceof Error ? err.message : '验证码发送失败'
  } finally {
    // 结束发送态
    codeSending.value = false
  }
}

// 切到忘记密码视图：带入登录框里已输入的邮箱
function openForgot(): void {
  // 优先取密码框邮箱，其次取验证码框邮箱，任一合法就带过去
  const prefill = isEmail(account.value) ? account.value.trim() : isEmail(codeEmail.value) ? codeEmail.value.trim() : ''
  // 如果登录框已填了合法邮箱就直接带过去
  forgotEmail.value = prefill
  // 清空验证码与新密码
  forgotCode.value = ''
  // 清空新密码
  newPassword.value = ''
  // 清空提示
  error.value = ''
  // 清空验证码发送提示
  codeNotice.value = ''
  // 清空登录成功提示
  notice.value = ''
  // 切换视图
  mode.value = 'forgot'
}

// 返回登录视图
function backToLogin(): void {
  // 切回登录视图
  mode.value = 'login'
  // 清空错误
  error.value = ''
  // 清空验证码提示
  codeNotice.value = ''
}

// 启动重发倒计时（60 秒）
function startCountdown(): void {
  // 先清理旧定时器，避免重复叠加
  if (countdownTimer) clearInterval(countdownTimer)
  // 从 60 秒开始
  countdown.value = 60
  // 每秒减一
  countdownTimer = setInterval(() => {
    // 递减倒计时
    countdown.value -= 1
    // 到 0 停止并清理定时器
    if (countdown.value <= 0) {
      // 清掉定时器
      if (countdownTimer) clearInterval(countdownTimer)
      // 重置句柄
      countdownTimer = null
    }
  }, 1000)
}

// 发送邮箱验证码
async function sendCode(): Promise<void> {
  // 正在发送、倒计时未结束或邮箱不合法时不重复发送
  if (sendingCode.value || countdown.value > 0 || !isEmail(forgotEmail.value)) return
  // 进入发送态
  sendingCode.value = true
  // 清空错误
  error.value = ''
  // 清空旧提示
  codeNotice.value = ''
  try {
    // 调主进程请求云端发送验证码邮件
    const result = await desktopApi.forgotPassword({ email: forgotEmail.value.trim() })
    // 失败展示原因（如邮件服务未配置、格式错误）
    if (!result.ok) {
      error.value = result.message || '验证码发送失败'
      return
    }
    // 展示统一成功提示
    codeNotice.value = result.message || '验证码已发送，请查收邮箱（含垃圾箱）'
    // 启动 60 秒重发倒计时
    startCountdown()
  } catch (err) {
    // 异常兜底
    error.value = err instanceof Error ? err.message : '验证码发送失败'
  } finally {
    // 结束发送态
    sendingCode.value = false
  }
}

// 提交重置密码
async function submitReset(): Promise<void> {
  // 输入不完整或正在提交时不重复提交
  if (!canReset.value || resetting.value) return
  // 进入提交态
  resetting.value = true
  // 清空错误
  error.value = ''
  try {
    // 调主进程校验验证码并重置密码
    const result = await desktopApi.resetPassword({
      email: forgotEmail.value.trim(),
      code: forgotCode.value.trim(),
      newPassword: newPassword.value
    })
    // 失败展示原因（验证码错误/过期/次数过多）
    if (!result.ok) {
      error.value = result.message || '重置密码失败'
      return
    }
    // 重置成功：带回账号并切回登录视图
    account.value = forgotEmail.value.trim()
    // 清空旧密码，让用户输入新密码
    password.value = ''
    // 切回登录
    mode.value = 'login'
    // 清空错误
    error.value = ''
    // 展示成功提示
    notice.value = result.message || '密码已重置，请使用新密码登录'
  } catch (err) {
    // 异常兜底
    error.value = err instanceof Error ? err.message : '重置密码失败'
  } finally {
    // 结束提交态
    resetting.value = false
  }
}

// 组件卸载时清理倒计时定时器，避免内存泄漏
onUnmounted(() => {
  // 清理找回密码倒计时
  if (countdownTimer) clearInterval(countdownTimer)
  // 清理验证码登录倒计时
  if (codeTimer) clearInterval(codeTimer)
})
</script>

<style scoped>
/* 遮罩：盖住主界面，点空白处关闭 */
.lm-overlay {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: grid;
  place-items: center;
  background: rgba(0, 0, 0, 0.35);
}

/* 弹窗卡片 */
.lm-card {
  position: relative;
  width: 420px;
  padding: 30px;
  border-radius: 14px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.25);
}

/* 右上角关闭按钮 */
.lm-close {
  position: absolute;
  top: 14px;
  right: 14px;
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 7px;
  background: none;
  color: var(--text-muted);
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.lm-close:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.brand {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 26px;
}

.brand-mark {
  /* 品牌图标容器固定为 40px 正方形，与登录标题行高对齐 */
  width: 40px;
  height: 40px;
  /* 圆角与图标自身圆角比例接近，放大后边缘仍平滑 */
  border-radius: 10px;
  /* 裁掉图标四角以外的透明区域，避免旧容器样式露出浅色底 */
  overflow: hidden;
  /* 让内部图标水平垂直居中 */
  display: grid;
  place-items: center;
}

h1 {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
  color: var(--text-primary);
}

p {
  margin: 3px 0 0;
  font-size: 11px;
  color: var(--text-muted);
  letter-spacing: 0.04em;
}

.form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

/* 登录方式切换分段控件 */
.mode-tabs {
  display: flex;
  gap: 4px;
  padding: 3px;
  border-radius: var(--radius-md);
  background: var(--bg-base);
  border: 1px solid var(--border);
}

/* 单个切换按钮 */
.mode-tab {
  flex: 1;
  height: 32px;
  border: none;
  border-radius: 6px;
  background: none;
  color: var(--text-secondary);
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

/* 选中态：高亮背景与主文字色 */
.mode-tab.active {
  background: var(--bg-surface);
  color: var(--text-primary);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12);
}

/* 忘记密码视图标题 */
.forgot-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.field {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.field span {
  font-size: 12px;
  color: var(--text-secondary);
}

.field input {
  height: 38px;
  padding: 0 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: var(--bg-base);
  color: var(--text-primary);
  font-size: 13.5px;
  font-family: inherit;
  outline: none;
  transition: border-color 0.12s ease;
}

.field input:focus {
  border-color: var(--border-strong);
}

.field input::placeholder {
  color: var(--text-muted);
}

/* 验证码输入与获取按钮同一行 */
.code-row {
  display: flex;
  align-items: flex-end;
  gap: 8px;
}

/* 验证码输入占满剩余宽度 */
.code-field {
  flex: 1;
  min-width: 0;
}

/* 获取验证码按钮 */
.code-btn {
  height: 38px;
  padding: 0 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: var(--bg-base);
  color: var(--text-primary);
  font-size: 12.5px;
  font-family: inherit;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.12s ease, opacity 0.12s ease;
}

.code-btn:hover:not(:disabled) {
  background: var(--bg-hover);
}

.code-btn:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.error {
  margin: -2px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: #e5484d;
}

/* 成功/发送成功提示 */
.notice {
  margin: -2px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: #16a34a;
}

.submit {
  height: 38px;
  margin-top: 4px;
  border: none;
  border-radius: var(--radius-md);
  background: var(--accent);
  color: var(--accent-text);
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  transition: opacity 0.12s ease;
}

.submit:disabled {
  cursor: not-allowed;
  opacity: 0.35;
}

/* 忘记密码 / 返回登录文字按钮 */
.link-btn {
  align-self: flex-end;
  padding: 0;
  border: none;
  background: none;
  color: var(--text-secondary);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  transition: color 0.12s ease;
}

.link-btn:hover {
  color: var(--text-primary);
}

</style>