/**
 * 管理员云端模型配置 IPC：
 * 1. 租户私有模型渠道增删改查（云端 /llm/channels，后端强制 model.manage）
 * 2. 租户级试用额度手动配置（云端 /llm/settings）
 * 所有写操作先做本地登录与权限门控，云端接口仍会再次强校验。
 */

import { ipcMain } from 'electron'
import type {
  AdminLlmActionResult,
  AdminLlmChannelResult,
  AdminLlmChannelsResult,
  AdminLlmDiscoverModelsResult,
  AdminLlmSettingsResult,
  CloudLlmChannelSaveInput,
  CloudLlmChannelView,
  CloudLlmDiscoverModelsInput,
  CloudLlmSettingsView
} from '@shared/models'
import type { Session } from '../auth/session-store'
import { CloudApiError, type CloudLlmChannelRecord } from '../cloud-client/http'
// 阶段 32 修复：统一用会话型客户端（动态令牌 + 401 自动续期重试一次）
import { createSessionCloudClient } from '../cloud-client/session-client'
import { ensureValidSession, syncSessionName } from './auth'

/** 取管理员会话：要求已登录且拥有 model.manage，旧会话缺少权限时先向云端同步一次。 */
async function requireModelAdminSession(): Promise<Session> {
  // 取有效会话，过期自动刷新
  let session = await ensureValidSession()
  // 未登录直接拒绝
  if (!session) throw new Error('请先登录后再配置云端模型')
  // 旧会话文件没有角色权限时同步云端资料补齐
  if (!session.role && (!Array.isArray(session.permissions) || session.permissions.length === 0)) {
    session = await syncSessionName(session)
  }
  // 管理员角色或拥有模型管理权限点才放行，云端仍会再次校验
  const allowed = session.role === '管理员' || (session.permissions || []).includes('model.manage')
  // 无权限抛出可读错误
  if (!allowed) throw new Error('只有管理员账号可以配置云端模型')
  // 返回通过校验的会话
  return session
}

/** 把云端下划线字段转成桌面端统一渠道视图。 */
function toChannelView(record: CloudLlmChannelRecord): CloudLlmChannelView {
  // 逐字段映射，保持前后端字段语义清晰
  return {
    id: record.id,
    tenant_id: record.tenant_id,
    scope: record.scope,
    name: record.name,
    provider: record.provider,
    base_url: record.base_url,
    has_api_key: record.has_api_key,
    models: Array.isArray(record.models) ? record.models : [],
    weight: record.weight,
    status: record.status,
    created_at: record.created_at,
    updated_at: record.updated_at
  }
}

/** 把云端设置记录转成共享视图。 */
function toSettingsView(record: {
  tenant_id: string
  trial_token_quota: number
  default_trial_token_quota: number
  is_custom: boolean
}): CloudLlmSettingsView {
  // 直接复制四项配置
  return {
    tenant_id: record.tenant_id,
    trial_token_quota: record.trial_token_quota,
    default_trial_token_quota: record.default_trial_token_quota,
    is_custom: record.is_custom
  }
}

/** 把异常转成用户可读文案。 */
function errorMessage(error: unknown, fallback: string): string {
  // 云端业务错误优先展示其 message
  if (error instanceof CloudApiError) return error.message
  // 普通异常取 message
  if (error instanceof Error) return error.message
  // 兜底文案
  return fallback
}

