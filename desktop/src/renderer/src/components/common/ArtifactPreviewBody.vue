<template>
  <div class="apb-root">
    <!-- 阶段 23：HTML / Markdown 提供渲染预览与源码双视图，默认展示渲染结果 -->
    <div v-if="isHtml || isMarkdown" class="apb-switch-row">
      <!-- HTML 预览缩放工具条：默认适应宽度，支持手动缩小/放大与恢复 100% -->
      <div v-if="isHtml && viewMode === 'preview'" class="apb-zoom" role="group" aria-label="HTML 预览缩放">
        <!-- 适应宽度开关：大尺寸固定海报按面板宽度等比缩小，避免右侧被裁切 -->
        <button
          type="button"
          class="apb-zoom-btn apb-zoom-fit"
          :class="{ active: fitWidth }"
          title="适应宽度"
          @click="enableFitWidth"
        >
          适应宽度
        </button>
        <!-- 手动缩小一档 -->
        <button type="button" class="apb-zoom-btn" title="缩小" aria-label="缩小" @click="stepZoom(-1)">−</button>
        <!-- 当前缩放百分比：点击恢复 100% -->
        <button
          type="button"
          class="apb-zoom-value"
          :title="`当前缩放 ${zoomLabel}，点击恢复 100%`"
          @click="resetZoomTo100"
        >
          {{ zoomLabel }}
        </button>
        <!-- 手动放大一档 -->
        <button type="button" class="apb-zoom-btn" title="放大" aria-label="放大" @click="stepZoom(1)">+</button>
      </div>
      <!-- 未处于 HTML 预览模式时保留占位，让预览/源码切换始终靠右 -->
      <span v-else class="apb-switch-spacer" />
      <div class="apb-switch" role="tablist" :aria-label="isHtml ? 'HTML 预览方式' : 'Markdown 预览方式'">
        <button
          type="button"
          class="apb-switch-btn"
          :class="{ active: viewMode === 'preview' }"
          @click="viewMode = 'preview'"
        >
          预览
        </button>
        <button
          type="button"
          class="apb-switch-btn"
          :class="{ active: viewMode === 'source' }"
          @click="viewMode = 'source'"
        >
          源码
        </button>
      </div>
    </div>

    <!-- 编码异常/自动修复提示：如实告知用户当前预览内容是否经过自动还原或可能显示异常 -->
    <div v-if="artifact?.previewNotice" class="apb-notice">{{ artifact.previewNotice }}</div>

    <!-- 加载中 -->
    <div v-if="loading" class="apb-empty">正在读取预览…</div>
    <!-- 读取失败 -->
    <div v-else-if="error" class="apb-empty">{{ error }}</div>
    <!-- 未选择文件 -->
    <div v-else-if="!artifact" class="apb-empty">选择左侧文件查看预览</div>
    <!-- 图片 -->
    <img
      v-else-if="artifact.previewKind === 'image'"
      class="apb-image"
      :src="artifact.dataUrl"
      :alt="fileName"
    />
    <!-- PDF -->
    <iframe
      v-else-if="artifact.previewKind === 'pdf'"
      class="apb-frame"
      :src="artifact.dataUrl"
      title="PDF 预览"
    />
    <!-- HTML：源码视图 -->
    <pre v-else-if="isHtml && viewMode === 'source'" class="apb-code">{{ artifact.content }}</pre>
    <!-- HTML：渲染视图（独立自定义协议 + 沙箱 iframe，脚本/样式/相对资源正常工作） -->
    <div v-else-if="isHtml" ref="htmlViewportRef" class="apb-html-viewport">
      <!-- 舞台尺寸固定为缩放后的视觉尺寸，保证外层滚动区域与页面真实大小一致 -->
      <div class="apb-html-stage" :style="htmlStageStyle">
        <!-- iframe 使用逻辑尺寸 + CSS transform 缩放，实现浏览器式缩放与固定宽度页面自适应 -->
        <iframe
          :key="artifact.previewUrl || 'html'"
          ref="htmlFrameRef"
          class="apb-html-frame"
          :style="htmlFrameStyle"
          :src="artifact.previewUrl"
          :sandbox="HTML_IFRAME_SANDBOX"
          referrerpolicy="no-referrer"
          :title="`${fileName} 渲染预览`"
          @load="onHtmlFrameLoad"
        />
      </div>
    </div>
    <!-- Markdown：源码视图 -->
    <pre v-else-if="isMarkdown && viewMode === 'source'" class="apb-code">{{ artifact.content }}</pre>
    <!-- Markdown：安全渲染视图（关闭原始 HTML 透传）；阶段 38：点击委托处理复制/图表切换 -->
    <div
      v-else-if="isMarkdown"
      ref="markdownRef"
      class="apb-markdown markdown-body"
      v-html="renderMarkdown(artifact.content || '')"
      @click="onMarkdownClick"
    />
    <!-- 普通文本 / Office 提取文本 -->
    <pre v-else-if="artifact.previewKind === 'text' || artifact.previewKind === 'office'" class="apb-code">{{ artifact.content }}</pre>
    <!-- 其他不支持的类型 -->
    <div v-else class="apb-empty">{{ artifact.message || '该格式暂不支持应用内预览' }}</div>

    <!-- 截断提示：HTML 预览走完整文件协议，只有源码视图可能截断；其他文本类型统一提示 -->
    <p v-if="showTruncatedHint" class="apb-truncated">内容较长，仅展示前段内容；完整内容请导出或在文件夹中查看。</p>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ArtifactReadResult } from '@shared/models'
