import { createRouter, createWebHashHistory } from 'vue-router'
import AppLayout from '../layouts/AppLayout.vue'

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: '/',
      component: AppLayout,
      redirect: '/chat',
      children: [
        // 新对话首页就是默认落地页
        {
          path: 'chat',
          name: 'chat',
          component: () => import('../views/chat/ChatView.vue'),
          meta: { title: '新对话' }
        },
        // 智能体配置页
        {
          path: 'agents',
          name: 'agents',
          component: () => import('../views/agents/AgentsView.vue'),
          meta: { title: '智能体' }
        },
        // 定时任务页（原占位「任务」页替换为真正的后台定时任务管理）
        {
          path: 'tasks',
          name: 'tasks',
          component: () => import('../views/tasks/TasksView.vue'),
          meta: { title: '定时任务' }
        },
        // 插件与技能市场页
        {
          path: 'market',
          name: 'market',
          component: () => import('../views/market/MarketView.vue'),
          meta: { title: '插件与技能' }
        },
        // 阶段 46：员工培训中心（学习/考试/陪练/任务/知识检索测试台/报告质检）
        {
          path: 'training',
          name: 'training',
          component: () => import('../views/training/TrainingView.vue'),
          props: { mode: 'learn' },
          meta: { title: '培训中心' }
        },
        // 阶段 57：培训管理端（仅管理员/审核员可见，页面内再校验权限）
        {
          path: 'training-manage',
          name: 'training-manage',
          component: () => import('../views/training/TrainingManageView.vue'),
          meta: { title: '培训管理' }
        },
        // 阶段 57：资料库（企业知识库 + 平台公共库）
        {
          path: 'library',
          name: 'library',
          component: () => import('../views/library/LibraryView.vue'),
          meta: { title: '资料库' }
        },
        // 管理员云端模型配置页（侧栏仅管理员可见，页面内再做权限提示）
        {
          path: 'admin',
          name: 'admin',
          component: () => import('../views/admin/AdminView.vue'),
          meta: { title: '云端模型' }
        },
        // 已移除的垂直业务页面或旧书签统一回到新对话首页
        {
          path: ':pathMatch(.*)*',
          redirect: '/chat'
        }
      ]
    }
  ]
})

export default router