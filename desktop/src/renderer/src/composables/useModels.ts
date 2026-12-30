import { computed, ref } from 'vue'
import type {
  ListRemoteModelsInput,
  ListRemoteModelsResult,
  ModelProfileInput,
  ModelProfileView,
  ModelTestResult
} from '@shared/models'
import { desktopApi } from '../api'
// 账号级偏好读写：当前选中模型与模型选择器、侧栏余额共用同一份
import { readAccountPref, writeAccountPref } from './accountPrefs'

// 当前选中的模型 ID（与模型选择器、侧栏余额展示共用，避免多处各读一份偏好）
const activeModelId = ref('')
// 从当前账号本地偏好同步选中模型 ID（换账号/加载模型后调用）
export function syncActiveModelId(): void {
  // 读当前账号作用域的 active-model 偏好
  activeModelId.value = readAccountPref('active-model') ?? ''
}
// 更新当前选中模型并持久化（模型选择器调用，侧栏监听后自动刷新余额）
export function setActiveModelId(id: string): void {
  // 更新响应式状态
  activeModelId.value = id
  // 非空时写入当前账号偏好
  if (id) writeAccountPref('active-model', id)
}

// 共享状态：设置页和聊天页共用同一份模型列表，保存后两边立即同步
const models = ref<ModelProfileView[]>([])
// 是否已经加载过一次
const loaded = ref(false)
// 是否正在加载
const loading = ref(false)
// 正在进行的加载请求，避免并发重复拉取
let inflight: Promise<void> | null = null
// 账号切换代数：每次清空缓存递增，用来丢弃上一个账号在途请求的结果
let generation = 0

// 清空内存里的模型缓存（登录切换账号或登出时调用），防止界面残留上一个账号的模型
export function resetModels(): void {
  // 递增代数，让旧账号的在途请求回来时对不上号
  generation += 1
  // 清空模型列表
  models.value = []
  // 清空当前选中模型，避免上一个账号的模型 ID 残留
  activeModelId.value = ''
  // 标记为未加载，下一个账号会重新拉
  loaded.value = false
  // 丢掉旧请求引用，避免复用
  inflight = null
  // 结束加载态
  loading.value = false
}

// 把 Electron IPC 抛出的错误整理成用户看得懂的中文
function toFriendlyError(error: unknown): Error {
  // 不是 Error 时给默认提示
  if (!(error instanceof Error)) return new Error('操作失败，请稍后重试')
  // Electron 的 invoke 报错会包一层前缀，这里去掉
  const message = error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
  // 返回干净的错误对象
  return new Error(message || '操作失败，请稍后重试')
}

// 拉取模型列表；force 为 true 时强制刷新
export async function loadModels(force = false): Promise<void> {
  // 已经加载过且不强制刷新就直接返回
  if (loaded.value && !force) return
  // 已有请求在进行时复用同一个 Promise
  if (inflight) return inflight
  // 记录发起请求时的账号代数
  const gen = generation
  // 标记加载中
  loading.value = true
  // 发起请求
  inflight = (async () => {
    // 调用 preload 暴露的模型列表接口
    try {
      // 等待主进程返回当前登录账号的模型列表
      const list = await desktopApi.listModels()
      // 请求期间切换过账号就丢弃这次结果
      if (gen !== generation) return
      // 写入共享列表
      models.value = list
      // 同步当前账号上次选中的模型 ID
      syncActiveModelId()
      // 标记已加载
      loaded.value = true
    } catch (error) {
      // 统一整理错误信息
      throw toFriendlyError(error)
    } finally {
      // 只有没切换过账号时才清理加载状态，避免把新账号的加载状态清掉
      if (gen === generation) {
        // 结束加载状态
        loading.value = false
        // 清空进行中的请求引用
        inflight = null
      }
    }
  })()
  // 把 Promise 返回给调用方
  return inflight
}

// 新建或更新模型配置
async function saveModel(input: ModelProfileInput): Promise<ModelProfileView> {
  // 调用主进程保存
  try {
    // 保存并拿到最新配置
    const saved = await desktopApi.saveModel(input)
    // 重新拉取列表，保证默认标记等字段准确
    await loadModels(true)
    // 返回保存结果
    return saved
  } catch (error) {
    // 统一整理错误后抛出给表单展示
    throw toFriendlyError(error)
  }
}

// 删除模型配置
async function removeModel(id: string): Promise<void> {
  // 调用主进程删除
  try {
    // 主进程直接返回最新列表
    models.value = await desktopApi.removeModel(id)
  } catch (error) {
    // 统一整理错误
    throw toFriendlyError(error)
  }
}

// 设置默认模型
async function setDefaultModel(id: string): Promise<void> {
  // 调用主进程更新默认模型
  try {
    // 主进程返回最新列表
    models.value = await desktopApi.setDefaultModel(id)
  } catch (error) {
    // 统一整理错误
    throw toFriendlyError(error)
  }
}

// 测试模型服务连接
async function testModel(input: ModelProfileInput): Promise<ModelTestResult> {
  // 调用主进程请求模型服务
  try {
    // 直接返回测试结果
    return await desktopApi.testModel(input)
  } catch (error) {
    // IPC 调用失败也转成测试失败结果
    return { ok: false, message: toFriendlyError(error).message }
  }
}

// 拉取远程模型列表
async function listRemoteModels(input: ListRemoteModelsInput): Promise<ListRemoteModelsResult> {
  // 调用主进程请求厂商模型列表
  try {
    // 直接返回结果
    return await desktopApi.listRemoteModels(input)
  } catch (error) {
    // IPC 失败也转成失败结果
    return { ok: false, message: toFriendlyError(error).message, models: [] }
  }
}

// 当前默认模型（阶段 21H：目录模型不参与本地默认，默认模型只在本地配置里找）
const defaultModel = computed(
  () => editableModels.value.find((item) => item.isDefault) ?? editableModels.value[0] ?? null
)

// 可编辑的本地模型配置（阶段 21H：设置页只管理本地配置；云端网关目录模型只读、由管理员维护）
const editableModels = computed(() => models.value.filter((item) => !item.catalogScope))

// 当前选中的模型：优先用户上次选的，其次默认模型，最后第一个（模型选择器与侧栏余额共用这一份）
const activeModel = computed(() => {
  // 按选中 ID 查找（目录模型与本地模型都在合并列表里）
  const selected = models.value.find((item) => item.id === activeModelId.value)
  // 找到就直接用
  if (selected) return selected
  // 其次回退默认模型
  if (defaultModel.value) return defaultModel.value
  // 最后回退列表第一条
  return models.value[0] ?? null
})

// 对外暴露统一的模型配置方法
export function useModels() {
  // 返回状态与方法
  return {
    models,
    editableModels,
    loaded,
    loading,
    activeModelId,
    activeModel,
    defaultModel,
    loadModels,
    syncActiveModelId,
    setActiveModelId,
    saveModel,
    removeModel,
    setDefaultModel,
    testModel,
    listRemoteModels
  }
}