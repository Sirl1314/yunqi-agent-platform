<template>
  <!-- 占位页统一复用全局页面容器，保持所有路由页面宽度与留白一致 -->
  <PageContainer>
    <section class="page">
      <div class="hero">
        <div>
          <div class="eyebrow">{{ stage }}</div>
          <h1>{{ title }}</h1>
          <p>{{ description }}</p>
        </div>
        <span class="badge">骨架已建</span>
      </div>

      <div class="grid">
        <article v-for="(item, index) in bullets" :key="index" class="card">
          <div class="index">{{ String(index + 1).padStart(2, '0') }}</div>
          <div class="text">{{ item }}</div>
        </article>
      </div>

      <div class="note">
        页面结构已建，业务逻辑按《企业级产品架构与任务拆解》分阶段接入。
      </div>
    </section>
  </PageContainer>
</template>

<script setup lang="ts">
// 统一页面容器：复用全局页面宽度与响应式留白规范
import PageContainer from '../layout/PageContainer.vue'

defineProps<{
  title: string
  description: string
  stage: string
  bullets: string[]
}>()
</script>

<style scoped>
/* 占位页容器宽度和留白由全局 PageContainer 统一控制 */
.page {
  /* 铺满全局页面容器内层宽度 */
  width: 100%;
}

.hero {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 24px;
  padding: 22px 24px;
  border-radius: var(--radius-lg);
  background: var(--bg-surface);
  border: 1px solid var(--border);
}

.eyebrow {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-muted);
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

h1 {
  margin: 8px 0 8px;
  font-size: 22px;
  font-weight: 500;
  color: var(--text-primary);
}

p {
  margin: 0;
  color: var(--text-secondary);
  line-height: 1.7;
  font-size: 13.5px;
}

.badge {
  flex-shrink: 0;
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 500;
}

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 12px;
  margin-top: 16px;
}

.card {
  display: flex;
  gap: 12px;
  padding: 16px 18px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
}

.index {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-muted);
  font-family: var(--font-mono);
  padding-top: 1px;
}

.text {
  font-size: 13.5px;
  color: var(--text-secondary);
  line-height: 1.6;
}

.note {
  margin-top: 16px;
  padding: 13px 16px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  color: var(--text-muted);
  font-size: 12.5px;
  line-height: 1.6;
}
</style>
