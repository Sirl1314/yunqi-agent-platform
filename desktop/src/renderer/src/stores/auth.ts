import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { desktopApi } from '../api'
import { loadModels, resetModels } from '../composables/useModels'
import type { TenantMembershipView } from '@shared/models'

/** 写入会话的入参：登录/恢复会话/设置页加载或保存资料时都会调用。 */
interface SessionPayload {
  /** 用户 ID */
  userId: string
  /** 租户 ID */
  tenantId: string
  /** 租户显示名 */
  tenantName?: string
  /** 用户显示名 */
  userName: string
  /** 当前角色名：管理员 / 用户 */
  role?: string
  /** 当前权限点列表 */
  permissions?: string[]
  /** 本地头像 dataUrl，没设置过为 null */
  avatarDataUrl?: string | null
  /** 阶段 21B：账号可访问的租户列表（含待接受邀请） */
  memberships?: TenantMembershipView[]
}

export const useAuthStore = defineStore('auth', () => {
  // 用户 ID
  const userId = ref('')
  // 租户 ID
  const tenantId = ref('')
  // 租户显示名，未登录时为空串
  const tenantName = ref('')
  // 显示名，未登录时用占位文案
  const userName = ref('未登录')
  // 当前角色名：管理员 / 用户
  const role = ref('')
  // 当前权限点列表，仅用于界面门控，接口仍由云端强校验
  const permissions = ref<string[]>([])
  // 头像 dataUrl，没设置或未登录时为 null，界面回退显示昵称首字
  const avatarDataUrl = ref<string | null>(null)
  // 阶段 21B：账号可访问的租户列表，账号菜单切换器唯一数据来源
  const memberships = ref<TenantMembershipView[]>([])
  // 阶段 21B：租户切换进行中的标志，界面据此禁用切换器避免连点
  const switching = ref(false)

  // 是否拥有某个权限点
  function hasPermission(code: string): boolean {
    // 权限列表由登录与启动同步从云端写入
    return permissions.value.includes(code)
  }

  // 是否管理员：管理员角色或拥有任一管理权限点都算
  const isAdmin = computed(() => {
    // 管理员角色直接成立
    if (role.value === '管理员') return true
    // 兼容旧会话还没同步角色、但已有权限点的情况
    return permissions.value.some((item) =>
      ['mcp.manage', 'skill.manage', 'model.manage', 'audit.view', 'device.manage'].includes(item)
    )
  })

  // 登录后写入脱敏会话；令牌由主进程持有并加密落盘，渲染层不接触明文
  function setSession(payload: SessionPayload): void {
    // 记录是不是换了一个账号（首次登录、恢复会话或切换账号）
    const changed = userId.value !== payload.userId
    // 写入用户 ID
    userId.value = payload.userId
    // 写入租户 ID
    tenantId.value = payload.tenantId
    // 写入租户名称，侧栏账号菜单与聊天页共用这一份
    tenantName.value = payload.tenantName ?? ''
    // 写入显示名
    userName.value = payload.userName
    // 写入角色与权限点，管理员入口门控使用
    role.value = payload.role ?? ''
    permissions.value = Array.isArray(payload.permissions) ? payload.permissions : []
    // 同步头像，保证侧栏、账号菜单和设置页显示同一张图
    avatarDataUrl.value = payload.avatarDataUrl ?? null
    // 阶段 21B：同步租户列表，账号菜单切换器共用这一份
    memberships.value = Array.isArray(payload.memberships) ? payload.memberships : []
    // 账号变化时清掉上一个账号的模型缓存，避免界面串模型
    if (changed) {
      // 清空内存里的旧模型列表
      resetModels()
      // 重新拉当前账号的模型列表，失败时按空列表处理
      void loadModels(true).catch(() => {})
    }
  }

  // 阶段 21B：切换激活租户，成功后把各业务 store 清空，由 AppLayout 统一重载
  async function switchTenant(targetTenantId: string): Promise<string> {
    // 已在目标租户则无需切换
    if (tenantId.value === targetTenantId) return ''
    // 置切换标志，防止界面连点
    switching.value = true
    try {
      // 交给主进程：云端校验关系、签发新租户令牌、切本地库
      const result = await desktopApi.switchTenant(targetTenantId)
      // 失败把错误文案抛给界面
      if (!result.ok || !result.session) {
        return result.message || '切换租户失败'
      }
      // 用新会话覆盖 store（setSession 内部会处理账号变化，此处账号不变）
      setSession({
        userId: result.session.userId,
        tenantId: result.session.tenantId,
        tenantName: result.session.tenantName,
        userName: result.session.name,
        role: result.session.role,
        permissions: result.session.permissions,
        avatarDataUrl: result.session.avatarDataUrl,
        memberships: result.session.memberships
      })
      return ''
    } catch (err) {
      // 主进程异常也转成文案返回
      return err instanceof Error ? err.message : '切换租户失败'
    } finally {
      // 无论成败都解除切换标志
      switching.value = false
    }
  }

  // 阶段 21B：接受租户邀请，成功后更新本地租户列表
  async function acceptInvitation(membershipId: string): Promise<string> {
    try {
      // 交给主进程：云端把关系转 active，返回更新后的会话
      const result = await desktopApi.acceptInvitation(membershipId)
      // 失败把错误文案抛给界面
      if (!result.ok || !result.session) {
        return result.message || '接受邀请失败'
      }
      // 用新会话覆盖 store，租户列表同步更新
      setSession({
        userId: result.session.userId,
        tenantId: result.session.tenantId,
        tenantName: result.session.tenantName,
        userName: result.session.name,
        role: result.session.role,
        permissions: result.session.permissions,
        avatarDataUrl: result.session.avatarDataUrl,
        memberships: result.session.memberships
      })
      return ''
    } catch (err) {
      // 主进程异常转成文案返回
      return err instanceof Error ? err.message : '接受邀请失败'
    }
  }

  // 登出后清空
  function clear(): void {
    // 清空用户 ID
    userId.value = ''
    // 清空租户 ID
    tenantId.value = ''
    // 清空租户名称
    tenantName.value = ''
    // 显示名回退成未登录
    userName.value = '未登录'
    // 清空角色与权限，防止登出后仍看到管理员入口
    role.value = ''
    permissions.value = []
    // 清掉头像缓存，防止登出后还显示上一个账号的头像
    avatarDataUrl.value = null
    // 阶段 21B：登出同时清空租户列表与切换标志
    memberships.value = []
    switching.value = false
    // 清掉当前账号的模型缓存，防止界面上还能看到上一个账号的模型
    resetModels()
  }

  return {
    userId,
    tenantId,
    tenantName,
    userName,
    role,
    permissions,
    isAdmin,
    avatarDataUrl,
    memberships,
    switching,
    hasPermission,
    setSession,
    switchTenant,
    acceptInvitation,
    clear
  }
})