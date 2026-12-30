/**
 * 产物存在性修复：消息产物真实存在性校验（纯函数，不依赖 Electron / 数据库）。
 * - 聊天消息里的产物卡片来自历史运行事件记录，文件可能已被后续命令或用户删除；
 * - 渲染层通过 artifacts:existing 批量查询，只为当前工作区真实存在的文件展示卡片；
 * - 校验同时做字面路径边界与真实路径（符号链接）边界，防止越权探测工作区外文件。
 */
import { existsSync, realpathSync, statSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'
import { isPathWithin } from './security/workspace-paths'
// 产物存在性修复：单次查询路径上限与渲染层共用共享常量，避免两端写死不同数字
import { ARTIFACT_EXISTENCE_QUERY_LIMIT } from '../shared/artifact-refs'

/** 把相对路径统一为 / 分隔（与产物引用 relativePath 口径一致）。 */
function toPosixRelative(root: string, absPath: string): string {
  // 计算相对工作区根目录的路径并把系统分隔符替换为正斜杠
  return relative(root, absPath).split(sep).join('/')
}

/**
 * 从候选相对路径中筛出当前工作区内真实存在的普通文件，返回规范化后的相对路径列表。
 * 不跳过隐藏文件/目录（如 .browser 截图仍可能作为消息产物展示），但绝对拒绝越界路径。
 */
export function collectExistingArtifactPaths(root: string, relativePaths: readonly string[]): string[] {
  // 工作区根目录不存在时任何候选都不可能存在，直接返回空列表
  if (!root || !existsSync(root)) return []
  // 解析工作区绝对路径作为字面边界
  const resolvedRoot = resolve(root)
  // 解析工作区真实路径作为符号链接边界（失败时退回字面路径，不阻断查询）
  let realRoot = resolvedRoot
  // 只有根目录存在时才取真实路径
  try {
    // 解析符号链接后的工作区真实根目录
    realRoot = realpathSync(resolvedRoot)
  } catch {
    // 解析失败保持字面根目录
    realRoot = resolvedRoot
  }
  // 已确认存在的规范化相对路径集合，用于去重
  const seen = new Set<string>()
  // 最终返回的存在路径列表
  const existing: string[] = []
  // 只检查上限内的候选路径，忽略非字符串项
  const candidates = Array.isArray(relativePaths) ? relativePaths.slice(0, ARTIFACT_EXISTENCE_QUERY_LIMIT) : []
  // 逐项检查候选路径
  for (const raw of candidates) {
    // 非字符串、空串或含空字符的候选直接跳过
    if (typeof raw !== 'string') continue
    // 去掉首尾空白并统一反斜杠为正斜杠
    const input = raw.trim().replace(/\\/g, '/')
    // 空路径或绝对路径直接拒绝（只接受工作区相对路径）
    if (!input || input.startsWith('/') || /^[A-Za-z]:/.test(input)) continue
    // 解析为工作区内绝对路径（resolve 会归一化 .. 与 .）
    const absPath = resolve(resolvedRoot, input)
    // 字面路径必须严格落在工作区根目录之内（等于根目录本身也拒绝）
    if (absPath === resolvedRoot || !isPathWithin(resolvedRoot, absPath)) continue
    // 文件必须存在，不存在说明已被删除或从未生成
    if (!existsSync(absPath)) continue
    // 读取真实路径与文件类型，异常时按不存在处理
    try {
      // 解析符号链接后的真实路径
      const realPath = realpathSync(absPath)
      // 真实路径必须仍在工作区真实根目录内，防止软链接逃逸
      if (realPath === realRoot || !isPathWithin(realRoot, realPath)) continue
      // 只承认普通文件，目录不当作产物
      if (!statSync(realPath).isFile()) continue
    } catch {
      // 读取文件信息失败（被并发删除、权限不足等）按不存在处理
      continue
    }
    // 生成与消息产物 relativePath 同口径的规范化相对路径
    const normalized = toPosixRelative(resolvedRoot, absPath)
    // 空路径或重复路径跳过
    if (!normalized || seen.has(normalized)) continue
    // 登记已存在路径并去重
    seen.add(normalized)
    // 加入返回列表
    existing.push(normalized)
  }
  // 返回所有当前真实存在的产物相对路径
  return existing
}