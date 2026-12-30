<template>
  <!-- 设置弹窗：半透明遮罩 + 居中大弹窗，点遮罩关闭 -->
  <div class="settings-mask" @mousedown.self="emit('close')">
    <div class="settings-modal" role="dialog" aria-modal="true" aria-label="设置">
      <!-- 左侧：用户信息 + 分类导航 -->
      <aside class="sm-side">
        <div class="sm-profile" @click="activeTab = 'profile'">
          <!-- 头像：有图片显示图片，否则昵称首字 -->
          <div class="sm-avatar">
            <img v-if="displayAvatar" :src="displayAvatar" alt="头像" />
            <span v-else>{{ avatarLetter }}</span>
          </div>
          <div class="sm-meta">
            <div class="sm-name">{{ displayName }}</div>
            <div class="sm-account">{{ displayAccount }}</div>
          </div>
        </div>

        <nav class="sm-nav">
          <button
            v-for="tab in visibleTabs"
            :key="tab.id"
            class="sm-nav-item"
            :class="{ active: activeTab === tab.id }"
            type="button"
            @click="activeTab = tab.id"
          >
            <component :is="tab.icon" :size="16" :stroke-width="1.75" />
            <span>{{ tab.label }}</span>
          </button>
        </nav>

        <!-- 侧栏底部版本号与关于页共用 updaterVersion（来自 Electron app.getVersion），不再写死旧版本号 -->
        <div class="sm-side-foot">云栖 v{{ updaterVersion }}</div>
      </aside>

      <!-- 右侧：按分类显示对应面板 -->
      <section class="sm-body">
        <!-- 个人资料 -->
        <div v-if="activeTab === 'profile'" class="sm-panel">
          <h2 class="sm-title">个人资料</h2>
          <p class="sm-desc">设置头像与昵称，账号用于登录。</p>

          <div class="profile-row">
            <button class="avatar-btn" type="button" title="更换头像" @click="pickAvatar">
              <img v-if="displayAvatar" :src="displayAvatar" alt="头像" class="avatar-img" />
              <div v-else class="avatar-fallback">{{ avatarLetter }}</div>
              <span class="avatar-edit"><Camera :size="13" :stroke-width="2" /></span>
            </button>
            <div class="profile-fields">
              <label class="field">
                <span class="field-label">昵称</span>
                <input v-model="nickname" class="input" type="text" placeholder="填写昵称" maxlength="50" />
              </label>
              <label class="field">
                <span class="field-label">账号</span>
                <input class="input" type="text" :value="displayAccount" disabled />
              </label>
              <div v-if="profileMessage" class="profile-msg" :class="{ error: profileError }">
                {{ profileMessage }}
              </div>
            </div>
          </div>

          <!-- 个人资料页底部操作：修改密码 + 保存资料 -->
          <div class="sm-foot">
            <button class="ghost-btn" type="button" @click="openPasswordDialog">修改密码</button>
            <button class="primary-btn" type="button" :disabled="savingProfile" @click="saveProfile">
              {{ savingProfile ? '保存中…' : '保存' }}
            </button>
          </div>
        </div>

        <!-- 外观 -->
        <div v-else-if="activeTab === 'appearance'" class="sm-panel">
          <h2 class="sm-title">外观</h2>
          <p class="sm-desc">选择界面主题，或跟随系统自动切换。</p>

          <div class="sm-section">
            <div class="sm-row">
              <div>
                <div class="sm-row-title">界面主题</div>
                <div class="sm-row-desc">浅色、深色，或跟随系统。</div>
              </div>
              <div ref="wrapRef" class="appearance-wrap">
                <button class="theme-trigger" type="button" @click="menuOpen = !menuOpen">
                  <component :is="currentOption.icon" :size="16" :stroke-width="1.75" />
                  <span>{{ currentOption.label }}</span>
                  <ChevronDown :size="14" :stroke-width="1.75" class="chevron" :class="{ open: menuOpen }" />
                </button>
                <transition name="menu">
                  <div v-if="menuOpen" class="theme-menu" role="menu">
                    <button
                      v-for="opt in options"
                      :key="opt.value"
                      class="menu-item"
                      :class="{ active: mode === opt.value }"
                      role="menuitemradio"
                      :aria-checked="mode === opt.value"
                      type="button"
                      @click="choose(opt.value)"
                    >
                      <component :is="opt.icon" :size="18" :stroke-width="1.75" />
                      <span>{{ opt.label }}</span>
                      <Check v-if="mode === opt.value" :size="16" :stroke-width="2" class="check" />
                    </button>
                  </div>
                </transition>
              </div>
            </div>
          </div>
        </div>

        <!-- 模型 -->
        <div v-else-if="activeTab === 'models'" class="sm-panel">
          <h2 class="sm-title">模型</h2>
          <p class="sm-desc">添加自己的模型服务，API Key 只保存在本机。</p>

          <!-- 添加按钮单独一行靠右，避开右上角关闭按钮 -->
          <div class="models-toolbar">
            <button class="primary-btn" type="button" @click="openCreate">
              <Plus :size="15" :stroke-width="2" />
              <span>添加模型</span>
            </button>
          </div>

          <div v-if="editableModels.length === 0" class="models-empty">
            <div class="empty-icon"><Bot :size="22" :stroke-width="1.6" /></div>
            <div class="empty-title">还没有添加模型</div>
            <div class="empty-desc">点「添加模型」，选一个预设或填自己的 OpenAI 兼容地址。云端网关的官方/租户模型会自动出现在输入区模型列表，无需手动添加。</div>
          </div>
          <div v-else class="model-list">
            <div v-for="item in editableModels" :key="item.id" class="model-row">
              <div class="model-main">
                <div class="model-badge" :class="`provider-${item.provider}`">
                  <Bot :size="18" :stroke-width="1.7" />
                </div>
                <div class="model-info">
                  <div class="model-name-line">
                    <span class="model-name">{{ item.name }}</span>
                    <span v-if="item.isDefault" class="tag default-tag">默认</span>
                    <span v-if="item.supportsReasoning" class="tag">推理</span>
                    <span v-if="item.supportsTools" class="tag">工具</span>
                  </div>
                  <div class="model-meta">{{ providerPresetLabel(resolveProviderPresetId(item), item.provider) }} · {{ item.modelId }} · {{ item.baseUrl }}<template v-if="item.contextWindow"> · 上下文 {{ formatContextWindow(item.contextWindow) }}</template> · 历史预算 {{ formatMessageTokenBudget(resolveMessageTokenBudget(item.contextWindow, item.contextBudget)) }}<template v-if="item.contextCompressionMode !== 'smart'"> · {{ compressionModeLabel(item.contextCompressionMode) }}</template></div>
                  <div class="model-sub">
                    <template v-if="item.hasApiKey">Key {{ item.apiKeyHint }}</template>
                    <template v-else>未设置 API Key</template>
                    <template v-if="item.supportsReasoning"> · 默认强度 {{ effortLabel(item.defaultReasoningEffort) }}</template>
                  </div>
                </div>
              </div>
              <div class="model-actions">
                <button v-if="!item.isDefault" class="ghost-btn" type="button" @click="makeDefault(item)">设为默认</button>
                <span v-else class="default-mark"><Check :size="13" :stroke-width="2" /><span>默认</span></span>
                <button class="ghost-btn" type="button" @click="openEdit(item)">编辑</button>
                <button class="ghost-btn danger" type="button" @click="remove(item)">删除</button>
              </div>
            </div>
          </div>
          <div v-if="modelsMessage" class="inline-message" :class="{ error: modelsMessageError }">
            {{ modelsMessage }}
          </div>
        </div>

        <!-- 阶段 33/63：专家协作与路由设置（模型自主委派模式）及最近专家协作审计 -->
        <div v-else-if="activeTab === 'multi-agent'" class="sm-panel">
          <h2 class="sm-title">专家协作与路由</h2>
          <p class="sm-desc">通用助手会在提示词里看到全部可委派专家目录，由主模型自主调用委派/交接工具（对齐 OpenAI Agents SDK、Claude Code subagents、Anthropic Agent Skills 的主流做法），不再使用语义/词法召回闸门或独立路由分类器阈值。</p>
          <div class="sm-section">
            <!-- 总开关 -->
            <div class="sm-row">
              <div>
                <div class="sm-row-title">启用专家协作</div>
                <div class="sm-row-desc">关闭后主对话始终使用通用助手，不装配任何专家委派/交接工具；手动绑定的智能体永远优先</div>
              </div>
              <button
                class="general-switch"
                :class="{ on: routing.enabled }"
                type="button"
                role="switch"
                :aria-checked="routing.enabled"
                aria-label="启用专家协作"
                @click="routing.enabled = !routing.enabled"
              >
                <span class="general-switch-dot" />
              </button>
            </div>
            <!-- 运行模式 -->
            <div class="sm-row">
              <div>
                <div class="sm-row-title">协作模式</div>
                <div class="sm-row-desc">专家优先：主模型看专家目录自主委派，业务任务本轮完成并回答；仅委派：禁止会话切换；手动：不自动委派</div>
              </div>
              <select v-model="routing.mode" class="general-select" aria-label="专家协作模式">
                <option value="smart">专家优先（模型自主委派，推荐）</option>
                <option value="delegate_only">仅委派（不切换会话）</option>
                <option value="manual">手动选择（不自动委派）</option>
              </select>
            </div>
            <p class="sm-row-desc">通用助手的系统提示词、绑定模型、温度、专家优先开关、MCP/Skill 白名单与工具权限包，请到「智能体」页顶部「通用助手」面板配置（与主进程使用同一份配置）。</p>
            <!-- 专家协作安全限额折叠 -->
            <details class="routing-advanced">
              <summary>协作限额与超时</summary>
              <div class="routing-advanced-grid">
                <label class="routing-field">
                  <span>提示词内联专家数上限</span>
                  <input v-model.number="routing.inlineCardLimit" class="input" type="number" min="1" max="30" />
                </label>
                <label class="routing-field">
                  <span>单轮最多委派次数</span>
                  <input v-model.number="routing.maxDelegationsPerTurn" class="input" type="number" min="1" max="12" />
                </label>
                <label class="routing-field">
                  <span>并行委派并发上限</span>
                  <input v-model.number="routing.maxParallelDelegations" class="input" type="number" min="1" max="6" />
                </label>
                <label class="routing-field">
                  <span>最大委派深度</span>
                  <input v-model.number="routing.maxDelegationDepth" class="input" type="number" min="1" max="3" />
                </label>
                <label class="routing-field">
                  <span>专家无进展超时（毫秒）</span>
                  <input v-model.number="routing.delegationIdleTimeoutMs" class="input" type="number" min="30000" max="1800000" step="1000" />
                </label>
                <label class="routing-field">
                  <span>专家单次最长时长（毫秒）</span>
                  <input v-model.number="routing.delegationMaxDurationMs" class="input" type="number" min="300000" max="43200000" step="60000" />
                </label>
              </div>
            </details>
          </div>
          <div class="sm-foot">
            <button class="primary-btn" type="button" :disabled="routingSaving" @click="saveRoutingSettings">
              {{ routingSaving ? '保存中…' : '保存路由设置' }}
            </button>
            <button class="ghost-btn" type="button" :disabled="auditLoading" @click="loadRoutingAudit">
              {{ auditLoading ? '刷新中…' : '刷新路由记录' }}
            </button>
          </div>
          <div v-if="routingMessage" class="inline-message" :class="{ error: routingMessageError }">
            {{ routingMessage }}
          </div>
          <!-- 最近路由与委派审计 -->
          <div class="sm-section routing-audit">
            <div class="sm-row-title">最近路由记录</div>
            <div v-if="auditDecisions.length === 0" class="sm-row-desc">暂无路由记录，发一条主对话消息后会自动记录。</div>
            <div v-for="item in auditDecisions" :key="item.id" class="routing-log-row">
              <span class="routing-log-tag">{{ routeDecisionLabel(item.decision) }}</span>
              <span class="routing-log-main" :title="item.reason">{{ item.agentId || '通用助手' }} · {{ item.reason || '无说明' }}</span>
              <span class="routing-log-meta">{{ item.routerKind }} · {{ formatRoutingTime(item.createdAt) }}</span>
            </div>
          </div>
          <div v-if="auditDelegations.length > 0" class="sm-section routing-audit">
            <div class="sm-row-title">最近专家委派</div>
            <div v-for="item in auditDelegations" :key="item.id" class="routing-log-row">
              <span class="routing-log-tag">{{ delegationStatusLabel(item.status) }}</span>
              <span class="routing-log-main" :title="item.task">{{ item.agentName || item.agentId }} · {{ item.task }}</span>
              <span class="routing-log-meta">{{ formatRoutingTime(item.startedAt) }}</span>
            </div>
          </div>
        </div>

        <!-- 通用 -->
        <div v-else-if="activeTab === 'general'" class="sm-panel">
          <h2 class="sm-title">通用</h2>
          <p class="sm-desc">语言、启动行为和新对话默认模型。</p>
          <div class="sm-section">
            <!-- 语言：当前只有简体中文，不展示不可用的假切换 -->
            <div class="sm-row">
              <div>
                <div class="sm-row-title">语言设置</div>
                <div class="sm-row-desc">当前版本仅支持简体中文</div>
              </div>
              <span class="tag">中文（简体）</span>
            </div>
            <!-- 开机自动启动：写入 Electron 系统登录项 -->
            <div class="sm-row">
              <div>
                <div class="sm-row-title">开机自动启动</div>
                <div class="sm-row-desc">登录系统后自动启动云栖</div>
              </div>
              <button
                class="general-switch"
                :class="{ on: autoLaunch }"
                type="button"
                role="switch"
                :aria-checked="autoLaunch"
                :aria-label="autoLaunch ? '关闭开机自动启动' : '开启开机自动启动'"
                :disabled="autoLaunchLoading"
                @click="toggleAutoLaunch"
              >
                <span class="general-switch-dot" />
              </button>
            </div>
            <!-- 新对话默认模型：与模型页默认模型、聊天页当前模型共用同一份状态 -->
            <div class="sm-row">
              <div>
                <div class="sm-row-title">新对话默认模型</div>
                <div class="sm-row-desc">发起新对话时默认选用的模型</div>
              </div>
              <select
                class="general-select"
                :value="defaultModel?.id ?? ''"
                :disabled="editableModels.length === 0 || defaultModelSaving"
                aria-label="新对话默认模型"
                @change="chooseDefaultModel"
              >
                <option v-if="editableModels.length === 0" value="">暂无模型</option>
                <option v-for="item in editableModels" :key="item.id" :value="item.id">{{ item.name }}</option>
              </select>
            </div>
          </div>
          <div v-if="generalMessage" class="inline-message" :class="{ error: generalMessageError }">
            {{ generalMessage }}
          </div>
        </div>

        <!-- 插件与技能：与左侧导航「插件与技能」页共用同一个管理组件和数据源 -->
        <div v-else-if="activeTab === 'plugins'" class="sm-panel">
          <h2 class="sm-title">插件与技能</h2>
          <p class="sm-desc">管理 MCP 服务器与 Skill 包，与左侧导航「插件与技能」页使用同一份配置。</p>
          <PluginSkillManager embedded />
        </div>

        <!-- 长期记忆（阶段 7）：查看、新增、删除、清空当前账号长期记忆 -->
        <div v-else-if="activeTab === 'memory'" class="sm-panel">
          <h2 class="sm-title">长期记忆</h2>
          <p class="sm-desc">管理跨会话记住的用户偏好与事实，与聊天上下文注入共用同一份数据。</p>
          <MemoryManager />
        </div>

        <!-- 权限规则（阶段 7）：管理工具级始终允许/始终拒绝规则 -->
        <div v-else-if="activeTab === 'permission-rules'" class="sm-panel">
          <h2 class="sm-title">权限规则</h2>
          <p class="sm-desc">管理工具级细粒度权限规则，与聊天时「始终允许此工具」共用同一份数据。</p>
          <PermissionRulesManager />
        </div>

        <!-- 生命周期 Hooks（阶段 16C）：用户配置与插件声明的节点钩子 -->
        <div v-else-if="activeTab === 'hooks'" class="sm-panel">
          <h2 class="sm-title">生命周期 Hooks</h2>
          <p class="sm-desc">在工具调用、收尾、上下文压缩与子 Agent 节点执行可配置脚本，支持阻断、改参、上下文注入与审计。</p>
          <HooksManager />
        </div>

        <!-- 组织管理（阶段 21G）：仅平台管理员可见 -->
        <div v-else-if="activeTab === 'org'" class="sm-panel">
          <h2 class="sm-title">组织管理</h2>
          <p class="sm-desc">平台层客户与账号管理：开通银行客户租户、停用/恢复客户、维护平台内部管理员与开发者账号。</p>
          <OrgManager />
        </div>

        <!-- 阶段 27：平台运营（Token 发放 + 官方公告），按权限展示分区 -->
        <div v-else-if="activeTab === 'platform-ops'" class="sm-panel">
          <h2 class="sm-title">平台运营</h2>
          <p class="sm-desc">给全平台、指定租户或单个用户追加发放试用 Token，并发布信息中心可见的官方公告。</p>
          <PlatformOpsManager />
        </div>

        <!-- 关于（阶段 30：真实版本号 + 自助更新状态机） -->
        <div v-else class="sm-panel">
          <h2 class="sm-title">关于</h2>
          <p class="sm-desc">版本信息与更新。</p>
          <div class="sm-section">
            <!-- 当前版本：取自 Electron app.getVersion，与安装包版本单一事实来源 -->
            <div class="sm-row">
              <div>
                <div class="sm-row-title">当前版本</div>
                <div class="sm-row-desc">云栖桌面端</div>
              </div>
              <span class="tag">v{{ updaterVersion }}</span>
            </div>
            <!-- 检查更新：覆盖检查中 / 已是最新 / 下载中 / 已下载 / 失败全部状态 -->
            <div class="sm-row">
              <div class="sm-row-main">
                <div class="sm-row-title">检查更新</div>
                <div class="sm-row-desc">{{ updateStatusText }}</div>
                <!-- 下载进度条：仅下载阶段展示 -->
                <div v-if="updaterState?.phase === 'downloading'" class="update-progress">
                  <div class="update-progress-bar" :style="{ width: `${clampPercent(updaterState?.percent)}%` }"></div>
                </div>
                <!-- 新版本更新说明：发现新版本或已下载后展示 -->
                <pre v-if="updateReleaseNotes" class="update-notes">{{ updateReleaseNotes }}</pre>
                <!-- 立即重启被拒绝等操作反馈 -->
                <div v-if="updateActionMessage" class="inline-message error">{{ updateActionMessage }}</div>
              </div>
              <div class="update-actions">
                <!-- 已下载完成：提供立即重启安装入口 -->
                <button
                  v-if="updaterState?.phase === 'downloaded'"
                  class="primary-btn update-btn"
                  type="button"
                  :disabled="updaterStore.installing"
                  @click="handleRestartToUpdate"
                >
                  {{ updaterStore.installing ? '正在重启…' : '立即重启更新' }}
                </button>
                <!-- 其他状态：手动检查更新 -->
                <button
                  v-else
                  class="ghost-btn update-btn"
                  type="button"
                  :disabled="!canCheckUpdate"
                  @click="handleCheckUpdate"
                >
                  {{ updateChecking ? '检查中…' : '检查更新' }}
                </button>
              </div>
            </div>
            <!-- 后台自动检查更新开关：偏好持久化在主进程 userData/updater-prefs.json -->
            <div class="sm-row">
              <div>
                <div class="sm-row-title">自动检查更新</div>
                <div class="sm-row-desc">启动后与后台定时检查新版本并下载，退出应用时自动安装</div>
              </div>
              <button
                class="general-switch"
                :class="{ on: Boolean(updaterState?.autoCheck) }"
                type="button"
                role="switch"
                :aria-checked="Boolean(updaterState?.autoCheck)"
                :aria-label="updaterState?.autoCheck ? '关闭自动检查更新' : '开启自动检查更新'"
                :disabled="!updaterState?.packaged || autoCheckSaving"
                @click="toggleAutoCheck"
              >
                <span class="general-switch-dot" />
              </button>
            </div>
            <!-- 阶段 70：运行日志——本地日志目录与诊断包导出入口，供用户与技术支持排查问题 -->
            <div class="sm-row">
              <div class="sm-row-main">
                <div class="sm-row-title">运行日志</div>
                <div class="sm-row-desc">主进程与界面异常日志写入本地日志目录，单份约 1MB 自动轮转，最多保留 5 份；「导出诊断包」会打包运行环境与全部保留日志，可发给技术支持排查。</div>
                <!-- 日志目录真实路径：来自主进程 app.getPath('logs')，不写死 -->
                <div v-if="logDirPath" class="log-dir-path" title="本地日志目录">{{ logDirPath }}</div>
                <!-- 打开目录 / 导出结果的操作反馈 -->
                <div v-if="logActionMessage" class="inline-message" :class="{ error: logActionError }">{{ logActionMessage }}</div>
              </div>
              <div class="update-actions">
                <button
                  class="ghost-btn update-btn"
                  type="button"
                  :disabled="logBusy"
                  @click="handleOpenLogDir"
                >
                  打开日志目录
                </button>
                <button
                  class="ghost-btn update-btn"
                  type="button"
                  :disabled="logBusy"
                  @click="handleExportLogBundle"
                >
                  {{ logBusy ? '处理中…' : '导出诊断包' }}
                </button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- 右上角关闭按钮 -->
      <button class="sm-close" type="button" title="关闭" @click="emit('close')">
        <X :size="18" :stroke-width="1.8" />
      </button>
    </div>

    <!-- 阶段 28：修改密码弹窗：浮在设置弹窗之上 -->
    <div v-if="passwordDialogOpen" class="modal-mask editor-mask" @mousedown.self="closePasswordDialog">
      <div class="modal password-modal" role="dialog" aria-modal="true" aria-label="修改密码">
        <!-- 弹窗标题区 -->
        <header class="modal-head">
          <div>
            <h2>修改密码</h2>
            <p>修改后当前设备保持登录，其他设备会自动退出登录。</p>
          </div>
          <button type="button" class="modal-close" title="关闭" @click="closePasswordDialog">
            <X :size="18" :stroke-width="1.8" />
          </button>
        </header>
        <!-- 弹窗表单区 -->
        <div class="modal-body">
          <!-- 当前密码 -->
          <label class="field">
            <span class="field-label">当前密码</span>
            <input
              v-model="oldPassword"
              class="input"
              type="password"
              placeholder="请输入当前密码"
              autocomplete="current-password"
            />
          </label>
          <!-- 新密码 -->
          <label class="field">
            <span class="field-label">新密码</span>
            <input
              v-model="newPassword"
              class="input"
              type="password"
              :placeholder="PASSWORD_MIN_LENGTH_TEXT"
              autocomplete="new-password"
            />
          </label>
          <!-- 确认新密码 -->
          <label class="field">
            <span class="field-label">确认新密码</span>
            <input
              v-model="confirmPassword"
              class="input"
              type="password"
              placeholder="再次输入新密码"
              autocomplete="new-password"
            />
          </label>
          <!-- 修改结果提示 -->
          <div v-if="passwordMessage" class="profile-msg" :class="{ error: passwordError }">
            {{ passwordMessage }}
          </div>
        </div>
        <!-- 弹窗底部按钮 -->
        <footer class="modal-foot password-foot">
          <button type="button" class="ghost-btn" :disabled="changingPassword" @click="closePasswordDialog">取消</button>
          <button type="button" class="primary-btn" :disabled="changingPassword" @click="changePassword">
            {{ changingPassword ? '修改中…' : '确认修改' }}
          </button>
        </footer>
      </div>
    </div>

    <!-- 模型编辑弹窗：浮在设置弹窗之上 -->
    <div v-if="editorOpen" class="modal-mask editor-mask" @mousedown.self="closeEditor">
      <div class="modal" role="dialog" aria-modal="true" aria-label="模型配置">
        <header class="modal-head">
          <div>
            <h2>{{ editingId ? '编辑模型' : '添加模型' }}</h2>
            <p>先选提供商预设，会自动填 Base URL；也可以选「自定义 OpenAI 兼容接口」接公司网关。</p>
          </div>
          <button type="button" class="modal-close" title="关闭" @click="closeEditor">
            <X :size="18" :stroke-width="1.8" />
          </button>
        </header>

        <div class="modal-body">
          <label class="field">
            <span class="field-label">提供商</span>
            <select v-model="form.presetId" class="input select" @change="onPresetChange">
              <option v-for="preset in PROVIDER_PRESETS" :key="preset.id" :value="preset.id">
                {{ preset.label }}
              </option>
            </select>
            <span class="field-hint">{{ activePreset.note }}</span>
          </label>

          <div class="field-grid">
            <label class="field">
              <span class="field-label">显示名称</span>
              <input v-model="form.name" class="input" type="text" placeholder="例如：DeepSeek 对话" />
            </label>
            <label class="field">
              <span class="field-label">模型 ID</span>
              <input v-model="form.modelId" class="input" type="text" :placeholder="activePreset.modelPlaceholder" spellcheck="false" />
            </label>
          </div>

          <label class="field">
            <span class="field-label">API Base URL</span>
            <input v-model="form.baseUrl" class="input" type="text" placeholder="https://api.example.com/v1" spellcheck="false" />
            <span class="field-hint">填 API 根地址，不要填到 /chat/completions；末尾斜杠会自动去掉。</span>
          </label>

          <label class="field">
            <span class="field-label">
              API Key
              <span class="optional">{{ activePreset.provider === 'cloud-gateway' ? '无需填写' : activePreset.requiresKey ? '必填' : '本地模型可留空' }}</span>
            </span>
            <div class="secret-input">
              <input
                v-model="form.apiKey"
                class="input secret-field"
                :type="showKey ? 'text' : 'password'"
                :placeholder="editingId && editingHasKey ? `已保存 ${editingKeyHint}，留空不修改` : '粘贴 API Key'"
                autocomplete="off"
                spellcheck="false"
              />
              <button type="button" class="secret-toggle" :title="showKey ? '隐藏' : '显示'" @click="showKey = !showKey">
                <EyeOff v-if="showKey" :size="16" :stroke-width="1.8" />
                <Eye v-else :size="16" :stroke-width="1.8" />
              </button>
            </div>
            <span v-if="editingId && editingHasKey" class="field-hint">
              已保存 Key：{{ editingKeyHint }}。不填会保留原 Key，只有重新填写才会覆盖。
            </span>
          </label>

          <div class="field">
            <span class="field-label">从服务获取模型列表</span>
            <div class="remote-row">
              <button type="button" class="ghost-btn remote-btn" :disabled="remoteLoading || !form.baseUrl" @click="fetchRemoteModels()">
                {{ remoteLoading ? '获取中…' : '获取模型列表' }}
              </button>
              <span v-if="remoteMessage" class="remote-msg" :class="{ error: remoteMessageError }">{{ remoteMessage }}</span>
            </div>
            <select v-if="remoteModels.length > 0" v-model="selectedRemoteId" class="input select" @change="selectRemoteModel">
              <option value="" disabled>选择一个模型自动填入</option>
              <option v-for="model in remoteModels" :key="model.id" :value="model.id">
                {{ model.name }} · {{ model.id }}{{ model.contextWindow ? ` · ${model.contextWindow} 上下文` : '' }}
              </option>
            </select>
            <span class="field-hint">{{ activePreset.provider === 'cloud-gateway' ? '直接点「获取模型列表」，使用当前登录账号的云端模型；对话由云端网关按平台额度计量。' : '先填 Base URL 和 API Key，再点获取；选择后会自动填模型 ID、推理档位，上下文窗口自动识别。' }}</span>
          </div>

          <!-- 上下文与压缩（阶段 13 补强八）：窗口自动识别为主，历史预算与压缩方式可配置 -->
          <div class="field">
            <span class="field-label">上下文与压缩</span>
            <div v-if="detectedContextWindow != null" class="context-detected">
              模型窗口：{{ formatContextWindow(detectedContextWindow) }}（{{ detectedContextWindow.toLocaleString('zh-CN') }} tokens）
              <span class="context-budget">· 生效历史预算：{{ formatMessageTokenBudget(detectedMessageBudget) }}</span>
            </div>
            <div v-else class="context-detected muted">暂未识别模型窗口，将使用默认 {{ formatMessageTokenBudget(detectedMessageBudget) }} 历史预算</div>
            <div v-if="budgetClamped" class="context-clamped">
              自定义预算超过当前模型的安全上限，已自动收敛为 {{ formatMessageTokenBudget(detectedMessageBudget) }}。
            </div>
            <div class="field-grid context-controls">
              <label class="field">
                <span class="field-label small">历史消息预算</span>
                <select v-model="form.budgetPreset" class="input select">
                  <option v-for="preset in CONTEXT_BUDGET_PRESETS" :key="preset.id" :value="preset.id">
                    {{ preset.label }}
                  </option>
                </select>
              </label>
              <label class="field">
                <span class="field-label small">历史超限时压缩方式</span>
                <select v-model="form.compressionMode" class="input select">
                  <option v-for="option in COMPRESSION_MODE_OPTIONS" :key="option.value" :value="option.value">
                    {{ option.label }}
                  </option>
                </select>
              </label>
            </div>
            <label v-if="form.budgetPreset === 'custom'" class="field context-custom-budget">
              <span class="field-label small">自定义历史预算（tokens）</span>
              <input
                v-model="form.customBudgetInput"
                class="input"
                type="number"
                min="4000"
                :max="MAX_MESSAGE_TOKEN_BUDGET"
                step="1000"
                placeholder="例如 90000，留空按自动推导"
              />
            </label>
            <span class="field-hint">
              {{ compressionModeDescription }}
              历史消息达到预算 80% 时触发压缩。自动预算对齐主流智能体：128K 窗口约 96K、256K 约 200K、1M 约 320K。上下文窗口默认读取 /models 接口或按主流模型型号自动识别。
            </span>
            <details class="context-advanced">
              <summary>高级：手动校正模型上下文窗口</summary>
              <label class="field">
                <span class="field-label small">手动窗口（tokens）</span>
                <input
                  v-model="form.overrideWindowInput"
                  class="input"
                  type="number"
                  min="1000"
                  step="1000"
                  placeholder="留空自动识别；中转站虚标时再填写，例如 128000"
                />
              </label>
              <span class="field-hint">只在接口返回值或自动识别明显不准确时填写；清空后恢复自动识别。</span>
            </details>
          </div>

          <div class="field">
            <span class="field-label">默认推理强度</span>
            <ReasoningEffortSlider v-model="form.defaultReasoningEffort" :disabled="!form.supportsReasoning" />
          </div>

          <!-- 阶段 41：模型单价（可选），中转站只返回 token，悬停提示里按此处单价估算参考费用 -->
          <div v-if="activePreset.provider !== 'cloud-gateway'" class="field">
            <span class="field-label">模型单价 <span class="optional">可选，仅用于悬停预估费用</span></span>
            <div class="field-grid">
              <label class="field">
                <span class="field-label small">输入单价（每百万 tokens）</span>
                <input v-model="form.inputPrice" class="input" type="number" min="0" step="0.01" placeholder="例如 2" />
              </label>
              <label class="field">
                <span class="field-label small">输出单价（每百万 tokens）</span>
                <input v-model="form.outputPrice" class="input" type="number" min="0" step="0.01" placeholder="例如 8" />
              </label>
            </div>
            <label class="field">
              <span class="field-label small">单价币种</span>
              <select v-model="form.priceCurrency" class="input select">
                <option value="CNY">人民币（¥）</option>
                <option value="USD">美元（$）</option>
              </select>
            </label>
            <span class="field-hint">中转站只返回 token 用量、不返回金额；填写单价后，聊天底部悬停会多一行“预估费用”说明，仅作参考，不参与扣费与额度。云端官方网关按接口返回的真实费用结算，无需填写。</span>
          </div>

          <div class="toggle-row">
            <label class="toggle-item">
              <input v-model="form.supportsTools" type="checkbox" />
              <span>支持工具调用（MCP 工具依赖这项）</span>
            </label>
            <label class="toggle-item">
              <input v-model="form.supportsReasoning" type="checkbox" />
              <span>支持推理强度</span>
            </label>
          </div>

          <div v-if="testResult" class="test-result" :class="testResult.ok ? 'ok' : 'error'">{{ testResult.message }}</div>
          <div v-if="formError" class="form-error">{{ formError }}</div>
        </div>

        <footer class="modal-foot">
          <button type="button" class="ghost-btn test-btn" :disabled="testing || saving" @click="runTest">
            {{ testing ? '测试中…' : '测试连接' }}
          </button>
          <div class="foot-right">
            <button type="button" class="ghost-btn" @click="closeEditor">取消</button>
            <button type="button" class="primary-btn" :disabled="saving || testing" @click="submit">
              {{ saving ? '保存中…' : '保存' }}
            </button>
          </div>
        </footer>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
