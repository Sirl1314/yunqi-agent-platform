/**
 * 固定回归集报告存储（阶段 15B）：
 * - 按 tenant_id + user_id 保存最近两次回归报告，支持看板展示与前后对比；
 * - 路径固定在 userData/tenants/<tenantId>/users/<userId>/agent-regression.json，不进项目目录；
 * - 文件损坏或字段不合法时按空状态处理，不阻塞评测看板打开。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
// 共享报告类型
import type { AgentRegressionReport, AgentRegressionState } from '../../shared/agent-regression'
// 回归执行器
import { runAgentRegressionSuite } from './regression-suite'

/** 校验值是否为合法回归报告。 */
function isRegressionReport(value: unknown): value is AgentRegressionReport {
  // 必须是对象
  if (!value || typeof value !== 'object') return false
  // 读取必要字段
  const record = value as Partial<AgentRegressionReport>
  // 校验核心字段类型
  return (
    typeof record.id === 'string' &&
    typeof record.generatedAt === 'string' &&
    typeof record.total === 'number' &&
    typeof record.passed === 'number' &&
    typeof record.failed === 'number' &&
    typeof record.score === 'number' &&
    Array.isArray(record.items)
  )
}

/** 生成当前账号的回归报告文件路径。 */
export function getAgentRegressionReportPath(
  userDataDir: string,
  scope: { tenantId: string; userId: string }
): string {
  // 按租户与账号分目录隔离，避免跨账号共享回归报告
  return join(userDataDir, 'tenants', scope.tenantId, 'users', scope.userId, 'agent-regression.json')
}

/** 读取最近两次回归报告状态；不存在或损坏返回空状态。 */
export function readAgentRegressionState(filePath: string): AgentRegressionState {
  // 文件不存在返回空状态
  if (!existsSync(filePath)) return { latest: null, previous: null }
  try {
    // 解析 JSON
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<AgentRegressionState>
    // 返回校验后的报告，非法项按 null 处理
    return {
      latest: isRegressionReport(parsed.latest) ? parsed.latest : null,
      previous: isRegressionReport(parsed.previous) ? parsed.previous : null
    }
  } catch {
    // 损坏文件按空状态处理
    return { latest: null, previous: null }
  }
}

/** 把新报告写入存储：新报告成为 latest，原 latest 变为 previous。 */
export function saveAgentRegressionReport(filePath: string, report: AgentRegressionReport): AgentRegressionState {
  // 读取当前状态
  const current = readAgentRegressionState(filePath)
  // 组装新状态
  const next: AgentRegressionState = { latest: report, previous: current.latest }
  try {
    // 确保父目录存在
    mkdirSync(dirname(filePath), { recursive: true })
    // 写回 JSON
    writeFileSync(filePath, JSON.stringify(next, null, 2), 'utf8')
  } catch {
    // 写入失败时不抛错，至少把本次结果返回给界面
  }
  // 返回最新状态
  return next
}

/** 运行固定回归集并保存报告，返回最新状态。 */
export async function runAndSaveAgentRegression(filePath: string): Promise<AgentRegressionState> {
  // 读取当前状态
  const current = readAgentRegressionState(filePath)
  // 执行回归任务
  const report = await runAgentRegressionSuite()
  // 组装新状态
  const next: AgentRegressionState = { latest: report, previous: current.latest }
  try {
    // 确保父目录存在
    mkdirSync(dirname(filePath), { recursive: true })
    // 写回 JSON
    writeFileSync(filePath, JSON.stringify(next, null, 2), 'utf8')
  } catch {
    // 写入失败不吞掉本次结果，界面仍可展示
  }
  // 返回新状态
  return next
}