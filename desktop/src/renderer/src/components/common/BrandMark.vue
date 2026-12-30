<template>
  <!-- 云栖统一品牌图标：侧栏、登录弹窗、欢迎页共用同一份 SVG 资源 -->
  <img
    class="brand-mark-img"
    :src="brandIconUrl"
    :width="size"
    :height="size"
    alt="云栖"
    draggable="false"
  />
</template>

<script setup lang="ts">
// 引入云栖品牌图标静态资源，Vite 会输出为可访问的资源地址
import brandIconUrl from '../../assets/brand-icon.svg'

// 组件属性：只暴露尺寸，默认 24px，由各展示位置按视觉层级传入
withDefaults(defineProps<{ size?: number }>(), { size: 24 })
</script>

<style scoped>
.brand-mark-img {
  /* 去掉图片基线空隙，避免图标与文字对齐时出现偏移 */
  display: block;
  /* 作为 flex 子项时禁止被压缩，保证图标始终为正方形 */
  flex-shrink: 0;
  /* 按给定尺寸完整显示图标，不裁切也不拉伸变形 */
  object-fit: contain;
  /* 禁止用户选中图标，保持品牌标识的纯展示属性 */
  user-select: none;
}
</style>