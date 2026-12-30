<template>
  <!-- 全局通知宿主：挂载在 App.vue，右上角堆叠展示，所有全局提示统一出口 -->
  <Teleport to="body">
    <div class="notice-host" aria-live="polite">
      <TransitionGroup name="notice-slide">
        <div
          v-for="item in notices.items"
          :key="item.id"
          class="notice-item"
          :class="`notice-${item.level}`"
          role="status"
          :title="item.detail"
        >
          <!-- 级别图标 -->
          <span class="notice-icon">
            <AlertCircle v-if="item.level === 'error'" :size="16" :stroke-width="2" />
            <AlertTriangle v-else-if="item.level === 'warn'" :size="16" :stroke-width="2" />
            <CheckCircle v-else-if="item.level === 'success'" :size="16" :stroke-width="2" />
            <Info v-else :size="16" :stroke-width="2" />
          </span>
          <!-- 文案：相同消息合并显示计数 -->
          <span class="notice-text">
            {{ item.message }}
            <span v-if="item.count > 1" class="notice-count">×{{ item.count }}</span>
          </span>
          <!-- 关闭按钮 -->
          <button type="button" class="notice-close" aria-label="关闭提示" @click="notices.dismiss(item.id)">
            <X :size="14" :stroke-width="2" />
          </button>
        </div>
      </TransitionGroup>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue'
import { AlertCircle, AlertTriangle, CheckCircle, Info, X } from 'lucide-vue-next'
import { NOTICE_CONFIG, useNoticesStore } from '../../stores/notices'

// 全局通知仓库
const notices = useNoticesStore()
// 过期清理定时器句柄
let timer: ReturnType<typeof setInterval> | undefined

onMounted(() => {
  // 周期检查过期条目，按 ID 移除
  timer = setInterval(() => {
    for (const item of [...notices.items]) {
      notices.expire(item.id)
    }
  }, 1000)
})

onBeforeUnmount(() => {
  // 组件卸载时清定时器，避免泄漏
  if (timer) clearInterval(timer)
})
</script>

<style scoped>
/* 宿主：固定在右上角，不拦截下方点击 */
.notice-host {
  position: fixed;
  top: 16px;
  right: 16px;
  z-index: 300;
  display: flex;
  flex-direction: column;
  gap: 8px;
  pointer-events: none;
}

/* 单条通知：按级别着色左侧边框，白底深字 */
.notice-item {
  pointer-events: auto;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  max-width: 360px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--bg-elevated, #ffffff);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.12);
  border: 1px solid var(--border-color, #e5e7eb);
  border-left: 3px solid var(--text-secondary, #6b7280);
  font-size: 13px;
  line-height: 1.5;
}

/* 级别着色 */
.notice-error {
  border-left-color: #ef4444;
}
.notice-error .notice-icon {
  color: #ef4444;
}
.notice-warn {
  border-left-color: #f59e0b;
}
.notice-warn .notice-icon {
  color: #f59e0b;
}
.notice-info {
  border-left-color: #3b82f6;
}
.notice-info .notice-icon {
  color: #3b82f6;
}
.notice-success {
  border-left-color: #22c55e;
}
.notice-success .notice-icon {
  color: #22c55e;
}

/* 图标：顶部对齐 */
.notice-icon {
  flex: none;
  display: inline-flex;
  margin-top: 1px;
}

/* 文案：可换行 */
.notice-text {
  flex: 1;
  min-width: 0;
  color: var(--text-primary, #111827);
  word-break: break-word;
}

/* 合并计数徽标 */
.notice-count {
  margin-left: 4px;
  font-weight: 600;
  color: var(--text-secondary, #6b7280);
}

/* 关闭按钮 */
.notice-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 2px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-secondary, #6b7280);
  cursor: pointer;
}
.notice-close:hover {
  background: rgba(0, 0, 0, 0.06);
  color: var(--text-primary, #111827);
}

/* 进出场动画：右侧滑入 */
.notice-slide-enter-active,
.notice-slide-leave-active {
  transition: all 0.2s ease;
}
.notice-slide-enter-from,
.notice-slide-leave-to {
  opacity: 0;
  transform: translateX(16px);
}
</style>
