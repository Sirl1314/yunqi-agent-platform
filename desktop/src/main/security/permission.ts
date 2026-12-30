export interface PermissionRequest {
  toolName: string
  summary: string
  args: unknown
}

export interface PermissionResult {
  approved: boolean
  remember?: boolean
}

/**
 * 阶段 5 实现：主进程向渲染进程发 permission:request，
 * 等用户确认后再执行写文件、命令、Skill 脚本等危险操作。
 */
export async function requestPermission(_request: PermissionRequest): Promise<PermissionResult> {
  return { approved: false }
}