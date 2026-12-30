<template>
  <!-- 定时任务页：主页侧栏入口，替代原「任务」占位页；数据与后台调度服务、本地 SQLite 共用同一份 -->
  <PageContainer>
    <!-- 页头：定时任务标题 -->
    <header class="tasks-head">
      <h1>定时任务</h1>
    </header>
    <!-- 定时任务管理组件：新建/编辑/启停/立即运行/运行历史全部在这里完成 -->
    <ScheduledTasksManager />
  </PageContainer>
</template>

<script setup lang="ts">
// 统一页面容器：复用全局页面宽度与响应式留白规范
import PageContainer from '../../components/layout/PageContainer.vue'
// 定时任务管理组件：从设置弹窗迁移到主页后只保留这一处入口
import ScheduledTasksManager from '../../components/tasks/ScheduledTasksManager.vue'
</script>

<style scoped>
/* 定时任务页的页面容器与响应式留白统一由 PageContainer 和全局设计变量负责 */

/* 页头：标题与下方任务工具栏留出间距 */
.tasks-head {
  /* 与下方任务工具栏保持统一间距 */
  margin-bottom: 18px;
}

/* 页标题：与智能体页标题字号字重一致 */
.tasks-head h1 {
  margin: 0;
  font-size: 22px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
</style>