import { renderMarkdown } from '../../utils/markdown'
// 阶段 38：Markdown 渲染视图内复制/切换按钮事件委托
import { handleMarkdownActionClick } from '../../utils/markdownActions'
// 阶段 38：Markdown 渲染视图内 Mermaid 图表懒渲染
import { renderMermaidIn } from '../../utils/mermaidRender'

/**
 * HTML 预览 iframe 沙箱权限：
 * - 允许脚本/表单/弹窗/下载，保证交互式 HTML 产物可正常使用；
 * - 故意不授予 allow-same-origin：iframe 处于唯一不透明源，拿不到父页面 DOM、Cookie、localStorage 或 window.api。
 */
const HTML_IFRAME_SANDBOX = 'allow-scripts allow-forms allow-modals allow-popups allow-downloads'

// 手动缩放的最小档位，避免缩到不可读
const MIN_ZOOM = 0.2
// 手动缩放的最大档位，避免放大到失控
const MAX_ZOOM = 3
// 手动缩放的预设档位序列
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5, 2, 2.5, 3]
// iframe 加载后补发测量请求的延迟序列（毫秒），避免只测一次时桥接脚本尚未就绪
const FIT_MEASURE_RETRY_DELAYS = [0, 160, 450, 900]
// 面板尺寸变化后重新拟合的防抖时间
const FIT_RESIZE_DEBOUNCE_MS = 100
// 自动适应比例变化小于该阈值时不再更新，防止像素级抖动造成循环缩放
const FIT_ZOOM_EPSILON = 0.002

const props = withDefaults(
  defineProps<{
    /** 产物读取结果 */
    artifact: ArtifactReadResult | null
    /** 文件名，用于图片 alt 与 iframe 标题 */
    fileName?: string
    /** 是否正在读取 */
    loading?: boolean
    /** 读取失败提示 */
    error?: string
  }>(),
  {
    fileName: '',
    loading: false,
    error: ''
  }
)