// 全局自定义确认弹窗
import { askConfirm } from '../../composables/confirm'
import {
  Building2,
  Monitor,
  Sun,
  Moon,
  ChevronDown,
  Check,
  Plus,
  X,
  Eye,
  EyeOff,
  Bot,
  Camera,
  UserRound,
  Palette,
  SlidersHorizontal,
  Puzzle,
  Brain,
  ShieldCheck,
  Webhook,
  GitBranch,
  Info
} from 'lucide-vue-next'
import { PROVIDER_PRESETS, REASONING_LEVELS, providerPresetLabel, reasoningLevelToEffort, resolveProviderPresetId } from '@shared/models'
// 上下文窗口自动识别、历史预算预设与压缩策略：与主进程、运行时共用同一份规则
import {
  CONTEXT_BUDGET_PRESETS,
  MAX_MESSAGE_TOKEN_BUDGET,
  formatContextWindow,
  formatMessageTokenBudget,
  normalizeContextCompressionMode,
  resolveContextWindow,
  resolveMaxMessageTokenBudget,
  resolveMessageTokenBudget
} from '@shared/model-context'
import type { ContextBudgetPresetId, ContextCompressionMode } from '@shared/model-context'
import type {
  ModelProfileInput,
  ModelProfileView,
  ModelTestResult,
  ProviderKind,
  ReasoningEffort,
  RemoteModelInfo,
  TokenPriceCurrency
} from '@shared/models'
import { useTheme } from '../../composables/useTheme'
import type { ThemeMode } from '../../composables/useTheme'
import { useModels } from '../../composables/useModels'
import ReasoningEffortSlider from '../common/ReasoningEffortSlider.vue'
// 插件与技能管理组件：与左侧导航「插件与技能」页共用同一份数据源
import PluginSkillManager from '../plugins/PluginSkillManager.vue'
// 长期记忆管理组件（阶段 7）
import MemoryManager from './MemoryManager.vue'
// 细粒度权限规则管理组件（阶段 7）
import PermissionRulesManager from './PermissionRulesManager.vue'
// 生命周期 Hooks 管理组件（阶段 16C）
import HooksManager from './HooksManager.vue'
// 组织管理组件（阶段 21G）：平台管理员视角的客户管理与平台账号
import OrgManager from './OrgManager.vue'
// 阶段 28：平台运营组件（Token 发放 + 官方公告）
import PlatformOpsManager from './PlatformOpsManager.vue'
// 阶段 28：统一密码规则（最小长度与提示文案），与云端 password_min_length 保持一致
import { PASSWORD_MIN_LENGTH_TEXT, isPasswordLongEnough, passwordTooShortMessage } from '@shared/password-policy'
import { desktopApi } from '../../api'
import { useAuthStore } from '../../stores/auth'
// 阶段 30：桌面端更新状态仓库（与 App 根组件、全局通知共用同一份数据）
import { useUpdaterStore } from '../../stores/updater'
// 阶段 30：更新进度与大小格式化纯函数（与主进程共用同一套规则）
import { clampPercent, formatBytes } from '@shared/updater'
// 阶段 33：多智能体路由共享默认值与设置类型
import { MULTI_AGENT_DEFAULTS, type MultiAgentSettings } from '@shared/multi-agent-config'
// 阶段 33：路由审计视图类型
import type { AgentDelegationView, AgentRouteDecisionView } from '@shared/models'

