import { safeStorage } from 'electron'

/**
 * 本地密钥存储：只存密文，不写日志。
 * 阶段 2-3 接入保存 MCP Header、本地模型 Key。
 */
export function encryptSecret(plain: string): string {
  if (!safeStorage.isEncryptionAvailable()) return ''
  return safeStorage.encryptString(plain).toString('base64')
}

export function decryptSecret(cipher: string): string {
  if (!safeStorage.isEncryptionAvailable() || !cipher) return ''
  return safeStorage.decryptString(Buffer.from(cipher, 'base64'))
}