// 当前查看模式：预览 / 源码；切换文件时重置回预览
const viewMode = ref<'preview' | 'source'>('preview')
// 当前 HTML 缩放比例：1 表示 100%
const zoom = ref(1)
// 是否处于自动适应宽度模式
const fitWidth = ref(true)
// HTML 预览视口实时尺寸（CSS 像素）
const viewportSize = ref({ width: 0, height: 0 })
// 桥接脚本上报的 HTML 内容尺寸（逻辑像素），用于支撑按内容高度滚动
const contentSize = ref({ width: 0, height: 0 })
// HTML 预览视口 DOM 引用
const htmlViewportRef = ref<HTMLDivElement | null>(null)
// 阶段 38：Markdown 渲染视图 DOM 引用（用于触发 Mermaid 懒渲染）
const markdownRef = ref<HTMLElement | null>(null)
// HTML iframe DOM 引用，用于校验 postMessage 来源与主动请求测量
const htmlFrameRef = ref<HTMLIFrameElement | null>(null)
// 视口尺寸变化防抖定时器
let viewportResizeTimer: ReturnType<typeof setTimeout> | null = null
// 主动补发测量请求的定时器列表，卸载时统一清理
let measureRetryTimers: ReturnType<typeof setTimeout>[] = []
// 适应宽度应用后复查滚动条是否改变了可用宽高的定时器
let fitCheckTimer: ReturnType<typeof setTimeout> | null = null
// HTML 预览视口尺寸观察器
let viewportObserver: ResizeObserver | null = null

// 是否 HTML 产物
const isHtml = computed(() => props.artifact?.previewKind === 'html')
// 是否 Markdown 产物
const isMarkdown = computed(() => props.artifact?.previewKind === 'markdown')

// 当前缩放百分比文案
const zoomLabel = computed(() => `${Math.round(zoom.value * 100)}%`)

// iframe 逻辑尺寸与缩放变换：逻辑视口 = 面板尺寸 / 缩放比例，内容高于视口时按内容高度展开以便外层滚动
const htmlFrameStyle = computed(() => {
  // 当前面板可用宽高，避免 0 导致非法样式
  const width = Math.max(1, viewportSize.value.width)
  const height = Math.max(1, viewportSize.value.height)
  // 缩放比例兜底到大于 0
  const scale = Math.max(0.01, zoom.value)
  // 逻辑视口反向放大，视觉上缩放到 scale
  const layoutWidth = Math.max(1, width / scale)
  // 内容比逻辑视口更宽（如 100% 手动缩放下的固定宽度海报）时按内容宽度展开，让外层提供横向滚动
  const logicalWidth = contentSize.value.width > layoutWidth + 2 ? contentSize.value.width : layoutWidth
  // 至少铺满面板高度，再根据内容真实高度撑开，保证长海报可纵向滚动到底
  const minLogicalHeight = Math.max(1, height / scale)
  const logicalHeight = Math.max(minLogicalHeight, contentSize.value.height > minLogicalHeight + 2 ? contentSize.value.height : 0)
  // 返回 iframe 内联尺寸与变换
  return {
    width: `${logicalWidth}px`,
    height: `${logicalHeight}px`,
    transform: `scale(${scale})`
  }
})

// 缩放舞台的视觉尺寸：宽高 = 逻辑尺寸 × scale，外层滚动条据此计算可滚动范围
const htmlStageStyle = computed(() => {
  // 缩放比例兜底到大于 0
  const scale = Math.max(0.01, zoom.value)
  // 从 iframe 逻辑尺寸解析出视觉尺寸
  const width = Number.parseFloat(htmlFrameStyle.value.width || '1') * scale
  const height = Number.parseFloat(htmlFrameStyle.value.height || '1') * scale
  // 返回舞台视觉宽高（至少 1px，避免零尺寸元素）
  return {
    width: `${Math.max(1, width)}px`,
    height: `${Math.max(1, height)}px`
  }
})

// 截断提示只在源码 / 纯文本视图中展示（HTML 渲染预览通过协议读取完整文件）
const showTruncatedHint = computed(() => {
  // 无产物或未截断不显示
  if (!props.artifact?.truncated) return false
  // HTML 预览视图已经是完整渲染结果，不提示源码截断
  if (isHtml.value && viewMode.value === 'preview') return false
  // 其余情况展示提示
  return true
})

