<template>
  <!-- 插件与技能管理：左侧导航页与设置弹窗「插件与技能」共用同一组件，数据走 window.api.mcp / window.api.skill -->
  <!-- 路由页面复用统一页面容器；设置弹窗内嵌时通过 embedded 跳过页面级宽度和滚动 -->
  <PageContainer class="market-page" :embedded="props.embedded">
    <!-- 阶段 21L：未登录时不展示任何账号级数据（已装 MCP/Skill、当前账号市场审计），先引导登录 -->
    <div v-if="!auth.userId" class="login-required">
      <ShieldCheck :size="26" :stroke-width="1.6" />
      <h2>登录后查看和管理插件与技能</h2>
      <p>MCP 服务器、Skill 包与市场审计记录均按账号隔离，请先登录账号后再操作。</p>
      <button class="btn primary" @click="requestLogin">登录账号</button>
    </div>
    <!-- 已登录：展示当前账号的 MCP / Skill / 市场数据 -->
    <template v-else>
      <!-- 头部：标题、说明与操作按钮；嵌入设置弹窗时只保留操作按钮 -->
      <div class="market-head" :class="{ 'embedded-head': props.embedded }">
        <div v-if="!props.embedded">
          <h1>插件与技能</h1>
          <p>
            统一管理 MCP 服务器与 Skill 包。可从官方市场或第三方 JSON 市场源发现条目，也支持通过链接、Git、本地文件夹/ZIP
            与 mcpServers JSON 在线导入。社区来源默认不启用，需逐项确认权限后手动开启。
          </p>
        </div>
        <div class="head-actions">
          <!-- MCP 页签操作：统一导入入口（链接 / Git / JSON / 文件夹 / ZIP）+ 手动添加 -->
          <template v-if="activeTab === 'mcp'">
            <button class="btn ghost" @click="openOnlineImport('json', 'mcp')">导入 MCP</button>
            <button class="btn primary" @click="openCreate">
              <Plus :size="14" :stroke-width="2" />
              添加 MCP
            </button>
          </template>
          <!-- Skill 页签操作：统一导入入口（链接 / Git / 文件夹 / ZIP），不再重复放文件夹与 ZIP 两个按钮 -->
          <template v-else-if="activeTab === 'skill'">
            <button class="btn primary" :disabled="skillBusy" @click="openOnlineImport('folder', 'skill')">
              <FileArchive :size="14" :stroke-width="2" />
              导入 Skill
            </button>
          </template>
          <!-- 市场页签操作：只保留平台管理员上传官方条目入口，在线导入归属 MCP / Skill 页签 -->
          <template v-else>
            <!-- 管理员专属：打开官方 MCP 上传弹窗（与在线导入共用来源方式与权限预览） -->
            <button
              v-if="canManageMcp"
              class="btn ghost"
              :disabled="officialUploading"
              @click="openOfficialUpload('mcp')"
            >
              <Upload :size="14" :stroke-width="2" />
              {{ officialUploading ? '上传中…' : '上传官方 MCP' }}
            </button>
            <!-- 管理员专属：打开官方 Skill 上传弹窗（与在线导入共用来源方式与权限预览） -->
            <button
              v-if="canManageSkill"
              class="btn ghost"
              :disabled="officialUploading"
              @click="openOfficialUpload('skill')"
            >
              <Upload :size="14" :stroke-width="2" />
              {{ officialUploading ? '上传中…' : '上传官方 Skill' }}
            </button>
          </template>
        </div>
      </div>

      <!-- 类型页签：MCP 服务器 / Skill 包 / 市场 -->
      <div class="kind-tabs">
        <button class="kind-tab" :class="{ active: activeTab === 'mcp' }" @click="switchLocalTab('mcp')">
          MCP 服务器
          <span class="tab-count">{{ servers.length }}</span>
        </button>
        <button class="kind-tab" :class="{ active: activeTab === 'skill' }" @click="switchLocalTab('skill')">
          Skill 包
          <span class="tab-count">{{ skills.length }}</span>
        </button>
        <button class="kind-tab" :class="{ active: activeTab === 'market' }" @click="openMarketTab">
          <Store :size="13" :stroke-width="1.8" />
          市场
          <span v-if="marketItems.length > 0" class="tab-count">{{ marketItems.length }}</span>
        </button>
      </div>

      <!-- 操作结果提示条：固定在视口顶部浮层展示，列表滚动到任意位置都能看到 -->
      <div v-if="notice" class="notice" :class="notice.type" role="status" aria-live="polite">
        <span>{{ notice.text }}</span>
        <button class="notice-close" @click="notice = null">
          <X :size="14" />
        </button>
      </div>

      <!-- MCP 列表 -->
      <div v-if="activeTab === 'mcp' && servers.length > 0" class="server-list">
        <div v-for="s in servers" :key="s.id" class="server-card">
          <div class="server-main">
            <!-- 左侧状态点 -->
            <span class="status-dot" :class="s.status" :title="s.statusMessage || statusLabel(s.status)" />
            <div class="server-info">
              <div class="server-title-row">
                <span class="server-name">{{ s.name }}</span>
                <!-- 传输协议徽标 -->
                <span class="badge transport">{{ transportLabel(s.transport) }}</span>
                <!-- 信任等级徽标 -->
                <span class="badge" :class="s.trustLevel">{{ trustLabel(s.trustLevel) }}</span>
                <!-- 启用状态 -->
                <span class="badge" :class="s.enabled ? 'enabled' : 'disabled'">
                  {{ s.enabled ? '已启用' : '未启用' }}
                </span>
              </div>
              <!-- 连接目标摘要 -->
              <div class="server-target">
                <template v-if="s.transport === 'stdio'">
                  {{ s.command }} {{ s.args.join(' ') }}
                </template>
                <template v-else>{{ s.url }}</template>
              </div>
              <!-- 来源与密钥配置摘要 -->
              <div class="server-meta">
                <span>来源：{{ s.source || 'manual' }}</span>
                <span v-if="s.version">版本：{{ s.version }}</span>
                <span v-if="s.envKeys.length > 0">环境变量：{{ s.envKeys.join('、') }}</span>
                <span v-if="s.hasHeaders">已配置请求头</span>
                <span v-if="s.status === 'error' && s.statusMessage" class="err-text">
                  错误：{{ s.statusMessage }}
                </span>
              </div>
            </div>
            <!-- 右侧操作 -->
            <div class="server-actions">
              <button
                class="icon-btn"
                :title="testingId === s.id ? '测试中…' : '测试连接'"
                :disabled="testingId === s.id"
                @click="testServer(s)"
              >
                <RefreshCw :size="14" :stroke-width="1.8" :class="{ spin: testingId === s.id }" />
              </button>
              <button class="icon-btn" title="查看工具" @click="showTools(s)">
                <Wrench :size="14" :stroke-width="1.8" />
              </button>
              <button class="icon-btn" title="编辑" @click="openEdit(s)">
                <Pencil :size="14" :stroke-width="1.8" />
              </button>
              <button class="icon-btn danger" title="删除" @click="removeServer(s)">
                <Trash2 :size="14" :stroke-width="1.8" />
              </button>
              <!-- 启停开关 -->
              <button class="toggle" :class="{ on: s.enabled }" :title="s.enabled ? '点击停用' : '点击启用'" @click="toggleServer(s)">
                <span class="toggle-knob" />
              </button>
            </div>
          </div>

          <!-- 工具列表展开区 -->
          <div v-if="toolsOpenId === s.id" class="tools-panel">
            <div v-if="toolsLoading" class="tools-empty">正在读取工具列表…</div>
            <div v-else-if="(toolsByServer[s.id] ?? []).length === 0" class="tools-empty">
              暂无工具或连接失败
            </div>
            <div v-for="tool in toolsByServer[s.id] ?? []" :key="tool.name" class="tool-item">
              <div class="tool-item-head">
                <span class="tool-item-name">{{ tool.name }}</span>
                <span v-if="tool.annotations?.readOnlyHint" class="badge read">只读</span>
                <span v-if="tool.annotations?.destructiveHint" class="badge danger">需确认</span>
              </div>
              <div class="tool-item-desc">{{ tool.description || '无描述' }}</div>
            </div>
          </div>
        </div>
      </div>

      <!-- MCP 空状态 -->
      <div v-else-if="activeTab === 'mcp'" class="empty-card">
        <div class="empty-icon">
          <Puzzle :size="24" :stroke-width="1.5" />
        </div>
        <h2>还没有连接 MCP 服务</h2>
        <p>支持链接、Git 仓库、mcpServers JSON、本地文件夹或 ZIP 导入，也可从官方市场订阅安装。</p>
        <div class="empty-actions">
          <button class="btn ghost" @click="openOnlineImport('json', 'mcp')">导入 MCP</button>
        </div>
      </div>

      <!-- Skill 列表 -->
      <div v-if="activeTab === 'skill' && skills.length > 0" class="server-list">
        <div v-for="sk in skills" :key="sk.id" class="server-card">
          <div class="server-main">
            <!-- 启用状态点 -->
            <span class="status-dot" :class="{ connected: sk.enabled }" />
            <div class="server-info">
              <div class="server-title-row">
                <span class="server-name">{{ sk.name }}</span>
                <!-- 版本徽标 -->
                <span class="badge transport">v{{ sk.version }}</span>
                <!-- 信任等级徽标 -->
                <span class="badge" :class="sk.trustLevel">{{ trustLabel(sk.trustLevel) }}</span>
                <!-- 启停状态 -->
                <span class="badge" :class="sk.enabled ? 'enabled' : 'disabled'">
                  {{ sk.enabled ? '已启用' : '未启用' }}
                </span>
              </div>
              <!-- Skill 描述 -->
              <div class="skill-desc">{{ sk.description }}</div>
              <!-- 来源与创建时间 -->
              <div class="server-meta">
                <span>来源：{{ sourceLabel(sk.source) }}</span>
                <span>导入于 {{ formatTime(sk.createdAt) }}</span>
              </div>
            </div>
            <!-- 右侧操作 -->
            <div class="server-actions">
              <button class="icon-btn" title="查看说明" @click="showSkillDetail(sk)">
                <BookOpen :size="14" :stroke-width="1.8" />
              </button>
              <button class="icon-btn danger" title="删除" @click="removeSkill(sk)">
                <Trash2 :size="14" :stroke-width="1.8" />
              </button>
              <!-- 启停开关 -->
              <button class="toggle" :class="{ on: sk.enabled }" :title="sk.enabled ? '点击停用' : '点击启用'" @click="toggleSkill(sk)">
                <span class="toggle-knob" />
              </button>
            </div>
          </div>
          <!-- SKILL.md 说明展开区 -->
          <div v-if="skillDetailId === sk.id" class="tools-panel">
            <div v-if="skillDetailLoading" class="tools-empty">正在读取 Skill 说明…</div>
            <div v-else-if="!skillDetail" class="tools-empty">读取失败：Skill 目录或 SKILL.md 可能已被移除</div>
            <template v-else>
              <div class="skill-detail-head">
                <span>SKILL.md</span>
                <span v-if="skillDetail.manifest.permissions" class="skill-perm">
                  权限声明：{{ JSON.stringify(skillDetail.manifest.permissions) }}
                </span>
              </div>
              <pre class="skill-md">{{ skillDetail.content }}</pre>
            </template>
          </div>
        </div>
      </div>

      <!-- Skill 空状态 -->
      <div v-else-if="activeTab === 'skill'" class="empty-card">
        <div class="empty-icon">
          <BookOpen :size="24" :stroke-width="1.5" />
        </div>
        <h2>还没有导入 Skill 包</h2>
        <p>支持链接、Git 仓库、本地文件夹或 ZIP 导入（需包含 SKILL.md 与可选 manifest.json）。社区来源默认不启用。</p>
        <div class="empty-actions">
          <button class="btn primary" :disabled="skillBusy" @click="openOnlineImport('folder', 'skill')">导入 Skill</button>
        </div>
      </div>

      <!-- 市场页签（阶段 5G）：官方市场 + 第三方 JSON 市场源；阶段 25 增加我的订阅与订阅审批 -->
      <div v-if="activeTab === 'market'" class="market-panel">
        <!-- 阶段 25：市场视图切换（浏览 / 我的订阅 / 平台审批） -->
        <div class="market-view-bar">
          <div class="source-switch">
            <button
              class="source-btn"
              :class="{ active: marketView === 'browse' }"
              @click="marketView = 'browse'"
            >
              <Store :size="13" :stroke-width="1.8" />
              市场浏览
            </button>
            <button
              class="source-btn"
              :class="{ active: marketView === 'mine' }"
              @click="openMySubscriptions"
            >
              <ShieldCheck :size="13" :stroke-width="1.8" />
              我的订阅
              <span v-if="mySubscriptions.length > 0" class="tab-count">{{ mySubscriptions.length }}</span>
            </button>
            <button
              v-if="canApproveSubscriptions"
              class="source-btn"
              :class="{ active: marketView === 'approval' }"
              @click="openSubscriptionApproval"
            >
              <FileJson :size="13" :stroke-width="1.8" />
              订阅审批
              <span v-if="pendingSubscriptions.length > 0" class="tab-count">{{ pendingSubscriptions.length }}</span>
            </button>
          </div>
        </div>

        <!-- 阶段 25：市场浏览视图 -->
        <template v-if="marketView === 'browse'">
        <!-- 管理员上传说明：告诉管理员官方 MCP / Skill 的格式入口与模板下载位置 -->
        <div v-if="canManageMcp || canManageSkill" class="official-upload-tip">
          <Upload :size="15" :stroke-width="1.8" />
          <div>
            <div class="official-upload-tip-title">管理员上传官方条目</div>
            <div class="official-upload-tip-text">
              <span v-if="canManageMcp">官方 MCP 支持链接、Git 仓库、mcpServers JSON、本地文件夹或 ZIP。</span>
              <span v-if="canManageSkill">官方 Skill 支持链接、Git 仓库、本地文件夹或 ZIP（包内需包含 <code>SKILL.md</code>）。</span>
              点击右上角「上传官方 MCP / 上传官方 Skill」可先解析权限预览，再结合订阅策略上传。
            </div>
          </div>
        </div>
        <!-- 来源与搜索工具栏 -->
        <div class="market-toolbar">
          <div class="source-switch">
            <button
              class="source-btn"
              :class="{ active: marketSource === 'official' }"
              @click="selectMarketSource('official')"
            >
              <Store :size="13" :stroke-width="1.8" />
              云栖官方市场
            </button>
            <button
              class="source-btn"
              :class="{ active: marketSource === 'remote' }"
              @click="selectMarketSource('remote')"
            >
              <Link2 :size="13" :stroke-width="1.8" />
              第三方市场源
            </button>
          </div>
          <!-- 自定义第三方 JSON 目录地址 -->
          <div v-if="marketSource === 'remote'" class="remote-source-row">
            <input
              v-model="remoteSourceUrl"
              placeholder="https://example.com/market.json（标准目录格式：{ items: [...] }）"
              @keyup.enter="searchMarket"
            />
            <button class="btn primary small" :disabled="marketLoading" @click="searchMarket">连接并加载</button>
          </div>
          <div class="market-search-row">
            <input
              v-model="marketQuery"
              placeholder="搜索 MCP / Skill"
              @keyup.enter="searchMarket"
            />
            <select v-model="marketType" @change="searchMarket">
              <option value="">全部类型</option>
              <option value="mcp">MCP</option>
              <option value="skill">Skill</option>
            </select>
            <button class="btn ghost small" :disabled="marketLoading" @click="searchMarket">
              <RefreshCw :size="13" :stroke-width="1.8" :class="{ spin: marketLoading }" />
              刷新
            </button>
          </div>
        </div>

        <!-- 加载中 / 空状态 / 条目列表 -->
        <div v-if="marketLoading && marketItems.length === 0" class="empty-card">
          <div class="empty-icon">
            <Store :size="24" :stroke-width="1.5" />
          </div>
          <h2>正在加载市场条目…</h2>
        </div>
        <div v-else-if="marketItems.length === 0" class="empty-card">
          <div class="empty-icon">
            <Store :size="24" :stroke-width="1.5" />
          </div>
          <h2>{{ marketSource === 'remote' && !remoteSourceUrl.trim() ? '填写第三方市场源地址' : '没有匹配的市场条目' }}</h2>
          <p v-if="marketSource === 'remote' && !remoteSourceUrl.trim()">
            填入返回 { items: [...] } 的 JSON 目录地址，外部来源统一按社区处理并默认不启用。
          </p>
          <p v-else>可以换个关键词，或点击右上角「在线导入」粘贴链接、Git 仓库、本地包或 mcpServers JSON。</p>
        </div>
        <div v-else class="server-list">
          <div v-for="item in marketItems" :key="itemKey(item)" class="server-card market-card-item">
            <div class="server-main">
              <div class="server-info">
                <div class="server-title-row">
                  <span class="server-name">{{ item.name }}</span>
                  <!-- 类型与信任徽标 -->
                  <span class="badge transport">{{ item.type === 'mcp' ? 'MCP' : 'Skill' }}</span>
                  <span class="badge" :class="item.trustLevel">{{ trustLabel(item.trustLevel) }}</span>
                  <span v-if="item.transport" class="badge transport">{{ transportLabel(item.transport) }}</span>
                  <!-- 阶段 25：官方订阅策略徽标 -->
                  <span v-if="isOfficialPolicyItem(item)" class="badge sub-policy">{{ subscriptionPolicyLabel(item) }}</span>
                  <span v-if="item.installed" class="badge enabled">已安装</span>
                </div>
                <div class="skill-desc">{{ item.description }}</div>
                <div class="server-meta">
                  <span>来源：{{ item.sourceName }}</span>
                  <span>发布者：{{ item.publisher }}</span>
                  <span>版本：v{{ item.version }}</span>
                  <span v-if="isOfficialPolicyItem(item)">参考价：{{ formatReferencePrice(item.referencePrice ?? 0) }}</span>
                  <span v-if="item.tools.length > 0">工具：{{ item.tools.join('、') }}</span>
                </div>
                <!-- 阶段 25：当前账号订阅状态 -->
                <div
                  v-if="isOfficialPolicyItem(item)"
                  class="market-sub-state"
                  :class="subscriptionStateClass(latestSubscription(item))"
                >
                  {{ subscriptionStatusText(item) }}
                </div>
                <!-- 权限预览展开区 -->
                <div v-if="expandedMarketKey === itemKey(item)" class="perm-box">
                  <div v-for="(line, idx) in item.permissions.summary" :key="idx" class="perm-line">· {{ line }}</div>
                </div>
              </div>
              <div class="server-actions">
                <button class="btn ghost small" @click="toggleMarketPermissions(item)">
                  {{ expandedMarketKey === itemKey(item) ? '收起权限' : '权限预览' }}
                </button>
                <!-- 阶段 25：官方市场条目先订阅再安装 -->
                <template v-if="isOfficialPolicyItem(item)">
                  <button
                    v-if="!canUseItem(item)"
                    class="btn primary small"
                    :disabled="subscriptionBusyKey === itemKey(item) || latestSubscription(item)?.status === 'pending'"
                    @click="subscribeMarketItem(item)"
                  >
                    {{ subscribeButtonLabel(item) }}
                  </button>
                  <button
                    v-else
                    class="btn primary small"
                    :disabled="item.installed || marketInstallingKey === itemKey(item)"
                    @click="askInstallMarketItem(item)"
                  >
                    {{ item.installed ? '已安装' : marketInstallingKey === itemKey(item) ? '安装中…' : '安装' }}
                  </button>
                </template>
                <!-- 第三方 / 非订阅条目保持直接安装 -->
                <button
                  v-else
                  class="btn primary small"
                  :disabled="item.installed || marketInstallingKey === itemKey(item)"
                  @click="askInstallMarketItem(item)"
                >
                  {{ item.installed ? '已安装' : marketInstallingKey === itemKey(item) ? '安装中…' : '安装' }}
                </button>
                <!-- 平台管理员/开发者可删除云端官方条目（客户租户管理员不显示） -->
                <button
                  v-if="canDeleteMarketItem(item)"
                  class="btn danger small"
                  :disabled="marketDeletingKey === itemKey(item)"
                  @click="deleteOfficialMarketItem(item)"
                >
                  {{ marketDeletingKey === itemKey(item) ? '删除中…' : '删除' }}
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- 最近安装审计预览（完整审计落库 market_install_history） -->
        <div v-if="marketAudits.length > 0" class="audit-box">
          <div class="audit-title">最近市场审计（当前账号）</div>
          <div v-for="audit in marketAudits.slice(0, 5)" :key="audit.id" class="audit-line">
            <span class="badge" :class="audit.trustLevel">{{ trustLabel(audit.trustLevel) }}</span>
            <span>{{ audit.action }} · {{ audit.name || audit.itemId }}</span>
            <span class="audit-meta">{{ audit.decision }} · {{ formatTime(audit.createdAt) }}</span>
          </div>
        </div>
        </template>

        <!-- 阶段 25：我的订阅列表（当前账号独立额度与历史申请） -->
        <div v-else-if="marketView === 'mine'" class="sub-panel">
          <div class="sub-panel-head">
            <div>
              <div class="sub-panel-title">我的订阅</div>
              <div class="sub-panel-desc">订阅与额度按当前账号独立计算；按时间订阅审批通过后按天生效，按次订阅以任务成功完成计 1 次。</div>
            </div>
            <button class="btn ghost small" :disabled="subscriptionLoading" @click="loadMySubscriptions">
              <RefreshCw :size="13" :stroke-width="1.8" :class="{ spin: subscriptionLoading }" />
              刷新
            </button>
          </div>
          <div v-if="subscriptionLoading && mySubscriptions.length === 0" class="empty-card">
            <p>正在读取订阅…</p>
          </div>
          <div v-else-if="mySubscriptions.length === 0" class="empty-card">
            <div class="empty-icon"><ShieldCheck :size="24" :stroke-width="1.5" /></div>
            <h2>还没有订阅记录</h2>
            <p>在「市场浏览」选择官方 MCP 或 Skill，免费订阅直接生效，按时间/按次订阅提交后等待平台管理员审批。</p>
          </div>
          <div v-else class="server-list">
            <div v-for="sub in mySubscriptions" :key="sub.id" class="server-card sub-card">
              <div class="server-main">
                <div class="server-info">
                  <div class="server-title-row">
                    <span class="server-name">{{ sub.itemName || sub.itemId }}</span>
                    <span class="badge transport">{{ sub.itemType === 'mcp' ? 'MCP' : 'Skill' }}</span>
                    <span class="badge sub-policy">{{ subscriptionPolicyLabelOf(sub) }}</span>
                    <span class="badge sub-status" :class="subscriptionStateClass(sub)">{{ subscriptionStatusLabel(sub.status) }}</span>
                  </div>
                  <div class="server-meta">
                    <span>发布者：{{ sub.itemPublisher || '-' }}</span>
                    <span>参考价：{{ formatReferencePrice(sub.referencePrice) }}</span>
                    <span>申请于 {{ formatTime(sub.createdAt) }}</span>
                    <template v-if="sub.subscriptionType === 'time' && sub.expiresAt">
                      <span>到期：{{ formatTime(sub.expiresAt) }}</span>
                    </template>
                    <template v-if="sub.subscriptionType === 'per_task'">
                      <span>已用 {{ sub.usedCalls }} / 共 {{ sub.totalCalls ?? 0 }} 次</span>
                      <span>剩余 {{ sub.remainingCalls ?? 0 }} 次</span>
                    </template>
                  </div>
                  <div v-if="sub.reviewNote" class="sub-note">审批备注：{{ sub.reviewNote }}</div>
                </div>
                <div class="server-actions">
                  <button
                    v-if="sub.status === 'pending'"
                    class="btn ghost small"
                    :disabled="subscriptionBusyKey === `sub:${sub.id}`"
                    @click="cancelMarketSubscription(sub)"
                  >
                    取消申请
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- 阶段 25：平台管理员订阅审批视图 -->
        <div v-else class="sub-panel">
          <div class="sub-panel-head">
            <div>
              <div class="sub-panel-title">订阅审批（平台管理员）</div>
              <div class="sub-panel-desc">按时间、按次订阅需平台管理员审批后生效；免费订阅申请即生效，无需审批。</div>
            </div>
            <button class="btn ghost small" :disabled="subscriptionLoading" @click="loadPendingSubscriptions">
              <RefreshCw :size="13" :stroke-width="1.8" :class="{ spin: subscriptionLoading }" />
              刷新
            </button>
          </div>
          <div v-if="subscriptionLoading && pendingSubscriptions.length === 0" class="empty-card">
            <p>正在读取待审批订阅…</p>
          </div>
          <div v-else-if="pendingSubscriptions.length === 0" class="empty-card">
            <div class="empty-icon"><ShieldCheck :size="24" :stroke-width="1.5" /></div>
            <h2>暂无待审批订阅</h2>
            <p>用户提交按时间或按次订阅申请后会出现在这里。</p>
          </div>
          <div v-else class="server-list">
            <div v-for="sub in pendingSubscriptions" :key="sub.id" class="server-card sub-card">
              <div class="server-main">
                <div class="server-info">
                  <div class="server-title-row">
                    <span class="server-name">{{ sub.itemName || sub.itemId }}</span>
                    <span class="badge transport">{{ sub.itemType === 'mcp' ? 'MCP' : 'Skill' }}</span>
                    <span class="badge sub-policy">{{ subscriptionPolicyLabelOf(sub) }}</span>
                    <span class="badge sub-status pending">待审批</span>
                  </div>
                  <div class="server-meta">
                    <span>申请人：{{ sub.applicantName || sub.userId }}</span>
                    <span>账号：{{ sub.applicantAccount || '-' }}</span>
                    <span>租户：{{ sub.tenantName || sub.tenantId }}</span>
                    <span>参考价：{{ formatReferencePrice(sub.referencePrice) }}</span>
                    <span>申请于 {{ formatTime(sub.createdAt) }}</span>
                  </div>
                  <div class="sub-review-row">
                    <input
                      v-model="reviewNotes[sub.id]"
                      placeholder="审批备注（驳回时必填）"
                      :disabled="reviewBusyId === sub.id"
                    />
                  </div>
                </div>
                <div class="server-actions">
                  <button
                    class="btn ghost small"
                    :disabled="reviewBusyId === sub.id"
                    @click="reviewMarketSubscription(sub, 'reject')"
                  >
                    驳回
                  </button>
                  <button
                    class="btn primary small"
                    :disabled="reviewBusyId === sub.id"
                    @click="reviewMarketSubscription(sub, 'approve')"
                  >
                    {{ reviewBusyId === sub.id ? '处理中…' : '通过' }}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- 能力说明 -->
      <div class="market-hint">
        <ShieldCheck :size="15" :stroke-width="1.8" />
        <span>
          支持官方市场（含管理员上传的官方 MCP / Skill）、第三方 JSON 市场源，以及链接、Git、本地文件夹/ZIP、mcpServers JSON 在线导入；
          导入前先展示权限预览，社区来源统一默认不启用并记录安装审计，启用前仍需再次确认。
        </span>
      </div>
    </template>

    <!-- 添加/编辑 MCP 弹窗 -->
    <div v-if="panel === 'form'" class="modal-mask">
      <div class="modal-card">
        <div class="modal-head">
          <h3>{{ editingId ? '编辑 MCP' : '添加 MCP' }}</h3>
          <button class="icon-btn" @click="closePanel"><X :size="16" /></button>
        </div>
        <div class="form-grid">
          <label class="field">
            <span>名称</span>
            <input v-model="form.name" placeholder="例如：楼盘数据 MCP" />
          </label>
          <label class="field">
            <span>传输协议</span>
            <select v-model="form.transport">
              <option value="stdio">stdio（本地子进程）</option>
              <option value="streamable-http">Streamable HTTP（新版远程标准）</option>
              <option value="sse">HTTP+SSE（旧版兼容）</option>
            </select>
          </label>
          <label class="field">
            <span>信任等级</span>
            <select v-model="form.trustLevel">
              <option value="community">社区来源（默认不启用）</option>
              <option value="verified">平台审核第三方</option>
              <option value="official">官方自营</option>
            </select>
          </label>

          <!-- stdio 专属字段 -->
          <template v-if="form.transport === 'stdio'">
            <label class="field">
              <span>启动命令</span>
              <input v-model="form.command" placeholder="例如：node" />
            </label>
            <label class="field">
              <span>启动参数（每行一个）</span>
              <textarea v-model="form.argsText" rows="3" placeholder="/path/to/server.js" />
            </label>
            <div class="field">
              <span>运行隔离</span>
              <div class="form-tip">stdio 子进程固定在当前账号隔离目录运行，仅继承最小系统环境变量，不再支持自定义工作目录。</div>
            </div>
            <label class="field">
              <span>环境变量（每行 KEY=VALUE，密钥加密保存）</span>
              <textarea v-model="form.envText" rows="3" placeholder="API_KEY=xxx" />
            </label>
          </template>

          <!-- 远程专属字段 -->
          <template v-else>
            <label class="field span-2">
              <span>服务地址</span>
              <input v-model="form.url" placeholder="https://example.com/mcp" />
            </label>
            <label class="field span-2">
              <span>请求头（每行 Key: Value，密钥加密保存）</span>
              <textarea v-model="form.headersText" rows="3" placeholder="Authorization: Bearer xxx" />
            </label>
          </template>

          <!-- 阶段 20F：OAuth 2.1 授权码 + PKCE 连接器（授权后令牌自动注入，优先于静态请求头） -->
          <div class="oauth-box span-2">
            <label class="field oauth-switch">
              <span>OAuth 2.0 授权（浏览器授权 + 自动刷新令牌）</span>
              <input v-model="form.oauthEnabled" type="checkbox" />
            </label>
            <template v-if="form.oauthEnabled">
              <div class="oauth-grid">
                <label class="field">
                  <span>授权端点</span>
                  <input v-model="form.oauthAuthorizeUrl" placeholder="https://idp.example.com/authorize" />
                </label>
                <label class="field">
                  <span>令牌端点</span>
                  <input v-model="form.oauthTokenUrl" placeholder="https://idp.example.com/token" />
                </label>
                <label class="field">
                  <span>客户端 ID</span>
                  <input v-model="form.oauthClientId" placeholder="从第三方开发者后台获取" />
                </label>
                <label class="field">
                  <span>客户端密钥（留空表示公共客户端；已保存则留空不改）</span>
                  <input v-model="form.oauthClientSecret" type="password" placeholder="可选" />
                </label>
                <label class="field">
                  <span>Scope（空格分隔）</span>
                  <input v-model="form.oauthScopes" placeholder="openid profile" />
                </label>
                <label class="field">
                  <span>固定回调端口（0 = 随机端口）</span>
                  <input v-model.number="form.oauthCallbackPort" type="number" min="0" max="65535" />
                </label>
              </div>
              <div v-if="editingId" class="oauth-actions">
                <button class="btn ghost" :disabled="oauthBusy" @click="startOAuth">立即授权</button>
                <button class="btn ghost" :disabled="oauthBusy" @click="revokeOAuth">撤销授权</button>
                <span class="form-tip">授权状态：{{ oauthTokenLabel }}</span>
              </div>
              <div v-else class="form-tip">先保存配置，再在列表中点「编辑」执行浏览器授权。</div>
            </template>
          </div>
          <div v-if="editingId" class="form-tip span-2">
            编辑时环境变量与请求头留空表示保持原值不变。
          </div>
        </div>
        <div class="modal-actions">
          <button class="btn ghost" @click="closePanel">取消</button>
          <button class="btn primary" :disabled="saving" @click="saveForm">
            {{ saving ? '保存中…' : '保存' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 在线导入弹窗：按目标类型 MCP / Skill 过滤来源方式，先解析权限预览再确认安装 -->
    <div v-if="panel === 'import'" class="modal-mask">
      <div class="modal-card modal-card-wide">
        <div class="modal-head">
          <h3>{{ importTarget === 'mcp' ? '导入 MCP' : importTarget === 'skill' ? '导入 Skill' : '在线导入 MCP / Skill' }}</h3>
          <button class="icon-btn" @click="closePanel"><X :size="16" /></button>
        </div>
        <!-- 导入方式切换：Skill 只展示适用来源，不出现 mcpServers JSON 选项 -->
        <div class="import-kind-tabs">
          <button
            v-for="option in importKindOptions"
            :key="option.kind"
            class="import-kind-btn"
            :class="{ active: importKind === option.kind }"
            @click="selectImportKind(option.kind)"
          >
            <component :is="option.icon" :size="13" :stroke-width="1.8" />
            {{ option.label }}
          </button>
        </div>
        <p class="import-tip">{{ importKindTip }}</p>
        <!-- 链接 / Git 输入框 -->
        <input
          v-if="importKind === 'url' || importKind === 'git'"
          v-model="importValue"
          class="import-input"
          :placeholder="importKind === 'url' ? (importTarget === 'mcp' ? 'https://example.com/mcp.json' : 'https://example.com/skill.zip') : 'https://github.com/user/skill-repo.git'"
          @keyup.enter="previewOnlineImport"
        />
        <!-- mcpServers JSON 文本域 + 读取本地 JSON 文件（仅 MCP 目标展示） -->
        <div v-else-if="importKind === 'json'" class="import-json-box">
          <textarea
            v-model="importValue"
            class="import-area"
            rows="12"
            placeholder='{
  "mcpServers": {
    "demo": {
      "command": "node",
      "args": ["/path/to/server.js"],
      "env": {}
    }
  }
}'
          />
          <div class="import-json-actions">
            <label class="btn ghost small json-file-label">
              读取本地 JSON 文件
              <input type="file" accept=".json,application/json" class="hidden-file-input" @change="readLocalJsonIntoImport" />
            </label>
            <span class="import-json-hint">也可以直接把本地 .json 内容粘贴到上方</span>
          </div>
        </div>
        <!-- 本地文件夹 / ZIP 由主进程弹系统选择框 -->
        <div v-else class="local-pick-box">
          <p>{{ importPickTip }}</p>
        </div>
        <div class="modal-actions">
          <button class="btn ghost" @click="closePanel">取消</button>
          <button class="btn primary" :disabled="importing" @click="previewOnlineImport">
            {{ importing ? '解析中…' : importKind === 'folder' || importKind === 'zip' ? '选择并解析' : '解析预览' }}
          </button>
        </div>
        <!-- 弹窗内提示：避免错误提示条被遮罩盖住导致用户看不到失败原因 -->
        <div v-if="importNotice" class="notice modal-notice" :class="importNotice.type">
          <span>{{ importNotice.text }}</span>
        </div>
        <!-- 解析候选与权限预览 -->
        <div v-if="importCandidates.length > 0" class="import-preview-list">
          <div class="import-preview-title">解析结果（逐项确认权限后才会安装）</div>
          <div v-for="candidate in importCandidates" :key="candidate.token" class="import-candidate">
            <div class="server-title-row">
              <span class="server-name">{{ candidate.name }}</span>
              <span class="badge transport">{{ candidate.type === 'mcp' ? 'MCP' : 'Skill' }}</span>
              <span class="badge community">社区</span>
              <span v-if="!candidate.installable" class="badge danger">不可安装</span>
            </div>
            <div class="skill-desc">{{ candidate.description }}</div>
            <div class="server-meta">
              <span>来源：{{ candidate.sourceName }}</span>
              <span>版本：v{{ candidate.version }}</span>
              <span v-if="candidate.commandPreview">命令：{{ candidate.commandPreview }}</span>
              <span v-if="candidate.urlPreview">地址：{{ candidate.urlPreview }}</span>
            </div>
            <div class="perm-box">
              <div v-for="(line, idx) in candidate.permissions.summary" :key="idx" class="perm-line">· {{ line }}</div>
              <div v-for="(warning, idx) in candidate.warnings" :key="`w-${idx}`" class="perm-line warn">! {{ warning }}</div>
              <div v-for="(issue, idx) in candidate.issues" :key="`i-${idx}`" class="perm-line issue">× {{ issue }}</div>
            </div>
            <div class="candidate-actions">
              <button
                class="btn primary small"
                :disabled="!candidate.installable || committingToken === candidate.token"
                @click="askCommitImport(candidate)"
              >
                {{ committingToken === candidate.token ? '安装中…' : candidate.installable ? '确认权限并安装' : '请先修复检查问题' }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 管理员上传官方条目弹窗：来源方式与在线导入一致，先解析权限预览再按订阅策略上传 -->
    <div v-if="officialUploadKind" class="modal-mask">
      <div class="modal-card modal-card-wide official-upload-card">
        <div class="modal-head">
          <h3>{{ officialUploadKind === 'mcp' ? '上传官方 MCP' : '上传官方 Skill' }}</h3>
          <button class="icon-btn" :disabled="officialUploading || officialImporting" @click="closeOfficialUpload">
            <X :size="16" />
          </button>
        </div>
        <p class="official-upload-intro">
          {{
            officialUploadKind === 'mcp'
              ? '支持链接、Git 仓库、mcpServers JSON、本地文件夹或 ZIP。解析后先展示权限预览，确认后再按订阅设置上传到云栖官方市场。'
              : '支持链接、Git 仓库、本地文件夹或 ZIP（包内需包含 SKILL.md）。解析后先做安全扫描与权限预览，确认后再按订阅设置上传到云栖官方市场。'
          }}
        </p>
        <!-- 格式模板默认收起，避免长模板把来源选择与订阅设置挤出首屏 -->
        <details class="official-template-details">
          <summary>查看格式说明与模板（可复制或下载）</summary>
          <!-- 官方 MCP 模板说明 -->
          <template v-if="officialUploadKind === 'mcp'">
            <div class="template-toolbar">
              <span class="template-label">MCP JSON 格式模板</span>
              <div class="template-actions">
                <button class="btn ghost small" @click="copyOfficialTemplate">复制模板</button>
                <button class="btn ghost small" :disabled="templateSaving" @click="saveOfficialTemplate">
                  {{ templateSaving ? '保存中…' : '下载 JSON 模板' }}
                </button>
              </div>
            </div>
            <pre class="template-code">{{ officialMcpTemplate }}</pre>
            <ul class="official-upload-notes">
              <li>根节点使用 <code>mcpServers</code>，键名就是市场展示名称；也兼容 <code>servers</code> 或单个服务对象。</li>
              <li>远程服务填写 <code>url</code>，<code>type</code> 可选 <code>streamable-http</code>（默认）或 <code>sse</code>。</li>
              <li>本地服务填写 <code>command</code> 与 <code>args</code>，例如 <code>node</code> 或 <code>npx</code>。</li>
              <li>可选扩展字段：<code>description</code>、<code>version</code>、<code>publisher</code>、<code>tools</code>（字符串数组）。</li>
              <li><code>env</code> 与 <code>headers</code> 只上传键名，不上传密钥值；成员安装后需要自行补充密钥。</li>
            </ul>
          </template>
          <!-- 官方 Skill 模板说明 -->
          <template v-else>
            <div class="template-toolbar">
              <span class="template-label">SKILL.md 格式模板（包内必需）</span>
              <div class="template-actions">
                <button class="btn ghost small" @click="copyOfficialTemplate">复制 SKILL.md</button>
                <button class="btn ghost small" :disabled="templateSaving" @click="saveOfficialTemplate">
                  {{ templateSaving ? '保存中…' : '下载 ZIP 模板' }}
                </button>
              </div>
            </div>
            <pre class="template-code">{{ officialSkillMdTemplate }}</pre>
            <div class="skill-tree-box">
              <div class="template-label">ZIP 目录结构（推荐单层目录，安装时会按 SKILL.md 的 name 自动归档）</div>
              <pre class="template-code compact">{{ officialSkillTreeTemplate }}</pre>
            </div>
            <ul class="official-upload-notes">
              <li>包内必须有 <code>SKILL.md</code>，可放在根目录或唯一的顶层目录中；顶层目录名可以与 <code>name</code> 不同。</li>
              <li><code>name</code> 只能包含小写字母、数字与连字符，最长 64 字符；<code>description</code> 必填且不超过 1024 字符。</li>
              <li>可选 <code>manifest.json</code> 补充版本号与工具白名单，例如 <code>{"name":"my-skill","version":"1.0.0","tools":[]}</code>。</li>
              <li>允许 md、json、txt、yaml、yml、csv、py、sh 与 png、jpg、jpeg、gif、webp、svg 文件。</li>
              <li>限制：上传包不超过 20MB、文件数不超过 1000、解压后不超过 100MB；本地安全扫描上限为 500 个文件、50MB。</li>
              <li>禁止符号链接、路径穿越与硬编码密钥（例如 <code>sk-...</code>、<code>password=...</code>）。</li>
            </ul>
          </template>
        </details>
        <!-- 上传来源方式：MCP 支持 5 种，Skill 支持 4 种（不展示 mcpServers JSON） -->
        <div class="import-kind-tabs">
          <button
            v-for="option in officialImportKindOptions"
            :key="option.kind"
            class="import-kind-btn"
            :class="{ active: officialImportKind === option.kind }"
            @click="selectOfficialImportKind(option.kind)"
          >
            <component :is="option.icon" :size="13" :stroke-width="1.8" />
            {{ option.label }}
          </button>
        </div>
        <p class="import-tip">{{ officialImportKindTip }}</p>
        <!-- 链接 / Git 输入框 -->
        <input
          v-if="officialImportKind === 'url' || officialImportKind === 'git'"
          v-model="officialImportValue"
          class="import-input"
          :placeholder="officialImportKind === 'url' ? (officialUploadKind === 'mcp' ? 'https://example.com/mcp.json' : 'https://example.com/skill.zip') : 'https://github.com/user/skill-repo.git'"
          @keyup.enter="previewOfficialImport"
        />
        <!-- mcpServers JSON 文本域 + 读取本地 JSON 文件 -->
        <div v-else-if="officialImportKind === 'json'" class="import-json-box">
          <textarea
            v-model="officialImportValue"
            class="import-area"
            rows="10"
            placeholder='{
  "mcpServers": {
    "your-mcp": {
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer <上传时只保留键名>" },
      "description": "远程 Streamable HTTP MCP 服务"
    }
  }
}'
          />
          <div class="import-json-actions">
            <label class="btn ghost small json-file-label">
              读取本地 JSON 文件
              <input type="file" accept=".json,application/json" class="hidden-file-input" @change="readLocalJsonIntoOfficial" />
            </label>
            <span class="import-json-hint">也可以直接把本地 .json 内容粘贴到上方</span>
          </div>
        </div>
        <!-- 本地文件夹 / ZIP 选择由主进程弹系统选择框 -->
        <div v-else class="local-pick-box">
          <p>{{ officialImportPickTip }}</p>
        </div>
        <!-- 解析预览按钮 -->
        <div class="modal-actions">
          <button class="btn ghost" :disabled="officialUploading || officialImporting" @click="closeOfficialUpload">取消</button>
          <button class="btn primary" :disabled="officialImporting || officialUploading" @click="previewOfficialImport">
            {{ officialImporting ? '解析中…' : officialImportKind === 'folder' || officialImportKind === 'zip' ? '选择并解析' : '解析预览' }}
          </button>
        </div>
        <!-- 弹窗内提示：解析与上传结果都在弹窗内可见，不被遮罩挡住 -->
        <div v-if="officialUploadNotice" class="notice modal-notice" :class="officialUploadNotice.type">
          <span>{{ officialUploadNotice.text }}</span>
        </div>
        <!-- 阶段 25：官方条目订阅策略配置（免费 / 按时间 / 按次），在确认上传前设置 -->
        <div class="upload-policy-box">
          <div class="template-label">订阅设置（MCP 与 Skill 共用同一套规则）</div>
          <div class="policy-options">
            <label class="policy-option">
              <input v-model="officialPolicy.subscriptionType" type="radio" value="free" />
              <span>免费订阅</span>
            </label>
            <label class="policy-option">
              <input v-model="officialPolicy.subscriptionType" type="radio" value="time" />
              <span>按时间订阅</span>
            </label>
            <label class="policy-option">
              <input v-model="officialPolicy.subscriptionType" type="radio" value="per_task" />
              <span>按次订阅</span>
            </label>
          </div>
          <div v-if="officialPolicy.subscriptionType === 'time'" class="policy-fields">
            <label class="policy-field">
              <span>有效天数</span>
              <input v-model.number="officialPolicy.durationDays" type="number" min="1" max="3650" step="1" />
            </label>
            <label class="policy-field">
              <span>参考价（元）</span>
              <input v-model.number="officialPolicy.referencePrice" type="number" min="0" step="1" />
            </label>
          </div>
          <div v-else-if="officialPolicy.subscriptionType === 'per_task'" class="policy-fields">
            <label class="policy-field">
              <span>每人总次数</span>
              <input v-model.number="officialPolicy.totalCalls" type="number" min="1" max="1000000" step="1" />
            </label>
            <label class="policy-field">
              <span>参考价（元）</span>
              <input v-model.number="officialPolicy.referencePrice" type="number" min="0" step="1" />
            </label>
          </div>
          <div class="policy-tip">
            免费订阅提交即生效；按时间、按次订阅需平台管理员审批。额度按每个用户独立计算；按次以「任务成功完成」计 1 次（同一任务内重复使用同一条目不重复扣，失败/取消不扣），用完可重新申请。参考价仅展示，首期不走在线支付。
          </div>
        </div>
        <!-- 解析候选：逐项确认权限并上传官方市场 -->
        <div v-if="officialImportCandidates.length > 0" class="import-preview-list">
          <div class="import-preview-title">解析结果（逐项确认权限后上传，上传前不会写入市场）</div>
          <div v-for="candidate in officialImportCandidates" :key="candidate.token" class="import-candidate">
            <div class="server-title-row">
              <span class="server-name">{{ candidate.name }}</span>
              <span class="badge transport">{{ candidate.type === 'mcp' ? 'MCP' : 'Skill' }}</span>
              <span class="badge official">待上传官方</span>
              <span v-if="!candidate.installable" class="badge danger">不可上传</span>
            </div>
            <div class="skill-desc">{{ candidate.description }}</div>
            <div class="server-meta">
              <span>来源：{{ candidate.sourceName }}</span>
              <span>版本：v{{ candidate.version }}</span>
              <span v-if="candidate.commandPreview">命令：{{ candidate.commandPreview }}</span>
              <span v-if="candidate.urlPreview">地址：{{ candidate.urlPreview }}</span>
            </div>
            <div class="perm-box">
              <div v-for="(line, idx) in candidate.permissions.summary" :key="idx" class="perm-line">· {{ line }}</div>
              <div v-for="(warning, idx) in candidate.warnings" :key="`w-${idx}`" class="perm-line warn">! {{ warning }}</div>
              <div v-for="(issue, idx) in candidate.issues" :key="`i-${idx}`" class="perm-line issue">× {{ issue }}</div>
            </div>
            <div class="candidate-actions">
              <button
                class="btn primary small"
                :disabled="!candidate.installable || officialUploading"
                @click="uploadOfficialCandidate(candidate)"
              >
                {{ uploadingCandidateToken === candidate.token ? '上传中…' : candidate.installable ? '确认上传官方' : '请先修复检查问题' }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 权限确认弹窗：官方/认证来源直接确认，社区来源必须勾选已阅读权限说明 -->
    <div v-if="confirmState" class="modal-mask confirm-mask">
      <div class="modal-card confirm-card">
        <div class="modal-head">
          <h3>{{ confirmState.title }}</h3>
          <button class="icon-btn" @click="confirmState = null"><X :size="16" /></button>
        </div>
        <div class="confirm-target">
          <span class="server-name">{{ confirmState.name }}</span>
          <span class="badge" :class="confirmState.trustLevel">{{ trustLabel(confirmState.trustLevel) }}</span>
        </div>
        <!-- 确认步骤失败时在弹窗内显示原因，避免全局提示条被两层遮罩挡住 -->
        <div v-if="confirmError" class="notice modal-notice error">
          <span>{{ confirmError }}</span>
        </div>
        <div class="perm-box confirm-perm">
          <div v-for="(line, idx) in confirmState.summary" :key="idx" class="perm-line">· {{ line }}</div>
        </div>
        <div v-if="confirmState.trustLevel === 'community'" class="community-warning">
          <template v-if="confirmState.action === 'enable'">
            该条目来自社区；启用后模型可调用其能力并可能访问本地进程、环境变量或网络，工具调用会走权限门控，敏感操作逐次请求授权并写入审计。
          </template>
          <template v-else>
            社区来源安装后默认不启用；启用前仍需确认，工具调用会走权限门控，敏感操作逐次请求授权并写入审计。
          </template>
        </div>
        <label v-if="confirmState.trustLevel === 'community'" class="confirm-check">
          <input v-model="confirmAck" type="checkbox" />
          {{ confirmState.action === 'enable' ? '我已阅读以上权限说明，确认启用该社区来源' : '我已阅读以上权限说明，确认从该社区来源安装' }}
        </label>
        <div class="modal-actions">
          <button class="btn ghost" :disabled="confirming" @click="confirmState = null">取消</button>
          <button
            class="btn primary"
            :disabled="confirming || (confirmState.trustLevel === 'community' && !confirmAck)"
            @click="runConfirm"
          >
            {{ confirming ? (confirmState.action === 'enable' ? '启用中…' : '安装中…') : (confirmState.action === 'enable' ? '确认启用' : '确认安装') }}
          </button>
        </div>
      </div>
    </div>
  </PageContainer>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
// 统一页面容器：复用全局页面宽度与响应式留白规范
import PageContainer from '../layout/PageContainer.vue'
// 全局自定义确认弹窗
import { askConfirm } from '../../composables/confirm'
import {
  Plus,
  X,
  RefreshCw,
  Wrench,
  Pencil,
  Trash2,
  Puzzle,
  ShieldCheck,
  BookOpen,
  FileArchive,
  Store,
  Link2,
  GitBranch,
  FileJson,
  FolderOpen,
  Upload
} from 'lucide-vue-next'
import { useAuthStore } from '../../stores/auth'
import type {
  MarketAuditRecord,
  MarketImportCandidate,
  MarketImportKind,
  MarketItem,
  MarketItemType,
  MarketSubscriptionType,
  MarketSubscriptionView,
  OfficialMarketUploadPolicy,
  McpServerInput,
  McpServerView,
  McpToolView,
  McpTransportKind,
  McpTrustLevel,
  SkillDetailView,
  SkillPackageView
} from '@shared/models'
// 管理员上传官方 MCP / Skill 的格式模板（与主进程下载文件共用同一份内容）
import {
  OFFICIAL_MCP_TEMPLATE,
  OFFICIAL_SKILL_MD_TEMPLATE,
  OFFICIAL_SKILL_TREE_TEMPLATE,
  type OfficialUploadKind
} from '@shared/official-market-templates'

// 嵌入模式：设置弹窗里使用时隐藏自带大标题、去掉外层滚动和边距（由设置弹窗统一滚动）
const props = withDefaults(defineProps<{ embedded?: boolean }>(), { embedded: false })
// 当前登录账号仓库：读取角色权限决定是否展示管理员上传入口
const auth = useAuthStore()
// 是否可上传官方 MCP（阶段 21G-3：仅平台管理员与平台开发者拥有 platform.market.upload，客户管理员只有租户内启用权限）
const canManageMcp = computed(() => auth.hasPermission('platform.market.upload'))
// 是否可上传官方 Skill（同上，官方上传权限只属于平台层角色）
const canManageSkill = computed(() => auth.hasPermission('platform.market.upload'))
// 阶段 25：是否可审批市场订阅（仅平台管理员拥有 platform.market.approve）
const canApproveSubscriptions = computed(() => auth.hasPermission('platform.market.approve'))
// 阶段 25：管理员上传官方条目时的订阅策略表单
const officialPolicy = reactive<{
  subscriptionType: MarketSubscriptionType
  durationDays: number
  totalCalls: number
  referencePrice: number
}>({
  subscriptionType: 'free',
  durationDays: 30,
  totalCalls: 100,
  referencePrice: 0
})
// 官方市场内容上传进行中
const officialUploading = ref(false)
// 当前打开的管理员上传弹窗类型：空字符串表示关闭
const officialUploadKind = ref<'' | OfficialUploadKind>('')
// 官方上传弹窗：当前来源方式（与在线导入共用方式集合，按类型过滤 JSON 选项）
const officialImportKind = ref<MarketImportKind>('json')
// 官方上传弹窗：URL / Git / JSON 输入值
const officialImportValue = ref('')
// 官方上传弹窗：解析出的候选（只在主进程暂存，确认后逐项上传）
const officialImportCandidates = ref<MarketImportCandidate[]>([])
// 官方上传弹窗：解析中状态
const officialImporting = ref(false)
// 官方上传弹窗：当前正在上传的候选 token
const uploadingCandidateToken = ref('')
// 官方上传弹窗内提示（解析/上传错误在弹窗内直接可见）
const officialUploadNotice = ref<{ type: 'ok' | 'error'; text: string } | null>(null)
// 模板文件保存中
const templateSaving = ref(false)
// 官方 MCP JSON 模板文本（界面展示与下载一致）
const officialMcpTemplate = OFFICIAL_MCP_TEMPLATE
// 官方 Skill 的 SKILL.md 模板文本
const officialSkillMdTemplate = OFFICIAL_SKILL_MD_TEMPLATE
// 官方 Skill ZIP 推荐目录结构说明
const officialSkillTreeTemplate = OFFICIAL_SKILL_TREE_TEMPLATE

// 当前页签：MCP 服务器 / Skill 包 / 市场
const activeTab = ref<'mcp' | 'skill' | 'market'>('mcp')
// MCP 配置列表
const servers = ref<McpServerView[]>([])
// Skill 包列表
const skills = ref<SkillPackageView[]>([])
// Skill 导入/操作进行中
const skillBusy = ref(false)
// 当前展开说明的 Skill ID
const skillDetailId = ref('')
// 展开的 Skill 详情
const skillDetail = ref<SkillDetailView | null>(null)
// Skill 详情加载中
const skillDetailLoading = ref(false)
// 是否有全局请求进行中
const busy = ref(false)
// 保存中状态
const saving = ref(false)
// 导入中状态
const importing = ref(false)
// 当前正在测试的配置 ID
const testingId = ref('')
// 顶部提示条
const notice = ref<{ type: 'ok' | 'error'; text: string } | null>(null)
// 弹窗面板状态
const panel = ref<'none' | 'form' | 'import'>('none')
// 市场页状态：当前来源（official / remote）
const marketSource = ref<'official' | 'remote'>('official')
// 第三方 JSON 市场源地址
const remoteSourceUrl = ref('')
// 市场搜索关键词
const marketQuery = ref('')
// 市场类型过滤
const marketType = ref<'' | MarketItemType>('')
// 市场条目列表
const marketItems = ref<MarketItem[]>([])
// 市场搜索/加载中
const marketLoading = ref(false)
// 当前展开权限预览的市场条目标识
const expandedMarketKey = ref('')
// 当前正在安装的市场条目标识
const marketInstallingKey = ref('')
// 当前正在删除的官方市场条目标识
const marketDeletingKey = ref('')
// 当前账号最近市场审计记录
const marketAudits = ref<MarketAuditRecord[]>([])
// 阶段 25：市场子视图（浏览 / 我的订阅 / 平台审批）
const marketView = ref<'browse' | 'mine' | 'approval'>('browse')
// 阶段 25：当前账号自己的订阅列表
const mySubscriptions = ref<MarketSubscriptionView[]>([])
// 阶段 25：平台管理员待审批订阅列表
const pendingSubscriptions = ref<MarketSubscriptionView[]>([])
// 阶段 25：订阅列表加载中
const subscriptionLoading = ref(false)
// 阶段 25：订阅申请/取消进行中的条目键
const subscriptionBusyKey = ref('')
// 阶段 25：订阅审批处理中的记录 ID
const reviewBusyId = ref('')
// 阶段 25：每条待审批订阅的备注输入
const reviewNotes = ref<Record<string, string>>({})
// 在线导入方式
const importKind = ref<MarketImportKind>('json')
// 在线导入目标类型（空表示兼容旧版混合导入；MCP / Skill 入口传入后限制来源与解析结果）
const importTarget = ref<'' | MarketItemType>('')
// 在线导入输入值（URL / Git / JSON 文本）
const importValue = ref('')
// 在线导入解析出的候选
const importCandidates = ref<MarketImportCandidate[]>([])
// 在线导入弹窗内提示（解析/安装错误不被遮罩挡住）
const importNotice = ref<{ type: 'ok' | 'error'; text: string } | null>(null)
// 当前正在提交安装的候选 token
const committingToken = ref('')
// 权限确认弹窗状态
const confirmState = ref<{
  title: string
  name: string
  trustLevel: McpTrustLevel
  // 本次确认动作：安装（install）或启用（enable），用于区分社区警示与按钮文案
  action: 'install' | 'enable'
  summary: string[]
  run: () => Promise<boolean>
} | null>(null)
// 每次重新打开确认弹窗时清空上一次错误提示
watch(confirmState, () => {
  confirmError.value = ''
})
// 社区来源确认勾选
const confirmAck = ref(false)
// 确认弹窗内错误提示（安装/启用失败时在弹窗内可见，避免被遮罩挡住）
const confirmError = ref('')
// 确认安装进行中
const confirming = ref(false)
// 全部导入来源方式定义（在线导入与官方上传共用同一份选项，避免两处维护出差异）
const allImportKindOptions: Array<{
  kind: MarketImportKind
  label: string
  icon: typeof Link2
}> = [
  { kind: 'url', label: '链接', icon: Link2 },
  { kind: 'git', label: 'Git 仓库', icon: GitBranch },
  { kind: 'json', label: 'mcpServers JSON', icon: FileJson },
  { kind: 'folder', label: '本地文件夹', icon: FolderOpen },
  { kind: 'zip', label: '本地 ZIP', icon: FileArchive }
]
// 按目标类型筛选项：Skill 不支持 mcpServers JSON，MCP 与混合模式保留全部
function importOptionsFor(target: '' | MarketItemType): Array<{
  kind: MarketImportKind
  label: string
  icon: typeof Link2
}> {
  // Skill 目标过滤掉 JSON 选项，避免把 MCP 配置误导入 Skill 入口
  if (target === 'skill') return allImportKindOptions.filter((option) => option.kind !== 'json')
  // 其余返回全部方式
  return allImportKindOptions
}
// 在线导入方式选项（按当前目标动态变化）
const importKindOptions = computed(() => importOptionsFor(importTarget.value))
// 官方上传来源方式选项（按当前上传类型动态变化）
const officialImportKindOptions = computed(() => importOptionsFor(officialUploadKind.value))
// 生成来源方式说明：在线导入与官方上传共用，仅措辞按场景区分
function buildImportKindTip(kind: MarketImportKind, target: '' | MarketItemType, official: boolean): string {
  // 目标是否为 Skill（官方弹窗传 'skill'，在线导入读 importTarget）
  const skill = target === 'skill'
  // 链接说明
  if (kind === 'url') {
    // MCP 与 Skill 内容类型不同
    if (skill) return '支持指向 Skill ZIP 包的 http/https 链接；解析后先做安全扫描与权限预览。'
    // MCP 链接可返回 JSON 或 ZIP
    return '支持指向 mcpServers JSON 或包含 mcp.json 的 ZIP 包的 http/https 链接；解析后展示权限预览。'
  }
  // Git 仓库说明
  if (kind === 'git') {
    // Skill 只识别 SKILL.md
    if (skill) return '浅克隆 Git 仓库并识别根部或唯一子目录的 SKILL.md；目录名可不同于 name，安装/上传时自动按 name 归档。'
    // MCP 识别配置或 Skill（在线混合模式下提示更完整）
    return '浅克隆 Git 仓库并识别根目录 mcp.json / .mcp.json / mcpServers.json / mcp-config.json。'
  }
  // mcpServers JSON 说明
  if (kind === 'json') return '粘贴或读取 Cursor / Claude 风格 mcpServers JSON；密钥值只在主进程内存暂存，预览不展示明文。'
  // 本地文件夹说明
  if (kind === 'folder') {
    // MCP 文件夹
    if (!skill) return '选择本地文件夹（根目录需包含 mcp.json / .mcp.json / mcpServers.json / mcp-config.json）。'
    // Skill 文件夹
    return `选择包含 SKILL.md 的 Skill 文件夹（目录名无需等于 name，${official ? '上传时会自动按 name 打包' : '安装时会自动按 name 归档'}）。`
  }
  // 本地 ZIP 说明
  if (skill) return '选择包含 SKILL.md 的 ZIP 包；会先做路径穿越、文件类型与硬编码密钥静态检查。'
  // MCP ZIP 说明
  return '选择包含 mcp.json 等 MCP 配置文件的 ZIP 包；会先做路径穿越与文件类型静态检查。'
}
// 在线导入当前方式说明
const importKindTip = computed(() => buildImportKindTip(importKind.value, importTarget.value, false))
// 官方上传当前方式说明
const officialImportKindTip = computed(() =>
  buildImportKindTip(officialImportKind.value, officialUploadKind.value || '', true)
)
// 生成本地文件夹 / ZIP 选择提示文案
function buildPickTip(kind: MarketImportKind, target: '' | MarketItemType, official: boolean): string {
  // 是否 Skill 目标
  const skill = target === 'skill'
  // 文件夹说明
  const folderDesc = skill
    ? 'Skill 文件夹（需包含 SKILL.md，目录名可不同于 name）'
    : 'MCP 文件夹（根目录需包含 mcp.json / .mcp.json / mcpServers.json / mcp-config.json）'
  // ZIP 说明
  const zipDesc = skill ? ' Skill ZIP 包（需包含 SKILL.md）' : ' ZIP 包（需包含 mcp.json 等 MCP 配置文件）'
  // 动作描述按场景区分
  const suffix = official ? '解析后展示安全扫描与权限预览，确认后按订阅设置上传。' : '解析后先展示静态检查结果与权限预览，确认后才会安装，社区来源默认不启用。'
  // 返回完整提示
  return `点击下方按钮选择本地${kind === 'folder' ? folderDesc : zipDesc}，${suffix}`
}
// 在线导入本地选择提示
const importPickTip = computed(() => buildPickTip(importKind.value, importTarget.value, false))
// 官方上传本地选择提示
const officialImportPickTip = computed(() =>
  buildPickTip(officialImportKind.value, officialUploadKind.value || '', true)
)
// 当前展开工具列表的 MCP ID
const toolsOpenId = ref('')
// 工具加载状态
const toolsLoading = ref(false)
// 每个 MCP 的工具缓存
const toolsByServer = reactive<Record<string, McpToolView[]>>({})
// 正在编辑的 MCP ID
const editingId = ref('')

// 添加/编辑表单状态
const form = reactive({
  name: '',
  transport: 'stdio' as McpTransportKind,
  trustLevel: 'community' as McpTrustLevel,
  command: '',
  argsText: '',
  cwd: '',
  envText: '',
  url: '',
  headersText: '',
  // 阶段 20F：OAuth 2.1 设置
  oauthEnabled: false,
  oauthAuthorizeUrl: '',
  oauthTokenUrl: '',
  oauthClientId: '',
  oauthClientSecret: '',
  oauthScopes: '',
  oauthCallbackPort: 0
})

// 阶段 20F：OAuth 授权操作状态与凭证状态
const oauthBusy = ref(false)
const oauthTokenStatus = ref<'none' | 'valid' | 'expired' | 'missing'>('none')

// 阶段 20F：OAuth 凭证状态中文文案
const oauthTokenLabel = computed(() => {
  if (oauthTokenStatus.value === 'valid') return '已授权（有效）'
  if (oauthTokenStatus.value === 'expired') return '已过期（连接时自动刷新，失败需重新授权）'
  return '未授权'
})

// 显示提示：固定浮层 toast，任何滚动位置都能看到
function showNotice(type: 'ok' | 'error', text: string): void {
  // 写入提示条
  notice.value = { type, text }
  // 失败提示停留更久，方便看清原因；成功提示 5 秒后自动消失
  setTimeout(
    () => {
      if (notice.value?.text === text) notice.value = null
    },
    type === 'error' ? 8000 : 5000
  )
}

// 传输协议中文名
function transportLabel(transport: McpTransportKind): string {
  if (transport === 'stdio') return 'stdio'
  if (transport === 'streamable-http') return 'Streamable HTTP'
  return 'HTTP+SSE（兼容）'
}

// 信任等级中文名
function trustLabel(level: McpTrustLevel): string {
  if (level === 'official') return '官方'
  if (level === 'verified') return '认证第三方'
  return '社区'
}

// 连接状态中文名
function statusLabel(status: McpServerView['status']): string {
  if (status === 'connected') return '已连接'
  if (status === 'error') return '连接异常'
  return '未连接'
}

// Skill 来源中文名
function sourceLabel(source: string): string {
  if (source === 'local-folder') return '本地文件夹'
  if (source === 'local-zip') return '本地 ZIP'
  if (source === 'market:official') return '云栖官方市场'
  if (source === 'market:remote') return '第三方市场源'
  if (source === 'community-json') return 'mcpServers JSON'
  if (source === 'url-import') return '链接导入'
  if (source === 'git-import') return 'Git 仓库导入'
  if (source === 'folder-import') return '本地文件夹导入'
  if (source === 'zip-import') return '本地 ZIP 导入'
  return source || '手动'
}

// ISO 时间转本地可读文本
function formatTime(value: string): string {
  // 空值显示未知
  if (!value) return '—'
  // 尝试格式化，失败原样返回
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

// 阶段 21L：未登录时的登录引导按钮——派发全局事件，由主布局打开登录弹窗（组件不依赖布局内部状态）
function requestLogin(): void {
  // 通知 AppLayout 打开登录弹窗
  window.dispatchEvent(new CustomEvent('fang-open-login'))
}

// 阶段 21L：清空所有账号级本地状态，登出或切换账号时避免把上一个账号的数据留在界面
function resetAccountState(): void {
  // 已装 MCP 列表
  servers.value = []
  // 已装 Skill 列表
  skills.value = []
  // 市场条目列表
  marketItems.value = []
  // 当前账号最近市场审计
  marketAudits.value = []
  // 顶部提示
  notice.value = null
  // 任何打开中的表单/导入面板
  panel.value = 'none'
  // 展开的权限预览
  expandedMarketKey.value = ''
  // 安装中标记
  marketInstallingKey.value = ''
  // 在线导入候选、提示与提交中标记
  importCandidates.value = []
  importNotice.value = null
  committingToken.value = ''
  // 管理员上传官方条目弹窗、候选与提示
  officialUploadKind.value = ''
  officialImportValue.value = ''
  officialImportCandidates.value = []
  officialUploadNotice.value = null
  uploadingCandidateToken.value = ''
  // 权限确认弹窗状态与勾选、错误、确认中标记
  confirmState.value = null
  confirmAck.value = false
  confirmError.value = ''
  confirming.value = false
}

// 加载当前账号 MCP 列表
async function loadServers(): Promise<void> {
  // 阶段 21L：未登录不读取账号数据，直接清空
  if (!auth.userId) {
    servers.value = []
    return
  }
  // 拉取列表（主进程做登录鉴权与账号隔离）
  const list = await window.api.mcp.list()
  // 更新状态
  servers.value = list
}

// 加载当前账号 Skill 列表
async function loadSkills(): Promise<void> {
  // 阶段 21L：未登录不读取账号数据，直接清空
  if (!auth.userId) {
    skills.value = []
    return
  }
  // 拉取列表（主进程做登录鉴权与账号隔离）
  skills.value = await window.api.skill.list()
}


// 展开/收起 Skill 说明并读取 SKILL.md
async function showSkillDetail(skill: SkillPackageView): Promise<void> {
  // 已展开则收起
  if (skillDetailId.value === skill.id) {
    skillDetailId.value = ''
    skillDetail.value = null
    return
  }
  // 记录展开 ID 并加载
  skillDetailId.value = skill.id
  skillDetail.value = null
  skillDetailLoading.value = true
  try {
    // 读取详情（主进程按账号校验归属）
    skillDetail.value = await window.api.skill.get(skill.id)
  } finally {
    // 结束加载状态
    skillDetailLoading.value = false
  }
}

// 启停 Skill
async function toggleSkill(skill: SkillPackageView): Promise<void> {
  // 社区来源首次启用时弹出与安装一致的权限确认弹窗，不再使用原生 confirm
  if (!skill.enabled && skill.trustLevel === 'community') {
    // 重置勾选状态，社区来源必须重新阅读权限说明
    confirmAck.value = false
    // 记录确认上下文，供权限确认弹窗展示
    confirmState.value = {
      title: '确认启用社区 Skill',
      name: skill.name,
      trustLevel: 'community',
      action: 'enable',
      summary: [
        `来源：社区（${skill.source}）`,
        '启用后模型可读取该 Skill 说明，并在你确认后运行其脚本',
        '脚本与工具调用受权限门控约束，敏感操作会逐次请求授权并写入审计'
      ],
      run: async () => {
        // 用户已勾选确认并点击确认，带 confirmed 标记调用主进程
        const result = await window.api.skill.toggle(skill.id, true, true)
        // 失败提示并保持弹窗
        if (!result.ok) {
          // 弹窗内显示错误，避免遮罩挡住顶部提示
          const message = result.message ?? '操作失败'
          confirmError.value = message
          showNotice('error', message)
          return false
        }
        // 成功提示
        showNotice('ok', `已启用 Skill「${skill.name}」`)
        // 刷新列表
        await loadSkills()
        // 刷新市场审计展示
        await loadMarketAudits()
        // 通知弹窗关闭
        return true
      }
    }
    // 等待权限确认弹窗处理
    return
  }
  // 停用或官方来源直接切换，无需额外确认
  const result = await window.api.skill.toggle(skill.id, !skill.enabled, false)
  // 失败提示
  if (!result.ok) {
    showNotice('error', result.message ?? '操作失败')
    return
  }
  // 刷新列表
  await loadSkills()
}

// 删除 Skill 包
async function removeSkill(skill: SkillPackageView): Promise<void> {
  // 二次确认
  const confirmed = await askConfirm({
    title: '确定删除 Skill?',
    message: `删除「${skill.name}」及其本地文件后不可恢复。`,
    confirmText: '删除'
  })
  // 取消就返回
  if (!confirmed) return
  // 调主进程删除
  const result = await window.api.skill.remove(skill.id)
  // 失败提示
  if (!result.ok) {
    showNotice('error', result.message ?? '删除失败')
    return
  }
  // 收起已展开详情
  if (skillDetailId.value === skill.id) {
    skillDetailId.value = ''
    skillDetail.value = null
  }
  // 提示并刷新
  showNotice('ok', '已删除')
  await loadSkills()
}

// 打开新增表单
function openCreate(): void {
  // 清空编辑 ID
  editingId.value = ''
  // 重置表单
  Object.assign(form, {
    name: '',
    transport: 'stdio',
    trustLevel: 'community',
    command: '',
    argsText: '',
    cwd: '',
    envText: '',
    url: '',
    headersText: '',
    oauthEnabled: false,
    oauthAuthorizeUrl: '',
    oauthTokenUrl: '',
    oauthClientId: '',
    oauthClientSecret: '',
    oauthScopes: '',
    oauthCallbackPort: 0
  })
  // 清空 OAuth 状态
  oauthTokenStatus.value = 'none'
  // 打开表单弹窗
  panel.value = 'form'
}

// 打开编辑表单
function openEdit(server: McpServerView): void {
  // 记录编辑 ID
  editingId.value = server.id
  // 回填已有非敏感字段，密钥留空表示不改
  Object.assign(form, {
    name: server.name,
    transport: server.transport,
    trustLevel: server.trustLevel,
    command: server.command,
    argsText: server.args.join('\n'),
    // 阶段 16B：stdio 统一使用账号隔离目录，不再回填自定义工作目录
    cwd: '',
    envText: '',
    url: server.url,
    headersText: '',
    // 阶段 20F：回填 OAuth 设置（不含密钥明文）
    oauthEnabled: server.oauth?.enabled === true,
    oauthAuthorizeUrl: server.oauth?.authorizeUrl ?? '',
    oauthTokenUrl: server.oauth?.tokenUrl ?? '',
    oauthClientId: server.oauth?.clientId ?? '',
    oauthClientSecret: '',
    oauthScopes: server.oauth?.scopes ?? '',
    oauthCallbackPort: server.oauth?.callbackPort ?? 0
  })
  // 查询 OAuth 凭证状态
  void refreshOAuthStatus(server.id)
  // 打开表单弹窗
  panel.value = 'form'
}

// 阶段 20F：查询 OAuth 凭证状态
async function refreshOAuthStatus(id: string): Promise<void> {
  // 未启用则直接显示未授权
  if (!form.oauthEnabled) {
    oauthTokenStatus.value = 'none'
    return
  }
  try {
    // 调主进程查询
    const result = await window.api.mcp.oauthStatus(id)
    // 更新状态
    oauthTokenStatus.value = result.status
  } catch {
    // 查询失败按未授权显示
    oauthTokenStatus.value = 'none'
  }
}

// 阶段 20F：启动浏览器 OAuth 授权
async function startOAuth(): Promise<void> {
  // 编辑态才允许授权
  if (!editingId.value) return
  // 防止重复点击
  if (oauthBusy.value) return
  // 标记进行中
  oauthBusy.value = true
  try {
    // 调主进程启动授权流程（会打开系统浏览器）
    const result = await window.api.mcp.oauthStart(editingId.value)
    // 按结果提示
    showNotice(result.ok ? 'ok' : 'error', result.message)
    // 刷新凭证状态
    if (result.ok) await refreshOAuthStatus(editingId.value)
  } finally {
    // 解除忙碌
    oauthBusy.value = false
  }
}

// 阶段 20F：撤销 OAuth 凭证
async function revokeOAuth(): Promise<void> {
  // 编辑态才允许
  if (!editingId.value) return
  // 防重复
  if (oauthBusy.value) return
  // 标记忙碌
  oauthBusy.value = true
  try {
    // 调主进程撤销
    const result = await window.api.mcp.oauthRevoke(editingId.value)
    // 提示
    showNotice(result.ok ? 'ok' : 'error', result.message ?? '已撤销')
    // 更新状态
    oauthTokenStatus.value = 'none'
  } finally {
    // 解除忙碌
    oauthBusy.value = false
  }
}

// 关闭弹窗
function closePanel(): void {
  panel.value = 'none'
}

// 把每行 KEY=VALUE 文本解析成对象
function parseKeyValue(text: string, separator: '=' | ':'): Record<string, string> {
  // 结果对象
  const result: Record<string, string> = {}
  // 按行解析
  for (const line of text.split(/\r?\n/)) {
    // 去掉首尾空白
    const trimmed = line.trim()
    // 跳过空行
    if (!trimmed) continue
    // 找到第一个分隔符
    const index = trimmed.indexOf(separator)
    // 没有分隔符跳过
    if (index <= 0) continue
    // 键与值
    const key = trimmed.slice(0, index).trim()
    const value = trimmed.slice(index + 1).trim()
    // 键非空才写入
    if (key) result[key] = value
  }
  // 返回对象
  return result
}

// 把当前表单组装成保存入参
function buildPayload(): McpServerInput {
  // 解析参数：每行一个
  const args = form.argsText
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean)
  // 基础字段
  const payload: McpServerInput = {
    id: editingId.value || undefined,
    name: form.name,
    transport: form.transport,
    trustLevel: form.trustLevel,
    command: form.command,
    args,
    // 阶段 16B：不提交自定义 cwd，主进程统一使用账号隔离目录
    url: form.url,
    enabled: form.trustLevel === 'official' || form.trustLevel === 'verified'
  }
  // 编辑时留空表示保持原有密钥
  if (form.envText.trim()) payload.env = parseKeyValue(form.envText, '=')
  // 请求头同理
  if (form.headersText.trim()) payload.headers = parseKeyValue(form.headersText, ':')
  // 阶段 20F：组装 OAuth 设置（启用才提交）
  if (form.oauthEnabled) {
    payload.oauth = {
      enabled: true,
      authorizeUrl: form.oauthAuthorizeUrl.trim(),
      tokenUrl: form.oauthTokenUrl.trim(),
      clientId: form.oauthClientId.trim(),
      clientSecret: form.oauthClientSecret.trim(),
      scopes: form.oauthScopes.trim(),
      callbackPort: form.oauthCallbackPort || 0
    }
  } else {
    // 关闭 OAuth 时显式传禁用，主进程会清空旧设置
    payload.oauth = { enabled: false, authorizeUrl: '', tokenUrl: '', clientId: '', scopes: '', callbackPort: 0 }
  }
  // 返回入参
  return payload
}

// 保存表单
async function saveForm(): Promise<void> {
  // 防止重复提交
  if (saving.value) return
  // 名称必填
  if (!form.name.trim()) {
    showNotice('error', '请填写 MCP 名称')
    return
  }
  // 标记保存中
  saving.value = true
  try {
    // 调主进程保存
    const result = await window.api.mcp.save(buildPayload())
    // 失败提示
    if (!result.ok) {
      showNotice('error', result.message ?? '保存失败')
      return
    }
    // 成功关闭弹窗并刷新
    panel.value = 'none'
    showNotice('ok', result.message ?? '已保存')
    await loadServers()
  } finally {
    // 结束保存状态
    saving.value = false
  }
}

// 测试连接
async function testServer(server: McpServerView): Promise<void> {
  // 防止重复测试
  if (testingId.value) return
  // 记录测试中 ID
  testingId.value = server.id
  try {
    // 调主进程测试（已保存配置会真实重连并更新连接状态）
    const result = await window.api.mcp.test({ id: server.id })
    // 显示测试结果
    showNotice(result.ok ? 'ok' : 'error', `${server.name}：${result.message}`)
    // 刷新状态（成功变绿、失败变红并展示错误信息）
    await loadServers()
  } catch (error) {
    // 主进程异常时也要给出可读提示，避免点击后无反馈
    showNotice('error', `${server.name}：${error instanceof Error ? error.message : '测试连接失败'}`)
  } finally {
    // 清空测试中状态
    testingId.value = ''
  }
}

// 展开或收起工具列表
async function showTools(server: McpServerView): Promise<void> {
  // 已展开则收起
  if (toolsOpenId.value === server.id) {
    toolsOpenId.value = ''
    return
  }
  // 展开该服务
  toolsOpenId.value = server.id
  // 标记加载中
  toolsLoading.value = true
  try {
    // 拉取工具列表
    const result = await window.api.mcp.listTools(server.id)
    // 失败提示
    if (!result.ok) {
      showNotice('error', result.message ?? '获取工具失败')
      toolsByServer[server.id] = []
      return
    }
    // 缓存工具
    toolsByServer[server.id] = result.tools
  } finally {
    // 结束加载
    toolsLoading.value = false
  }
}

// 启停 MCP
async function toggleServer(server: McpServerView): Promise<void> {
  // 社区来源启用前弹出权限确认弹窗，不再使用原生 confirm
  if (!server.enabled && server.trustLevel === 'community') {
    // 重置勾选状态，社区来源必须重新阅读权限说明
    confirmAck.value = false
    // 记录确认上下文，供权限确认弹窗展示
    confirmState.value = {
      title: '确认启用社区 MCP',
      name: server.name,
      trustLevel: 'community',
      action: 'enable',
      summary: [
        `来源：社区（${server.source}）`,
        '启用后会启动本地子进程或连接远程地址，模型可调用其工具',
        '本地子进程可访问当前用户权限范围内的文件与环境变量',
        '工具调用受权限门控约束，敏感操作会逐次请求授权并写入审计'
      ],
      run: async () => {
        // 用户已勾选确认并点击确认，带 confirmed 标记调用主进程
        const result = await window.api.mcp.toggle(server.id, true, true)
        // 失败提示并保持弹窗
        if (!result.ok) {
          // 弹窗内显示错误，避免遮罩挡住顶部提示
          const message = result.message ?? '操作失败'
          confirmError.value = message
          showNotice('error', message)
          return false
        }
        // 成功提示
        showNotice('ok', `已启用 MCP「${server.name}」`)
        // 刷新列表
        await loadServers()
        // 刷新市场审计展示
        await loadMarketAudits()
        // 通知弹窗关闭
        return true
      }
    }
    // 等待权限确认弹窗处理
    return
  }
  // 停用或官方来源直接切换，无需额外确认
  const result = await window.api.mcp.toggle(server.id, !server.enabled, false)
  // 提示结果
  if (!result.ok) {
    showNotice('error', result.message ?? '操作失败')
    return
  }
  // 刷新列表
  await loadServers()
}

// 删除 MCP
async function removeServer(server: McpServerView): Promise<void> {
  // 官方来源 MCP 仅代表本机安装副本，特别说明不会下架云端官方市场条目
  const officialCopyHint = server.source.startsWith('market:')
    ? '这里只删除本机配置，不会下架官方市场条目；如需下架官方条目，请到「市场」页删除。'
    : '删除后，已绑定的相关工具将不可用。'
  // 二次确认
  const confirmed = await askConfirm({
    title: '确定删除本机的 MCP 服务?',
    message: `删除「${server.name}」后，${officialCopyHint}`,
    confirmText: '删除'
  })
  // 取消就返回
  if (!confirmed) return
  // 调主进程删除
  const result = await window.api.mcp.remove(server.id)
  // 提示结果
  if (!result.ok) {
    showNotice('error', result.message ?? '删除失败')
    return
  }
  // 若删除的是展开项则收起
  if (toolsOpenId.value === server.id) toolsOpenId.value = ''
  // 提示并刷新
  showNotice('ok', '已删除')
  await loadServers()
}

// 生成市场条目的唯一键（来源 + 条目 ID）
function itemKey(item: MarketItem): string {
  return `${item.source}:${item.id}`
}

// 读取当前账号最近市场审计
async function loadMarketAudits(): Promise<void> {
  // 阶段 21L：未登录不读取账号数据，直接清空
  if (!auth.userId) {
    marketAudits.value = []
    return
  }
  try {
    // 主进程按账号隔离读取最近 50 条
    marketAudits.value = await window.api.market.audit()
  } catch {
    // 读取失败保持上次内容，不打断页面
  }
}

// 阶段 25：读取当前账号自己的订阅列表（失败保持旧数据，不打断页面）
async function loadMySubscriptions(): Promise<void> {
  // 未登录清空
  if (!auth.userId) {
    mySubscriptions.value = []
    return
  }
  // 加载状态
  subscriptionLoading.value = true
  try {
    // 调主进程读取本人订阅
    const result = await window.api.market.mySubscriptions()
    // 成功更新列表
    if (result.ok) mySubscriptions.value = result.subscriptions
  } catch {
    // 网络异常时保留旧数据
  } finally {
    // 结束加载状态
    subscriptionLoading.value = false
  }
}

// 阶段 25：平台管理员读取待审批订阅列表
async function loadPendingSubscriptions(): Promise<void> {
  // 非平台审批权限直接跳过
  if (!canApproveSubscriptions.value) return
  // 加载状态
  subscriptionLoading.value = true
  try {
    // 调主进程读取待审批列表
    const result = await window.api.market.pendingSubscriptions()
    // 失败提示
    if (!result.ok) {
      pendingSubscriptions.value = []
      showNotice('error', result.message || '读取待审批订阅失败')
      return
    }
    // 更新列表
    pendingSubscriptions.value = result.subscriptions
  } catch (error) {
    // 异常提示
    showNotice('error', error instanceof Error ? error.message : '读取待审批订阅失败')
  } finally {
    // 结束加载状态
    subscriptionLoading.value = false
  }
}

// 阶段 25：切换到「我的订阅」并刷新
async function openMySubscriptions(): Promise<void> {
  // 切换视图
  marketView.value = 'mine'
  // 读取本人订阅
  await loadMySubscriptions()
}

// 阶段 25：切换到「订阅审批」并刷新
async function openSubscriptionApproval(): Promise<void> {
  // 切换视图
  marketView.value = 'approval'
  // 读取待审批列表
  await loadPendingSubscriptions()
}

// 阶段 25：判断条目是否带官方订阅策略
function isOfficialPolicyItem(item: MarketItem): boolean {
  // 云端官方条目才参与订阅
  return item.source === 'official' && Boolean(item.cloudItemId) && Boolean(item.subscriptionType)
}

// 阶段 25：条目订阅策略中文标签
function subscriptionPolicyLabel(item: MarketItem): string {
  // 免费订阅
  if (item.subscriptionType === 'free') return '免费订阅'
  // 按时间订阅
  if (item.subscriptionType === 'time') return `按时间 · ${item.durationDays ?? '-'} 天`
  // 按次订阅（按人独立、按任务完成计次）
  return `按次 · ${item.totalCalls ?? '-'} 次/人`
}

// 阶段 25：订阅记录订阅策略中文标签
function subscriptionPolicyLabelOf(sub: MarketSubscriptionView): string {
  // 免费订阅
  if (sub.subscriptionType === 'free') return '免费订阅'
  // 按时间订阅
  if (sub.subscriptionType === 'time') return `按时间 · ${sub.durationDays ?? '-'} 天`
  // 按次订阅
  return `按次 · ${sub.totalCalls ?? '-'} 次/人`
}

// 阶段 25：订阅状态中文标签
function subscriptionStatusLabel(status: MarketSubscriptionView['status']): string {
  // 逐状态映射
  if (status === 'pending') return '待审批'
  if (status === 'active') return '生效中'
  if (status === 'rejected') return '已驳回'
  if (status === 'expired') return '已到期'
  if (status === 'exhausted') return '已用完'
  return '已取消'
}

// 阶段 25：订阅状态样式类
function subscriptionStateClass(sub: MarketSubscriptionView | null): string {
  // 未订阅
  if (!sub) return 'none'
  // 已生效
  if (sub.status === 'active') return 'active'
  // 待审批
  if (sub.status === 'pending') return 'pending'
  // 驳回/到期/用完/取消
  return 'inactive'
}

// 阶段 25：参考价格式化（参考展示，不走在线支付）
function formatReferencePrice(price: number): string {
  // 免费显示 0 元
  return `¥${Number(price || 0).toFixed(2)}`
}

// 阶段 25：当前账号对某条目的最新订阅（列表按创建时间倒序）
function latestSubscription(item: MarketItem): MarketSubscriptionView | null {
  // 非官方条目没有订阅
  if (!item.cloudItemId) return null
  // 按类型 + 云端原始条目 ID 匹配最新一条
  return mySubscriptions.value.find((sub) => sub.itemType === item.type && sub.itemId === item.cloudItemId) || null
}

// 阶段 25：当前账号是否可安装/使用该官方条目
function canUseItem(item: MarketItem): boolean {
  // 取最新订阅
  const sub = latestSubscription(item)
  // 必须生效中
  if (!sub || sub.status !== 'active') return false
  // 按次订阅需仍有剩余额度
  if (sub.subscriptionType === 'per_task' && (sub.remainingCalls ?? 0) <= 0) return false
  // 可用
  return true
}

// 阶段 25：市场条目卡片的订阅状态文案
function subscriptionStatusText(item: MarketItem): string {
  // 取最新订阅
  const sub = latestSubscription(item)
  // 未订阅
  if (!sub) return '当前账号尚未订阅'
  // 待审批
  if (sub.status === 'pending') return '订阅申请待平台管理员审批'
  // 已驳回
  if (sub.status === 'rejected') return `订阅已驳回${sub.reviewNote ? `：${sub.reviewNote}` : ''}，可重新申请`
  // 按时间到期
  if (sub.status === 'expired') return '按时间订阅已到期，可重新申请'
  // 按次用完
  if (sub.status === 'exhausted') return '按次订阅次数已用完，可重新申请'
  // 已取消：如果有原因（例如官方条目被删除）一并展示
  if (sub.status === 'cancelled') return `订阅已取消${sub.reviewNote ? `：${sub.reviewNote}` : ''}`
  // 生效中：免费
  if (sub.subscriptionType === 'free') return '已订阅（免费）'
  // 生效中：按时间
  if (sub.subscriptionType === 'time') return `生效中 · 到期 ${sub.expiresAt ? formatTime(sub.expiresAt) : '-'}`
  // 生效中：按次
  return `生效中 · 剩余 ${sub.remainingCalls ?? 0} 次 / 共 ${sub.totalCalls ?? 0} 次`
}

// 阶段 25：订阅按钮文案
function subscribeButtonLabel(item: MarketItem): string {
  // 取最新订阅
  const sub = latestSubscription(item)
  // 待审批
  if (sub?.status === 'pending') return '待审批'
  // 已有历史订阅则需要重新申请
  if (sub) return '重新申请'
  // 免费订阅
  if (item.subscriptionType === 'free') return '免费订阅'
  // 按时间/按次申请
  return '申请订阅'
}

// 阶段 25：申请订阅官方条目
async function subscribeMarketItem(item: MarketItem): Promise<void> {
  // 缺少云端条目 ID 不发请求
  if (!item.cloudItemId) return
  // 防止重复点击
  const key = itemKey(item)
  if (subscriptionBusyKey.value === key) return
  // 标记进行中
  subscriptionBusyKey.value = key
  try {
    // 调主进程申请订阅
    const result = await window.api.market.requestSubscription({ itemType: item.type, itemId: item.cloudItemId })
    // 提示结果
    showNotice(result.ok ? 'ok' : 'error', result.message)
    // 成功后刷新本人订阅与市场状态
    if (result.ok) await loadMySubscriptions()
  } catch (error) {
    // 异常提示
    showNotice('error', error instanceof Error ? error.message : '申请订阅失败')
  } finally {
    // 结束进行中状态
    subscriptionBusyKey.value = ''
  }
}

// 阶段 25：取消待审批的订阅申请
async function cancelMarketSubscription(sub: MarketSubscriptionView): Promise<void> {
  // 防止重复点击
  const key = `sub:${sub.id}`
  if (subscriptionBusyKey.value === key) return
  // 标记进行中
  subscriptionBusyKey.value = key
  try {
    // 调主进程取消
    const result = await window.api.market.cancelSubscription({ id: sub.id })
    // 提示
    showNotice(result.ok ? 'ok' : 'error', result.message)
    // 刷新我的订阅
    if (result.ok) await loadMySubscriptions()
  } catch (error) {
    // 异常提示
    showNotice('error', error instanceof Error ? error.message : '取消订阅失败')
  } finally {
    // 结束进行中状态
    subscriptionBusyKey.value = ''
  }
}

// 阶段 25：平台管理员审批订阅
async function reviewMarketSubscription(sub: MarketSubscriptionView, action: 'approve' | 'reject'): Promise<void> {
  // 防止重复点击
  if (reviewBusyId.value) return
  // 当前备注
  const note = (reviewNotes.value[sub.id] ?? '').trim()
  // 驳回必须填写原因
  if (action === 'reject' && !note) {
    showNotice('error', '驳回必须填写原因')
    return
  }
  // 标记处理中
  reviewBusyId.value = sub.id
  try {
    // 调主进程审批
    const result = await window.api.market.reviewSubscription({ id: sub.id, action, note })
    // 提示结果
    showNotice(result.ok ? 'ok' : 'error', result.message)
    // 成功则清空该行备注并刷新待审批与本人订阅
    if (result.ok) {
      delete reviewNotes.value[sub.id]
      await loadPendingSubscriptions()
      await loadMySubscriptions()
    }
  } catch (error) {
    // 异常提示
    showNotice('error', error instanceof Error ? error.message : '审批订阅失败')
  } finally {
    // 结束处理中状态
    reviewBusyId.value = ''
  }
}

// 阶段 25：校验并组装上传弹窗里的订阅策略
function buildUploadPolicy(): OfficialMarketUploadPolicy | null {
  // 统一策略错误提示：顶部提示 + 弹窗内提示，避免弹窗遮住错误原因
  const fail = (text: string): null => {
    showNotice('error', text)
    // 官方上传弹窗打开时同步写入弹窗提示
    if (officialUploadKind.value) officialUploadNotice.value = { type: 'error', text }
    return null
  }
  // 参考价统一转数字
  const referencePrice = Number(officialPolicy.referencePrice)
  // 免费订阅：不带天数和次数
  if (officialPolicy.subscriptionType === 'free') {
    return { subscriptionType: 'free', durationDays: null, totalCalls: null, referencePrice: 0 }
  }
  // 参考价范围校验
  if (!Number.isFinite(referencePrice) || referencePrice < 0 || referencePrice > 99999999) {
    return fail('参考价必须在 0 到 99999999 之间')
  }
  // 按时间订阅校验天数
  if (officialPolicy.subscriptionType === 'time') {
    const days = Number(officialPolicy.durationDays)
    if (!Number.isInteger(days) || days < 1 || days > 3650) {
      return fail('按时间订阅天数必须是 1 到 3650 的整数')
    }
    return { subscriptionType: 'time', durationDays: days, totalCalls: null, referencePrice }
  }
  // 按次订阅校验总次数
  const calls = Number(officialPolicy.totalCalls)
  if (!Number.isInteger(calls) || calls < 1 || calls > 1000000) {
    return fail('按次订阅每人总次数必须是 1 到 1000000 的整数')
  }
  return { subscriptionType: 'per_task', durationDays: null, totalCalls: calls, referencePrice }
}

// 判断市场条目是否允许当前账号删除（仅平台管理员/开发者可删云端官方条目）
function canDeleteMarketItem(item: MarketItem): boolean {
  // 必须来自云端官方市场且有云端条目 ID
  if (item.source !== 'official' || !item.cloudItemId) return false
  // MCP 与 Skill 都使用平台官方内容管理权限
  return item.type === 'mcp' ? canManageMcp.value : canManageSkill.value
}

// 切换本机 MCP / Skill 页签：每次切换都重新拉取列表，主进程会先核对官方市场源头是否存在并自动卸载已删除条目的副本
async function switchLocalTab(tab: 'mcp' | 'skill'): Promise<void> {
  // 更新当前页签
  activeTab.value = tab
  // MCP 页签刷新 MCP 列表，Skill 页签刷新 Skill 列表；拉取失败保持现有展示
  try {
    // MCP 列表
    if (tab === 'mcp') await loadServers()
    // Skill 列表
    else await loadSkills()
  } catch {
    // 列表加载失败不弹窗，避免打断用户
  }
}

// 删除官方市场条目（云端下架并同步清空所有用户订阅与本机已安装副本）
async function deleteOfficialMarketItem(item: MarketItem): Promise<void> {
  // 缺少云端条目 ID 不发请求
  if (!item.cloudItemId) return
  // 生成条目唯一键，用于按钮 loading 状态
  const key = itemKey(item)
  // 已有删除请求进行中时阻止重复点击
  if (marketDeletingKey.value) return
  // 二次确认，说明影响范围
  const confirmed = await askConfirm({
    title: '删除官方市场条目?',
    message: `删除「${item.name}」会从官方市场下架，并同步清空所有用户对该条目的订阅；各用户打开 MCP / Skill 列表时会自动卸载本机已安装副本。`,
    confirmText: '删除'
  })
  // 取消就返回
  if (!confirmed) return
  // 标记删除中
  marketDeletingKey.value = key
  try {
    // 调主进程删除云端官方条目
    const result = await window.api.market.deleteOfficial({ type: item.type, itemId: item.cloudItemId })
    // 失败提示
    if (!result.ok) {
      showNotice('error', result.message || '删除官方市场条目失败')
      return
    }
    // 清除已删除条目的展开状态
    if (expandedMarketKey.value === key) expandedMarketKey.value = ''
    // 提示删除结果与自动取消的订阅数量
    showNotice('ok', result.message)
    // 刷新本人订阅（源头已删除的条目会被云端彻底清空）
    await loadMySubscriptions()
    // 刷新本机 MCP 与 Skill 列表（主进程会同步卸载刚删除条目的本机副本）
    await loadServers()
    await loadSkills()
    // 如果当前在官方市场则重新拉取列表，确认条目已消失
    if (marketSource.value === 'official') await searchMarket()
  } catch (error) {
    // 异常提示
    showNotice('error', error instanceof Error ? error.message : '删除官方市场条目失败')
  } finally {
    // 结束删除中状态
    marketDeletingKey.value = ''
  }
}

// 搜索市场条目
async function searchMarket(): Promise<void> {
  // 防止重复请求
  if (marketLoading.value) return
  // 第三方源必须先填 URL
  if (marketSource.value === 'remote' && !remoteSourceUrl.value.trim()) {
    marketItems.value = []
    showNotice('error', '请填写第三方市场源 JSON 目录地址')
    return
  }
  // 标记加载中
  marketLoading.value = true
  try {
    // 调主进程搜索（官方云端目录或第三方远程目录）
    const result = await window.api.market.search({
      source: marketSource.value,
      sourceUrl: marketSource.value === 'remote' ? remoteSourceUrl.value.trim() : undefined,
      query: marketQuery.value,
      type: marketType.value
    })
    // 失败提示
    if (!result.ok) {
      marketItems.value = []
      showNotice('error', result.message ?? '市场搜索失败')
      return
    }
    // 更新市场列表
    marketItems.value = result.items
  } catch (error) {
    // 异常提示
    marketItems.value = []
    showNotice('error', error instanceof Error ? error.message : '市场搜索失败')
  } finally {
    // 结束加载状态
    marketLoading.value = false
  }
}

// 打开市场页签
async function openMarketTab(): Promise<void> {
  // 切到市场页签
  activeTab.value = 'market'
  // 阶段 25：默认展示市场浏览视图
  marketView.value = 'browse'
  // 加载审计
  void loadMarketAudits()
  // 阶段 25：加载当前账号订阅状态（市场卡片据此显示订阅按钮/额度）
  await loadMySubscriptions()
  // 尚未加载过且当前来源有地址时自动搜索一次
  if (
    marketItems.value.length === 0 &&
    !marketLoading.value &&
    (marketSource.value === 'official' || remoteSourceUrl.value.trim())
  ) {
    // 拉取默认官方市场
    await searchMarket()
  }
}

// 切换市场源
async function selectMarketSource(kind: 'official' | 'remote'): Promise<void> {
  // 更新当前来源
  marketSource.value = kind
  // 收起权限预览
  expandedMarketKey.value = ''
  // 切回官方源时立即加载
  if (kind === 'official') {
    // 清空旧条目并搜索
    marketItems.value = []
    await searchMarket()
  } else {
    // 切到第三方源时等用户填地址
    marketItems.value = []
  }
}

// 展开/收起市场条目权限预览
function toggleMarketPermissions(item: MarketItem): void {
  // 计算唯一键
  const key = itemKey(item)
  // 相同项收起，否则展开
  expandedMarketKey.value = expandedMarketKey.value === key ? '' : key
}

// 弹出市场条目安装确认（先看权限预览，再确认）
function askInstallMarketItem(item: MarketItem): void {
  // 重置勾选状态
  confirmAck.value = false
  // 记录确认上下文
  confirmState.value = {
    title: '确认安装市场条目',
    name: item.name,
    trustLevel: item.trustLevel,
    action: 'install',
    summary: item.permissions.summary,
    run: async () => {
      // 记录安装中的条目
      marketInstallingKey.value = itemKey(item)
      try {
        // 调主进程安装（已确认权限预览）
        const result = await window.api.market.install({
          source: item.source,
          itemId: item.id,
          sourceUrl: item.source === 'remote' ? remoteSourceUrl.value.trim() : undefined,
          confirmed: true
        })
        // 失败提示
        if (!result.ok) {
          // 弹窗内显示错误，避免遮罩挡住顶部提示
          const message = result.message || '安装失败'
          confirmError.value = message
          showNotice('error', message)
          return false
        }
        // 成功提示
        showNotice('ok', result.message || '安装成功')
        // 刷新已安装列表、市场状态与审计
        await loadServers()
        await loadSkills()
        await loadMarketAudits()
        // 当前在市场页时刷新条目安装标记
        if (activeTab.value === 'market') await searchMarket()
        return true
      } catch (error) {
        // 异常提示
        const message = error instanceof Error ? error.message : '安装失败'
        confirmError.value = message
        showNotice('error', message)
        return false
      } finally {
        // 结束安装状态
        marketInstallingKey.value = ''
      }
    }
  }
}

// 本地 JSON 文件读取上限（与链接导入上限保持一致，避免超大文件占满渲染进程内存）
const MAX_LOCAL_JSON_BYTES = 25 * 1024 * 1024

// 打开管理员上传官方条目弹窗：来源方式复用在线导入，解析预览后再逐项上传
function openOfficialUpload(kind: OfficialUploadKind): void {
  // 上传或解析进行中不切换弹窗
  if (officialUploading.value || officialImporting.value) return
  // 阶段 25：每次打开重置订阅策略表单为默认免费订阅
  officialPolicy.subscriptionType = 'free'
  officialPolicy.durationDays = 30
  officialPolicy.totalCalls = 100
  officialPolicy.referencePrice = 0
  // 设置当前上传类型
  officialUploadKind.value = kind
  // 默认来源：MCP 默认粘贴/读取 JSON，Skill 默认选择本地文件夹
  officialImportKind.value = kind === 'mcp' ? 'json' : 'folder'
  // 清空上次输入、候选与提示
  officialImportValue.value = ''
  officialImportCandidates.value = []
  officialUploadNotice.value = null
  // 清空正在上传 token
  uploadingCandidateToken.value = ''
}

// 关闭管理员上传官方条目弹窗并清空本次解析状态
function closeOfficialUpload(): void {
  // 上传或解析进行中不允许关闭，避免后台状态丢失
  if (officialUploading.value || officialImporting.value) return
  // 清空弹窗类型
  officialUploadKind.value = ''
  // 清空输入与候选
  officialImportValue.value = ''
  officialImportCandidates.value = []
  // 清空弹窗内提示
  officialUploadNotice.value = null
  // 清空正在上传 token
  uploadingCandidateToken.value = ''
}

// 切换官方上传来源方式
function selectOfficialImportKind(kind: MarketImportKind): void {
  // 上传或解析进行中不允许切换
  if (officialUploading.value || officialImporting.value) return
  // 当前类型不允许该来源（例如 Skill 选了 mcpServers JSON）时忽略
  if (!officialImportKindOptions.value.some((option) => option.kind === kind)) return
  // 切换方式
  officialImportKind.value = kind
  // 清空旧输入、候选与提示，避免跨方式误用
  officialImportValue.value = ''
  officialImportCandidates.value = []
  officialUploadNotice.value = null
}

// 读取本地 JSON 文件文本（在线导入与官方上传共用）
async function readJsonFileText(event: Event): Promise<{ text?: string; error?: string }> {
  // 取 file input
  const input = event.target as HTMLInputElement | null
  // 取第一个文件
  const file = input?.files?.[0]
  // 没有选择文件直接返回
  if (!file) return {}
  try {
    // 超限拒绝，避免读入超大文件
    if (file.size > MAX_LOCAL_JSON_BYTES) return { error: 'JSON 文件不能超过 25MB' }
    // 读取 UTF-8 文本
    return { text: await file.text() }
  } catch {
    // 读取失败返回可读错误
    return { error: '读取本地 JSON 文件失败' }
  } finally {
    // 清空 value，保证同一个文件可再次选择触发 change
    if (input) input.value = ''
  }
}

// 读取本地 JSON 内容到在线导入文本框
async function readLocalJsonIntoImport(event: Event): Promise<void> {
  // 读取文件结果
  const result = await readJsonFileText(event)
  // 失败提示显示在弹窗内
  if (result.error) {
    importNotice.value = { type: 'error', text: result.error }
    return
  }
  // 用户未选择文件
  if (result.text === undefined) return
  // 写入文本框
  importValue.value = result.text
  // 提示已读取，下一步点解析预览
  importNotice.value = { type: 'ok', text: '已读取本地 JSON 文件，请点击「解析预览」' }
}

// 读取本地 JSON 内容到官方上传文本框
async function readLocalJsonIntoOfficial(event: Event): Promise<void> {
  // 读取文件结果
  const result = await readJsonFileText(event)
  // 失败提示显示在弹窗内
  if (result.error) {
    officialUploadNotice.value = { type: 'error', text: result.error }
    return
  }
  // 用户未选择文件
  if (result.text === undefined) return
  // 写入文本框
  officialImportValue.value = result.text
  // 提示已读取，下一步点解析预览
  officialUploadNotice.value = { type: 'ok', text: '已读取本地 JSON 文件，请点击「解析预览」' }
}

// 复制当前上传模板文本到剪贴板
async function copyOfficialTemplate(): Promise<void> {
  try {
    // 按当前弹窗类型选择对应模板
    const text = officialUploadKind.value === 'mcp' ? OFFICIAL_MCP_TEMPLATE : OFFICIAL_SKILL_MD_TEMPLATE
    // 写入系统剪贴板
    await navigator.clipboard.writeText(text)
    // 成功提示
    showNotice('ok', officialUploadKind.value === 'mcp' ? '已复制 MCP JSON 模板' : '已复制 SKILL.md 模板')
  } catch {
    // 剪贴板不可用时提示手动复制
    showNotice('error', '复制失败，请手动选中模板文本复制')
  }
}

// 下载当前上传模板文件（主进程弹保存对话框）
async function saveOfficialTemplate(): Promise<void> {
  // 没有打开弹窗或正在保存时返回
  if (!officialUploadKind.value || templateSaving.value) return
  // 标记保存中
  templateSaving.value = true
  try {
    // 调主进程保存对应模板
    const result = await window.api.market.saveOfficialTemplate(officialUploadKind.value)
    // 用户取消不提示错误
    if (result.canceled) return
    // 提示保存结果（弹窗内也能直接看到）
    showNotice(result.ok ? 'ok' : 'error', result.message)
    officialUploadNotice.value = { type: result.ok ? 'ok' : 'error', text: result.message }
  } catch (error) {
    // 异常提示
    const message = error instanceof Error ? error.message : '保存模板失败'
    showNotice('error', message)
    officialUploadNotice.value = { type: 'error', text: message }
  } finally {
    // 结束保存状态
    templateSaving.value = false
  }
}

// 解析官方上传来源内容并展示权限预览（与在线导入复用同一预览器）
async function previewOfficialImport(): Promise<void> {
  // 防止重复提交
  if (officialImporting.value || officialUploading.value) return
  // 当前上传目标类型
  const target = officialUploadKind.value
  // 未打开弹窗直接返回
  if (!target) return
  // 链接 / Git / JSON 必须先填内容
  if (officialImportKind.value !== 'folder' && officialImportKind.value !== 'zip' && !officialImportValue.value.trim()) {
    const message = officialImportKind.value === 'json' ? '请粘贴 mcpServers JSON 或读取本地 JSON 文件' : '请填写链接或 Git 仓库地址'
    officialUploadNotice.value = { type: 'error', text: message }
    return
  }
  // 标记解析中
  officialImporting.value = true
  // 清空上次候选与提示
  officialImportCandidates.value = []
  officialUploadNotice.value = null
  try {
    // 调主进程解析（folder/zip 会弹系统选择框）；target 让主进程过滤并拒绝错误类型内容
    const result = await window.api.market.previewImport({
      kind: officialImportKind.value,
      value: officialImportValue.value.trim(),
      target
    })
    // 用户取消选择时不报错
    if (!result.ok && result.message.includes('取消')) return
    // 解析失败在弹窗内提示
    if (!result.ok) {
      officialUploadNotice.value = { type: 'error', text: result.message || '解析上传内容失败' }
      return
    }
    // 保存候选供逐项确认上传
    officialImportCandidates.value = result.candidates
    // 解析成功提示
    officialUploadNotice.value = { type: 'ok', text: result.message || '解析完成，请确认权限并设置订阅后上传' }
  } catch (error) {
    // 异常提示显示在弹窗内
    officialUploadNotice.value = { type: 'error', text: error instanceof Error ? error.message : '解析上传内容失败' }
  } finally {
    // 结束解析中状态
    officialImporting.value = false
  }
}

// 管理员确认上传某个已解析候选到官方市场
async function uploadOfficialCandidate(candidate: MarketImportCandidate): Promise<void> {
  // 未打开弹窗、正在上传或候选不可上传时返回
  if (!officialUploadKind.value || officialUploading.value || officialImporting.value || !candidate.installable) return
  // 阶段 25：上传前先校验订阅策略
  const policy = buildUploadPolicy()
  // 策略非法时不发起上传
  if (!policy) return
  // 标记上传中与当前候选 token
  officialUploading.value = true
  uploadingCandidateToken.value = candidate.token
  // 清空旧提示
  officialUploadNotice.value = null
  try {
    // 调主进程上传（MCP 与 Skill 共用同一入口与策略）
    const result = await window.api.market.uploadOfficialCandidate({
      token: candidate.token,
      expectedType: candidate.type,
      policy
    })
    // 上传失败：保留弹窗与候选，方便修改策略或重试
    if (!result.ok) {
      const message = result.message || '上传官方条目失败'
      showNotice('error', message)
      officialUploadNotice.value = { type: 'error', text: message }
      return
    }
    // 成功提示（顶部与弹窗内同时可见）
    const message = result.message || '上传成功'
    showNotice('ok', message)
    officialUploadNotice.value = { type: 'ok', text: message }
    // 移除已上传候选，保留其他候选可继续上传
    officialImportCandidates.value = officialImportCandidates.value.filter((item) => item.token !== candidate.token)
    // 刷新官方市场列表
    marketSource.value = 'official'
    marketView.value = 'browse'
    await searchMarket()
  } catch (error) {
    // 异常提示
    const message = error instanceof Error ? error.message : '上传官方条目失败'
    showNotice('error', message)
    officialUploadNotice.value = { type: 'error', text: message }
  } finally {
    // 结束上传状态
    officialUploading.value = false
    // 清空当前上传 token
    uploadingCandidateToken.value = ''
  }
}

// 打开在线导入弹窗（按 MCP / Skill 目标过滤来源与解析结果）
function openOnlineImport(kind: MarketImportKind = 'url', target: '' | MarketItemType = ''): void {
  // 解析进行中不重新打开
  if (importing.value) return
  // 记录目标类型
  importTarget.value = target
  // 当前目标允许的来源方式
  const options = importOptionsFor(target)
  // 请求的方式不适用时回退到第一个可用方式
  importKind.value = options.some((option) => option.kind === kind) ? kind : (options[0]?.kind ?? 'url')
  // 清空上次输入、候选与提示
  importValue.value = ''
  importCandidates.value = []
  importNotice.value = null
  // 打开导入面板
  panel.value = 'import'
}

// 切换在线导入方式
function selectImportKind(kind: MarketImportKind): void {
  // 解析进行中不允许切换
  if (importing.value) return
  // 当前目标不支持的方式直接忽略（例如 Skill 目标下的 mcpServers JSON）
  if (!importKindOptions.value.some((option) => option.kind === kind)) return
  // 切换方式
  importKind.value = kind
  // 清空旧输入、候选与提示，避免跨方式误用
  importValue.value = ''
  importCandidates.value = []
  importNotice.value = null
}

// 解析在线导入内容并展示权限预览
async function previewOnlineImport(): Promise<void> {
  // 防止重复提交
  if (importing.value) return
  // 链接 / Git / JSON 必须先填内容
  if (importKind.value !== 'folder' && importKind.value !== 'zip' && !importValue.value.trim()) {
    importNotice.value = {
      type: 'error',
      text: importKind.value === 'json' ? '请粘贴 mcpServers JSON 或读取本地 JSON 文件' : '请填写链接或 Git 仓库地址'
    }
    return
  }
  // 标记解析中
  importing.value = true
  // 清空上次候选与提示
  importCandidates.value = []
  importNotice.value = null
  try {
    // 调主进程解析（folder/zip 会弹系统选择框）；target 限定只解析目标类型，避免跨页签误装
    const result = await window.api.market.previewImport({
      kind: importKind.value,
      value: importValue.value.trim(),
      target: importTarget.value || undefined
    })
    // 用户取消选择时不报错
    if (!result.ok && result.message.includes('取消')) return
    // 解析失败提示显示在弹窗内
    if (!result.ok) {
      importNotice.value = { type: 'error', text: result.message || '导入内容解析失败' }
      return
    }
    // 保存候选供逐项确认
    importCandidates.value = result.candidates
    // 解析成功提示（弹窗内可见）
    importNotice.value = { type: 'ok', text: result.message || '解析完成，请确认权限后安装' }
  } catch (error) {
    // 异常提示显示在弹窗内
    importNotice.value = { type: 'error', text: error instanceof Error ? error.message : '导入内容解析失败' }
  } finally {
    // 结束解析中状态
    importing.value = false
  }
}

// 对某个候选弹出权限确认并提交安装
function askCommitImport(candidate: MarketImportCandidate): void {
  // 重置勾选状态
  confirmAck.value = false
  // 清空确认弹窗旧错误
  confirmError.value = ''
  // 记录确认上下文
  confirmState.value = {
    title: '确认在线导入权限',
    name: candidate.name,
    trustLevel: candidate.trustLevel,
    action: 'install',
    summary: candidate.permissions.summary,
    run: async () => {
      // 记录正在提交的 token
      committingToken.value = candidate.token
      try {
        // 调主进程落库（已确认权限预览）
        const result = await window.api.market.commitImport({ token: candidate.token, confirmed: true })
        // 失败提示：确认弹窗内 + 导入弹窗内都显示，取消确认后仍能看到原因
        if (!result.ok) {
          const message = result.message || '安装失败'
          confirmError.value = message
          importNotice.value = { type: 'error', text: message }
          showNotice('error', message)
          return false
        }
        // 成功提示（顶部提示条 + 导入弹窗内提示）
        const message = result.message || '导入成功'
        importNotice.value = { type: 'ok', text: message }
        showNotice('ok', message)
        // 从候选中移除已安装项
        importCandidates.value = importCandidates.value.filter((item) => item.token !== candidate.token)
        // 候选全部处理完则关闭导入弹窗
        if (importCandidates.value.length === 0) panel.value = 'none'
        // 刷新已安装列表、市场安装标记与审计
        await loadServers()
        await loadSkills()
        await loadMarketAudits()
        // 如果已有市场列表则刷新安装标记
        if (marketItems.value.length > 0) await searchMarket()
        return true
      } catch (error) {
        // 异常提示
        const message = error instanceof Error ? error.message : '安装失败'
        confirmError.value = message
        importNotice.value = { type: 'error', text: message }
        showNotice('error', message)
        return false
      } finally {
        // 清空提交中 token
        committingToken.value = ''
      }
    }
  }
}

// 执行确认弹窗里的安装动作
async function runConfirm(): Promise<void> {
  // 没有确认上下文或正在执行时返回
  if (!confirmState.value || confirming.value) return
  // 清空上一次错误
  confirmError.value = ''
  // 标记确认中
  confirming.value = true
  try {
    // 执行安装回调
    const ok = await confirmState.value.run()
    // 成功关闭确认弹窗
    if (ok) confirmState.value = null
  } catch (error) {
    // 未捕获异常也显示在确认弹窗内
    confirmError.value = error instanceof Error ? error.message : '操作失败'
  } finally {
    // 结束确认中状态
    confirming.value = false
  }
}

// 组件挂载后加载 MCP 与 Skill 列表（阶段 21L：仅已登录时才读取账号数据）
onMounted(() => {
  // 未登录直接跳过，模板显示登录引导
  if (!auth.userId) return
  // 忽略加载异常，界面显示空状态
  void loadServers().catch(() => {
    servers.value = []
  })
  // 加载 Skill 列表
  void loadSkills().catch(() => {
    skills.value = []
  })
})

// 阶段 21L：监听登录态变化——登出/切换账号立即清空账号数据，登录后重新拉取
watch(
  () => auth.userId,
  (nextUserId, prevUserId) => {
    // 首次进入或同一账号内部刷新（如切换租户后 userId 不变）由 onMounted 负责，这里只处理账号真实变化
    if (nextUserId === prevUserId) return
    // 先清空所有旧的账号级状态
    resetAccountState()
    // 登录了新账号才重新拉取列表
    if (nextUserId) {
      // 忽略异常，保持空状态
      void loadServers().catch(() => {
        servers.value = []
      })
      // 重新加载 Skill 列表
      void loadSkills().catch(() => {
        skills.value = []
      })
    }
  }
)
</script>

<style scoped>
/* 插件与技能页的页面容器、嵌入模式和响应式留白统一由 PageContainer 与全局设计变量负责 */

/* 阶段 21L：未登录时的登录引导块 */
.login-required {
  /* 纵向居中排布图标、标题、说明与按钮 */
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 64px 24px;
  text-align: center;
  color: var(--text-secondary);
}

/* 引导标题 */
.login-required h2 {
  margin: 4px 0 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
}

/* 引导说明 */
.login-required p {
  margin: 0 0 8px;
  max-width: 420px;
  font-size: 13px;
  line-height: 1.7;
  color: var(--text-muted);
}

.market-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
}

/* 嵌入时操作按钮靠右，放在设置页说明下方 */
.market-head.embedded-head {
  justify-content: flex-end;
  margin-top: 16px;
}

/* 嵌入模式下弹窗层级要盖过设置弹窗 */
.market-page.embedded .modal-mask {
  z-index: 140;
}

.market-head h1 {
  margin: 0;
  font-size: 22px;
  font-weight: 600;
  color: var(--text-primary);
}

.market-head p {
  margin: 8px 0 0;
  max-width: 620px;
  font-size: 13px;
  line-height: 1.7;
  color: var(--text-muted);
}

.head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

/* 类型切换页签 */
.kind-tabs {
  margin-top: 18px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  border-radius: 10px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
}

.kind-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 12px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  cursor: pointer;
}