// 向父组件抛关闭事件
const emit = defineEmits<{ (e: 'close'): void }>()
// 父组件可指定打开时落在哪个分类，例如从聊天页「管理模型」进来时落在模型
const props = defineProps<{ initialTab?: string }>()

// 主题状态
const { mode, setMode } = useTheme()
// 模型共享状态（含当前默认模型与设置当前模型方法）
const { models, editableModels, defaultModel, loadModels, saveModel, removeModel, setDefaultModel, testModel, listRemoteModels, setActiveModelId } = useModels()
// 认证状态，改昵称后同步侧栏
const auth = useAuthStore()

// 左侧分类
const tabs = [
  { id: 'profile', label: '个人资料', icon: UserRound },
  { id: 'general', label: '通用', icon: SlidersHorizontal },
  { id: 'appearance', label: '外观', icon: Palette },
  { id: 'models', label: '模型', icon: Bot },
  // 阶段 33：多智能体路由设置与审计
  { id: 'multi-agent', label: '专家协作与路由', icon: GitBranch },
  { id: 'plugins', label: '插件与技能', icon: Puzzle },
  { id: 'memory', label: '长期记忆', icon: Brain },
  { id: 'permission-rules', label: '权限规则', icon: ShieldCheck },
  { id: 'hooks', label: '生命周期 Hooks', icon: Webhook },
  { id: 'about', label: '关于', icon: Info }
]
// 阶段 21G：平台层权限点前缀，拥有任一权限才显示「组织管理」入口（界面门控，接口仍强校验）
const PLATFORM_PERMISSION_PREFIX = 'platform.'
// 阶段 33：可见分类——除末尾「关于」外都可能插入平台管理入口，保持顺序不写死下标
const visibleTabs = computed(() => {
  // 当前会话权限点列表
  const permissions = auth.permissions || []
  // 阶段 27：拥有 Token 发放或公告管理权限才显示「平台运营」
  const hasPlatformOps = permissions.includes('platform.token.grant') || permissions.includes('platform.announcement.manage')
  // 除最后一个「关于」外的所有普通分类
  const middleTabs = tabs.slice(0, tabs.length - 1)
  // 有平台权限时插入组织管理
  if (permissions.some((code) => code.startsWith(PLATFORM_PERMISSION_PREFIX))) {
    middleTabs.push({ id: 'org', label: '组织管理', icon: Building2 })
  }
  // 有运营权限时插入平台运营入口
  if (hasPlatformOps) {
    middleTabs.push({ id: 'platform-ops', label: '平台运营', icon: ShieldCheck })
  }
  // 「关于」始终放最后
  return [...middleTabs, tabs[tabs.length - 1]]
})
// 当前选中的分类，默认个人资料
const activeTab = ref('profile')

