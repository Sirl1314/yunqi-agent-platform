<template>
  <div class="admin-shell">
    <aside class="admin-nav">
      <!-- 运营后台品牌区：左侧图标 + 右侧标题，统一使用云栖品牌图标 -->
      <div class="admin-title">
        <!-- 云栖品牌图标：与桌面端、页签图标使用同一份资源 -->
        <img class="admin-logo" :src="brandIconUrl" width="24" height="24" alt="云栖" />
        <!-- 运营后台名称文字 -->
        <span>云栖 · 运营后台</span>
      </div>
      <div class="admin-sub">平台运营 / 租户 / 市场审核 / 模型渠道 / 用量</div>
    </aside>
    <main class="admin-main">
      <h1>运营后台骨架</h1>
      <p>阶段 9-11 接入真实管理接口。当前先占位，与桌面端共用后端 API。</p>
    </main>
  </div>
</template>

<script setup lang="ts">
// 阶段 9-11：租户管理、套餐、MCP/Skill 审核、模型渠道、用量看板。
// 引入云栖品牌图标静态资源，Vite 会输出为可访问的资源地址
import brandIconUrl from './assets/brand-icon.svg'
</script>

<style scoped>
.admin-shell {
  min-height: 100vh;
  display: flex;
  font-family: "Microsoft YaHei", sans-serif;
  background: #f5f7fb;
}

.admin-nav {
  width: 280px;
  padding: 28px 22px;
  background: #0f172a;
  color: #e2e8f0;
}

.admin-title {
  /* 品牌区使用弹性布局，让图标与标题文字垂直居中对齐 */
  display: flex;
  align-items: center;
  /* 图标与文字之间保留 8px 间距 */
  gap: 8px;
  /* 标题字号保持原有视觉层级 */
  font-size: 17px;
  font-weight: 700;
}

.admin-logo {
  /* 去掉图片基线空隙 */
  display: block;
  /* 禁止压缩，保证图标为正方形 */
  flex-shrink: 0;
  /* 圆角与图标自身圆角比例接近 */
  border-radius: 6px;
}

.admin-sub {
  margin-top: 10px;
  font-size: 12px;
  line-height: 1.7;
  color: #94a3b8;
}

.admin-main {
  flex: 1;
  padding: 32px;
}

h1 {
  margin: 0 0 12px;
  font-size: 22px;
}

p {
  color: #64748b;
  font-size: 14px;
}
</style>