.kind-tab.active {
  background: var(--panel-bg);
  color: var(--text-primary);
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}

.tab-count {
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 9px;
  background: var(--bg-hover);
  color: var(--text-muted);
  font-size: 11px;
  line-height: 18px;
  text-align: center;
}

/* Skill 卡片描述与详情 */
.skill-desc {
  margin-top: 6px;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.skill-detail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 8px;
  font-size: 12px;
  color: var(--text-muted);
}

.skill-perm {
  word-break: break-all;
}

.skill-md {
  margin: 0;
  max-height: 320px;
  overflow: auto;
  padding: 12px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: var(--panel-bg);
  color: var(--text-primary);
  font-family: 'Cascadia Code', 'Consolas', 'Courier New', monospace;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

.btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 13px;
  border-radius: 9px;
  font-size: 13px;
  cursor: pointer;
  border: 1px solid var(--border);
  transition: background 0.12s ease, opacity 0.12s ease;
}

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-text);
}

.btn.ghost {
  background: var(--bg-surface);
  color: var(--text-primary);
}

.btn.ghost:hover {
  background: var(--bg-hover);
}

/* 危险操作按钮：删除官方市场条目等不可撤销操作 */
.btn.danger {
  background: transparent;
  border-color: rgba(239, 68, 68, 0.45);
  color: #ef4444;
}