// 通用页：开机自启开关与提示状态
const autoLaunch = ref(false)
// 开机自启请求进行中，避免重复点击
const autoLaunchLoading = ref(false)
// 新对话默认模型保存中
const defaultModelSaving = ref(false)
// 通用页操作结果提示
const generalMessage = ref('')
// 通用页提示是否为错误样式
const generalMessageError = ref(false)

// 阶段 33：智能体路由设置（初始值与主进程共享同一份默认配置）
const routing = reactive<MultiAgentSettings>({ ...MULTI_AGENT_DEFAULTS })
// 路由设置是否已从主进程加载
const routingLoaded = ref(false)
// 路由设置保存中
const routingSaving = ref(false)
// 路由设置操作提示
const routingMessage = ref('')
// 路由提示是否为错误样式
const routingMessageError = ref(false)
// 路由审计加载中
const auditLoading = ref(false)
// 最近路由决策记录
const auditDecisions = ref<AgentRouteDecisionView[]>([])
// 最近专家委派记录
const auditDelegations = ref<AgentDelegationView[]>([])

/** 阶段 33：读取当前账号路由设置（只加载一次，保存后以主进程返回为准）。 */
async function loadRoutingSettings(): Promise<void> {
  // 已加载过不重复请求
  if (routingLoaded.value) return
  try {
    // 调主进程读取
    const result = await window.api.multiagent.getSettings()
    // 成功且返回设置时合并到本地表单
    if (result?.ok && result.settings) {
      Object.assign(routing, result.settings)
      routingLoaded.value = true
    } else if (result?.message) {
      routingMessage.value = result.message
      routingMessageError.value = true
    }
  } catch (error) {
    // 异常转可读提示
    routingMessage.value = error instanceof Error ? error.message : '读取智能体路由设置失败'
    routingMessageError.value = true
  }
}

/** 阶段 33：保存路由设置（主进程归一化后返回最终生效配置）。 */
async function saveRoutingSettings(): Promise<void> {
  // 防重复点击
  if (routingSaving.value) return
  routingSaving.value = true
  routingMessage.value = ''
  routingMessageError.value = false
  try {
    // 提交完整设置作为补丁，主进程会做范围归一化
    const result = await window.api.multiagent.updateSettings({ patch: { ...routing } })
    // 保存失败展示原因
    if (!result?.ok || !result.settings) {
      routingMessage.value = result?.message || '保存智能体路由设置失败'
      routingMessageError.value = true
      return
    }
    // 用主进程返回的归一化结果覆盖表单，避免界面值与实际生效值不一致
    Object.assign(routing, result.settings)
    routingMessage.value = '路由设置已保存并立即生效'
  } catch (error) {
    routingMessage.value = error instanceof Error ? error.message : '保存智能体路由设置失败'
    routingMessageError.value = true
  } finally {
    routingSaving.value = false
  }
}

/** 阶段 33：读取最近路由决策与专家委派记录。 */
async function loadRoutingAudit(): Promise<void> {
  // 防重复请求
  if (auditLoading.value) return
  auditLoading.value = true
  try {
    // 读取最近 30 条记录
    const result = await window.api.multiagent.audit({ limit: 30 })
    // 成功时更新列表
    if (result?.ok) {
      auditDecisions.value = result.decisions ?? []
      auditDelegations.value = result.delegations ?? []
    }
  } catch {
    // 读取失败保持原列表
  } finally {
    auditLoading.value = false
  }
}

/** 阶段 33：路由决策中文标签。 */
function routeDecisionLabel(decision: string): string {
  // 枚举映射
  const map: Record<string, string> = {
    explicit: '显式绑定',
    general: '通用助手',
    handoff: '自动接管',
    delegate: '专家委派',
    fallback: '降级兜底',
    correction: '纠错解绑'
  }
  return map[decision] ?? decision
}

/** 阶段 33：委派状态中文标签。 */
function delegationStatusLabel(status: string): string {
  // 枚举映射
  const map: Record<string, string> = {
    running: '协作中',
    completed: '已完成',
    failed: '失败',
    timeout: '超时',
    cancelled: '已取消',
    interrupted: '已中断'
  }
  return map[status] ?? status
}

/** 阶段 33：ISO 时间转本地短时间展示。 */
function formatRoutingTime(value: string): string {
  // 无效时间原样返回
  if (!value) return ''
  // 毫秒时间戳
  const time = Date.parse(value)
  // 解析失败原样返回
  if (!Number.isFinite(time)) return value
  // 月-日 时:分
  return new Date(time).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  })
}

// 阶段 30：桌面端更新状态（与 App 根组件、全局通知共用同一份 Pinia 状态）
const updaterStore = useUpdaterStore()
// 当前更新状态快照（可能尚未加载完成）
const updaterState = computed(() => updaterStore.state)
// 当前安装版本号：来自主进程 app.getVersion，未加载完成前用省略号占位，不写死版本
const updaterVersion = computed(() => updaterState.value?.currentVersion || '…')
// 是否正在检查更新（主进程阶段或请求进行中都算）
const updateChecking = computed(() => updaterStore.checking || updaterState.value?.phase === 'checking')
// 是否允许点击「检查更新」：开发模式、检查中、下载中、已下载就绪时禁用
const canCheckUpdate = computed(() => {
  // 取当前状态
  const state = updaterState.value
  // 状态未就绪或开发模式不允许检查
  if (!state || !state.packaged) return false
  // 检查中、下载中、已下载就绪时都禁用按钮
  return !updateChecking.value && state.phase !== 'downloading' && state.phase !== 'downloaded'
})
// 自动检查开关请求进行中，防止连点
const autoCheckSaving = ref(false)
// 立即重启相关操作反馈（例如有任务在跑被拒绝的原因）
const updateActionMessage = ref('')

