/**
 * 云端网关模型调用专用带鉴权 fetch：
 * 在传输层每次请求前动态注入最新登录令牌，云端返回 401（令牌过期/被提前作废）时单飞续期一次并重放原请求，
 * 解决长任务跨越 30 分钟 access token 有效期后模型请求 401 中断的问题。
 */
import { createAuthorizedFetch } from './authorized-fetch'
import { ensureValidSession, forceRefreshSession } from '../auth/session-manager'

/** 创建云端网关带鉴权 fetch（主进程启动时注册到模型工厂）。 */
export function createCloudGatewayAuthorizedFetch(): typeof fetch {
  // 复用通用带鉴权 fetch 适配器，注入会话层取令牌与单飞续期能力
  return createAuthorizedFetch(
    {
      // 请求前取当前有效会话令牌（内部按 expiresAt 自动续期）
      async getAccessToken() {
        // 取有效会话
        const session = await ensureValidSession()
        // 未登录返回 null
        return session?.accessToken ?? null
      },
      // 网关返回 401 时强制续期一次（会话失效时由会话层清理本地会话并通知渲染层弹登录框）
      async refreshAccessToken(staleToken: string | null) {
        // 单飞强制续期
        const renewed = await forceRefreshSession(staleToken)
        // 返回新令牌或 null
        return renewed?.accessToken ?? null
      }
    },
    fetch,
    '登录状态已失效，请重新登录后再使用云栖云端网关模型'
  )
}