/* 危险操作按钮悬停态 */
.btn.danger:hover:not(:disabled) {
  background: rgba(239, 68, 68, 0.12);
}

.notice {
  position: fixed;
  top: 16px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 2000;
  width: min(560px, calc(100vw - 48px));
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 13px;
  box-shadow: 0 10px 28px rgba(15, 23, 42, 0.16);
}

.notice.ok {
  background: #f0fdf4;
  border-color: rgba(47, 158, 91, 0.35);
  color: #2f9e5b;
}

.notice.error {
  background: #fef2f2;
  border-color: rgba(210, 75, 75, 0.35);
  color: #d24b4b;
}

.notice-close {
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  display: grid;
  place-items: center;
}

.server-list {
  margin-top: 18px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.server-card {
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--panel-bg);
  overflow: hidden;
}

.server-main {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 14px 16px;
}

.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  margin-top: 6px;
  background: #b8b8b8;
  flex-shrink: 0;
}

.status-dot.connected {
  background: #2f9e5b;
}

.status-dot.error {
  background: #d24b4b;
}

.server-info {
  flex: 1;
  min-width: 0;
}

.server-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
}

.server-name {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.badge {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border-radius: 6px;
  font-size: 11px;
  border: 1px solid var(--border);
  color: var(--text-secondary);
  background: var(--bg-surface);
  white-space: nowrap;
}

.badge.transport {
  font-family: 'Cascadia Code', 'Consolas', 'Courier New', monospace;
}

.badge.official {
  color: #2f6fde;
  border-color: rgba(47, 111, 222, 0.3);
  background: rgba(47, 111, 222, 0.08);
}

.badge.verified {
  color: #2f9e5b;
  border-color: rgba(47, 158, 91, 0.3);
  background: rgba(47, 158, 91, 0.08);
}

.badge.enabled {
  color: #2f9e5b;
}

.badge.disabled {
  color: var(--text-muted);
}

.badge.read {
  color: #2f9e5b;
}

.badge.danger {
  color: #d24b4b;
  border-color: rgba(210, 75, 75, 0.3);
  background: rgba(210, 75, 75, 0.08);
}

.server-target {
  margin-top: 6px;
  font-family: 'Cascadia Code', 'Consolas', 'Courier New', monospace;
  font-size: 11.5px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.server-meta {
  margin-top: 7px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 11.5px;
  color: var(--text-muted);
}

.err-text {
  color: #d24b4b;
}

.server-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.icon-btn {
  width: 30px;
  height: 30px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}

.icon-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 测试中等禁用状态下降低透明度，让用户明确知道点击已被接收 */
.icon-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.icon-btn.danger:hover {
  color: #d24b4b;
}

.spin {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.toggle {
  width: 38px;
  height: 22px;
  margin-left: 4px;
  border-radius: 11px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  position: relative;
  cursor: pointer;
  transition: background 0.15s ease;
}

.toggle.on {
  background: var(--accent);
  border-color: var(--accent);
}

.toggle-knob {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #fff;
  transition: transform 0.15s ease;
}

.toggle.on .toggle-knob {
  transform: translateX(16px);
}

.tools-panel {
  border-top: 1px solid var(--border);
  padding: 12px 16px 14px 36px;
  background: var(--bg-surface);
}

.tools-empty {
  font-size: 12.5px;
  color: var(--text-muted);
}

.tool-item {
  padding: 6px 0;
}

.tool-item + .tool-item {
  border-top: 1px dashed var(--border);
}

.tool-item-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.tool-item-name {
  font-family: 'Cascadia Code', 'Consolas', 'Courier New', monospace;
  font-size: 12.5px;
  color: var(--text-primary);
}

.tool-item-desc {
  margin-top: 3px;
  font-size: 12px;
  color: var(--text-muted);
}

.empty-card {
  margin-top: 22px;
  padding: 46px 24px;
  border: 1px dashed var(--border-strong);
  border-radius: 16px;
  text-align: center;
}

.empty-icon {
  width: 48px;
  height: 48px;
  margin: 0 auto;
  border-radius: 14px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  display: grid;
  place-items: center;
  color: var(--text-secondary);
}

.empty-card h2 {
  margin: 14px 0 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
}

.empty-card p {
  margin: 8px 0 0;
  font-size: 13px;
  color: var(--text-muted);
}

.empty-actions {
  margin-top: 18px;
  display: flex;
  justify-content: center;
  gap: 8px;
}

.market-hint {
  margin-top: 22px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  font-size: 12.5px;
  color: var(--text-muted);
}

/* 管理员上传提示条：说明官方 MCP / Skill 格式与模板入口 */
.official-upload-tip {
  margin-bottom: 12px;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid rgba(47, 111, 222, 0.24);
  background: rgba(47, 111, 222, 0.06);
  color: var(--text-secondary);
}

.official-upload-tip > svg {
  flex-shrink: 0;
  margin-top: 2px;
  color: #2f6fde;
}

.official-upload-tip-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.official-upload-tip-text {
  margin-top: 4px;
  font-size: 12px;
  line-height: 1.65;
  color: var(--text-secondary);
}

.official-upload-tip code,
.official-upload-intro code,
.official-upload-notes code {
  padding: 1px 4px;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-family: 'Cascadia Code', 'Consolas', 'Courier New', monospace;
  font-size: 11.5px;
}

.official-upload-intro {
  margin: 12px 0 0;
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--text-muted);
}

/* 模板工具栏：标题与复制/下载按钮 */
.template-toolbar {
  margin-top: 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.template-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.template-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

/* 模板代码块：展示与下载内容保持同一份文本 */
.template-code {
  margin: 8px 0 0;
  padding: 12px 14px;
  max-height: 260px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-surface);
  color: var(--text-primary);
  font-family: 'Cascadia Code', 'Consolas', 'Courier New', monospace;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}

.template-code.compact {
  max-height: none;
  margin-top: 6px;
}

.skill-tree-box {
  margin-top: 12px;
}

/* 上传格式注意事项列表 */
.official-upload-notes {
  margin: 12px 0 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  line-height: 1.65;
  color: var(--text-secondary);
}

/* 弹窗 */
.modal-mask {
  position: fixed;
  inset: 0;
  z-index: 90;
  background: rgba(0, 0, 0, 0.32);
  display: grid;
  place-items: center;
  padding: 24px;
}

.modal-card {
  width: 100%;
  max-width: 560px;
  max-height: 86vh;
  overflow-y: auto;
  padding: 20px 22px;
  border-radius: var(--radius-xl);
  background: var(--panel-bg);
  border: 1px solid var(--border);
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.18);
}

.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.modal-head h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
}

