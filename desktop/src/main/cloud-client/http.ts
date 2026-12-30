/**
 * 阶段 28：引入共享校验错误翻译函数，把 FastAPI 的英文校验错误数组转成中文提示。
 */
import { formatCloudValidationDetail } from '@shared/error-messages'
// 阶段 61：引入云端 HTTP 集中超时配置，避免云端不回数据时请求永久挂起
import { CLOUD_HTTP_LIMITS } from '@shared/cloud-http-limits'

/** 阶段 46 / Stage B：通用云端培训响应对象（snake_case，渲染层由 IPC 转 camelCase） */
export type CloudTrainingObject = Record<string, unknown>

export interface CloudClientOptions {
  /** 云端 API 根地址，例如 http://localhost:8000。 */
  baseUrl: string
  /** 访问令牌，调用需要鉴权的接口时带上。 */
  accessToken?: string
  /**
   * 会话型鉴权提供者：传入后覆盖静态 accessToken，
   * 每次请求前动态取最新令牌，收到 401 强制续期一次并重放原请求（主流客户端拦截器做法）。
   */
  authProvider?: CloudAuthProvider
  /** 阶段 61：单次请求超时毫秒数，不传用共享配置默认值（主要供测试注入极小超时）。 */
  requestTimeoutMs?: number
}

/**
 * 会话型鉴权提供者（对应主流客户端「请求前注入最新令牌 + 401 单飞刷新并重试一次」模式）：
 * 由主进程会话管理模块实现，CloudClient 只依赖抽象接口，避免与本地会话存储互相耦合。
 */
export interface CloudAuthProvider {
  /** 取当前可用的访问令牌（内部可先按过期时间自动续期），未登录返回 null。 */
  getAccessToken(): Promise<string | null>
  /** 云端判定令牌无效时强制续期，成功返回新令牌；会话已失效（已清理并通知界面）返回 null。 */
  refreshAccessToken(staleToken: string | null): Promise<string | null>
}

/** 登录入参。 */
export interface LoginPayload {
  /** 账号：手机号或邮箱。 */
  account: string
  /** 密码。 */
  password: string
  /** 设备 ID，可选。 */
  deviceId?: string
  /** 设备名，可选。 */
  deviceName?: string
}

/** 阶段 28：验证码登录入参（邮箱 + 6 位验证码）。 */
export interface LoginCodePayload {
  /** 注册邮箱。 */
  email: string
  /** 6 位邮箱验证码。 */
  code: string
  /** 设备 ID，可选。 */
  deviceId?: string
  /** 设备名，可选。 */
  deviceName?: string
}

/** 云端登录/刷新返回的令牌。 */
export interface CloudTokenResponse {
  access_token: string
  refresh_token: string
  token_type: string
  expires_in: number
  tenant_id: string
  /** 租户名称，后端登录/注册/刷新统一返回，用于界面展示 */
  tenant_name: string
  user_id: string
  name: string
  /** 当前角色名：管理员 / 用户 */
  role?: string
  /** 当前权限点列表 */
  permissions?: string[]
  /** 阶段 21B：账号可访问的租户列表（含待接受邀请） */
  memberships?: CloudTenantMembership[]
}

/** 阶段 21B：云端返回的租户成员关系（下划线与后端一致）。 */
export interface CloudTenantMembership {
  tenant_id: string
  tenant_name: string
  role: string
  status: string
  membership_id: string
}

/** 云端返回的当前用户资料。 */
export interface CloudProfile {
  user_id: string
  tenant_id: string
  /** 租户名称，与登录返回同源 */
  tenant_name: string
  name: string
  account: string
  has_email: boolean
  /** 当前角色名：管理员 / 用户 */
  role?: string
  /** 当前权限点列表 */
  permissions?: string[]
}

/** 云端官方市场里的 MCP 条目（下划线与后端返回保持一致）。 */
export interface CloudOfficialMcpItem {
  /** 条目 ID */
  id: string
  /** 显示名称 */
  name: string
  /** 描述 */
  description: string
  /** 版本号 */
  version: string
  /** 发布者 */
  publisher: string
  /** 传输协议 */
  transport: string
  /** stdio 启动命令 */
  command: string
  /** stdio 启动参数 */
  args_json: string[]
  /** 远程 MCP 地址 */
  url: string
  /** 环境变量键名 */
  env_keys_json: string[]
  /** 请求头键名 */
  header_keys_json: string[]
  /** 阶段 45：远程 MCP 鉴权模式（none / cloud_gateway） */
  auth_type?: string
  /** 工具名 */
  tools_json: string[]
  /** 权限预览 */
  permissions_json: Record<string, unknown>
  /** 上传时间 */
  created_at: string
  /** 审核状态（pending / approved / rejected）；平台管理员拉列表时会返回未上架条目，市场与官方智能体只认 approved */
  status?: string
  /** 阶段 25：订阅方式（free / time / per_task） */
  subscription_type?: string
  /** 阶段 25：按时间订阅天数 */
  duration_days?: number | null
  /** 阶段 25：按次订阅总次数 */
  total_calls?: number | null
  /** 阶段 25：参考价 */
  reference_price?: number
}

/** 云端删除官方市场条目的返回结果（MCP / Skill 共用）。 */
export interface CloudMarketDeleteResult {
  /** 是否成功 */
  ok: boolean
  /** 被删除的条目 ID */
  item_id: string
  /** 被删除的条目名称 */
  name: string
  /** 同时自动取消的订阅数量 */
  cancelled_subscriptions: number
}

/** 管理员上传官方 MCP 的请求体。 */
export interface CloudOfficialMcpUpload {
  /** 显示名称 */
  name: string
  /** 描述 */
  description: string
  /** 版本号 */
  version: string
  /** 发布者 */
  publisher: string
  /** 传输协议 */
  transport: 'stdio' | 'streamable-http' | 'sse'
  /** stdio 启动命令 */
  command: string
  /** stdio 启动参数 */
  args: string[]
  /** 远程 MCP 地址 */
  url: string
  /** 环境变量键名 */
  env_keys: string[]
  /** 请求头键名 */
  header_keys: string[]
  /** 工具名 */
  tools: string[]
  /** 权限预览 */
  permissions: Record<string, unknown>
  /** 阶段 25：订阅方式 */
  subscription_type?: string
  /** 阶段 25：按时间订阅天数 */
  duration_days?: number | null
  /** 阶段 25：按次订阅总次数 */
  total_calls?: number | null
  /** 阶段 25：参考价 */
  reference_price?: number
}

/** 云端官方市场里的 Skill 条目。 */
export interface CloudOfficialSkillItem {
  /** 条目 ID */
  id: string
  /** Skill 名称 */
  name: string
  /** 描述 */
  description: string
  /** 版本号 */
  version: string
  /** 发布者 */
  publisher: string
  /** 原始 ZIP 文件名 */
  file_name: string
  /** 包大小（字节） */
  package_size: number
  /** 上传时间 */
  created_at: string
  /** 审核状态（pending / approved / rejected）；市场与官方智能体只认 approved */
  status?: string
  /** 阶段 25：订阅方式（free / time / per_task） */
  subscription_type?: string
  /** 阶段 25：按时间订阅天数 */
  duration_days?: number | null
  /** 阶段 25：按次订阅总次数 */
  total_calls?: number | null
  /** 阶段 25：参考价 */
  reference_price?: number
}