/** 注册管理员云端模型配置相关 IPC。 */
export function registerAdminLlmIpc(): void {
  // 列出当前租户可见的云端模型渠道（含平台托管只读渠道）
  ipcMain.handle('adminLlm:listChannels', async (): Promise<AdminLlmChannelsResult> => {
    try {
      // 管理员权限门控
      const session = await requireModelAdminSession()
      // 建云端客户端
      const client = createSessionCloudClient()
      // 拉取渠道列表并映射
      const channels = (await client.listLlmChannels()).map(toChannelView)
      // 返回成功结果
      return { ok: true, message: `共 ${channels.length} 个云端模型渠道`, channels }
    } catch (error) {
      // 返回可读错误
      return { ok: false, message: errorMessage(error, '获取云端模型渠道失败'), channels: [] }
    }
  })

  // 新建或编辑租户私有云端模型渠道
  ipcMain.handle(
    'adminLlm:saveChannel',
    async (_event, payload: CloudLlmChannelSaveInput): Promise<AdminLlmChannelResult> => {
      try {
        // 管理员权限门控
        const session = await requireModelAdminSession()
        // 清洗渠道名称
        const name = String(payload?.name ?? '').trim()
        // 清洗根地址
        const baseUrl = String(payload?.base_url ?? '').trim()
        // 清洗模型 ID 列表并去重
        const models = Array.isArray(payload?.models)
          ? [...new Set(payload.models.map((item) => String(item).trim()).filter(Boolean))]
          : []
        // 基础必填校验
        if (!name) return { ok: false, message: '请填写渠道名称' }
        if (!baseUrl.startsWith('http://') && !baseUrl.startsWith('https://')) {
          return { ok: false, message: 'Base URL 需要以 http:// 或 https:// 开头' }
        }
        if (models.length === 0) return { ok: false, message: '请至少填写一个模型 ID' }
        // 权重转为有限整数
        const weightRaw = Number(payload?.weight ?? 100)
        // 范围限制 0 到 10000，非法时回落 100
        const weight = Number.isFinite(weightRaw) ? Math.min(10000, Math.max(0, Math.round(weightRaw))) : 100
        // 状态只允许 active / disabled
        const status = payload?.status === 'disabled' ? 'disabled' : 'active'
        // 建云端客户端
        const client = createSessionCloudClient()
        // 编辑已有租户私有渠道
        if (payload?.id) {
          // 只提交需要变更的字段，Key 留空表示不修改
          const updated = await client.updateLlmChannel(payload.id, {
            name,
            provider: String(payload.provider ?? '').trim(),
            base_url: baseUrl,
            api_key: String(payload.api_key ?? '').trim() || undefined,
            clear_api_key: Boolean(payload.clear_api_key),
            models,
            weight,
            status
          })
          // 返回保存后的渠道
          return { ok: true, message: '云端模型渠道已更新', channel: toChannelView(updated) }
        }
        // 新建租户私有渠道
        const created = await client.createLlmChannel({
          name,
          provider: String(payload?.provider ?? '').trim(),
          base_url: baseUrl,
          api_key: String(payload?.api_key ?? '').trim(),
          models,
          weight,
          status
        })
        // 返回新建后的渠道
        return { ok: true, message: '云端模型渠道已添加', channel: toChannelView(created) }
      } catch (error) {
        // 返回可读错误
        return { ok: false, message: errorMessage(error, payload?.id ? '更新云端模型渠道失败' : '添加云端模型渠道失败') }
      }
    }
  )

  // 删除租户私有云端模型渠道
  ipcMain.handle(
    'adminLlm:deleteChannel',
    async (_event, payload?: { id?: unknown }): Promise<AdminLlmActionResult> => {
      try {
        // 管理员权限门控
        const session = await requireModelAdminSession()
        // 校验渠道 ID
        const id = typeof payload?.id === 'string' ? payload.id.trim() : ''
        // 空 ID 拒绝
        if (!id) return { ok: false, message: '缺少要删除的渠道 ID' }
        // 建云端客户端
        const client = createSessionCloudClient()
        // 调云端删除
        await client.deleteLlmChannel(id)
        // 返回成功
        return { ok: true, message: '云端模型渠道已删除' }
      } catch (error) {
        // 返回可读错误
        return { ok: false, message: errorMessage(error, '删除云端模型渠道失败') }
      }
    }
  )

  // 读取当前租户云端模型配置（试用额度）
  ipcMain.handle('adminLlm:getSettings', async (): Promise<AdminLlmSettingsResult> => {
    try {
      // 管理员权限门控
      const session = await requireModelAdminSession()
      // 建云端客户端
      const client = createSessionCloudClient()
      // 拉取配置并映射
      const settings = toSettingsView(await client.getLlmSettings())
      // 返回成功结果
      return { ok: true, message: '', settings }
    } catch (error) {
      // 返回可读错误
      return { ok: false, message: errorMessage(error, '获取云端模型配置失败') }
    }
  })

  // 管理员自动拉取上游 /models 模型列表，用于回填渠道模型 ID
  ipcMain.handle(
    'adminLlm:discoverModels',
    async (_event, payload?: CloudLlmDiscoverModelsInput): Promise<AdminLlmDiscoverModelsResult> => {
      try {
        // 管理员权限门控
        const session = await requireModelAdminSession()
        // 清洗 Base URL
        const baseUrl = String(payload?.base_url ?? '').trim()
        // 必须是 http/https 绝对地址
        if (!baseUrl.startsWith('http://') && !baseUrl.startsWith('https://')) {
          return { ok: false, message: '请先填写以 http:// 或 https:// 开头的 Base URL', models: [] }
        }
        // 本次临时填写的 API Key，可为空
        const apiKey = String(payload?.api_key ?? '').trim()
        // 编辑已有渠道时携带渠道 ID 以复用云端保存的 Key
        const channelId = typeof payload?.channel_id === 'string' ? payload.channel_id.trim() : ''
        // 建云端客户端
        const client = createSessionCloudClient()
        // 调云端拉取模型列表
        const result = await client.discoverLlmModels({
          base_url: baseUrl,
          api_key: apiKey || undefined,
          channel_id: channelId || undefined
        })
        // 归一化模型列表并去重
        const models = [...new Set((result.models || []).map((item) => String(item).trim()).filter(Boolean))]
        // 空列表给出可读提示
        if (models.length === 0) {
          return { ok: false, message: '接口返回了空模型列表，请检查 Base URL 与 API Key', models: [] }
        }
        // 返回模型列表与地址
        return { ok: true, message: `已拉取 ${models.length} 个模型`, models, endpoint: result.endpoint }
      } catch (error) {
        // 返回可读错误
        return { ok: false, message: errorMessage(error, '自动拉取模型列表失败'), models: [] }
      }
    }
  )

  // 管理员手动保存当前租户的单账号试用额度
  ipcMain.handle(
    'adminLlm:saveSettings',
    async (_event, payload?: { trial_token_quota?: unknown }): Promise<AdminLlmSettingsResult> => {
      try {
        // 管理员权限门控
        const session = await requireModelAdminSession()
        // 转为整数并校验范围
        const quota = Number(payload?.trial_token_quota)
        // 必须是 1 到 10 亿之间的整数
        if (!Number.isInteger(quota) || quota < 1 || quota > 1_000_000_000) {
          return { ok: false, message: '试用额度必须是 1 到 1000000000 之间的整数' }
        }
        // 建云端客户端
        const client = createSessionCloudClient()
        // 保存配置并映射返回
        const settings = toSettingsView(await client.updateLlmSettings(quota))
        // 返回成功结果
        return { ok: true, message: '试用额度已保存，本租户所有账号的独立额度立即生效', settings }
      } catch (error) {
        // 返回可读错误
        return { ok: false, message: errorMessage(error, '保存试用额度失败') }
      }
    }
  )
}