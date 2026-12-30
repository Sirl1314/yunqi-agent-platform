/**
 * 会话与消息仓储：所有查询和写入强制带 tenant_id + user_id，
 * 同一租户下不同账号也互相看不到对方的会话（与云端多租户隔离同原则）。
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ChatAttachmentView, ChatMessageView, ConversationView } from '@shared/models'
// 新建项目下会话时需要校验项目归属
import { getProject } from './projects'

/** 数据库里的会话行结构（snake_case）。 */
interface ConversationRow {
  // 会话主键
  id: string
  // 所属租户
  tenant_id: string
  // 所属用户
  user_id: string
  // 标题
  title: string
  // 最近使用的真实模型 ID
  model: string
  // 最近使用的模型配置 ID
  profile_id: string
  // 所属项目 ID（空串表示普通会话）
  project_id: string
  // 分支来源会话 ID（空串表示非分支会话）
  source_conversation_id?: string
  // 分支截止消息 ID（空串表示整段分叉或非分支会话）
  source_message_id?: string
  // 绑定的自定义智能体 ID（NULL 表示默认智能体）
  agent_id: string | null
  // 阶段 33：绑定来源（'' / manual / auto）
  agent_binding_source?: string
  // 阶段 33：自动绑定原因
  agent_binding_reason?: string
  // 阶段 33：最近绑定/解绑时间 ISO
  agent_bound_at?: string | null
  // 阶段 77：置顶时间 ISO（空串或 NULL 表示未置顶）
  pinned_at?: string | null
  // 消息条数
  message_count: number
  // 创建时间
  created_at: string
  // 更新时间
  updated_at: string
}

/** 数据库里的消息行结构（snake_case）。 */
interface MessageRow {
  // 消息主键
  id: string
  // 所属会话
  conversation_id: string
  // 说话方
  role: string
  // 正文
  content: string
  // 附件列表 JSON（阶段 5F 修订）
  attachments_json?: string
  // 创建时间
  created_at: string
}

/** 把会话行转成共享视图。 */
function toConversationView(row: ConversationRow): ConversationView {
  // 字段逐一映射，避免把内部列名泄漏到渲染层
  return {
    id: row.id,
    title: row.title,
    model: row.model,
    profileId: row.profile_id,
    projectId: row.project_id ?? '',
    // 分支来源信息：老库未补列时按空串兜底
    sourceConversationId: row.source_conversation_id ?? '',
    sourceMessageId: row.source_message_id ?? '',
    agentId: row.agent_id ?? '',
    // 阶段 33：绑定来源归一为三种合法值
    agentBindingSource: row.agent_binding_source === 'manual' || row.agent_binding_source === 'auto' ? row.agent_binding_source : '',
    // 阶段 33：自动绑定原因
    agentBindingReason: row.agent_binding_reason ?? '',
    // 阶段 33：最近绑定时间
    agentBoundAt: row.agent_bound_at ?? '',
    messageCount: Number(row.message_count),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // 阶段 77：老库未补列或未置顶时按空串兜底，渲染层据此判断置顶状态
    pinnedAt: row.pinned_at ?? ''
  }
}

/** 解析消息附件 JSON，非法或空值回退为空数组，避免旧数据导致读取失败。 */
function parseAttachments(raw: string | undefined): ChatAttachmentView[] {
  // 空值直接返回空数组
  if (!raw) return []
  try {
    // 解析 JSON 并确保是数组
    const parsed = JSON.parse(raw)
    // 非数组忽略
    return Array.isArray(parsed) ? (parsed as ChatAttachmentView[]) : []
  } catch {
    // JSON 损坏时按无附件处理
    return []
  }
}

/** 把消息行转成共享视图。 */
function toMessageView(row: MessageRow): ChatMessageView {
  // role 只可能是 user / assistant，这里做一次收敛
  return {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role === 'assistant' ? 'assistant' : 'user',
    content: row.content,
    // 解析并返回附件列表（老消息默认空数组）
    attachments: parseAttachments(row.attachments_json),
    createdAt: row.created_at
  }
}