.form-grid {
  margin-top: 14px;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  color: var(--text-secondary);
}

.field.span-2 {
  grid-column: span 2;
}

.field input,
.field select,
.field textarea,
.import-area {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--bg-surface);
  color: var(--text-primary);
  font-family: inherit;
  font-size: 13px;
  padding: 8px 10px;
  outline: none;
  resize: vertical;
}

.field input:focus,
.field select:focus,
.field textarea:focus,
.import-area:focus {
  border-color: var(--border-strong);
}

.form-tip {
  font-size: 11.5px;
  color: var(--text-muted);
}

/* 阶段 20F：OAuth 授权配置区块 */
.oauth-box {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.oauth-switch {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-direction: row;
}

.oauth-switch input {
  width: auto;
}

.oauth-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.oauth-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.import-tip {
  margin: 12px 0 10px;
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--text-muted);
}

.import-area {
  font-family: 'Cascadia Code', 'Consolas', 'Courier New', monospace;
  font-size: 12px;
  line-height: 1.55;
}

.modal-actions {
  margin-top: 18px;
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

/* ==================== 阶段 5G：市场与在线导入 ==================== */
.market-panel {
  margin-top: 16px;
}

.market-toolbar {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--bg-surface);
}

.source-switch {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  border-radius: 10px;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  align-self: flex-start;
}