/** 清理此前排队的所有测量请求定时器。 */
function clearMeasureRetryTimers(): void {
  // 逐个取消尚未触发的定时器
  for (const timer of measureRetryTimers) clearTimeout(timer)
  // 清空定时器列表
  measureRetryTimers = []
  // 取消尚未执行的适应复查定时器
  if (fitCheckTimer) clearTimeout(fitCheckTimer)
  // 清空复查定时器引用
  fitCheckTimer = null
}

/** 向 HTML iframe 内的桥接脚本请求一次尺寸测量。 */
function requestFrameMeasure(): void {
  // iframe 尚未挂载直接返回
  const frame = htmlFrameRef.value
  // 没有 contentWindow 无法通信
  if (!frame?.contentWindow) return
  try {
    // 使用通配目标源，iframe 是 sandbox 不透明源
    frame.contentWindow.postMessage({ source: 'fang-artifact-parent', type: 'measure' }, '*')
  } catch {
    // 通信失败时保持当前缩放，不阻塞预览
  }
}

/**
 * 请求一轮适应宽度测量。
 * - 不使用固定超时锁死：不同机器和页面的 iframe 加载耗时可能超过 1 秒，迟到的尺寸上报仍应生效；
 * - 加载后按多个时间点补发请求，避免桥接脚本刚初始化时漏掉消息。
 * @param resetTo100 是否先回到 100% 重新测量页面自然宽度
 */
function requestFitMeasure(resetTo100 = false): void {
  // 非 HTML 预览或未处于预览模式不需要测量
  if (!isHtml.value || viewMode.value !== 'preview') return
  // 清理上一轮排队中的测量请求
  clearMeasureRetryTimers()
  // 需要重新测量自然宽度时先回到 100%
  if (resetTo100) {
    // 回到 100% 后再测量固定宽度
    zoom.value = 1
    // 清空旧的内容尺寸，等待新页面上报
    contentSize.value = { width: 0, height: 0 }
  }
  // 下一帧等 iframe 属性更新后立即请求一次
  void nextTick(() => {
    // 每个延迟点各请求一次测量，覆盖加载快慢不同的场景
    for (const delay of FIT_MEASURE_RETRY_DELAYS) {
      // 立即发送或延迟补发
      if (delay === 0) requestFrameMeasure()
      // 延迟补发，等桥接脚本完成初始化或字体加载
      else measureRetryTimers.push(setTimeout(() => requestFrameMeasure(), delay))
    }
  })
}

/** 适应比例或内容高度变化后，等布局稳定复查一次滚动条导致的视口宽度变化。 */
function schedulePostFitCheck(): void {
  // 已有复查定时器先取消，只保留最后一次
  if (fitCheckTimer) clearTimeout(fitCheckTimer)
  // 布局完成后延迟复查，避免同步读取到滚动条出现前的宽度
  fitCheckTimer = setTimeout(() => {
    // 清空句柄
    fitCheckTimer = null
    // 非适应宽度模式或视口不存在时不需要复查
    if (!fitWidth.value || !htmlViewportRef.value) return
    // 记录复查前尺寸
    const beforeWidth = viewportSize.value.width
    const beforeHeight = viewportSize.value.height
    // 重新读取可用宽高（含滚动条变化）
    measureViewport()
    // 宽度或高度变化时按新尺寸再拟合一次
    if (
      Math.abs(viewportSize.value.width - beforeWidth) > 0.5 ||
      Math.abs(viewportSize.value.height - beforeHeight) > 0.5
    ) {
      requestFitMeasure(false)
    }
  }, 60)
}

