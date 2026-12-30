/**
 * 工作区路径比较的纯函数工具（不依赖 Electron / 数据库，供仓储层与沙盒共用）。
 * Windows 盘符与路径大小写不敏感，比较前统一转小写；Linux/macOS 保持原样。
 */
import { resolve, sep } from 'node:path'

/** 把路径规范成用于比较的形式：解析为绝对路径、去掉末尾分隔符、Windows 下转小写。 */
export function normalizePathForCompare(input: string): string {
  // 先解析成绝对路径并归一化 . 与 ..
  let resolved = resolve(input)
  // 去掉末尾多余的路径分隔符（保留根目录本身，如 C:\ 或 /）
  while (resolved.length > 1 && resolved.endsWith(sep) && !/^[A-Za-z]:[\\/]$/.test(resolved)) {
    // 逐个剥离末尾分隔符
    resolved = resolved.slice(0, -1)
  }
  // Windows 路径大小写不敏感，统一转小写比较
  if (process.platform === 'win32') return resolved.toLowerCase()
  // 其他系统保持原样
  return resolved
}

/** 判断 target 是否等于 root 或位于 root 目录树之内（仅做字面路径比较，不检查符号链接）。 */
export function isPathWithin(root: string, target: string): boolean {
  // 两边都归一化后再比较
  const normalizedRoot = normalizePathForCompare(root)
  // 目标路径同样归一化
  const normalizedTarget = normalizePathForCompare(target)
  // 完全相同算命中
  if (normalizedTarget === normalizedRoot) return true
  // 根目录以分隔符结尾时避免拼出双分隔符
  const prefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`
  // 目标必须以「根目录 + 分隔符」开头才算在目录树内
  return normalizedTarget.startsWith(prefix)
}