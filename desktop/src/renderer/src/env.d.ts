/// <reference types="vite/client" />

// 阶段 33：主对话多智能体路由设置结构（与主进程共享默认值/枚举）
import type { MultiAgentSettings } from '@shared/multi-agent-config'

import type {
  AdminLlmActionResult,
  AdminLlmChannelResult,
  AdminLlmChannelsResult,
  AdminLlmDiscoverModelsResult,
  AdminLlmSettingsResult,
  AgentConfigInput,
  // 阶段 33：主对话多智能体路由设置、审计与专家绑定类型
  AgentConfigView,
  AgentUnbindResult,
  MultiAgentSettingsResult,
  GeneralAgentConfigResult,
  GeneralAgentConfigUpdateInput,
  RouteAuditListResult,
  AgentConfigListResult,
  AgentConfigMutationResult,
  AgentTraceDetail,
  AgentTraceListResult,
  AttachmentDescribeResult,
  ArtifactItemView,
  ArtifactReadResult,
  ArtifactVersionView,
  ArtifactVersionsResult,
  ArtifactCompareResult,
  ArtifactBatchExportResult,
  // 阶段 23：右侧工作台内置浏览器共享类型
  BrowserPanelActionResult,
  BrowserPanelBounds,
  BrowserPanelState,
  AttachmentPickResult,
  AttachmentPreviewResult,
  SubagentConfigInput,
  SubagentConfigListResult,
  SubagentConfigMutationResult,
  AuthResult,
  // 阶段 32 修复：会话失效推送负载类型
  AuthSessionExpiredEvent,
  // 阶段 61：主进程后台校准会话后推送的更新事件类型
  AuthSessionUpdatedEvent,
  // 阶段 28：忘记密码返回类型
  PasswordResetResult,
  AgentCheckpointListResult,
  AgentCheckpointVersion,
  ChatAgentEvent,
  ChatAttachmentView,
  ChatStreamPayload,
  // 阶段 22：运行中用户引导入参/结果类型
  ChatSteerPayload,
  ChatSteerResult,
  CloudLlmChannelSaveInput,
  CloudLlmDiscoverModelsInput,
  CloudLlmSettingsView,
  ConversationForkResult,
  ConversationListResult,
  // 阶段 32：对话摘要（概览）聚合结果
  ConversationOverviewResult,
  ConversationMutationResult,
  FileChangeView,
  HookConfigInput,
  HookListResult,
  ListRemoteModelsInput,
  ListRemoteModelsResult,
  LoginInput,
  LoginCodeInput,
  MarketAuditRecord,
  MarketImportCommitInput,
  MarketImportPreviewInput,
  MarketImportPreviewResult,
  MarketInstallInput,
  MarketInstallResult,
  // 阶段 25：市场订阅相关类型
  MarketSubscriptionActionResult,
  MarketSubscriptionListResult,
  OfficialMarketDeleteInput,
  OfficialMarketDeleteResult,
  OfficialMarketUploadCandidateInput,
  MarketSearchInput,
  MarketSearchResult,
  MarketSourceView,
  // 阶段 27：平台运营、信息中心与官方智能体类型
  AnnouncementAdminResult,
  AnnouncementView,
  NotificationCenterView,
  NotificationSummaryView,
  OfficialAgentAdminResult,
  OfficialAgentAdminView,
  OfficialAgentInput,
  OfficialAgentListResult,
  OfficialAgentView,
  OfficialAgentStartResult,
  PlatformUsageLedgerRecord,
  TokenGrantHistoryResult,
  TokenGrantRecipientsView,
  TokenGrantRequest,
  TokenGrantResult,
  McpServerInput,
  OfficialMarketUploadResult,
  MemoryAuditListResult,
  MemoryItemView,
  MemoryListQuery,
  MemoryListResult,
  PermissionRuleListResult,
  ScheduledTaskListResult,
  ScheduledTaskRunsResult,
  ScheduledTaskSaveInput,
  McpServerView,
  McpTestResult,
  McpToolView,
  MessageListResult,
  ModelProfileInput,
  ModelProfileView,
  ModelTestResult,
  PermissionResponseKind,
  // 阶段 21T：平台额度汇总与主进程、Store 共用同一类型
  PlatformUsageSummary,
  ProjectListResult,
  ProjectMutationResult,
  ProjectPickFolderResult,
  ProviderBalanceView,
  SkillDetailView,
  SkillImportResult,
  SkillPackageView,
  UpdateProfileInput,
  UserProfileView,
  WorkspaceStateView
} from '@shared/models'
import type { AgentEvalSummary } from '@shared/agent-eval'
import type { AgentRegressionState } from '@shared/agent-regression'
import type { AgentEvalDatasetTaskView, AgentQualitySummary, MessageFeedbackView } from '@shared/agent-quality'
import type { JudgeRunView } from '@shared/agent-judge'
// 阶段 42：云端评测报表记录（字段与后端一致）
interface EvalCloudReportRecord {
  // 快照 ID
  id: string
  // 租户 ID
  tenant_id: string
  // 租户名称（平台跨租户视图返回）
  tenant_name?: string
  // 账号 ID
  user_id: string
  // 报表类型
  report_type: string
  // 业务键
  report_key: string
  // 可读标题
  title: string
  // 报表载荷
  payload: Record<string, unknown>
  // 创建时间
  created_at: string
  // 更新时间
  updated_at: string
}
import type { OfficialTemplateSaveResult, OfficialUploadKind } from '@shared/official-market-templates'
// 阶段 30：桌面端自助更新状态与重启安装结果类型
import type { UpdaterInstallResult, UpdaterState } from '@shared/updater'

declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<object, object, unknown>
  export default component
}

declare global {
  interface Window {
    // preload 暴露给渲染层的全部接口
    api: {
      // 系统连通性检查与开机自启设置
      system: {
        ping(): Promise<{ ok: boolean; at: string }>
        // 读取开机自动启动状态
        getAutoLaunch(): Promise<{ openAtLogin: boolean }>
        // 设置开机自动启动开关
        setAutoLaunch(enabled: boolean): Promise<{ openAtLogin: boolean }>
        // 阶段 79：同步主题模式与深浅色到主进程：更新主窗口底色与原生主题（Windows 标题栏、右键菜单、滚动条跟随）
        setTheme(payload: { dark: boolean; mode?: 'light' | 'dark' | 'system' }): Promise<{ ok: boolean }>
      }
      // 阶段 70：本地运行日志（主进程脱敏落盘；getInfo/openDir/exportBundle 入口做登录校验）
      logs: {
        // 渲染层错误 / 异常上报（登录前也允许写入，便于排查启动问题）
        report(payload: {
          level?: string
          module?: string
          message: string
          stack?: string
          filename?: string
          lineno?: number
          colno?: number
          source?: string
          reason?: string
        }): Promise<{ ok: boolean }>
        // 读取日志目录与现有日志文件列表
        getInfo(): Promise<{
          ok: boolean
          message?: string
          dir?: string
          files?: Array<{ name: string; size: number; mtime: string }>
        }>
        // 用系统文件管理器打开日志目录
        openDir(): Promise<{ ok: boolean; message?: string }>
        // 导出诊断包到用户选择的位置
        exportBundle(): Promise<{ ok: boolean; cancelled?: boolean; path?: string; message?: string }>
      }
      // 阶段 30：桌面端自助更新
      updater: {
        // 读取当前更新状态快照
        getState(): Promise<UpdaterState>
        // 手动检查更新（发现新版本会自动后台下载）
        check(): Promise<UpdaterState>
        // 立即重启并安装已下载的新版本
        quitAndInstall(): Promise<UpdaterInstallResult>
        // 打开或关闭后台自动检查更新
        setAutoCheck(enabled: boolean): Promise<UpdaterState>
        // 订阅主进程推送的更新状态变化，返回取消订阅函数
        onState(listener: (state: UpdaterState) => void): () => void
      }
      // 云端登录接口（阶段 21L：自助注册已关闭，只保留登录/恢复/登出）
      auth: {
        login(payload: LoginInput): Promise<AuthResult>
        // 阶段 28：验证码登录——申请邮箱登录验证码
        sendLoginCode(payload: { email: string }): Promise<PasswordResetResult>
        // 阶段 28：验证码登录——邮箱 + 验证码换令牌
        loginWithCode(payload: LoginCodeInput): Promise<AuthResult>
        // 阶段 28：忘记密码——发送邮箱验证码
        forgotPassword(payload: { email: string }): Promise<PasswordResetResult>
        // 阶段 28：忘记密码——凭验证码重置密码
        resetPassword(payload: { email: string; code: string; newPassword: string }): Promise<PasswordResetResult>
        // 阶段 28：登录后修改密码
        changePassword(payload: { oldPassword: string; newPassword: string }): Promise<PasswordResetResult>
        restore(): Promise<AuthResult>
        logout(): Promise<AuthResult>
        // 阶段 21B：切换激活租户
        switchTenant(tenantId: string): Promise<AuthResult>
        // 阶段 21B：接受租户邀请
        acceptInvitation(membershipId: string): Promise<AuthResult>
        // 阶段 32 修复：订阅主进程推送的会话失效事件，返回取消订阅函数
        onSessionExpired(listener: (payload: AuthSessionExpiredEvent) => void): () => void
        // 阶段 61：订阅主进程推送的会话资料更新事件，返回取消订阅函数
        onSessionUpdated(listener: (payload: AuthSessionUpdatedEvent) => void): () => void
      }
      // 个人资料：查看、更新、选头像
      users: {
        getMe(): Promise<{ ok: boolean; message?: string; profile?: UserProfileView }>
        updateMe(payload: UpdateProfileInput): Promise<{ ok: boolean; message?: string; profile?: UserProfileView }>
        pickAvatar(): Promise<{ ok: boolean; message?: string; dataUrl?: string }>
      }
      // 本地会话与消息库（主进程 SQLite，入口鉴权）
      localdb: {
        listConversations(payload?: { query?: string }): Promise<ConversationListResult>
        createConversation(payload?: { title?: string; model?: string; profileId?: string }): Promise<ConversationMutationResult>
        renameConversation(payload: { id: string; title: string }): Promise<ConversationMutationResult>
        // 阶段 77：置顶/取消置顶会话
        setConversationPinned(payload: { id: string; pinned: boolean }): Promise<ConversationMutationResult>
        // 阶段 17C：从指定消息分叉出新会话
        forkConversation(payload: { id: string; upToMessageId?: string; title?: string }): Promise<ConversationForkResult>
        deleteConversation(payload: { id: string }): Promise<ConversationMutationResult>
        getMessages(payload: { conversationId: string }): Promise<MessageListResult>
        searchConversations(payload: { query: string }): Promise<ConversationListResult>
        getDataDir(): Promise<{
          ok: boolean
          message?: string
          path?: string
          entries?: Array<{ name: string; isDir: boolean; size: number }>
        }>
        openDataDir(): Promise<{ ok: boolean; message?: string }>
      }
      // 用量汇总与补报
      usage: {
        summary(): Promise<PlatformUsageSummary>
        // 阶段 27：当前账号额度流水明细
        ledger(): Promise<{ ok: boolean; message?: string; items: PlatformUsageLedgerRecord[] }>
        flush(): Promise<{ ok: boolean; message?: string; reported: number; pending?: number }>
      }
      // 阶段 27：平台总管理员 Token 发放
      tokens: {
        // 可选发放对象（租户 + 用户）
        recipients(): Promise<TokenGrantRecipientsView>
        // 执行发放（追加到已用额度）
        grant(payload: TokenGrantRequest): Promise<TokenGrantResult>
        // 发放批次历史
        history(): Promise<TokenGrantHistoryResult>
      }
      // 阶段 27：信息中心
      notifications: {
        // 未读汇总与登录弹窗公告
        summary(): Promise<NotificationSummaryView>
        // 信息中心完整列表
        center(): Promise<NotificationCenterView>
        // 标记公告已读
        readAnnouncement(id: string): Promise<{ ok: boolean; message?: string }>
        // 标记个人通知已读
        readNotification(id: string): Promise<{ ok: boolean; message?: string }>
        // 全部已读
        readAll(): Promise<{ ok: boolean; message?: string }>
      }
      // 阶段 27：平台管理员官方公告管理
      announcements: {
        // 全部官方公告
        list(): Promise<AnnouncementAdminResult>
        // 发布官方公告
        create(payload: Record<string, unknown>): Promise<AnnouncementAdminResult>
        // 删除官方公告
        remove(id: string): Promise<{ ok: boolean; message?: string }>
      }
      // 阶段 27：官方智能体只读体验与发布管理
      officialAgents: {
        // 用户只读列表
        list(): Promise<OfficialAgentListResult>
        // 用户只读详情
        detail(id: string): Promise<{ ok: boolean; message?: string; agent?: OfficialAgentView }>
        // 开始对话（订阅与安装校验通过后返回本机只读配置 ID）
        start(id: string): Promise<OfficialAgentStartResult>
        // 管理员/开发者管理列表
        adminList(): Promise<OfficialAgentAdminResult>
        // 管理员/开发者新建或更新
        save(payload: OfficialAgentInput): Promise<OfficialAgentAdminResult>
        // 管理员/开发者删除
        remove(id: string): Promise<{ ok: boolean; message?: string }>
      }
      // Agent 会话与流式事件
      agent: {
        list(): Promise<unknown[]>
        save(payload: unknown): Promise<unknown>
        // 发起流式对话；成功时返回会话 ID 与本次实际落盘的附件（用于更新乐观消息里的相对路径）
        stream(payload: ChatStreamPayload): Promise<{
          ok: boolean
          conversationId?: string
          attachments?: ChatAttachmentView[]
          message?: string
        }>
        // 阶段 33：退出/绑定当前会话专家（自动匹配纠错或手动切换）
        unbind(conversationId: string): Promise<AgentUnbindResult>
        // 阶段 33：手动把会话绑定到指定智能体（标记 manual）
        bind(payload: { conversationId: string; agentId: string }): Promise<AgentUnbindResult & { agent?: AgentConfigView }>
        abort(id: string): Promise<unknown>
        // 阶段 22：运行中发送引导消息（入队等待主循环在安全边界注入；失败由渲染层回退为普通新消息）
        steer(payload: ChatSteerPayload): Promise<ChatSteerResult>
        // 阶段 22B：强行引导——立即中断当前运行，保留半截回复后由渲染层把新指令作为下一轮发送
        interruptSteer(conversationId: string): Promise<{ ok: boolean; interrupted?: boolean; code?: string; message?: string }>
        // 查询是否存在中断检查点（阶段 21K：附带历史版本列表供选择恢复点）
        checkpoint(
          conversationId: string
        ): Promise<{ ok: boolean; exists: boolean; step?: number; updatedAt?: string; versions?: AgentCheckpointVersion[] }>
        // 阶段 17C：列出当前账号所有未完成检查点
        checkpoints(): Promise<AgentCheckpointListResult>
        // 阶段 20B：列出指定会话的后台子 Agent 任务（状态条）
        subagentBackgrounds(conversationId: string): Promise<{
          ok: boolean
          message?: string
          runs: Array<{
            runId: string
            agent: string
            task: string
            status: 'running' | 'completed' | 'failed' | 'interrupted'
            result: string
            createdAt: string
          }>
        }>
        // 清除检查点，放弃续跑
        clearCheckpoint(conversationId: string): Promise<{ ok: boolean; message?: string }>
        // 回传权限确认结果：允许一次 / 始终允许 / 拒绝
        respondPermission(payload: { callId: string; decision: PermissionResponseKind }): Promise<{ ok: boolean; message?: string }>
        rules(conversationId: string): Promise<{
          ok: boolean
          message?: string
          reason?: string
          truncated?: boolean
          sources: Array<{ relativePath: string; scope: 'root' | 'subdirectory'; truncated: boolean }>
        }>
        onEvent(listener: (event: ChatAgentEvent) => void): () => void
      }
      // 任务产物工作台（阶段 14D）
      artifacts: {
        list(conversationId: string): Promise<{ ok: boolean; items: ArtifactItemView[]; workspaceRoot?: string; message?: string }>
        existing(conversationId: string, relativePaths: string[]): Promise<{ ok: boolean; paths: string[]; message?: string }>
        read(conversationId: string, relativePath: string): Promise<ArtifactReadResult>
        reveal(conversationId: string, relativePath?: string): Promise<{ ok: boolean; message?: string }>
        export(conversationId: string, relativePath: string): Promise<{ ok: boolean; filePath?: string; message?: string; cancelled?: boolean }>
        versions(conversationId: string, relativePath: string): Promise<ArtifactVersionsResult>
        compare(
          conversationId: string,
          leftChangeId: string,
          leftSide: 'before' | 'after',
          rightChangeId: string,
          rightSide: 'before' | 'after'
        ): Promise<ArtifactCompareResult>
        exportBatch(conversationId: string, relativePaths: string[]): Promise<ArtifactBatchExportResult>
      }
      // 阶段 23：右侧工作台内置浏览器（按会话共享 WebContentsView）
      browser: {
        getState(conversationId: string): Promise<BrowserPanelActionResult>
        setBounds(conversationId: string, bounds: BrowserPanelBounds | null): Promise<BrowserPanelActionResult>
        navigate(conversationId: string, url: string): Promise<BrowserPanelActionResult>
        newTab(conversationId: string, url: string): Promise<BrowserPanelActionResult>
        switchTab(conversationId: string, tabId: string): Promise<BrowserPanelActionResult>
        closeTab(conversationId: string, tabId?: string): Promise<BrowserPanelActionResult>
        navAction(conversationId: string, action: 'back' | 'forward' | 'reload' | 'stop'): Promise<BrowserPanelActionResult>
        openExternal(conversationId: string, url?: string): Promise<BrowserPanelActionResult>
        onState(listener: (state: BrowserPanelState) => void): () => void
      }
      // 阶段 32：对话摘要（概览）面板
      conversation: {
        // 聚合当前会话的相关记忆、产物、资源、后台任务与任务规划
        overview(conversationId: string): Promise<ConversationOverviewResult>
        // 从摘要面板停止当前会话工作区运行中的后台命令会话
        stopBackgroundShell(
          conversationId: string,
          sessionId: string
        ): Promise<{ ok: boolean; message?: string; status?: string; killed?: boolean }>
      }
      // Agent 性能评测（阶段 14E / 15B）
      eval: {
        summary(rangeDays: number): Promise<{ ok: boolean; summary?: AgentEvalSummary; message?: string }>
        regression(): Promise<{ ok: boolean; state?: AgentRegressionState; message?: string }>
        runRegression(): Promise<{ ok: boolean; state?: AgentRegressionState; message?: string }>
        // 阶段 18B：调用追踪列表、详情与 OTLP JSON 导出
        traces(payload?: { conversationId?: string; limit?: number }): Promise<AgentTraceListResult>
        trace(traceId: string): Promise<{ ok: boolean; trace?: AgentTraceDetail; message?: string }>
        exportTrace(traceId: string): Promise<{ ok: boolean; path?: string; cancelled?: boolean; message?: string }>
        // 阶段 40：线上质量诊断汇总
        quality(rangeDays: number): Promise<{ ok: boolean; quality?: AgentQualitySummary; message?: string }>
        // 阶段 42：离线 Dataset 沉淀、LLM 评审与云端报表
        promoteIssue(messageId: string): Promise<{ ok: boolean; task?: AgentEvalDatasetTaskView; message?: string }>
        datasetTasks(limit?: number): Promise<{ ok: boolean; tasks?: AgentEvalDatasetTaskView[]; message?: string }>
        deleteDatasetTask(taskId: string): Promise<{ ok: boolean; message?: string }>
        exportDataset(): Promise<{ ok: boolean; path?: string; count?: number; cancelled?: boolean; message?: string }>
        judgeStatus(): Promise<{
          ok: boolean
          enabled?: boolean
          storedEnabled?: boolean
          envForced?: boolean
          reason?: string
          calibrationCount?: number
          message?: string
        }>
        // 阶段 42 补强：平台最高管理员切换界面持久化付费评审开关
        setJudgeEnabled(enabled: boolean): Promise<{
          ok: boolean
          enabled?: boolean
          storedEnabled?: boolean
          envForced?: boolean
          reason?: string
          calibrationCount?: number
          message?: string
        }>
        // 阶段 42 补强：可指定本次评审使用的桌面模型配置
        runJudge(payload: { confirmPaid: boolean; profileId?: string }): Promise<{ ok: boolean; run?: JudgeRunView; message?: string }>
        judgeRuns(limit?: number): Promise<{ ok: boolean; runs?: JudgeRunView[]; message?: string }>
        cloudSync(rangeDays: number): Promise<{ ok: boolean; synced?: number; syncedIds?: string[]; message?: string }>
        cloudReports(payload?: { scope?: 'mine' | 'tenant' | 'platform'; tenantId?: string; limit?: number }): Promise<{
          ok: boolean
          reports?: EvalCloudReportRecord[]
          message?: string
        }>
      }
      // 阶段 40：助手回答用户反馈
      feedback: {
        set(payload: {
          messageId: string
          conversationId: string
          rating: 'up' | 'down' | 'none'
          reasons?: string[]
          note?: string
        }): Promise<{ ok: boolean; message?: string }>
        list(conversationId: string): Promise<{ ok: boolean; feedback?: MessageFeedbackView[]; message?: string }>
      }
      // MCP 服务器管理
      mcp: {
        list(): Promise<McpServerView[]>
        save(payload: McpServerInput): Promise<{ ok: boolean; message?: string; server?: McpServerView }>
        importJson(json: string): Promise<{
          ok: boolean
          message?: string
          imported: McpServerView[]
          failed: Array<{ name: string; message: string }>
        }>
        test(payload: { id: string } | McpServerInput): Promise<McpTestResult>
        listTools(id: string): Promise<{ ok: boolean; tools: McpToolView[]; message?: string }>
        toggle(id: string, enabled: boolean, confirmed?: boolean): Promise<{ ok: boolean; message?: string }>
        remove(id: string): Promise<{ ok: boolean; message?: string }>
        // 阶段 20F：OAuth 2.1 授权码 + PKCE 连接器
        oauthStart(id: string): Promise<{ ok: boolean; message: string }>
        oauthStatus(id: string): Promise<{ status: 'none' | 'valid' | 'expired' | 'missing' }>
        oauthRevoke(id: string): Promise<{ ok: boolean; message?: string }>
      }
      // Skill 包管理
      skill: {
        list(): Promise<SkillPackageView[]>
        importFolder(): Promise<SkillImportResult>
        importZip(): Promise<SkillImportResult>
        get(id: string): Promise<SkillDetailView | null>
        toggle(id: string, enabled: boolean, confirmed?: boolean): Promise<{ ok: boolean; message?: string }>
        remove(id: string): Promise<{ ok: boolean; message?: string }>
      }
      // 生命周期 Hooks（阶段 16C）：查看、保存、删除用户配置
      hooks: {
        // 列出用户与插件 Hook
        list(): Promise<HookListResult>
        // 新增或更新用户 Hook
        save(payload: HookConfigInput): Promise<HookListResult>
        // 删除用户 Hook
        remove(id: string): Promise<HookListResult>
      }
      // 市场与在线导入（阶段 5G）
      market: {
        // 列出可用市场源
        sources(): Promise<MarketSourceView[]>
        // 搜索市场条目
        search(payload: MarketSearchInput): Promise<MarketSearchResult>
        // 安装市场目录条目
        install(payload: MarketInstallInput): Promise<MarketInstallResult>
        // 预览链接 / Git / 本地包 / mcpServers JSON
        previewImport(payload: MarketImportPreviewInput): Promise<MarketImportPreviewResult>
        // 确认安装暂存候选
        commitImport(payload: MarketImportCommitInput): Promise<MarketInstallResult>
        // 最近市场安装审计
        audit(): Promise<MarketAuditRecord[]>
        // 管理员确认上传已解析预览的官方候选（MCP / Skill 共用，携带订阅策略）
        uploadOfficialCandidate(payload: OfficialMarketUploadCandidateInput): Promise<OfficialMarketUploadResult>
        // 管理员删除官方市场条目（MCP / Skill 共用）
        deleteOfficial(payload: OfficialMarketDeleteInput): Promise<OfficialMarketDeleteResult>
        // 管理员保存官方 MCP / Skill 上传格式模板
        saveOfficialTemplate(kind: OfficialUploadKind): Promise<OfficialTemplateSaveResult>
        // 阶段 25：我的订阅列表
        mySubscriptions(): Promise<MarketSubscriptionListResult>
        // 阶段 25：申请订阅官方条目
        requestSubscription(payload: { itemType: 'mcp' | 'skill'; itemId: string }): Promise<MarketSubscriptionActionResult>
        // 阶段 25：取消待审批的订阅申请
        cancelSubscription(payload: { id: string }): Promise<MarketSubscriptionActionResult>
        // 阶段 25：平台管理员查看待审批订阅
        pendingSubscriptions(): Promise<MarketSubscriptionListResult>
        // 阶段 25：平台管理员审批订阅申请
        reviewSubscription(payload: {
          id: string
          action: 'approve' | 'reject'
          note: string
        }): Promise<MarketSubscriptionActionResult>
      }
      // 管理员云端模型配置（渠道 + 试用额度）
      adminLlm: {
        // 列出当前租户可见的云端模型渠道
        listChannels(): Promise<AdminLlmChannelsResult>
        // 新建或更新租户私有渠道
        saveChannel(payload: CloudLlmChannelSaveInput): Promise<AdminLlmChannelResult>
        // 删除租户私有渠道
        deleteChannel(id: string): Promise<AdminLlmActionResult>
        // 读取租户级试用额度等配置
        getSettings(): Promise<AdminLlmSettingsResult>
        // 保存租户级试用额度
        saveSettings(payload: { trial_token_quota: number }): Promise<AdminLlmSettingsResult>
        // 自动拉取上游 /models 模型列表
        discoverModels(payload: CloudLlmDiscoverModelsInput): Promise<AdminLlmDiscoverModelsResult>
      }
      // 组织管理（阶段 21G）：平台管理员客户管理与平台内部账号
      org: {
        // 列出客户租户（阶段 80：payload.includeDeleted=true 时包含已软删除客户）
        listCustomers(payload?: { includeDeleted?: boolean }): Promise<CustomerListResult>
        // 开客户租户 + 建客户管理员（返回一次性初始密码）
        createCustomer(payload: CreateCustomerInput): Promise<CreateCustomerActionResult>
        // 修改客户租户状态（suspended 停用 / active 恢复 / trial 转试用）
        updateCustomerStatus(payload: { tenantId: string; status: string }): Promise<OrgActionResult>
        // 阶段 80：软删除客户租户（需输入客户名称二次确认）
        deleteCustomer(payload: { tenantId: string; confirmName: string }): Promise<OrgActionResult>
        // 阶段 80：恢复已软删除的客户租户
        restoreCustomer(payload: { tenantId: string }): Promise<OrgActionResult>
        // 列出平台租户内部账号（阶段 80：payload.includeDeleted=true 时包含已软删除账号）
        listPlatformAccounts(payload?: { includeDeleted?: boolean }): Promise<PlatformAccountListResult>
        // 建平台内部账号（管理员 / 开发者，返回一次性初始密码）
        createPlatformAccount(payload: CreatePlatformAccountInput): Promise<CreatePlatformAccountActionResult>
        // 阶段 80：停用/恢复平台内部账号
        updatePlatformAccountStatus(payload: { userId: string; status: string }): Promise<OrgActionResult>
        // 阶段 80：软删除平台内部账号
        deletePlatformAccount(payload: { userId: string }): Promise<OrgActionResult>
        // 阶段 80：恢复已软删除的平台内部账号
        restorePlatformAccount(payload: { userId: string }): Promise<OrgActionResult>
      }
      // 会话工作区：目录浏览、切换、恢复默认与打开目录
      workspace: {
        // 读取当前会话工作区状态与目录条目（可带 subPath 浏览子目录）
        state(payload?: { conversationId?: string; subPath?: string }): Promise<WorkspaceStateView>
        // 弹系统对话框选择当前会话的工作区目录
        chooseRoot(payload?: { conversationId?: string }): Promise<WorkspaceStateView>
        // 恢复当前会话的默认工作区目录
        resetRoot(payload?: { conversationId?: string }): Promise<WorkspaceStateView>
        // 用系统文件管理器打开当前会话工作区根目录
        openRoot(payload?: { conversationId?: string }): Promise<{ ok: boolean; message?: string }>
      }
      // 文件修改历史：diff 审查与一键回滚
      fileHistory: {
        // 列出当前会话内置文件工具的修改记录
        list(payload: { conversationId: string }): Promise<{ ok: boolean; message?: string; changes: FileChangeView[] }>
        // 回滚指定修改记录
        revert(payload: { conversationId: string; id: string }): Promise<{ ok: boolean; message?: string; path?: string; changes?: FileChangeView[] }>
      }
      // 项目：列表、工作目录选择、创建、更新、删除与打开目录
      projects: {
        // 列出当前账号的全部项目
        list(): Promise<ProjectListResult>
        // 弹系统对话框选择项目工作目录
        pickFolder(): Promise<ProjectPickFolderResult>
        // 新建项目
        create(payload: { name: string; workspacePath: string }): Promise<ProjectMutationResult>
        // 更新项目名称或工作目录
        update(payload: { id: string; name?: string; workspacePath?: string }): Promise<ProjectMutationResult>
        // 删除项目（项目内会话移回普通会话）
        remove(payload: { id: string }): Promise<ProjectMutationResult>
        // 在系统文件管理器中打开项目工作目录
        openFolder(payload: { id: string }): Promise<{ ok: boolean; message?: string }>
      }
      // 附件选择：上传文件或图片、添加文件夹、拖拽识别与图片预览
      attachments: {
        // 多选文件/图片
        pickFiles(): Promise<AttachmentPickResult>
        // 选择单个文件夹
        pickFolder(): Promise<AttachmentPickResult>
        // 把拖拽/粘贴得到的 File 对象转成磁盘绝对路径
        getPathForFile(file: File): string
        // 通过本地路径识别附件类型
        describePaths(paths: string[]): Promise<AttachmentDescribeResult>
        // 读取系统剪贴板图片并保存为临时文件，返回待发送图片附件
        pasteClipboardImage(): Promise<AttachmentPickResult>
        // 读取本地图片预览 dataURL
        previewLocal(path: string): Promise<AttachmentPreviewResult>
        // 读取会话工作区内已落库图片的预览 dataURL
        previewMessage(payload: { conversationId: string; relativePath: string }): Promise<AttachmentPreviewResult>
      }
      // 阶段 33：主对话多智能体路由设置与审计
      multiagent: {
        // 读取路由设置
        getSettings(): Promise<MultiAgentSettingsResult>
        // 局部更新路由设置
        updateSettings(payload: { patch: Partial<MultiAgentSettings> }): Promise<MultiAgentSettingsResult>
        // 读取最近路由审计与委派记录
        audit(payload?: { conversationId?: string; limit?: number }): Promise<RouteAuditListResult>
        // 阶段 63：读取通用智能体配置
        getGeneralConfig(): Promise<GeneralAgentConfigResult>
        // 阶段 63：局部更新通用智能体配置
        updateGeneralConfig(payload: GeneralAgentConfigUpdateInput): Promise<GeneralAgentConfigResult>
      }
      // 自定义智能体配置：列表、保存、删除
      agents: {
        // 列出当前账号的全部智能体
        list(): Promise<AgentConfigListResult>
        // 新建或更新智能体
        save(payload: AgentConfigInput): Promise<AgentConfigMutationResult>
        // 删除智能体
        remove(id: string): Promise<AgentConfigMutationResult>
      }
      // 自定义子 Agent 定义：列表、保存、删除
      subagents: {
        // 列出当前账号的全部子 Agent 定义
        list(): Promise<SubagentConfigListResult>
        // 新建或更新子 Agent 定义
        save(payload: SubagentConfigInput): Promise<SubagentConfigMutationResult>
        // 删除子 Agent 定义
        remove(id: string): Promise<SubagentConfigMutationResult>
      }
      // 普通设置读写
      settings: {
        get(): Promise<Record<string, unknown>>
        set(payload: unknown): Promise<unknown>
      }
      // 长期记忆（阶段 7；阶段 17B 支持筛选、置信度与写入审计）
      memory: {
        list(payload?: MemoryListQuery): Promise<MemoryListResult>
        save(payload: {
          content: string
          tags?: string[]
          confidence?: number
          importance?: number
        }): Promise<MemoryListResult & { item?: MemoryItemView }>
        remove(id: string): Promise<MemoryListResult>
        clear(): Promise<MemoryListResult>
        audits(limit?: number): Promise<MemoryAuditListResult>
      }
      // 工具细粒度权限规则（阶段 7）：查看、新增/更新、删除
      permissionRules: {
        list(): Promise<PermissionRuleListResult>
        save(payload: { toolName: string; pattern?: string; decision?: 'allow' | 'deny' }): Promise<PermissionRuleListResult>
        remove(id: string): Promise<PermissionRuleListResult>
      }
      // 定时任务（阶段 8）：列表、保存、删除、启停、立即运行与运行历史
      scheduler: {
        list(): Promise<ScheduledTaskListResult>
        save(payload: ScheduledTaskSaveInput): Promise<ScheduledTaskListResult>
        remove(id: string): Promise<ScheduledTaskListResult>
        toggle(payload: { id: string; enabled: boolean }): Promise<ScheduledTaskListResult>
        runNow(id: string): Promise<{ ok: boolean; message?: string }>
        runs(payload: { taskId: string; limit?: number }): Promise<ScheduledTaskRunsResult>
      }
      // 阶段 46：员工培训中心（主进程登录校验，云端权限与租户隔离）
      training: {
        overview(): Promise<unknown>
        positions(): Promise<unknown>
        knowledgePoints(): Promise<unknown>
        courses(payload?: unknown): Promise<unknown>
        courseDetail(payload: unknown): Promise<unknown>
        completeLesson(payload: unknown): Promise<unknown>
        exams(payload?: unknown): Promise<unknown>
        examDetail(payload: unknown): Promise<unknown>
        submitExam(payload: unknown): Promise<unknown>
        createExam(payload: unknown): Promise<unknown>
        createCourse(payload: unknown): Promise<unknown>
        createQuestion(payload: unknown): Promise<unknown>
        updateCourse(payload: unknown): Promise<unknown>
        createLesson(payload: unknown): Promise<unknown>
        questions(payload?: unknown): Promise<unknown>
        reviewQuestion(payload: unknown): Promise<unknown>
        practice(payload: unknown): Promise<unknown>
        learningPath(payload?: unknown): Promise<unknown>
        progress(): Promise<unknown>
        wrongQuestions(): Promise<unknown>
        assignments(): Promise<unknown>
        createAssignment(payload: unknown): Promise<unknown>
        updateAssignment(payload: unknown): Promise<unknown>
        ingestEvent(payload: unknown): Promise<unknown>
        scenarios(payload?: unknown): Promise<unknown>
        // 阶段 61：知识点/岗位/陪练场景管理端 CRUD
        createKnowledgePoint(payload: unknown): Promise<unknown>
        updateKnowledgePoint(payload: unknown): Promise<unknown>
        deleteKnowledgePoint(payload: unknown): Promise<unknown>
        createPosition(payload: unknown): Promise<unknown>
        updatePosition(payload: unknown): Promise<unknown>
        deletePosition(payload: unknown): Promise<unknown>
        createScenario(payload: unknown): Promise<unknown>
        updateScenario(payload: unknown): Promise<unknown>
        deleteScenario(payload: unknown): Promise<unknown>
        submitRoleplay(payload: unknown): Promise<unknown>
        roleplayReply(payload: unknown): Promise<unknown>
        knowledgeSearch(payload: unknown): Promise<unknown>
        knowledgeOptions(): Promise<unknown>
        workflowStart(payload: unknown): Promise<unknown>
        workflowResume(payload: unknown): Promise<unknown>
        workflowList(): Promise<unknown>
        workflowGet(payload: unknown): Promise<unknown>
        // 阶段 58：考试状态机/阅卷/复核/管理端 CRUD
        startExam(payload: unknown): Promise<unknown>
        saveExamDraft(payload: unknown): Promise<unknown>
        listAttempts(payload?: unknown): Promise<unknown>
        getAttempt(payload: unknown): Promise<unknown>
        listManualReviews(payload?: unknown): Promise<unknown>
        reviewAnswer(payload: unknown): Promise<unknown>
        updateExam(payload: unknown): Promise<unknown>
        deleteExam(payload: unknown): Promise<unknown>
        updateQuestion(payload: unknown): Promise<unknown>
        deleteQuestion(payload: unknown): Promise<unknown>
        updateLesson(payload: unknown): Promise<unknown>
        deleteLesson(payload: unknown): Promise<unknown>
        deleteCourse(payload: unknown): Promise<unknown>
        listUsers(): Promise<unknown>
        setUserPositions(payload: unknown): Promise<unknown>
        setMyPositions(payload: unknown): Promise<unknown>
      }
      // 阶段 57：资料库（企业知识库 + 平台公共库）
      library: {
        options(): Promise<unknown>
        documents(payload?: unknown): Promise<unknown>
        documentDetail(payload: unknown): Promise<unknown>
        documentContent(payload: unknown): Promise<unknown>
        createDocument(payload: unknown): Promise<unknown>
        updateDocument(payload: unknown): Promise<unknown>
        deleteDocument(payload: unknown): Promise<unknown>
        createVersion(payload: unknown): Promise<unknown>
        publishDocument(payload: unknown): Promise<unknown>
        archiveDocument(payload: unknown): Promise<unknown>
        reindexDocument(payload: unknown): Promise<unknown>
        ingestJobs(payload?: unknown): Promise<unknown>
        importUrl(payload: unknown): Promise<unknown>
      }
      // 模型配置管理
      models: {
        // 列出全部模型（已脱敏）
        list(): Promise<ModelProfileView[]>
        // 保存新建或编辑的模型
        save(payload: ModelProfileInput): Promise<ModelProfileView>
        // 删除模型并返回最新列表
        remove(id: string): Promise<ModelProfileView[]>
        // 设为默认模型并返回最新列表
        setDefault(id: string): Promise<ModelProfileView[]>
        // 测试连接
        test(payload: ModelProfileInput): Promise<ModelTestResult>
        // 拉取远程模型列表
        listRemote(payload: ListRemoteModelsInput): Promise<ListRemoteModelsResult>
        // 查询当前模型服务商账户余额（不支持的厂商返回 supported=false）
        balance(id?: string): Promise<ProviderBalanceView>
      }
    }
  }
}

export {}
