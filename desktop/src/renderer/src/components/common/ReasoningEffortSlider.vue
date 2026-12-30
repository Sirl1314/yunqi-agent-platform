<template>
  <!-- 推理强度滑轨：仿 Codex，填充从蓝色逐渐过渡到紫色，最高档带紫光与星点 -->
  <div class="effort-slider" :class="{ 'is-disabled': disabled, 'is-max': isMax }">
    <!-- 滑轨本体，支持点击、拖动和键盘方向键 -->
    <div
      ref="trackRef"
      class="slider-track"
      :class="{ 'is-max': isMax, 'is-disabled': disabled, 'is-dragging': dragging }"
      role="slider"
      :tabindex="disabled ? -1 : 0"
      :aria-valuemin="0"
      :aria-valuemax="levels.length - 1"
      :aria-valuenow="index"
      :aria-valuetext="current.label"
      :aria-disabled="disabled"
      :style="trackStyle"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
      @keydown="onKeydown"
    >
      <!-- 渐变填充层：整条轨道都是蓝到紫，再用 clip-path 按当前档位裁剪 -->
      <div class="slider-fill" />
      <!-- 档位刻度点，已到达的位置变亮 -->
      <span
        v-for="(tickStyle, tickIndex) in tickStyles"
        :key="tickIndex"
        class="slider-tick"
        :class="{ passed: tickIndex <= index }"
        :style="tickStyle"
      />
      <!-- 最高档的紫色星光点 -->
      <template v-if="isMax">
        <!-- 每个星点位置和闪烁节奏不同 -->
        <span
          v-for="sparkle in sparkles"
          :key="sparkle.id"
          class="slider-sparkle"
          :style="sparkle.style"
        />
      </template>
      <!-- 白色圆形滑块 -->
      <div class="slider-thumb" />
    </div>

    <!-- 四档文字标签，点击也能切换 -->
    <div class="slider-labels">
      <!-- 遍历四档生成标签 -->
      <button
        v-for="(level, levelIndex) in levels"
        :key="level.value"
        type="button"
        class="slider-label"
        :class="{ active: levelIndex === index, max: isMax && levelIndex === index }"
        :style="labelStyles[levelIndex]"
        :disabled="disabled"
        @click="emitValue(level.value)"
      >
        {{ level.label }}
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { REASONING_LEVELS } from '@shared/models'
import type { ReasoningEffort } from '@shared/models'

/** 组件属性。 */
const props = withDefaults(
  defineProps<{
    /** 当前推理强度。 */
    modelValue: ReasoningEffort
    /** 是否禁用，例如模型不支持推理强度时。 */
    disabled?: boolean
  }>(),
  {
    // 默认不禁用
    disabled: false
  }
)

/** 向外抛出的事件。 */
const emit = defineEmits<{
  /** 档位变化时通知父组件。 */
  (event: 'update:modelValue', value: ReasoningEffort): void
}>()

// 四档选项直接复用共享定义
const levels = REASONING_LEVELS
// 滑轨 DOM 引用，拖动时用来算位置
const trackRef = ref<HTMLElement | null>(null)
// 是否正在拖动
const dragging = ref(false)

// 当前档位下标，找不到时回退到中档
const index = computed(() => {
  // 在四档里找匹配项
  const found = levels.findIndex((item) => item.value === props.modelValue)
  // 没有匹配就回到 middle（下标 1）
  return found >= 0 ? found : 1
})

// 当前档位完整对象
const current = computed(() => levels[index.value] ?? levels[1])

// 是否最高档
const isMax = computed(() => current.value.value === 'max')

// 当前比例 0 到 1
const ratio = computed(() => {
  // 只有一档时避免除以零
  if (levels.length <= 1) return 0
  // 按档位下标换算比例
  return index.value / (levels.length - 1)
})

// 填充末端越过滑块圆心的距离（px）：让白球压住填充末端，避免球和填充看起来分开
const FILL_OVERLAP = 3

// 轨道内联样式：控制填充裁剪宽度、滑块位置
const trackStyle = computed(() => {
  // 填充右端 = 滑块圆心再往右 FILL_OVERLAP；换算成 clip-path 从右侧裁掉的宽度
  const clipRight = `calc(${((1 - ratio.value) * 100).toFixed(2)}% + ${(27 * ratio.value - 13.5 - FILL_OVERLAP).toFixed(2)}px)`
  // 滑块左边位置：随比例从 3px 移动到右侧 3px（左右留白对称）
  const thumbLeft = `calc(${(ratio.value * 100).toFixed(2)}% + ${(3 - 27 * ratio.value).toFixed(2)}px)`
  // 通过 CSS 变量交给样式使用
  return {
    '--clip-right': clipRight,
    '--thumb-left': thumbLeft
  } as Record<string, string>
})

