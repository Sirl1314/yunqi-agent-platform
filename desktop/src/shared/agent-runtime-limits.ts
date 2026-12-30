/**
 * Agent 运行时集中约束（阶段 15 / 15C）： 
 * - 所有循环轮次、超时、时长保护、无进展与收尾阈值统一维护在这里，禁止散落硬编码；
 * - 设计参考 ReAct / Reflexion 与 OpenAI、Anthropic、Claude Agent SDK 等 Harness 实践：
 *   语义收敛优先、上下文窗口压缩后继续、无进展提前干预、步数仅作分段硬兜底；
 * - 不再按累计计费 Token 打断任务（Claude Agent SDK 默认 maxTurns / maxBudgetUsd 均无限制，
 *   Codex 通过自动压缩继续）；云端模型扣费由平台账号额度控制，BYOK 由用户模型服务商计费；
 * - 步数按“单段上限 + 任务累计上限”两层控制，续跑开启新段但不突破累计上限。
 */
export const AGENT_RUNTIME_LIMITS = {
  /** 主 Agent 单段最大模型轮次（续跑会开启新段），作为防死循环兜底而非正常退出条件。 */
  maxSteps: 200,
  /** 子 Agent 单段最大模型轮次（集中配置，禁止在调用点写死）。 */
  subagentMaxSteps: 40,
  /** 后台定时任务单段最大模型轮次。 */
  backgroundTaskMaxSteps: 80,
  /** 单个任务跨续跑累计的最大模型轮次硬上限。 */
  maxTotalTaskSteps: 600,
  /** 阶段 22：运行中单条用户引导消息最大字符数（超出拒绝并提示，防止把超长文本塞进主循环上下文）。 */
  steeringMaxChars: 8000,
  /** 阶段 22：同一会话运行中待注入的引导消息队列上限（超过后拒绝，渲染层回退为下一轮发送）。 */
  steeringMaxPending: 8,
  /** 阶段 22：单次运行最多接受的引导消息条数，防止无限追加轮次导致预算失控。 */
  steeringMaxPerRun: 20,
  /** 模型流式输出空闲超时：只有在此时长内完全没有新 chunk 才判定卡死，持续输出会重置计时。 */
  modelIdleTimeoutMs: 120_000,
  /** 单轮运行时长收尾保护线（4 小时）：支持 3 小时级长任务；只作长任务极少触发的兜底，不再按累计 Token 中途打断。 */
  softTotalTimeoutMs: 4 * 60 * 60_000,
  /** 单轮运行时长硬保护上限（8 小时）：到达后停止并保留检查点，可继续执行。 */
  hardTotalTimeoutMs: 8 * 60 * 60_000,
  /** 进入收尾模式后最多允许的收尾轮次。 */
  wrapUpMaxSteps: 2,
  /** 本轮运行收尾提醒前缀（阶段 27 修复：只描述时长保护，彻底移除累计 Token 软预算概念）。 */
  wrapUpSystemPrompt:
    '【单轮运行收尾提醒】当前任务已持续较长时间，接近单轮运行时长保护线（仅用于防止单轮运行无限持续，不是账户余额、平台额度或故障提示）。请立即停止开始新的复杂工作，不再发起新的长链路工具调用，优先总结已完成内容、当前产物位置、未完成待办与下一步建议，并确保关键文件已保存，以便用户点击「继续执行」时无损恢复。',
  /** 从检查点继续执行时注入的系统提示词，清除旧收尾提醒的影响。 */
  resumeSystemPrompt:
    '【继续执行】上一轮因单轮运行时长保护、步数上限或中断在检查点暂停，现已开启新一轮运行。请基于已有工具结果继续完成未完成任务，不要重复已成功执行的步骤；如已完成请直接给出最终总结。',
  /** 语义收敛检查：模型准备结束但仍有未完成待办时，最多连续提醒的次数。 */
  maxConvergenceNudges: 2,
  /** 语义收敛提醒文案。 */
  convergenceSystemPrompt:
    '【收尾前检查】检测到当前会话仍有未完成的待办事项。请不要直接结束：如果任务仍需继续，请继续执行未完成项；如果这些待办已被用户取消或不再需要，请先调用待办工具更新或移除并说明原因，再给出最终总结。',
  /** 无进展检测滑动窗口长度（最近 N 次普通工具调用）。 */
  noProgressWindow: 8,
  /** 滑窗内相同工具 + 归一化参数出现次数达到阈值时判定重复调用。 */
  noProgressRepeatedCallThreshold: 3,
  /** 阶段 36 修复：同一工具与参数已成功执行过，再次调用达到该总次数（含本次）时立即提醒换策略，避免反复重查浪费耗时。 */
  noProgressDuplicateSuccessThreshold: 2,
  /** 滑窗内相同只读结果/失败结果指纹出现次数达到阈值时判定无新信息。 */
  noProgressRepeatedResultThreshold: 3,
  /** 连续工具失败次数达到阈值时判定无进展。 */
  noProgressFailureThreshold: 5,
  /** 同一停滞阶段先提醒模型换策略的次数，超过后才终止。 */
  noProgressMaxReflections: 1,
  /** 无进展提醒回填给模型的工具错误文案。 */
  noProgressReflectionMessage:
    '检测到重复调用或无新进展。请停止重复相同操作，回顾已有结果，改用不同策略，或总结当前进展与阻塞原因。',
  /** 不同查询反复返回相同结果（如多次查询均为 0 条）时的收敛提醒：只提醒不终止，避免误杀正常探索。 */
  noProgressVariantResultMessage:
    '多个不同查询连续返回完全相同的工具结果，通常说明该数据源暂无可查数据。请不要继续遍历其他候选或参数，基于已有结果直接作答，并明确说明缺失的数据（例如“暂无成交案例”）。',
  /** 上下文压缩重试次数。 */
  maxContextCompactionRetries: 2,
  /** 只读工具遇临时错误额外重试次数。 */
  readOnlyToolRetries: 1,
  /** 只读工具临时错误重试退避毫秒。 */
  readOnlyToolRetryDelayMs: 250,
  /** 单条成功工具结果默认占当前可用输入窗口的比例（按模型窗口动态计算，不再使用固定 8000 字符硬截断）。 */
  toolOutputWindowRatio: 0.2,
  /** 单条工具结果 token 预算下限，保证小窗口模型也能拿到基本结果。 */
  toolOutputMinTokens: 4096,
  /** 工具失败结果回填模型的最大 token 数。 */
  toolOutputErrorMaxTokens: 4096,
  /** 未知模型窗口且未传上下文预算时用于推导工具结果预算的保守窗口（token）。 */
  toolOutputFallbackContextTokens: 128_000,
  /** 工作区中间数据目录：业务工具原始结果、表格视图与索引统一持久化到这里，不靠模型上下文记忆。 */
  toolDataDir: '.agent-data',
  /** 工作区中间数据索引文件名，记录各数据文件来源、条数、字段与路径。 */
  toolDataManifestName: 'manifest.json',
  /** 非 MCP 普通工具结果自动落盘的字符阈值；MCP 业务结果无论大小都会完整落盘。 */
  toolDataPersistMinChars: 512,
  /** 安全包装层默认硬保护上限（字符）：只防异常超大响应打爆内存，正常业务数据远低于该值且不再静默裁剪。 */
  toolOutputRawSafetyMaxChars: 20_000_000,
  /** 超大工具结果超出 token 预算时回填上下文的预览行数上限（完整数据始终在 .agent-data 文件中）。 */
  toolOutputPreviewRows: 20,
  /** file_read 默认读取行数（与原工具契约保持一致）。 */
  fileReadDefaultLines: 200,
  /** file_read 单次按行读取允许的最大行数（避免一次读入整份巨文件）。 */
  fileReadMaxLines: 1000,
  /** 阶段 21S：联网搜索结果回填模型时最多保留的条数（控制上下文体积与本地模型耗时）。 */
  searchOutputMaxResults: 5,
  /** 阶段 21S：单条搜索结果的正文摘要最大字符数。 */
  searchOutputSnippetMaxChars: 350,
  /** 阶段 21S：搜索工具 answer 字段最大字符数。 */
  searchOutputAnswerMaxChars: 800,
  /** 修复：搜索工具回填时 images 字段最多保留的图片条数（Tavily include_images 返回的高信号图片链接，避免整字段被压缩丢弃）。 */
  searchOutputMaxImages: 8,
  /** 修复：单条搜索图片 URL 的最大字符数（控制图片清单体积，避免挤占结果摘要或触发整段截断）。 */
  searchOutputImageUrlMaxChars: 300,
  /** 修复：单条搜索图片标题/描述的最大字符数。 */
  searchOutputImageTitleMaxChars: 80,
  /** 修复：搜索压缩时未知顶层扩展字段（如 citations、videos、knowledge_graph 等）合计保留的最大字符预算，避免整类高信号字段被静默丢弃。 */
  searchOutputExtraFieldsMaxChars: 900,
  /** 修复：单个未知扩展字段值裁剪后的最大字符数（字符串/深层对象序列化后均受此限制）。 */
  searchOutputExtraFieldValueMaxChars: 300,
  /** 修复：未知扩展字段为数组时最多保留的条目数。 */
  searchOutputExtraFieldMaxItems: 6,
  /** 修复：未知扩展字段为对象时最多保留的键数量。 */
  searchOutputExtraFieldMaxKeys: 8,
  /** 阶段 21S：搜索工具完整回填文本的字符上限。 */
  searchOutputMaxChars: 4500,
  /** 阶段 37：单次运行联网搜索安全上限（硬天花板，任何专家配置或模式默认都不得超过它，只作防失控兜底）。 */
  searchSafetyCeiling: 15,
  /** 阶段 37：普通通用助手各工作模式的联网搜索默认预算（专家可在智能体配置里声明自己的需求）。 */
  searchDefaultByMode: {
    // 问答模式不注入工具，默认搜索预算为 0
    ask: 0,
    // 规划模式默认允许少量搜索用于资料核对
    plan: 4,
    // 执行模式默认覆盖常规查证与一次补搜
    craft: 6
  },
  /** 阶段 37：单步模型最多并行执行的联网搜索调用数，超出同批调用会被拒并引导分批或合并关键词。 */
  searchMaxParallelPerStep: 3,
  /** 阶段 37：单次运行写文件/生成产物类工具安全上限（硬天花板，防止纯文字任务无限落盘）。 */
  writeToolsSafetyCeiling: 24,
  /** 阶段 37：写文件/生成产物类工具普通运行默认预算。 */
  writeToolsDefaultMaxCalls: 12,
  /** 阶段 29：输出契约（字数/条数/JSON/无额外说明）不满足时最多要求模型重写几次。 */
  outputContractMaxRetries: 1,
  /** 阶段 21S 热修：系统代调联网搜索时构造 query 的最大字符数。 */
  searchQueryMaxChars: 200,
  /** 阶段 21S 热修：本地小模型在系统代调搜索后的精简回答字数上限提示。 */
  compactSearchAnswerMaxChars: 160,
  /** 阶段 21V：动态工具路由总开关；关闭后所有模型恢复全量工具 schema。 */
  toolRoutingEnabled: true,
  /** 阶段 21V：compact 本地模型是否默认启用动态工具路由。 */
  toolRoutingCompactEnabled: true,
  /** 阶段 21V：full 云端模型工具 schema 占可用上下文比例达到该阈值后启用延迟加载。 */
  toolRoutingFullSchemaRatioThreshold: 0.1,
  /** 阶段 21V 修复：full 云端模型工具 schema 绝对 token 达到该值即启用延迟加载，避免 1M 大窗口下比例过低永不触发。 */
  toolRoutingFullMinSchemaTokens: 6000,
  /** 阶段 21V：工具数量低于该值时直接全量加载，避免少量工具增加检索往返。 */
  toolRoutingMinToolCount: 12,
  /** 阶段 21V：首轮意图路由最多注入的完整工具数量。 */
  toolRoutingInitialMaxTools: 16,
  /** 阶段 21V：单个工具组命中后最多展开的工具数量，大 MCP 组按相关性截断。 */
  toolRoutingGroupMaxTools: 8,
  /** 阶段 21V：查询意图命中工具/工具组的最低相关性分数，低于该值不主动注入完整 schema。 */
  toolRoutingMinScore: 1.5,
  /** 阶段 21V：tool_search 每次最多返回并加载的工具数量，对齐主流 Harness 的 3~5 个候选并保留少量余量。 */
  toolSearchTopK: 5,
  /** 阶段 21V：工具检索词最大字符数，避免模型把整段历史当作检索 query。 */
  toolSearchQueryMaxChars: 200,
  /** 阶段 21V：已调用工具所在组在后续多少个模型步骤内保持粘滞；上下文压缩后由工具历史重建。 */
  toolRoutingStickySteps: 12,
  /** 阶段 21V：工具目录摘要中单个工具描述参与索引的最大字符数。 */
  toolCatalogIndexDescriptionMaxChars: 500,
  /** 阶段 21V：延迟工具目录概览最多展示的工具组数量。 */
  toolCatalogOverviewMaxGroups: 20,
  /** 阶段 21V：每个延迟工具组在概览中最多展示的示例工具名数量。 */
  toolCatalogOverviewExamplesPerGroup: 3,
  /** 阶段 17D：运行中微压缩时旧工具输出保留的最大字符数（低于首次回填上限，并额外保留数据文件引用）。 */
  microCompactOldToolOutputMaxChars: 1200,
  /** 阶段 17D：微压缩时保持完整的最近工具输出条数。 */
  microCompactKeepRecentToolOutputs: 4,
  /** 阶段 17D：规则发现的最大目录深度（根目录为 0）。 */
  projectRulesMaxDepth: 3,
  /** 阶段 17D：单个子目录 AGENTS.md 最大注入字符数。 */
  projectRulesNestedMaxChars: 4000,
  /** 阶段 17D：全部路径规则合并后的最大注入字符数。 */
  projectRulesTotalMaxChars: 16000,
  /** 阶段 17D：最多加载的 AGENTS.md 文件数量。 */
  projectRulesMaxFiles: 8,
  /** 工具失败结果回填模型的最大字符数（兼容旧调用；主链路已改用 toolOutputErrorMaxTokens）。 */
  toolErrorOutputMaxChars: 4000,
  /** 工具调用单次默认超时（阶段 16A）：未单独声明 timeoutMs 的工具由统一执行契约兜底。 */
  toolDefaultTimeoutMs: 120_000,
  /** Bash 工具默认超时（未显式传入 timeout_ms 时使用）。 */
  bashDefaultTimeoutMs: 30_000,
  /** Bash 工具允许模型指定的最大超时（外层执行契约与工具输入共同受此上限约束）。 */
  bashMaxTimeoutMs: 120_000,
  /** Python 工具默认超时（未显式传入 timeout_ms 时使用）。 */
  pythonDefaultTimeoutMs: 60_000,
  /** Python 工具允许模型指定的最大超时。 */
  pythonMaxTimeoutMs: 180_000,
  /** Skill 脚本执行超时：与统一工具执行契约共用同一配置值。 */
  skillScriptTimeoutMs: 60_000,
  /** 联网搜索单次请求超时（包括模型内置搜索适配器的 HTTP 请求）。 */
  webSearchTimeoutMs: 60_000,
  /** 内置浏览器单次操作超时：外层执行契约与浏览器工具共用。 */
  browserTimeoutMs: 30_000,
  /** 内置浏览器操作后默认等待页面响应毫秒数。 */
  browserDefaultWaitMs: 600,
  /** 内置浏览器 click/type 后允许等待的最大毫秒数。 */
  browserMaxWaitMs: 8_000,
  /** 内置浏览器 open 后允许等待的最大毫秒数。 */
  browserOpenMaxWaitMs: 5_000,
  /** 内置浏览器快照默认正文长度。 */
  browserSnapshotDefaultChars: 20_000,
  /** 内置浏览器快照允许的最小正文长度。 */
  browserSnapshotMinChars: 1_000,
  /** 内置浏览器快照允许的最大正文长度。 */
  browserSnapshotMaxChars: 60_000,
  /** 阶段 17A：单个浏览器实例最多保留的标签页数量（阶段 21R 调整为 8，正常原图保存无需新开标签页）。 */
  browserMaxTabs: 8,
  /** 阶段 17A：单次快照最多收集的可交互元素数量（含 iframe 元素）。 */
  browserMaxElements: 100,
  /** 阶段 21R：单次快照最多收集的可见图片候选数量（供 browser_save_image 选原图地址）。 */
  browserMaxImages: 30,
  /** 阶段 21R：browser_save_image 单张原图允许的最大字节数（防止异常大文件撑爆内存与磁盘）。 */
  browserMaxImageBytes: 30 * 1024 * 1024,
  /** 阶段 17A：每个标签页最多保留的网络日志条数。 */
  browserMaxNetworkEntries: 300,
  /** 阶段 17A：每个标签页最多保留的弹窗记录条数。 */
  browserMaxDialogs: 20,
  /** 阶段 17A：每个浏览器实例最多保留的下载记录条数。 */
  browserMaxDownloads: 20,
  /** 阶段 17A：click/type/form 找不到元素时的默认重试毫秒数。 */
  browserDefaultRetryMs: 1_500,
  /** 阶段 17A：click/type/form 允许的最大元素重试毫秒数。 */
  browserMaxRetryMs: 5_000,
  /** 阶段 17A：browser_wait 默认超时毫秒数。 */
  browserWaitDefaultMs: 5_000,
  /** 阶段 17A：browser_wait 允许的最大超时毫秒数。 */
  browserWaitMaxMs: 15_000,
  /** 阶段 17A：browser_wait 默认轮询间隔毫秒数。 */
  browserWaitPollMs: 150,
  /** 阶段 17A：网络空闲判定所需的静默毫秒数。 */
  browserNetworkIdleQuietMs: 500,
  /** 阶段 17A：单次截图允许的最大高度（像素），超出截断防内存膨胀。 */
  browserScreenshotMaxHeightPx: 8_000,
  /** 阶段 17A：单次截图允许的最大宽度（像素）。 */
  browserScreenshotMaxWidthPx: 1_920,
  /** 阶段 17A：CDP 整页截图等待上限（毫秒），超时降级到 capturePage 防止隐藏窗口挂死。 */
  browserScreenshotCdpTimeoutMs: 2_000,
  /** 阶段 17A：单次上传允许的最多文件数量。 */
  browserMaxUploadFiles: 10,
  /** 阶段 17A：单次上传允许的单个文件最大字节数。 */
  browserMaxUploadBytes: 20 * 1024 * 1024,
  /** 阶段 17A：复杂表单单次最多填写的字段数。 */
  browserMaxFormFields: 20,
  /** 阶段 17A：单次输入文本最大字符数。 */
  browserMaxTypeChars: 20_000,
  /** 阶段 17B：单条记忆正文最大字符数。 */
  memoryMaxContentChars: 1_000,
  /** 阶段 17B：单条记忆最多标签数。 */
  memoryMaxTags: 8,
  /** 阶段 17B：单个记忆标签最大字符数。 */
  memoryMaxTagChars: 20,
  /** 阶段 17B：每次默认注入系统提示词的最大记忆条数。 */
  memoryPromptMaxItems: 20,
  /** 阶段 17B：每次默认注入系统提示词的记忆总字符预算。 */
  memoryPromptMaxChars: 3_000,
  /** 阶段 17B：提示词中单条记忆正文最大字符数。 */
  memoryPromptMaxItemChars: 300,
  /** 阶段 17B：memory_search 默认返回条数。 */
  memorySearchDefaultLimit: 10,
  /** 阶段 17B：memory_search 单次允许返回的最大条数。 */
  memorySearchMaxLimit: 50,
  /** 阶段 17B：记忆管理页单次列表最大条数。 */
  memoryListMaxLimit: 200,
  /** 阶段 17B：同一账号/项目作用域最多保留的活跃记忆条数，超出时归档最弱条目。 */
  memoryMaxActivePerScope: 200,
  /** 阶段 17B：记忆时间衰减半衰期（天），只影响排序强度不删除记忆。 */
  memoryDecayHalfLifeDays: 45,
  /** 阶段 17B：判定两条记忆可能冲突所需的最小特征相似度。 */
  memoryConflictSimilarityThreshold: 0.45,
  /** 阶段 17B：判定两条记忆为近重复并合并/复用的相似度阈值。 */
  memoryDuplicateSimilarityThreshold: 0.86,
  /** 阶段 17B：memory_search 非空查询过滤无关结果的最小相似度。 */
  memorySearchMinSimilarity: 0.06,
  /** 阶段 17B：同一查询下项目级记忆相对账号级记忆的排序加分。 */
  memoryProjectBoost: 0.05,
  /** 阶段 17B：每次被召回/注入的访问强化加分（按次数累计封顶）。 */
  memoryUsageBoostPerUse: 0.02,
  /** 阶段 17B：访问强化加分上限。 */
  memoryUsageMaxBoost: 0.2,
  /** 阶段 17B：自动记忆维护单次最多新增/更新操作数。 */
  memoryAutoMaxOps: 3,
  /** 阶段 17B：自动记忆维护单条最大字符数。 */
  memoryAutoMaxChars: 500,
  /** 阶段 17B：自动记忆维护模型调用超时毫秒。 */
  memoryAutoTimeoutMs: 20_000,
  /** 阶段 17B：每个账号最多保留的记忆写入审计条数（超出清理最旧记录）。 */
  memoryMaxAudits: 200,
  /** 阶段 17B：记忆管理页默认展示的最近审计条数。 */
  memoryDefaultAuditList: 20,
  /** 阶段 20D：是否启用本地语义 embedding 召回（关闭时纯词法降级，模型不加载）。 */
  memoryEmbeddingEnabled: true,
  /** 阶段 20D：本地 embedding 模型名（Xenova 提供的 bge-small-zh-v1.5 ONNX 版，中文为主）。 */
  memoryEmbeddingModel: 'Xenova/bge-small-zh-v1.5',
  /** 阶段 20D：embedding 向量维度（与所选模型一致，维度漂移时明确报错降级）。 */
  memoryEmbeddingDimension: 512,
  /** 阶段 20D：语义分与词法分的混合权重（语义分占比；无向量时自动退化为纯词法）。 */
  memoryEmbeddingWeight: 0.6,
  /** 阶段 20D：单批编码的最大文本条数，防止批量过大致推理阻塞主进程。 */
  memoryEmbeddingBatchSize: 32,
  /** 阶段 20D：参与编码的单条记忆文本最大字符数（与模型 token 上限对齐，超出截断）。 */
  memoryEmbeddingMaxChars: 500,
  /** MCP 连接、拉取工具列表与测试配置的请求超时。 */
  mcpConnectTimeoutMs: 15_000,
  /** 单个 MCP 工具调用超时：传给 MCP SDK request timeout，同时作为外层执行契约上限。 */
  mcpToolTimeoutMs: 30_000,
  /** 修复：单次 MCP 工具结果最多落盘登记的图片内容块数量，避免外部服务返回海量 base64 图片撑爆磁盘与产物列表。 */
  mcpMediaMaxItemsPerCall: 10,
  /** 修复：单个 MCP 图片内容块落盘的最大字节数（8MB），超过跳过并保持其余结果可用。 */
  mcpMediaMaxBytesPerItem: 8 * 1024 * 1024,
  /** 估价报告自动导出 PDF 的渲染超时（Chromium printToPDF 卡住时及时降级，不阻塞主循环）。 */
  valuationReportPdfTimeoutMs: 30_000,
  /** 文档解析工具超时：大 PDF / OCR 可能耗时较长，单独放宽而不影响默认工具。 */
  documentParseTimeoutMs: 300_000,
  /** 子 Agent 工具超时：单个只读子 Agent 任务允许的墙钟上限（内部仍受轮次与流式空闲超时约束）。 */
  subagentTimeoutMs: 10 * 60_000,
  /** 阶段 16D：写子 Agent 单次任务墙钟上限，包含隔离副本创建、执行与合并审批等待。 */
  subagentWriteTimeoutMs: 15 * 60_000,
  /** 权限确认等待超时毫秒（集中配置，避免在 IPC 中写死）。 */
  permissionTimeoutMs: 120_000,
  /** 阶段 16C：生命周期 Hook 默认单次执行超时毫秒。 */
  hookDefaultTimeoutMs: 5_000,
  /** 阶段 16C：生命周期 Hook 允许配置的最大单次执行超时毫秒。 */
  hookMaxTimeoutMs: 30_000,
  /** 阶段 16C：单个账号最多允许的用户 Hook 数量，防止每次工具调用被大量进程拖慢。 */
  hookMaxUserDefinitions: 50,
  /** 阶段 16C：Stop Hook 拦截收尾后最多允许继续执行的轮次，防止无限循环。 */
  hookMaxStopContinuations: 2,
  /** 阶段 21K：单个会话保留的检查点历史版本数（含最新一份），超出后清理最旧版本。 */
  checkpointMaxVersions: 10,
  /** 阶段 16C：单个 Hook 输出读取上限（字符），防止异常进程撑爆主进程内存。 */
  hookOutputMaxChars: 16_000,
  /** 阶段 16C：Hook 注入的上下文最大字符数，避免污染上下文窗口。 */
  hookContextMaxChars: 4_000,
  /** 阶段 16D：单个账号最多可创建的自定义子 Agent 定义数量。 */
  subagentMaxDefinitions: 30,
  /** 阶段 20B：单个子 Agent 会话持久化的消息条数上限（超出从最旧裁剪），防止历史无限膨胀。 */
  subagentSessionMaxMessages: 40,
  /** 阶段 20B：单个子 Agent 会话持久化的消息总字符上限（超出按条数裁剪后仍超时截断）。 */
  subagentSessionMaxChars: 120_000,
  /** 阶段 20B：单次后台派发允许的最大子任务数量。 */
  subagentBackgroundMaxTasks: 6,
  /** 阶段 20B：后台子 Agent 全局并发上限（防止一次派发大量任务拖垮模型通道与内存）。 */
  subagentBackgroundMaxConcurrency: 3,
  /** 阶段 20B：单会话在途后台任务上限（包含运行中与排队），超出拒绝新派发。 */
  subagentBackgroundMaxInFlight: 12,
  /** 阶段 20B：后台子 Agent 结论注入主对话与状态查询时的截断字符数。 */
  subagentBackgroundResultChars: 4_000,
  /** 阶段 16D：写子 Agent 隔离工作区最多复制的工作区文件数量，防止大仓库拖垮主进程。 */
  subagentWorktreeMaxFiles: 2_000,
  /** 阶段 16D：写子 Agent 隔离工作区最多复制的总字节数。 */
  subagentWorktreeMaxBytes: 100 * 1024 * 1024,
  /** 阶段 16D：单次子 Agent 变更合并审批最多展示的文件数量。 */
  subagentDiffMaxFiles: 200,
  /** 阶段 16D：计算文本 diff 的单文件最大字节数，超过按二进制/概览处理。 */
  subagentDiffMaxFileBytes: 512 * 1024,
  /** 阶段 16D：合并审批弹窗中 diff 文本最大字符数，防止界面卡顿与上下文膨胀。 */
  subagentDiffMaxPreviewChars: 12_000,
  /** 阶段 16D：写子 Agent 改动合并审批等待超时（毫秒）。 */
  subagentMergeTimeoutMs: 120_000,
  /** 阶段 32：对话摘要面板最多展示的后台子 Agent 运行记录条数。 */
  conversationOverviewBackgroundSubagentLimit: 30,
  /** 运行中上下文达到历史预算该比例时触发压缩。 */
  midLoopCompactionThresholdRatio: 0.8,
  /** 运行中上下文压缩后的目标比例。 */
  midLoopCompactionTargetRatio: 0.6,
  /** 上下文超长强制压缩后的目标比例。 */
  forcedCompactionTargetRatio: 0.45,
  /** 修复：主循环智能压缩超时毫秒——运行中用当前模型生成结构化摘要，超时自动回退本地提取式摘要不阻塞主对话。 */
  midLoopSummaryTimeoutMs: 15_000,
  /** 修复：长记忆自动抽取的固定间隔轮次（非关键词轮按最近用户消息数每 N 轮自动抽取一次）。 */
  memoryAutoExtractEveryTurns: 3,
  /** 修复：长记忆自动抽取的最短用户消息字符数，过短寒暄不触发。 */
  memoryAutoExtractMinUserChars: 12,
  /** 阶段 18B：单条 Trace 最多保留的 span 数量，防止异常长任务无限膨胀。 */
  traceMaxSpans: 500,
  /** 阶段 18B：单个 span 属性值最大字符数，避免大参数/大结果撑爆本地库。 */
  traceMaxAttributeChars: 2_000,
  /** 阶段 18B：Trace 列表默认返回的最大条数。 */
  traceListLimit: 50,
  /** 阶段 18B：本地保留的 Trace 最大数量，超出按时间清理最旧记录。 */
  traceMaxStored: 500,
  /** 阶段 18C：App Server NDJSON 单行请求最大字符数，防止异常客户端撑爆内存。 */
  appServerMaxLineChars: 1_000_000,
  /** 阶段 19A：file_glob 返回文件结果默认数量。 */
  fileGlobDefaultResults: 100,
  /** 阶段 19A：file_glob 单次最多返回文件数。 */
  fileGlobMaxResults: 200,
  /** 阶段 19A：file_glob 单次最多扫描文件数，防止超大仓库拖慢主进程。 */
  fileGlobMaxScanned: 20_000,
  /** 阶段 19A：file_glob 最大目录递归深度。 */
  fileGlobMaxDepth: 16,
  /** 阶段 19A：glob 模式最大字符数。 */
  fileGlobMaxPatternChars: 500,
  /** 阶段 19A：file_grep 默认返回匹配条数。 */
  fileGrepDefaultMatches: 50,
  /** 阶段 19A：file_grep 单次最多返回匹配条数。 */
  fileGrepMaxMatches: 200,
  /** 阶段 19A：file_grep 单次最多检查的文件数。 */
  fileGrepMaxFiles: 5_000,
  /** 阶段 19A：file_grep 单文件最大字节数，超过跳过。 */
  fileGrepMaxFileBytes: 1_000_000,
  /** 阶段 19A：file_grep 正则表达式最大字符数。 */
  fileGrepMaxPatternChars: 500,
  /** 阶段 19A：web_fetch 单次抓取总超时毫秒。 */
  webFetchTimeoutMs: 15_000,
  /** 阶段 19A：web_fetch 响应体最大字节数。 */
  webFetchMaxBytes: 2_000_000,
  /** 阶段 19A：web_fetch 返回内容默认字符数。 */
  webFetchDefaultChars: 12_000,
  /** 阶段 19A：web_fetch 返回内容最大字符数。 */
  webFetchMaxChars: 40_000,
  /** 阶段 19A：web_fetch 最多跟随重定向次数。 */
  webFetchMaxRedirects: 5,
  /** 阶段 19A：web_fetch 允许的最大 URL 字符数。 */
  webFetchMaxUrlChars: 2_000,
  /** 阶段 19B：apply_patch 补丁文本最大字符数。 */
  applyPatchMaxChars: 200_000,
  /** 阶段 19B：单个 apply_patch 最多操作的文件数。 */
  applyPatchMaxFiles: 50,
  /** 阶段 19B：单个 apply_patch 单文件最大字节数（与 file_read 单次上限一致）。 */
  applyPatchMaxFileBytes: 2 * 1024 * 1024,
  /** 阶段 19C：单实例最多同时保留的后台命令会话数（含已结束待清理会话）。 */
  backgroundShellMaxSessions: 8,
  /** 阶段 19C：后台命令默认最长运行毫秒数（1 小时），防止孤儿进程无限常驻。 */
  backgroundShellMaxRuntimeMs: 3_600_000,
  /** 阶段 19C：启动后台命令后默认等待初始输出/结束的毫秒数。 */
  backgroundShellYieldDefaultMs: 1_000,
  /** 阶段 19C：启动后台命令后允许等待初始输出的最大毫秒数。 */
  backgroundShellYieldMaxMs: 5_000,
  /** 阶段 19C：轮询后台命令输出时单次等待新输出/退出的最大毫秒数。 */
  backgroundShellWaitMaxMs: 30_000,
  /** 阶段 19C：后台命令轮询默认等待毫秒数。 */
  backgroundShellWaitDefaultMs: 1_000,
  /** 阶段 19C：单个后台会话在内存中保留的最大输出字符数（超出丢弃最早部分并记录偏移）。 */
  backgroundShellMaxBufferChars: 200_000,
  /** 阶段 19C：后台命令输出默认返回字符数。 */
  backgroundShellOutputDefaultChars: 20_000,
  /** 阶段 19C：后台命令输出单次最大返回字符数。 */
  backgroundShellOutputMaxChars: 60_000,
  /** 阶段 19C：停止后台命令时等待进程树退出的宽限毫秒数。 */
  backgroundShellKillGraceMs: 2_000,
  /** 阶段 19C：image_view 单个图片文件最大字节数。 */
  imageViewMaxBytes: 10 * 1024 * 1024,
  /** 阶段 19C：image_view 支持的最大图片宽/高像素（防止异常超大图导致内存/视觉 token 失控）。 */
  imageViewMaxDimensionPx: 16_384,
  /** 阶段 75：image_view 返回给模型的默认最长边像素，超出自动等比缩小以控制视觉 token。 */
  imageViewDefaultMaxEdgePx: 1_600,
  /** 阶段 75：image_view 的 max_edge 参数下限，防止误传过小值导致细节全部丢失。 */
  imageViewMinMaxEdgePx: 256,
  /** 阶段 75：image_view 的 max_edge 参数上限，防止把超大原图原样注入模型。 */
  imageViewMaxMaxEdgePx: 4_096,
  /** 阶段 75：image_view 裁剪或缩放后统一转 JPEG 时的压缩质量。 */
  imageViewJpegQuality: 82,
  /** 阶段 19C：工具返回图片时每轮最多注入模型的图片数量。 */
  toolImageInjectionMaxPerRound: 3,
  /** 阶段 19C：单次 Agent 运行最多注入模型的图片数量（超出只返回元数据与说明）。 */
  toolImageInjectionMaxPerRun: 8,
  /** 阶段 19C：单次 Agent 运行注入图片的累计字节上限。 */
  toolImageInjectionMaxTotalBytes: 40 * 1024 * 1024,
  /** 阶段 19D：单次 Agent 运行在消息流内展示的产物卡片数量上限（超出部分只进产物工作台）。 */
  artifactMaxPerRun: 20,
  /** 阶段 20A：命令执行前工作区快照最多索引的文件数（超出停止扫描并标记 truncated）。 */
  workspaceSnapshotMaxFiles: 20_000,
  /** 阶段 20A：单次命令改动备份的总字节上限（超出后未备份文件不支持回滚并明确提示）。 */
  workspaceSnapshotBackupMaxBytes: 200 * 1024 * 1024,
  /** 阶段 20A：单个被改文件备份的字节上限（超过该大小的文件只记录不改备份）。 */
  workspaceSnapshotBackupMaxFileBytes: 20 * 1024 * 1024,
  /** 阶段 20A：工具结果里最多展示的改动文件数（超出只展示统计与示例）。 */
  workspaceSnapshotShowMaxFiles: 50,
  /** 阶段 20A：快照与备份在系统临时目录下的根目录名（应用退出时清理）。 */
  workspaceSnapshotTmpDirName: 'yunqi-snapshots'
} as const