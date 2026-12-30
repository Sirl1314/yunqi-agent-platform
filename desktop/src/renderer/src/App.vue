<template>
  <!-- 等本地会话恢复完成后再挂载页面，避免首屏先显示「未登录」再跳成已登录，也避免子组件按空账号写偏好 -->
  <router-view v-if="ready" />
  <!-- 全局自定义确认弹窗：替换原生 window.confirm -->
  <ConfirmDialog />
  <!-- 全局通知提示（错误/警告/信息/成功统一出口，阶段 21A） -->
  <NoticeHost />
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { desktopApi } from './api'
import { useAuthStore } from './stores/auth'
import { useNoticesStore } from './stores/notices'
// 阶段 30：桌面端更新状态仓库
import { useUpdaterStore } from './stores/updater'
// 全局确认弹窗宿主组件
import ConfirmDialog from './components/common/ConfirmDialog.vue'
// 全局通知宿主组件
import NoticeHost from './components/common/NoticeHost.vue'

// 认证状态仓库
const auth = useAuthStore()
// 全局通知仓库（未捕获异常兜底上报）
const notices = useNoticesStore()
// 阶段 30：桌面端更新状态仓库（启动即订阅主进程推送，关于页与全局通知共用）
const updater = useUpdaterStore()
// 会话是否已恢复完成，完成前不渲染页面
const ready = ref(false)

// 未处理的 Promise 拒绝兜底：进全局错误提示，不弹原生对话框
function handleUnhandledRejection(event: PromiseRejectionEvent) {
  // 阻止默认控制台噪音，统一走通知
  event.preventDefault()
  notices.error(event.reason, '操作失败，请稍后重试')
}

// 应用启动时恢复本地已登录会话，让侧栏能显示真实用户名
onMounted(async () => {
  // 挂全局未捕获异常监听（renderer 全局兜底，阶段 21A）
  window.addEventListener('unhandledrejection', handleUnhandledRejection)
  // 阶段 30：订阅主进程更新状态并拉取初始快照（不阻塞首屏）
  void updater.init()
  try {
    // 调主进程读本地会话
    const result = await desktopApi.restoreSession()
    // 恢复成功就写入仓库
    if (result.ok && result.session) {
      auth.setSession({
        userId: result.session.userId,
        tenantId: result.session.tenantId,
        tenantName: result.session.tenantName,
        userName: result.session.name,
        // 恢复会话同时带回角色权限
        role: result.session.role,
        permissions: result.session.permissions,
        avatarDataUrl: result.session.avatarDataUrl,
        // 阶段 21B：恢复会话同时带回租户列表
        memberships: result.session.memberships
      })
    }
  } catch {
    // 恢复会话异常时按未登录处理，不阻塞界面渲染
  } finally {
    // 无论恢复成功失败都放行页面渲染
    ready.value = true
  }
})

onBeforeUnmount(() => {
  // 卸载时移除全局监听，避免重复注册
  window.removeEventListener('unhandledrejection', handleUnhandledRejection)
  // 阶段 30：取消主进程更新状态订阅
  updater.dispose()
})
</script>