/** 根据桥接脚本上报的内容宽度计算适应宽度比例。 */
function applyFitWidth(contentWidth: number, contentHeight: number): void {
  // 已退出适应宽度模式时忽略桥接上报，避免覆盖用户手动缩放
  if (!fitWidth.value) return
  // 本轮是否发生了尺寸或缩放变化
  let changed = false
  // 先记录页面自然内容宽度，供手动放大或恢复 100% 时展开 iframe 逻辑宽度并启用横向滚动
  if (Number.isFinite(contentWidth) && contentWidth > 0) {
    // 宽度变化超过 1px 才更新状态
    if (Math.abs(contentSize.value.width - contentWidth) > 1) {
      // 同时保留现有高度，只更新宽度
      contentSize.value = { ...contentSize.value, width: contentWidth }
      // 标记发生变化
      changed = true
    }
  }
  // 记录内容真实高度，供高度展开与滚动使用
  if (Number.isFinite(contentHeight) && contentHeight > 0) {
    // 内容高度变化才更新状态，减少无意义重渲染
    if (Math.abs(contentSize.value.height - contentHeight) > 1) {
      // 更新高度
      contentSize.value = { ...contentSize.value, height: contentHeight }
      // 标记发生变化
      changed = true
    }
  }
  // 面板宽度尚未测到有效值则等待下一次上报
  const viewWidth = viewportSize.value.width
  if (!Number.isFinite(contentWidth) || contentWidth <= 0 || viewWidth < 8) return
  // 内容比面板宽时按面板宽度等比缩小，否则保持 100% 不放大
  const nextZoom = contentWidth > viewWidth + 2 ? viewWidth / contentWidth : 1
  // 限制在安全缩放范围内
  const clamped = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, nextZoom))
  // 变化超过阈值才更新，防止像素级抖动触发反复测量
  if (Math.abs(clamped - zoom.value) >= FIT_ZOOM_EPSILON) {
    // 应用新的适应比例
    zoom.value = clamped
    // 标记发生变化
    changed = true
  }
  // 有变化时等布局稳定复查一次滚动条影响
  if (changed) schedulePostFitCheck()
}

/** 处理 iframe 内桥接脚本发来的尺寸上报。 */
function onFrameMessage(event: MessageEvent): void {
  // 只接受当前 HTML iframe 发来的消息
  if (!htmlFrameRef.value?.contentWindow || event.source !== htmlFrameRef.value.contentWindow) return
  // 读取消息体
  const data = event.data as {
    source?: string
    type?: string
    contentWidth?: number
    contentHeight?: number
    scrollHeight?: number
  } | null
  // 消息结构不匹配直接忽略
  if (!data || data.source !== 'fang-artifact-preview' || data.type !== 'meta') return
  // 按内容尺寸计算适应比例并同步内容高度
  applyFitWidth(Number(data.contentWidth), Number(data.contentHeight ?? data.scrollHeight ?? 0))
}

/** HTML iframe 加载完成后按当前模式重新请求测量。 */
function onHtmlFrameLoad(): void {
  // 适应宽度模式：保持当前缩放并请求桥接脚本重新上报（不重置到 100%，避免闪动）
  if (fitWidth.value) {
    // 加载完成后重新拟合
    requestFitMeasure(false)
    return
  }
  // 手动缩放模式只需要上报一次，不改变缩放
  requestFrameMeasure()
}

/** 读取 HTML 预览视口最新尺寸并同步。 */
function measureViewport(): void {
  // 取视口元素
  const el = htmlViewportRef.value
  // 元素未挂载（源码视图/非 HTML）直接结束
  if (!el) return
  // 读取可用内容宽高（clientWidth/clientHeight 不含滚动条，避免出现滚动条后反复拟合）
  const width = el.clientWidth
  const height = el.clientHeight
  // 宽高无效时跳过
  if (width < 1 || height < 1) return
  // 尺寸未发生明显变化则跳过
  if (Math.abs(viewportSize.value.width - width) < 0.5 && Math.abs(viewportSize.value.height - height) < 0.5) return
  // 更新响应式尺寸
  viewportSize.value = { width, height }
}

