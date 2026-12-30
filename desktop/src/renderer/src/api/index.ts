// 渲染层统一通过这里调 preload 暴露的 window.api。
// 页面不直接使用 ipcRenderer。

import type {
  AuthResult,
  // 阶段 32 修复：会话失效推送负载类型
  AuthSessionExpiredEvent,
  // 阶段 61：后台校准会话资料推送负载类型
  AuthSessionUpdatedEvent,
  AgentCheckpointListResult,
  // 阶段 33：主对话多智能体路由设置、审计与专家绑定类型
  AgentConfigView,
  AgentUnbindResult,
  MultiAgentSettingsResult,
  GeneralAgentConfigResult,
  GeneralAgentConfigUpdateInput,
  RouteAuditListResult,
  ChatAgentEvent,
  ChatStreamPayload,
  ConversationForkResult,
  CreateCustomerActionResult,
  CreateCustomerInput,
  CreatePlatformAccountActionResult,
  CreatePlatformAccountInput,
  CustomerListResult,
  HookConfigInput,
  HookListResult,
  ListRemoteModelsInput,
  ListRemoteModelsResult,
  LoginInput,
  LoginCodeInput,
  // 阶段 28：忘记密码返回类型
  PasswordResetResult,
  MemoryAuditListResult,
  MemoryItemView,
  MemoryListQuery,
  MemoryListResult,
  ModelProfileInput,
  ModelProfileView,
  ModelTestResult,
  OrgActionResult,
  PermissionRuleListResult,
  PlatformAccountListResult,
  ScheduledTaskListResult,
  ScheduledTaskRunsResult,
  ScheduledTaskSaveInput,
  SubagentConfigInput,
  SubagentConfigListResult,
  SubagentConfigMutationResult,
  UpdateProfileInput,
  UserProfileView,
  // 阶段 27：平台运营、信息中心与官方智能体类型
  AnnouncementAdminResult,
  NotificationCenterView,
  NotificationSummaryView,
  OfficialAgentAdminResult,
  OfficialAgentInput,
  OfficialAgentListResult,
  OfficialAgentStartResult,
  TokenGrantHistoryResult,
  TokenGrantRecipientsView,
  TokenGrantRequest,
  TokenGrantResult
} from '@shared/models'
// 阶段 30：桌面端自助更新状态与重启安装结果类型
import type { UpdaterInstallResult, UpdaterState } from '@shared/updater'
// 阶段 33：多智能体路由设置结构（设置页读写与主进程同源）
import type { MultiAgentSettings } from '@shared/multi-agent-config'

