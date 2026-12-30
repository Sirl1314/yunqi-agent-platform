/**
 * 子进程树终止工具（阶段 16A）：
 * - 统一封装 bash / Python / Skill / 容器 CLI 的取消终止逻辑，避免各模块各写一套；
 * - Windows 使用 taskkill /T /F 终止整棵进程树，Unix 使用 SIGKILL 终止子进程；
 * - 终止失败不抛出异常，保证取消路径本身不会覆盖原始取消原因。
 */
import { spawnSync, type ChildProcess } from 'node:child_process'

/** 终止子进程及其派生子进程；同步或异步失败都静默吞掉，只要不阻塞取消流程。 */
export function killProcessTree(child: ChildProcess | null | undefined): void {
  // 子进程不存在或已退出时没有可清理对象
  if (!child) return
  // Windows：优先按进程树强杀，覆盖 cmd /c 或脚本启动的子进程
  if (process.platform === 'win32') {
    // 有 pid 才尝试 taskkill；必须在杀死父 shell 前完成整树清理，否则子进程会脱离子树成为孤儿
    if (typeof child.pid === 'number' && child.pid > 0) {
      try {
        // 同步等待 taskkill，确保返回时整棵进程树已终止且工作目录锁已释放
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          // 隐藏控制台窗口
          windowsHide: true,
          // 标准输入输出全部忽略，不污染主进程日志
          stdio: 'ignore',
          // 最多等待 5 秒，避免异常环境阻塞取消流程
          timeout: 5_000
        })
      } catch {
        // taskkill 不可用时退回 child.kill
      }
    }
    // 再调用一次 child.kill 作为兜底
    try {
      // Windows 下默认强制结束
      child.kill('SIGKILL')
    } catch {
      // 进程可能已退出，忽略
    }
    // 结束 Windows 分支
    return
  }
  // Unix：先尝试终止子进程，再兜底 SIGKILL
  try {
    // 发送强制终止信号
    child.kill('SIGKILL')
  } catch {
    // 进程可能已退出，忽略
  }
}