/** 管理员上传官方 Skill 的入参。 */
export interface CloudOfficialSkillUpload {
  /** Skill 名称 */
  name: string
  /** 描述 */
  description: string
  /** 版本号 */
  version: string
  /** 发布者 */
  publisher: string
  /** ZIP 文件名 */
  fileName: string
  /** ZIP 二进制 */
  data: Buffer
  /** 阶段 25：订阅方式 */
  subscriptionType?: string
  /** 阶段 25：按时间订阅天数 */
  durationDays?: number | null
  /** 阶段 25：按次订阅总次数 */
  totalCalls?: number | null
  /** 阶段 25：参考价 */
  referencePrice?: number
}

/** 阶段 25：云端市场订阅记录（下划线字段与后端一致）。 */
export interface CloudMarketSubscriptionRecord {
  id: string
  tenant_id: string
  user_id: string
  item_type: 'mcp' | 'skill'
  item_id: string
  item_name: string
  item_publisher: string
  subscription_type: 'free' | 'time' | 'per_task'
  duration_days?: number | null
  total_calls?: number | null
  reference_price: number
  status: string
  used_calls: number
  reserved_calls: number
  remaining_calls?: number | null
  expires_at?: string | null
  review_note: string
  reviewed_at?: string | null
  created_at: string
  applicant_name?: string
  applicant_account?: string
  tenant_name?: string
}

/** 阶段 25：安装前订阅权益检查结果。 */
export interface CloudMarketAccessResult {
  /** 是否可用 */
  allowed: boolean
  /** 不可用原因码 */
  reason?: string
  /** 命中的订阅 */
  subscription?: CloudMarketSubscriptionRecord | null
}

/** 阶段 21G：云端客户租户记录（与后端 TenantView 下划线字段一致）。 */
export interface CloudCustomerTenantRecord {
  /** 租户 ID */
  id: string
  /** 公司名 */
  name: string
  /** 内部 slug */
  slug: string
  /** 状态：active / trial / suspended */
  status: string
  /** 套餐 */
  plan: string
  /** 是否平台方租户 */
  is_platform: boolean
  /** 商务联系人 */
  contact_name: string | null
  contact_phone: string | null
  /** 开通时间 */
  created_at: string
  /** 阶段 80：软删除时间（为空/null 表示未删除） */
  deleted_at?: string | null
}

/** 阶段 21G：开客户请求体。 */
export interface CloudCreateCustomerPayload {
  /** 客户公司名 */
  tenant_name: string
  /** 商务联系人（可空） */
  contact_name?: string | null
  contact_phone?: string | null
  /** 客户管理员登录账号 */
  admin_account: string
  /** 客户管理员显示名（可空） */
  admin_name?: string | null
  /** 初始密码（可空，不填自动生成） */
  admin_password?: string | null
  /** 初始状态：active / trial */
  status?: string
}

/** 阶段 21G：开客户成功响应（含一次性初始密码）。 */
export interface CloudCreateCustomerRecord {
  /** 新租户 */
  tenant: CloudCustomerTenantRecord
  /** 客户管理员账号 */
  admin_account: string
  /** 客户管理员显示名 */
  admin_name: string
  /** 初始密码（一次性返回） */
  admin_password: string
  /** 阶段 28：开通通知邮件是否发送成功 */
  email_sent?: boolean
  /** 阶段 28：邮件发送失败原因 */
  email_error?: string
}

/** 阶段 21G：云端平台内部账号记录。 */
export interface CloudPlatformAccountRecord {
  /** 用户 ID */
  user_id: string
  /** 登录账号 */
  account: string
  /** 显示名 */
  name: string
  /** 角色：管理员 / 开发者 / 用户 */
  role: string
  /** 状态 */
  status: string
  /** 创建时间 */
  created_at: string
  /** 阶段 80：软删除时间（为空/null 表示未删除） */
  deleted_at?: string | null
}

/** 阶段 21G：建平台账号请求体。 */
export interface CloudCreatePlatformAccountPayload {
  /** 登录账号 */
  account: string
  /** 显示名（可空） */
  name?: string | null
  /** 角色：管理员 / 开发者 */
  role: string
  /** 初始密码（可空，不填自动生成） */
  password?: string | null
}

/** 阶段 21G：建平台账号成功响应（含一次性初始密码）。 */
export interface CloudCreatePlatformAccountRecord {
  /** 新账号 */
  account: CloudPlatformAccountRecord
  /** 初始密码（一次性返回） */
  password: string
  /** 阶段 28：开通通知邮件是否发送成功 */
  email_sent?: boolean
  /** 阶段 28：邮件发送失败原因 */
  email_error?: string
}

/** 云端账号用量余额（按当前登录账号隔离）。 */
export interface CloudUsageBalance {
  /** 租户 ID */
  tenant_id: string
  /** 账号 ID；旧版云端可能缺省 */
  user_id?: string | null
  /** 当前可用余额（token 数） */
  balance: number
  /** 累计发放 + 退回 */
  granted: number
  /** 累计消耗 */
  consumed: number
}

/** 用量上报入参。 */
export interface CloudUsageReportPayload {
  /** 模型 ID */
  model: string
  /** 输入 token */
  prompt_tokens: number
  /** 输出 token */
  completion_tokens: number
  /** 幂等键 */
  idempotency_key: string
  /** 关联会话 ID */
  conversation_id?: string | null
  /** 耗时（毫秒） */
  latency_ms?: number
}

/** 云端网关模型列表项（OpenAI /v1/models 兼容结构）。 */
export interface CloudGatewayModel {
  /** 模型 ID */
  id: string
  /** 对象类型，固定为 model */
  object: string
  /** 创建时间戳，云端暂固定 0 */
  created: number
  /** 归属来源，例如 provider 或 platform */
  owned_by: string
  /** 渠道作用域：platform=云栖官方，tenant=本租户私有 */
  scope?: string
}

/** 云端网关模型列表响应。 */
export interface CloudGatewayModelList {
  /** 列表对象标识 */
  object: string
  /** 模型数组 */
  data: CloudGatewayModel[]
}

/** 云端模型渠道记录（管理员接口返回，与云端下划线字段保持一致）。 */
export interface CloudLlmChannelRecord {
  /** 渠道 ID */
  id: string
  /** 所属租户；平台托管为 null */
  tenant_id: string | null
  /** 可见范围：platform / tenant */
  scope: string
  /** 渠道名称 */
  name: string
  /** 供应商类型 */
  provider: string
  /** OpenAI 兼容地址 */
  base_url: string
  /** 是否已配置 API Key */
  has_api_key: boolean
  /** 模型 ID 列表 */
  models: string[]
  /** 权重 */
  weight: number
  /** 状态 */
  status: string
  /** 创建时间 */
  created_at: string
  /** 更新时间 */
  updated_at: string
}

