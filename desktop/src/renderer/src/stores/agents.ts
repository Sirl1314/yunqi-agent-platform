/**
 * 自定义智能体状态仓库（阶段 13）：
 * 智能体管理页与聊天页共用同一份数据，新建/编辑/删除后两边立即同步。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import type { AgentConfigInput, AgentConfigView } from '@shared/models'

export const useAgentsStore = defineStore('agents', () => {
  // 当前账号的自定义智能体列表（仅本机自建，供智能体管理页展示与编辑）
  const list = ref<AgentConfigView[]>([])
  // 阶段 27 修复：官方智能体只读运行副本（source = official），供聊天页解析当前智能体条带与绑定模型
  const officialList = ref<AgentConfigView[]>([])
  // 是否正在加载
  const loading = ref(false)
  // 是否已经加载过一次
  const loaded = ref(false)
  // 最近一次错误提示
  const error = ref('')

  // 按 ID 快速查找（合并自定义与官方只读配置，聊天页显示会话绑定智能体与模型同步共用同一份数据源）
  const byId = computed(() => {
    // 先放官方只读副本，再放自定义列表，保证同名 ID 时以自定义为准
    const merged = new Map<string, AgentConfigView>()
    // 写入官方只读配置
    for (const item of officialList.value) merged.set(item.id, item)
    // 写入自定义智能体（覆盖同名项）
    for (const item of list.value) merged.set(item.id, item)
    // 返回合并结果
    return merged
  })

  /** 从主进程拉取当前账号的智能体列表。 */
  async function load(force = false): Promise<void> {
    // 已加载且非强制刷新时直接复用
    if (loaded.value && !force) return
    // 标记加载中
    loading.value = true
    // 清掉旧错误
    error.value = ''
    try {
      // 调主进程列表接口（入口鉴权 + 租户/用户隔离）
      const result = await window.api.agents.list()
      // 失败记录可读提示
      if (!result?.ok) {
        error.value = result?.message || '读取智能体失败'
        return
      }
      // 写入共享自定义列表
      list.value = result.agents
      // 写入官方只读副本列表（老主进程未返回该字段时按空数组兜底）
      officialList.value = result.officialAgents || []
      // 标记已加载
      loaded.value = true
    } catch (err) {
      // IPC 异常转可读提示
      error.value = err instanceof Error ? err.message : '读取智能体失败'
    } finally {
      // 结束加载态
      loading.value = false
    }
  }

  /** 新建或更新智能体，成功后刷新共享列表并返回保存结果。 */
  async function save(input: AgentConfigInput): Promise<{ ok: boolean; message?: string; agent?: AgentConfigView }> {
    // 调主进程保存
    const result = await window.api.agents.save(input)
    // 失败直接返回原因
    if (!result?.ok) return { ok: false, message: result?.message || '保存智能体失败' }
    // 保存成功后强制刷新列表，保证管理页与聊天页一致
    await load(true)
    // 返回保存结果
    return { ok: true, agent: result.agent }
  }

  /** 删除智能体，成功后刷新列表（绑定该智能体的会话由主进程解绑）。 */
  async function remove(id: string): Promise<{ ok: boolean; message?: string }> {
    // 调主进程删除
    const result = await window.api.agents.remove(id)
    // 失败返回原因
    if (!result?.ok) return { ok: false, message: result?.message || '删除智能体失败' }
    // 删除成功后刷新列表
    await load(true)
    // 返回成功
    return { ok: true }
  }

  /** 换账号或登出时清空状态，防止串号展示。 */
  function reset(): void {
    // 清空自定义列表
    list.value = []
    // 清空官方只读副本列表
    officialList.value = []
    // 重置加载标记
    loaded.value = false
    // 清空错误
    error.value = ''
  }

  return { list, officialList, loading, loaded, error, byId, load, save, remove, reset }
})