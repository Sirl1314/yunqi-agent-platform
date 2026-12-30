<template>
  <!-- 全局唯一确认弹窗宿主：挂载在 App.vue，所有删除/清空操作共用 -->
  <Teleport to="body">
    <Transition name="confirm-fade">
      <div v-if="confirmState.open" class="confirm-mask" @mousedown.self="cancel">
        <div
          class="confirm-dialog"
          role="alertdialog"
          aria-modal="true"
          :aria-label="confirmState.options.title"
        >
          <!-- 图标 + 文案区 -->
          <div class="confirm-head">
            <div class="confirm-icon" :class="{ danger: confirmState.options.danger !== false }">
              <AlertTriangle v-if="confirmState.options.danger !== false" :size="20" :stroke-width="2" />
              <Info v-else :size="20" :stroke-width="2" />
            </div>
            <div class="confirm-copy">
              <h3 class="confirm-title">{{ confirmState.options.title }}</h3>
              <p v-if="confirmState.options.message" class="confirm-message">
                {{ confirmState.options.message }}
              </p>
            </div>
          </div>
          <!-- 操作按钮：取消在左、确认在右 -->
          <div class="confirm-actions">
            <button ref="cancelRef" type="button" class="confirm-btn cancel" @click="cancel">
              {{ confirmState.options.cancelText || '取消' }}
            </button>
            <button
              type="button"
              class="confirm-btn primary"
              :class="{ danger: confirmState.options.danger !== false }"
              @click="confirm"
            >
              {{ confirmState.options.confirmText || '删除' }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { AlertTriangle, Info } from 'lucide-vue-next'
import { confirmState, resolveConfirm } from '../../composables/confirm'

// 取消按钮引用：弹窗打开时默认聚焦取消，避免误按回车直接删除
const cancelRef = ref<HTMLButtonElement | null>(null)

// 取消并关闭弹窗
function cancel(): void {
  // 回传 false
  resolveConfirm(false)
}

// 确认并关闭弹窗
function confirm(): void {
  // 回传 true
  resolveConfirm(true)
}

// 键盘事件：Esc 取消、Enter 确认（焦点不在取消按钮时）
function onKeydown(event: KeyboardEvent): void {
  // 弹窗未打开时不处理
  if (!confirmState.open) return
  // Esc 取消
  if (event.key === 'Escape') {
    // 阻止冒泡避免同时关闭其他层
    event.stopPropagation()
    // 取消
    cancel()
  }
}

// 弹窗打开后聚焦取消按钮
watch(
  () => confirmState.open,
  (open) => {
    // 只在打开时处理
    if (!open) return
    // 等 DOM 渲染后聚焦
    void nextTick(() => cancelRef.value?.focus())
  }
)

// 挂载时监听键盘
onMounted(() => {
  // 绑定全局按键
  window.addEventListener('keydown', onKeydown)
})

// 卸载时清理监听
onBeforeUnmount(() => {
  // 移除全局按键
  window.removeEventListener('keydown', onKeydown)
})

// 暴露给模板使用
defineExpose({ cancel, confirm })
</script>

<style scoped>
/* 遮罩层：半透明黑底 + 轻模糊，居中显示弹窗 */
.confirm-mask {
  position: fixed;
  inset: 0;
  z-index: 300;
  display: grid;
  place-items: center;
  padding: 24px;
  background: rgba(15, 17, 21, 0.42);
  backdrop-filter: blur(2px);
}

/* 弹窗本体：白底大圆角，尺寸舒展，不显示应用名标题栏 */
.confirm-dialog {
  width: 400px;
  max-width: calc(100vw - 40px);
  padding: 24px 24px 20px;
  border-radius: 18px;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.22);
}

/* 顶部：左侧图标 + 右侧标题说明 */
.confirm-head {
  display: flex;
  align-items: flex-start;
  gap: 14px;
}

/* 圆形图标底 */
.confirm-icon {
  width: 40px;
  height: 40px;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: rgba(77, 107, 254, 0.12);
  color: var(--accent);
}

/* 危险操作：橙色警示图标 */
.confirm-icon.danger {
  background: rgba(245, 158, 11, 0.14);
  color: #f59e0b;
}

/* 文案容器 */
.confirm-copy {
  min-width: 0;
  padding-top: 1px;
}

/* 标题 */
.confirm-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--text-primary);
}

/* 说明文字 */
.confirm-message {
  margin: 6px 0 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-secondary);
  word-break: break-word;
}

/* 按钮行：右对齐 */
.confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 22px;
}

/* 通用按钮 */
.confirm-btn {
  min-width: 76px;
  height: 36px;
  padding: 0 18px;
  border-radius: 10px;
  border: 1px solid var(--border);
  font-family: inherit;
  font-size: 13.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.12s ease, opacity 0.12s ease, border-color 0.12s ease;
}

/* 取消按钮：白底灰边 */
.confirm-btn.cancel {
  background: var(--panel-bg);
  color: var(--text-primary);
  border-color: var(--border-strong);
}

.confirm-btn.cancel:hover {
  background: var(--bg-hover);
}

/* 确认按钮：危险操作为红色，普通操作为主题色 */
.confirm-btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-text);
}

.confirm-btn.primary.danger {
  background: #e5484d;
  border-color: #e5484d;
  color: #fff;
}

.confirm-btn.primary:hover {
  opacity: 0.88;
}

.confirm-btn:focus-visible {
  /* 键盘聚焦用柔和光圈替代粗黑描边，保持弹窗轻盈 */
  outline: none;
  box-shadow: 0 0 0 3px rgba(128, 128, 128, 0.22);
}

/* 进场/退场动画 */
.confirm-fade-enter-active,
.confirm-fade-leave-active {
  transition: opacity 0.14s ease;
}

.confirm-fade-enter-active .confirm-dialog,
.confirm-fade-leave-active .confirm-dialog {
  transition: transform 0.14s ease;
}

.confirm-fade-enter-from,
.confirm-fade-leave-to {
  opacity: 0;
}

.confirm-fade-enter-from .confirm-dialog,
.confirm-fade-leave-to .confirm-dialog {
  transform: scale(0.96) translateY(4px);
}
</style>