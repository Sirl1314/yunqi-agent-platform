/**
 * 会话运行态仓库：记录哪些会话正在后台生成，供侧栏会话列表与聊天页共用同一份数据源。
 * 切换会话不会中断后台运行，侧栏据此给对应会话显示旋转状态圈。
 * 阶段 65：同时记录「后台完成但用户还没点开看」的会话，侧栏显示未读红点，点开会话后清除。
 */
import { reactive } from 'vue'
import { defineStore } from 'pinia'
// 阶段 65：复用账号级本地偏好读写，未读红点按账号隔离并持久化，换账号不串号、重启不丢红点
import { readAccountPref, writeAccountPref } from '../composables/accountPrefs'

// 阶段 65：未读完成会话集合在账号级本地偏好中的存储键名
const UNREAD_STORAGE_KEY = 'chat-unread-conversation-ids'

export const useChatRuntimeStore = defineStore('chatRuntime', () => {
  // 正在生成的会话映射：key 为会话 ID，value 为 true 表示该会话有活跃模型运行
  const runningMap = reactive<Record<string, boolean>>({})
  // 本轮运行开始时间戳映射：用于判断任务产物是否为「本轮运行中生成」的未完成版本
  const runningSinceMap = reactive<Record<string, number>>({})
  // 阶段 21P：已暂停/中断且存在检查点、可继续执行的会话映射（仅非运行中的会话，供侧栏提示）
  const recoverableMap = reactive<Record<string, boolean>>({})
  // 阶段 65：后台已完成但用户尚未点开查看的会话映射（侧栏据此显示未读红点，与运行中互斥）
  const unreadMap = reactive<Record<string, boolean>>({})

  /** 阶段 65：把内存中的未读会话集合写回当前账号的本地偏好，供重启后恢复。 */
  function persistUnread(): void {
    // localStorage 可能因配额或环境限制写失败，失败不能影响正在进行的界面逻辑
    try {
      // 只把 value 为 true 的会话 ID 作为数组持久化
      writeAccountPref(UNREAD_STORAGE_KEY, JSON.stringify(Object.keys(unreadMap)))
    } catch {
      // 持久化失败只影响重启后的红点恢复，这里静默忽略
    }
  }

  /** 阶段 65：按当前登录账号从本地偏好恢复未读会话集合（启动、换账号、切租户后调用）。 */
  function restoreUnread(): void {
    // 先清空内存旧标记，保持 reactive 对象引用不变，侧栏能同步移除上一账号的红点
    for (const key of Object.keys(unreadMap)) delete unreadMap[key]
    // 读取与解析本地偏好时可能出现损坏数据，单独捕获避免影响应用启动
    try {
      // 读取当前账号命名空间下的未读 ID 列表原文
      const raw = readAccountPref(UNREAD_STORAGE_KEY)
      // 没有历史记录时直接结束
      if (!raw) return
      // 把 JSON 文本解析为未知类型，后续做结构校验
      const parsed: unknown = JSON.parse(raw)
      // 只接受数组结构，其他形态视为损坏记录
      if (!Array.isArray(parsed)) return
      // 逐个登记合法的会话 ID
      for (const id of parsed) {
        // 只接受非空字符串，过滤脏数据
        if (typeof id === 'string' && id) unreadMap[id] = true
      }
    } catch {
      // 本地记录损坏时按无未读处理，不打断启动流程
    }
  }

  /** 设置某个会话是否正在后台生成。 */
  function setRunning(conversationId: string, running: boolean): void {
    // 空 ID（尚未落库的新对话草稿）不写入侧栏运行表
    if (!conversationId) return
    // 运行中写入标记，触发侧栏旋转图标渲染
    if (running) {
      // 首次进入运行态时记录本轮开始时间，已有开始时间则保留，避免重复调用覆盖
      if (!runningMap[conversationId]) runningSinceMap[conversationId] = Date.now()
      // 标记该会话有活跃模型运行
      runningMap[conversationId] = true
      // 一旦重新进入运行，先清掉该会话的可恢复标记，避免结束后刷新列表前闪现旧提示
      delete recoverableMap[conversationId]
      // 阶段 65：新一轮运行开始后清掉该会话的未读红点，侧栏只显示运行中旋转圈
      if (unreadMap[conversationId]) {
        // 从内存移除未读标记
        delete unreadMap[conversationId]
        // 同步写回本地偏好，避免重启后复现已被新运行顶掉的旧红点
        persistUnread()
      }
    }
    // 结束或中断时删除标记，侧栏恢复普通图标，同时清除本轮开始时间
    else {
      // 移除运行中标记
      delete runningMap[conversationId]
      // 移除本轮开始时间
      delete runningSinceMap[conversationId]
    }
  }

  /** 判断某个会话是否正在生成。 */
  function isRunning(conversationId: string): boolean {
    // 空 ID 或未登记都视为空闲
    return conversationId ? Boolean(runningMap[conversationId]) : false
  }

  /** 读取某个会话本轮运行的开始时间戳（毫秒）；未在运行时返回 0。 */
  function runningSince(conversationId: string): number {
    // 空 ID 或未登记返回 0
    return conversationId ? Number(runningSinceMap[conversationId] || 0) : 0
  }

  /** 阶段 21P：整体替换可恢复检查点的会话集合（运行中的任务永远不会被标记为可恢复）。 */
  function setRecoverableIds(ids: string[]): void {
    // 清掉旧标记，保持 reactive 对象引用不变
    for (const key of Object.keys(recoverableMap)) delete recoverableMap[key]
    // 只登记非空且当前不在运行的会话
    for (const id of ids) {
      // 空 ID 或正在运行的会话跳过，避免运行中任务被当成未完成任务提醒
      if (id && !runningMap[id]) recoverableMap[id] = true
    }
  }

  /** 判断某个会话是否有已暂停、可继续执行的任务。 */
  function isRecoverable(conversationId: string): boolean {
    // 空 ID 或正在运行都不可恢复
    return conversationId ? Boolean(recoverableMap[conversationId]) && !runningMap[conversationId] : false
  }

  /** 阶段 21P：从主进程刷新当前账号可恢复任务标记（主进程已排除正在运行的任务，前端再兜底过滤）。 */
  async function refreshRecoverable(): Promise<void> {
    try {
      // 调主进程检查点列表接口（内部校验登录态与账号隔离）
      const result = await window.api.agent.checkpoints()
      // 只登记非运行中的会话，避免运行中任务被当成未完成任务提醒
      const ids = (result?.ok ? result.checkpoints : [])
        .map((item) => item.conversationId)
        .filter((id) => !isRunning(id))
      // 写入共享状态供侧栏使用
      setRecoverableIds(ids)
    } catch {
      // 读取失败不打扰界面，清空可恢复标记
      setRecoverableIds([])
    }
  }

  /** 阶段 65：标记某个会话在后台完成且用户还没看到，侧栏显示未读红点。 */
  function markUnread(conversationId: string): void {
    // 空 ID 或正在运行的会话不标未读（运行中优先显示旋转圈）
    if (!conversationId || runningMap[conversationId]) return
    // 已经是未读状态时不重复写本地存储
    if (unreadMap[conversationId]) return
    // 写入内存未读映射，触发侧栏红点渲染
    unreadMap[conversationId] = true
    // 持久化未读集合，应用重启后红点仍然保留
    persistUnread()
  }

  /** 阶段 65：清除某个会话的未读红点（用户点开并真正看到该会话时调用）。 */
  function markRead(conversationId: string): void {
    // 空 ID 没有标记可清
    if (!conversationId) return
    // 没有未读标记时直接返回，避免无意义写本地存储
    if (!unreadMap[conversationId]) return
    // 从内存移除未读标记，侧栏红点立即消失
    delete unreadMap[conversationId]
    // 持久化更新，避免重启后红点复现
    persistUnread()
  }

  /** 阶段 65：判断某个会话是否有后台完成但尚未查看的结果。 */
  function isUnread(conversationId: string): boolean {
    // 空 ID 或正在运行的会话不显示未读红点（运行中优先显示旋转圈）
    return conversationId ? Boolean(unreadMap[conversationId]) && !runningMap[conversationId] : false
  }

  /** 换账号、登出或切换租户时清空全部运行态与可恢复标记，避免残留上一个账号状态。 */
  function reset(): void {
    // 逐个删除运行中 key，保持 reactive 对象引用不变
    for (const key of Object.keys(runningMap)) delete runningMap[key]
    // 同步清空本轮开始时间映射
    for (const key of Object.keys(runningSinceMap)) delete runningSinceMap[key]
    // 同步清空可恢复标记
    for (const key of Object.keys(recoverableMap)) delete recoverableMap[key]
    // 阶段 65：清空上一账号的内存未读标记后，按当前账号命名空间重新加载本地持久化的未读集合
    restoreUnread()
  }

  // 阶段 65：仓库首次创建（App 恢复登录态后挂载布局）时恢复当前账号持久化的未读红点
  restoreUnread()

  return {
    runningMap,
    runningSinceMap,
    recoverableMap,
    unreadMap,
    setRunning,
    isRunning,
    runningSince,
    setRecoverableIds,
    isRecoverable,
    refreshRecoverable,
    markUnread,
    markRead,
    isUnread,
    reset
  }
})