.source-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 11px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12.5px;
  cursor: pointer;
}

.source-btn.active {
  background: var(--accent);
  color: var(--accent-text);
  font-weight: 600;
}

.remote-source-row,
.market-search-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.remote-source-row input,
.market-search-row input,
.market-search-row select,
.import-input {
  height: 34px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--panel-bg);
  color: var(--text-primary);
  font-family: inherit;
  font-size: 13px;
  padding: 0 10px;
  outline: none;
  box-sizing: border-box;
}

.remote-source-row input,
.market-search-row input,
.import-input {
  flex: 1;
  min-width: 0;
}

.market-search-row select {
  flex-shrink: 0;
}

.remote-source-row input:focus,
.market-search-row input:focus,
.market-search-row select:focus,
.import-input:focus {
  border-color: var(--border-strong);
}

.market-card-item .server-actions {
  align-self: center;
}

.btn.small {
  height: 28px;
  padding: 0 10px;
  font-size: 12px;
  border-radius: 8px;
}

.badge.community {
  color: #b0691d;
  border-color: rgba(176, 105, 29, 0.3);
  background: rgba(176, 105, 29, 0.08);
}

.perm-box {
  margin-top: 10px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-surface);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.perm-line {
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-secondary);
  word-break: break-word;
}

.perm-line.warn {
  color: #b0691d;
}