/** 面板尺寸变化时的处理：适应模式重新拟合，手动模式仅更新逻辑视口。 */
function onViewportResized(): void {
  // 先同步最新宽高
  measureViewport()
  // 非 HTML 预览不处理
  if (!isHtml.value || viewMode.value !== 'preview') return
  // 手动缩放模式不需要重新测量
  if (!fitWidth.value) return
  // 防抖后重新请求一次内容尺寸，按新面板宽度重新拟合
  if (viewportResizeTimer) clearTimeout(viewportResizeTimer)
  viewportResizeTimer = setTimeout(() => {
    // 清空定时器引用
    viewportResizeTimer = null
    // 保持当前缩放请求桥接重新上报（不闪回 100%）
    requestFitMeasure(false)
  }, FIT_RESIZE_DEBOUNCE_MS)
}

/** 监听 HTML 预览视口节点的尺寸变化。 */
function attachViewportObserver(): void {
  // 断开旧的观察器
  viewportObserver?.disconnect()
  // 重置引用
  viewportObserver = null
  // 取最新视口元素
  const el = htmlViewportRef.value
  // 没有元素或环境不支持时结束
  if (!el || typeof ResizeObserver === 'undefined') return
  // 创建观察器并回调尺寸处理
  viewportObserver = new ResizeObserver(() => onViewportResized())
  // 观察视口元素
  viewportObserver.observe(el)
  // 立即同步一次当前尺寸
  onViewportResized()
}

/** 启用适应宽度模式并立即重新拟合。 */
function enableFitWidth(): void {
  // 开启适应宽度
  fitWidth.value = true
  // 先回到 100% 获取页面自然宽度并重新拟合
  requestFitMeasure(true)
}

/** 手动缩放到 100%。 */
function resetZoomTo100(): void {
  // 退出自动适应
  fitWidth.value = false
  // 清掉排队中的测量请求
  clearMeasureRetryTimers()
  // 设置为 100%
  zoom.value = 1
}

/** 手动放大或缩小一档。 */
function stepZoom(direction: 1 | -1): void {
  // 退出自动适应
  fitWidth.value = false
  // 清掉排队中的测量请求
  clearMeasureRetryTimers()
  // 当前缩放值
  const current = zoom.value
  // 查找下一个更大档位
  if (direction > 0) {
    // 找到第一个大于当前值的档位
    const next = ZOOM_STEPS.find((step) => step > current + 0.005) ?? MAX_ZOOM
    // 限制上限并写入
    zoom.value = Math.min(MAX_ZOOM, next)
    return
  }
  // 查找下一个更小档位（倒序）
  const prev = [...ZOOM_STEPS].reverse().find((step) => step < current - 0.005) ?? MIN_ZOOM
  // 限制下限并写入
  zoom.value = Math.max(MIN_ZOOM, prev)
}

// 监听预览视口节点挂载/卸载：加载中先显示占位，加载完成后视口才出现，必须在 ref 就绪时绑定尺寸观察器
watch(
  htmlViewportRef,
  (el) => {
    // 先断开旧观察器，避免切换源码/预览时残留监听
    viewportObserver?.disconnect()
    // 清空观察器引用
    viewportObserver = null
    // 视口未挂载（加载中、源码视图或非 HTML）直接结束
    if (!el) return
    // 绑定新视口并立即同步尺寸
    attachViewportObserver()
    // 适应宽度模式下补发起始测量，保证加载完成后自动缩放生效
    if (isHtml.value && viewMode.value === 'preview' && fitWidth.value) requestFitMeasure(true)
  },
  { flush: 'post' }
)

/** 阶段 38：Markdown 预览区点击委托：处理代码块/表格复制与 Mermaid 源码/图表切换。 */
function onMarkdownClick(event: MouseEvent): void {
  // 统一走共享委托实现，与聊天消息正文行为一致
  void handleMarkdownActionClick(event)
}

