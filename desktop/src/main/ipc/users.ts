import { BrowserWindow, dialog, ipcMain } from 'electron'
import { readFileSync } from 'node:fs'
import { extname } from 'node:path'
import type { UpdateProfileInput, UserProfileView } from '@shared/models'
import { readSession, writeSession } from '../auth/session-store'
import { ensureValidSession } from './auth'
import { readAvatar, writeAvatar } from '../profile/profile-store'
// 阶段 32 修复：统一用会话型客户端（动态令牌 + 401 自动续期重试一次）
import { createSessionCloudClient } from '../cloud-client/session-client'

/** 头像文件大小上限：2MB，避免把超大图片塞进本地 JSON。 */
const MAX_AVATAR_BYTES = 2 * 1024 * 1024
/** 支持的图片扩展名白名单。 */
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])

/** 通用返回结构：成功带 profile，失败带 message。 */
interface ProfileResult {
  ok: boolean
  message?: string
  profile?: UserProfileView
}

/** 按扩展名推断 dataUrl 的 MIME 类型。 */
function mimeByExt(ext: string): string {
  if (ext === '.png') return 'image/png'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.gif') return 'image/gif'
  return 'image/png'
}

/** 把云端 profile 与本地头像拼成渲染层结构。 */
function toProfile(me: {
  user_id: string
  tenant_id: string
  tenant_name: string
  name: string
  account: string
  has_email: boolean
  /** 云端返回的角色名 */
  role?: string
  /** 云端返回的权限点 */
  permissions?: string[]
}): UserProfileView {
  return {
    userId: me.user_id,
    tenantId: me.tenant_id,
    // 租户名称来自云端资料，与登录会话同源
    tenantName: me.tenant_name || '',
    name: me.name,
    account: me.account,
    hasEmail: me.has_email,
    // 把云端角色权限一并透传，桌面端展示设置与登录会话同源
    role: me.role,
    permissions: me.permissions,
    avatarDataUrl: readAvatar(me.user_id)
  }
}

/** 注册个人资料三个 IPC：查看、更新、选头像。 */
export function registerUsersIpc(): void {
  // 取当前用户资料：昵称和账号走云端，头像走本地
  ipcMain.handle('users:getMe', async (): Promise<ProfileResult> => {
    // 拿有效会话，access 过期会自动刷新
    const session = await ensureValidSession()
    if (!session) return { ok: false, message: '未登录' }
    try {
      // 带令牌调云端（令牌无效时自动续期重试一次）
      const client = createSessionCloudClient()
      // 取云端资料
      const me = await client.getMe()
      // 以磁盘最新会话为准回写，避免用调用前的旧快照覆盖 401 续期后产生的新令牌
      const latest = readSession()
      // 会话已被云端判定失效并清理时，禁止用旧快照复活会话，直接提示重新登录
      if (!latest) return { ok: false, message: '登录已失效，请重新登录' }
      // 云端昵称与本地会话不一致时同步回写，保证侧栏和设置页显示同一份昵称
      if (me.name && me.name !== latest.name) {
        // 更新会话里的展示名
        latest.name = me.name
        // 落盘，下次启动侧栏直接是云端最新昵称
        writeSession(latest)
      }
      // 云端租户名与本地会话不一致时同步回写（旧会话文件可能没存租户名）
      if (me.tenant_name && me.tenant_name !== latest.tenantName) {
        // 更新会话里的租户名
        latest.tenantName = me.tenant_name
        // 落盘，下次启动账号菜单/聊天页直接显示云端租户名
        writeSession(latest)
      }
      return { ok: true, profile: toProfile(me) }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : '获取资料失败' }
    }
  })

  // 更新个人资料：昵称同步云端，头像本阶段只存本地
  ipcMain.handle('users:updateMe', async (_event, payload: UpdateProfileInput): Promise<ProfileResult> => {
    // 拿有效会话
    const session = await ensureValidSession()
    if (!session) return { ok: false, message: '未登录' }
    try {
      // 调云端改昵称（令牌无效时自动续期重试一次）
      const client = createSessionCloudClient()
      const me = await client.updateMe({ name: payload.name })
      // 头像落到本地，null 表示清空
      writeAvatar(me.user_id, payload.avatarDataUrl ?? null)
      // 以磁盘最新会话为准回写，避免用旧快照覆盖续期后的新令牌
      const latest = readSession()
      // 会话已被云端判定失效并清理时，禁止用旧快照复活会话，直接提示重新登录
      if (!latest) return { ok: false, message: '登录已失效，请重新登录' }
      // 同步会话里的昵称，让侧栏立即显示新名字
      latest.name = me.name
      // 云端返回的租户名也同步进会话，保持与资料接口一致
      latest.tenantName = me.tenant_name || latest.tenantName
      // 落盘
      writeSession(latest)
      return { ok: true, profile: toProfile(me) }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : '保存失败' }
    }
  })

  // 选头像：弹文件选择框，校验图片并转 dataUrl 返回，不落盘，保存时才落
  ipcMain.handle('users:pickAvatar', async (): Promise<{ ok: boolean; message?: string; dataUrl?: string }> => {
    // 读当前本地会话；未登录不允许选头像
    const session = readSession()
    // 没登录直接拒绝
    if (!session) return { ok: false, message: '请先登录' }
    // 优先弹在聚焦窗口上，没聚焦窗口就用第一个
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    const result = await dialog.showOpenDialog(win, {
      title: '选择头像',
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }]
    })
    // 取消选择
    if (result.canceled || result.filePaths.length === 0) return { ok: false, message: '已取消' }
    const filePath = result.filePaths[0]
    // 校验扩展名
    const ext = extname(filePath).toLowerCase()
    if (!IMAGE_EXTS.has(ext)) return { ok: false, message: '只支持 png / jpg / jpeg / webp / gif' }
    // 读文件
    const buf = readFileSync(filePath)
    // 校验大小
    if (buf.length > MAX_AVATAR_BYTES) return { ok: false, message: '图片超过 2MB，请换一张小图' }
    // 转 dataUrl 给渲染层预览
    const dataUrl = `data:${mimeByExt(ext)};base64,${buf.toString('base64')}`
    return { ok: true, dataUrl }
  })
}