// 每个刻度点的水平位置：对齐滑块圆心（3px 边距 + 10.5px 半滑块 = 13.5px）
const tickStyles = computed(() =>
  levels.map((_, levelIndex) => {
    // 档位比例
    const r = levels.length <= 1 ? 0 : levelIndex / (levels.length - 1)
    // 和标签同样的圆心插值公式
    return { left: `calc(${(r * 100).toFixed(2)}% + ${(13.5 - 27 * r).toFixed(2)}px)` }
  })
)

// 四档文字标签的水平位置：对齐滑块圆心的移动轨迹
const labelStyles = computed(() =>
  levels.map((_, levelIndex) => {
    // 档位比例
    const r = levels.length <= 1 ? 0 : levelIndex / (levels.length - 1)
    // 圆心从 13.5px 移动到右侧 13.5px 处（留白 3px + 滑块半个宽度 10.5px）
    return { left: `calc(${(r * 100).toFixed(2)}% + ${(13.5 - 27 * r).toFixed(2)}px)` }
  })
)

// 最高档展示的星光点，位置固定避免每次渲染乱跳
const sparkles = [
  { id: 1, style: { left: '8%', top: '30%', width: '2px', height: '2px', animationDelay: '0s' } },
  { id: 2, style: { left: '16%', top: '62%', width: '3px', height: '3px', animationDelay: '0.35s' } },
  { id: 3, style: { left: '24%', top: '24%', width: '2px', height: '2px', animationDelay: '0.7s' } },
  { id: 4, style: { left: '33%', top: '55%', width: '2px', height: '2px', animationDelay: '0.2s' } },
  { id: 5, style: { left: '42%', top: '34%', width: '3px', height: '3px', animationDelay: '0.55s' } },
  { id: 6, style: { left: '50%', top: '66%', width: '2px', height: '2px', animationDelay: '0.9s' } },
  { id: 7, style: { left: '58%', top: '26%', width: '2px', height: '2px', animationDelay: '0.1s' } },
  { id: 8, style: { left: '66%', top: '58%', width: '3px', height: '3px', animationDelay: '0.45s' } },
  { id: 9, style: { left: '74%', top: '32%', width: '2px', height: '2px', animationDelay: '0.8s' } },
  { id: 10, style: { left: '82%', top: '64%', width: '2px', height: '2px', animationDelay: '0.25s' } },
  { id: 11, style: { left: '90%', top: '38%', width: '3px', height: '3px', animationDelay: '0.6s' } },
  { id: 12, style: { left: '95%', top: '60%', width: '2px', height: '2px', animationDelay: '0.95s' } }
]

// 把新档位通知父组件
function emitValue(value: ReasoningEffort): void {
  // 禁用时不响应
  if (props.disabled) return
  // 值没变就不重复派发
  if (value === props.modelValue) return
  // 派发更新事件
  emit('update:modelValue', value)
}

// 根据鼠标或手指的横坐标算出最近档位
function setFromClientX(clientX: number): void {
  // 拿到轨道元素
  const track = trackRef.value
  // 元素不存在直接返回
  if (!track) return
  // 读取轨道位置和宽度
  const rect = track.getBoundingClientRect()
  // 宽度异常时直接返回
  if (rect.width <= 0) return
  // 把横坐标限制在轨道内并换算成 0 到 1
  const rawRatio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
  // 四舍五入到最近的档位下标
  const nextIndex = Math.round(rawRatio * (levels.length - 1))
  // 取出对应档位并通知父组件
  emitValue(levels[nextIndex].value)
}

// 按下开始拖动
function onPointerDown(event: PointerEvent): void {
  // 禁用时忽略
  if (props.disabled) return
  // 标记正在拖动
  dragging.value = true
  // 捕获指针，拖出轨道也能继续收到事件
  try {
    // 捕获当前指针
    trackRef.value?.setPointerCapture(event.pointerId)
  } catch {
    // 某些环境不支持捕获时忽略
  }
  // 立即更新到按下位置
  setFromClientX(event.clientX)
}

// 拖动过程中持续更新
function onPointerMove(event: PointerEvent): void {
  // 没在拖动就忽略
  if (!dragging.value) return
  // 按当前位置更新档位
  setFromClientX(event.clientX)
}

// 松开结束拖动
function onPointerUp(event: PointerEvent): void {
  // 没在拖动就忽略
  if (!dragging.value) return
  // 结束拖动状态
  dragging.value = false
  // 释放指针捕获
  try {
    // 释放当前指针
    trackRef.value?.releasePointerCapture(event.pointerId)
  } catch {
    // 已释放时忽略
  }
}

