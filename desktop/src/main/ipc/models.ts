import { ipcMain } from 'electron'
import type { ListRemoteModelsInput, ModelProfileInput, RemoteModelInfo } from '@shared/models'
import { readSession } from '../auth/session-store'
import { CloudApiError, CloudClient } from '../cloud-client/http'
// 云端网关需要动态取当前登录令牌，不能用写死的 API Key
import { ensureValidSession } from './auth'
// 阶段 32 修复：统一用会话型客户端（动态令牌 + 401 自动续期重试一次）
import { createSessionCloudClient } from '../cloud-client/session-client'
import { listRemoteModels } from '../models/catalog'
// 阶段 21H：云端网关模型目录（拉取、缓存、合并本地列表），管理员配置的渠道模型自动出现在用户列表
import { fetchGatewayCatalog, listMergedProfiles } from '../models/gateway-catalog'
// 服务商账户余额查询（仅支持 API Key 查余额的官方厂商）
import { getProviderBalance } from '../models/balance'
import {
  deleteModelProfile,
  getModelProfileSecret,
  listModelProfiles,
  saveModelProfile,
  setDefaultModel,
  testModelConnection,
  type ModelOwner
} from '../models/store'

/** 取当前登录账号作为模型配置归属，未登录返回 null。 */
function currentOwner(): ModelOwner | null {
  // 读本地加密会话；没登录过或会话失效返回 null
  const session = readSession()
  // 未登录就不归属任何账号
  if (!session) return null
  // 只取租户和用户两个 ID 作为存储归属
  return { tenantId: session.tenantId, userId: session.userId }
}

/** 要求当前已登录，未登录直接抛出可读错误，阻止未授权读写模型与 Key。 */
function requireOwner(): ModelOwner {
  // 取当前账号归属
  const owner = currentOwner()
  // 没登录直接拒绝
  if (!owner) throw new Error('请先登录后再管理模型')
  // 返回归属信息
  return owner
}

/** 用当前登录会话拉取云端网关模型列表，令牌不会落到模型配置里。 */
async function fetchCloudGatewayModels(): Promise<{ ok: boolean; message: string; models: RemoteModelInfo[] }> {
  // 确保 access token 有效，过期会自动刷新
  const session = await ensureValidSession()
  // 未登录或刷新失败直接提示
  if (!session) return { ok: false, message: '请先登录后再使用云栖云端网关', models: [] }
  try {
    // 带当前账号令牌请求云端 /llm/v1/models，401 时自动续期重试一次
    const client = createSessionCloudClient()
    const result = await client.listGatewayModels()
    // 转成桌面远程模型结构；scope 用于「云栖官方 / 本租户」分组
    const models: RemoteModelInfo[] = (result.data ?? []).map((item) => ({
      id: item.id,
      name: item.id,
      contextWindow: null,
      reasoning: null,
      scope: item.scope === 'platform' || item.scope === 'tenant' ? item.scope : undefined
    }))
    // 空列表给明确提示
    if (models.length === 0) {
      return { ok: true, message: '云端网关当前没有可用模型，请先在云端配置模型渠道', models }
    }
    // 返回成功结果
    return { ok: true, message: `云端网关共 ${models.length} 个可用模型`, models }
  } catch (error) {
    // 云端错误转可读提示
    const message = error instanceof CloudApiError ? error.message : error instanceof Error ? error.message : '获取云端模型列表失败'
    return { ok: false, message, models: [] }
  }
}

/** 测试云端网关连通性：用当前登录令牌拉一次模型列表并校验目标模型。 */
async function testCloudGatewayConnection(payload: ModelProfileInput): Promise<{ ok: boolean; message: string }> {
  // 拉取可用模型
  const listed = await fetchCloudGatewayModels()
  // 拉取失败直接返回原因
  if (!listed.ok) return { ok: false, message: listed.message }
  // 填了模型 ID 就校验是否在云端可用列表里
  const target = payload.modelId?.trim()
  if (target && !listed.models.some((item) => item.id === target)) {
    return { ok: false, message: `云端网关当前没有模型「${target}」，请从列表中选择` }
  }
  // 通过
  return { ok: true, message: `云端网关连接成功，当前账号可用 ${listed.models.length} 个模型` }
}

