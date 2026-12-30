<template>
  <div class="message-list">
    <slot />
  </div>
</template>

<script setup lang="ts">
// 阶段 4 实现：消息列表、流式文本、Markdown 渲染、引用来源。
</script>

<style scoped>
.message-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
</style>