/** 检查更新时间：把时间戳格式化为本地时:分。 */
function formatCheckedTime(timestamp: number): string {
  // 只展示小时与分钟，避免在设置行里过于冗长
  return new Date(timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}

// 更新状态说明文案：覆盖全部阶段
const updateStatusText = computed(() => {
  // 读取当前状态
  const state = updaterState.value
  // 尚未加载完成
  if (!state) return '正在读取更新状态…'
  // 按阶段生成人话说明
  switch (state.phase) {
    // 开发模式不支持
    case 'unsupported':
      return '当前为开发模式，不检查更新；打包安装后生效'
    // 检查中
    case 'checking':
      return '正在检查更新…'
    // 已是最新版本
    case 'not-available':
      return state.checkedAt ? `当前已是最新版本 · ${formatCheckedTime(state.checkedAt)} 已检查` : '当前已是最新版本'
    // 下载中：带百分比、已下载/总大小与速度
    case 'downloading': {
      // 进度百分比
      const percent = clampPercent(state.percent)
      // 下载速度文字
      const speed = state.bytesPerSecond ? ` · ${formatBytes(state.bytesPerSecond)}/s` : ''
      // 汇总展示
      return `发现新版本 v${state.latestVersion ?? ''}，正在下载 ${percent}%（${formatBytes(state.transferredBytes)} / ${formatBytes(state.totalBytes)}${speed}）`
    }
    // 已下载就绪
    case 'downloaded':
      return `新版本 v${state.latestVersion ?? ''} 已下载完成，重启应用即可生效；稍后正常退出应用也会自动安装`
    // 出错：展示已经翻译过的可读原因
    case 'error':
      return `检查更新失败：${state.errorMessage || '请稍后重试'}`
    // 未检查 / 空闲
    default:
      return state.autoCheck ? '启动后会在后台自动检查更新，也可以立即手动检查' : '自动检查已关闭，可手动检查更新'
  }
})

// 新版本说明：只在新版本发现或已下载阶段展示
const updateReleaseNotes = computed(() => {
  // 读取当前状态
  const state = updaterState.value
  // 仅在下载中或已下载阶段展示
  if (!state || (state.phase !== 'downloading' && state.phase !== 'downloaded')) return ''
  // 返回更新说明正文
  return state.releaseNotes || ''
})

// 阶段切换时清空上一次操作反馈，避免旧提示残留
watch(
  () => updaterState.value?.phase,
  () => {
    // 清空反馈文案
    updateActionMessage.value = ''
  }
)

/** 手动检查更新（关于页按钮）。 */
async function handleCheckUpdate(): Promise<void> {
  // 清空上一次操作反馈
  updateActionMessage.value = ''
  // 调共享仓库检查（发现新版本会自动下载）
  await updaterStore.check()
}

/** 立即重启并安装已下载的新版本。 */
async function handleRestartToUpdate(): Promise<void> {
  // 清空上一次操作反馈
  updateActionMessage.value = ''
  // 记录新版本号用于确认文案
  const version = updaterState.value?.latestVersion ?? ''
  // 二次确认，避免误触打断当前工作
  const confirmed = await askConfirm({
    title: '立即重启并更新？',
    message: `应用将关闭并安装新版本${version ? ` v${version}` : ''}，正在运行的任务会被中断。`,
    confirmText: '立即重启',
    cancelText: '稍后',
    danger: false
  })
  // 用户取消则不重启
  if (!confirmed) return
  // 调主进程执行重启安装
  const result = await updaterStore.quitAndInstall()
  // 未成功时展示原因（例如有任务正在运行）
  if (!result.ok) updateActionMessage.value = result.message || '暂时无法重启更新，请稍后再试'
}

/** 切换后台自动检查更新开关。 */
async function toggleAutoCheck(): Promise<void> {
  // 请求进行中忽略连点
  if (autoCheckSaving.value) return
  // 进入保存态
  autoCheckSaving.value = true
  // 清空上一次操作反馈
  updateActionMessage.value = ''
  try {
    // 取反当前开关并写入主进程偏好
    await updaterStore.setAutoCheck(!updaterState.value?.autoCheck)
  } finally {
    // 恢复开关可用
    autoCheckSaving.value = false
  }
}

// 阶段 70：运行日志区块状态——日志目录、操作中标志与操作反馈
const logDirPath = ref('')
const logBusy = ref(false)
const logActionMessage = ref('')
const logActionError = ref(false)

/** 阶段 70：读取本地日志目录与文件清单（展示真实路径，单一事实来源在主进程 app.getPath('logs')）。 */
async function loadLogInfo(): Promise<void> {
  try {
    // 调主进程读取日志目录信息（入口已做登录校验）
    const result = await desktopApi.logs.getInfo()
    // 成功时同步目录路径
    if (result.ok && result.dir) logDirPath.value = result.dir
  } catch {
    // 读取失败静默降级，不影响设置页其他内容
  }
}

/** 阶段 70：用系统文件管理器打开日志目录。 */
async function handleOpenLogDir(): Promise<void> {
  // 进行中防止连点
  if (logBusy.value) return
  // 进入处理中
  logBusy.value = true
  // 清空上一次反馈
  logActionMessage.value = ''
  // 默认不是错误样式
  logActionError.value = false
  try {
    // 调主进程打开目录
    const result = await desktopApi.logs.openDir()
    // 失败时展示可读原因
    if (!result.ok) {
      logActionMessage.value = result.message || '打开日志目录失败'
      logActionError.value = true
    }
  } catch (error) {
    // 异常同样转成可读反馈
    logActionMessage.value = error instanceof Error ? error.message : '打开日志目录失败'
    logActionError.value = true
  } finally {
    // 恢复按钮可用
    logBusy.value = false
  }
}

/** 阶段 70：导出诊断包到用户选择的位置，并反馈最终路径。 */
async function handleExportLogBundle(): Promise<void> {
  // 进行中防止连点
  if (logBusy.value) return
  // 进入处理中
  logBusy.value = true
  // 清空上一次反馈
  logActionMessage.value = ''
  // 默认不是错误样式
  logActionError.value = false
  try {
    // 调主进程弹保存框并生成诊断包
    const result = await desktopApi.logs.exportBundle()
    // 用户取消保存时不提示
    if (result.cancelled) return
    // 导出成功提示最终路径
    if (result.ok) {
      logActionMessage.value = `诊断包已导出：${result.path || ''}`
    } else {
      // 失败提示可读原因
      logActionMessage.value = result.message || '导出诊断包失败'
      logActionError.value = true
    }
  } catch (error) {
    // 异常转成可读反馈
    logActionMessage.value = error instanceof Error ? error.message : '导出诊断包失败'
    logActionError.value = true
  } finally {
    // 恢复按钮可用
    logBusy.value = false
  }
}

/** 读取系统真实开机自启状态。 */
async function loadAutoLaunch(): Promise<void> {
  // 调主进程读取系统登录项
  try {
    // 拿系统状态
    const result = await desktopApi.getAutoLaunch()
    // 同步到开关
    autoLaunch.value = Boolean(result.openAtLogin)
  } catch (error) {
    // 失败时提示并保持关闭
    generalMessage.value = error instanceof Error ? error.message : '读取开机自启状态失败'
    generalMessageError.value = true
  }
}

/** 切换开机自动启动开关。 */
async function toggleAutoLaunch(): Promise<void> {
  // 请求中不允许重复触发
  if (autoLaunchLoading.value) return
  // 进入加载态
  autoLaunchLoading.value = true
  // 清空上一次提示
  generalMessage.value = ''
  try {
    // 写入系统登录项并拿回真实状态
    const result = await desktopApi.setAutoLaunch(!autoLaunch.value)
    // 用系统回读值更新开关
    autoLaunch.value = Boolean(result.openAtLogin)
    // 展示结果
    generalMessage.value = autoLaunch.value ? '已开启开机自动启动' : '已关闭开机自动启动'
    generalMessageError.value = false
  } catch (error) {
    // 失败提示
    generalMessage.value = error instanceof Error ? error.message : '设置开机自启失败'
    generalMessageError.value = true
  } finally {
    // 结束加载态
    autoLaunchLoading.value = false
  }
}

/** 选择新对话默认模型：同步主进程默认模型与聊天页当前选中模型。 */
async function chooseDefaultModel(event: Event): Promise<void> {
  // 取下拉框元素与选中的模型配置 id
  const selectEl = event.target as HTMLSelectElement
  const id = selectEl.value
  // 空值或请求中直接返回
  if (!id || defaultModelSaving.value) return
  // 进入保存态
  defaultModelSaving.value = true
  // 清空上一次提示
  generalMessage.value = ''
  try {
    // 写主进程当前账号的默认模型
    await setDefaultModel(id)
    // 同时把聊天页当前模型切到该默认模型，保证新对话立即生效
    setActiveModelId(id)
    // 取模型名称用于提示
    const name = models.value.find((item) => item.id === id)?.name ?? '模型'
    // 展示成功提示
    generalMessage.value = `已把「${name}」设为新对话默认模型`
    generalMessageError.value = false
  } catch (error) {
    // 失败时把下拉框还原为当前默认模型，避免界面显示与实际不一致
    selectEl.value = defaultModel.value?.id ?? ''
    // 给出失败原因
    generalMessage.value = error instanceof Error ? error.message : '设置默认模型失败'
    generalMessageError.value = true
  } finally {
    // 结束保存态
    defaultModelSaving.value = false
  }
}

// 个人资料状态：初始值取自已登录会话，接口异常时也能保持与侧栏一致
const nickname = ref(auth.userId ? auth.userName : '')
const account = ref('')
const avatarDataUrl = ref<string | null>(auth.avatarDataUrl)
const profileMessage = ref('')
const profileError = ref(false)
const savingProfile = ref(false)
// 阶段 28：修改密码表单——当前密码、新密码、确认新密码
const oldPassword = ref('')
const newPassword = ref('')
const confirmPassword = ref('')
// 阶段 28：修改密码弹窗开关
const passwordDialogOpen = ref(false)
// 打开修改密码弹窗：清空上次输入与提示
function openPasswordDialog(): void {
  // 打开弹窗
  passwordDialogOpen.value = true
  // 清空当前密码
  oldPassword.value = ''
  // 清空新密码
  newPassword.value = ''
  // 清空确认新密码
  confirmPassword.value = ''
  // 清掉上次提示
  passwordMessage.value = ''
}
// 关闭修改密码弹窗（提交中不关闭）
function closePasswordDialog(): void {
  // 提交过程中避免误关
  if (changingPassword.value) return
  // 关闭弹窗
  passwordDialogOpen.value = false
  // 清掉弹窗内提示
  passwordMessage.value = ''
}
// 修改密码提交中标记
const changingPassword = ref(false)
// 修改密码结果提示与错误标记
const passwordMessage = ref('')
const passwordError = ref(false)

// 设置页展示昵称：优先用资料接口返回值，接口未返回时回退到已登录会话昵称
const displayName = computed(() => nickname.value.trim() || (auth.userId ? auth.userName : '') || '未设置昵称')

// 设置页展示账号：资料接口未返回时按登录态显示，避免已登录却显示未登录
const displayAccount = computed(() => account.value || (auth.userId ? '已登录' : '未登录'))

// 设置页展示头像：资料接口未返回时回退到会话头像，保证与侧栏同一张图
const displayAvatar = computed(() => avatarDataUrl.value || auth.avatarDataUrl)

// 头像占位字母
const avatarLetter = computed(() => {
  const n = displayName.value.trim()
  return n && n !== '未设置昵称' ? n[0] : '云'
})

// 外观三选项
const options = [
  { value: 'system' as ThemeMode, label: '跟随系统', icon: Monitor },
  { value: 'light' as ThemeMode, label: '浅色模式', icon: Sun },
  { value: 'dark' as ThemeMode, label: '深色模式', icon: Moon }
]
const currentOption = computed(() => options.find((opt) => opt.value === mode.value) ?? options[1])
const menuOpen = ref(false)
const wrapRef = ref<HTMLElement | null>(null)

function choose(value: ThemeMode): void {
  setMode(value)
  menuOpen.value = false
}

function handleOutside(event: MouseEvent): void {
  if (!menuOpen.value) return
  const target = event.target as Node | null
  if (wrapRef.value && target && !wrapRef.value.contains(target)) {
    menuOpen.value = false
  }
}

/** 模型表单结构。 */
interface ModelForm {
  presetId: string
  name: string
  provider: ProviderKind
  baseUrl: string
  apiKey: string
  modelId: string
  supportsTools: boolean
  supportsReasoning: boolean
  defaultReasoningEffort: ReasoningEffort
  contextWindow: number | null
  budgetPreset: ContextBudgetPresetId
  customBudgetInput: string
  compressionMode: ContextCompressionMode
  overrideWindowInput: string
  reasoningLevels: string[] | null
  /** 阶段 41：输入单价（每百万 tokens，字符串输入，空表示不配置）。 */
  inputPrice: string
  /** 阶段 41：输出单价（每百万 tokens，字符串输入，空表示不配置）。 */
  outputPrice: string
  /** 阶段 41：单价币种。 */
  priceCurrency: TokenPriceCurrency
}

// 压缩方式选项：与 shared/model-context 的 ContextCompressionMode 一一对应
const COMPRESSION_MODE_OPTIONS: Array<{ value: ContextCompressionMode; label: string; description: string }> = [
  { value: 'smart', label: '智能摘要（推荐）', description: '用当前模型把早期对话整理成结构化摘要，保留目标、决定与待办，失败时自动回退本地摘要。' },
  { value: 'fast', label: '快速裁剪', description: '不额外调用模型，直接裁剪早期消息并生成本地摘要，速度更快但细节保留较少。' },
  { value: 'off', label: '关闭自动压缩', description: '历史达到预算后不再裁剪，直接提示新建对话或调大预算，不静默丢失历史。' }
]

/** 压缩方式短标签：模型列表行内展示使用。 */
function compressionModeLabel(mode: ContextCompressionMode): string {
  // 找到对应选项并返回短名，找不到按智能摘要兜底
  return COMPRESSION_MODE_OPTIONS.find((option) => option.value === mode)?.label ?? '智能摘要'
}

const editorOpen = ref(false)
const editingId = ref('')
const editingHasKey = ref(false)
const editingKeyHint = ref('')
const showKey = ref(false)
const saving = ref(false)
const testing = ref(false)
const formError = ref('')
const testResult = ref<ModelTestResult | null>(null)
const modelsMessage = ref('')
const modelsMessageError = ref(false)
const remoteModels = ref<RemoteModelInfo[]>([])
const remoteLoading = ref(false)
const remoteMessage = ref('')
const remoteMessageError = ref(false)
const selectedRemoteId = ref('')
let autoFetchTimer: ReturnType<typeof setTimeout> | null = null

const form = reactive<ModelForm>({
  presetId: 'deepseek',
  name: '',
  provider: 'openai-compatible',
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  modelId: '',
  supportsTools: true,
  supportsReasoning: true,
  defaultReasoningEffort: 'medium',
  contextWindow: null,
  budgetPreset: 'auto',
  customBudgetInput: '',
  compressionMode: 'smart',
  overrideWindowInput: '',
  reasoningLevels: null,
  // 阶段 41：单价默认不填，币种默认人民币
  inputPrice: '',
  outputPrice: '',
  priceCurrency: 'CNY'
})

const activePreset = computed(() => PROVIDER_PRESETS.find((preset) => preset.id === form.presetId) ?? PROVIDER_PRESETS[0])
// 解析手动校正的上下文窗口：只接受正数，留空或非法按自动识别处理
const parsedWindowOverride = computed<number | null>(() => {
  // 去空白后转数字
  const value = Number(form.overrideWindowInput)
  // 合法正数才生效
  return Number.isFinite(value) && value >= 1000 ? Math.round(value) : null
})
// 当前预设要求的历史消息预算：自定义预设取输入值，其余按预设或自动解析
const requestedMessageBudget = computed<number | null>(() => {
  // 自动预设表示由模型窗口推导
  if (form.budgetPreset === 'auto') return null
  // 自定义预设读取输入框数字
  if (form.budgetPreset === 'custom') {
    // 空白或非法值按自动处理
    const value = Number(form.customBudgetInput)
    // 仅接受正数
    return Number.isFinite(value) && value > 0 ? Math.round(value) : null
  }
  // 固定档位直接取预设 token 数
  return CONTEXT_BUDGET_PRESETS.find((preset) => preset.id === form.budgetPreset)?.tokens ?? null
})
// 自动识别当前表单模型的上下文窗口：手动校正优先，其次接口选择值，最后按模型型号兜底
const detectedContextWindow = computed(() =>
  resolveContextWindow(form.modelId, form.baseUrl, parsedWindowOverride.value ?? form.contextWindow)
)
// 与主进程共用同一推导函数，展示当前模型实际生效的历史消息预算（超上限自动收敛）
const detectedMessageBudget = computed(() =>
  resolveMessageTokenBudget(detectedContextWindow.value, requestedMessageBudget.value)
)
// 自定义预算超过当前模型安全上限时给出提示
const budgetClamped = computed(() => {
  // 自动预算不会出现越界提示
  if (requestedMessageBudget.value == null) return false
  // 用户输入预算高于当前窗口允许的最大安全预算时视为被收敛
  return requestedMessageBudget.value > resolveMaxMessageTokenBudget(detectedContextWindow.value)
})
// 当前压缩方式的说明文案
const compressionModeDescription = computed(
  () => COMPRESSION_MODE_OPTIONS.find((option) => option.value === form.compressionMode)?.description ?? ''
)

function applyPreset(presetId: string, overwriteBaseUrl: boolean): void {
  const preset = PROVIDER_PRESETS.find((item) => item.id === presetId) ?? PROVIDER_PRESETS[0]
  form.presetId = preset.id
  form.provider = preset.provider
  if (overwriteBaseUrl) form.baseUrl = preset.baseUrl
  if (!form.name) form.name = preset.label
}

function onPresetChange(): void {
  applyPreset(form.presetId, true)
  testResult.value = null
  formError.value = ''
  remoteModels.value = []
  remoteMessage.value = ''
  // 云端网关不需要 API Key，切到该预设时自动拉一次当前账号的可用模型
  if (activePreset.value.provider === 'cloud-gateway') {
    void fetchRemoteModels(true)
  }
}

function resetForm(): void {
  form.presetId = 'deepseek'
  form.name = ''
  form.provider = 'openai-compatible'
  form.baseUrl = 'https://api.deepseek.com/v1'
  form.apiKey = ''
  form.modelId = ''
  form.supportsTools = true
  form.supportsReasoning = true
  form.defaultReasoningEffort = 'medium'
  form.contextWindow = null
  form.budgetPreset = 'auto'
  form.customBudgetInput = ''
  form.compressionMode = 'smart'
  form.overrideWindowInput = ''
  form.reasoningLevels = null
  // 阶段 41：重置单价输入
  form.inputPrice = ''
  form.outputPrice = ''
  form.priceCurrency = 'CNY'
}

function openCreate(): void {
  resetForm()
  editingId.value = ''
  editingHasKey.value = false
  editingKeyHint.value = ''
  showKey.value = false
  formError.value = ''
  testResult.value = null
  remoteModels.value = []
  selectedRemoteId.value = ''
  remoteMessage.value = ''
  editorOpen.value = true
}

function openEdit(item: ModelProfileView): void {
  // 优先按保存过的提供商预设回填；旧配置没有保存时按协议与地址兜底匹配
  form.presetId = resolveProviderPresetId(item)
  form.name = item.name
  form.provider = item.provider
  form.baseUrl = item.baseUrl
  form.apiKey = ''
  form.modelId = item.modelId
  form.supportsTools = item.supportsTools
  form.supportsReasoning = item.supportsReasoning
  form.defaultReasoningEffort = item.defaultReasoningEffort
  // 有手动校正窗口时不再把旧识别值当作输入提示，清空校正后可恢复自动识别
  form.contextWindow = item.contextWindowOverride != null ? null : item.contextWindow
  // 历史预算为空表示自动；命中固定档位回填预设，否则回填自定义
  if (item.contextBudget == null) {
    // 自动推导
    form.budgetPreset = 'auto'
    form.customBudgetInput = ''
  } else {
    // 查找匹配的固定档位
    const matchedBudget = CONTEXT_BUDGET_PRESETS.find((preset) => preset.tokens != null && preset.tokens === item.contextBudget)
    // 命中固定档位用预设，否则进入自定义
    form.budgetPreset = matchedBudget ? matchedBudget.id : 'custom'
    form.customBudgetInput = matchedBudget ? '' : String(item.contextBudget)
  }
  // 压缩方式按合法值回填，旧配置缺省智能摘要
  form.compressionMode = normalizeContextCompressionMode(item.contextCompressionMode)
  // 手动校正窗口回填输入框，空表示自动识别
  form.overrideWindowInput = item.contextWindowOverride != null ? String(item.contextWindowOverride) : ''
  form.reasoningLevels = item.reasoningLevels
  // 阶段 41：回填已保存的单价与币种
  form.inputPrice = item.inputPricePerMillion != null ? String(item.inputPricePerMillion) : ''
  form.outputPrice = item.outputPricePerMillion != null ? String(item.outputPricePerMillion) : ''
  form.priceCurrency = item.priceCurrency === 'USD' ? 'USD' : 'CNY'
  editingId.value = item.id
  editingHasKey.value = item.hasApiKey
  editingKeyHint.value = item.apiKeyHint
  showKey.value = false
  formError.value = ''
  testResult.value = null
  remoteModels.value = []
  selectedRemoteId.value = ''
  remoteMessage.value = ''
  if (editingHasKey.value && form.baseUrl.trim()) {
    fetchRemoteModels(true)
  }
  editorOpen.value = true
}

function closeEditor(): void {
  if (saving.value) return
  editorOpen.value = false
}

function buildPayload(): ModelProfileInput {
  return {
    ...(editingId.value ? { id: editingId.value } : {}),
    name: form.name,
    provider: form.provider,
    // 保存下拉框选择的提供商预设，模型选择器按它分组展示
    providerPresetId: form.presetId,
    baseUrl: form.baseUrl,
    ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
    modelId: form.modelId,
    contextWindow: form.contextWindow,
    // 手动校正窗口：留空传 null 恢复自动识别
    contextWindowOverride: parsedWindowOverride.value,
    // 历史预算：自动/留空传 null，由主进程按模型窗口推导
    contextBudget: requestedMessageBudget.value,
    // 压缩方式：智能摘要 / 快速裁剪 / 关闭自动压缩
    contextCompressionMode: form.compressionMode,
    supportsTools: form.supportsTools,
    supportsReasoning: form.supportsReasoning,
    defaultReasoningEffort: form.defaultReasoningEffort,
    // 关键：展开成新的普通数组，切断 Vue reactive Proxy，避免 IPC 结构化克隆报「An object could not be cloned.」
    reasoningLevels: form.reasoningLevels ? [...form.reasoningLevels] : null,
    // 阶段 41：单价留空传 null，合法非负数才提交；只作悬停预估费用
    inputPricePerMillion: parsePriceInput(form.inputPrice),
    outputPricePerMillion: parsePriceInput(form.outputPrice),
    priceCurrency: form.priceCurrency
  }
}

/** 阶段 41：把单价输入框文本解析为数字；留空或非法返回 null。 */
function parsePriceInput(raw: string): number | null {
  // 去掉空白
  const trimmed = String(raw ?? '').trim()
  // 留空表示不配置
  if (!trimmed) return null
  // 转数字
  const value = Number(trimmed)
  // 只接受有限非负数
  return Number.isFinite(value) && value >= 0 ? value : null
}

async function fetchRemoteModels(automatic = false): Promise<void> {
  if (remoteLoading.value) return
  remoteMessage.value = ''
  remoteLoading.value = true
  try {
    const result = await listRemoteModels({
      provider: form.provider,
      baseUrl: form.baseUrl,
      ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      ...(editingId.value ? { savedId: editingId.value } : {})
    })
    remoteModels.value = result.models
    if (!result.ok && automatic) {
      remoteMessage.value = '自动探测失败，可手动点击「获取模型列表」'
      remoteMessageError.value = false
    } else {
      remoteMessage.value = result.message
      remoteMessageError.value = !result.ok
    }
  } catch (error) {
    remoteModels.value = []
    if (automatic) {
      remoteMessage.value = '自动探测失败，可手动点击「获取模型列表」'
      remoteMessageError.value = false
    } else {
      remoteMessage.value = error instanceof Error ? error.message : '获取模型列表失败'
      remoteMessageError.value = true
    }
  } finally {
    remoteLoading.value = false
  }
}

function selectRemoteModel(): void {
  const model = remoteModels.value.find((item) => item.id === selectedRemoteId.value)
  if (!model) return
  form.modelId = model.id
  // 上下文窗口跟随新选模型更新：接口返回优先，未返回时先置空再由 computed 自动识别
  form.contextWindow = model.contextWindow ?? null
  // 换了模型后清空旧的手动校正，避免把上一个模型的窗口套到新模型
  form.overrideWindowInput = ''
  if (model.reasoning) {
    form.supportsReasoning = true
    form.reasoningLevels = model.reasoning.levels
    form.defaultReasoningEffort = reasoningLevelToEffort(model.reasoning.default)
  }
  if (!form.name.trim()) form.name = model.name
}

watch(
  () => [form.apiKey, form.baseUrl] as const,
  () => {
    if (autoFetchTimer) clearTimeout(autoFetchTimer)
    if (!form.apiKey.trim() || !form.baseUrl.trim()) return
    autoFetchTimer = setTimeout(() => {
      fetchRemoteModels(true)
    }, 700)
  }
)

async function runTest(): Promise<void> {
  if (testing.value) return
  formError.value = ''
  testing.value = true
  try {
    testResult.value = await testModel(buildPayload())
  } finally {
    testing.value = false
  }
}

async function submit(): Promise<void> {
  if (saving.value) return
  formError.value = ''
  if (activePreset.value.requiresKey && !form.apiKey.trim() && !(editingId.value && editingHasKey.value)) {
    formError.value = '这个提供商需要 API Key，请填写后再保存'
    return
  }
  saving.value = true
  try {
    await saveModel(buildPayload())
    editorOpen.value = false
    modelsMessage.value = editingId.value ? '模型已更新' : '模型已添加，可在聊天输入框右下角切换'
    modelsMessageError.value = false
  } catch (error) {
    formError.value = error instanceof Error ? error.message : '保存失败'
  } finally {
    saving.value = false
  }
}

async function makeDefault(item: ModelProfileView): Promise<void> {
  modelsMessage.value = ''
  try {
    await setDefaultModel(item.id)
    modelsMessage.value = `已把「${item.name}」设为默认模型`
    modelsMessageError.value = false
  } catch (error) {
    modelsMessage.value = error instanceof Error ? error.message : '设置默认模型失败'
    modelsMessageError.value = true
  }
}

async function remove(item: ModelProfileView): Promise<void> {
  const confirmed = await askConfirm({
    title: '确定删除模型?',
    message: `删除模型「${item.name}」后需要重新添加。`,
    confirmText: '删除'
  })
  // 取消就返回
  if (!confirmed) return
  modelsMessage.value = ''
  try {
    await removeModel(item.id)
    modelsMessage.value = `已删除模型「${item.name}」`
    modelsMessageError.value = false
  } catch (error) {
    modelsMessage.value = error instanceof Error ? error.message : '删除失败'
    modelsMessageError.value = true
  }
}

function effortLabel(value: ReasoningEffort): string {
  return REASONING_LEVELS.find((item) => item.value === value)?.label ?? value
}

async function loadProfile(): Promise<void> {
  try {
    const result = await desktopApi.getProfile()
    if (result.ok && result.profile) {
      nickname.value = result.profile.name
      account.value = result.profile.account
      avatarDataUrl.value = result.profile.avatarDataUrl
      // 用云端资料回填认证仓库，让左下角用户区与设置页显示同一份昵称/账号
      // 同一个账号时 setSession 不会触发模型重载，仅同步展示名
      auth.setSession({
        userId: result.profile.userId,
        tenantId: result.profile.tenantId,
        tenantName: result.profile.tenantName,
        userName: result.profile.name,
        // 资料接口没返回角色权限时沿用当前仓库里的值，避免清空管理员状态
        role: result.profile.role ?? auth.role,
        permissions: result.profile.permissions ?? auth.permissions,
        // 头像也一起同步，侧栏和设置页显示同一张图
        avatarDataUrl: result.profile.avatarDataUrl,
        // 阶段 21B：资料接口没返回租户列表时沿用当前值，避免切换器闪没
        memberships: auth.memberships
      })
    } else {
      profileMessage.value = result.message || '未登录，无法加载资料'
      profileError.value = true
    }
  } catch (error) {
    profileMessage.value = error instanceof Error ? error.message : '资料加载失败'
    profileError.value = true
  }
}

async function pickAvatar(): Promise<void> {
  try {
    const result = await desktopApi.pickAvatar()
    if (result.ok && result.dataUrl) {
      avatarDataUrl.value = result.dataUrl
      profileMessage.value = ''
    } else if (result.message && result.message !== '已取消') {
      profileMessage.value = result.message
      profileError.value = true
    }
  } catch (error) {
    profileMessage.value = error instanceof Error ? error.message : '选择头像失败'
    profileError.value = true
  }
}

async function saveProfile(): Promise<void> {
  if (savingProfile.value) return
  const name = nickname.value.trim()
  if (!name) {
    profileMessage.value = '昵称不能为空'
    profileError.value = true
    return
  }
  savingProfile.value = true
  profileMessage.value = ''
  try {
    const result = await desktopApi.updateProfile({ name, avatarDataUrl: avatarDataUrl.value })
    if (result.ok && result.profile) {
      nickname.value = result.profile.name
      account.value = result.profile.account
      avatarDataUrl.value = result.profile.avatarDataUrl
      auth.setSession({
        userId: result.profile.userId,
        tenantId: result.profile.tenantId,
        tenantName: result.profile.tenantName,
        userName: result.profile.name,
        // 保存后的新头像同步给侧栏和账号菜单
        avatarDataUrl: result.profile.avatarDataUrl,
        // 阶段 21B：保存资料不动租户列表，沿用当前值
        memberships: auth.memberships
      })
      profileMessage.value = '已保存'
      profileError.value = false
    } else {
      profileMessage.value = result.message || '保存失败'
      profileError.value = true
    }
  } catch (error) {
    profileMessage.value = error instanceof Error ? error.message : '保存失败'
    profileError.value = true
  } finally {
    savingProfile.value = false
  }
}

// 阶段 28：提交修改密码——先做本地校验，再调主进程鉴权后调用云端改密
async function changePassword(): Promise<void> {
  // 正在提交就不重复提交
  if (changingPassword.value) return
  // 读取三项输入并去掉首尾空格（密码本身不处理内部空格）
  const oldValue = oldPassword.value
  const newValue = newPassword.value
  const confirmValue = confirmPassword.value
  // 当前密码不能为空
  if (!oldValue) {
    passwordMessage.value = '请输入当前密码'
    passwordError.value = true
    return
  }
  // 新密码长度必须达到全站统一的最小长度
  if (!isPasswordLongEnough(newValue)) {
    passwordMessage.value = passwordTooShortMessage('新密码')
    passwordError.value = true
    return
  }
  // 两次输入的新密码必须一致
  if (newValue !== confirmValue) {
    passwordMessage.value = '两次输入的新密码不一致'
    passwordError.value = true
    return
  }
  // 新旧密码不能相同
  if (newValue === oldValue) {
    passwordMessage.value = '新密码不能与当前密码相同'
    passwordError.value = true
    return
  }
  // 进入提交态
  changingPassword.value = true
  // 清掉上次提示
  passwordMessage.value = ''
  try {
    // 调主进程修改密码
    const result = await desktopApi.changePassword({ oldPassword: oldValue, newPassword: newValue })
    // 成功：关闭弹窗，并在个人资料页显示绿色成功提示
    if (result.ok) {
      // 清空三项输入
      oldPassword.value = ''
      newPassword.value = ''
      confirmPassword.value = ''
      // 关闭弹窗
      passwordDialogOpen.value = false
      // 在个人资料页展示结果提示
      profileMessage.value = result.message || '密码已修改'
      profileError.value = false
    } else {
      // 失败：保留输入并显示云端错误原因
      passwordMessage.value = result.message || '修改密码失败'
      passwordError.value = true
    }
  } catch (error) {
    // 异常时透传可读错误
    passwordMessage.value = error instanceof Error ? error.message : '修改密码失败'
    passwordError.value = true
  } finally {
    // 结束提交态
    changingPassword.value = false
  }
}

function handleModalKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    // 修改密码弹窗开着时先关它
    if (passwordDialogOpen.value) {
      closePasswordDialog()
    } else if (editorOpen.value) {
      // 模型编辑弹窗开着时关它，否则关设置弹窗
      closeEditor()
    } else {
      emit('close')
    }
  }
}

