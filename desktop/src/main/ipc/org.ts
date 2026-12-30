/**
 * 阶段 21G：组织管理 IPC（平台管理员视角）。
 * 1. 客户管理：列出客户租户、开客户（建租户 + 客户管理员）、修改客户状态（停用/恢复/转正式）。
 * 2. 平台内部账号：列出、建号（管理员 / 开发者），返回一次性初始密码。
 * 所有写操作先在主进程做本地登录与 platform.* 权限门控，云端接口仍会再次强校验。
 */

import { ipcMain } from 'electron'
import type {
  CreateCustomerActionResult,
  CreateCustomerInput,
  CreatePlatformAccountActionResult,
  CreatePlatformAccountInput,
  CustomerListResult,
  OrgActionResult,
  PlatformAccountListResult
} from '@shared/models'
import { CloudApiError } from '../cloud-client/http'
// 阶段 32 修复：统一用会话型客户端（动态令牌 + 401 自动续期重试一次）
import { createSessionCloudClient } from '../cloud-client/session-client'
import { ensureValidSession, syncSessionName } from './auth'
import type { Session } from '../auth/session-store'

/** 阶段 21G 平台层权限点：界面门控用（云端仍强校验）。 */
const PLATFORM_PERMISSIONS = [
  'platform.tenant.create',
  'platform.tenant.manage',
  'platform.member.create',
  'platform.market.upload',
  'platform.audit.view'
]

/** 取平台管理员会话：要求已登录且拥有平台层权限点，旧会话缺权限时先向云端同步一次。 */
async function requirePlatformSession(): Promise<Session> {
  // 取有效会话，过期自动刷新
  let session = await ensureValidSession()
  // 未登录直接拒绝
  if (!session) throw new Error('请先登录后再进行组织管理')
  // 旧会话文件没有权限信息时同步云端资料补齐
  if (!Array.isArray(session.permissions) || session.permissions.length === 0) {
    session = await syncSessionName(session)
  }
  // 拥有任一平台层权限点才放行（界面门控，云端按具体权限点再次校验）
  const allowed = (session.permissions || []).some((item) => PLATFORM_PERMISSIONS.includes(item))
  // 无权限抛出可读错误
  if (!allowed) throw new Error('只有平台管理员账号可以进行组织管理')
  // 返回通过校验的会话
  return session
}

/** 把异常转成用户可读文案。 */
function errorMessage(error: unknown, fallback: string): string {
  // 云端业务错误优先展示其 message
  if (error instanceof CloudApiError) return error.message
  // 其他异常展示兜底文案
  return error instanceof Error ? error.message : fallback
}