/** 阶段 38：在 Markdown 预览模式且内容稳定后触发 Mermaid 图表懒渲染（幂等）。 */
function triggerMarkdownMermaid(): void {
  // 仅 Markdown 预览模式需要渲染图表
  if (!isMarkdown.value || viewMode.value !== 'preview') return
  // 等 v-html 内容更新进 DOM 后再扫描图表块
  void nextTick(() => void renderMermaidIn(markdownRef.value))
}

// 监听产物对象变化：切换文件或刷新内容时回到预览视图并重置缩放
watch(
  () => props.artifact,
  () => {
    // 默认展示渲染预览
    viewMode.value = 'preview'
    // 新文件默认适应宽度
    fitWidth.value = true
    // 重置缩放比例
    zoom.value = 1
    // 重置内容尺寸，等待新页面上报
    contentSize.value = { width: 0, height: 0 }
    // 清理旧定时器
    clearMeasureRetryTimers()
    // 等 DOM 更新后重新绑定观察器并拟合
    void nextTick(() => {
      // 绑定新视口
      attachViewportObserver()
      // HTML 预览则重新测量自然宽度并适应
      if (isHtml.value) requestFitMeasure(true)
      // 阶段 38：Markdown 产物懒渲染其中的 Mermaid 图表
      triggerMarkdownMermaid()
    })
  }
)

// 监听预览/源码切换：源码切回预览时 iframe 重新挂载，需要重新绑定与拟合
watch(viewMode, (mode) => {
  // 等 DOM 更新
  void nextTick(() => {
    // 重建视口观察器
    attachViewportObserver()
    // 预览模式且 HTML 时重新请求测量
    if (mode === 'preview' && isHtml.value) {
      // 适应模式重新拟合，手动模式请求一次上报
      if (fitWidth.value) requestFitMeasure(false)
      else requestFrameMeasure()
    }
    // 阶段 38：切回预览且为 Markdown 时补渲染 Mermaid 图表
    if (mode === 'preview') triggerMarkdownMermaid()
  })
})

onMounted(() => {
  // 监听 iframe 桥接脚本消息
  window.addEventListener('message', onFrameMessage)
  // 监听窗口尺寸变化（最大化、工作台拖拽等）
  window.addEventListener('resize', onViewportResized)
  // 初始化绑定视口观察器
  void nextTick(() => {
    // 绑定观察器
    attachViewportObserver()
    // 如果首屏就是 HTML 预览则开始拟合
    if (isHtml.value && viewMode.value === 'preview') requestFitMeasure(true)
    // 阶段 38：首屏就是 Markdown 预览时渲染其中的 Mermaid 图表
    triggerMarkdownMermaid()
  })
})

onBeforeUnmount(() => {
  // 移除消息监听
  window.removeEventListener('message', onFrameMessage)
  // 移除窗口尺寸监听
  window.removeEventListener('resize', onViewportResized)
  // 断开视口观察器
  viewportObserver?.disconnect()
  // 清空观察器引用
  viewportObserver = null
  // 清理排队中的测量定时器
  clearMeasureRetryTimers()
  // 清理尺寸防抖定时器
  if (viewportResizeTimer) clearTimeout(viewportResizeTimer)
})
</script>

<style scoped>
.apb-root {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  background: #ffffff;
}

.apb-switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border, #e5e7eb);
  background: var(--panel-bg, #fafafa);
  flex-shrink: 0;
}

/* 编码异常/自动修复提示条：与预览/源码切换栏同宽，不参与滚动 */
.apb-notice {
  padding: 6px 10px;
  font-size: 11.5px;
  line-height: 1.5;
  color: #8a5a00;
  background: #fff8e6;
  border-bottom: 1px solid #f3dfae;
  flex-shrink: 0;
}

/* 缩放工具条：紧凑按钮组，和右侧预览/源码切换同一行 */
.apb-zoom {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
}

