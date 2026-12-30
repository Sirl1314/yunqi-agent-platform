from functools import lru_cache

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    app_name: str = "yunqi-agent-cloud"
    environment: str = "development"
    database_url: str = "postgresql+asyncpg://fang:fang@localhost:5432/fang_agent"
    redis_url: str = "redis://localhost:6379/0"
    minio_endpoint: str = "localhost:9000"
    minio_access_key: str = "minioadmin"
    minio_secret_key: str = "minioadmin"
    minio_bucket: str = "fang-agent"
    jwt_secret: str = "dev-only-secret-0123456789abcdef0123456789abcdef"
    jwt_algorithm: str = "HS256"
    access_token_expire_minutes: int = 30
    refresh_token_expire_days: int = 14
    encryption_key: str = ""
    cors_origins: list[str] = ["http://localhost:5173", "http://localhost:8000"]
    # 新租户首次调用模型时自动发放的试用额度（单位：token）
    llm_trial_token_quota: int = 100000
    # 转发到上游模型服务的读超时（秒），模型生成耗时长，给足余量
    llm_upstream_timeout_seconds: int = 120
    # 单个租户对单个 MCP 服务器的每分钟调用上限（0 表示不限制）
    mcp_rate_limit_per_minute: int = 60
    # 转发到上游 MCP 服务器的单次请求超时（秒）
    mcp_upstream_timeout_seconds: int = 60
    # 阶段 20E：MFA TOTP 签发者名称（写入绑定二维码的 otpauth URI）
    mfa_issuer: str = "yunqi-agent-cloud"
    # 阶段 20E：MFA 挑战令牌有效期（分钟），密码通过后必须在此时间内完成二次验证
    mfa_challenge_expire_minutes: int = 5
    # 阶段 20E：OIDC SSO 总开关（企业 IdP 未配置时所有 SSO 端点直接拒绝）
    sso_oidc_enabled: bool = False
    # 阶段 20E：OIDC 授权端点（飞书集成平台「协议端点」提供）
    sso_oidc_authorize_endpoint: str = ""
    # 阶段 20E：OIDC 令牌端点
    sso_oidc_token_endpoint: str = ""
    # 阶段 20E：OIDC 用户信息端点
    sso_oidc_userinfo_endpoint: str = ""
    # 阶段 20E：OIDC 客户端 ID
    sso_oidc_client_id: str = ""
    # 阶段 20E：OIDC 客户端密钥
    sso_oidc_client_secret: str = ""
    # 阶段 20E：SSO 回调地址（必须与 IdP 配置的登录回调 URL 完全一致）
    sso_oidc_redirect_uri: str = ""
    # 阶段 20E：SSO 允许的邮箱域名列表（空表示不限制；用于防止外部人员经 SSO 进入）
    sso_oidc_allowed_email_domains: list[str] = []
    # 阶段 20E：SSO 用户不存在时是否自动建号（false 时仅允许已有账号关联登录）
    sso_oidc_auto_provision: bool = True
    # 阶段 20E：SSO state 防重放缓存有效期（秒），单实例内存缓存
    sso_state_ttl_seconds: int = 600
    # 阶段 20E：SCIM 同步 Bearer Token（空表示关闭 SCIM 端点）
    scim_token: str = ""
    # 阶段 20E：SCIM 同步的目标租户 ID（企业目录只同步到指定租户）
    scim_tenant_id: str = ""
    # 阶段 20G：OTLP HTTP 采集端点（空表示不导出，span 走结构化日志）
    otel_otlp_endpoint: str = ""
    # 阶段 20G：OTLP 导出附加头（JSON 字符串，如鉴权头）
    otel_otlp_headers_json: str = ""
    # 阶段 20G：OTLP resource 服务名
    otel_service_name: str = "yunqi-agent-cloud"
    # 阶段 20G：OTLP 导出请求超时（秒）
    otel_export_timeout_seconds: float = 5.0
    # 阶段 70：云端日志级别（DEBUG/INFO/WARNING/ERROR/CRITICAL，非法值启动时回退 INFO）
    log_level: str = "INFO"
    # 阶段 70：云端日志输出格式（json 为一行一条结构化日志；text 仅本地调试用）
    log_format: str = "json"
    # 阶段 28：找回密码邮件发送（默认 QQ 邮箱 SMTP，用户名与 16 位授权码通过环境变量提供，不写死）
    smtp_host: str = "smtp.qq.com"
    # QQ 邮箱 SMTP SSL 端口
    smtp_port: int = 465
    # 发件邮箱地址（如 admin@example.com）
    smtp_user: str = ""
    # QQ 邮箱 16 位 SMTP 授权码（不是 QQ 密码）
    smtp_password: str = ""
    # 发件人展示名
    smtp_from_name: str = "云栖 Agent"
    # 找回密码验证码有效期（分钟）
    password_reset_code_expire_minutes: int = 10
    # 同一账号两次发送找回验证码的最小间隔（秒），防刷
    password_reset_resend_cooldown_seconds: int = 60
    # 单个找回密码验证码最多允许校验失败次数，超过后必须重新获取
    password_reset_max_attempts: int = 5
    # 邮箱验证码登录：登录验证码有效期（分钟），与找回密码相互独立
    login_code_expire_minutes: int = 10
    # 同一邮箱两次发送登录验证码的最小间隔（秒），防刷邮件
    login_code_resend_cooldown_seconds: int = 60
    # 单个登录验证码最多允许校验失败次数，超过后必须重新获取
    login_code_max_attempts: int = 5
    # 全站统一密码最小长度：注册、改密、找回密码、管理员设初始密码共用同一个值，禁止各 schema 各写一份
    password_min_length: int = 8
    # 阶段 28：邮箱地址与域名校验参数（防止把开通通知 / 验证码发往不存在域名导致退信）
    # 邮箱地址最大总长度（RFC 5321 上限 254）
    email_max_length: int = 254
    # 邮箱 @ 前本地部分最大长度（RFC 5321 上限 64）
    email_local_part_max_length: int = 64
    # 是否开启邮箱域名 MX / A 记录可达性校验（离线环境可关闭）
    email_domain_check_enabled: bool = True
    # 单次域名 DNS 查询超时时间（秒）
    email_domain_check_timeout_seconds: float = 3.0
    # 域名可达性查询结果缓存时间（秒），减少重复解析
    email_domain_cache_ttl_seconds: int = 600
    # 阶段 43 / Stage A：企业知识库总开关（关闭后检索/入库接口统一返回不可用）
    knowledge_enabled: bool = True
    # 阶段 43：Embedding 模型 ID（与桌面端本地记忆保持同一个向量空间）
    knowledge_embedding_model: str = "Xenova/bge-small-zh-v1.5"
    # 阶段 43：Embedding 向量维度（bge-small-zh-v1.5 固定 512）
    knowledge_embedding_dimension: int = 512
    # 阶段 43：本地 ONNX Embedding 模型目录（放 model_quantized.onnx 与 tokenizer.json；空或缺失时降级词法）
    knowledge_embedding_model_dir: str = ""
    # 阶段 43：Embedding 模型 ONNX 文件名（相对模型目录）
    knowledge_embedding_model_file: str = "model_quantized.onnx"
    # 阶段 43：Embedding 分词器文件名（相对模型目录）
    knowledge_embedding_tokenizer_file: str = "tokenizer.json"
    # 阶段 43：Embedding 单条最大 token 数（bge-small-zh-v1.5 上限 512）
    knowledge_embedding_max_tokens: int = 512
    # 阶段 43：Embedding 批大小（控制 CPU 推理内存峰值）
    knowledge_embedding_batch_size: int = 16
    # 阶段 43：Reranker 模型目录（空或缺失时跳过重排，按 RRF 顺序返回并标记 degraded）
    knowledge_reranker_model_dir: str = ""
    # 阶段 43：Reranker ONNX 文件名
    knowledge_reranker_model_file: str = "model_quantized.onnx"
    # 阶段 43：Reranker 分词器文件名
    knowledge_reranker_tokenizer_file: str = "tokenizer.json"
    # 阶段 43：Reranker 模型名（写入 trace 与审计）
    knowledge_reranker_model: str = "Xenova/bge-reranker-v2-m3"
    # 阶段 43：Reranker 单对最大 token 数
    knowledge_reranker_max_tokens: int = 512
    # 阶段 43：Reranker 超时时间（秒），超时 fail-open 回退 RRF 顺序
    knowledge_reranker_timeout_seconds: float = 3.0
    # 阶段 43：进入 Reranker 的 RRF 候选上限（防止 2C4G 小机器重排过多候选超时）
    knowledge_rerank_candidates: int = 8
    # 阶段 43：Dense 召回候选数
    knowledge_dense_recall_k: int = 30
    # 阶段 43：BM25 召回候选数
    knowledge_bm25_recall_k: int = 30
    # 阶段 43：RRF 融合常数 k
    knowledge_rrf_k: int = 60
    # 阶段 43：Dense 与 BM25 的融合权重
    knowledge_dense_weight: float = 0.5
    # 阶段 43：BM25 权重
    knowledge_bm25_weight: float = 0.5
    # 阶段 43：默认返回条数（Top K）
    knowledge_top_k: int = 6
    # 阶段 43：单次检索允许的最大 Top K
    knowledge_max_top_k: int = 12
    # 阶段 68：知识库目录默认分页条数
    knowledge_catalog_default_limit: int = 20
    # 阶段 68：知识库目录单页最大条数
    knowledge_catalog_max_limit: int = 100
    # 阶段 68：文档大纲默认返回条目数
    knowledge_outline_default_sections: int = 80
    # 阶段 68：文档大纲单页最大条目数
    knowledge_outline_max_sections: int = 300
    # 阶段 68：文档大纲单个条目预览最大字符数
    knowledge_outline_preview_chars: int = 80
    # 阶段 68：检索作用域单次最多限定的文档数量
    knowledge_scope_max_documents: int = 100
    # 阶段 68：文档摘要自动抽取最大字符数
    knowledge_summary_max_chars: int = 240
    # 阶段 43：查询文本最大长度
    knowledge_query_max_chars: int = 500
    # 阶段 43：子块目标最大字数
    knowledge_chunk_max_chars: int = 500
    # 阶段 43：子块目标最小字数（小于该值且同条款可合并时保留整条）
    knowledge_chunk_min_chars: int = 120
    # 阶段 43：子块重叠字数（约 10%–15%）
    knowledge_chunk_overlap_chars: int = 60
    # 阶段 43：子块最大 token 数（按字符近似估算的硬上限）
    knowledge_chunk_max_tokens: int = 500
    # 阶段 67：父块原文最大字数（超过则不生成父块，避免整篇长公告形成超大上下文块）
    knowledge_parent_max_chars: int = 1200
    # 阶段 43：检索上下文总字符预算
    knowledge_context_budget_chars: int = 6000
    # 阶段 43：单条文档上传文本最大字节数
    knowledge_document_max_bytes: int = 5 * 1024 * 1024
    # 阶段 43：上传内容 Prompt Injection 特征扫描开关
    knowledge_injection_scan_enabled: bool = True
    # 阶段 43：MCP 服务调用云端知识接口的共享令牌（空表示拒绝 MCP 身份接口）
    knowledge_mcp_service_token: str = ""
    # 阶段 43：MCP 服务调用云端知识接口的允许来源说明（仅用于审计展示）
    knowledge_mcp_service_name: str = "yunqi-mcp"
    # 阶段 43：MCP 网关转发给上游 MCP 时附加调用者身份头的开关
    mcp_gateway_forward_identity: bool = True
    # 阶段 45：旧 SaaS 身份桥接总开关（关闭时网关不签发委托令牌，建号不发起外部同步）
    saas_bridge_enabled: bool = False
    # 阶段 45：旧 SaaS 基础地址（如 http://yunqi-saas:8080/api，不含末尾斜杠）
    saas_bridge_base_url: str = ""
    # 阶段 45：调用旧 SaaS 内部身份同步接口的共享令牌
    saas_bridge_provisioning_token: str = ""
    # 阶段 45：签发委托令牌的 RSA 私钥 PEM（仅云端持有，旧 SaaS 只配公钥）
    saas_bridge_private_key_pem: str = ""
    # 阶段 45：私钥文件路径（优先于明文私钥，生产环境用挂载文件更安全）
    saas_bridge_private_key_path: str = ""
    # 阶段 45：委托令牌 kid，用于密钥轮换识别
    saas_bridge_key_id: str = "yunqi-cloud-saas-v1"
    # 阶段 45：委托令牌发行方
    saas_bridge_issuer: str = "yunqi-cloud"
    # 阶段 45：委托令牌受众
    saas_bridge_audience: str = "yunqi-saas"
    # 阶段 45：委托令牌有效期（秒），只用于单次工具调用
    saas_bridge_token_ttl_seconds: int = 120
    # 阶段 45：平台租户 ID → 旧 SaaS tenant_id 映射 JSON（如把平台默认租户映射到历史 tenant-001）
    saas_bridge_tenant_map_json: str = "{}"
    # 阶段 47 / Stage C：报告质检工作流配置
    # checkpointer 类型：postgres（生产）/ memory（测试）
    workflow_checkpointer: str = "postgres"
    # Postgres 连接池最大连接数
    workflow_checkpoint_pool_size: int = 4
    # LangGraph 单次执行最大步数，防止异常循环
    workflow_recursion_limit: int = 20
    # 报告正文最小字符数，过短直接判定为人工复核
    workflow_report_min_chars: int = 30
    # 单次质检最多保留的问题条数
    workflow_max_findings: int = 30
    # 报告质检检索政策证据条数
    workflow_policy_top_k: int = 3
    # 工作流运行记录列表返回条数上限
    workflow_list_limit: int = 50
    # 阶段 45：身份同步接口 HTTP 超时（秒）
    saas_bridge_http_timeout_seconds: float = 3.0
    # 阶段 52：培训模块可配置阈值与数量（收敛原先散落在 service 中的魔法数字）
    # 案例/报告改错题关键词覆盖率及格线（0–1）
    training_quiz_pass_ratio: float = 0.6
    # 判分反馈里最多列出的缺失关键词个数
    training_feedback_missing_limit: int = 5
    # 陪练评分通过线（百分制）
    training_roleplay_pass_score: float = 70.0
    # 陪练改进建议里每个评分项最多列出的缺失关键词个数
    training_roleplay_suggestion_limit: int = 4
    # 任务推荐课程数量上限
    training_recommend_course_limit: int = 5
    # 任务推荐题目数量上限
    training_recommend_question_limit: int = 10
    # 任务推荐陪练场景数量上限
    training_recommend_scenario_limit: int = 3
    # 蓝图组卷未指定题数时的默认题数
    training_exam_default_question_count: int = 5
    # 组卷未指定时长时的默认时长（分钟）
    training_exam_default_duration_minutes: int = 30
    # 考试通过学时折算的最低小时数
    training_exam_min_hours: float = 0.5
    # 学习路径预计时长中每道推荐题的折算分钟数
    training_estimated_minutes_per_question: int = 2
    # 种子课时默认时长（分钟）
    training_seed_lesson_duration_minutes: int = 15
    # 培训任务未指定截止天数时的默认天数
    training_assignment_default_due_days: int = 7
    # 阶段 58：考试默认可考次数（0 不限）与专注模式切屏强制交卷阈值
    training_exam_default_max_attempts: int = 0
    training_exam_default_focus_violation_limit: int = 3
    # 阶段 58：主观题 AI 评分模型/参数/低置信阈值/临界分带
    training_grading_model: str = ""
    training_grading_max_tokens: int = 700
    training_grading_temperature: float = 0.1
    training_grading_min_confidence: float = 0.6
    training_grading_pass_margin: float = 5.0
    # 阶段 58：答卷草稿自动保存最大题数保护
    training_exam_max_questions: int = 200
    # 阶段 60：异步阅卷后台扫描间隔（秒）
    training_grading_poll_seconds: float = 2.0
    # 阶段 60：异步阅卷单次扫描最多处理的答卷数
    training_grading_scan_limit: int = 20
    # 阶段 60：异步阅卷异常最大重试次数，超过后转人工兜底
    training_grading_max_retries: int = 3
    # 报告质检 LLM 审核器失败后的最多尝试次数（含首次）
    workflow_reviewer_max_attempts: int = 2
    # 阶段 52：知识检索相关性阈值与重排熔断/并发控制
    # 阶段 53：平台内部能力（培训陪练 / 报告质检）调用云端模型的默认模型，空则取租户首个可用渠道模型
    internal_llm_model: str = ""
    # 陪练多轮回复使用的模型（空则回退 internal_llm_model）
    training_roleplay_model: str = ""
    # 陪练单次回复最大输出 token
    training_roleplay_max_tokens: int = 500
    # 陪练回复温度（需要一定角色扮演随机性）
    training_roleplay_temperature: float = 0.7
    # 发送给陪练模型的最近对话条数上限（控制上下文长度与成本）
    training_roleplay_history_limit: int = 8
    # 报告质检 LLM 审核器模型（空则回退 internal_llm_model）
    workflow_review_model: str = ""
    # 报告质检 LLM 审核器最大输出 token
    workflow_review_max_tokens: int = 1500
    # 报告质检送审报告正文的最大字符数（超长截断控制上下文与成本）
    workflow_review_text_limit: int = 8000
    # Dense 余弦相似度最低阈值，低于该值的候选不进入融合（解决无关 query 也返回内容）
    knowledge_min_dense_score: float = 0.35
    # Rerank 分数最低阈值（0–1），低于该值的候选直接过滤
    knowledge_min_rerank_score: float = 0.25
    # 连续重排超时/失败多少次后触发熔断
    knowledge_reranker_circuit_failures: int = 2
    # 重排熔断冷却时间（秒），冷却期内跳过重排直接走 RRF
    knowledge_reranker_circuit_cooldown_seconds: int = 300
    # 重排推理并发上限（避免超时线程堆积把 CPU 打满）
    knowledge_reranker_max_concurrency: int = 1


@lru_cache
def get_settings() -> Settings:
    return Settings()


settings = get_settings()