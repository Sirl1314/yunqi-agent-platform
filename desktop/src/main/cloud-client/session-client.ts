/**
 * 会话型云端客户端工厂（主进程访问云端鉴权接口的统一入口）：
 * 与主流桌面/Web 客户端一致，不在调用点手工拷贝 access token，
 * 而是每次请求动态取当前会话令牌，401 时由会话层单飞续期并重试一次。
 */
import { CLOUD_BASE_URL } from '../cloud-config'
import { ensureValidSession, forceRefreshSession } from '../auth/session-manager'
import { CloudClient, type CloudAuthProvider } from './http'

/** 创建绑定当前登录会话的云端客户端：动态令牌 + 401 自动续期重试。 */
export function createSessionCloudClient(): CloudClient {
  // 组装会话鉴权提供者，供 CloudClient 每次请求动态取令牌与 401 续期
  const authProvider: CloudAuthProvider = {
    // 请求前取当前有效令牌（内部按 expiresAt 提前续期）
    async getAccessToken(): Promise<string | null> {
      // 取有效会话
      const session = await ensureValidSession()
      // 未登录或刷新失败返回 null，由 CloudClient 转成可读 401
      return session?.accessToken ?? null
    },
    // 业务接口 401 时强制续期一次
    async refreshAccessToken(staleToken: string | null): Promise<string | null> {
      // 单飞强制刷新；会话失效时本地已清理并通知渲染层
      const renewed = await forceRefreshSession(staleToken)
      // 返回新令牌或 null
      return renewed?.accessToken ?? null
    }
  }
  // 返回带会话鉴权的客户端
  return new CloudClient({ baseUrl: CLOUD_BASE_URL, authProvider })
}