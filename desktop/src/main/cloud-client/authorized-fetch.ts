/**
 * 带会话鉴权的 fetch 适配器（用于 Vercel AI SDK 等第三方调用云端网关的场景）：
 * 主流做法是在传输层动态注入最新访问令牌，而不是在会话开始时把令牌写死在客户端实例里；
 * 收到 401 时单飞续期一次并重放原请求，保证长任务跨过 30 分钟 access token 有效期仍不中断。
 */
export interface AuthorizedFetchAuth {
  /** 取当前可用访问令牌，未登录返回 null。 */
  getAccessToken(): Promise<string | null>
  /** 云端返回 401 时强制续期，成功返回新令牌，会话已失效返回 null。 */
  refreshAccessToken(staleToken: string | null): Promise<string | null>
}

/**
 * 创建带鉴权的 fetch 函数。
 * @param auth 鉴权提供者（会话层实现）
 * @param baseFetch 底层 fetch，默认全局 fetch（测试可注入假实现）
 * @param missingTokenMessage 拿不到登录令牌时的可读错误文案
 */
export function createAuthorizedFetch(
  auth: AuthorizedFetchAuth,
  baseFetch: typeof fetch = fetch,
  missingTokenMessage = '登录状态已失效，请重新登录'
): typeof fetch {
  // 返回符合 fetch 签名的包装函数
  const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    // 取当前有效访问令牌
    const token = await auth.getAccessToken()
    // 未登录直接抛出可读错误，避免发出必然 401 的请求
    if (!token) throw new Error(missingTokenMessage)
    // 基于原始入参构造基准请求，后续重放时 clone 出独立副本（包含请求体、头、信号）
    const baseRequest = new Request(input, init)
    // 用指定令牌构造一次待发送请求：保留原请求体，只覆盖 Authorization 头
    const buildRequest = (accessToken: string): Request => {
      // 复制原始请求头
      const headers = new Headers(baseRequest.headers)
      // 写入最新 Bearer 令牌
      headers.set('Authorization', `Bearer ${accessToken}`)
      // clone 基准请求并替换请求头，保证请求体可重复读取
      return new Request(baseRequest.clone(), { headers })
    }
    // 第一次用当前令牌请求
    const first = await baseFetch(buildRequest(token))
    // 非 401 直接返回，原样交给 SDK 处理
    if (first.status !== 401) return first
    // 401：强制续期一次（会话失效时由会话层清理并通知界面）
    const renewed = await auth.refreshAccessToken(token)
    // 刷新失败或会话已失效：把原始 401 响应交给 SDK 报可读错误
    if (!renewed) return first
    // 用新令牌重放原请求一次
    return baseFetch(buildRequest(renewed))
  }
  // 类型断言与原生 fetch 签名保持一致
  return wrapped as typeof fetch
}