.perm-line.issue {
  color: #d24b4b;
}

.audit-box {
  margin-top: 18px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-surface);
}

.audit-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
  margin-bottom: 8px;
}

.audit-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
  padding: 5px 0;
  font-size: 12px;
  color: var(--text-secondary);
}

.audit-line + .audit-line {
  border-top: 1px dashed var(--border);
}

.audit-meta {
  color: var(--text-muted);
}

.modal-card-wide {
  max-width: 720px;
}

.import-kind-tabs {
  margin-top: 14px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.import-kind-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: 12.5px;
  cursor: pointer;
}

.import-kind-btn.active {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-text);
  font-weight: 600;
}

.import-input {
  width: 100%;
  margin-top: 4px;
}

.local-pick-box {
  padding: 16px;
  border: 1px dashed var(--border-strong);
  border-radius: 12px;
  background: var(--bg-surface);
}

.local-pick-box p {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--text-muted);
}

.import-preview-list {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.import-preview-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.import-candidate {
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-surface);
}

.candidate-actions {
  margin-top: 10px;
  display: flex;
  justify-content: flex-end;
}

.confirm-mask {
  z-index: 150;
}

.confirm-card {
  max-width: 520px;
}

.confirm-target {
  margin-top: 14px;
  display: flex;
  align-items: center;
  gap: 8px;
}