/** 云端模型渠道新增/更新请求体。 */
export interface CloudLlmChannelPayload {
  /** 渠道名称 */
  name?: string
  /** 供应商类型 */
  provider?: string
  /** 根地址 */
  base_url?: string
  /** 新 API Key，留空不修改 */
  api_key?: string
  /** 是否清空已有 API Key */
  clear_api_key?: boolean
  /** 模型 ID 列表 */
  models?: string[]
  /** 权重 */
  weight?: number
  /** 状态 */
  status?: 'active' | 'disabled'
}

/** 云端租户级模型配置（试用额度）。 */
export interface CloudLlmSettingsRecord {
  /** 当前租户 ID */
  tenant_id: string
  /** 当前生效试用额度 */
  trial_token_quota: number
  /** 环境默认值 */
  default_trial_token_quota: number
  /** 是否手动覆盖 */
  is_custom: boolean
}

/** 自动拉取上游模型列表的返回记录。 */
export interface CloudLlmDiscoverModelsRecord {
  /** 实际请求的 /models 地址 */
  endpoint: string
  /** 解析后的模型 ID 列表 */
  models: string[]
}

/** 自动拉取上游模型列表的请求体。 */
export interface CloudLlmDiscoverModelsPayload {
  /** OpenAI 兼容根地址 */
  base_url: string
  /** 本次临时填写的 API Key */
  api_key?: string
  /** 编辑已有渠道时用于复用已保存 Key */
  channel_id?: string
}

/** 云端接口返回的错误体。 */
interface CloudErrorBody {
  /** FastAPI 标准错误字段，可能是字符串或校验错误数组。 */
  detail?: string | object
  /** 本项目 AppError 的错误码。 */
  code?: string
  /** 本项目 AppError 的人话错误信息。 */
  message?: string
}

/** 云端接口错误：保留 HTTP 状态码和业务错误码，让调用方能区分「令牌失效(401)」和「网络/服务异常」。 */
export class CloudApiError extends Error {
  // HTTP 状态码，例如 401 / 500
  readonly status: number
  // 云端 AppError 的业务错误码，例如 INVALID_REFRESH_TOKEN
  readonly code?: string

  constructor(message: string, status: number, code?: string) {
    // 沿用 Error 的消息机制，原样带给界面
    super(message)
    // 固定错误类名，便于日志排查
    this.name = 'CloudApiError'
    // 保存状态码
    this.status = status
    // 保存业务错误码
    this.code = code
  }
}

/** 阶段 27：云端额度流水记录（含管理员发放 meta）。 */
export interface CloudUsageLedgerRecord {
  // 流水 ID
  id: string
  // 类型：grant / consume / refund
  type: string
  // 数量
  amount: number
  // 计量维度
  meter: string
  // 幂等键
  idempotency_key: string
  // 关联业务 ID
  ref_id?: string | null
  // 附加元数据
  meta?: Record<string, unknown> | null
  // 创建时间
  created_at: string
}

/** 阶段 27：Token 发放可选租户。 */
export interface CloudTokenGrantTenant {
  // 租户 ID
  id: string
  // 租户名称
  name: string
  // 活跃用户数
  user_count: number
}

/** 阶段 27：Token 发放可选用户。 */
export interface CloudTokenGrantUser {
  // 用户 ID
  id: string
  // 显示名
  name: string
  // 登录账号
  account: string
  // 所属租户 ID
  tenant_id: string
  // 所属租户名称
  tenant_name: string
  // 账号状态
  status: string
}

/** 阶段 27：Token 发放对象选择数据。 */
export interface CloudTokenGrantRecipients {
  // 租户列表
  tenants: CloudTokenGrantTenant[]
  // 用户列表
  users: CloudTokenGrantUser[]
}

/** 阶段 27：Token 发放请求体（下划线字段与后端一致）。 */
export interface CloudTokenGrantPayload {
  // 发放范围
  scope: 'all' | 'tenant' | 'user'
  // 指定租户 ID
  tenant_id?: string | null
  // 指定用户 ID
  user_id?: string | null
  // 每人发放数量
  amount: number
  // 发放备注
  reason?: string
}

/** 阶段 27：Token 发放结果。 */
export interface CloudTokenGrantResult {
  ok: boolean
  batch_id: string
  scope: string
  scope_label: string
  amount_per_user: number
  recipient_count: number
  total_amount: number
  message: string
}

/** 阶段 27：Token 发放批次历史。 */
export interface CloudTokenGrantBatch {
  id: string
  granted_by: string
  granted_by_name: string
  scope: string
  scope_label: string
  amount_per_user: number
  recipient_count: number
  total_amount: number
  reason: string
  created_at: string
}

/** 阶段 27：官方公告视图（下划线字段）。 */
export interface CloudAnnouncementRecord {
  id: string
  title: string
  content: string
  level: string
  audience_type: string
  audience_tenant_id?: string | null
  audience_user_id?: string | null
  audience_label?: string
  pinned: boolean
  show_on_login: boolean
  status?: string
  publisher_name?: string
  published_at?: string | null
  expires_at?: string | null
  read?: boolean
  read_count?: number
}

/** 阶段 27：个人通知记录。 */
export interface CloudUserNotificationRecord {
  id: string
  kind: string
  title: string
  content: string
  read: boolean
  created_at: string
}

/** 阶段 27：信息中心未读汇总。 */
export interface CloudNotificationSummary {
  unread_count: number
  login_popups: CloudAnnouncementRecord[]
}

/** 阶段 27：信息中心完整列表。 */
export interface CloudNotificationCenter {
  unread_count: number
  announcements: CloudAnnouncementRecord[]
  notifications: CloudUserNotificationRecord[]
}

/** 阶段 27：官方公告发布请求体。 */
export interface CloudAnnouncementPayload {
  title: string
  content: string
  level: 'normal' | 'important' | 'warning'
  audience_type: 'all' | 'tenant' | 'user'
  audience_tenant_id?: string | null
  audience_user_id?: string | null
  pinned: boolean
  show_on_login: boolean
  expires_at?: string | null
}

/** 阶段 27：官方智能体引用的能力。 */
export interface CloudOfficialAgentCapability {
  item_type: 'mcp' | 'skill'
  item_id: string
  name: string
  publisher: string
  subscription_type: string
  duration_days?: number | null
  total_calls?: number | null
  subscribed: boolean
}

/** 阶段 27：普通用户只读官方智能体视图。 */
export interface CloudOfficialAgentView {
  id: string
  name: string
  icon: string
  description: string
  prompt_preview: string
  model_id: string
  model_name: string
  temperature: number
  capability_notes: string
  mcp_capabilities: CloudOfficialAgentCapability[]
  skill_capabilities: CloudOfficialAgentCapability[]
  ready: boolean
  missing_capabilities: string[]
  publisher_name: string
  published_at?: string | null
  updated_at?: string | null
}

/** 阶段 27：官方智能体运行时视图（订阅齐全后才返回完整提示词）。 */
export interface CloudOfficialAgentRuntimeView extends CloudOfficialAgentView {
  /** 完整系统提示词 */
  system_prompt: string
}

