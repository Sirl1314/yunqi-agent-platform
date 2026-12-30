<template>
  <!-- 图片大图预览：深色遮罩 + 居中图片，支持切换、缩放、Esc 关闭 -->
  <Teleport to="body">
    <Transition name="lb-fade">
      <div v-if="items.length > 0" class="lb-mask" @mousedown.self="emit('close')">
        <!-- 顶部工具栏 -->
        <div class="lb-top" @mousedown.stop>
          <div class="lb-meta">
            <span class="lb-name">{{ current.name }}</span>
            <span v-if="items.length > 1" class="lb-count">{{ index + 1 }} / {{ items.length }}</span>
          </div>
          <div class="lb-tools">
            <button type="button" class="lb-btn" :title="zoomed ? '还原大小' : '放大查看'" @click="zoomed = !zoomed">
              <Minimize2 v-if="zoomed" :size="17" :stroke-width="1.9" />
              <Maximize2 v-else :size="17" :stroke-width="1.9" />
            </button>
            <!-- 另存图片：dataURL 直接浏览器下载，保留原文件名 -->
            <a class="lb-btn" :href="current.src" :download="current.name" title="下载图片">
              <Download :size="17" :stroke-width="1.9" />
            </a>
            <button type="button" class="lb-btn" title="关闭（Esc）" @click="emit('close')">
              <X :size="18" :stroke-width="1.9" />
            </button>
          </div>
        </div>

        <!-- 上一张 -->
        <button
          v-if="items.length > 1"
          type="button"
          class="lb-nav prev"
          title="上一张（←）"
          @click="step(-1)"
        >
          <ChevronLeft :size="22" :stroke-width="1.9" />
        </button>

        <!-- 图片本体：点击切换缩放 -->
        <div class="lb-stage" @mousedown.self="emit('close')">
          <img
            :key="current.src"
            :src="current.src"
            :alt="current.name"
            class="lb-img"
            :class="{ zoomed }"
            draggable="false"
            @click="zoomed = !zoomed"
          />
        </div>

        <!-- 下一张 -->
        <button
          v-if="items.length > 1"
          type="button"
          class="lb-nav next"
          title="下一张（→）"
          @click="step(1)"
        >
          <ChevronRight :size="22" :stroke-width="1.9" />
        </button>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { X, ChevronLeft, ChevronRight, Maximize2, Minimize2, Download } from 'lucide-vue-next'

/** 预览图片项。 */
interface LightboxItem {
  // 图片 dataURL
  src: string
  // 文件名
  name: string
}

// 传入的图片列表与当前下标
const props = defineProps<{ items: LightboxItem[]; index: number }>()
// 关闭与切换事件
const emit = defineEmits<{ (e: 'close'): void; (e: 'update:index', value: number): void }>()

// 是否放大显示
const zoomed = ref(false)
// 当前图片
const current = computed(() => props.items[props.index] ?? props.items[0])

/** 切换到上一张/下一张（循环）。 */
function step(delta: number): void {
  // 只有一张不切换
  if (props.items.length <= 1) return
  // 计算新下标并循环
  const next = (props.index + delta + props.items.length) % props.items.length
  // 重置缩放并通知父组件
  zoomed.value = false
  emit('update:index', next)
}

/** 全局按键：Esc 关闭，左右方向键切换。 */
function onKeydown(event: KeyboardEvent): void {
  // 没有图片时不响应
  if (props.items.length === 0) return
  // Esc 关闭
  if (event.key === 'Escape') {
    event.stopPropagation()
    emit('close')
  } else if (event.key === 'ArrowLeft') {
    // 上一张
    step(-1)
  } else if (event.key === 'ArrowRight') {
    // 下一张
    step(1)
  }
}

// 切换图片时重置缩放
watch(
  () => props.index,
  () => {
    // 每次切换都回到原始大小
    zoomed.value = false
  }
)

// 挂载监听按键
onMounted(() => window.addEventListener('keydown', onKeydown))
// 卸载清理按键
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<style scoped>
.lb-mask {
  position: fixed;
  inset: 0;
  z-index: 280;
  background: rgba(10, 11, 14, 0.86);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 56px 64px 36px;
}

.lb-top {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 52px;
  padding: 0 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  color: rgba(255, 255, 255, 0.88);
}

.lb-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  font-size: 13px;
}

.lb-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 48vw;
}

.lb-count {
  flex-shrink: 0;
  font-size: 12px;
  color: rgba(255, 255, 255, 0.55);
}

.lb-tools {
  display: flex;
  align-items: center;
  gap: 6px;
}

.lb-btn {
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.1);
  color: #fff;
  cursor: pointer;
  transition: background 0.12s ease;
}

/* 下载链接与按钮同尺寸同视觉，去掉下划线 */
.lb-tools a.lb-btn {
  text-decoration: none;
}
.lb-btn:hover {
  background: rgba(255, 255, 255, 0.2);
}

.lb-stage {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: auto;
}

.lb-img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border-radius: 8px;
  box-shadow: 0 24px 72px rgba(0, 0, 0, 0.5);
  cursor: zoom-in;
  user-select: none;
  transition: transform 0.16s ease;
}

.lb-img.zoomed {
  max-width: none;
  max-height: none;
  transform: scale(1.6);
  cursor: zoom-out;
}

.lb-nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  width: 40px;
  height: 40px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.12);
  color: #fff;
  cursor: pointer;
  transition: background 0.12s ease;
  z-index: 2;
}

.lb-nav:hover {
  background: rgba(255, 255, 255, 0.24);
}

.lb-nav.prev {
  left: 14px;
}

.lb-nav.next {
  right: 14px;
}

.lb-fade-enter-active,
.lb-fade-leave-active {
  transition: opacity 0.16s ease;
}

.lb-fade-enter-from,
.lb-fade-leave-to {
  opacity: 0;
}
</style>