/* 缩放按钮与适应宽度按钮 */
.apb-zoom-btn {
  height: 24px;
  min-width: 24px;
  padding: 0 6px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary, #5f6672);
  font-size: 12px;
  cursor: pointer;
}

.apb-zoom-btn:hover {
  background: var(--bg-hover, #eef0f2);
  color: var(--text-primary, #1f2329);
}

/* 适应宽度激活态 */
.apb-zoom-fit.active {
  background: var(--bg-hover, #eef0f2);
  color: var(--text-primary, #1f2329);
  font-weight: 600;
}

/* 百分比文字按钮：等宽避免缩放时抖动 */
.apb-zoom-value {
  height: 24px;
  min-width: 44px;
  padding: 0 4px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary, #5f6672);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}

.apb-zoom-value:hover {
  background: var(--bg-hover, #eef0f2);
  color: var(--text-primary, #1f2329);
}

/* 非 HTML 预览时的左侧占位 */
.apb-switch-spacer {
  flex: 1;
}

.apb-switch {
  display: inline-flex;
  padding: 2px;
  border-radius: 8px;
  background: var(--bg-hover, #eef0f2);
  flex-shrink: 0;
}

.apb-switch-btn {
  height: 24px;
  padding: 0 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary, #5f6672);
  font-size: 12px;
  cursor: pointer;
}

.apb-switch-btn.active {
  background: #ffffff;
  color: var(--text-primary, #1f2329);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.12);
}

.apb-empty {
  flex: 1;
  display: grid;
  place-items: center;
  padding: 28px;
  color: var(--text-muted, #8a9099);
  font-size: 13px;
  text-align: center;
}

.apb-image {
  flex: 1;
  min-height: 0;
  width: 100%;
  object-fit: contain;
  background: #f5f6f7;
}

.apb-frame {
  flex: 1;
  width: 100%;
  min-height: 0;
  border: none;
  background: #ffffff;
}

/* HTML 预览视口：外层负责纵向/横向滚动，内部舞台按缩放后的视觉尺寸占位 */
.apb-html-viewport {
  position: relative;
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow: auto;
  background: #eef0f2;
}

/* 缩放舞台：绝对定位的 iframe 不会撑开父级，需要它提供真实可滚动尺寸 */
.apb-html-stage {
  position: relative;
  overflow: hidden;
}

/* HTML iframe 使用逻辑像素尺寸，再由 transform 缩放到视口大小 */
.apb-html-frame {
  position: absolute;
  top: 0;
  left: 0;
  display: block;
  border: none;
  background: #ffffff;
  transform-origin: top left;
}

.apb-code {
  flex: 1;
  min-height: 0;
  margin: 0;
  padding: 16px;
  overflow: auto;
  background: #ffffff;
  color: var(--text-primary, #1f2329);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
}

.apb-markdown {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 16px 20px;
  background: #ffffff;
  color: var(--text-primary, #1f2329);
  font-size: 13.5px;
  line-height: 1.75;
}

.apb-markdown :deep(h1),
.apb-markdown :deep(h2),
.apb-markdown :deep(h3) {
  margin: 0.9em 0 0.45em;
  line-height: 1.35;
}

.apb-markdown :deep(pre) {
  padding: 12px;
  border-radius: 8px;
  overflow: auto;
  background: #1f2329;
  color: #e6e8eb;
}

.apb-markdown :deep(code) {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

.apb-markdown :deep(table) {
  width: 100%;
  border-collapse: collapse;
}

.apb-markdown :deep(th),
.apb-markdown :deep(td) {
  padding: 6px 8px;
  border: 1px solid var(--border, #e5e7eb);
  text-align: left;
}

.apb-markdown :deep(img) {
  max-width: 100%;
}

.apb-truncated {
  margin: 0;
  padding: 8px 14px;
  border-top: 1px solid var(--border, #e5e7eb);
  background: #fff8e6;
  color: #8a5a00;
  font-size: 12px;
  flex-shrink: 0;
}
</style>