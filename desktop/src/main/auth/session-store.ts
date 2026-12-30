import { app } from 'electron'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TenantMembershipView } from '@shared/models'
import { decryptSecret, encryptSecret } from '../security/key-store'

/** 落盘的会话结构：令牌只存 safeStorage 加密后的密文。 */
interface StoredSession {
  /** 加密后的访问令牌。 */
  accessTokenEnc: string
  /** 加密后的刷新令牌。 */
  refreshTokenEnc: string
  /** 租户 ID。 */
  tenantId: string
  /** 租户显示名，供侧栏账号菜单与聊天页展示。 */
  tenantName?: string
  /** 用户 ID。 */
  userId: string
  /** 用户显示名。 */
  name: string
  /** 当前角色名：管理员 / 用户，旧会话文件可缺省。 */
  role?: string
  /** 当前权限点列表，旧会话文件可缺省。 */
  permissions?: string[]
  /** 阶段 21B：可访问租户列表（含待接受邀请），旧会话文件可缺省。 */
  memberships?: TenantMembershipView[]
  /** 访问令牌过期时间戳（毫秒），用于判断是否需要自动刷新。 */
  expiresAt: number
}

/** 内存里可用的会话：令牌是解密后的明文，仅供主进程调用云端。 */
export interface Session {
  /** 访问令牌明文。 */
  accessToken: string
  /** 刷新令牌明文。 */
  refreshToken: string
  /** 租户 ID。 */
  tenantId: string
  /** 租户显示名，旧会话文件里没有该字段时回退空串。 */
  tenantName: string
  /** 用户 ID。 */
  userId: string
  /** 用户显示名。 */
  name: string
  /** 当前角色名：管理员 / 用户。 */
  role: string
  /** 当前权限点列表，供主进程 IPC 与渲染层做管理员入口门控。 */
  permissions: string[]
  /** 阶段 21B：账号可访问的租户列表（含待接受邀请），旧会话文件可缺省为空数组。 */
  memberships: TenantMembershipView[]
  /** 访问令牌过期时间戳（毫秒）。 */
  expiresAt: number
}

/** 会话文件路径：userData/session.json。 */
function getSessionPath(): string {
  // 放在 Electron 用户数据目录，不落项目目录，避免令牌被提交
  return join(app.getPath('userData'), 'session.json')
}

/** 读取会话并解密；文件不存在或损坏时返回 null。 */
export function readSession(): Session | null {
  // 拿文件路径
  const filePath = getSessionPath()
  // 没有登录过就直接返回空
  if (!existsSync(filePath)) return null
  try {
    // 读 JSON 并解析
    const raw = readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<StoredSession>
    // 令牌密文和租户/用户信息缺一不可
    if (!parsed.accessTokenEnc || !parsed.refreshTokenEnc || !parsed.tenantId || !parsed.userId) {
      return null
    }
    // 解密两个令牌
    const accessToken = decryptSecret(parsed.accessTokenEnc)
    const refreshToken = decryptSecret(parsed.refreshTokenEnc)
    // 解密失败（比如换了系统密钥）视为未登录
    if (!accessToken || !refreshToken) return null
    // 组装会话
    return {
      accessToken,
      refreshToken,
      tenantId: parsed.tenantId,
      // 旧版会话文件没有租户名，缺省为空串，启动后会由云端资料补齐
      tenantName: parsed.tenantName || '',
      userId: parsed.userId,
      name: parsed.name || '',
      // 旧会话文件没有角色权限字段时先给空值，启动同步云端资料后补齐
      role: parsed.role || '',
      permissions: Array.isArray(parsed.permissions) ? parsed.permissions : [],
      // 阶段 21B：旧会话文件没有租户列表时给空数组，启动同步云端资料后补齐
      memberships: Array.isArray(parsed.memberships) ? parsed.memberships : [],
      expiresAt: parsed.expiresAt || 0
    }
  } catch {
    // 解析出错就当作没登录
    return null
  }
}

/** 写入会话：令牌加密后落盘。 */
export function writeSession(session: Session): void {
  // 加密令牌
  const stored: StoredSession = {
    accessTokenEnc: encryptSecret(session.accessToken),
    refreshTokenEnc: encryptSecret(session.refreshToken),
    tenantId: session.tenantId,
    // 租户名随会话一起落盘，下次启动无需联网就能显示
    tenantName: session.tenantName,
    userId: session.userId,
    name: session.name,
    // 角色与权限点一并落盘，重启后无需等待联网即可决定是否展示管理员入口
    role: session.role,
    permissions: session.permissions,
    // 阶段 21B：租户列表随会话落盘，重启后切换器无需等待联网
    memberships: session.memberships,
    expiresAt: session.expiresAt
  }
  // 写入文件
  writeFileSync(getSessionPath(), JSON.stringify(stored, null, 2), 'utf8')
}

/** 清除会话文件。 */
export function clearSession(): void {
  // 文件不存在就不用删
  if (!existsSync(getSessionPath())) return
  // 删除文件
  rmSync(getSessionPath(), { force: true })
}
