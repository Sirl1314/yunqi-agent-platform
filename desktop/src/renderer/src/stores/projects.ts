/**
 * 项目状态仓库：左侧栏「项目」分组与聊天页底部项目/会话选择器共用同一份项目数据。
 * 数据来自主进程 projects:* IPC（按登录账号隔离）；新建、编辑、删除或会话变化后统一刷新，保证多处展示一致。
 */
import { ref } from 'vue'
import { defineStore } from 'pinia'
import type { ProjectView } from '@shared/models'

export const useProjectsStore = defineStore('projects', () => {
  // 当前账号的项目列表（按更新时间倒序，带会话数量）
  const list = ref<ProjectView[]>([])
  // 是否已成功拉取过一次项目列表（避免重复请求）
  const loaded = ref(false)
  // 创建项目弹窗请求计数：底部项目选择器点「新建项目」时自增，由 AppLayout 监听打开弹窗
  const createRequestToken = ref(0)

  /** 从主进程拉取当前账号项目列表；失败保留旧列表，不伪造数据。 */
  async function load(): Promise<void> {
    // 调主进程项目列表接口（主进程按登录账号过滤租户与用户）
    const result = await window.api.projects.list()
    // 成功就整体替换列表并标记已加载
    if (result?.ok) {
      // 整体替换，保证与数据库一致
      list.value = result.projects
      // 记录已加载过
      loaded.value = true
    }
  }

  /** 请求打开全局「创建项目」弹窗（弹窗由 AppLayout 统一承载，侧栏与聊天页共用）。 */
  function requestCreate(): void {
    // 自增计数触发监听方打开弹窗
    createRequestToken.value += 1
  }

  /** 换账号或登出时清空全部状态，防止串号展示。 */
  function reset(): void {
    // 清空项目列表
    list.value = []
    // 重置已加载标记，下次登录重新拉取
    loaded.value = false
  }

  return {
    list,
    loaded,
    createRequestToken,
    load,
    requestCreate,
    reset
  }
})