.confirm-perm {
  margin-top: 10px;
}

.community-warning {
  margin-top: 12px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid rgba(176, 105, 29, 0.3);
  background: rgba(176, 105, 29, 0.08);
  color: #b0691d;
  font-size: 12px;
  line-height: 1.65;
}

.confirm-check {
  margin-top: 12px;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text-secondary);
  cursor: pointer;
}

.confirm-check input {
  margin-top: 2px;
}

/* 阶段 25：市场订阅视图与上传订阅策略样式 */
.market-view-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}

.market-sub-state {
  margin-top: 8px;
  padding: 6px 10px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.5;
  background: var(--bg-elevated, rgba(127, 127, 127, 0.08));
  color: var(--text-secondary);
}

.market-sub-state.active {
  color: #1e7f4f;
  background: rgba(30, 127, 79, 0.1);
}

.market-sub-state.pending {
  color: #9a6a12;
  background: rgba(154, 106, 18, 0.1);
}

.market-sub-state.inactive {
  color: #b0453a;
  background: rgba(176, 69, 58, 0.1);
}

.badge.sub-policy {
  border-color: rgba(63, 111, 182, 0.35);
  color: #3f6fb6;
  background: rgba(63, 111, 182, 0.08);
}

.badge.sub-status.active {
  border-color: rgba(30, 127, 79, 0.35);
  color: #1e7f4f;
  background: rgba(30, 127, 79, 0.08);
}

