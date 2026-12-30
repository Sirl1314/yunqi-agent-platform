import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 落盘的本地头像结构：只存 dataUrl，本阶段头像不做云端同步。 */
interface StoredAvatar {
  /** 头像图片的 dataUrl，未设置时为 null。 */
  avatarDataUrl: string | null
}

/** 头像文件目录：userData/avatars。 */
function getAvatarDir(): string {
  return join(app.getPath('userData'), 'avatars')
}

/** 某个用户的头像文件路径，按 userId 分文件，避免多账号串头像。 */
function getAvatarPath(userId: string): string {
  return join(getAvatarDir(), `${userId}.json`)
}

/** 读取用户本地头像 dataUrl，没设置过或文件损坏返回 null。 */
export function readAvatar(userId: string): string | null {
  const filePath = getAvatarPath(userId)
  // 没有头像文件直接返回空
  if (!existsSync(filePath)) return null
  try {
    // 解析 JSON，拿 dataUrl
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<StoredAvatar>
    return parsed.avatarDataUrl || null
  } catch {
    // 解析失败当没有头像
    return null
  }
}

/** 写入用户本地头像 dataUrl，null 表示清空。 */
export function writeAvatar(userId: string, avatarDataUrl: string | null): void {
  const dir = getAvatarDir()
  // 目录不存在先建
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  // 写 JSON 文件
  writeFileSync(getAvatarPath(userId), JSON.stringify({ avatarDataUrl }, null, 2), 'utf8')
}
