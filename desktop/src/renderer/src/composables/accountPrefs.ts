// 账号级本地偏好：把「上次用的模型」「各模型推理强度」按账号隔离存储。
// 以前用全局 key，换账号后会把上一个账号的模型偏好带过来；统一走这里读写，避免多处各拼 key。

import { useAuthStore } from '../stores/auth'

/** 拼出当前登录账号作用域下的偏好键；未登录时用 anonymous 命名空间。 */
export function accountPrefKey(name: string): string {
  // 取认证仓库，读当前账号 ID
  const auth = useAuthStore()
  // 用 userId 当命名空间，未登录时归到 anonymous
  const owner = auth.userId || 'anonymous'
  // 拼成 fang-agent:<userId>:<name>
  return `fang-agent:${owner}:${name}`
}

/** 读取当前账号的本地偏好，没有返回 null。 */
export function readAccountPref(name: string): string | null {
  // 直接读 localStorage
  return localStorage.getItem(accountPrefKey(name))
}

/** 写入当前账号的本地偏好。 */
export function writeAccountPref(name: string, value: string): void {
  // 直接写 localStorage
  localStorage.setItem(accountPrefKey(name), value)
}