/**
 * 列出当前账号的会话摘要，按最近更新倒序。
 * 传入 query 时同时搜索标题与会话内消息正文（参数化 LIKE，自动转义通配符）。
 */
export function listConversations(
  db: DatabaseSync,
  options: { tenantId: string; userId: string; query?: string; limit?: number }
): ConversationView[] {
  // 归一化搜索词，去掉首尾空白
  const keyword = (options.query ?? '').trim()
  // 单次最多返回条数，防止列表过长
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 200)
  // 没有搜索词：直接按更新时间倒序取本账号会话
  if (!keyword) {
    const rows = db
      .prepare(
        `SELECT id, tenant_id, user_id, title, model, profile_id, project_id, source_conversation_id, source_message_id,
              agent_id, agent_binding_source, agent_binding_reason, agent_bound_at, pinned_at, message_count, created_at, updated_at
         FROM conversations
         WHERE tenant_id = ? AND user_id = ?
         ORDER BY CASE WHEN pinned_at IS NULL OR pinned_at = '' THEN 1 ELSE 0 END ASC, pinned_at DESC, updated_at DESC, rowid DESC
         LIMIT ?`
      )
      .all(options.tenantId, options.userId, limit) as unknown as ConversationRow[]
    return rows.map(toConversationView)
  }
  // 转义 LIKE 通配符，让用户输入的 % 和 _ 按字面匹配
  const escaped = keyword.replace(/[\\%_]/g, (char) => `\\${char}`)
  // 两侧加 % 做包含匹配
  const pattern = `%${escaped}%`
  // 标题命中或任意消息正文命中都算匹配，结果按更新时间倒序
  const rows = db
    .prepare(
      `SELECT c.id, c.tenant_id, c.user_id, c.title, c.model, c.profile_id, c.project_id,
              c.source_conversation_id, c.source_message_id, c.agent_id, c.agent_binding_source, c.agent_binding_reason,
              c.agent_bound_at, c.pinned_at, c.message_count, c.created_at, c.updated_at
       FROM conversations c
       WHERE c.tenant_id = ? AND c.user_id = ?
         AND (c.title LIKE ? ESCAPE '\\'
              OR EXISTS (
                SELECT 1 FROM messages m
                WHERE m.conversation_id = c.id
                  AND m.tenant_id = c.tenant_id
                  AND m.user_id = c.user_id
                  AND m.content LIKE ? ESCAPE '\\'
              ))
       ORDER BY CASE WHEN c.pinned_at IS NULL OR c.pinned_at = '' THEN 1 ELSE 0 END ASC, c.pinned_at DESC, c.updated_at DESC, c.rowid DESC
       LIMIT ?`
    )
    .all(options.tenantId, options.userId, pattern, pattern, limit) as unknown as ConversationRow[]
  // 映射成共享视图
  return rows.map(toConversationView)
}

/** 按 ID 取本账号的会话，不存在或不属于当前账号返回 null。 */
export function getConversation(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  id: string
): ConversationView | null {
  // 查询强制带 tenant_id + user_id，跨账号查不到
  const row = db
    .prepare(
      `SELECT id, tenant_id, user_id, title, model, profile_id, project_id, source_conversation_id, source_message_id,
              agent_id, agent_binding_source, agent_binding_reason, agent_bound_at, pinned_at, message_count, created_at, updated_at
       FROM conversations WHERE id = ? AND tenant_id = ? AND user_id = ?`
    )
    .get(id, tenantId, userId) as unknown as ConversationRow | undefined
  // 查不到返回 null
  return row ? toConversationView(row) : null
}