onMounted(async () => {
  // 父组件指定了初始分类且合法时，先切过去
  if (props.initialTab && tabs.some((tab) => tab.id === props.initialTab)) {
    activeTab.value = props.initialTab
  }
  document.addEventListener('mousedown', handleOutside)
  document.addEventListener('keydown', handleModalKeydown)
  await loadProfile()
  // 读取系统真实开机自启状态
  await loadAutoLaunch()
  // 阶段 70：读取本地运行日志目录信息（不阻塞后续加载）
  void loadLogInfo()
  // 阶段 33：加载智能体路由设置与最近审计记录
  await loadRoutingSettings()
  await loadRoutingAudit()
  try {
    await loadModels()
  } catch (error) {
    modelsMessage.value = error instanceof Error ? error.message : '模型列表加载失败'
    modelsMessageError.value = true
  }
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', handleOutside)
  document.removeEventListener('keydown', handleModalKeydown)
  if (autoFetchTimer) clearTimeout(autoFetchTimer)
})
</script>

<style scoped>
/* 设置弹窗遮罩：盖住整个窗口，背景半透明 */
.settings-mask {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.36);
  backdrop-filter: blur(2px);
}

/* 设置弹窗主体：左右分栏 */
.settings-modal {
  position: relative;
  display: flex;
  width: min(920px, 100%);
  height: min(640px, 90vh);
  overflow: hidden;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  border-radius: 18px;
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.22);
}