.badge.sub-status.pending {
  border-color: rgba(154, 106, 18, 0.35);
  color: #9a6a12;
  background: rgba(154, 106, 18, 0.08);
}

.badge.sub-status.rejected,
.badge.sub-status.expired,
.badge.sub-status.exhausted,
.badge.sub-status.cancelled {
  border-color: rgba(176, 69, 58, 0.35);
  color: #b0453a;
  background: rgba(176, 69, 58, 0.08);
}

.sub-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.sub-panel-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.sub-panel-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.sub-panel-desc {
  margin-top: 4px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.sub-card .server-meta {
  flex-wrap: wrap;
  gap: 6px 14px;
}

.sub-note {
  margin-top: 8px;
  font-size: 12px;
  color: var(--text-secondary);
}

.sub-review-row {
  margin-top: 10px;
}

.sub-review-row input {
  width: 100%;
  max-width: 420px;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--border-color, rgba(127, 127, 127, 0.25));
  background: var(--bg-input, transparent);
  color: var(--text-primary);
  font-size: 12.5px;
}

.upload-policy-box {
  margin-top: 14px;
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--border-color, rgba(127, 127, 127, 0.2));
  background: var(--bg-elevated, rgba(127, 127, 127, 0.05));
}

.policy-options {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  margin-top: 10px;
}

.policy-option {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: var(--text-primary);
  cursor: pointer;
}

.policy-fields {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 10px;
}

.policy-field {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--text-secondary);
}

.policy-field input {
  width: 110px;
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px solid var(--border-color, rgba(127, 127, 127, 0.25));
  background: var(--bg-input, transparent);
  color: var(--text-primary);
  font-size: 12.5px;
}

.policy-tip {
  margin-top: 10px;
  font-size: 12px;
  line-height: 1.65;
  color: var(--text-secondary);
}

/* 弹窗内联提示：位于遮罩弹窗内部，直接可见 */
.modal-notice {
  margin-top: 12px;
  align-items: flex-start;
}

/* 官方上传模板折叠面板：默认收起，点击展开查看格式说明 */
.official-template-details {
  margin-top: 12px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-surface);
}

.official-template-details > summary {
  cursor: pointer;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
  user-select: none;
}

.official-template-details[open] > summary {
  margin-bottom: 10px;
}

/* mcpServers JSON 文本框与本地 JSON 读取区 */
.import-json-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.import-json-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.json-file-label {
  position: relative;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
}

.hidden-file-input {
  display: none;
}

.import-json-hint {
  font-size: 12px;
  color: var(--text-muted);
}
</style>