/** 阶段 27：管理端官方智能体完整配置视图。 */
export interface CloudOfficialAgentAdminView {
  id: string
  name: string
  icon: string
  description: string
  system_prompt: string
  model_id: string
  model_name: string
  temperature: number
  mcp_item_ids: string[]
  skill_item_ids: string[]
  capability_notes: string
  status: string
  mcp_capabilities: CloudOfficialAgentCapability[]
  skill_capabilities: CloudOfficialAgentCapability[]
  // 已失效的 MCP 引用 ID（云端标记源头已被删除的引用）
  missing_mcp_item_ids?: string[]
  // 已失效的 Skill 引用 ID
  missing_skill_item_ids?: string[]
  publisher_name: string
  published_at?: string | null
  updated_at?: string | null
}

/** 阶段 27：官方智能体新建/更新请求体。 */
export interface CloudOfficialAgentPayload {
  name: string
  icon: string
  description: string
  system_prompt: string
  model_id: string
  model_name: string
  temperature: number
  mcp_item_ids: string[]
  skill_item_ids: string[]
  capability_notes: string
  status: 'published' | 'offline'
}

/**
 * 云端 HTTP 客户端：登录、刷新令牌、登出。
 * 用 Node 全局 fetch，不做重试，超时由调用方兜底。
 */
export class CloudClient {
  constructor(private readonly options: CloudClientOptions) {}

  get baseUrl(): string {
    return this.options.baseUrl
  }

