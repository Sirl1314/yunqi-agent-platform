import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { COLUMN_PATCHES, SCHEMA_SQL } from './schema'

export interface DbOptions {
  /** Electron userData 目录，租户库都放在它下面的 tenants/<tenant_id>/。 */
  userDataDir: string
  /** 租户 ID，决定本地库路径。 */
  tenantId: string
}

/** 按租户缓存已打开的连接，切换租户时复用，登出时按租户关闭。 */
const connections = new Map<string, DatabaseSync>()

/**
 * 打开指定租户的本地库：userData/tenants/<tenant_id>/app.db。
 *
 * 首次打开会建目录、开启 WAL 和外键、执行建表 SQL。
 * 使用 Electron 内置 node:sqlite，避免 Windows 上编译原生模块。
 * 注意：node:sqlite 在 Electron 35 仍是实验 API，升级 Electron 前要回归测试。
 */
export function openDatabase(options: DbOptions): DatabaseSync {
  // 已打开就直接复用，避免重复建表
  const existing = connections.get(options.tenantId)
  if (existing) return existing

  // 建目录：userData/tenants/<tenant_id>/
  const dir = join(options.userDataDir, 'tenants', options.tenantId)
  mkdirSync(dir, { recursive: true })

  // 打开 SQLite 文件
  const conn = new DatabaseSync(join(dir, 'app.db'))
  // WAL 提升并发读写，外键保证关联一致性
  conn.exec('PRAGMA journal_mode = WAL;')
  conn.exec('PRAGMA foreign_keys = ON;')
  // 建表（IF NOT EXISTS 幂等）
  conn.exec(SCHEMA_SQL)
  // 老库补列：逐表逐列检查是否缺少新列，缺了就 ALTER 补上
  for (const [table, patches] of Object.entries(COLUMN_PATCHES)) {
    // 读该表当前列信息
    const columns = conn.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    // 已存在的列名集合
    const names = new Set(columns.map((item) => item.name))
    // 遍历补丁，缺哪列补哪列
    for (const patch of patches) {
      // 已有该列跳过
      if (names.has(patch.column)) continue
      // 执行补列语句
      conn.exec(patch.ddl)
    }
  }
  // 会话列表按账号与更新时间查询的联合索引（补列后才能建）
  conn.exec(
    'CREATE INDEX IF NOT EXISTS idx_conversations_tenant_user ON conversations(tenant_id, user_id, updated_at)'
  )
  // 会话按项目分组查询的索引（阶段 5F 修订：依赖 COLUMN_PATCHES 补出 project_id 列，必须在补列之后建，否则老库报 no such column）
  conn.exec(
    'CREATE INDEX IF NOT EXISTS idx_conversations_project ON conversations(tenant_id, user_id, project_id, updated_at)'
  )
  // 用量日志按账号与上报状态查询的联合索引
  conn.exec(
    'CREATE INDEX IF NOT EXISTS idx_usage_logs_tenant_user ON usage_logs(tenant_id, user_id, reported)'
  )
  // 自定义智能体按账号查询的索引（依赖 COLUMN_PATCHES 补出 user_id 列，必须在补列之后建）
  conn.exec(
    'CREATE INDEX IF NOT EXISTS idx_agent_configs_scope ON agent_configs(tenant_id, user_id, updated_at)'
  )
  // 阶段 17B：长期记忆按账号与项目作用域查询的索引（依赖 COLUMN_PATCHES 补出 project_id 等列，必须在补列之后建）
  conn.exec(
    'CREATE INDEX IF NOT EXISTS idx_user_memories_project ON user_memories(tenant_id, user_id, project_id, status, updated_at)'
  )
  // 阶段 20B：进程崩溃/强杀后残留的 running 子 Agent 记录标记为 interrupted（打开租户库时执行一次）
  conn.exec(
    "UPDATE agent_subagent_runs SET status = 'interrupted', updated_at = datetime('now') WHERE status = 'running'"
  )
  // 阶段 36 修复：历史会话已绑定智能体但来源/绑定时间缺失时，按手动绑定回填，保证绑定元数据完整一致
  conn.exec(
    `UPDATE conversations
     SET agent_binding_source = 'manual',
         agent_bound_at = COALESCE(NULLIF(agent_bound_at, ''), created_at)
     WHERE agent_id IS NOT NULL
       AND agent_id <> ''
       AND (agent_binding_source IS NULL OR agent_binding_source = '')`
  )
  // 阶段 23 体验修复：为历史分支会话（标题以「（分支）」结尾且来源为空）回填父会话 ID，让旧分支也能显示徽标与说明条
  conn.exec(
    `UPDATE conversations
     SET source_conversation_id = COALESCE((
       SELECT p.id FROM conversations p
       WHERE p.tenant_id = conversations.tenant_id
         AND p.user_id = conversations.user_id
         AND p.id <> conversations.id
         AND p.title = substr(conversations.title, 1, length(conversations.title) - length('（分支）'))
       ORDER BY p.created_at ASC, p.rowid ASC
       LIMIT 1
     ), '')
     WHERE (source_conversation_id IS NULL OR source_conversation_id = '')
       AND title LIKE '%（分支）'`
  )

  // 阶段 24：清理历史内置示例 MCP / Skill 残留记录（来源 builtin-demo 或已知示例名称）
  conn.exec(
    `DELETE FROM mcp_configs
     WHERE source = 'builtin-demo'
        OR name IN ('云栖内置示例 MCP', '房产领域 Mock MCP')`
  )
  // 清理历史内置示例 Skill 包记录
  conn.exec(
    `DELETE FROM skill_packages
     WHERE source = 'builtin-demo'
        OR name IN ('housing-loan-helper', 'property-checklist-helper', 'housing-valuation-report')`
  )

  // 缓存连接
  connections.set(options.tenantId, conn)
  return conn
}

/** 关闭指定租户的库；不传则关闭全部。 */
export function closeDatabase(tenantId?: string): void {
  // 传了租户就只关这一个
  if (tenantId) {
    const conn = connections.get(tenantId)
    conn?.close()
    connections.delete(tenantId)
    return
  }
  // 没传就关全部（应用退出时用）
  for (const conn of connections.values()) conn.close()
  connections.clear()
}