/** 新建会话并回报摘要；传入 projectId 时校验项目归属并绑定为项目下会话。 */
export function createConversation(
  db: DatabaseSync,
  input: {
    tenantId: string
    userId: string
    title?: string
    model?: string
    profileId?: string
    // 所属项目 ID；不传或空串表示普通会话
    projectId?: string
    // 绑定的自定义智能体 ID；不传或空串表示默认通用智能体
    agentId?: string
    // 阶段 33：智能体绑定来源（'' / manual / auto）
    agentBindingSource?: '' | 'manual' | 'auto'
    // 阶段 33：自动绑定原因（可读中文）
    agentBindingReason?: string
  }
): ConversationView {
  // 规范化项目 ID
  const projectId = (input.projectId ?? '').trim()
  // 规范化智能体 ID（空串落库为 NULL，便于查询与解绑）
  const agentId = (input.agentId ?? '').trim()
  // 阶段 33：绑定来源只接受合法枚举；没有绑定智能体时强制空串
  // 阶段 36 修复：创建会话时若已指定智能体但调用方未传来源，默认按手动绑定处理，保证 source / bound_at 元数据不缺失
  const bindingSource = agentId ? (input.agentBindingSource === 'auto' ? 'auto' : 'manual') : ''
  // 阶段 33：自动匹配原因仅自动绑定时保存
  const bindingReason = bindingSource === 'auto' ? (input.agentBindingReason ?? '').trim().slice(0, 300) : ''
  // 阶段 33：首次绑定时间
  const boundAt = bindingSource ? new Date().toISOString() : ''
  // 指定了项目就必须存在且属于当前账号，禁止绑定到别人的项目
  if (projectId && !getProject(db, input.tenantId, input.userId, projectId)) {
    throw new Error('项目不存在或无权访问')
  }
  // 生成会话 ID
  const id = randomUUID()
  // 当前时间 ISO 字符串，保证排序稳定
  const now = new Date().toISOString()
  // 标题去掉首尾空白后截断到 60 字
  const title = (input.title ?? '').trim().slice(0, 60) || '新对话'
  // 插入会话行（项目下会话的 workspace_path 保持空串，由项目工作目录统一决定，单一事实来源）
  db.prepare(
    `INSERT INTO conversations (id, tenant_id, user_id, title, model, profile_id, project_id, agent_id,
                                  agent_binding_source, agent_binding_reason, agent_bound_at, message_count, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
  ).run(
    id,
    input.tenantId,
    input.userId,
    title,
    input.model ?? '',
    input.profileId ?? '',
    projectId,
    // 空智能体写 NULL，表示默认通用智能体
    agentId || null,
    // 阶段 33：绑定来源
    bindingSource,
    // 阶段 33：自动匹配原因
    bindingReason,
    // 阶段 33：绑定时间（未绑定时写 NULL）
    boundAt || null,
    now,
    now
  )
  // 返回刚创建的会话摘要
  return {
    id,
    title,
    model: input.model ?? '',
    profileId: input.profileId ?? '',
    projectId,
    // 新建普通会话没有分支来源
    sourceConversationId: '',
    sourceMessageId: '',
    agentId,
    // 阶段 33：新建会话时回传绑定来源与原因，保证渲染层与数据库同一事实来源
    agentBindingSource: bindingSource,
    // 自动匹配原因
    agentBindingReason: bindingReason,
    // 绑定时间
    agentBoundAt: boundAt,
    messageCount: 0,
    createdAt: now,
    updatedAt: now,
    // 阶段 77：新建会话默认未置顶
    pinnedAt: ''
  }
}

/** 从已有会话派生一个独立分支会话（阶段 17C）：复制到指定消息为止的消息、附件与待办计划快照，不复制检查点与运行记录。 */
export function forkConversation(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  sourceId: string,
  options: {
    // 分叉截止消息 ID（含该条）；不传表示复制全部消息
    upToMessageId?: string
    // 自定义分支标题；不传按「原标题（分支）」生成
    title?: string
  } = {}
): { conversation: ConversationView; copiedMessages: number } | null {
  // 先校验源会话归属
  const source = getConversation(db, tenantId, userId, sourceId)
  // 不存在或不属于当前账号直接返回 null
  if (!source) return null
  // 读取源会话全部消息（按时间与 rowid 正序）
  const sourceMessages = listMessages(db, tenantId, userId, sourceId) ?? []
  // 计算要复制的消息条数
  let copyCount = sourceMessages.length
  // 指定截止消息时只复制到该条（含）
  if (options.upToMessageId) {
    // 查找截止消息位置
    const cutIndex = sourceMessages.findIndex((message) => message.id === options.upToMessageId)
    // 消息不存在直接返回 null，由上层提示
    if (cutIndex < 0) return null
    // 截止位置之后（含）的条数
    copyCount = cutIndex + 1
  }
  // 新会话 ID
  const newId = randomUUID()
  // 当前时间
  const now = new Date().toISOString()
  // 分支标题：入参优先，否则原标题加「（分支）」，统一截断 60 字
  const rawTitle = (options.title ?? `${source.title}（分支）`).trim().slice(0, 60) || '新对话'
  // 事务内复制会话、消息与待办
  db.exec('BEGIN')
  try {
    // 插入分支会话（保留模型、项目与智能体绑定）
    db.prepare(
      `INSERT INTO conversations (id, tenant_id, user_id, title, model, profile_id, project_id, source_conversation_id, source_message_id,
                                  agent_id, agent_binding_source, agent_binding_reason, agent_bound_at, message_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      newId,
      tenantId,
      userId,
      rawTitle,
      source.model,
      source.profileId,
      source.projectId,
      // 记录分支来源：父会话与原会话 ID 保持不变，方便侧栏和聊天页解释分支关系
      sourceId,
      options.upToMessageId ?? '',
      source.agentId || null,
      // 阶段 33：分支继承父会话的绑定来源与原因
      source.agentBindingSource ?? '',
      source.agentBindingReason ?? '',
      source.agentBoundAt || null,
      copyCount,
      now,
      now
    )
    // 预编译消息插入
    const insertMessage = db.prepare(
      `INSERT INTO messages (id, conversation_id, tenant_id, user_id, role, content, attachments_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    // 逐条复制消息（生成新消息 ID，保留角色、正文、附件与原始时间顺序）
    for (const message of sourceMessages.slice(0, copyCount)) {
      // 写入新消息
      insertMessage.run(
        randomUUID(),
        newId,
        tenantId,
        userId,
        message.role,
        message.content,
        JSON.stringify(message.attachments ?? []),
        message.createdAt
      )
    }
    // 复制待办项快照（生成新 ID，保留状态、说明与排序）
    const todoRows = db
      .prepare(
        `SELECT step, status, note, sort_order, created_at, updated_at, completed_at
         FROM todo_items
         WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?
         ORDER BY sort_order ASC, rowid ASC`
      )
      .all(sourceId, tenantId, userId) as unknown as Array<{
      step: string
      status: string
      note: string
      sort_order: number
      created_at: string
      updated_at: string
      completed_at: string
    }>
    // 预编译待办写入
    const insertTodo = db.prepare(
      `INSERT INTO todo_items (id, tenant_id, user_id, conversation_id, step, status, note, sort_order, created_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    // 逐条复制待办
    for (const row of todoRows) {
      // 写入新待办行
      insertTodo.run(
        randomUUID(),
        tenantId,
        userId,
        newId,
        row.step,
        row.status,
        row.note,
        row.sort_order,
        row.created_at,
        row.updated_at,
        row.completed_at
      )
    }
    // 存在待办时复制计划阶段
    if (todoRows.length > 0) {
      // 读取源阶段
      const phaseRow = db
        .prepare('SELECT phase FROM todo_plans WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?')
        .get(sourceId, tenantId, userId) as unknown as { phase?: string } | undefined
      // 写入分支阶段（默认 plan）
      db.prepare(
        `INSERT INTO todo_plans (conversation_id, tenant_id, user_id, phase, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(newId, tenantId, userId, phaseRow?.phase === 'execute' ? 'execute' : 'plan', now, now)
    }
    // 提交事务
    db.exec('COMMIT')
    // 读取新会话摘要
    const conversation = getConversation(db, tenantId, userId, newId)
    // 理论上必然存在
    if (!conversation) throw new Error('创建分支会话失败')
    // 返回新会话与复制条数
    return { conversation, copiedMessages: copyCount }
  } catch (error) {
    // 出错回滚，避免半个分支会话
    db.exec('ROLLBACK')
    // 继续抛出交给上层转可读提示
    throw error
  }
}

/** 重命名本账号的会话；返回更新后的摘要，找不到返回 null。 */
export function renameConversation(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  id: string,
  title: string
): ConversationView | null {
  // 去掉首尾空白并限制长度，空标题不允许
  const nextTitle = title.trim().slice(0, 60)
  // 标题为空直接返回 null，由上层提示
  if (!nextTitle) return null
  // 当前时间
  const now = new Date().toISOString()
  // 带 tenant_id + user_id 条件更新，防止改到别人的会话
  const result = db
    .prepare(
      `UPDATE conversations SET title = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    )
    .run(nextTitle, now, id, tenantId, userId)
  // 没改到任何行说明会话不存在或不属于当前账号
  if (Number(result.changes) === 0) return null
  // 返回更新后的会话摘要
  return getConversation(db, tenantId, userId, id)
}

/** 阶段 77：置顶或取消置顶本账号的会话；不刷新 updated_at，避免置顶操作改变时间分组顺序。 */
export function setConversationPinned(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  id: string,
  pinned: boolean
): ConversationView | null {
  // 置顶写入当前时间，取消置顶写空串
  const pinnedAt = pinned ? new Date().toISOString() : ''
  // 带 tenant_id + user_id 条件更新，防止改到别人的会话
  const result = db
    .prepare(
      `UPDATE conversations SET pinned_at = ?
       WHERE id = ? AND tenant_id = ? AND user_id = ?`
    )
    .run(pinnedAt, id, tenantId, userId)
  // 没改到任何行说明会话不存在或不属于当前账号
  if (Number(result.changes) === 0) return null
  // 返回更新后的会话摘要
  return getConversation(db, tenantId, userId, id)
}

/** 删除本账号的会话及其全部消息；会话不存在或不属于当前账号返回 false。 */
export function deleteConversation(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  id: string
): boolean {
  // 先确认会话归属，避免删到别人的消息
  const owned = getConversation(db, tenantId, userId, id)
  // 不存在直接返回 false
  if (!owned) return false
  // 事务内先删消息再删会话，保证不留下孤儿消息
  db.exec('BEGIN')
  try {
    // 删除会话下的运行记录（同样带租户与用户条件）
    db.prepare('DELETE FROM agent_runs WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?').run(
      id,
      tenantId,
      userId
    )
    // 删除会话下的工具调用审计，避免删除会话后仍残留工具入参与结果
    db.prepare('DELETE FROM tool_calls WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?').run(
      id,
      tenantId,
      userId
    )
    // 删除会话下的待办项与计划阶段（阶段 5E，同样带租户与用户条件）
    db.prepare('DELETE FROM todo_items WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?').run(
      id,
      tenantId,
      userId
    )
    // 删除会话的待办计划阶段行
    db.prepare('DELETE FROM todo_plans WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?').run(
      id,
      tenantId,
      userId
    )
    // 阶段 5F：删除该会话的工作区「始终允许」授权，避免残留授权被其他会话复用
    db.prepare('DELETE FROM workspace_grants WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?').run(
      id,
      tenantId,
      userId
    )
    // 阶段 5F：删除该会话的越界授权审计记录
    db.prepare('DELETE FROM workspace_audit WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?').run(
      id,
      tenantId,
      userId
    )
    // 删除会话下的历史压缩摘要缓存（阶段 13 补强八，带租户与用户条件）
    db.prepare('DELETE FROM conversation_context_summaries WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?').run(
      id,
      tenantId,
      userId
    )
    // 阶段 17C：删除会话下的断点检查点，避免删除后残留可恢复任务
    db.prepare('DELETE FROM agent_checkpoints WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?').run(
      id,
      tenantId,
      userId
    )
    // 阶段 21K：同步删除该会话的检查点历史版本，避免孤儿数据残留
    db.prepare('DELETE FROM agent_checkpoint_versions WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?').run(
      id,
      tenantId,
      userId
    )
    // 阶段 33：删除会话下的路由审计与委派记录，避免孤儿数据
    db.prepare('DELETE FROM agent_route_decisions WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?').run(
      id,
      tenantId,
      userId
    )
    // 阶段 33：删除会话下的专家委派记录
    db.prepare('DELETE FROM agent_delegations WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?').run(
      id,
      tenantId,
      userId
    )
    // 删除会话下的全部消息（同样带租户与用户条件）
    db.prepare('DELETE FROM messages WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?').run(
      id,
      tenantId,
      userId
    )
    // 删除会话本身
    db.prepare('DELETE FROM conversations WHERE id = ? AND tenant_id = ? AND user_id = ?').run(
      id,
      tenantId,
      userId
    )
    // 提交事务
    db.exec('COMMIT')
  } catch (err) {
    // 出错回滚，避免半删状态
    db.exec('ROLLBACK')
    // 继续抛出交给上层
    throw err
  }
  // 删除成功
  return true
}

/** 列出某会话的全部消息（按时间正序）；会话不属于当前账号时返回 null。 */
export function listMessages(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  conversationId: string
): ChatMessageView[] | null {
  // 先校验会话归属
  const owned = getConversation(db, tenantId, userId, conversationId)
  // 会话不存在或不属于当前账号
  if (!owned) return null
  // 查询该会话消息，时间相同再按 rowid 保证写入顺序
  const rows = db
    .prepare(
      `SELECT id, conversation_id, role, content, attachments_json, created_at
       FROM messages
       WHERE conversation_id = ? AND tenant_id = ? AND user_id = ?
       ORDER BY created_at ASC, rowid ASC`
    )
    .all(conversationId, tenantId, userId) as unknown as MessageRow[]
  // 映射成共享视图
  return rows.map(toMessageView)
}

/**
 * 追加一条消息并刷新会话计数与更新时间。
 * 调用方必须已校验会话属于当前账号；返回新消息视图。
 */
export function addMessage(
  db: DatabaseSync,
  input: {
    conversationId: string
    tenantId: string
    userId: string
    role: 'user' | 'assistant'
    content: string
    // 可选指定消息 ID（助手消息用运行时 messageId，便于与 agent_runs / tool_calls 对齐）
    id?: string
    // 用户消息附带的附件列表（已复制到会话工作区 uploads 下）
    attachments?: ChatAttachmentView[]
  }
): ChatMessageView {
  // 优先使用调用方传入的 ID，否则生成消息 ID
  const id = input.id || randomUUID()
  // 当前时间
  const now = new Date().toISOString()
  // 先确认会话归属，防止往别人的会话里写消息
  const owned = getConversation(db, input.tenantId, input.userId, input.conversationId)
  // 会话不存在直接抛错，由调用方转为可读失败结果
  if (!owned) throw new Error('会话不存在或无权访问')
  // 归一化附件列表
  const attachments = input.attachments ?? []
  // 写入消息行
  db.prepare(
    `INSERT INTO messages (id, conversation_id, tenant_id, user_id, role, content, attachments_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.conversationId,
    input.tenantId,
    input.userId,
    input.role,
    input.content,
    // 附件列表序列化落库
    JSON.stringify(attachments),
    now
  )
  // 会话消息数 +1，同时刷新更新时间
  db.prepare(
    `UPDATE conversations SET message_count = message_count + 1, updated_at = ?
     WHERE id = ? AND tenant_id = ? AND user_id = ?`
  ).run(now, input.conversationId, input.tenantId, input.userId)
  // 返回新消息视图
  return {
    id,
    conversationId: input.conversationId,
    role: input.role,
    content: input.content,
    attachments,
    createdAt: now
  }
}

/** 阶段 38：按 ID 读取单条消息（同时校验租户、用户、会话归属）；不存在或不属于当前账号返回 null。 */
export function getMessage(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  conversationId: string,
  messageId: string
): ChatMessageView | null {
  // 查询条件同时带租户、用户、会话，避免跨账号或跨会话误命中
  const row = db
    .prepare(
      `SELECT id, conversation_id, role, content, attachments_json, created_at
       FROM messages
       WHERE id = ? AND conversation_id = ? AND tenant_id = ? AND user_id = ?`
    )
    .get(messageId, conversationId, tenantId, userId) as unknown as MessageRow | undefined
  // 未命中返回 null
  if (!row) return null
  // 映射成共享视图返回
  return toMessageView(row)
}

/** 阶段 38：删除单条消息并同步会话消息计数（重新生成回答前清理被替换的旧助手消息）。 */
export function deleteMessage(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  conversationId: string,
  messageId: string
): boolean {
  // 删除语句同样带完整归属条件，保证只能删当前账号自己会话里的消息
  const result = db
    .prepare(`DELETE FROM messages WHERE id = ? AND conversation_id = ? AND tenant_id = ? AND user_id = ?`)
    .run(messageId, conversationId, tenantId, userId)
  // 没有行被删除说明消息不存在或不属于当前账号
  if (Number(result.changes) === 0) return false
  // 消息计数减一（下限 0），并刷新会话更新时间
  db.prepare(
    `UPDATE conversations SET message_count = MAX(0, message_count - 1), updated_at = ?
     WHERE id = ? AND tenant_id = ? AND user_id = ?`
  ).run(new Date().toISOString(), conversationId, tenantId, userId)
  // 删除成功
  return true
}

/** 把会话绑定到指定智能体（空串表示解绑回到默认智能体），按租户 + 用户校验归属。 */
export function setConversationAgent(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  conversationId: string,
  agentId: string,
  // 阶段 33：绑定来源与自动匹配原因（不传时按手动绑定处理并清空自动原因）
  options?: { source?: '' | 'manual' | 'auto'; reason?: string }
): void {
  // 规范化智能体 ID
  const normalized = agentId.trim()
  // 绑定来源：解绑时为空串，否则只接受 manual / auto
  const source = normalized ? (options?.source === 'auto' ? 'auto' : 'manual') : ''
  // 自动匹配原因只在自动绑定时保存，限制长度
  const reason = source === 'auto' ? (options?.reason ?? '').trim().slice(0, 300) : ''
  // 当前时间，绑定与解绑都刷新时间
  const now = new Date().toISOString()
  // 带归属条件更新，空串写 NULL，同时维护绑定元数据
  db.prepare(
    `UPDATE conversations
     SET agent_id = ?, agent_binding_source = ?, agent_binding_reason = ?, agent_bound_at = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ? AND user_id = ?`
  ).run(normalized || null, source, reason, normalized ? now : null, now, conversationId, tenantId, userId)
}

/** 阶段 33：解除会话专家绑定，回到通用助手（用户点击退出/“不是这个”纠错时调用）。 */
export function clearConversationAgent(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  conversationId: string
): void {
  // 复用统一绑定入口，传空智能体同时清空来源、原因与绑定时间
  setConversationAgent(db, tenantId, userId, conversationId, '', { source: '' })
}

/** 更新会话最近使用的模型信息（模型或推理强度变化后调用）。 */
export function touchConversationModel(
  db: DatabaseSync,
  tenantId: string,
  userId: string,
  conversationId: string,
  model: string,
  profileId: string
): void {
  // 带归属条件更新模型与更新时间
  db.prepare(
    `UPDATE conversations SET model = ?, profile_id = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ? AND user_id = ?`
  ).run(model, profileId, new Date().toISOString(), conversationId, tenantId, userId)
}