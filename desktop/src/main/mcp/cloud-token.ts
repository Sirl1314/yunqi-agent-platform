/**
 * 阶段 45：云端 MCP 网关请求头占位符单一事实来源。
 * 管理器建连前会把占位符替换成当前登录账号的短期 access token，安装器只写入占位符不写真实令牌。
 */
export const CLOUD_ACCESS_TOKEN_PLACEHOLDER = '${CLOUD_ACCESS_TOKEN}'

/** 云端网关个人鉴权请求头构造器：统一 Authorization: Bearer 占位符，避免各入口重复拼接 */
export function buildCloudGatewayAuthHeaders(): Record<string, string> {
  // 返回请求头对象，值为占位符而非真实令牌
  return { Authorization: `Bearer ${CLOUD_ACCESS_TOKEN_PLACEHOLDER}` }
}