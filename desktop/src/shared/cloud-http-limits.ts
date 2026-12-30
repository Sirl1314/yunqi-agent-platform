/**
 * 云端 HTTP 请求集中超时配置（阶段 61）：
 * - 所有云平台接口都必须带超时，避免云端 TCP 能连通但不回数据时请求永久挂起；
 * - 超时参数统一维护在这里，禁止在调用点散落写死毫秒数；
 * - 常规请求 30 秒，文件上传/下载（如 Skill 包）放宽到 120 秒。
 */
export const CLOUD_HTTP_LIMITS = {
  /** 常规 JSON 请求超时（毫秒）：列表、详情、鉴权、业务操作等。 */
  requestTimeoutMs: 30_000,
  /** 文件上传/下载请求超时（毫秒）：multipart 上传与安装包下载等大响应体场景。 */
  transferTimeoutMs: 120_000,
  /** 超时错误统一业务码：会话层按网络错误处理（保留本地登录态），不当作令牌失效。 */
  timeoutErrorCode: 'REQUEST_TIMEOUT',
  /** 超时错误统一提示文案。 */
  timeoutMessage: '云端服务响应超时，请稍后重试'
} as const