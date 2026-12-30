/**
 * 桌面端本地存储设计（阶段 3 规划，阶段 4 B2 落地会话与消息）。
 *
 * 阶段 4 起会话正文直接落 SQLite（messages 表），与 conversations 索引同库同事务，
 * 避免 JSONL 与 SQLite 双写造成两处数据不一致（单一事实来源）。
 *
 * SQLite 表（app.db，按租户分库，所有行带 tenant_id + user_id 做账号隔离）：
 *   conversations  (id, tenant_id, user_id, title, model, profile_id, agent_id, message_count, ...)
 *   messages       (id, conversation_id, tenant_id, user_id, role, content, created_at)
 *   agent_configs / mcp_configs / skill_packages / usage_logs / drafts
 *   user_memories / tool_permission_rules（阶段 7 通用 Agent 增强；阶段 17B 增加记忆作用域/来源/置信度/衰减字段）
 */
export const LOCAL_SCHEMA_VERSION = 30

/** 建表语句：每个租户的 app.db 首次打开时执行，全部用 IF NOT EXISTS 保证幂等。 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  profile_id TEXT NOT NULL DEFAULT '',
  agent_id TEXT,
  -- 阶段 33：智能体绑定来源（'' 未绑定 / 'manual' 手动选择 / 'auto' 路由自动匹配）
  agent_binding_source TEXT NOT NULL DEFAULT '',
  -- 阶段 33：自动绑定的可读原因，用于条带悬停提示与纠错审计
  agent_binding_reason TEXT NOT NULL DEFAULT '',
  -- 阶段 33：最近一次绑定/解绑时间 ISO
  agent_bound_at TEXT,
  workspace_path TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL DEFAULT '',
  -- 阶段 23 体验修复：分支来源会话 ID（空串表示普通会话）
  source_conversation_id TEXT NOT NULL DEFAULT '',
  -- 阶段 23 体验修复：分支截止消息 ID（空串表示整段分叉或普通会话）
  source_message_id TEXT NOT NULL DEFAULT '',
  -- 阶段 77：会话置顶时间 ISO（空串表示未置顶，有值时侧栏置顶分组展示）
  pinned_at TEXT NOT NULL DEFAULT '',
  message_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_conversations_tenant ON conversations(tenant_id);
CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  -- 阶段 5F 修订：用户上传附件（已复制进会话工作区 uploads 的 JSON 数组）
  attachments_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_tenant_user ON messages(tenant_id, user_id);

-- 阶段 13 补强八：会话历史压缩摘要缓存（按租户 + 用户 + 会话隔离；记录已压缩消息数与摘要正文）
CREATE TABLE IF NOT EXISTS conversation_context_summaries (
  conversation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  summarized_count INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_context_summaries_scope ON conversation_context_summaries(tenant_id, user_id);

-- 阶段 32：会话记忆引用（记录本次会话提示词召回 / 工具检索 / 工具保存过的长期记忆，供对话摘要面板聚合）
CREATE TABLE IF NOT EXISTS conversation_memory_refs (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  -- 首次引用方式：recall=提示词召回 / search=工具检索 / save=工具保存
  source TEXT NOT NULL DEFAULT 'recall',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (conversation_id, memory_id)
);
CREATE INDEX IF NOT EXISTS idx_conversation_memory_refs_scope ON conversation_memory_refs(tenant_id, user_id, conversation_id);

-- 阶段 13 修订：自定义智能体配置（按租户 + 用户隔离；工具列存 MCP 工具白名单，留空=全部；技能列存 Skill 名称白名单，留空=全部）
CREATE TABLE IF NOT EXISTS agent_configs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  system_prompt TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  profile_id TEXT NOT NULL DEFAULT '',
  temperature REAL NOT NULL DEFAULT 0.7,
  tools_json TEXT NOT NULL DEFAULT '[]',
  skills_json TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'local',
  cloud_agent_id TEXT NOT NULL DEFAULT '',
  -- 阶段 33：路由与专长卡片字段（业务域、自动匹配开关、接管策略、优先级、别名/示例/边界）
  domain TEXT NOT NULL DEFAULT '',
  routing_enabled INTEGER NOT NULL DEFAULT 1,
  routing_handoff_policy TEXT NOT NULL DEFAULT 'auto',
  routing_priority INTEGER NOT NULL DEFAULT 0,
  routing_aliases_json TEXT NOT NULL DEFAULT '[]',
  routing_examples_json TEXT NOT NULL DEFAULT '[]',
  routing_negative_examples_json TEXT NOT NULL DEFAULT '[]',
  routing_when_to_use TEXT NOT NULL DEFAULT '',
  routing_when_not_to_use TEXT NOT NULL DEFAULT '',
  -- 阶段 37：智能体声明的单轮联网搜索次数上限（NULL 表示跟随工作模式默认）
  search_max_calls INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_configs_tenant ON agent_configs(tenant_id);

-- 阶段 33：主对话路由审计（每条用户回合一条决策记录，强制 tenant_id + user_id 隔离）
CREATE TABLE IF NOT EXISTS agent_route_decisions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL DEFAULT '',
  -- 决策：explicit / general / handoff / delegate / fallback / correction
  decision TEXT NOT NULL DEFAULT 'general',
  -- 命中或尝试命中的专家 ID（可为空）
  agent_id TEXT NOT NULL DEFAULT '',
  -- 路由模式快照：smart / delegate_only / manual
  mode TEXT NOT NULL DEFAULT 'smart',
  -- 置信度与候选 margin（0~1）
  confidence REAL NOT NULL DEFAULT 0,
  margin REAL NOT NULL DEFAULT 0,
  -- 可读中文原因（不存内部系统提示词）
  reason TEXT NOT NULL DEFAULT '',
  -- 路由来源：explicit / lexical / llm / fallback / user_correction
  router_kind TEXT NOT NULL DEFAULT '',
  -- 候选卡片与分数快照 JSON
  candidates_json TEXT NOT NULL DEFAULT '[]',
  -- 路由分类模型耗时与 token 用量
  latency_ms INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_route_decisions_scope ON agent_route_decisions(tenant_id, user_id, conversation_id, created_at);

-- 阶段 33：专家委派记录（agents-as-tools 每次子任务一行，用于恢复与时间线还原）
CREATE TABLE IF NOT EXISTS agent_delegations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL DEFAULT '',
  parent_run_id TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL DEFAULT '',
  agent_id TEXT NOT NULL DEFAULT '',
  agent_name TEXT NOT NULL DEFAULT '',
  task TEXT NOT NULL DEFAULT '',
  context_json TEXT NOT NULL DEFAULT '{}',
  -- 状态：running / completed / failed / interrupted / timeout
  status TEXT NOT NULL DEFAULT 'running',
  report_json TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT '',
  depth INTEGER NOT NULL DEFAULT 1,
  started_at TEXT NOT NULL DEFAULT '',
  finished_at TEXT NOT NULL DEFAULT '',
  token_usage_json TEXT NOT NULL DEFAULT '{}',
  trace_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_agent_delegations_scope ON agent_delegations(tenant_id, user_id, conversation_id, started_at);

-- 阶段 33：智能体路由设置（按账号一行 JSON，主进程与设置页共用同一份事实来源）
CREATE TABLE IF NOT EXISTS agent_routing_settings (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  settings_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tenant_id, user_id)
);

-- 阶段 63：通用智能体配置（按账号一行 JSON，提示词/模型/工具白名单与设置页共用同一份事实来源）
CREATE TABLE IF NOT EXISTS general_agent_settings (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  config_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tenant_id, user_id)
);

-- 阶段 16D：自定义子 Agent 定义（按租户 + 用户隔离；支持提示词、模型、工具、只读/可写模式与权限模式）
CREATE TABLE IF NOT EXISTS subagent_configs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  system_prompt TEXT NOT NULL DEFAULT '',
  profile_id TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'readonly',
  permission_mode TEXT NOT NULL DEFAULT 'inherit',
  temperature REAL NOT NULL DEFAULT 0.7,
  tools_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_subagent_configs_scope ON subagent_configs(tenant_id, user_id);

CREATE TABLE IF NOT EXISTS mcp_configs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  transport TEXT NOT NULL DEFAULT 'stdio',
  command TEXT NOT NULL DEFAULT '',
  args_json TEXT NOT NULL DEFAULT '[]',
  env_encrypted TEXT NOT NULL DEFAULT '',
  cwd TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  headers_json TEXT NOT NULL DEFAULT '{}',
  headers_encrypted TEXT NOT NULL DEFAULT '',
  -- 阶段 20F：OAuth 设置 JSON（端点/clientId/scopes 等非敏感字段，clientSecret 不落明文）
  oauth_json TEXT NOT NULL DEFAULT '{}',
  -- 阶段 20F：OAuth clientSecret 密文（safeStorage 加密，空串表示未配置）
  oauth_secret_encrypted TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 0,
  trust_level TEXT NOT NULL DEFAULT 'community',
  source TEXT NOT NULL DEFAULT 'manual',
  version TEXT NOT NULL DEFAULT '',
  -- 阶段 25：官方市场条目 ID（用于订阅权益校验与按任务完成计次，非市场来源为空）
  market_item_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mcp_configs_tenant ON mcp_configs(tenant_id);

CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL DEFAULT '',
  call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  server_id TEXT NOT NULL DEFAULT '',
  args_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT NOT NULL DEFAULT 'null',
  ok INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tool_calls_tenant_user ON tool_calls(tenant_id, user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_tool_calls_conversation ON tool_calls(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  started_at TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  events_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_runs_message ON agent_runs(message_id);
CREATE INDEX IF NOT EXISTS idx_agent_runs_conversation ON agent_runs(conversation_id, created_at);

-- 阶段 14C：主循环工具轮次检查点（按租户 + 用户 + 会话保存，支持中断/失败后从下一步继续执行）
CREATE TABLE IF NOT EXISTS agent_checkpoints (
  conversation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  run_id TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL DEFAULT '',
  step INTEGER NOT NULL DEFAULT 0,
  messages_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_checkpoints_scope ON agent_checkpoints(tenant_id, user_id);

-- 阶段 21K：检查点多版本历史（每次工具轮次完成后追加一行，可回滚到更早一步续跑；按会话保留最近 N 版）
CREATE TABLE IF NOT EXISTS agent_checkpoint_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  run_id TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL DEFAULT '',
  step INTEGER NOT NULL DEFAULT 0,
  messages_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_checkpoint_versions_scope
  ON agent_checkpoint_versions(tenant_id, user_id, conversation_id, id);

-- 阶段 5E：会话级待办/计划项（仅复杂任务由模型显式创建，按租户+用户+会话隔离）
CREATE TABLE IF NOT EXISTS todo_items (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL,
  step TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  note TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_todo_items_scope ON todo_items(tenant_id, user_id, conversation_id, sort_order);

-- 阶段 5E：会话当前计划阶段（plan 规划等待确认 / execute 执行中），无计划时不建行
CREATE TABLE IF NOT EXISTS todo_plans (
  conversation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  phase TEXT NOT NULL DEFAULT 'plan',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_todo_plans_scope ON todo_plans(tenant_id, user_id, conversation_id);

-- 阶段 5F 修订：项目（工作目录 + 项目内会话分组，按租户 + 用户隔离）
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  workspace_path TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_projects_scope ON projects(tenant_id, user_id, updated_at);
-- 说明：会话表项目分组索引依赖旧库补列 project_id，放到 client.ts 补列完成后再建，避免老库启动时报 no such column

-- 阶段 5F：会话工作区「始终允许」授权（按租户+用户+会话隔离，记录被授权的工作区外绝对路径）
CREATE TABLE IF NOT EXISTS workspace_grants (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL,
  path TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_grants_unique ON workspace_grants(tenant_id, user_id, conversation_id, path);
CREATE INDEX IF NOT EXISTS idx_workspace_grants_scope ON workspace_grants(tenant_id, user_id, conversation_id);

-- 阶段 5F：工作区越界授权审计（允许一次 / 始终允许 / 拒绝 均留痕）
CREATE TABLE IF NOT EXISTS workspace_audit (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL,
  call_id TEXT NOT NULL DEFAULT '',
  tool_name TEXT NOT NULL DEFAULT '',
  target_path TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_workspace_audit_scope ON workspace_audit(tenant_id, user_id, conversation_id, created_at);

CREATE TABLE IF NOT EXISTS skill_packages (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  manifest_json TEXT NOT NULL DEFAULT '{}',
  dir_path TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 0,
  trust_level TEXT NOT NULL DEFAULT 'community',
  source TEXT NOT NULL DEFAULT 'manual',
  -- 阶段 25：官方市场条目 ID（用于订阅权益校验与按任务完成计次，非市场来源为空）
  market_item_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_skill_packages_tenant ON skill_packages(tenant_id);

-- 阶段 5G：市场安装与在线导入审计（按租户 + 用户隔离，记录来源、信任等级与确认决策）
CREATE TABLE IF NOT EXISTS market_install_history (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  item_type TEXT NOT NULL DEFAULT '',
  item_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  trust_level TEXT NOT NULL DEFAULT 'community',
  action TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_market_install_history_scope ON market_install_history(tenant_id, user_id, created_at);

CREATE TABLE IF NOT EXISTS usage_logs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT,
  model TEXT NOT NULL DEFAULT '',
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT NOT NULL DEFAULT '',
  reported INTEGER NOT NULL DEFAULT 0,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_usage_logs_tenant ON usage_logs(tenant_id);

-- 阶段 7：用户长期记忆（按租户 + 用户隔离，模型可通过 memory_* 工具读写，系统提示词自动注入最近记忆）
-- 阶段 17B：增加项目作用域、来源、置信度/重要度、访问统计、替代状态与衰减排序所需字段
CREATE TABLE IF NOT EXISTS user_memories (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL DEFAULT '',
  source_conversation_id TEXT NOT NULL DEFAULT '',
  source_kind TEXT NOT NULL DEFAULT 'manual',
  confidence REAL NOT NULL DEFAULT 0.8,
  importance REAL NOT NULL DEFAULT 0.5,
  last_used_at TEXT NOT NULL DEFAULT '',
  use_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  superseded_by TEXT NOT NULL DEFAULT '',
  superseded_at TEXT NOT NULL DEFAULT '',
  -- 阶段 20D：语义向量 JSON 数组（空串表示未计算，召回时惰性补算回写）
  embedding TEXT NOT NULL DEFAULT '',
  -- 阶段 20D：向量对应的模型名（与当前模型不一致时视为过期，重算）
  embedding_model TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_user_memories_scope ON user_memories(tenant_id, user_id, updated_at);

-- 阶段 17B：长期记忆写入审计（新增/更新/冲突替代/删除/清空均留痕，按租户 + 用户隔离）
CREATE TABLE IF NOT EXISTS memory_audits (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  memory_id TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_memory_audits_scope ON memory_audits(tenant_id, user_id, created_at);

-- 阶段 7：工具级细粒度权限规则（按租户 + 用户 + 工具名 + 参数前缀匹配，用户点「始终允许」时写入）
CREATE TABLE IF NOT EXISTS tool_permission_rules (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  tool_name TEXT NOT NULL,
  pattern TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL DEFAULT 'allow',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tool_permission_rules_unique ON tool_permission_rules(tenant_id, user_id, tool_name, pattern);

-- 阶段 8：定时 / 后台任务（按租户 + 用户隔离，进程重启后恢复调度并保留运行历史）
CREATE TABLE IF NOT EXISTS scheduled_tasks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  prompt TEXT NOT NULL DEFAULT '',
  schedule_kind TEXT NOT NULL DEFAULT 'once',
  schedule_expr TEXT NOT NULL DEFAULT '',
  profile_id TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'craft',
  permission_mode TEXT NOT NULL DEFAULT 'on_demand',
  project_id TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'idle',
  next_run_at TEXT NOT NULL DEFAULT '',
  last_run_at TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  last_conversation_id TEXT NOT NULL DEFAULT '',
  -- 阶段 13 补强七：正在执行时创建的会话 ID 与开始时间，用于进程强杀后标记孤儿会话并写入失败历史
  running_conversation_id TEXT NOT NULL DEFAULT '',
  running_started_at TEXT NOT NULL DEFAULT '',
  last_result TEXT NOT NULL DEFAULT '',
  run_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_scope ON scheduled_tasks(tenant_id, user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due ON scheduled_tasks(enabled, status, next_run_at);

-- 阶段 8：定时任务每次运行历史（只保留最近记录，便于设置页查看结果与错误）
CREATE TABLE IF NOT EXISTS scheduled_task_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'success',
  conversation_id TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL DEFAULT '',
  finished_at TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  result TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_task ON scheduled_task_runs(tenant_id, user_id, task_id, created_at);

CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_drafts_tenant ON drafts(tenant_id);

-- 阶段 16C：生命周期 Hooks（按租户 + 用户隔离；命令与参数分列存储，执行时不经过 shell 拼接）
CREATE TABLE IF NOT EXISTS agent_hooks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  event TEXT NOT NULL,
  matcher TEXT NOT NULL DEFAULT '',
  command TEXT NOT NULL,
  args_json TEXT NOT NULL DEFAULT '[]',
  timeout_ms INTEGER NOT NULL DEFAULT 5000,
  enabled INTEGER NOT NULL DEFAULT 1,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_hooks_scope ON agent_hooks(tenant_id, user_id, event);

-- 阶段 18B：Agent 运行 Trace（一次运行一条，参考 OpenTelemetry trace 语义，按租户 + 用户 + 会话隔离）
CREATE TABLE IF NOT EXISTS agent_traces (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'running',
  started_at TEXT NOT NULL DEFAULT '',
  ended_at TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  span_count INTEGER NOT NULL DEFAULT 0,
  error_span_count INTEGER NOT NULL DEFAULT 0,
  attributes_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_traces_scope ON agent_traces(tenant_id, user_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_traces_message ON agent_traces(message_id);

-- 阶段 18B：Trace 下的 Span 明细（parent_span_id 形成调用树，属性统一 JSON 存储）
CREATE TABLE IF NOT EXISTS agent_spans (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  parent_span_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'agent',
  status TEXT NOT NULL DEFAULT 'unset',
  started_at TEXT NOT NULL DEFAULT '',
  ended_at TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  attributes_json TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_spans_trace ON agent_spans(trace_id, started_at);
CREATE INDEX IF NOT EXISTS idx_agent_spans_scope ON agent_spans(tenant_id, user_id);

-- 阶段 20B：子 Agent 会话运行记录（按租户 + 用户 + 会话隔离）
-- id 即子 Agent 会话 ID（session_id），前台/后台运行共用，支持携带历史继续（对齐 Claude Agent SDK resume）
CREATE TABLE IF NOT EXISTS agent_subagent_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL,
  agent TEXT NOT NULL DEFAULT '',
  run_mode TEXT NOT NULL DEFAULT 'foreground',
  status TEXT NOT NULL DEFAULT 'running',
  task_summary TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL DEFAULT '',
  messages_json TEXT NOT NULL DEFAULT '[]',
  tool_count INTEGER NOT NULL DEFAULT 0,
  consumed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_subagent_runs_scope ON agent_subagent_runs(tenant_id, user_id, conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_subagent_runs_status ON agent_subagent_runs(status);

-- 阶段 20F：MCP OAuth 凭证缓存（按连接 + 租户 + 用户隔离；令牌由 key-store 加密后以密文落库）
-- 对齐 Claude Code 插件 OAuth：浏览器授权码 + PKCE 完成后缓存 access/refresh，过期自动刷新
CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
  conn_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT '',
  user_id TEXT NOT NULL DEFAULT '',
  access_token TEXT NOT NULL DEFAULT '',
  refresh_token TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL DEFAULT 0,
  scope TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (conn_id, tenant_id, user_id)
);

-- 阶段 40：线上质量评估表（每轮运行结束后由确定性规则评估器写入，按租户 + 账号隔离）
CREATE TABLE IF NOT EXISTS agent_quality_evaluations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL DEFAULT '',
  trace_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'healthy',
  score INTEGER NOT NULL DEFAULT 100,
  labels_json TEXT NOT NULL DEFAULT '[]',
  metrics_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_quality_scope ON agent_quality_evaluations(tenant_id, user_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_quality_message ON agent_quality_evaluations(tenant_id, user_id, message_id);

-- 阶段 40：用户对助手回答的 👍/👎 反馈表（按租户 + 账号隔离，一条消息最多一条有效反馈）
CREATE TABLE IF NOT EXISTS message_feedback (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL DEFAULT '',
  rating TEXT NOT NULL DEFAULT 'none',
  reasons_json TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_message_feedback_scope ON message_feedback(tenant_id, user_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_message_feedback_message ON message_feedback(tenant_id, user_id, message_id);

-- 阶段 42：失败运行一键沉淀的离线评测 Dataset 任务表（按租户 + 账号隔离）
CREATE TABLE IF NOT EXISTS agent_eval_dataset_tasks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'issue',
  source_message_id TEXT NOT NULL DEFAULT '',
  source_trace_id TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  labels_json TEXT NOT NULL DEFAULT '[]',
  task_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_eval_dataset_scope ON agent_eval_dataset_tasks(tenant_id, user_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_eval_dataset_source ON agent_eval_dataset_tasks(tenant_id, user_id, source_message_id);

-- 阶段 42：LLM-as-judge 评审运行记录表（仅在显式付费确认后写入）
CREATE TABLE IF NOT EXISTS agent_judge_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  model_label TEXT NOT NULL DEFAULT '',
  paid INTEGER NOT NULL DEFAULT 1,
  summary_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_judge_runs_scope ON agent_judge_runs(tenant_id, user_id, created_at);
`

/**
 * 旧库升级补丁：老版本 app.db 缺少的列逐列检查并 ALTER TABLE 补齐，保证已安装用户不丢数据。
 * 键是表名，值是待补列清单。
 */