// 键盘操作：左右键逐档切换，Home / End 跳两端
function onKeydown(event: KeyboardEvent): void {
  // 禁用时忽略
  if (props.disabled) return
  // 上一档或下一档下标
  let nextIndex = index.value
  // 向左或向下减一档
  if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') nextIndex -= 1
  // 向右或向上加一档
  else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') nextIndex += 1
  // Home 跳到最低档
  else if (event.key === 'Home') nextIndex = 0
  // End 跳到最高档
  else if (event.key === 'End') nextIndex = levels.length - 1
  // 其他按键不处理
  else return
  // 阻止页面滚动
  event.preventDefault()
  // 限制在合法范围
  nextIndex = Math.min(levels.length - 1, Math.max(0, nextIndex))
  // 通知父组件
  emitValue(levels[nextIndex].value)
}
</script>

<style scoped>
.effort-slider {
  width: 100%;
  user-select: none;
}

/* 滑轨外壳 */
.slider-track {
  position: relative;
  height: 27px;
  border-radius: 999px;
  background: #e8eaf0;
  cursor: pointer;
  touch-action: none;
  outline: none;
  transition: box-shadow 0.2s ease, background 0.2s ease;
}

/* 深色主题轨道底色 */
:root[data-theme='dark'] .slider-track {
  background: #26272f;
}

/* 键盘聚焦时的外圈提示 */
.slider-track:focus-visible {
  box-shadow: 0 0 0 2px var(--panel-bg), 0 0 0 4px rgba(43, 108, 255, 0.45);
}

/* 禁用状态 */
.slider-track.is-disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

/* 渐变填充层：整条轨道铺蓝→紫渐变，再按档位裁剪宽度 */
.slider-fill {
  position: absolute;
  inset: 0;
  border-radius: 999px;
  background: linear-gradient(90deg, #2b6cff 0%, #4b6dff 32%, #806cff 64%, #b06dff 100%);
  clip-path: inset(0 var(--clip-right) 0 0 round 999px);
  transition: clip-path 0.16s cubic-bezier(0.2, 0.8, 0.2, 1), background 0.2s ease, box-shadow 0.2s ease;
}

/* 最高档加强紫色，并加一圈紫光 */
.slider-track.is-max .slider-fill {
  background: linear-gradient(90deg, #2b4cc2 0%, #6f5dff 40%, #ac72ff 72%, #9273f8 100%);
  box-shadow: 0 0 18px rgba(172, 114, 255, 0.55);
}

/* 档位刻度点 */
.slider-tick {
  position: absolute;
  top: 50%;
  width: 4px;
  height: 4px;
  margin-top: -2px;
  margin-left: -2px;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.16);
  z-index: 1;
  transition: background 0.15s ease;
}

/* 已到达的刻度点用半透明白点 */
.slider-tick.passed {
  background: rgba(255, 255, 255, 0.58);
}

/* 白色圆形滑块 */
.slider-thumb {
  position: absolute;
  top: 3px;
  left: var(--thumb-left);
  width: 21px;
  height: 21px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.18), 0 0 0 1px rgba(0, 0, 0, 0.04);
  z-index: 3;
  transition: left 0.16s cubic-bezier(0.2, 0.8, 0.2, 1), box-shadow 0.2s ease, transform 0.12s ease;
  pointer-events: none;
}

/* 拖动时滑块略微放大 */
.slider-track.is-dragging .slider-thumb {
  transform: scale(1.06);
}

/* 最高档滑块带一点紫光 */
.slider-track.is-max .slider-thumb {
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.2), 0 0 0 3px rgba(176, 109, 255, 0.22);
}

/* 最高档星光点 */
.slider-sparkle {
  position: absolute;
  border-radius: 50%;
  background: #ffffff;
  opacity: 0;
  z-index: 2;
  pointer-events: none;
  animation: sparkle-twinkle 1.8s ease-in-out infinite;
}

/* 星光闪烁动画 */
@keyframes sparkle-twinkle {
  0%,
  100% {
    opacity: 0;
    transform: scale(0.5);
  }
  50% {
    opacity: 0.95;
    transform: scale(1);
  }
}

/* 档位文字标签行 */
.slider-labels {
  position: relative;
  height: 21px;
  margin-top: 3px;
}

/* 单个标签按钮，绝对定位到对应滑块圆心下方 */
.slider-label {
  position: absolute;
  top: 0;
  transform: translateX(-50%);
  padding: 2px 4px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text-muted);
  font-size: 11.5px;
  white-space: nowrap;
  cursor: pointer;
  transition: color 0.15s ease;
}

.slider-label:hover:not(:disabled) {
  color: var(--text-secondary);
}

/* 当前档位文字变蓝 */
.slider-label.active {
  color: #2563eb;
  font-weight: 600;
}

/* 最高档文字变紫 */
.slider-label.active.max {
  color: #9b5cff;
}

/* 禁用时不能点 */
.slider-label:disabled {
  cursor: not-allowed;
}

/* 尊重系统「减少动态效果」设置 */
@media (prefers-reduced-motion: reduce) {
  .slider-fill,
  .slider-thumb,
  .slider-label {
    transition: none;
  }
  .slider-sparkle {
    animation: none;
    opacity: 0.8;
  }
}
</style>