<template>
  <!-- 统一页面容器：所有路由页面共享同一内容最大宽度与响应式留白 -->
  <div class="page-container" :class="{ embedded: props.embedded }">
    <!-- 内容内层：通过全局设计变量控制宽度与 padding，避免页面各自硬编码 -->
    <div class="page-container-inner">
      <!-- 页面实际内容 -->
      <slot />
    </div>
  </div>
</template>

<script setup lang="ts">
// 组件入参：embedded 用于设置弹窗内嵌场景，跳过页面级滚动和宽度限制
const props = withDefaults(
  defineProps<{
    // 是否以嵌入模式渲染（如设置弹窗中的插件与技能页）
    embedded?: boolean
  }>(),
  {
    // 默认按普通路由页面渲染
    embedded: false
  }
)
</script>

<style scoped>
/* 页面根容器：占满路由内容区并独立纵向滚动，保持现有各页面滚动行为一致 */
.page-container {
  /* 撑满父级内容区高度，让内部列表可以独立滚动 */
  height: 100%;
  /* 纵向超出时在页面内滚动 */
  overflow-y: auto;
  /* 与主面板一致的背景色 */
  background: var(--panel-bg);
}

/* 页面内容内层：统一宽度规范与响应式左右留白 */
.page-container-inner {
  /* 占满可用宽度，窄窗口下自然收缩 */
  width: 100%;
  /* 宽屏下统一封顶到全局页面容器最大宽度 */
  max-width: var(--page-container-max-width);
  /* 水平居中，宽屏两侧留出对称空白 */
  margin: 0 auto;
  /* 统一页面上下留白和左右响应式留白 */
  padding: var(--page-padding-top) var(--page-padding-x) var(--page-padding-bottom);
}

/* 嵌入模式：去掉页面级滚动、背景和额外宽度限制，交给父容器控制 */
.page-container.embedded {
  /* 高度随内容自然撑开 */
  height: auto;
  /* 不产生独立滚动条，由设置弹窗统一滚动 */
  overflow: visible;
  /* 背景透明，避免遮挡父容器背景 */
  background: transparent;
}

/* 嵌入模式的内层：铺满父容器并去掉页面级 padding */
.page-container.embedded .page-container-inner {
  /* 不限制最大宽度，跟随弹窗内容区宽度 */
  max-width: none;
  /* 去掉页面级留白，由弹窗自身控制边距 */
  padding: 0;
}
</style>