export const COLUMN_PATCHES: Record<string, Array<{ column: string; ddl: string }>> = {
  // 会话表：归属用户与最近使用的模型配置 ID
  conversations: [
    // 归属用户：老库补列后默认空串，不会被任何登录账号误读
    { column: 'user_id', ddl: "ALTER TABLE conversations ADD COLUMN user_id TEXT NOT NULL DEFAULT ''" },
    // 会话最近使用的模型配置 ID
    { column: 'profile_id', ddl: "ALTER TABLE conversations ADD COLUMN profile_id TEXT NOT NULL DEFAULT ''" },
    // 阶段 5F：会话绑定的工作区根目录（空串时首次使用自动落到默认会话工作区）
    { column: 'workspace_path', ddl: "ALTER TABLE conversations ADD COLUMN workspace_path TEXT NOT NULL DEFAULT ''" },
    // 阶段 5F 修订：会话所属项目 ID（空串表示普通会话，非空表示项目下会话）
    { column: 'project_id', ddl: "ALTER TABLE conversations ADD COLUMN project_id TEXT NOT NULL DEFAULT ''" },
    // 阶段 23 体验修复：分支来源会话 ID，用于在侧栏与聊天页明确标出分支关系
    { column: 'source_conversation_id', ddl: "ALTER TABLE conversations ADD COLUMN source_conversation_id TEXT NOT NULL DEFAULT ''" },
    // 阶段 23 体验修复：分支截止消息 ID，用于保留从哪条消息分叉的来源信息
    { column: 'source_message_id', ddl: "ALTER TABLE conversations ADD COLUMN source_message_id TEXT NOT NULL DEFAULT ''" },
    // 阶段 33：智能体绑定来源（'' / manual / auto）
    { column: 'agent_binding_source', ddl: "ALTER TABLE conversations ADD COLUMN agent_binding_source TEXT NOT NULL DEFAULT ''" },
    // 阶段 33：自动绑定原因（可读中文）
    { column: 'agent_binding_reason', ddl: "ALTER TABLE conversations ADD COLUMN agent_binding_reason TEXT NOT NULL DEFAULT ''" },
    // 阶段 33：最近绑定/解绑时间 ISO
    { column: 'agent_bound_at', ddl: 'ALTER TABLE conversations ADD COLUMN agent_bound_at TEXT' },
    // 阶段 77：会话置顶时间 ISO（老库补列后默认空串，全部会话按未置顶展示）
    { column: 'pinned_at', ddl: "ALTER TABLE conversations ADD COLUMN pinned_at TEXT NOT NULL DEFAULT ''" }
  ],
  // 定时任务表：阶段 13 补强七给运行中任务记录孤儿会话与开始时间
  scheduled_tasks: [
    // 正在执行时创建的会话 ID
    { column: 'running_conversation_id', ddl: "ALTER TABLE scheduled_tasks ADD COLUMN running_conversation_id TEXT NOT NULL DEFAULT ''" },
    // 本次运行开始时间 ISO
    { column: 'running_started_at', ddl: "ALTER TABLE scheduled_tasks ADD COLUMN running_started_at TEXT NOT NULL DEFAULT ''" }
  ],
  // 智能体配置表：阶段 13 补账号归属、描述、模型配置 ID 与温度
  agent_configs: [
    // 归属用户，做账号隔离
    { column: 'user_id', ddl: "ALTER TABLE agent_configs ADD COLUMN user_id TEXT NOT NULL DEFAULT ''" },
    // 智能体描述
    { column: 'description', ddl: "ALTER TABLE agent_configs ADD COLUMN description TEXT NOT NULL DEFAULT ''" },
    // 绑定的模型配置 ID
    { column: 'profile_id', ddl: "ALTER TABLE agent_configs ADD COLUMN profile_id TEXT NOT NULL DEFAULT ''" },
    // 采样温度（0~1）
    { column: 'temperature', ddl: 'ALTER TABLE agent_configs ADD COLUMN temperature REAL NOT NULL DEFAULT 0.7' },
    // 阶段 27：配置来源 local=用户自建 / official=官方智能体只读材质化缓存
    { column: 'source', ddl: "ALTER TABLE agent_configs ADD COLUMN source TEXT NOT NULL DEFAULT 'local'" },
    // 阶段 27：来源官方智能体云端 ID
    { column: 'cloud_agent_id', ddl: "ALTER TABLE agent_configs ADD COLUMN cloud_agent_id TEXT NOT NULL DEFAULT ''" },
    // 阶段 33：业务域（估价 / 报告 / 客户 / 房源 / 合同 等）
    { column: 'domain', ddl: "ALTER TABLE agent_configs ADD COLUMN domain TEXT NOT NULL DEFAULT ''" },
    // 阶段 33：是否允许被路由召回（1 允许 / 0 关闭）
    { column: 'routing_enabled', ddl: 'ALTER TABLE agent_configs ADD COLUMN routing_enabled INTEGER NOT NULL DEFAULT 1' },
    // 阶段 33：接管策略 auto / delegate_only / manual
    { column: 'routing_handoff_policy', ddl: "ALTER TABLE agent_configs ADD COLUMN routing_handoff_policy TEXT NOT NULL DEFAULT 'auto'" },
    // 阶段 33：同分排序优先级
    { column: 'routing_priority', ddl: 'ALTER TABLE agent_configs ADD COLUMN routing_priority INTEGER NOT NULL DEFAULT 0' },
    // 阶段 33：别名列表 JSON
    { column: 'routing_aliases_json', ddl: "ALTER TABLE agent_configs ADD COLUMN routing_aliases_json TEXT NOT NULL DEFAULT '[]'" },
    // 阶段 33：典型用户说法 JSON
    { column: 'routing_examples_json', ddl: "ALTER TABLE agent_configs ADD COLUMN routing_examples_json TEXT NOT NULL DEFAULT '[]'" },
    // 阶段 33：不适用反例 JSON
    { column: 'routing_negative_examples_json', ddl: "ALTER TABLE agent_configs ADD COLUMN routing_negative_examples_json TEXT NOT NULL DEFAULT '[]'" },
    // 阶段 33：适用场景说明
    { column: 'routing_when_to_use', ddl: "ALTER TABLE agent_configs ADD COLUMN routing_when_to_use TEXT NOT NULL DEFAULT ''" },
    // 阶段 33：不适用场景说明
    { column: 'routing_when_not_to_use', ddl: "ALTER TABLE agent_configs ADD COLUMN routing_when_not_to_use TEXT NOT NULL DEFAULT ''" },
    // 阶段 37：智能体声明的单轮联网搜索次数上限（NULL 表示跟随工作模式默认）
    { column: 'search_max_calls', ddl: 'ALTER TABLE agent_configs ADD COLUMN search_max_calls INTEGER' }
  ],
  // 消息表：阶段 5F 修订补附件列表列（用户上传文件/图片复制到工作区后落库）
  messages: [
    // 附件 JSON 数组：老库补列后默认空数组
    { column: 'attachments_json', ddl: "ALTER TABLE messages ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'" }
  ],
  // MCP 配置表：阶段 5 补齐 stdio 字段、账号归属、信任等级与密钥密文列
  mcp_configs: [
    // 归属用户，做账号隔离
    { column: 'user_id', ddl: "ALTER TABLE mcp_configs ADD COLUMN user_id TEXT NOT NULL DEFAULT ''" },
    // stdio 启动命令
    { column: 'command', ddl: "ALTER TABLE mcp_configs ADD COLUMN command TEXT NOT NULL DEFAULT ''" },
    // stdio 启动参数 JSON 数组
    { column: 'args_json', ddl: "ALTER TABLE mcp_configs ADD COLUMN args_json TEXT NOT NULL DEFAULT '[]'" },
    // stdio 环境变量密文
    { column: 'env_encrypted', ddl: "ALTER TABLE mcp_configs ADD COLUMN env_encrypted TEXT NOT NULL DEFAULT ''" },
    // stdio 工作目录
    { column: 'cwd', ddl: "ALTER TABLE mcp_configs ADD COLUMN cwd TEXT NOT NULL DEFAULT ''" },
    // 远程请求头密文（新列，不复用旧 headers_json）
    { column: 'headers_encrypted', ddl: "ALTER TABLE mcp_configs ADD COLUMN headers_encrypted TEXT NOT NULL DEFAULT ''" },
    // 阶段 20F：OAuth 设置 JSON（端点/clientId/scopes，clientSecret 不落明文）
    { column: 'oauth_json', ddl: "ALTER TABLE mcp_configs ADD COLUMN oauth_json TEXT NOT NULL DEFAULT '{}'" },
    // 阶段 20F：OAuth clientSecret 密文（safeStorage 加密）
    { column: 'oauth_secret_encrypted', ddl: "ALTER TABLE mcp_configs ADD COLUMN oauth_secret_encrypted TEXT NOT NULL DEFAULT ''" },
    // 信任等级：official / verified / community
    { column: 'trust_level', ddl: "ALTER TABLE mcp_configs ADD COLUMN trust_level TEXT NOT NULL DEFAULT 'community'" },
    // 来源标识
    { column: 'source', ddl: "ALTER TABLE mcp_configs ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'" },
    // 版本号
    { column: 'version', ddl: "ALTER TABLE mcp_configs ADD COLUMN version TEXT NOT NULL DEFAULT ''" },
    // 阶段 25：官方市场条目 ID（用于订阅校验与任务计次）
    { column: 'market_item_id', ddl: "ALTER TABLE mcp_configs ADD COLUMN market_item_id TEXT NOT NULL DEFAULT ''" },
    // 更新时间
    { column: 'updated_at', ddl: "ALTER TABLE mcp_configs ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''" }
  ],
  // Skill 包表：阶段 5B 补账号归属、描述、信任等级、来源与更新时间
  skill_packages: [
    // 归属用户，做账号隔离
    { column: 'user_id', ddl: "ALTER TABLE skill_packages ADD COLUMN user_id TEXT NOT NULL DEFAULT ''" },
    // 摘要描述，系统提示词注入用
    { column: 'description', ddl: "ALTER TABLE skill_packages ADD COLUMN description TEXT NOT NULL DEFAULT ''" },
    // 信任等级
    { column: 'trust_level', ddl: "ALTER TABLE skill_packages ADD COLUMN trust_level TEXT NOT NULL DEFAULT 'community'" },
    // 来源标识
    { column: 'source', ddl: "ALTER TABLE skill_packages ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'" },
    // 阶段 25：官方市场条目 ID（用于订阅校验与任务计次）
    { column: 'market_item_id', ddl: "ALTER TABLE skill_packages ADD COLUMN market_item_id TEXT NOT NULL DEFAULT ''" },
    // 更新时间
    { column: 'updated_at', ddl: "ALTER TABLE skill_packages ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''" }
  ],
  // 用量日志表：归属用户、token 拆分、耗时、幂等键与上报状态
  usage_logs: [
    // 归属用户，做账号隔离
    { column: 'user_id', ddl: "ALTER TABLE usage_logs ADD COLUMN user_id TEXT NOT NULL DEFAULT ''" },
    // 输入 token 数
    { column: 'prompt_tokens', ddl: 'ALTER TABLE usage_logs ADD COLUMN prompt_tokens INTEGER NOT NULL DEFAULT 0' },
    // 输出 token 数
    { column: 'completion_tokens', ddl: 'ALTER TABLE usage_logs ADD COLUMN completion_tokens INTEGER NOT NULL DEFAULT 0' },
    // 调用耗时（毫秒）
    { column: 'latency_ms', ddl: 'ALTER TABLE usage_logs ADD COLUMN latency_ms INTEGER NOT NULL DEFAULT 0' },
    // 上报幂等键
    { column: 'idempotency_key', ddl: "ALTER TABLE usage_logs ADD COLUMN idempotency_key TEXT NOT NULL DEFAULT ''" },
    // 是否已成功上报云端：0 未报 / 1 已报
    { column: 'reported', ddl: 'ALTER TABLE usage_logs ADD COLUMN reported INTEGER NOT NULL DEFAULT 0' }
  ],
  // 长期记忆表：阶段 17B 补项目作用域、来源、置信度/重要度、访问统计与替代状态
  user_memories: [
    // 项目作用域：空串表示账号级，非空表示项目级
    { column: 'project_id', ddl: "ALTER TABLE user_memories ADD COLUMN project_id TEXT NOT NULL DEFAULT ''" },
    // 来源会话 ID
    { column: 'source_conversation_id', ddl: "ALTER TABLE user_memories ADD COLUMN source_conversation_id TEXT NOT NULL DEFAULT ''" },
    // 来源类型：manual / tool / auto / import
    { column: 'source_kind', ddl: "ALTER TABLE user_memories ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'manual'" },
    // 置信度 0~1
    { column: 'confidence', ddl: 'ALTER TABLE user_memories ADD COLUMN confidence REAL NOT NULL DEFAULT 0.8' },
    // 重要度 0~1
    { column: 'importance', ddl: 'ALTER TABLE user_memories ADD COLUMN importance REAL NOT NULL DEFAULT 0.5' },
    // 最近使用时间 ISO 字符串
    { column: 'last_used_at', ddl: "ALTER TABLE user_memories ADD COLUMN last_used_at TEXT NOT NULL DEFAULT ''" },
    // 被召回/注入次数
    { column: 'use_count', ddl: 'ALTER TABLE user_memories ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0' },
    // 状态：active / superseded / archived
    { column: 'status', ddl: "ALTER TABLE user_memories ADD COLUMN status TEXT NOT NULL DEFAULT 'active'" },
    // 替代它的新记忆 ID
    { column: 'superseded_by', ddl: "ALTER TABLE user_memories ADD COLUMN superseded_by TEXT NOT NULL DEFAULT ''" },
    // 被替代时间 ISO 字符串
    { column: 'superseded_at', ddl: "ALTER TABLE user_memories ADD COLUMN superseded_at TEXT NOT NULL DEFAULT ''" },
    // 阶段 20D：语义向量 JSON 数组（空串表示未计算，召回时惰性补算回写）
    { column: 'embedding', ddl: "ALTER TABLE user_memories ADD COLUMN embedding TEXT NOT NULL DEFAULT ''" },
    // 阶段 20D：向量对应的模型名（与当前模型不一致时视为过期，重算）
    { column: 'embedding_model', ddl: "ALTER TABLE user_memories ADD COLUMN embedding_model TEXT NOT NULL DEFAULT ''" }
  ]
}