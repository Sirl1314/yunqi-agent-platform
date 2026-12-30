/**
 * 阶段 42 补强：LLM-as-judge 付费评审开关持久化。
 * - 默认关闭；按租户 + 账号隔离存储到 userData/tenants/<tenant>/users/<user>/judge-settings.json；
 * - 只有平台最高管理员可通过已鉴权 IPC 修改，避免普通用户绕过权限；
 * - 每次真正运行评审仍需界面逐次确认付费，本文件只保存“总开关”状态。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 模型/评测设置归属账号。 */
export interface JudgeSettingsOwner {
  // 租户 ID
  tenantId: string
  // 用户 ID
  userId: string
}

/** 解析当前账号的评审设置文件路径。 */
export function getJudgeSettingsPath(userDataDir: string, owner: JudgeSettingsOwner): string {
  // 与模型配置共用同一套账号目录结构，保证严格租户与账号隔离
  return join(userDataDir, 'tenants', owner.tenantId, 'users', owner.userId, 'judge-settings.json')
}

/** 读取当前账号的付费评审总开关；文件缺失或损坏时一律按关闭处理。 */
export function readJudgeStoredEnabled(userDataDir: string, owner: JudgeSettingsOwner): boolean {
  // 拼出当前账号设置路径
  const filePath = getJudgeSettingsPath(userDataDir, owner)
  try {
    // 读取 JSON 文本
    const raw = readFileSync(filePath, 'utf8')
    // 解析对象
    const parsed = JSON.parse(raw) as { enabled?: unknown }
    // 只接受布尔真值，避免脏数据误开付费调用
    return parsed?.enabled === true
  } catch {
    // 文件不存在或解析失败都按默认关闭
    return false
  }
}

/** 写入当前账号的付费评审总开关（只有显式布尔 true 才开启）。 */
export function writeJudgeStoredEnabled(
  userDataDir: string,
  owner: JudgeSettingsOwner,
  enabled: boolean
): void {
  // 拼出当前账号设置路径
  const filePath = getJudgeSettingsPath(userDataDir, owner)
  // 确保父目录存在
  mkdirSync(dirname(filePath), { recursive: true })
  // 原子性要求不高的本地小配置直接覆盖写入，内容保持可读
  writeFileSync(
    filePath,
    JSON.stringify({ enabled: enabled === true, updatedAt: new Date().toISOString() }, null, 2),
    'utf8'
  )
}