/** 注册组织管理相关 IPC。 */
export function registerOrgIpc(): void {
  // 列出客户租户（阶段 80：payload.includeDeleted=true 时包含已软删除客户）
  ipcMain.handle(
    'org:listCustomers',
    async (_event, payload?: { includeDeleted?: boolean }): Promise<CustomerListResult> => {
      try {
        // 本地权限门控
        const session = await requirePlatformSession()
        // 调云端列表接口（按需带 include_deleted）
        const client = createSessionCloudClient()
        const records = await client.listCustomers(Boolean(payload?.includeDeleted))
        // 把云端下划线字段转成渲染层驼峰视图
        const customers = records.map((record) => ({
          id: record.id,
          name: record.name,
          slug: record.slug,
          status: record.status,
          plan: record.plan,
          isPlatform: record.is_platform,
          contactName: record.contact_name,
          contactPhone: record.contact_phone,
          createdAt: record.created_at,
          // 阶段 80：软删除时间（为空表示未删除）
          deletedAt: record.deleted_at ?? null
        }))
        // 成功返回列表
        return { ok: true, message: '', customers }
      } catch (err) {
        // 失败透传可读错误
        return { ok: false, message: errorMessage(err, '读取客户列表失败'), customers: [] }
      }
    }
  )

  // 开客户租户：建租户 + 客户管理员（返回一次性初始密码）
  ipcMain.handle('org:createCustomer', async (_event, payload: CreateCustomerInput): Promise<CreateCustomerActionResult> => {
    try {
      // 本地权限门控
      const session = await requirePlatformSession()
      // 调云端开客户接口
      const client = createSessionCloudClient()
      const record = await client.createCustomer({
        tenant_name: payload.tenantName,
        contact_name: payload.contactName ?? null,
        contact_phone: payload.contactPhone ?? null,
        admin_account: payload.adminAccount,
        admin_name: payload.adminName ?? null,
        admin_password: payload.adminPassword ?? null,
        status: payload.status || 'active'
      })
      // 成功返回租户与一次性初始密码
      return {
        ok: true,
        message: '',
        result: {
          tenant: {
            id: record.tenant.id,
            name: record.tenant.name,
            slug: record.tenant.slug,
            status: record.tenant.status,
            plan: record.tenant.plan,
            isPlatform: record.tenant.is_platform,
            contactName: record.tenant.contact_name,
            contactPhone: record.tenant.contact_phone,
            createdAt: record.tenant.created_at,
            // 阶段 80：新建客户必然未删除
            deletedAt: record.tenant.deleted_at ?? null
          },
          adminAccount: record.admin_account,
          adminName: record.admin_name,
          adminPassword: record.admin_password,
          // 阶段 28：透传开通通知邮件发送结果给回执提示
          emailSent: Boolean(record.email_sent),
          emailError: record.email_error || ''
        }
      }
    } catch (err) {
      // 失败透传可读错误
      return { ok: false, message: errorMessage(err, '开通客户失败') }
    }
  })

  // 修改客户租户状态：suspended 停用后全员禁止登录，active 恢复
  ipcMain.handle(
    'org:updateCustomerStatus',
    async (_event, payload: { tenantId: string; status: string }): Promise<{ ok: boolean; message: string }> => {
      try {
        // 本地权限门控
        const session = await requirePlatformSession()
        // 调云端状态接口
        const client = createSessionCloudClient()
        await client.updateCustomerStatus(payload.tenantId, payload.status)
        // 成功
        return { ok: true, message: '客户状态已更新' }
      } catch (err) {
        // 失败透传可读错误
        return { ok: false, message: errorMessage(err, '更新客户状态失败') }
      }
    }
  )

  // 阶段 80：软删除客户租户（需输入客户名称二次确认）
  ipcMain.handle(
    'org:deleteCustomer',
    async (_event, payload: { tenantId: string; confirmName: string }): Promise<OrgActionResult> => {
      try {
        // 本地权限门控
        const session = await requirePlatformSession()
        // 调云端软删除接口
        const client = createSessionCloudClient()
        await client.deleteCustomer(payload.tenantId, payload.confirmName)
        // 成功
        return { ok: true, message: '客户已删除，可在「显示已删除」中恢复' }
      } catch (err) {
        // 失败透传可读错误
        return { ok: false, message: errorMessage(err, '删除客户失败') }
      }
    }
  )

  // 阶段 80：恢复已软删除的客户租户
  ipcMain.handle(
    'org:restoreCustomer',
    async (_event, payload: { tenantId: string }): Promise<OrgActionResult> => {
      try {
        // 本地权限门控
        const session = await requirePlatformSession()
        // 调云端恢复接口
        const client = createSessionCloudClient()
        await client.restoreCustomer(payload.tenantId)
        // 成功
        return { ok: true, message: '客户已恢复为正式状态' }
      } catch (err) {
        // 失败透传可读错误
        return { ok: false, message: errorMessage(err, '恢复客户失败') }
      }
    }
  )

  // 列出平台租户内部账号（阶段 80：payload.includeDeleted=true 时包含已软删除账号）
  ipcMain.handle(
    'org:listPlatformAccounts',
    async (_event, payload?: { includeDeleted?: boolean }): Promise<PlatformAccountListResult> => {
      try {
        // 本地权限门控
        const session = await requirePlatformSession()
        // 调云端列表接口（按需带 include_deleted）
        const client = createSessionCloudClient()
        const records = await client.listPlatformAccounts(Boolean(payload?.includeDeleted))
        // 下划线转驼峰
        const accounts = records.map((record) => ({
          userId: record.user_id,
          account: record.account,
          name: record.name,
          role: record.role,
          status: record.status,
          createdAt: record.created_at,
          // 阶段 80：软删除时间（为空表示未删除）
          deletedAt: record.deleted_at ?? null
        }))
        // 成功返回
        return { ok: true, message: '', accounts }
      } catch (err) {
        // 失败透传可读错误
        return { ok: false, message: errorMessage(err, '读取平台账号失败'), accounts: [] }
      }
    }
  )

  // 阶段 80：停用/恢复平台内部账号
  ipcMain.handle(
    'org:updatePlatformAccountStatus',
    async (_event, payload: { userId: string; status: string }): Promise<OrgActionResult> => {
      try {
        // 本地权限门控
        const session = await requirePlatformSession()
        // 调云端账号状态接口
        const client = createSessionCloudClient()
        await client.updatePlatformAccountStatus(payload.userId, payload.status)
        // 成功
        return { ok: true, message: payload.status === 'suspended' ? '已停用该账号' : '已恢复该账号' }
      } catch (err) {
        // 失败透传可读错误
        return { ok: false, message: errorMessage(err, '更新平台账号状态失败') }
      }
    }
  )

  // 阶段 80：软删除平台内部账号
  ipcMain.handle(
    'org:deletePlatformAccount',
    async (_event, payload: { userId: string }): Promise<OrgActionResult> => {
      try {
        // 本地权限门控
        const session = await requirePlatformSession()
        // 调云端软删除接口
        const client = createSessionCloudClient()
        await client.deletePlatformAccount(payload.userId)
        // 成功
        return { ok: true, message: '平台账号已删除，可在「显示已删除」中恢复' }
      } catch (err) {
        // 失败透传可读错误
        return { ok: false, message: errorMessage(err, '删除平台账号失败') }
      }
    }
  )

  // 阶段 80：恢复已软删除的平台内部账号
  ipcMain.handle(
    'org:restorePlatformAccount',
    async (_event, payload: { userId: string }): Promise<OrgActionResult> => {
      try {
        // 本地权限门控
        const session = await requirePlatformSession()
        // 调云端恢复接口
        const client = createSessionCloudClient()
        await client.restorePlatformAccount(payload.userId)
        // 成功
        return { ok: true, message: '平台账号已恢复' }
      } catch (err) {
        // 失败透传可读错误
        return { ok: false, message: errorMessage(err, '恢复平台账号失败') }
      }
    }
  )

  // 建平台内部账号：管理员 / 开发者（返回一次性初始密码）
  ipcMain.handle(
    'org:createPlatformAccount',
    async (_event, payload: CreatePlatformAccountInput): Promise<CreatePlatformAccountActionResult> => {
      try {
        // 本地权限门控
        const session = await requirePlatformSession()
        // 调云端建号接口
        const client = createSessionCloudClient()
        const record = await client.createPlatformAccount({
          account: payload.account,
          name: payload.name ?? null,
          role: payload.role,
          password: payload.password ?? null
        })
        // 成功返回账号与一次性初始密码
        return {
          ok: true,
          message: '',
          result: {
            account: {
              userId: record.account.user_id,
              account: record.account.account,
              name: record.account.name,
              role: record.account.role,
              status: record.account.status,
              createdAt: record.account.created_at,
              // 阶段 80：新建平台账号必然未删除
              deletedAt: record.account.deleted_at ?? null
            },
            password: record.password,
            // 阶段 28：透传开通通知邮件发送结果给回执提示
            emailSent: Boolean(record.email_sent),
            emailError: record.email_error || ''
          }
        }
      } catch (err) {
        // 失败透传可读错误
        return { ok: false, message: errorMessage(err, '创建平台账号失败') }
      }
    }
  )
}