/* 左侧导航栏 */
.sm-side {
  width: 240px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  padding: 16px 10px 14px;
  border-right: 1px solid var(--border);
  background: var(--bg-surface);
}

.sm-profile {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 8px 14px;
  cursor: pointer;
  border-radius: 10px;
}

.sm-profile:hover {
  background: var(--bg-hover);
}

.sm-avatar {
  width: 36px;
  height: 36px;
  flex-shrink: 0;
  border-radius: 50%;
  overflow: hidden;
  display: grid;
  place-items: center;
  background: linear-gradient(135deg, #4f7cff, #7c5cff);
  color: #fff;
  font-size: 15px;
  font-weight: 600;
}

.sm-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.sm-meta {
  min-width: 0;
}

.sm-name {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sm-account {
  font-size: 11.5px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sm-nav {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 4px;
}

.sm-nav-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 8px 10px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 13.5px;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.sm-nav-item:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.sm-nav-item.active {
  background: var(--bg-active);
  color: var(--text-primary);
  font-weight: 500;
}

.sm-side-foot {
  margin-top: auto;
  padding: 10px 8px 0;
  font-size: 11px;
  color: var(--text-muted);
}

/* 右侧内容 */
.sm-body {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  padding: 26px 28px 30px;
}

.sm-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  color: var(--text-primary);
}

.sm-desc {
  margin: 6px 0 0;
  font-size: 12.5px;
  color: var(--text-muted);
}

.sm-head-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 18px;
}

/* 模型面板顶部工具行：添加按钮靠右，下方留白避开右上角关闭按钮 */
.models-toolbar {
  display: flex;
  justify-content: flex-end;
  margin-top: 16px;
}

.sm-section {
  margin-top: 18px;
  border: 1px solid var(--border);
  border-radius: 12px;
  /* 不裁剪溢出内容，否则「外观」页的主题下拉菜单会被卡片截断，只剩第一项可见 */
  overflow: visible;
}

.sm-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
  padding: 15px 16px;
}

.sm-row + .sm-row {
  border-top: 1px solid var(--border);
}

.sm-row-title {
  font-size: 13.5px;
  font-weight: 500;
  color: var(--text-primary);
}

.sm-row-desc {
  margin-top: 3px;
  font-size: 12px;
  color: var(--text-muted);
}

/* 通用页开机自启开关 */
.general-switch {
  width: 42px;
  height: 24px;
  padding: 2px;
  border: none;
  border-radius: 999px;
  background: var(--border-strong);
  cursor: pointer;
  flex-shrink: 0;
  transition: background 0.16s ease, opacity 0.12s ease;
}

.general-switch.on {
  background: var(--accent);
}

.general-switch:disabled {
  opacity: 0.55;
  cursor: default;
}

/* 开关圆点 */
.general-switch-dot {
  display: block;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.22);
  transition: transform 0.16s ease;
}

.general-switch.on .general-switch-dot {
  transform: translateX(18px);
}

/* 阶段 30：关于页更新区块样式 */
.sm-row-main {
  /* 占据左侧主空间，长说明/进度条在这一列内换行 */
  flex: 1;
  min-width: 0;
}

