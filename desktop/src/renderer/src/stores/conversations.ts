/**
 * 会话状态仓库：侧栏会话列表、当前会话、搜索与重命名统一由这里持有。
 * AppLayout（左侧面板）与 ChatView（右侧对话区）共用同一份数据，避免两处各自查库造成不一致。
 */
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import type { ConversationView } from '@shared/models'
// 删除会话后同步刷新项目会话计数，保证侧栏项目分组与底部选择器一致
import { useProjectsStore } from './projects'
// 全局自定义确认弹窗
import { askConfirm } from '../composables/confirm'

export const useConversationsStore = defineStore('conversations', () => {
  // 当前账号的会话列表
  const list = ref<ConversationView[]>([])
  // 当前打开的会话 ID，空串表示新对话
  const currentId = ref('')
  // 新对话草稿所属项目 ID：空串表示普通新对话，非空表示项目下新建（首条消息发送时绑定）
  const draftProjectId = ref('')
  // 新对话草稿绑定的自定义智能体 ID：空串表示默认通用智能体（首条消息发送时绑定到会话）
  const pendingAgentId = ref('')
  // 搜索关键词
  const query = ref('')
  // 正在重命名的会话 ID
  const editingId = ref('')
  // 重命名输入框内容
  const editingTitle = ref('')
  // 新对话计数：每次新建自增，通知 ChatView 清空右侧视图
  const newChatToken = ref(0)
  // 搜索输入防抖定时器
  let searchTimer: ReturnType<typeof setTimeout> | null = null

  // 当前会话摘要（顶栏标题与会话列表同源）
  const current = computed(() => list.value.find((item) => item.id === currentId.value) ?? null)

  /** 从本地 SQLite 拉取当前账号会话列表（主进程鉴权并做账号隔离）。 */
  async function load(nextQuery = query.value): Promise<void> {
    // 调主进程列表接口
    const result = await window.api.localdb.listConversations({ query: nextQuery })
    // 成功就更新列表
    if (result?.ok) list.value = result.conversations
  }

  /** 搜索输入防抖 200ms 后查询。 */
  function scheduleSearch(): void {
    // 清掉上一次定时器
    if (searchTimer) clearTimeout(searchTimer)
    // 延迟查询
    searchTimer = setTimeout(() => {
      void load()
    }, 200)
  }

  /** 回到新对话：清空当前会话 ID 并通知聊天区清屏；projectId 表示项目下新建，agentId 表示用指定智能体开始新对话。 */
  function startNew(projectId = '', agentId = ''): void {
    // 记录草稿绑定的智能体（空串为默认智能体）
    pendingAgentId.value = agentId
    // 退出重命名状态
    editingId.value = ''
    // 当前会话置空
    currentId.value = ''
    // 记录草稿所属项目（空串为普通会话）
    draftProjectId.value = projectId
    // 通知聊天区清空
    newChatToken.value += 1
  }

  /** 打开某个会话（只改当前 ID，ChatView 监听后加载消息）。 */
  function open(id: string): void {
    // 正在重命名时不切换
    if (editingId.value) return
    // 打开真实会话后清掉新对话草稿的项目与智能体上下文
    draftProjectId.value = ''
    pendingAgentId.value = ''
    // 设为当前会话，相同会话不重复触发
    if (currentId.value !== id) currentId.value = id
  }

  /** 进入重命名状态。 */
  function startRename(conversation: ConversationView): void {
    // 记录编辑目标
    editingId.value = conversation.id
    // 回填原标题
    editingTitle.value = conversation.title
  }

  /** 取消重命名。 */
  function cancelRename(): void {
    // 清空编辑状态
    editingId.value = ''
    editingTitle.value = ''
  }

  /** 提交重命名并刷新列表。 */
  async function commitRename(): Promise<void> {
    // 没有编辑目标说明已提交过，避免 blur 重复触发
    if (!editingId.value) return
    // 先取出本次编辑值再清状态
    const id = editingId.value
    const title = editingTitle.value.trim()
    // 清空编辑状态
    editingId.value = ''
    editingTitle.value = ''
    // 空标题不保存
    if (!title) return
    // 调主进程重命名
    const result = await window.api.localdb.renameConversation({ id, title })
    // 成功就刷新列表
    if (result?.ok) await load()
  }

  /** 阶段 77：置顶/取消置顶会话，成功后刷新列表让侧栏分组与项目排序同源更新。 */
  async function togglePin(conversation: ConversationView): Promise<{ ok: boolean; message?: string }> {
    // 当前未置顶则置顶，已置顶则取消置顶
    const pinned = !conversation.pinnedAt
    // 调主进程更新置顶时间（不改变会话更新时间）
    const result = await window.api.localdb.setConversationPinned({ id: conversation.id, pinned })
    // 失败返回可读原因，由调用方提示
    if (!result?.ok) return { ok: false, message: result?.message || '置顶操作失败' }
    // 刷新列表，保证侧栏时间分组与项目会话顺序同步更新
    await load()
    // 返回成功
    return { ok: true }
  }

  /** 删除会话：弹窗确认，删当前会话时回到新对话，最后刷新列表。 */
  async function remove(conversation: ConversationView): Promise<void> {
    // 自定义确认弹窗防误删（不显示应用名、统一样式）
    const confirmed = await askConfirm({
      title: '确定删除对话?',
      message: `删除「${conversation.title}」后，聊天记录将不可恢复。`,
      confirmText: '删除'
    })
    // 取消就返回
    if (!confirmed) return
    // 调主进程删除（级联删消息，按当前账号校验归属）
    const result = await window.api.localdb.deleteConversation({ id: conversation.id })
    // 失败不刷新
    if (!result?.ok) return
    // 删的是当前会话就回到新对话
    if (currentId.value === conversation.id) startNew()
    // 刷新列表
    await load()
    // 删除项目会话后同步刷新项目会话数（与侧栏项目分组、底部项目选择器共用同一仓库）
    await useProjectsStore().load()
  }

  /** 阶段 17C：从指定会话/消息分叉出新会话，刷新列表并打开分支；返回新会话供上层提示。 */
  async function fork(
    sourceId: string,
    upToMessageId?: string
  ): Promise<{ ok: boolean; message?: string; conversation?: ConversationView }> {
    // 调主进程在事务内复制消息与待办快照
    const result = await window.api.localdb.forkConversation({ id: sourceId, upToMessageId })
    // 失败返回可读提示
    if (!result?.ok || !result.conversation) return { ok: false, message: result?.message || '分叉会话失败' }
    // 刷新会话列表与项目会话数，保证侧栏与选择器同步
    await Promise.all([load(), useProjectsStore().load()])
    // 打开新建的分支会话
    open(result.conversation.id)
    // 返回成功与新会话摘要
    return { ok: true, conversation: result.conversation }
  }

  /** 换账号或登出时清空全部状态，防止串号展示。 */
  function reset(): void {
    // 清空列表
    list.value = []
    // 清空当前会话
    currentId.value = ''
    // 清空新对话草稿的项目与智能体上下文
    draftProjectId.value = ''
    pendingAgentId.value = ''
    // 清空搜索词
    query.value = ''
    // 退出重命名
    editingId.value = ''
    editingTitle.value = ''
    // 通知聊天区清屏
    newChatToken.value += 1
  }

  /** 组件卸载时清理搜索定时器。 */
  function dispose(): void {
    // 有定时器就清掉
    if (searchTimer) clearTimeout(searchTimer)
    searchTimer = null
  }

  return {
    list,
    currentId,
    draftProjectId,
    pendingAgentId,
    query,
    editingId,
    editingTitle,
    newChatToken,
    current,
    load,
    scheduleSearch,
    startNew,
    open,
    startRename,
    cancelRename,
    commitRename,
    remove,
    togglePin,
    fork,
    reset,
    dispose
  }
})