  /** 用邮箱（兼容旧账号的手机号）+ 密码登录。 */
  async login(payload: LoginPayload): Promise<CloudTokenResponse> {
    return this.request<CloudTokenResponse>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        account: payload.account,
        password: payload.password,
        device_id: payload.deviceId ?? null,
        device_name: payload.deviceName ?? null
      })
    })
  }

  /** 阶段 28：申请邮箱登录验证码——云端向注册邮箱发送 6 位验证码（统一提示防探测）。 */
  async requestLoginCode(email: string): Promise<{ message: string }> {
    // POST 到登录验证码申请接口
    return this.request<{ message: string }>('/auth/code/request', {
      method: 'POST',
      body: JSON.stringify({ email })
    })
  }

  /** 阶段 28：凭邮箱验证码登录。 */
  async loginWithCode(payload: LoginCodePayload): Promise<CloudTokenResponse> {
    // POST 到验证码登录接口（后端字段为 device_id / device_name）
    return this.request<CloudTokenResponse>('/auth/code/login', {
      method: 'POST',
      body: JSON.stringify({
        email: payload.email,
        code: payload.code,
        device_id: payload.deviceId ?? null,
        device_name: payload.deviceName ?? null
      })
    })
  }

  /** 阶段 28：申请找回密码——云端向注册邮箱发送 6 位验证码（统一提示防账号探测）。 */
  async forgotPassword(email: string): Promise<{ message: string }> {
    // POST 到忘记密码接口
    return this.request<{ message: string }>('/auth/password/forgot', {
      method: 'POST',
      body: JSON.stringify({ email })
    })
  }

  /** 阶段 28：凭邮箱验证码设置新密码。 */
  async resetPassword(payload: { email: string; code: string; newPassword: string }): Promise<{ message: string }> {
    // POST 到重置密码接口（后端字段为 new_password）
    return this.request<{ message: string }>('/auth/password/reset', {
      method: 'POST',
      body: JSON.stringify({
        email: payload.email,
        code: payload.code,
        new_password: payload.newPassword
      })
    })
  }

  /** 阶段 28：登录后修改密码（保留当前设备刷新令牌，吊销其他设备）。 */
  async changePassword(payload: {
    oldPassword: string
    newPassword: string
    refreshToken?: string | null
  }): Promise<{ message: string }> {
    // POST 到修改密码接口（后端字段为 old_password / new_password / refresh_token）
    return this.request<{ message: string }>('/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({
        old_password: payload.oldPassword,
        new_password: payload.newPassword,
        refresh_token: payload.refreshToken ?? null
      })
    })
  }

  // 阶段 21L：自助注册已关闭，移除了 register() 云端调用

  /** 用刷新令牌换新令牌。 */
  async refresh(refreshToken: string): Promise<CloudTokenResponse> {
    return this.request<CloudTokenResponse>('/auth/refresh', {
      method: 'POST',
      body: JSON.stringify({ refresh_token: refreshToken })
    })
  }

  /** 登出，吊销刷新令牌。 */
  async logout(refreshToken: string): Promise<void> {
    await this.request('/auth/logout', {
      method: 'POST',
      body: JSON.stringify({ refresh_token: refreshToken })
    })
  }

  /** 阶段 21B：切换激活租户，返回新租户上下文令牌。 */
  async switchTenant(tenantId: string): Promise<CloudTokenResponse> {
    return this.request<CloudTokenResponse>('/tenants/switch', {
      method: 'POST',
      body: JSON.stringify({ tenant_id: tenantId })
    })
  }

  /** 阶段 21B：接受租户邀请（凭成员关系记录 ID）。 */
  async acceptMembership(membershipId: string): Promise<CloudTenantMembership> {
    return this.request<CloudTenantMembership>('/tenants/memberships/accept', {
      method: 'POST',
      body: JSON.stringify({ membership_id: membershipId })
    })
  }

  /** 阶段 21G：平台管理员列出客户租户；阶段 80 支持 includeDeleted 查看已软删除客户。 */
  async listCustomers(includeDeleted = false): Promise<CloudCustomerTenantRecord[]> {
    // 需查看已删除时在查询串带 include_deleted=true
    const query = includeDeleted ? '?include_deleted=true' : ''
    // 后端校验 platform.tenant.manage 权限
    return this.request<CloudCustomerTenantRecord[]>(`/admin/tenants${query}`, { method: 'GET' })
  }

  /** 阶段 21G：平台管理员开客户租户 + 建客户管理员，返回一次性初始密码。 */
  async createCustomer(payload: CloudCreateCustomerPayload): Promise<CloudCreateCustomerRecord> {
    // POST 到客户集合接口
    return this.request<CloudCreateCustomerRecord>('/admin/tenants', {
      method: 'POST',
      body: JSON.stringify(payload)
    })
  }

  /** 阶段 21G：平台管理员修改客户租户状态（suspended 停用后全员禁止登录）。 */
  async updateCustomerStatus(tenantId: string, status: string): Promise<CloudCustomerTenantRecord> {
    // PATCH 指定租户状态
    return this.request<CloudCustomerTenantRecord>(`/admin/tenants/${encodeURIComponent(tenantId)}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status })
    })
  }

  /** 阶段 21G：平台管理员建平台内部账号（管理员 / 开发者）。 */
  async createPlatformAccount(
    payload: CloudCreatePlatformAccountPayload
  ): Promise<CloudCreatePlatformAccountRecord> {
    // POST 到平台账号集合接口
    return this.request<CloudCreatePlatformAccountRecord>('/admin/accounts', {
      method: 'POST',
      body: JSON.stringify(payload)
    })
  }

  /** 阶段 21G：平台管理员列出平台租户内部账号；阶段 80 支持 includeDeleted 查看已软删除账号。 */
  async listPlatformAccounts(includeDeleted = false): Promise<CloudPlatformAccountRecord[]> {
    // 需查看已删除时在查询串带 include_deleted=true
    const query = includeDeleted ? '?include_deleted=true' : ''
    // 后端校验 platform.member.create 权限
    return this.request<CloudPlatformAccountRecord[]>(`/admin/accounts${query}`, { method: 'GET' })
  }

  /** 阶段 80：平台管理员软删除客户租户（confirmName 为二次确认输入的客户名称）。 */
  async deleteCustomer(tenantId: string, confirmName: string): Promise<CloudCustomerTenantRecord> {
    // DELETE 带二次确认名称请求体
    return this.request<CloudCustomerTenantRecord>(`/admin/tenants/${encodeURIComponent(tenantId)}`, {
      method: 'DELETE',
      body: JSON.stringify({ confirm_name: confirmName })
    })
  }

  /** 阶段 80：平台管理员恢复已软删除的客户租户。 */
  async restoreCustomer(tenantId: string): Promise<CloudCustomerTenantRecord> {
    // POST 到恢复接口
    return this.request<CloudCustomerTenantRecord>(`/admin/tenants/${encodeURIComponent(tenantId)}/restore`, {
      method: 'POST'
    })
  }

  /** 阶段 80：平台管理员停用/恢复平台内部账号（status: suspended / active）。 */
  async updatePlatformAccountStatus(userId: string, status: string): Promise<CloudPlatformAccountRecord> {
    // PATCH 指定账号状态
    return this.request<CloudPlatformAccountRecord>(`/admin/accounts/${encodeURIComponent(userId)}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status })
    })
  }

  /** 阶段 80：平台管理员软删除平台内部账号。 */
  async deletePlatformAccount(userId: string): Promise<CloudPlatformAccountRecord> {
    // DELETE 平台账号
    return this.request<CloudPlatformAccountRecord>(`/admin/accounts/${encodeURIComponent(userId)}`, {
      method: 'DELETE'
    })
  }

  /** 阶段 80：平台管理员恢复已软删除的平台内部账号。 */
  async restorePlatformAccount(userId: string): Promise<CloudPlatformAccountRecord> {
    // POST 到恢复接口
    return this.request<CloudPlatformAccountRecord>(`/admin/accounts/${encodeURIComponent(userId)}/restore`, {
      method: 'POST'
    })
  }

  /** 取当前用户资料，需要带 access token。 */
  async getMe(): Promise<CloudProfile> {
    return this.request<CloudProfile>('/users/me', { method: 'GET' })
  }

  /** 更新当前用户显示名，返回更新后的资料。 */
  async updateMe(payload: { name: string }): Promise<CloudProfile> {
    return this.request<CloudProfile>('/users/me', {
      method: 'PATCH',
      body: JSON.stringify({ name: payload.name })
    })
  }

  /** 查询当前租户的额度余额，需要带 access token。 */
  async getUsageBalance(): Promise<CloudUsageBalance> {
    return this.request<CloudUsageBalance>('/usage/balance', { method: 'GET' })
  }

  /** 阶段 42：同步一条评测/质量报表快照到云端（按账号隔离，重复业务键覆盖）。 */
  async syncEvalReport(payload: {
    report_type: string
    report_key: string
    title: string
    payload: Record<string, unknown>
  }): Promise<CloudEvalReportRecord> {
    // POST 到云端评测报表同步接口
    return this.request<CloudEvalReportRecord>('/eval-reports/sync', {
      method: 'POST',
      body: JSON.stringify(payload)
    })
  }

  /** 阶段 42：跨设备拉取当前账号自己的评测报表快照。 */
  async listMyEvalReports(limit = 50): Promise<CloudEvalReportRecord[]> {
    // GET 当前账号报表列表
    return this.request<CloudEvalReportRecord[]>(`/eval-reports/mine?limit=${encodeURIComponent(String(limit))}`, {
      method: 'GET'
    })
  }

  /** 阶段 42：租户管理员查看本租户所有账号报表快照。 */
  async listTenantEvalReports(limit = 100): Promise<CloudEvalReportRecord[]> {
    // GET 本租户报表列表
    return this.request<CloudEvalReportRecord[]>(`/eval-reports/tenant?limit=${encodeURIComponent(String(limit))}`, {
      method: 'GET'
    })
  }

  /** 阶段 42：平台管理员跨租户查看报表快照（带租户名）。 */
  async listPlatformEvalReports(tenantId?: string, limit = 200): Promise<CloudEvalReportRecord[]> {
    // 拼可选租户过滤参数
    const tenantQuery = tenantId ? `&tenant_id=${encodeURIComponent(tenantId)}` : ''
    // GET 平台跨租户列表
    return this.request<CloudEvalReportRecord[]>(`/eval-reports/platform?limit=${encodeURIComponent(String(limit))}${tenantQuery}`, {
      method: 'GET'
    })
  }

  /** 查询云端网关当前租户可用模型列表，需要带 access token。 */
  async listGatewayModels(): Promise<CloudGatewayModelList> {
    return this.request<CloudGatewayModelList>('/llm/v1/models', { method: 'GET' })
  }

  /** 管理员查询当前租户可见的云端模型渠道（平台托管 + 租户私有）。 */
  async listLlmChannels(): Promise<CloudLlmChannelRecord[]> {
    // 后端校验 model.manage 权限
    return this.request<CloudLlmChannelRecord[]>('/llm/channels', { method: 'GET' })
  }

  /** 管理员新增租户私有云端模型渠道。 */
  async createLlmChannel(payload: CloudLlmChannelPayload): Promise<CloudLlmChannelRecord> {
    // POST 到渠道集合接口
    return this.request<CloudLlmChannelRecord>('/llm/channels', {
      method: 'POST',
      body: JSON.stringify(payload)
    })
  }

  /** 管理员更新租户私有云端模型渠道。 */
  async updateLlmChannel(channelId: string, payload: CloudLlmChannelPayload): Promise<CloudLlmChannelRecord> {
    // PATCH 指定渠道，只传需要变更的字段
    return this.request<CloudLlmChannelRecord>(`/llm/channels/${encodeURIComponent(channelId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload)
    })
  }

  /** 管理员删除租户私有云端模型渠道。 */
  async deleteLlmChannel(channelId: string): Promise<{ ok: boolean }> {
    // DELETE 指定渠道
    return this.request<{ ok: boolean }>(`/llm/channels/${encodeURIComponent(channelId)}`, {
      method: 'DELETE'
    })
  }

  /** 管理员读取当前租户云端模型配置。 */
  async getLlmSettings(): Promise<CloudLlmSettingsRecord> {
    // 后端校验 model.manage 权限
    return this.request<CloudLlmSettingsRecord>('/llm/settings', { method: 'GET' })
  }

  /** 管理员手动保存当前租户试用额度。 */
  async updateLlmSettings(trialTokenQuota: number): Promise<CloudLlmSettingsRecord> {
    // PATCH 只更新试用额度字段
    return this.request<CloudLlmSettingsRecord>('/llm/settings', {
      method: 'PATCH',
      body: JSON.stringify({ trial_token_quota: trialTokenQuota })
    })
  }

  /** 管理员自动拉取上游 OpenAI 兼容 /models 模型列表。 */
  async discoverLlmModels(payload: CloudLlmDiscoverModelsPayload): Promise<CloudLlmDiscoverModelsRecord> {
    // 云端负责复用加密保存的 Key 并解析上游响应，不把已保存 Key 回传桌面端
    return this.request<CloudLlmDiscoverModelsRecord>('/llm/channels/discover-models', {
      method: 'POST',
      body: JSON.stringify(payload)
    })
  }

  /** 列出当前租户官方市场中的 MCP 条目。 */
  async listOfficialMcp(): Promise<CloudOfficialMcpItem[]> {
    // 登录账号均可浏览
    return this.request<CloudOfficialMcpItem[]>('/market/mcp/items', { method: 'GET' })
  }

  /** 平台管理员/开发者上传官方 MCP 条目，后端校验 platform.market.upload 权限。 */
  async uploadOfficialMcp(payload: CloudOfficialMcpUpload): Promise<CloudOfficialMcpItem> {
    // JSON 直传结构化配置
    return this.request<CloudOfficialMcpItem>('/market/mcp/items', {
      method: 'POST',
      body: JSON.stringify(payload)
    })
  }

  /** 平台管理员/开发者删除官方 MCP 条目，云端同时取消该条目未结束订阅。 */
  async deleteOfficialMcp(itemId: string): Promise<CloudMarketDeleteResult> {
    // DELETE 接口，ID 做 URL 编码
    return this.request<CloudMarketDeleteResult>(
      `/market/mcp/items/${encodeURIComponent(itemId)}`,
      { method: 'DELETE' }
    )
  }

  /** 列出当前租户官方市场中的 Skill 条目。 */
  async listOfficialSkills(): Promise<CloudOfficialSkillItem[]> {
    // 登录账号均可浏览
    return this.request<CloudOfficialSkillItem[]>('/market/skills/items', { method: 'GET' })
  }

  /** 平台管理员/开发者上传官方 Skill ZIP，后端校验 platform.market.upload 权限并做 ZIP 安全校验。 */
  async uploadOfficialSkill(input: CloudOfficialSkillUpload): Promise<CloudOfficialSkillItem> {
    // 组装 multipart 表单
    const form = new FormData()
    // 文本字段
    form.append('name', input.name)
    form.append('description', input.description)
    form.append('version', input.version)
    form.append('publisher', input.publisher)
    // 阶段 25：订阅策略字段随 multipart 表单一起上传
    form.append('subscription_type', input.subscriptionType || 'free')
    if (input.durationDays != null) form.append('duration_days', String(input.durationDays))
    if (input.totalCalls != null) form.append('total_calls', String(input.totalCalls))
    form.append('reference_price', String(input.referencePrice ?? 0))
    // ZIP 二进制字段，使用 Uint8Array 避免 Buffer 类型兼容问题
    form.append('file', new Blob([new Uint8Array(input.data)], { type: 'application/zip' }), input.fileName)
    // 走统一鉴权发送入口，不手动设置 Content-Type 让 fetch 自动带 boundary；阶段 61：上传按大文件传输超时
    const res = await this.authorizedFetch(
      '/market/skills/items',
      { method: 'POST', body: form },
      false,
      CLOUD_HTTP_LIMITS.transferTimeoutMs
    )
    // 解析返回条目
    return (await res.json()) as CloudOfficialSkillItem
  }

  /** 平台管理员/开发者删除官方 Skill 条目，云端同时取消该条目未结束订阅。 */
  async deleteOfficialSkill(itemId: string): Promise<CloudMarketDeleteResult> {
    // DELETE 接口，ID 做 URL 编码
    return this.request<CloudMarketDeleteResult>(
      `/market/skills/items/${encodeURIComponent(itemId)}`,
      { method: 'DELETE' }
    )
  }

  /** 下载官方 Skill ZIP 安装包。 */
  async downloadOfficialSkillPackage(itemId: string): Promise<Buffer> {
    // 走统一鉴权发送入口下载，ID 做 URL 编码；阶段 61：下载按大文件传输超时
    const res = await this.authorizedFetch(
      `/market/skills/items/${encodeURIComponent(itemId)}/package`,
      { method: 'GET' },
      false,
      CLOUD_HTTP_LIMITS.transferTimeoutMs
    )
    // 转成 Buffer 交给 ZIP 导入器
    return Buffer.from(await res.arrayBuffer())
  }

  /** 阶段 25：列出当前登录用户自己的全部市场订阅。 */
  async myMarketSubscriptions(): Promise<CloudMarketSubscriptionRecord[]> {
    // 按登录用户隔离，云端返回本人全部记录
    return this.request<CloudMarketSubscriptionRecord[]>('/subscriptions/my', { method: 'GET' })
  }

  /** 阶段 25：申请订阅官方条目（免费直接生效，按时间/按次进入待审批）。 */
  async requestMarketSubscription(
    itemType: 'mcp' | 'skill',
    itemId: string
  ): Promise<CloudMarketSubscriptionRecord> {
    // POST 申请
    return this.request<CloudMarketSubscriptionRecord>('/subscriptions/request', {
      method: 'POST',
      body: JSON.stringify({ item_type: itemType, item_id: itemId })
    })
  }

  /** 阶段 25：取消本人待审批的订阅申请。 */
  async cancelMarketSubscription(subscriptionId: string): Promise<CloudMarketSubscriptionRecord> {
    // POST 取消
    return this.request<CloudMarketSubscriptionRecord>(
      `/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`,
      { method: 'POST', body: '{}' }
    )
  }

  /** 阶段 25：安装前检查当前用户对条目的订阅权益。 */
  async checkMarketAccess(itemType: 'mcp' | 'skill', itemId: string): Promise<CloudMarketAccessResult> {
    // POST 检查
    return this.request<CloudMarketAccessResult>('/subscriptions/check-access', {
      method: 'POST',
      body: JSON.stringify({ item_type: itemType, item_id: itemId })
    })
  }

  /** 阶段 25：平台管理员查看全部待审批订阅申请。 */
  async listPendingMarketSubscriptions(): Promise<CloudMarketSubscriptionRecord[]> {
    // 平台审批接口，后端校验 platform.market.approve
    return this.request<CloudMarketSubscriptionRecord[]>('/subscriptions/pending', { method: 'GET' })
  }

  /** 阶段 25：平台管理员审批订阅申请。 */
  async reviewMarketSubscription(
    subscriptionId: string,
    action: 'approve' | 'reject',
    note: string
  ): Promise<CloudMarketSubscriptionRecord> {
    // POST 审批
    return this.request<CloudMarketSubscriptionRecord>(
      `/subscriptions/${encodeURIComponent(subscriptionId)}/review`,
      { method: 'POST', body: JSON.stringify({ action, note }) }
    )
  }

  /** 阶段 25：任务使用条目前的额度预占。 */
  async reserveMarketUsage(
    itemType: 'mcp' | 'skill',
    itemId: string,
    taskId: string
  ): Promise<{ allowed: boolean; reserved_now: boolean }> {
    // POST 预占
    return this.request('/subscriptions/reserve', {
      method: 'POST',
      body: JSON.stringify({ item_type: itemType, item_id: itemId, task_id: taskId })
    })
  }

  /** 阶段 25：单条目调用失败时释放预占。 */
  async releaseMarketUsage(itemType: 'mcp' | 'skill', itemId: string, taskId: string): Promise<{ released: boolean }> {
    // POST 释放
    return this.request('/subscriptions/release', {
      method: 'POST',
      body: JSON.stringify({ item_type: itemType, item_id: itemId, task_id: taskId })
    })
  }

  /** 阶段 25：任务结束统一结算（成功扣次 / 失败释放）。 */
  async settleMarketTask(taskId: string, success: boolean): Promise<{ committed: number; released: number }> {
    // POST 结算
    return this.request('/subscriptions/settle', {
      method: 'POST',
      body: JSON.stringify({ task_id: taskId, success })
    })
  }

  /** 阶段 27：查询当前账号额度流水明细。 */
  async getUsageLedger(limit = 100): Promise<CloudUsageLedgerRecord[]> {
    // GET 流水列表
    return this.request<CloudUsageLedgerRecord[]>(`/usage/ledger?limit=${encodeURIComponent(String(limit))}`, {
      method: 'GET'
    })
  }

  /** 阶段 27：平台总管理员查 Token 发放可选对象。 */
  async adminTokenRecipients(): Promise<CloudTokenGrantRecipients> {
    // 平台权限接口
    return this.request<CloudTokenGrantRecipients>('/admin/tokens/recipients', { method: 'GET' })
  }

  /** 阶段 27：平台总管理员发放 Token。 */
  async adminGrantTokens(payload: CloudTokenGrantPayload): Promise<CloudTokenGrantResult> {
    // POST 发放
    return this.request<CloudTokenGrantResult>('/admin/tokens/grant', {
      method: 'POST',
      body: JSON.stringify(payload)
    })
  }

  /** 阶段 27：平台总管理员查 Token 发放历史。 */
  async adminListTokenGrants(limit = 50): Promise<CloudTokenGrantBatch[]> {
    // GET 发放批次历史
    return this.request<CloudTokenGrantBatch[]>(`/admin/tokens/grants?limit=${encodeURIComponent(String(limit))}`, {
      method: 'GET'
    })
  }

  /** 阶段 27：当前用户信息中心未读汇总与登录弹窗。 */
  async notificationSummary(): Promise<CloudNotificationSummary> {
    // GET 汇总
    return this.request<CloudNotificationSummary>('/notifications/summary', { method: 'GET' })
  }

  /** 阶段 27：当前用户信息中心完整列表。 */
  async notificationCenter(): Promise<CloudNotificationCenter> {
    // GET 信息中心
    return this.request<CloudNotificationCenter>('/notifications/center', { method: 'GET' })
  }

  /** 阶段 27：标记公告已读。 */
  async readAnnouncement(announcementId: string): Promise<{ ok: boolean }> {
    // POST 已读
    return this.request(`/notifications/announcements/${encodeURIComponent(announcementId)}/read`, {
      method: 'POST',
      body: '{}'
    })
  }

  /** 阶段 27：标记个人通知已读。 */
  async readNotification(notificationId: string): Promise<{ ok: boolean }> {
    // POST 已读
    return this.request(`/notifications/items/${encodeURIComponent(notificationId)}/read`, {
      method: 'POST',
      body: '{}'
    })
  }

  /** 阶段 27：全部消息标记已读。 */
  async readAllNotifications(): Promise<{ ok: boolean }> {
    // POST 全部已读
    return this.request('/notifications/read-all', { method: 'POST', body: '{}' })
  }

  /** 阶段 27：平台总管理员查全部官方公告。 */
  async adminListAnnouncements(): Promise<CloudAnnouncementRecord[]> {
    // GET 公告管理列表
    return this.request<CloudAnnouncementRecord[]>('/notifications/admin/announcements', { method: 'GET' })
  }

  /** 阶段 27：平台总管理员发布官方公告。 */
  async adminCreateAnnouncement(payload: CloudAnnouncementPayload): Promise<CloudAnnouncementRecord> {
    // POST 新建公告
    return this.request<CloudAnnouncementRecord>('/notifications/admin/announcements', {
      method: 'POST',
      body: JSON.stringify(payload)
    })
  }

  /** 阶段 27：平台总管理员删除官方公告。 */
  async adminDeleteAnnouncement(announcementId: string): Promise<{ ok: boolean }> {
    // DELETE 公告
    return this.request(`/notifications/admin/announcements/${encodeURIComponent(announcementId)}`, {
      method: 'DELETE'
    })
  }

  /** 阶段 27：普通用户只读获取已发布官方智能体列表。 */
  async listOfficialAgents(): Promise<CloudOfficialAgentView[]> {
    // GET 官方智能体
    return this.request<CloudOfficialAgentView[]>('/official-agents', { method: 'GET' })
  }

  /** 阶段 27：普通用户只读获取单个官方智能体详情。 */
  async getOfficialAgent(agentId: string): Promise<CloudOfficialAgentView> {
    // GET 单个官方智能体
    return this.request<CloudOfficialAgentView>(`/official-agents/${encodeURIComponent(agentId)}`, {
      method: 'GET'
    })
  }

  /** 阶段 27：读取官方智能体运行时配置（云端校验订阅齐全才返回完整提示词）。 */
  async getOfficialAgentRuntime(agentId: string): Promise<CloudOfficialAgentRuntimeView> {
    // GET 运行时配置
    return this.request<CloudOfficialAgentRuntimeView>(`/official-agents/${encodeURIComponent(agentId)}/runtime`, {
      method: 'GET'
    })
  }

  /** 阶段 27：平台管理员/开发者查全部官方智能体配置。 */
  async adminListOfficialAgents(): Promise<CloudOfficialAgentAdminView[]> {
    // GET 管理端列表
    return this.request<CloudOfficialAgentAdminView[]>('/official-agents/admin/items', { method: 'GET' })
  }

  /** 阶段 27：平台管理员/开发者发布官方智能体。 */
  async adminCreateOfficialAgent(payload: CloudOfficialAgentPayload): Promise<CloudOfficialAgentAdminView> {
    // POST 新建
    return this.request<CloudOfficialAgentAdminView>('/official-agents/admin/items', {
      method: 'POST',
      body: JSON.stringify(payload)
    })
  }

  /** 阶段 27：平台管理员/开发者更新官方智能体。 */
  async adminUpdateOfficialAgent(
    agentId: string,
    payload: CloudOfficialAgentPayload
  ): Promise<CloudOfficialAgentAdminView> {
    // PUT 更新
    return this.request<CloudOfficialAgentAdminView>(
      `/official-agents/admin/items/${encodeURIComponent(agentId)}`,
      { method: 'PUT', body: JSON.stringify(payload) }
    )
  }

  /** 阶段 27：平台管理员/开发者删除官方智能体。 */
  async adminDeleteOfficialAgent(agentId: string): Promise<{ ok: boolean }> {
    // DELETE 删除
    return this.request(`/official-agents/admin/items/${encodeURIComponent(agentId)}`, { method: 'DELETE' })
  }

  /** 上报一次本地直连模型的 token 用量，云端按幂等键扣额度。 */
  async reportUsage(
    payload: CloudUsageReportPayload
  ): Promise<{ ok: boolean; duplicate: boolean; balance: number }> {
    return this.request('/usage/report', {
      method: 'POST',
      body: JSON.stringify(payload)
    })
  }

  /** 阶段 46 / Stage B：员工培训云端接口（GET/POST/PATCH 统一入口）。 */
  async trainingGet<T = unknown>(path: string, query?: Record<string, string | number | boolean | undefined>): Promise<T> {
    // 拼接查询参数
    const params = new URLSearchParams()
    // 只写入非空参数
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== '') params.set(key, String(value))
    }
    // 拼接路径
    const suffix = params.toString() ? `?${params.toString()}` : ''
    // GET 请求
    return this.request<T>(`${path}${suffix}`, { method: 'GET' })
  }

  /** 阶段 46 / Stage B：员工培训写接口统一入口。 */
  async trainingSend<T = unknown>(
    path: string,
    method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    body?: unknown
  ): Promise<T> {
    // 发送 JSON 请求
    return this.request<T>(path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  }

  /** 通用请求：拼 URL、带鉴权头、解析错误。 */
  private async request<T>(path: string, init: RequestInit): Promise<T> {
    // 通过统一鉴权发送入口拿到 2xx 响应
    const res = await this.authorizedFetch(path, init, true)
    // 解析 JSON 返回
    return (await res.json()) as T
  }

  /**
   * 统一鉴权发送入口：
   * 1. 会话型客户端：每次请求前取最新令牌；收到 401 时强制续期并重放原请求一次；
   * 2. 匿名客户端（登录、刷新、验证码、找回密码等）：沿用静态 accessToken，不做 401 重试。
   * 非 2xx 一律读取错误体并抛出带状态码与业务码的 CloudApiError。
   * @param path 以 / 开头的云端相对路径
   * @param init fetch 请求参数
   * @param jsonContentType 是否附加 application/json 头（multipart 上传不附加）
   * @param timeoutMs 本次请求超时毫秒数，不传按共享配置默认值（大文件传输传入放宽后的值）
   */
  private async authorizedFetch(
    path: string,
    init: RequestInit,
    jsonContentType: boolean,
    timeoutMs: number = this.options.requestTimeoutMs ?? CLOUD_HTTP_LIMITS.requestTimeoutMs
  ): Promise<Response> {
    // 用指定令牌发起一次请求，并按项目统一口径转换错误
    const send = async (token: string | undefined): Promise<Response> => {
      // 组装请求头：JSON 接口带 Content-Type，有令牌带 Bearer
      const headers: Record<string, string> = {
        ...(jsonContentType ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      }
      // 阶段 61：为本次请求创建超时信号，云端接受连接但不回数据时按超时结束
      const timeoutSignal = AbortSignal.timeout(timeoutMs)
      // 调用方自带取消信号时与超时信号合并，任一触发都会中止请求
      const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal
      // 响应对象在外层声明，便于捕获异常后继续处理
      let res: Response
      try {
        // 拼接完整地址并请求（带合并后的中止信号）
        res = await fetch(`${this.options.baseUrl}${path}`, { ...init, headers, signal })
      } catch (error) {
        // 超时导致的失败转成统一中文错误：状态码 408、业务码 REQUEST_TIMEOUT，会话层按网络错误保留本地会话
        if (timeoutSignal.aborted) {
          throw new CloudApiError(CLOUD_HTTP_LIMITS.timeoutMessage, 408, CLOUD_HTTP_LIMITS.timeoutErrorCode)
        }
        // 其他网络错误或调用方主动取消原样抛出
        throw error
      }
      // 非 2xx 转统一错误
      if (!res.ok) {
        // 解析错误体，拿到人话信息和业务错误码
        const info = await this.readError(res)
        // 抛 CloudApiError，调用方可按 status 判断是否令牌失效
        throw new CloudApiError(info.message, res.status, info.code)
      }
      // 成功返回原始响应
      return res
    }
    // 取会话型鉴权提供者
    const provider = this.options.authProvider
    // 没有提供者说明是匿名接口，维持原有静态令牌行为
    if (!provider) return send(this.options.accessToken)
    // 会话型客户端：请求前动态取最新有效令牌（内部会按 expiresAt 自动续期）
    const token = await provider.getAccessToken()
    // 会话已不存在时直接给出可读错误，避免发出必然 401 的请求
    if (!token) throw new CloudApiError('登录已失效，请重新登录', 401, 'SESSION_EXPIRED')
    try {
      // 第一次用当前令牌请求
      return await send(token)
    } catch (error) {
      // 只有云端明确判定令牌无效(401)才进入续期重试，其他错误原样抛出
      if (!(error instanceof CloudApiError) || error.status !== 401) throw error
      // 强制刷新一次访问令牌（单飞，多个并发 401 共用同一次刷新）
      const renewed = await provider.refreshAccessToken(token)
      // 刷新失败说明会话已失效（会话层已清理并通知界面），把原始 401 抛给调用方
      if (!renewed) throw error
      // 用新令牌重放原请求一次；再次失败直接抛出，不会无限重试
      return await send(renewed)
    }
  }

  /** 从错误响应里提取可读信息和业务错误码，提取不到就用状态码兜底。 */
  private async readError(res: Response): Promise<{ message: string; code?: string }> {
    try {
      // 尝试解析 JSON 错误体
      const body = (await res.json()) as CloudErrorBody
      // 本项目 AppError 返回 {code, message}，优先取人话 message
      if (typeof body.message === 'string' && body.message) {
        // 原样带回业务错误码
        return { message: body.message, code: typeof body.code === 'string' ? body.code : undefined }
      }
      // FastAPI 标准错误返回 {detail}，可能是字符串，也可能是校验错误数组
      if (typeof body.detail === 'string') return { message: body.detail }
      // 数组/对象型校验错误统一翻译成中文提示，避免把英文 JSON 直接显示给用户
      if (body.detail) return { message: formatCloudValidationDetail(body.detail) }
    } catch {
      // 解析失败就忽略，走状态码兜底
    }
    // 兜底：返回 HTTP 状态码
    return { message: `HTTP ${res.status}` }
  }
}

/** 阶段 42：云端评测报表快照记录（字段与后端下划线风格一致）。 */
export interface CloudEvalReportRecord {
  /** 快照 ID */
  id: string
  /** 租户 ID */
  tenant_id: string
  /** 租户名称（平台跨租户视图返回） */
  tenant_name?: string
  /** 账号 ID */
  user_id: string
  /** 报表类型 */
  report_type: string
  /** 业务键 */
  report_key: string
  /** 可读标题 */
  title: string
  /** 报表载荷 */
  payload: Record<string, unknown>
  /** 创建时间 */
  created_at: string
  /** 更新时间 */
  updated_at: string
}
