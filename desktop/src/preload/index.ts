import { contextBridge, ipcRenderer, webUtils } from 'electron'
// 跨 IPC 边界统一纯化：剥离 Vue 响应式 Proxy 等不可克隆值
import { toPlainIpcData } from '@shared/ipc-safe'

// 统一 IPC 调用入口：所有 invoke 参数与返回值都先转成纯数据，避免「An object could not be cloned.」
function safeInvoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  // 逐个参数纯化，Proxy / 函数等不可克隆值在这里被还原成普通数据
  const plainArgs = args.map((arg) => (arg === undefined ? undefined : toPlainIpcData(arg)))
  // 发起调用并把返回值同样纯化一次，防止主进程返回里混入不可克隆对象
  return ipcRenderer.invoke(channel, ...plainArgs).then((result) => toPlainIpcData(result)) as Promise<T>
}

const api = {
  system: {
    ping: () => safeInvoke('system:ping'),
    // 读取开机自动启动状态
    getAutoLaunch: () => safeInvoke('system:getAutoLaunch'),
    // 设置开机自动启动开关
    setAutoLaunch: (enabled: boolean) => safeInvoke('system:setAutoLaunch', enabled),
    // 阶段 79：同步渲染层主题到主进程：更新主窗口底色与原生主题（Windows 标题栏、右键菜单、滚动条跟随）
    setTheme: (payload: unknown) => safeInvoke('system:setTheme', payload)
  },
  // 阶段 70：本地运行日志（渲染层上报、目录信息、打开目录、导出诊断包）
  logs: {
    // 渲染层错误 / 异常上报（主进程统一脱敏后落盘）
    report: (payload: unknown) => safeInvoke('logs:report', payload),
    // 读取日志目录与现有日志文件列表
    getInfo: () => safeInvoke('logs:getInfo'),
    // 用系统文件管理器打开日志目录
    openDir: () => safeInvoke('logs:openDir'),
    // 导出诊断包到用户选择的位置
    exportBundle: () => safeInvoke('logs:exportBundle')
  },
  // 阶段 30：桌面端自助更新（检查 / 下载进度 / 重启安装）
  updater: {
    // 读取当前更新状态快照
    getState: () => safeInvoke('updater:getState'),
    // 手动检查更新（发现新版本会自动后台下载）
    check: () => safeInvoke('updater:check'),
    // 立即重启并安装已下载的新版本
    quitAndInstall: () => safeInvoke('updater:quitAndInstall'),
    // 打开或关闭后台自动检查更新
    setAutoCheck: (enabled: boolean) => safeInvoke('updater:setAutoCheck', enabled),
    // 订阅主进程推送的更新状态变化，返回取消订阅函数
    onState: (listener: (state: unknown) => void) => {
      // 包装 IPC 事件对象，只把状态数据透传给渲染层
      const handler = (_: Electron.IpcRendererEvent, state: unknown): void => listener(state)
      // 注册监听
      ipcRenderer.on('updater:state', handler)
      // 返回取消订阅函数，组件卸载时释放
      return () => ipcRenderer.removeListener('updater:state', handler)
    }
  },
  auth: {
    login: (payload: unknown) => safeInvoke('auth:login', payload),
    // 阶段 28：验证码登录——申请邮箱登录验证码
    sendLoginCode: (payload: unknown) => safeInvoke('auth:sendLoginCode', payload),
    // 阶段 28：验证码登录——邮箱 + 验证码换令牌
    loginWithCode: (payload: unknown) => safeInvoke('auth:loginWithCode', payload),
    // 阶段 28：忘记密码——发送邮箱验证码
    forgotPassword: (payload: unknown) => safeInvoke('auth:forgotPassword', payload),
    // 阶段 28：忘记密码——凭验证码重置密码
    resetPassword: (payload: unknown) => safeInvoke('auth:resetPassword', payload),
    // 阶段 28：登录后修改密码
    changePassword: (payload: unknown) => safeInvoke('auth:changePassword', payload),
    // 阶段 21L：自助注册已关闭，移除了 auth:register 通道
    restore: () => safeInvoke('auth:restore'),
    logout: () => safeInvoke('auth:logout'),
    // 阶段 21B：切换激活租户
    switchTenant: (tenantId: string) => safeInvoke('auth:switchTenant', tenantId),
    // 阶段 21B：接受租户邀请
    acceptInvitation: (membershipId: string) => safeInvoke('auth:acceptInvitation', membershipId),
    // 阶段 32 修复：订阅主进程推送的「会话已失效，需重新登录」事件，返回取消订阅函数
    onSessionExpired: (listener: (payload: unknown) => void) => {
      // 包装 IPC 事件对象，只把负载数据透传给渲染层
      const handler = (_: Electron.IpcRendererEvent, payload: unknown): void => listener(payload)
      // 注册监听（通道名与主进程 SESSION_EXPIRED_CHANNEL 保持一致）
      ipcRenderer.on('auth:session-expired', handler)
      // 返回取消订阅函数，组件卸载时释放
      return () => ipcRenderer.removeListener('auth:session-expired', handler)
    },
    // 阶段 61：订阅主进程推送的「会话资料已后台校准更新」事件，返回取消订阅函数
    onSessionUpdated: (listener: (payload: unknown) => void) => {
      // 包装 IPC 事件对象，只把负载数据透传给渲染层
      const handler = (_: Electron.IpcRendererEvent, payload: unknown): void => listener(payload)
      // 注册监听（通道名与主进程 SESSION_UPDATED_CHANNEL 保持一致）
      ipcRenderer.on('auth:session-updated', handler)
      // 返回取消订阅函数，组件卸载时释放
      return () => ipcRenderer.removeListener('auth:session-updated', handler)
    }
  },
  users: {
    getMe: () => safeInvoke('users:getMe'),
    updateMe: (payload: unknown) => safeInvoke('users:updateMe', payload),
    pickAvatar: () => safeInvoke('users:pickAvatar')
  },
  // 本地会话与消息接口：渲染层经主进程读写 SQLite，全部由主进程做登录鉴权
  localdb: {
    // 列出当前账号会话，可带搜索词
    listConversations: (payload?: unknown) => safeInvoke('localdb:listConversations', payload),
    // 新建会话
    createConversation: (payload?: unknown) => safeInvoke('localdb:createConversation', payload),
    // 重命名会话
    renameConversation: (payload: unknown) => safeInvoke('localdb:renameConversation', payload),
    // 阶段 77：置顶/取消置顶会话
    setConversationPinned: (payload: unknown) => safeInvoke('localdb:setConversationPinned', payload),
    // 阶段 17C：从指定消息分叉出新会话
    forkConversation: (payload: unknown) => safeInvoke('localdb:forkConversation', payload),
    // 删除会话
    deleteConversation: (payload: unknown) => safeInvoke('localdb:deleteConversation', payload),
    // 读取某会话消息
    getMessages: (payload: unknown) => safeInvoke('localdb:getMessages', payload),
    // 搜索会话（标题 + 消息正文）
    searchConversations: (payload: unknown) => safeInvoke('localdb:searchConversations', payload),
    // 读取当前租户本地数据目录清单
    getDataDir: () => safeInvoke('localdb:getDataDir'),
    // 用系统文件管理器打开当前租户本地数据目录
    openDataDir: () => safeInvoke('localdb:openDataDir')
  },
  // 用量汇总与本地用量补报
  usage: {
    // 查询当前登录租户的额度余额（会顺带补报本地 pending 用量）
    // 阶段 27：信息中心汇总
    summary: () => safeInvoke('usage:summary'),
    // 阶段 27：额度流水明细
    ledger: () => safeInvoke('usage:ledger'),
    // 手动补报本地待上报用量
    flush: () => safeInvoke('usage:flush')
  },
  agent: {
    list: () => safeInvoke('agent:list'),
    save: (payload: unknown) => safeInvoke('agent:save', payload),
    stream: (payload: unknown) => safeInvoke('agent:stream', payload),
    abort: (id: string) => safeInvoke('agent:abort', id),
    // 阶段 22：运行中发送引导消息（不打断当前输出，在安全边界注入模型上下文）
    steer: (payload: unknown) => safeInvoke('agent:steer', payload),
    // 阶段 22B：强行引导——立即中断当前输出，保留半截回复后由渲染层把新指令作为下一轮发送
    interruptSteer: (conversationId: string) => safeInvoke('agent:interruptSteer', conversationId),
    // 查询当前会话是否有可继续执行的任务检查点（阶段 21K：返回值附带历史版本摘要列表）
    checkpoint: (conversationId: string) => safeInvoke('agent:checkpoint', { conversationId }),
    // 阶段 17C：列出当前账号全部未完成检查点（应用重启后检测待恢复任务）
    checkpoints: () => safeInvoke('agent:checkpoints'),
    // 阶段 20B：列出指定会话的后台子 Agent 任务（状态条）
    subagentBackgrounds: (conversationId: string) =>
      safeInvoke('agent:subagent-backgrounds', { conversationId }),
    // 阶段 17D：查询当前会话加载的项目规则来源
    rules: (conversationId: string) => safeInvoke('agent:rules', { conversationId }),
    // 放弃断点续跑并清除检查点
    clearCheckpoint: (conversationId: string) => safeInvoke('agent:clearCheckpoint', { conversationId }),
    // 回传工具权限确认结果：允许一次 / 始终允许 / 拒绝
    respondPermission: (payload: { callId: string; decision: 'allow_once' | 'always' | 'deny' }) =>
      safeInvoke('agent:permissionResponse', payload),
    // 阶段 33：退出当前会话专家绑定（回通用助手）
    unbind: (conversationId: string) => safeInvoke('agent:unbind', { conversationId }),
    // 阶段 33：手动把会话绑定到指定智能体（标记 manual，自动路由不再覆盖）
    bind: (payload: { conversationId: string; agentId: string }) => safeInvoke('agent:bind', payload),
    onEvent: (listener: (event: unknown) => void) => {
      const handler = (_: Electron.IpcRendererEvent, event: unknown): void => listener(event)
      ipcRenderer.on('agent:event', handler)
      return () => ipcRenderer.removeListener('agent:event', handler)
    }
  },
  // 任务产物工作台（阶段 14D）
  artifacts: {
    // 列出当前会话工作区产物
    list: (conversationId: string) => safeInvoke('artifacts:list', { conversationId }),
    // 产物存在性修复：批量查询消息产物路径在当前工作区是否真实存在
    existing: (conversationId: string, relativePaths: string[]) =>
      safeInvoke('artifacts:existing', { conversationId, relativePaths }),
    // 读取单个产物预览
    read: (conversationId: string, relativePath: string) =>
      safeInvoke('artifacts:read', { conversationId, relativePath }),
    // 在系统文件管理器中显示文件或打开工作区
    reveal: (conversationId: string, relativePath?: string) =>
      safeInvoke('artifacts:reveal', { conversationId, relativePath }),
    // 另存导出产物
    export: (conversationId: string, relativePath: string) =>
      safeInvoke('artifacts:export', { conversationId, relativePath }),
    // 阶段 17E：列出单文件版本历史
    versions: (conversationId: string, relativePath: string) =>
      safeInvoke('artifacts:versions', { conversationId, relativePath }),
    // 阶段 17E：对比两条版本快照
    compare: (
      conversationId: string,
      leftChangeId: string,
      leftSide: 'before' | 'after',
      rightChangeId: string,
      rightSide: 'before' | 'after'
    ) => safeInvoke('artifacts:compare', { conversationId, leftChangeId, leftSide, rightChangeId, rightSide }),
    // 阶段 17E：批量导出选中产物到目录
    exportBatch: (conversationId: string, relativePaths: string[]) =>
      safeInvoke('artifacts:exportBatch', { conversationId, relativePaths })
  },
  // 阶段 32：对话摘要（概览）面板
  conversation: {
    // 聚合当前会话的相关记忆、产物、资源、后台任务与任务规划
    overview: (conversationId: string) => safeInvoke('conversation:overview', { conversationId }),
    // 从摘要面板停止当前会话工作区运行中的后台命令会话
    stopBackgroundShell: (conversationId: string, sessionId: string) =>
      safeInvoke('conversation:stopBackgroundShell', { conversationId, sessionId })
  },
  // 阶段 23：右侧工作台内置浏览器（按会话共享 WebContentsView）
  browser: {
    // 读取当前会话浏览器标签状态
    getState: (conversationId: string) => safeInvoke('browser:getState', { conversationId }),
    // 上报原生视图在窗口内容区的位置/尺寸；null 隐藏原生视图
    setBounds: (conversationId: string, bounds: unknown) => safeInvoke('browser:setBounds', { conversationId, bounds }),
    // 地址栏导航（当前标签内跳转，无标签时新建）
    navigate: (conversationId: string, url: string) => safeInvoke('browser:navigate', { conversationId, url }),
    // 新建标签页并打开地址
    newTab: (conversationId: string, url: string) => safeInvoke('browser:newTab', { conversationId, url }),
    // 切换活动标签页
    switchTab: (conversationId: string, tabId: string) => safeInvoke('browser:switchTab', { conversationId, tabId }),
    // 关闭指定标签页（不传关闭当前活动标签）
    closeTab: (conversationId: string, tabId?: string) => safeInvoke('browser:closeTab', { conversationId, tabId }),
    // 前进/后退/刷新/停止加载
    navAction: (conversationId: string, action: 'back' | 'forward' | 'reload' | 'stop') =>
      safeInvoke('browser:navAction', { conversationId, action }),
    // 用系统默认浏览器打开当前页面或指定地址
    openExternal: (conversationId: string, url?: string) => safeInvoke('browser:openExternal', { conversationId, url }),
    // 订阅主进程推送的浏览器状态变化（标签/标题/地址/加载/前进后退）
    onState: (listener: (state: unknown) => void) => {
      const handler = (_: Electron.IpcRendererEvent, state: unknown): void => listener(state)
      ipcRenderer.on('browser:state', handler)
      return () => ipcRenderer.removeListener('browser:state', handler)
    }
  },
  // Agent 性能评测（阶段 14E / 15B）
  eval: {
    // 查询最近 N 天真实运行指标与验收结果
    summary: (rangeDays: number) => safeInvoke('eval:summary', { rangeDays }),
    // 读取最近两次固定回归集报告
    regression: () => safeInvoke('eval:regression'),
    // 运行固定回归集并保存报告
    runRegression: () => safeInvoke('eval:runRegression'),
    // 阶段 18B：调用追踪列表、详情与 OTLP JSON 导出
    traces: (payload?: { conversationId?: string; limit?: number }) =>
      safeInvoke('eval:traces', payload ?? {}),
    trace: (traceId: string) => safeInvoke('eval:trace', { traceId }),
    exportTrace: (traceId: string) => safeInvoke('eval:exportTrace', { traceId }),
    // 阶段 40：线上质量诊断汇总（标签分布、失败工具、反馈与最近问题）
    quality: (rangeDays: number) => safeInvoke('eval:quality', { rangeDays }),
    // 阶段 42：失败运行沉淀离线 Dataset、LLM 评审与云端报表
    promoteIssue: (messageId: string) => safeInvoke('eval:promoteIssue', { messageId }),
    datasetTasks: (limit?: number) => safeInvoke('eval:datasetTasks', { limit: limit ?? 50 }),
    deleteDatasetTask: (taskId: string) => safeInvoke('eval:deleteDatasetTask', { taskId }),
    exportDataset: () => safeInvoke('eval:exportDataset'),
    judgeStatus: () => safeInvoke('eval:judgeStatus'),
    // 阶段 42 补强：平台最高管理员切换界面持久化付费评审开关
    setJudgeEnabled: (enabled: boolean) => safeInvoke('eval:setJudgeEnabled', { enabled }),
    // 阶段 42 补强：支持指定本次评审使用的桌面模型配置
    runJudge: (payload: { confirmPaid: boolean; profileId?: string }) => safeInvoke('eval:runJudge', payload),
    judgeRuns: (limit?: number) => safeInvoke('eval:judgeRuns', { limit: limit ?? 20 }),
    cloudSync: (rangeDays: number) => safeInvoke('eval:cloudSync', { rangeDays }),
    cloudReports: (payload?: { scope?: 'mine' | 'tenant' | 'platform'; tenantId?: string; limit?: number }) =>
      safeInvoke('eval:cloudReports', payload ?? {})
  },
  // 阶段 40：助手回答用户反馈（👍/👎 + 原因标签）
  feedback: {
    // 保存或撤销一条反馈
    set: (payload: {
      messageId: string
      conversationId: string
      rating: 'up' | 'down' | 'none'
      reasons?: string[]
      note?: string
    }) => safeInvoke('feedback:set', {
      // 阶段 51：preload 统一转普通对象兜底，防止渲染层误传响应式代理导致 structured clone 失败
      messageId: String(payload?.messageId ?? ''),
      // 会话 ID 同样转普通字符串
      conversationId: String(payload?.conversationId ?? ''),
      // 评价类型透传
      rating: payload?.rating ?? 'none',
      // 原因数组转普通数组并过滤非字符串项
      reasons: Array.isArray(payload?.reasons) ? [...payload.reasons].map((item) => String(item)) : [],
      // 备注转普通字符串
      note: String(payload?.note ?? '')
    }),
    // 读取指定会话下当前账号的反馈
    list: (conversationId: string) => safeInvoke('feedback:list', { conversationId })
  },
  mcp: {
    list: () => safeInvoke('mcp:list'),
    save: (payload: unknown) => safeInvoke('mcp:save', payload),
    importJson: (payload: unknown) => safeInvoke('mcp:import', payload),
    test: (payload: unknown) => safeInvoke('mcp:test', payload),
    listTools: (id: string) => safeInvoke('mcp:listTools', id),
    // 启停 MCP（社区来源启用时需附带确认标记）
    toggle: (id: string, enabled: boolean, confirmed?: boolean) =>
      safeInvoke('mcp:toggle', { id, enabled, confirmed }),
    remove: (id: string) => safeInvoke('mcp:delete', id)
  },
  skill: {
    // 列出当前账号的 Skill 包
    list: () => safeInvoke('skill:list'),
    // 弹窗选择本地文件夹导入 Skill
    importFolder: () => safeInvoke('skill:importFolder'),
    // 弹窗选择 ZIP 导入 Skill
    importZip: () => safeInvoke('skill:importZip'),
    // 读取 Skill 详情与 SKILL.md 正文
    get: (id: string) => safeInvoke('skill:get', id),
    // 启停 Skill（社区来源启用时需附带确认标记）
    toggle: (id: string, enabled: boolean, confirmed?: boolean) =>
      safeInvoke('skill:toggle', { id, enabled, confirmed }),
    // 删除 Skill 包
    remove: (id: string) => safeInvoke('skill:remove', id)
  },
  // 生命周期 Hooks（阶段 16C）：用户可配置的 PreToolUse/PostToolUse/Stop/PreCompact/SubagentStart/SubagentStop
  hooks: {
    // 列出当前账号用户 Hook 与插件声明 Hook
    list: () => safeInvoke('hooks:list'),
    // 新增或更新用户 Hook
    save: (payload: unknown) => safeInvoke('hooks:save', payload),
    // 删除用户 Hook
    remove: (id: string) => safeInvoke('hooks:delete', id)
  },
  // 市场与在线导入（阶段 5G：官方市场、第三方市场源、链接/Git/本地包/JSON）
  market: {
    // 列出可用市场源
    sources: () => safeInvoke('market:sources'),
    // 搜索市场条目
    search: (payload: unknown) => safeInvoke('market:search', payload),
    // 安装市场目录条目
    install: (payload: unknown) => safeInvoke('market:install', payload),
    // 预览在线导入内容
    previewImport: (payload: unknown) => safeInvoke('market:previewImport', payload),
    // 确认安装暂存候选
    commitImport: (payload: unknown) => safeInvoke('market:commitImport', payload),
    // 读取最近市场审计
    audit: () => safeInvoke('market:audit'),
    // 管理员确认上传某个已解析预览的官方候选（MCP / Skill 共用，携带订阅策略）
    uploadOfficialCandidate: (payload: unknown) => safeInvoke('market:uploadOfficialCandidate', payload),
    // 管理员删除官方市场条目（MCP / Skill 共用）
    deleteOfficial: (payload: unknown) => safeInvoke('market:deleteOfficial', payload),
    // 管理员保存官方 MCP / Skill 上传格式模板
    saveOfficialTemplate: (kind: unknown) => safeInvoke('market:saveOfficialTemplate', { kind }),
    // 阶段 25：我的订阅列表
    mySubscriptions: () => safeInvoke('market:mySubscriptions'),
    // 阶段 25：申请订阅官方条目
    requestSubscription: (payload: unknown) => safeInvoke('market:requestSubscription', payload),
    // 阶段 25：取消待审批订阅申请
    cancelSubscription: (payload: unknown) => safeInvoke('market:cancelSubscription', payload),
    // 阶段 25：平台管理员待审批订阅列表
    pendingSubscriptions: () => safeInvoke('market:pendingSubscriptions'),
    // 阶段 25：平台管理员审批订阅申请
    reviewSubscription: (payload: unknown) => safeInvoke('market:reviewSubscription', payload)
  },
  // 会话工作区：目录浏览、切换、恢复默认与打开目录（主进程鉴权并做路径越界校验）
  workspace: {
    // 读取当前会话工作区状态与目录条目（可带 subPath 浏览子目录）
    state: (payload?: unknown) => safeInvoke('workspace:state', payload),
    // 弹系统对话框选择当前会话的工作区目录
    chooseRoot: (payload?: unknown) => safeInvoke('workspace:chooseRoot', payload),
    // 恢复当前会话的默认工作区目录
    resetRoot: (payload?: unknown) => safeInvoke('workspace:resetRoot', payload),
    // 用系统文件管理器打开当前会话工作区根目录
    openRoot: (payload?: unknown) => safeInvoke('workspace:openRoot', payload)
  },
  // 文件修改历史：列出当前会话 diff 与一键回滚（主进程鉴权并校验会话归属）
  fileHistory: {
    // 列出当前会话内置文件工具的修改记录
    list: (payload?: unknown) => safeInvoke('fileHistory:list', payload),
    // 回滚指定修改记录
    revert: (payload?: unknown) => safeInvoke('fileHistory:revert', payload)
  },
  // 项目：列表、选择工作目录、创建、更新、删除与打开工作目录（仿豆包项目分组）
  projects: {
    // 列出当前账号的全部项目
    list: () => safeInvoke('projects:list'),
    // 弹系统目录选择框挑选项目工作目录
    pickFolder: () => safeInvoke('projects:pickFolder'),
    // 新建项目
    create: (payload?: unknown) => safeInvoke('projects:create', payload),
    // 更新项目名称或工作目录
    update: (payload?: unknown) => safeInvoke('projects:update', payload),
    // 删除项目（项目内会话移回普通会话）
    remove: (payload?: unknown) => safeInvoke('projects:remove', payload),
    // 在系统文件管理器中打开项目工作目录
    openFolder: (payload?: unknown) => safeInvoke('projects:openFolder', payload)
  },
  // 附件选择（阶段 5F 修订）：上传文件或图片、添加文件夹，发送时由主进程复制进会话工作区
  attachments: {
    // 多选文件/图片
    pickFiles: () => safeInvoke('attachments:pickFiles'),
    // 选择单个文件夹
    pickFolder: () => safeInvoke('attachments:pickFolder'),
    // 把拖拽/粘贴得到的 File 对象转成磁盘绝对路径（Electron 32+ webUtils）
    getPathForFile: (file: File): string => {
      try {
        // 调 Electron 官方能力取真实路径，拿不到时返回空串
        return webUtils.getPathForFile(file) || ''
      } catch {
        // 异常时返回空串由渲染层提示
        return ''
      }
    },
    // 通过本地路径识别附件类型（拖拽上传）
    describePaths: (paths: string[]) => safeInvoke('attachments:describePaths', { paths }),
    // 读取系统剪贴板图片并保存为临时 PNG，返回图片附件（支持截图后直接 Ctrl+V）
    pasteClipboardImage: () => safeInvoke('attachments:pasteClipboardImage'),
    // 读取本地图片预览 dataURL
    previewLocal: (path: string) => safeInvoke('attachments:previewLocal', { path }),
    // 读取会话工作区内已落库图片的预览 dataURL
    previewMessage: (payload: { conversationId: string; relativePath: string }) =>
      safeInvoke('attachments:previewMessage', payload)
  },
  // 阶段 33：主对话多智能体路由设置、审计与专家协作（主进程按当前登录账号隔离）
  multiagent: {
    // 读取路由设置（含共享默认值合并结果）
    getSettings: () => safeInvoke('multiagent:getSettings'),
    // 局部更新路由设置
    updateSettings: (payload: unknown) => safeInvoke('multiagent:updateSettings', payload),
    // 读取最近路由审计与委派记录
    audit: (payload?: unknown) => safeInvoke('multiagent:audit', payload),
    // 阶段 63：读取当前账号通用智能体配置（提示词/模型/工具白名单/权限）
    getGeneralConfig: () => safeInvoke('multiagent:getGeneralConfig'),
    // 阶段 63：局部更新当前账号通用智能体配置
    updateGeneralConfig: (payload: unknown) => safeInvoke('multiagent:updateGeneralConfig', payload)
  },
  // 自定义智能体配置：列表、保存、删除（主进程按当前登录账号隔离）
  agents: {
    // 列出当前账号的全部智能体
    list: () => safeInvoke('agents:list'),
    // 新建或更新智能体
    save: (payload: unknown) => safeInvoke('agents:save', payload),
    // 删除智能体
    remove: (id: string) => safeInvoke('agents:delete', { id })
  },
  // 自定义子 Agent 定义：列表、保存、删除（主进程按当前登录账号隔离）
  subagents: {
    // 列出当前账号的全部子 Agent 定义
    list: () => safeInvoke('subagents:list'),
    // 新建或更新子 Agent 定义
    save: (payload: unknown) => safeInvoke('subagents:save', payload),
    // 删除子 Agent 定义
    remove: (id: string) => safeInvoke('subagents:delete', { id })
  },
  // 管理员云端模型配置：渠道列表、保存、删除与试用额度设置
  adminLlm: {
    // 列出当前租户可见的云端模型渠道
    listChannels: () => safeInvoke('adminLlm:listChannels'),
    // 新建或更新租户私有渠道
    saveChannel: (payload: unknown) => safeInvoke('adminLlm:saveChannel', payload),
    // 删除租户私有渠道
    deleteChannel: (id: string) => safeInvoke('adminLlm:deleteChannel', { id }),
    // 读取试用额度等租户级模型配置
    getSettings: () => safeInvoke('adminLlm:getSettings'),
    // 保存试用额度
    saveSettings: (payload: unknown) => safeInvoke('adminLlm:saveSettings', payload),
    // 自动拉取上游 /models 模型列表
    discoverModels: (payload: unknown) => safeInvoke('adminLlm:discoverModels', payload)
  },
  // 长期记忆：查看、新增、删除、清空、写入审计（阶段 7；阶段 17B 支持列表筛选与审计）
  memory: {
    // 列出记忆（可带 activeOnly / projectId 筛选）
    list: (payload?: unknown) => safeInvoke('memory:list', payload),
    // 新增记忆
    save: (payload: unknown) => safeInvoke('memory:save', payload),
    // 删除单条记忆
    remove: (id: string) => safeInvoke('memory:delete', id),
    // 清空全部记忆
    clear: () => safeInvoke('memory:clear'),
    // 查看最近写入审计
    audits: (limit?: number) => safeInvoke('memory:audits', limit)
  },
  // 工具细粒度权限规则：查看、新增/更新、删除（阶段 7）
  permissionRules: {
    // 列出规则
    list: () => safeInvoke('permissionRules:list'),
    // 新增或更新规则
    save: (payload: unknown) => safeInvoke('permissionRules:save', payload),
    // 删除规则
    remove: (id: string) => safeInvoke('permissionRules:delete', id)
  },
  // 定时任务（阶段 8）：列表、保存、删除、启停、立即运行与运行历史
  scheduler: {
    // 列出当前账号全部定时任务
    list: () => safeInvoke('scheduler:list'),
    // 新建或更新定时任务
    save: (payload: unknown) => safeInvoke('scheduler:save', payload),
    // 删除定时任务
    remove: (id: string) => safeInvoke('scheduler:delete', id),
    // 启用或停用任务
    toggle: (payload: unknown) => safeInvoke('scheduler:toggle', payload),
    // 立即运行一次
    runNow: (id: string) => safeInvoke('scheduler:runNow', id),
    // 读取某个任务的运行历史
    runs: (payload: unknown) => safeInvoke('scheduler:runs', payload)
  },
  settings: {
    get: () => safeInvoke('settings:get'),
    set: (payload: unknown) => safeInvoke('settings:set', payload)
  },
  // 组织管理（阶段 21G）：平台管理员客户管理与平台内部账号（主进程做 platform.* 权限门控）
  org: {
    // 列出客户租户（阶段 80：payload.includeDeleted=true 时包含已软删除客户）
    listCustomers: (payload?: unknown) => safeInvoke('org:listCustomers', payload),
    // 开客户租户 + 建客户管理员（返回一次性初始密码）
    createCustomer: (payload: unknown) => safeInvoke('org:createCustomer', payload),
    // 修改客户租户状态（suspended 停用 / active 恢复 / trial 转试用）
    updateCustomerStatus: (payload: unknown) => safeInvoke('org:updateCustomerStatus', payload),
    // 阶段 80：软删除客户租户（需输入客户名称二次确认）
    deleteCustomer: (payload: unknown) => safeInvoke('org:deleteCustomer', payload),
    // 阶段 80：恢复已软删除的客户租户
    restoreCustomer: (payload: unknown) => safeInvoke('org:restoreCustomer', payload),
    // 列出平台租户内部账号（阶段 80：payload.includeDeleted=true 时包含已软删除账号）
    listPlatformAccounts: (payload?: unknown) => safeInvoke('org:listPlatformAccounts', payload),
    // 建平台内部账号（管理员 / 开发者，返回一次性初始密码）
    createPlatformAccount: (payload: unknown) => safeInvoke('org:createPlatformAccount', payload),
    // 阶段 80：停用/恢复平台内部账号
    updatePlatformAccountStatus: (payload: unknown) => safeInvoke('org:updatePlatformAccountStatus', payload),
    // 阶段 80：软删除平台内部账号
    deletePlatformAccount: (payload: unknown) => safeInvoke('org:deletePlatformAccount', payload),
    // 阶段 80：恢复已软删除的平台内部账号
    restorePlatformAccount: (payload: unknown) => safeInvoke('org:restorePlatformAccount', payload)
  },
  // 阶段 27：平台总管理员 Token 发放
  tokens: {
    // 可选发放对象（租户 + 用户）
    recipients: () => safeInvoke('tokens:recipients'),
    // 执行发放（追加）
    grant: (payload: unknown) => safeInvoke('tokens:grant', payload),
    // 发放批次历史
    history: () => safeInvoke('tokens:grants')
  },
  // 阶段 27：信息中心与官方公告
  notifications: {
    // 未读汇总与登录弹窗公告
    summary: () => safeInvoke('notifications:summary'),
    // 信息中心列表
    center: () => safeInvoke('notifications:center'),
    // 标记官方公告已读
    readAnnouncement: (id: string) => safeInvoke('notifications:readAnnouncement', id),
    // 标记个人通知已读
    readNotification: (id: string) => safeInvoke('notifications:readNotification', id),
    // 全部已读
    readAll: () => safeInvoke('notifications:readAll')
  },
  // 阶段 27：平台管理员公告管理
  announcements: {
    // 全部公告
    list: () => safeInvoke('announcements:list'),
    // 发布公告
    create: (payload: unknown) => safeInvoke('announcements:create', payload),
    // 删除公告
    remove: (id: string) => safeInvoke('announcements:delete', id)
  },
  // 阶段 27：官方智能体只读体验与发布管理
  officialAgents: {
    // 用户只读列表
    list: () => safeInvoke('officialAgents:list'),
    // 用户只读详情
    detail: (id: string) => safeInvoke('officialAgents:detail', id),
    // 开始对话（方案 A：云端订阅齐全 + 本机安装检查后材质化）
    start: (id: string) => safeInvoke('officialAgents:start', id),
    // 管理员/开发者管理列表
    adminList: () => safeInvoke('officialAgents:adminList'),
    // 管理员/开发者新建或更新
    save: (payload: unknown) => safeInvoke('officialAgents:save', payload),
    // 管理员/开发者删除
    remove: (id: string) => safeInvoke('officialAgents:delete', id)
  },
  // 阶段 46：员工培训中心
  training: {
    // 管理概览
    overview: () => safeInvoke('training:overview'),
    // 岗位
    positions: () => safeInvoke('training:positions'),
    // 知识点
    knowledgePoints: () => safeInvoke('training:knowledgePoints'),
    // 课程列表
    courses: (payload?: unknown) => safeInvoke('training:courses', payload),
    // 课程详情
    courseDetail: (payload: unknown) => safeInvoke('training:courseDetail', payload),
    // 完成课时
    completeLesson: (payload: unknown) => safeInvoke('training:completeLesson', payload),
    // 试卷列表
    exams: (payload?: unknown) => safeInvoke('training:exams', payload),
    // 试卷详情
    examDetail: (payload: unknown) => safeInvoke('training:examDetail', payload),
    // 提交整卷
    submitExam: (payload: unknown) => safeInvoke('training:submitExam', payload),
    // 管理端组卷
    createExam: (payload: unknown) => safeInvoke('training:createExam', payload),
    // 管理端创建课程
    createCourse: (payload: unknown) => safeInvoke('training:createCourse', payload),
    // 阶段 58：管理端新增题目
    createQuestion: (payload: unknown) => safeInvoke('training:createQuestion', payload),
    // 阶段 58：管理端更新课程/新增课时
    updateCourse: (payload: unknown) => safeInvoke('training:updateCourse', payload),
    createLesson: (payload: unknown) => safeInvoke('training:createLesson', payload),
    // 管理端题库
    questions: (payload?: unknown) => safeInvoke('training:questions', payload),
    // 管理端题目审核
    reviewQuestion: (payload: unknown) => safeInvoke('training:reviewQuestion', payload),
    // 单题练习
    practice: (payload: unknown) => safeInvoke('training:practice', payload),
    // 学习路径
    learningPath: (payload?: unknown) => safeInvoke('training:learningPath', payload),
    // 本人进度
    progress: () => safeInvoke('training:progress'),
    // 本人错题
    wrongQuestions: () => safeInvoke('training:wrongQuestions'),
    // 培训任务
    assignments: () => safeInvoke('training:assignments'),
    // 阶段 58：管理端创建任务
    createAssignment: (payload: unknown) => safeInvoke('training:createAssignment', payload),
    // 更新任务状态
    updateAssignment: (payload: unknown) => safeInvoke('training:updateAssignment', payload),
    // 上报业务事件
    ingestEvent: (payload: unknown) => safeInvoke('training:ingestEvent', payload),
    // 陪练场景（阶段 61：支持 includeDraft 读取草稿与归档场景）
    scenarios: (payload?: unknown) => safeInvoke('training:scenarios', payload),
    // 阶段 61：知识点/岗位/陪练场景管理端 CRUD
    createKnowledgePoint: (payload: unknown) => safeInvoke('training:createKnowledgePoint', payload),
    updateKnowledgePoint: (payload: unknown) => safeInvoke('training:updateKnowledgePoint', payload),
    deleteKnowledgePoint: (payload: unknown) => safeInvoke('training:deleteKnowledgePoint', payload),
    createPosition: (payload: unknown) => safeInvoke('training:createPosition', payload),
    updatePosition: (payload: unknown) => safeInvoke('training:updatePosition', payload),
    deletePosition: (payload: unknown) => safeInvoke('training:deletePosition', payload),
    createScenario: (payload: unknown) => safeInvoke('training:createScenario', payload),
    updateScenario: (payload: unknown) => safeInvoke('training:updateScenario', payload),
    deleteScenario: (payload: unknown) => safeInvoke('training:deleteScenario', payload),
    // 提交陪练
    submitRoleplay: (payload: unknown) => safeInvoke('training:submitRoleplay', payload),
    // 阶段 53：AI 陪练多轮回复
    roleplayReply: (payload: unknown) => safeInvoke('training:roleplayReply', payload),
    // 知识库检索测试台
    knowledgeSearch: (payload: unknown) => safeInvoke('training:knowledgeSearch', payload),
    // 阶段 52：知识库检索筛选项与中文标签
    knowledgeOptions: () => safeInvoke('training:knowledgeOptions'),
    // 报告质检工作流
    workflowStart: (payload: unknown) => safeInvoke('training:workflowStart', payload),
    workflowResume: (payload: unknown) => safeInvoke('training:workflowResume', payload),
    workflowList: () => safeInvoke('training:workflowList'),
    workflowGet: (payload: unknown) => safeInvoke('training:workflowGet', payload),
    // 阶段 58：考试状态机/阅卷/复核/管理端 CRUD
    startExam: (payload: unknown) => safeInvoke('training:startExam', payload),
    saveExamDraft: (payload: unknown) => safeInvoke('training:saveExamDraft', payload),
    listAttempts: (payload?: unknown) => safeInvoke('training:listAttempts', payload),
    getAttempt: (payload: unknown) => safeInvoke('training:getAttempt', payload),
    listManualReviews: (payload?: unknown) => safeInvoke('training:listManualReviews', payload),
    reviewAnswer: (payload: unknown) => safeInvoke('training:reviewAnswer', payload),
    updateExam: (payload: unknown) => safeInvoke('training:updateExam', payload),
    deleteExam: (payload: unknown) => safeInvoke('training:deleteExam', payload),
    updateQuestion: (payload: unknown) => safeInvoke('training:updateQuestion', payload),
    deleteQuestion: (payload: unknown) => safeInvoke('training:deleteQuestion', payload),
    updateLesson: (payload: unknown) => safeInvoke('training:updateLesson', payload),
    deleteLesson: (payload: unknown) => safeInvoke('training:deleteLesson', payload),
    deleteCourse: (payload: unknown) => safeInvoke('training:deleteCourse', payload),
    listUsers: () => safeInvoke('training:listUsers'),
    setUserPositions: (payload: unknown) => safeInvoke('training:setUserPositions', payload),
    setMyPositions: (payload: unknown) => safeInvoke('training:setMyPositions', payload)
  },
  // 阶段 57：资料库（企业知识库 + 平台公共库）
  library: {
    // 空间/类型/降级原因选项
    options: () => safeInvoke('library:options'),
    // 文档列表
    documents: (payload?: unknown) => safeInvoke('library:documents', payload),
    // 文档详情
    documentDetail: (payload: unknown) => safeInvoke('library:documentDetail', payload),
    // 文档正文预览
    documentContent: (payload: unknown) => safeInvoke('library:documentContent', payload),
    // 新建文档
    createDocument: (payload: unknown) => safeInvoke('library:createDocument', payload),
    // 更新文档元数据
    updateDocument: (payload: unknown) => safeInvoke('library:updateDocument', payload),
    // 删除文档
    deleteDocument: (payload: unknown) => safeInvoke('library:deleteDocument', payload),
    // 新增版本（上传文件/粘贴正文）
    createVersion: (payload: unknown) => safeInvoke('library:createVersion', payload),
    // 发布版本
    publishDocument: (payload: unknown) => safeInvoke('library:publishDocument', payload),
    // 归档
    archiveDocument: (payload: unknown) => safeInvoke('library:archiveDocument', payload),
    // 重建索引
    reindexDocument: (payload: unknown) => safeInvoke('library:reindexDocument', payload),
    // 入库任务
    ingestJobs: (payload?: unknown) => safeInvoke('library:ingestJobs', payload),
    // 网页链接导入
    importUrl: (payload: unknown) => safeInvoke('library:importUrl', payload)
  },
  models: {
    // 列出本机保存的模型配置（不含明文 Key）
    list: () => safeInvoke('models:list'),
    // 新建或编辑模型配置
    save: (payload: unknown) => safeInvoke('models:save', payload),
    // 删除模型配置
    remove: (id: string) => safeInvoke('models:delete', id),
    // 设置默认模型
    setDefault: (id: string) => safeInvoke('models:setDefault', id),
    // 测试模型服务连通性
    test: (payload: unknown) => safeInvoke('models:test', payload),
    // 拉取远程模型列表
    listRemote: (payload: unknown) => safeInvoke('models:listRemote', payload),
    // 查询当前模型服务商账户余额（仅支持 API Key 查余额的厂商）
    balance: (id?: string) => safeInvoke('models:balance', { id })
  }
}

contextBridge.exposeInMainWorld('api', api)

export type DesktopApi = typeof api