// 跨 IPC 边界统一纯化入参：剥离 Vue 响应式 Proxy、函数等不可克隆值，避免「An object could not be cloned.」
import { toPlainIpcData } from '@shared/ipc-safe'
export const desktopApi = {
  ping: () => window.api.system.ping(),
  // 读取开机自动启动状态
  getAutoLaunch: (): Promise<{ openAtLogin: boolean }> => window.api.system.getAutoLaunch(),
  // 设置开机自动启动开关
  setAutoLaunch: (enabled: boolean): Promise<{ openAtLogin: boolean }> => window.api.system.setAutoLaunch(enabled),
  // 阶段 70：本地运行日志（设置页关于页的运行日志区块使用）
  logs: {
    // 读取日志目录与现有日志文件列表
    getInfo: (): Promise<{
      ok: boolean
      message?: string
      dir?: string
      files?: Array<{ name: string; size: number; mtime: string }>
    }> => window.api.logs.getInfo(),
    // 用系统文件管理器打开日志目录
    openDir: (): Promise<{ ok: boolean; message?: string }> => window.api.logs.openDir(),
    // 导出诊断包到用户选择的位置
    exportBundle: (): Promise<{ ok: boolean; cancelled?: boolean; path?: string; message?: string }> =>
      window.api.logs.exportBundle()
  },
  // 阶段 30：桌面端自助更新（读取状态 / 手动检查 / 重启安装 / 自动检查开关）
  updater: {
    // 读取当前更新状态快照
    getState: (): Promise<UpdaterState> => window.api.updater.getState(),
    // 手动检查更新（发现新版本会自动后台下载）
    check: (): Promise<UpdaterState> => window.api.updater.check(),
    // 立即重启并安装已下载的新版本
    quitAndInstall: (): Promise<UpdaterInstallResult> => window.api.updater.quitAndInstall(),
    // 打开或关闭后台自动检查更新
    setAutoCheck: (enabled: boolean): Promise<UpdaterState> => window.api.updater.setAutoCheck(enabled),
    // 订阅主进程推送的更新状态变化，返回取消订阅函数
    onState: (listener: (state: UpdaterState) => void): (() => void) => window.api.updater.onState(listener)
  },
  // 用邮箱登录
  login: (payload: LoginInput): Promise<AuthResult> => window.api.auth.login(toPlainIpcData(payload)),
  // 阶段 28：验证码登录——申请邮箱登录验证码
  sendLoginCode: (payload: { email: string }): Promise<PasswordResetResult> =>
    window.api.auth.sendLoginCode(toPlainIpcData(payload)),
  // 阶段 28：验证码登录——邮箱 + 验证码换令牌
  loginWithCode: (payload: LoginCodeInput): Promise<AuthResult> => window.api.auth.loginWithCode(toPlainIpcData(payload)),
  // 阶段 28：忘记密码——发送邮箱验证码
  forgotPassword: (payload: { email: string }): Promise<PasswordResetResult> => window.api.auth.forgotPassword(toPlainIpcData(payload)),
  // 阶段 28：忘记密码——凭验证码设置新密码
  resetPassword: (payload: { email: string; code: string; newPassword: string }): Promise<PasswordResetResult> =>
    window.api.auth.resetPassword(toPlainIpcData(payload)),
  // 阶段 28：登录后修改密码
  changePassword: (payload: { oldPassword: string; newPassword: string }): Promise<PasswordResetResult> =>
    window.api.auth.changePassword(toPlainIpcData(payload)),
  // 阶段 21L：自助注册已关闭，账号由平台管理员/客户管理员创建，桌面端不再暴露注册
  // 启动时恢复本地已登录会话
  restoreSession: (): Promise<AuthResult> => window.api.auth.restore(),
  // 登出
  logout: (): Promise<AuthResult> => window.api.auth.logout(),
  // 阶段 21B：切换激活租户
  switchTenant: (tenantId: string): Promise<AuthResult> => window.api.auth.switchTenant(tenantId),
  // 阶段 21B：接受租户邀请
  acceptInvitation: (membershipId: string): Promise<AuthResult> => window.api.auth.acceptInvitation(membershipId),
  // 阶段 32 修复：订阅主进程推送的会话失效事件（刷新令牌过期/账号停用），返回取消订阅函数
  onSessionExpired: (listener: (payload: AuthSessionExpiredEvent) => void): (() => void) =>
    window.api.auth.onSessionExpired(listener),
  // 阶段 61：订阅主进程后台校准会话资料后推送的更新事件，返回取消订阅函数
  onSessionUpdated: (listener: (payload: AuthSessionUpdatedEvent) => void): (() => void) =>
    window.api.auth.onSessionUpdated(listener),
  // 个人资料：查看
  getProfile: (): Promise<{ ok: boolean; message?: string; profile?: UserProfileView }> =>
    window.api.users.getMe(),
  // 个人资料：更新昵称与头像
  updateProfile: (
    payload: UpdateProfileInput
  ): Promise<{ ok: boolean; message?: string; profile?: UserProfileView }> =>
    window.api.users.updateMe(toPlainIpcData(payload)),
  // 个人资料：弹文件框选头像，返回 dataUrl
  pickAvatar: (): Promise<{ ok: boolean; message?: string; dataUrl?: string }> =>
    window.api.users.pickAvatar(),
  listAgents: () => window.api.agent.list(),
  // 阶段 33：退出当前会话专家绑定（回通用助手，自动匹配纠错）
  unbindAgent: (conversationId: string): Promise<AgentUnbindResult> => window.api.agent.unbind(conversationId),
  // 阶段 33：手动把会话绑定到指定智能体（标记 manual）
  bindAgent: (conversationId: string, agentId: string): Promise<AgentUnbindResult & { agent?: AgentConfigView }> =>
    window.api.agent.bind({ conversationId, agentId }),
  // 阶段 33：读取智能体路由设置（共享默认值 + 用户覆盖）
  getMultiAgentSettings: (): Promise<MultiAgentSettingsResult> => window.api.multiagent.getSettings(),
  // 阶段 33：局部更新智能体路由设置
  updateMultiAgentSettings: (patch: Partial<MultiAgentSettings>): Promise<MultiAgentSettingsResult> =>
    window.api.multiagent.updateSettings(toPlainIpcData({ patch })),
  // 阶段 63：读取通用智能体配置（与主进程提示词/工具装配共用同一份数据）
  getGeneralAgentConfig: (): Promise<GeneralAgentConfigResult> => window.api.multiagent.getGeneralConfig(),
  // 阶段 63：局部更新通用智能体配置
  updateGeneralAgentConfig: (patch: GeneralAgentConfigUpdateInput['patch']): Promise<GeneralAgentConfigResult> =>
    window.api.multiagent.updateGeneralConfig(toPlainIpcData({ patch })),
  // 阶段 33：读取最近路由审计与专家委派记录
  listMultiAgentAudit: (payload?: { conversationId?: string; limit?: number }): Promise<RouteAuditListResult> =>
    window.api.multiagent.audit(toPlainIpcData(payload ?? {})),
  // 阶段 16D：自定义子 Agent 定义列表、保存、删除
  listSubagents: (): Promise<SubagentConfigListResult> => window.api.subagents.list(),
  saveSubagent: (payload: SubagentConfigInput): Promise<SubagentConfigMutationResult> =>
    window.api.subagents.save(toPlainIpcData(payload)),
  removeSubagent: (id: string): Promise<SubagentConfigMutationResult> => window.api.subagents.remove(id),
  // 发起流式对话
  streamAgent: (payload: ChatStreamPayload) => window.api.agent.stream(toPlainIpcData(payload)),
  // 订阅流式事件，返回取消订阅函数
  onAgentEvent: (listener: (event: ChatAgentEvent) => void) => window.api.agent.onEvent(listener),
  // 中断对话
  abortAgent: (id: string) => window.api.agent.abort(id),
  // 阶段 17C：读取当前账号所有未完成检查点
  listCheckpoints: (): Promise<AgentCheckpointListResult> => window.api.agent.checkpoints(),
  // 阶段 17C：从指定消息分叉会话
  forkConversation: (payload: {
    id: string
    upToMessageId?: string
    title?: string
  }): Promise<ConversationForkResult> => window.api.localdb.forkConversation(toPlainIpcData(payload)),
  listMcpServers: () => window.api.mcp.list(),
  listSkills: () => window.api.skill.list(),
  getSettings: () => window.api.settings.get(),
  // 模型配置：列表
  listModels: (): Promise<ModelProfileView[]> => window.api.models.list(),
  // 模型配置：保存新建或编辑
  saveModel: (payload: ModelProfileInput): Promise<ModelProfileView> => window.api.models.save(toPlainIpcData(payload)),
  // 模型配置：删除
  removeModel: (id: string): Promise<ModelProfileView[]> => window.api.models.remove(id),
  // 模型配置：设为默认
  setDefaultModel: (id: string): Promise<ModelProfileView[]> => window.api.models.setDefault(id),
  // 模型配置：测试连接
  testModel: (payload: ModelProfileInput): Promise<ModelTestResult> => window.api.models.test(toPlainIpcData(payload)),
  // 模型配置：拉取远程模型列表
  listRemoteModels: (payload: ListRemoteModelsInput): Promise<ListRemoteModelsResult> =>
    window.api.models.listRemote(toPlainIpcData(payload)),
  // 长期记忆（阶段 7；阶段 17B 支持筛选与审计）：列出记忆
  listMemories: (payload?: MemoryListQuery): Promise<MemoryListResult> => window.api.memory.list(toPlainIpcData(payload)),
  // 长期记忆：新增一条记忆（支持置信度与重要度）
  saveMemory: (payload: {
    content: string
    tags?: string[]
    confidence?: number
    importance?: number
  }): Promise<MemoryListResult & { item?: MemoryItemView }> => window.api.memory.save(toPlainIpcData(payload)),
  // 长期记忆：删除单条记忆
  removeMemory: (id: string): Promise<MemoryListResult> => window.api.memory.remove(id),
  // 长期记忆：清空全部记忆
  clearMemories: (): Promise<MemoryListResult> => window.api.memory.clear(),
  // 长期记忆：读取最近写入审计
  listMemoryAudits: (limit?: number): Promise<MemoryAuditListResult> => window.api.memory.audits(limit),
  // 细粒度权限规则（阶段 7）：列出规则
  listPermissionRules: (): Promise<PermissionRuleListResult> => window.api.permissionRules.list(),
  // 细粒度权限规则（阶段 7）：新增或更新规则
  savePermissionRule: (payload: {
    toolName: string
    pattern?: string
    decision?: 'allow' | 'deny'
  }): Promise<PermissionRuleListResult> => window.api.permissionRules.save(toPlainIpcData(payload)),
  // 细粒度权限规则（阶段 7）：删除规则
  removePermissionRule: (id: string): Promise<PermissionRuleListResult> => window.api.permissionRules.remove(id),
  // 生命周期 Hooks（阶段 16C）：列出用户与插件 Hook
  listHooks: (): Promise<HookListResult> => window.api.hooks.list(),
  // 生命周期 Hooks（阶段 16C）：新增或更新用户 Hook
  saveHook: (payload: HookConfigInput): Promise<HookListResult> => window.api.hooks.save(toPlainIpcData(payload)),
  // 生命周期 Hooks（阶段 16C）：删除用户 Hook
  removeHook: (id: string): Promise<HookListResult> => window.api.hooks.remove(id),
  // 定时任务（阶段 8）：列出任务
  listScheduledTasks: (): Promise<ScheduledTaskListResult> => window.api.scheduler.list(),
  // 定时任务（阶段 8）：新建或更新任务
  saveScheduledTask: (payload: ScheduledTaskSaveInput): Promise<ScheduledTaskListResult> =>
    window.api.scheduler.save(toPlainIpcData(payload)),
  // 定时任务（阶段 8）：删除任务
  removeScheduledTask: (id: string): Promise<ScheduledTaskListResult> => window.api.scheduler.remove(id),
  // 定时任务（阶段 8）：启用或停用任务
  toggleScheduledTask: (payload: { id: string; enabled: boolean }): Promise<ScheduledTaskListResult> =>
    window.api.scheduler.toggle(toPlainIpcData(payload)),
  // 定时任务（阶段 8）：立即运行一次
  runScheduledTaskNow: (id: string): Promise<{ ok: boolean; message?: string }> =>
    window.api.scheduler.runNow(id),
  // 定时任务（阶段 8）：读取运行历史
  listScheduledTaskRuns: (payload: { taskId: string; limit?: number }): Promise<ScheduledTaskRunsResult> =>
    window.api.scheduler.runs(toPlainIpcData(payload)),
  // 组织管理（阶段 21G）：列出客户租户（阶段 80：payload.includeDeleted=true 时包含已软删除客户）
  listCustomers: (payload?: { includeDeleted?: boolean }): Promise<CustomerListResult> =>
    window.api.org.listCustomers(payload ? toPlainIpcData(payload) : undefined),
  // 组织管理（阶段 21G）：开客户租户 + 建客户管理员
  createCustomer: (payload: CreateCustomerInput): Promise<CreateCustomerActionResult> =>
    window.api.org.createCustomer(toPlainIpcData(payload)),
  // 组织管理（阶段 21G）：修改客户租户状态
  updateCustomerStatus: (payload: { tenantId: string; status: string }): Promise<OrgActionResult> =>
    window.api.org.updateCustomerStatus(toPlainIpcData(payload)),
  // 阶段 80：软删除客户租户（需输入客户名称二次确认）
  deleteCustomer: (payload: { tenantId: string; confirmName: string }): Promise<OrgActionResult> =>
    window.api.org.deleteCustomer(toPlainIpcData(payload)),
  // 阶段 80：恢复已软删除的客户租户
  restoreCustomer: (payload: { tenantId: string }): Promise<OrgActionResult> =>
    window.api.org.restoreCustomer(toPlainIpcData(payload)),
  // 组织管理（阶段 21G）：列出平台内部账号（阶段 80：payload.includeDeleted=true 时包含已软删除账号）
  listPlatformAccounts: (payload?: { includeDeleted?: boolean }): Promise<PlatformAccountListResult> =>
    window.api.org.listPlatformAccounts(payload ? toPlainIpcData(payload) : undefined),
  // 组织管理（阶段 21G）：建平台内部账号
  createPlatformAccount: (payload: CreatePlatformAccountInput): Promise<CreatePlatformAccountActionResult> =>
    window.api.org.createPlatformAccount(toPlainIpcData(payload)),
  // 阶段 80：停用/恢复平台内部账号
  updatePlatformAccountStatus: (payload: { userId: string; status: string }): Promise<OrgActionResult> =>
    window.api.org.updatePlatformAccountStatus(toPlainIpcData(payload)),
  // 阶段 80：软删除平台内部账号
  deletePlatformAccount: (payload: { userId: string }): Promise<OrgActionResult> =>
    window.api.org.deletePlatformAccount(toPlainIpcData(payload)),
  // 阶段 80：恢复已软删除的平台内部账号
  restorePlatformAccount: (payload: { userId: string }): Promise<OrgActionResult> =>
    window.api.org.restorePlatformAccount(toPlainIpcData(payload)),
  // 阶段 27：平台总管理员 Token 发放
  tokens: {
    // 读取可选发放对象
    recipients: (): Promise<TokenGrantRecipientsView> => window.api.tokens.recipients(),
    // 执行追加发放
    grant: (payload: TokenGrantRequest): Promise<TokenGrantResult> => window.api.tokens.grant(toPlainIpcData(payload)),
    // 读取发放批次历史
    history: (): Promise<TokenGrantHistoryResult> => window.api.tokens.history()
  },
  // 阶段 27：信息中心
  notifications: {
    // 未读汇总与登录弹窗公告
    summary: (): Promise<NotificationSummaryView> => window.api.notifications.summary(),
    // 信息中心完整列表
    center: (): Promise<NotificationCenterView> => window.api.notifications.center(),
    // 标记官方公告已读
    readAnnouncement: (id: string): Promise<{ ok: boolean; message?: string }> =>
      window.api.notifications.readAnnouncement(id),
    // 标记个人通知已读
    readNotification: (id: string): Promise<{ ok: boolean; message?: string }> =>
      window.api.notifications.readNotification(id),
    // 全部已读
    readAll: (): Promise<{ ok: boolean; message?: string }> => window.api.notifications.readAll()
  },
  // 阶段 27：官方公告管理
  announcements: {
    // 全部公告
    list: (): Promise<AnnouncementAdminResult> => window.api.announcements.list(),
    // 发布公告
    create: (payload: Record<string, unknown>): Promise<AnnouncementAdminResult> =>
      window.api.announcements.create(toPlainIpcData(payload)),
    // 删除公告
    remove: (id: string): Promise<{ ok: boolean; message?: string }> => window.api.announcements.remove(id)
  },
  // 阶段 27：官方智能体只读体验与管理
  officialAgents: {
    // 用户只读列表
    list: (): Promise<OfficialAgentListResult> => window.api.officialAgents.list(),
    // 用户只读详情
    detail: (id: string) => window.api.officialAgents.detail(id),
    // 开始对话（主进程校验订阅与本机安装后材质化）
    start: (id: string): Promise<OfficialAgentStartResult> => window.api.officialAgents.start(id),
    // 管理员/开发者管理列表
    adminList: (): Promise<OfficialAgentAdminResult> => window.api.officialAgents.adminList(),
    // 管理员/开发者保存
    save: (payload: OfficialAgentInput): Promise<OfficialAgentAdminResult> =>
      window.api.officialAgents.save(toPlainIpcData(payload)),
    // 管理员/开发者删除
    remove: (id: string): Promise<{ ok: boolean; message?: string }> => window.api.officialAgents.remove(id)
  },
  // 阶段 27：官方智能体发布时读取可引用的官方市场条目
  market: {
    // 搜索市场条目
    search: (payload: { source?: string; query?: string; type?: string }) => window.api.market.search(toPlainIpcData(payload) as never)
  },
  // 阶段 46：员工培训中心（主进程做登录校验，云端做权限与租户隔离）
  training: {
    overview: (): Promise<Record<string, unknown>> => window.api.training.overview() as Promise<Record<string, unknown>>,
    positions: (): Promise<Array<Record<string, unknown>>> => window.api.training.positions() as Promise<Array<Record<string, unknown>>>,
    knowledgePoints: (): Promise<Array<Record<string, unknown>>> => window.api.training.knowledgePoints() as Promise<Array<Record<string, unknown>>>,
    courses: (payload?: { includeDraft?: boolean }): Promise<Array<Record<string, unknown>>> =>
      window.api.training.courses(toPlainIpcData(payload ?? {})) as Promise<Array<Record<string, unknown>>>,
    courseDetail: (payload: { courseId: string; includeDraft?: boolean }): Promise<Record<string, unknown>> =>
      window.api.training.courseDetail(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    completeLesson: (lessonId: string): Promise<Record<string, unknown>> =>
      window.api.training.completeLesson(toPlainIpcData({ lessonId })) as Promise<Record<string, unknown>>,
    exams: (payload?: { includeDraft?: boolean }): Promise<Array<Record<string, unknown>>> =>
      window.api.training.exams(toPlainIpcData(payload ?? {})) as Promise<Array<Record<string, unknown>>>,
    examDetail: (payload: { examId: string; includeDraft?: boolean }): Promise<Record<string, unknown>> =>
      window.api.training.examDetail(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    submitExam: (payload: {
      examId: string
      answers: unknown[]
      autoSubmitted?: boolean
      focusViolations?: number
      focusEvents?: unknown[]
    }): Promise<Record<string, unknown>> =>
      window.api.training.submitExam(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    createExam: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.createExam(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    createCourse: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.createCourse(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    createQuestion: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.createQuestion(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    updateCourse: (payload: { courseId: string } & Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.updateCourse(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    createLesson: (payload: { courseId: string } & Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.createLesson(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    questions: (payload?: { status?: string; knowledgePointId?: string }): Promise<Array<Record<string, unknown>>> =>
      window.api.training.questions(toPlainIpcData(payload ?? {})) as Promise<Array<Record<string, unknown>>>,
    reviewQuestion: (payload: { questionId: string; status: string }): Promise<Record<string, unknown>> =>
      window.api.training.reviewQuestion(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    practice: (payload: { questionId: string; answer: unknown }): Promise<Record<string, unknown>> =>
      window.api.training.practice(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    learningPath: (positionCode?: string): Promise<Record<string, unknown>> =>
      window.api.training.learningPath(toPlainIpcData({ positionCode })) as Promise<Record<string, unknown>>,
    progress: (): Promise<Record<string, unknown>> => window.api.training.progress() as Promise<Record<string, unknown>>,
    wrongQuestions: (): Promise<Array<Record<string, unknown>>> => window.api.training.wrongQuestions() as Promise<Array<Record<string, unknown>>>,
    assignments: (): Promise<Array<Record<string, unknown>>> => window.api.training.assignments() as Promise<Array<Record<string, unknown>>>,
    createAssignment: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.createAssignment(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    updateAssignment: (assignmentId: string, status: string): Promise<Record<string, unknown>> =>
      window.api.training.updateAssignment(toPlainIpcData({ assignmentId, status })) as Promise<Record<string, unknown>>,
    ingestEvent: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.ingestEvent(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    scenarios: (payload?: { includeDraft?: boolean }): Promise<Array<Record<string, unknown>>> =>
      window.api.training.scenarios(toPlainIpcData(payload ?? {})) as Promise<Array<Record<string, unknown>>>,
    // 阶段 61：知识点/岗位/陪练场景管理端 CRUD
    createKnowledgePoint: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.createKnowledgePoint(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    updateKnowledgePoint: (payload: { knowledgePointId: string } & Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.updateKnowledgePoint(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    deleteKnowledgePoint: (knowledgePointId: string): Promise<Record<string, unknown>> =>
      window.api.training.deleteKnowledgePoint(toPlainIpcData({ knowledgePointId })) as Promise<Record<string, unknown>>,
    createPosition: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.createPosition(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    updatePosition: (payload: { positionId: string } & Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.updatePosition(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    deletePosition: (positionId: string): Promise<Record<string, unknown>> =>
      window.api.training.deletePosition(toPlainIpcData({ positionId })) as Promise<Record<string, unknown>>,
    createScenario: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.createScenario(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    updateScenario: (payload: { scenarioId: string } & Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.updateScenario(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    deleteScenario: (scenarioId: string): Promise<Record<string, unknown>> =>
      window.api.training.deleteScenario(toPlainIpcData({ scenarioId })) as Promise<Record<string, unknown>>,
    submitRoleplay: (payload: {
      scenarioId: string
      transcript: Array<{ role: string; content: string }>
      profileId?: string
    }): Promise<Record<string, unknown>> =>
      window.api.training.submitRoleplay(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    roleplayReply: (payload: {
      scenarioId: string
      transcript: Array<{ role: string; content: string }>
      profileId?: string
    }): Promise<Record<string, unknown>> =>
      window.api.training.roleplayReply(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    knowledgeSearch: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.knowledgeSearch(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    knowledgeOptions: (): Promise<Record<string, unknown>> =>
      window.api.training.knowledgeOptions() as Promise<Record<string, unknown>>,
    workflowStart: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.workflowStart(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    workflowResume: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.workflowResume(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    workflowList: (): Promise<Record<string, unknown>> =>
      window.api.training.workflowList() as Promise<Record<string, unknown>>,
    workflowGet: (runId: string): Promise<Record<string, unknown>> =>
      window.api.training.workflowGet(toPlainIpcData({ runId })) as Promise<Record<string, unknown>>,
    // 阶段 58：考试状态机/阅卷/复核/管理端 CRUD
    startExam: (examId: string): Promise<Record<string, unknown>> =>
      window.api.training.startExam(toPlainIpcData({ examId })) as Promise<Record<string, unknown>>,
    saveExamDraft: (payload: {
      examId: string
      answers: unknown[]
      focusViolations?: number
      focusEvents?: unknown[]
    }): Promise<Record<string, unknown>> =>
      window.api.training.saveExamDraft(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    listAttempts: (payload?: { examId?: string; userId?: string; allUsers?: boolean }): Promise<Array<Record<string, unknown>>> =>
      window.api.training.listAttempts(toPlainIpcData(payload ?? {})) as Promise<Array<Record<string, unknown>>>,
    getAttempt: (attemptId: string): Promise<Record<string, unknown>> =>
      window.api.training.getAttempt(toPlainIpcData({ attemptId })) as Promise<Record<string, unknown>>,
    listManualReviews: (payload?: { examId?: string }): Promise<Array<Record<string, unknown>>> =>
      window.api.training.listManualReviews(toPlainIpcData(payload ?? {})) as Promise<Array<Record<string, unknown>>>,
    reviewAnswer: (payload: { answerId: string; score: number; note?: string }): Promise<Record<string, unknown>> =>
      window.api.training.reviewAnswer(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    updateExam: (payload: { examId: string } & Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.updateExam(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    deleteExam: (examId: string): Promise<Record<string, unknown>> =>
      window.api.training.deleteExam(toPlainIpcData({ examId })) as Promise<Record<string, unknown>>,
    updateQuestion: (payload: { questionId: string } & Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.updateQuestion(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    deleteQuestion: (questionId: string): Promise<Record<string, unknown>> =>
      window.api.training.deleteQuestion(toPlainIpcData({ questionId })) as Promise<Record<string, unknown>>,
    updateLesson: (payload: { lessonId: string } & Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.training.updateLesson(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    deleteLesson: (lessonId: string): Promise<Record<string, unknown>> =>
      window.api.training.deleteLesson(toPlainIpcData({ lessonId })) as Promise<Record<string, unknown>>,
    deleteCourse: (courseId: string): Promise<Record<string, unknown>> =>
      window.api.training.deleteCourse(toPlainIpcData({ courseId })) as Promise<Record<string, unknown>>,
    listUsers: (): Promise<Array<Record<string, unknown>>> =>
      window.api.training.listUsers() as Promise<Array<Record<string, unknown>>>,
    setUserPositions: (payload: { userId: string; positionCodes: string[] }): Promise<Record<string, unknown>> =>
      window.api.training.setUserPositions(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    setMyPositions: (payload: { positionCodes: string[] }): Promise<Record<string, unknown>> =>
      window.api.training.setMyPositions(toPlainIpcData(payload)) as Promise<Record<string, unknown>>
  },
  // 阶段 57：资料库（企业知识库 + 平台公共库）
  library: {
    options: (): Promise<Record<string, unknown>> =>
      window.api.library.options() as Promise<Record<string, unknown>>,
    documents: (payload?: Record<string, unknown>): Promise<Array<Record<string, unknown>>> =>
      window.api.library.documents(toPlainIpcData(payload ?? {})) as Promise<Array<Record<string, unknown>>>,
    documentDetail: (documentId: string): Promise<Record<string, unknown>> =>
      window.api.library.documentDetail(toPlainIpcData({ documentId })) as Promise<Record<string, unknown>>,
    documentContent: (payload: { documentId: string; versionId?: string }): Promise<Record<string, unknown>> =>
      window.api.library.documentContent(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    createDocument: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.library.createDocument(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    updateDocument: (payload: { documentId: string } & Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.library.updateDocument(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    deleteDocument: (documentId: string): Promise<Record<string, unknown>> =>
      window.api.library.deleteDocument(toPlainIpcData({ documentId })) as Promise<Record<string, unknown>>,
    createVersion: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.library.createVersion(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    publishDocument: (payload: { documentId: string; versionId?: string }): Promise<Record<string, unknown>> =>
      window.api.library.publishDocument(toPlainIpcData(payload)) as Promise<Record<string, unknown>>,
    archiveDocument: (documentId: string): Promise<Record<string, unknown>> =>
      window.api.library.archiveDocument(toPlainIpcData({ documentId })) as Promise<Record<string, unknown>>,
    reindexDocument: (documentId: string): Promise<Record<string, unknown>> =>
      window.api.library.reindexDocument(toPlainIpcData({ documentId })) as Promise<Record<string, unknown>>,
    ingestJobs: (payload?: { documentId?: string; limit?: number }): Promise<Array<Record<string, unknown>>> =>
      window.api.library.ingestJobs(toPlainIpcData(payload ?? {})) as Promise<Array<Record<string, unknown>>>,
    importUrl: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      window.api.library.importUrl(toPlainIpcData(payload)) as Promise<Record<string, unknown>>
  }
}