.update-actions {
  /* 右侧操作按钮固定不收缩 */
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.update-btn {
  /* 按钮高度与设置行对齐，文案保持单行 */
  height: 30px;
  line-height: 1.4;
  white-space: nowrap;
  flex-shrink: 0;
}

/* 阶段 70：运行日志目录路径——等宽小字、可换行、可选中复制 */
.log-dir-path {
  margin-top: 6px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  color: var(--text-secondary);
  word-break: break-all;
  user-select: text;
}

.update-progress {
  /* 下载进度条：细圆角条，宽度跟随左侧内容区 */
  height: 6px;
  margin-top: 8px;
  max-width: 420px;
  border-radius: 999px;
  background: var(--border);
  overflow: hidden;
}

.update-progress-bar {
  /* 进度填充：主题强调色，宽度由百分比驱动 */
  height: 100%;
  border-radius: 999px;
  background: var(--accent);
  transition: width 0.2s ease;
}

.update-notes {
  /* 新版本说明：等宽块展示，限制高度可滚动，保留换行 */
  margin: 8px 0 0;
  padding: 8px 10px;
  max-width: 460px;
  max-height: 132px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

/* 通用页默认模型下拉框 */
.general-select {
  min-width: 168px;
  max-width: 240px;
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--panel-bg);
  color: var(--text-primary);
  font-size: 12.5px;
  outline: none;
  cursor: pointer;
}

.general-select:disabled {
  opacity: 0.55;
  cursor: default;
}

.general-select:focus {
  border-color: var(--accent);
}

.sm-foot {
  margin-top: 22px;
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 8px;
}

/* 右上角关闭按钮 */
.sm-close {
  position: absolute;
  top: 14px;
  right: 14px;
  width: 30px;
  height: 30px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  z-index: 5;
}

.sm-close:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 个人资料面板 */
.profile-row {
  display: flex;
  align-items: flex-start;
  gap: 20px;
  margin-top: 22px;
}

.avatar-btn {
  position: relative;
  width: 72px;
  height: 72px;
  flex-shrink: 0;
  border: none;
  border-radius: 50%;
  overflow: hidden;
  cursor: pointer;
  background: var(--bg-surface);
  padding: 0;
}

.avatar-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.avatar-fallback {
  width: 100%;
  height: 100%;
  display: grid;
  place-items: center;
  font-size: 26px;
  font-weight: 600;
  color: #fff;
  background: linear-gradient(135deg, #4f7cff, #7c5cff);
}

.avatar-edit {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  color: var(--text-secondary);
}

.profile-fields {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-width: 420px;
}

.profile-msg {
  font-size: 12px;
  color: var(--ok);
}

.profile-msg.error {
  color: var(--danger);
}

/* 阶段 28：修改密码弹窗：窄弹窗 + 底部按钮靠右 */
.password-modal {
  width: min(420px, 100%);
}

/* 修改密码弹窗底部按钮靠右 */
.password-foot {
  justify-content: flex-end;
}

/* 外观 */
.appearance-wrap {
  position: relative;
  flex-shrink: 0;
}

.theme-trigger {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 12px;
  border: 1px solid var(--border-strong);
  border-radius: 10px;
  background: var(--panel-bg);
  color: var(--text-primary);
  font-size: 13.5px;
  cursor: pointer;
  transition: background 0.12s ease, border-color 0.12s ease;
}

.theme-trigger:hover {
  background: var(--bg-surface);
}

.chevron {
  color: var(--text-muted);
  transition: transform 0.15s ease;
}

.chevron.open {
  transform: rotate(180deg);
}

.theme-menu {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  z-index: 30;
  width: 200px;
  padding: 8px;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  border-radius: 14px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.12);
}

.menu-item {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  height: 40px;
  padding: 0 10px;
  border: none;
  border-radius: 10px;
  background: transparent;
  color: var(--text-primary);
  font-size: 14px;
  text-align: left;
  cursor: pointer;
  transition: background 0.12s ease;
}

.menu-item:hover {
  background: var(--bg-hover);
}

.check {
  margin-left: auto;
  color: var(--text-primary);
}

/* 模型列表 */
.models-empty {
  margin-top: 18px;
  padding: 28px 20px;
  border: 1px dashed var(--border-strong);
  border-radius: 12px;
  text-align: center;
  background: var(--bg-surface);
}

.empty-icon {
  width: 42px;
  height: 42px;
  margin: 0 auto 10px;
  border-radius: 12px;
  display: grid;
  place-items: center;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  color: var(--text-secondary);
}

.empty-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}

.empty-desc {
  max-width: 440px;
  margin: 6px auto 0;
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--text-muted);
}

.model-list {
  margin-top: 16px;
  border: 1px solid var(--border);
  border-radius: 12px;
  overflow: hidden;
}

.model-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px;
  background: var(--panel-bg);
}

.model-row + .model-row {
  border-top: 1px solid var(--border);
}

.model-main {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  min-width: 0;
}

.model-badge {
  width: 34px;
  height: 34px;
  flex-shrink: 0;
  border-radius: 10px;
  display: grid;
  place-items: center;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  color: #2563eb;
}

.model-info {
  min-width: 0;
}

.model-name-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.model-name {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.model-meta {
  margin-top: 3px;
  font-size: 12px;
  color: var(--text-secondary);
  word-break: break-all;
}

.model-sub {
  margin-top: 2px;
  font-size: 11.5px;
  color: var(--text-muted);
}

.model-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.default-mark {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border-radius: 7px;
  font-size: 12px;
  color: #2563eb;
  background: rgba(37, 99, 235, 0.08);
}

.inline-message {
  margin-top: 12px;
  font-size: 12.5px;
  color: var(--ok);
}

.inline-message.error {
  color: var(--danger);
}

/* 通用按钮与标签 */
.tag {
  flex-shrink: 0;
  padding: 2px 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  font-size: 11px;
  color: var(--text-muted);
}

.default-tag {
  color: #2563eb;
  border-color: rgba(37, 99, 235, 0.25);
  background: rgba(37, 99, 235, 0.06);
}

.primary-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 36px;
  padding: 0 14px;
  border: none;
  border-radius: 10px;
  background: var(--accent);
  color: var(--accent-text);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: opacity 0.12s ease;
}

.primary-btn:hover:not(:disabled) {
  opacity: 0.84;
}

.primary-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.ghost-btn {
  height: 30px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}

.ghost-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
  border-color: var(--border-strong);
}

.ghost-btn.danger:hover:not(:disabled) {
  color: var(--danger);
  border-color: rgba(220, 38, 38, 0.3);
}

.ghost-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

/* 字段与输入框 */
.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.field-label {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-secondary);
}

.optional {
  font-weight: 400;
  font-size: 11.5px;
  color: var(--text-muted);
}

.field-hint {
  font-size: 11.5px;
  color: var(--text-muted);
  line-height: 1.5;
}

/* 上下文窗口自动识别结果：只读展示，不提供手动输入 */
.context-detected {
  padding: 8px 11px;
  border-radius: 8px;
  border: 1px solid var(--border-subtle, rgba(127, 127, 127, 0.18));
  background: var(--bg-subtle, rgba(127, 127, 127, 0.06));
  font-size: 12.5px;
  color: var(--text-primary);
  line-height: 1.5;
}

/* 未识别时弱化提示文字 */
.context-detected.muted {
  color: var(--text-muted);
}

/* 历史消息预算说明：弱化展示，避免抢过上下文长度主信息 */
.context-budget {
  margin-left: 4px;
  color: var(--text-muted);
}

/* 自定义预算超过安全上限时的收敛提示 */
.context-clamped {
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid rgba(217, 119, 6, 0.28);
  background: rgba(217, 119, 6, 0.08);
  font-size: 12px;
  line-height: 1.5;
  color: #b45309;
}

/* 历史预算与压缩方式双列配置 */
.context-controls {
  align-items: start;
}

/* 表单内次级字段标签：比主标签更轻 */
.field-label.small {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
}

/* 自定义历史预算输入与高级折叠区 */
.context-custom-budget,
.context-advanced {
  margin-top: 2px;
}

/* 高级手动窗口校正折叠区：默认收起，避免普通用户误填 */
.context-advanced {
  padding: 8px 11px;
  border-radius: 8px;
  border: 1px solid var(--border-subtle, rgba(127, 127, 127, 0.18));
}

/* 折叠标题可点击 */
.context-advanced summary {
  cursor: pointer;
  font-size: 12.5px;
  color: var(--text-secondary);
  user-select: none;
}

/* 展开后与输入框留出间距 */
.context-advanced[open] summary {
  margin-bottom: 8px;
}

.input {
  width: 100%;
  height: 38px;
  padding: 0 12px;
  border: 1px solid var(--border-strong);
  border-radius: 10px;
  background: var(--panel-bg);
  color: var(--text-primary);
  font-family: inherit;
  font-size: 13px;
  outline: none;
  transition: border-color 0.12s ease, box-shadow 0.12s ease;
}

.input::placeholder {
  color: var(--text-muted);
}

.input:focus {
  border-color: #4f7cff;
  box-shadow: 0 0 0 3px rgba(79, 124, 255, 0.12);
}

.input:disabled {
  color: var(--text-muted);
  cursor: default;
  background: var(--bg-surface);
}

.select {
  appearance: auto;
  cursor: pointer;
}

/* 模型编辑弹窗：z-index 高于设置弹窗 */
.editor-mask {
  z-index: 120;
}

.modal-mask {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.36);
  backdrop-filter: blur(2px);
}

.modal {
  width: min(640px, 100%);
  max-height: 90vh;
  overflow-y: auto;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  border-radius: 18px;
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.22);
}

.modal-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 18px;
  padding: 20px 22px 14px;
}

.modal-head h2 {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
  color: var(--text-primary);
}

.modal-head p {
  margin: 5px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-muted);
}

.modal-close {
  width: 30px;
  height: 30px;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
}

.modal-close:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.modal-body {
  padding: 4px 22px 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.remote-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.remote-btn {
  height: 36px;
  padding: 0 12px;
  flex-shrink: 0;
}

.remote-msg {
  font-size: 12px;
  color: var(--ok);
  line-height: 1.5;
  word-break: break-word;
}

.remote-msg.error {
  color: var(--danger);
}

.field-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.secret-input {
  position: relative;
}

.secret-field {
  padding-right: 40px;
}

.secret-toggle {
  position: absolute;
  top: 50%;
  right: 4px;
  transform: translateY(-50%);
  width: 32px;
  height: 30px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
}

.secret-toggle:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}

.toggle-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 22px;
}

.toggle-item {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  color: var(--text-secondary);
  cursor: pointer;
}

.toggle-item input {
  accent-color: #2b6cff;
}

.test-result {
  padding: 9px 11px;
  border-radius: 9px;
  font-size: 12.5px;
  line-height: 1.5;
  word-break: break-word;
}

.test-result.ok {
  color: #15803d;
  background: rgba(22, 163, 74, 0.08);
  border: 1px solid rgba(22, 163, 74, 0.2);
}

.test-result.error {
  color: var(--danger);
  background: rgba(220, 38, 38, 0.06);
  border: 1px solid rgba(220, 38, 38, 0.2);
}

.form-error {
  font-size: 12.5px;
  color: var(--danger);
}

.modal-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 22px 18px;
  border-top: 1px solid var(--border);
}

.foot-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.test-btn {
  height: 36px;
  padding: 0 12px;
}

.menu-enter-active,
.menu-leave-active {
  transition: opacity 0.12s ease, transform 0.12s ease;
}

.menu-enter-from,
.menu-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

@media (max-width: 720px) {
  .sm-side {
    width: 200px;
  }
  .field-grid,
  .routing-advanced-grid {
    grid-template-columns: 1fr;
  }
}

/* 阶段 33：智能体路由高级阈值与审计列表 */
.routing-advanced {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}

.routing-advanced summary {
  cursor: pointer;
  font-size: 13px;
  color: var(--text-secondary);
}

.routing-advanced-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 14px;
  margin-top: 12px;
}

.routing-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--text-secondary);
}

.routing-check {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary);
}

.routing-audit {
  margin-top: 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.routing-log-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-surface);
  font-size: 12px;
}

.routing-log-tag {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  color: var(--accent, #2563eb);
  background: color-mix(in srgb, var(--accent, #2563eb) 12%, transparent);
}

.routing-log-main {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
}

.routing-log-meta {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--text-muted);
}
</style>