/** 注册模型配置相关 IPC。渲染层只拿脱敏数据，API Key 不进渲染层；所有读写都限定在当前登录账号下。 */
export function registerModelsIpc(): void {
  // 列出当前账号的模型列表：云端网关目录（官方/本租户）在前 + 本地配置在后；未登录时只返回空列表，不泄露任何账号数据
  ipcMain.handle('models:list', async () => {
    // 取当前账号
    const owner = currentOwner()
    // 未登录返回空列表
    if (!owner) return []
    // 阶段 21H：先刷新目录缓存（失败静默降级为只显示本地），再合并返回
    await fetchGatewayCatalog(owner)
    // 合并目录与本地配置（隐藏手动添加的 cloud-gateway 配置，避免重复）
    return listMergedProfiles(owner)
  })
  // 新建或保存当前账号的模型配置
  ipcMain.handle('models:save', (_event, payload: ModelProfileInput) => {
    // 必须已登录
    const owner = requireOwner()
    // 只写入当前账号的存储
    return saveModelProfile(owner, payload)
  })
  // 删除当前账号的模型配置，并返回最新列表
  ipcMain.handle('models:delete', (_event, id: string) => {
    // 必须已登录
    const owner = requireOwner()
    // 只删除当前账号自己的配置，传别人的 id 也删不到
    return deleteModelProfile(owner, id)
  })
  // 设置当前账号的默认模型，并返回最新列表
  ipcMain.handle('models:setDefault', (_event, id: string) => {
    // 必须已登录
    const owner = requireOwner()
    // 只改当前账号自己的默认项
    return setDefaultModel(owner, id)
  })
  // 测试模型服务连接
  ipcMain.handle('models:test', (_event, payload: ModelProfileInput) => {
    // 必须已登录
    const owner = requireOwner()
    // 云端网关用当前登录令牌测试，不读保存的 Key
    if (payload.provider === 'cloud-gateway') return testCloudGatewayConnection(payload)
    // 老配置没填新 Key 时，只能回退到当前账号自己的已存 Key
    return testModelConnection(owner, payload)
  })
  // 查询模型服务商账户余额（只查当前登录账号自己的模型配置）
  ipcMain.handle('models:balance', async (_event, payload?: { id?: string }) => {
    // 取当前登录账号
    const owner = currentOwner()
    // 未登录不查询，也不返回任何配置信息
    if (!owner) return { supported: false, ok: false, message: '请先登录' }
    // 传了配置 id 就查对应模型，否则查默认模型
    return getProviderBalance(owner, typeof payload?.id === 'string' ? payload.id : undefined)
  })
  // 拉取远程模型列表
  ipcMain.handle('models:listRemote', async (_event, payload: ListRemoteModelsInput) => {
    // 必须已登录
    const owner = requireOwner()
    // 云端网关直接走平台 Token 拉列表，忽略本地 API Key
    if (payload.provider === 'cloud-gateway') return fetchCloudGatewayModels()
    // 渲染层没传 Key 时，尝试用当前账号已保存配置的 Key
    let apiKey = payload.apiKey ?? ''
    // 只在确实没有 Key 且给了配置 id 时解密
    if (!apiKey && payload.savedId) {
      // 只在当前账号自己的配置里查，查不到就拿不到 Key
      const saved = getModelProfileSecret(owner, payload.savedId)
      // 有就用
      apiKey = saved?.apiKey ?? ''
    }
    // 交给目录模块拉取
    return listRemoteModels({ ...payload, apiKey })
  })
}