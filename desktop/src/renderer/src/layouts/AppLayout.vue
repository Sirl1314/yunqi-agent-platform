<template>
  <div class="shell">
    <!-- 窄窗口侧栏遮罩：点击空白区域收起抽屉式侧栏 -->
    <div v-if="isNarrow && sidebarVisible" class="sb-backdrop" @click="closeNarrowSidebar" />
    <aside
      v-if="sidebarVisible"
      class="sidebar"
      :class="{ 'is-overlay': isNarrow }"
      :style="{ width: `${sidebarWidth}px` }"
    >
      <div class="sb-head">
        <div class="brand">
          <!-- 产品品牌统一为「云栖」 -->
          <span class="brand-name">云栖</span>
        </div>
        <div class="sb-head-actions">
          <button class="sb-icon-btn" title="搜索会话" @click="openSearch">
            <Search :size="15" :stroke-width="1.75" />
          </button>
        </div>
      </div>

      <!-- 新对话：清空当前会话回到欢迎页 -->
      <button class="sb-new-btn" @click="startNewChat">
        <SquarePen :size="15" :stroke-width="1.75" />
        <span>新对话</span>
      </button>

      <!-- 功能导航 -->
      <nav class="sb-nav">
        <router-link
          v-for="item in primaryMenus"
          :key="item.path"
          :to="item.path"
          class="sb-item"
        >
          <component :is="item.icon" :size="15" :stroke-width="1.75" />
          <span>{{ item.label }}</span>
        </router-link>
      </nav>

      <!-- 功能下方：会话面板（项目分组 + 普通会话），与右侧对话区共用同一份会话数据 -->
      <div class="sb-panel">
        <!-- 项目分组：仿豆包/Codex，项目下挂项目会话，项目行可新建项目内会话 -->
        <div class="sb-section-head">
          <span>项目</span>
          <button class="sb-section-add" title="新建项目" @click="openCreateProjectModal">
            <Plus :size="14" :stroke-width="1.9" />
          </button>
        </div>
        <div class="sb-projects">
          <div v-if="projects.length === 0" class="sb-empty sb-empty-sm">
            {{ auth.userId ? '暂无项目，点击右上角 + 新建' : '登录后可创建项目' }}
          </div>
          <div v-for="p in projects" :key="p.id" class="sb-project">
            <div
              class="sb-project-row"
              :title="p.workspacePath || p.name"
              @click="toggleProjectCollapse(p.id)"
            >
              <Folder :size="14" :stroke-width="1.75" class="sb-project-folder" />
              <span class="sb-project-name">{{ p.name }}</span>
              <span class="sb-project-actions">
                <!-- 项目行悬浮操作：在项目下新建会话 / 更多操作 -->
                <button title="在项目中新建会话" @click.stop="startNewChatInProject(p.id)">
                  <SquarePen :size="12" :stroke-width="1.75" />
                </button>
                <button title="更多操作" @click.stop="toggleProjectMenu(p.id)">
                  <MoreHorizontal :size="13" :stroke-width="1.75" />
                </button>
              </span>
            </div>
            <!-- 项目更多操作菜单 -->
            <div v-if="projectMenuId === p.id" class="sb-project-menu" @click.stop>
              <button @click="openEditProjectModal(p)">编辑项目</button>
              <button @click="openProjectFolder(p)">在文件夹中打开</button>
              <button class="danger" @click="removeProject(p)">删除项目</button>
            </div>
            <!-- 项目下的会话列表（默认展开，点项目行折叠/展开） -->
            <div v-if="!collapsedProjectIds[p.id]" class="sb-project-convs">
              <div
                v-for="c in conversationsOfProject(p.id)"
                :key="c.id"
                class="sb-conv nested"
                :class="{ active: c.id === convStore.currentId }"
                @click="openConversation(c.id)"
              >
                <input
                  v-if="convStore.editingId === c.id"
                  v-model="convStore.editingTitle"
                  class="sb-conv-input"
                  @click.stop
                  @keydown.enter="convStore.commitRename()"
                  @keydown.esc="convStore.cancelRename()"
                  @blur="convStore.commitRename()"
                />
                <template v-else>
                  <MessageSquare :size="13" :stroke-width="1.75" class="sb-conv-icon" />
                  <span class="sb-conv-title" :title="c.title">{{ c.title }}</span>
                  <!-- 阶段 77：置顶会话显示小图钉，在项目折叠分组内也能一眼识别 -->
                  <span v-if="c.pinnedAt" class="sb-conv-pin" title="已置顶">
                    <Pin :size="11" :stroke-width="2" />
                  </span>
                  <!-- 分支会话徽标：明确标出该会话由其它会话派生，悬停显示来源 -->
                  <span v-if="c.sourceConversationId" class="sb-conv-branch" :title="branchTooltip(c)">
                    <GitBranch :size="11" :stroke-width="1.9" />
                  </span>
                  <!-- 阶段 21N：该会话正在后台生成时右侧显示旋转状态圈（对齐豆包/主流 Agent） -->
                  <span v-if="chatRuntime.isRunning(c.id)" class="sb-conv-spinner" title="正在运行">
                    <LoaderCircle :size="13" :stroke-width="2" />
                  </span>
                  <!-- 阶段 65：该会话后台完成后用户还没点开查看，用红点提示（对齐豆包，点开会话后消失） -->
                  <span
                    v-else-if="chatRuntime.isUnread(c.id)"
                    class="sb-conv-unread"
                    title="任务已完成，点击会话查看"
                    aria-label="任务已完成，未查看"
                  ></span>
                  <!-- 阶段 21P：该会话有已暂停/中断的任务检查点，用静态图标提示（运行中不显示） -->
                  <span v-else-if="chatRuntime.isRecoverable(c.id)" class="sb-conv-paused" title="任务已暂停，点击会话可继续执行">
                    <RotateCcw :size="12" :stroke-width="2" />
                  </span>
                  <!-- 阶段 34：会话最近更新时间（今天 HH:mm / 昨天 HH:mm / 月-日），悬停时让位给操作按钮 -->
                  <span
                    v-if="c.updatedAt || c.createdAt"
                    class="sb-conv-time"
                    :title="`最近更新：${formatConversationFullTime(c.updatedAt || c.createdAt)}`"
                  >{{ formatSearchTime(c.updatedAt || c.createdAt) }}</span>
                  <span class="sb-conv-actions">
                    <!-- 阶段 77：置顶/取消置顶入口（与普通会话共用同一置顶状态与刷新逻辑） -->
                    <button :title="c.pinnedAt ? '取消置顶' : '置顶'" @click.stop="toggleConversationPin(c)">
                      <PinOff v-if="c.pinnedAt" :size="12" :stroke-width="1.75" />
                      <Pin v-else :size="12" :stroke-width="1.75" />
                    </button>
                    <button title="重命名" @click.stop="convStore.startRename(c)">
                      <Pencil :size="12" :stroke-width="1.75" />
                    </button>
                    <button title="创建分支副本（独立继续对话，不影响原会话）" @click.stop="forkConversationById(c.id)">
                      <GitBranch :size="12" :stroke-width="1.75" />
                    </button>
                    <button title="删除" @click.stop="convStore.remove(c)">
                      <Trash2 :size="12" :stroke-width="1.75" />
                    </button>
                  </span>
                </template>
              </div>
              <!-- 项目下新建但还没发首条消息的草稿会话 -->
              <div
                v-if="!convStore.currentId && convStore.draftProjectId === p.id"
                class="sb-conv nested active draft"
              >
                <MessageSquare :size="13" :stroke-width="1.75" class="sb-conv-icon" />
                <span class="sb-conv-title">新对话</span>
              </div>
            </div>
          </div>
        </div>

        <!-- 普通会话分组：不在任何项目下的会话 -->
        <div class="sb-section-head sb-section-head-convs">
          <span>会话</span>
        </div>
        <div class="sb-conv-list">
          <!-- 普通新对话草稿 -->
          <div
            v-if="!convStore.currentId && !convStore.draftProjectId"
            class="sb-conv active draft"
          >
            <MessageSquare :size="13" :stroke-width="1.75" class="sb-conv-icon" />
            <span class="sb-conv-title">新对话</span>
          </div>
          <div v-if="normalConversations.length === 0" class="sb-empty">
            {{ convStore.query.trim() ? '没有匹配的会话' : (auth.userId ? '暂无会话' : '登录后查看会话') }}
          </div>
          <!-- 阶段 77：按「置顶 / 今天 / 昨天 / 7 天内 / 30 天内 / 更早」分组展示普通会话 -->
          <div v-for="group in normalConversationGroups" :key="group.key" class="sb-conv-group">
            <!-- 分组标题：仅展示组名，组内始终按最近更新时间倒序 -->
            <div class="sb-conv-group-label" :class="{ 'is-pinned': group.key === 'pinned' }">
              {{ group.label }}
            </div>
            <div
              v-for="c in group.items"
              :key="c.id"
              class="sb-conv"
              :class="{ active: c.id === convStore.currentId }"
              @click="openConversation(c.id)"
            >
              <input
                v-if="convStore.editingId === c.id"
                v-model="convStore.editingTitle"
                class="sb-conv-input"
                @click.stop
                @keydown.enter="convStore.commitRename()"
                @keydown.esc="convStore.cancelRename()"
                @blur="convStore.commitRename()"
              />
              <template v-else>
                <MessageSquare :size="13" :stroke-width="1.75" class="sb-conv-icon" />
                <span class="sb-conv-title" :title="c.title">{{ c.title }}</span>
                <!-- 阶段 77：置顶会话显示小图钉，滑动时间分组后仍能一眼识别 -->
                <span v-if="c.pinnedAt" class="sb-conv-pin" title="已置顶">
                  <Pin :size="11" :stroke-width="2" />
                </span>
                <!-- 分支会话徽标：明确标出该会话由其它会话派生，悬停显示来源 -->
                <span v-if="c.sourceConversationId" class="sb-conv-branch" :title="branchTooltip(c)">
                  <GitBranch :size="11" :stroke-width="1.9" />
                </span>
                <!-- 阶段 21N：该会话正在后台生成时右侧显示旋转状态圈（对齐豆包/主流 Agent） -->
                <span v-if="chatRuntime.isRunning(c.id)" class="sb-conv-spinner" title="正在运行">
                  <LoaderCircle :size="13" :stroke-width="2" />
                </span>
                <!-- 阶段 65：该会话后台完成后用户还没点开查看，用红点提示（对齐豆包，点开会话后消失） -->
                <span
                  v-else-if="chatRuntime.isUnread(c.id)"
                  class="sb-conv-unread"
                  title="任务已完成，点击会话查看"
                  aria-label="任务已完成，未查看"
                ></span>
                <!-- 阶段 21P：该会话有已暂停/中断的任务检查点，用静态图标提示（运行中不显示） -->
                <span v-else-if="chatRuntime.isRecoverable(c.id)" class="sb-conv-paused" title="任务已暂停，点击会话可继续执行">
                  <RotateCcw :size="12" :stroke-width="2" />
                </span>
                <!-- 阶段 34：会话最近更新时间（今天 HH:mm / 昨天 HH:mm / 月-日），悬停时让位给操作按钮 -->
                <span
                  v-if="c.updatedAt || c.createdAt"
                  class="sb-conv-time"
                  :title="`最近更新：${formatConversationFullTime(c.updatedAt || c.createdAt)}`"
                >{{ formatSearchTime(c.updatedAt || c.createdAt) }}</span>
                <span class="sb-conv-actions">
                  <!-- 阶段 77：置顶/取消置顶入口，悬停时显示 -->
                  <button :title="c.pinnedAt ? '取消置顶' : '置顶'" @click.stop="toggleConversationPin(c)">
                    <PinOff v-if="c.pinnedAt" :size="12" :stroke-width="1.75" />
                    <Pin v-else :size="12" :stroke-width="1.75" />
                  </button>
                  <button title="重命名" @click.stop="convStore.startRename(c)">
                    <Pencil :size="12" :stroke-width="1.75" />
                  </button>
                  <button title="创建分支副本（独立继续对话，不影响原会话）" @click.stop="forkConversationById(c.id)">
                    <GitBranch :size="12" :stroke-width="1.75" />
                  </button>
                  <button title="删除" @click.stop="convStore.remove(c)">
                    <Trash2 :size="12" :stroke-width="1.75" />
                  </button>
                </span>
              </template>
            </div>
          </div>
        </div>
      </div>
      <!-- 项目菜单点击空白处关闭 -->
      <div v-if="projectMenuId" class="pm-backdrop" @click="projectMenuId = ''" />

      <div class="sb-footer">
        <!-- 仅在当前模型支持余额查询时显示余额，不再显示「主进程在线」状态 -->
        <div v-if="quotaText" class="sb-status">
          <!-- 阶段 21T：状态点随额度状态变化（正常绿 / 用尽红 / 未知灰），不再一律显示正常 -->
          <span class="dot" :class="quotaDotClass" />
          <!-- 阶段 21T：云端模型显示平台 Token 账本，BYOK 模型显示厂商余额接口，悬停说明来源 -->
          <span :title="quotaTitle">{{ quotaText }}</span>
        </div>
        <div class="sb-user-row">
          <button class="sb-user" @click="onUserClick">
            <span class="sb-avatar">
              <!-- 有本地头像就显示头像图片，和设置页保持同一张图 -->
              <img v-if="auth.avatarDataUrl" :src="auth.avatarDataUrl" alt="头像" />
              <!-- 没设头像时回退显示昵称首字 -->
              <template v-else>{{ auth.userName.slice(0, 1) || '未' }}</template>
            </span>
            <span class="sb-user-name">{{ auth.userName }}</span>
          </button>
          <button class="sb-gear" title="设置" @click="settingsStore.openAt('general')">
            <Settings :size="16" :stroke-width="1.75" />
          </button>
        </div>

        <!-- 点用户区弹出的账号菜单 -->
        <div v-if="accountMenuOpen" class="am-backdrop" @click="accountMenuOpen = false" />
        <div v-if="accountMenuOpen" class="account-menu">
          <div class="am-header">
            <span class="am-avatar">
              <!-- 有本地头像就显示头像图片，和设置页保持同一张图 -->
              <img v-if="auth.avatarDataUrl" :src="auth.avatarDataUrl" alt="头像" />
              <!-- 没设头像时回退显示昵称首字 -->
              <template v-else>{{ auth.userName.slice(0, 1) || '未' }}</template>
            </span>
            <div class="am-meta">
              <span class="am-name">{{ auth.userName }}</span>
              <span class="am-tenant">{{ auth.tenantName || (auth.tenantId ? '已登录' : '未登录') }}</span>
            </div>
          </div>
          <!-- 只有存在多个租户时才需要头部的分隔线；单租户时下面菜单前只会有一条线，避免出现两条紧挨的横线 -->
          <div v-if="auth.memberships.length > 1" class="am-divider" />
          <!-- 阶段 21B：租户切换区，列出账号可访问的租户，切换后重新加载业务数据 -->
          <div v-if="auth.memberships.length > 1" class="am-tenants">
            <div class="am-tenants-label">切换租户</div>
            <!-- 外层用 div 避免嵌套 button；当前租户/切换中/待接受均不可直接切换 -->
            <div
              v-for="m in auth.memberships"
              :key="m.membershipId"
              class="am-tenant"
              :class="{ active: m.tenantId === auth.tenantId, disabled: auth.switching }"
              role="button"
              :aria-disabled="auth.switching"
              @click="switchTenant(m)"
            >
              <span class="am-tenant-name">{{ m.tenantName }}</span>
              <span class="am-tenant-badge">{{ m.role }}</span>
              <!-- 待接受邀请：点按钮完成接受，再可切换 -->
              <button
                v-if="m.status === 'pending' && m.tenantId !== auth.tenantId"
                class="am-accept"
                :disabled="auth.switching"
                @click.stop="switchTenant(m)"
              >
                待接受
              </button>
              <Check v-else-if="m.tenantId === auth.tenantId" :size="13" :stroke-width="2" />
            </div>
          </div>
          <div class="am-divider" />
          <button class="am-item" @click="goSettings">
            <Settings :size="15" :stroke-width="1.75" />
            <span>设置</span>
          </button>
          <button class="am-item danger" @click="doLogout">
            <LogOut :size="15" :stroke-width="1.75" />
            <span>退出登录</span>
          </button>
        </div>
      </div>
    </aside>

    <!-- 侧栏与主区域之间的拖拽手柄，可左右调整侧栏宽度；收起或窄窗口时隐藏 -->
    <div
      v-if="!isNarrow && !sidebarCollapsed"
      class="sidebar-resizer"
      :class="{ 'is-resizing': isResizingSidebar }"
      role="separator"
      aria-orientation="vertical"
      title="拖动调整侧栏宽度"
      @pointerdown="onResizeStart"
    />

    <section class="main">
      <!-- 顶栏仿豆包/Codex：左侧侧栏开关与新对话，中间当前标题，右侧功能入口；搜索与设置在左侧栏，不再重复放置 -->
      <header class="topbar">
        <div class="topbar-left">
          <button
            class="tb-icon-btn"
            :title="sidebarToggleTitle"
            :aria-label="sidebarToggleTitle"
            @click="toggleSidebar"
          >
            <PanelLeft :size="17" :stroke-width="1.75" />
          </button>
          <button class="tb-icon-btn" title="新对话" aria-label="新对话" @click="startNewChat">
            <SquarePen :size="16" :stroke-width="1.75" />
          </button>
        </div>
        <div class="topbar-center">
          <!-- 标题与分支徽标同一行：让分支会话一眼可见；顶栏只展示截断后的短标题，悬停 title 仍为完整标题 -->
          <div class="page-title-row">
            <div class="page-title" :title="currentTitle">{{ topbarTitle }}</div>
            <!-- 当前会话是分支副本时展示明确徽标与来源提示 -->
            <span
              v-if="convStore.current?.sourceConversationId"
              class="page-branch-badge"
              :title="currentBranchTitle"
            >
              <GitBranch :size="11" :stroke-width="1.9" />
              <span>分支</span>
            </span>
          </div>
          <!-- 聊天页显示与豆包一致的提示副标题 -->
          <div v-if="route.path === '/chat'" class="page-subtitle">AI 生成可能有误 请核实</div>
        </div>
        <div class="topbar-right">
          <!-- 阶段 14E：Agent 性能评测看板入口（带文字，避免只放图标找不到）；阶段 21M：仅平台最高管理员可见 -->
          <button
            v-if="route.path === '/chat' && canViewEval"
            class="tb-pill-btn"
            title="打开 Agent 性能评测看板"
            aria-label="性能评测看板"
            @click="evalOpen = true"
          >
            <Gauge :size="15" :stroke-width="1.85" />
            <span>性能评测</span>
          </button>
          <!-- 阶段 27：信息中心铃铛（未读角标、消息抽屉、登录未读官方公告弹窗）；按用户要求放在性能评测右侧 -->
          <NotificationBell v-if="auth.userId" />
          <!-- 阶段 23：任务产物入口统一打开右侧工作台产物页 -->
          <button
            v-if="route.path === '/chat'"
            class="tb-icon-btn"
            title="任务产物"
            aria-label="任务产物"
            @click="workbenchStore.open('artifacts')"
          >
            <FolderOpen :size="16" :stroke-width="1.75" />
          </button>
          <!-- 阶段 32：对话摘要入口（右侧工作台总览页签：相关记忆/产物/资源/后台任务/任务规划） -->
          <button
            v-if="route.path === '/chat'"
            class="tb-icon-btn"
            :class="{ 'tb-icon-btn-active': workbenchStore.visible && workbenchStore.tab === 'overview' }"
            title="对话摘要"
            aria-label="对话摘要"
            @click="workbenchStore.open('overview')"
          >
            <ListTree :size="16" :stroke-width="1.75" />
          </button>
          <!-- 文件修改记录：查看当前会话内置文件工具改了什么，并可一键回滚 -->
          <button
            v-if="route.path === '/chat'"
            class="tb-icon-btn"
            title="文件修改"
            aria-label="文件修改"
            @click="openFileHistory"
          >
            <History :size="16" :stroke-width="1.75" />
          </button>
          <!-- 阶段 23 修订：右侧工作台开关放在顶栏最右端，符合主流 Agent 侧栏开关位置习惯 -->
          <button
            v-if="route.path === '/chat'"
            class="tb-icon-btn"
            :class="{ 'tb-icon-btn-active': workbenchStore.visible }"
            :title="workbenchStore.visible ? '收起侧边工作台' : '打开侧边工作台（内置浏览器）'"
            aria-label="侧边工作台"
            @click="workbenchStore.toggle()"
          >
            <PanelRight :size="16" :stroke-width="1.75" />
          </button>
        </div>
      </header>
      <!-- 阶段 23：主内容区与右侧停靠工作台并排；工作台全屏时临时隐藏聊天/页面内容 -->
      <div class="content-row">
        <!-- 聊天与其他路由页面 -->
        <!-- 聊天页用 KeepAlive 缓存：切到培训/定时任务等页面时只隐藏不卸载，后台任务继续收流式事件、不丢进度 -->
        <main v-show="!workbenchShown || !workbenchStore.maximized" class="content">
          <router-view v-slot="{ Component }">
            <KeepAlive include="ChatView">
              <component :is="Component" />
            </KeepAlive>
          </router-view>
        </main>
        <!-- 工作台左边缘拖拽手柄：仅展开且非全屏时显示 -->
        <div
          v-if="workbenchShown && !workbenchStore.maximized"
          class="workbench-resizer"
          :class="{ 'is-resizing': isWorkbenchResizing }"
          role="separator"
          aria-orientation="vertical"
          title="拖动调整工作台宽度"
          @pointerdown="onWorkbenchResizeStart"
        />
        <!-- 右侧工作台挂载容器：无论显隐都保持组件挂载，后台接收智能体浏览器状态并在用户主动打开时立即显示 -->
        <aside
          class="workbench-dock"
          :class="{ open: workbenchShown, maximized: workbenchStore.maximized, resizing: isWorkbenchResizing }"
          :style="{ width: workbenchDockWidth }"
        >
          <WorkbenchSidePanel />
        </aside>
      </div>
    </section>
  </div>

  <!-- 全局搜索面板：点侧栏顶部搜索图标或 Ctrl+K 弹出，仿豆包搜索弹层 -->
  <div v-if="searchOpen" class="search-overlay" @mousedown.self="closeSearch">
    <div class="search-modal" role="dialog" aria-label="搜索会话">
      <div class="sm-head">
        <Search :size="16" :stroke-width="1.75" />
        <input
          ref="searchInputRef"
          v-model="convStore.query"
          class="sm-input"
          placeholder="搜索"
          @input="convStore.scheduleSearch()"
          @keydown.enter.prevent="openFirstSearchResult"
        />
        <button class="sm-close" title="关闭搜索" @click="closeSearch">
          <X :size="16" :stroke-width="1.75" />
        </button>
      </div>
      <div class="sm-tabs">
        <button class="sm-tab" :class="{ active: searchTab === 'all' }" @click="searchTab = 'all'">全部</button>
        <button class="sm-tab" :class="{ active: searchTab === 'conv' }" @click="searchTab = 'conv'">对话</button>
      </div>
      <div class="sm-body">
        <div class="sm-label">{{ convStore.query.trim() ? '搜索结果' : '最近对话' }}</div>
        <div v-if="convStore.list.length === 0" class="sm-empty">
          {{ convStore.query.trim() ? '没有匹配的会话' : '暂无会话' }}
        </div>
        <button
          v-for="c in convStore.list"
          :key="c.id"
          class="sm-item"
          @click="openFromSearch(c.id)"
        >
          <span class="sm-item-icon">
            <MessageSquare :size="14" :stroke-width="1.75" />
          </span>
          <span class="sm-item-title">{{ c.title }}</span>
          <span class="sm-item-time">{{ formatSearchTime(c.updatedAt) }}</span>
        </button>
      </div>
      <div class="sm-foot">
        <span><kbd>esc</kbd> 退出搜索</span>
        <span><kbd>↵</kbd> 打开首个结果</span>
      </div>
    </div>
  </div>

  <!-- 文件修改记录弹窗：diff 审查与回滚 -->
  <div v-if="fileHistoryOpen" class="fh-overlay" @mousedown.self="fileHistoryOpen = false">
    <div class="fh-modal" role="dialog" aria-label="文件修改记录">
      <div class="fh-head">
        <div class="fh-title">
          <History :size="17" :stroke-width="1.75" />
          <span>文件修改记录</span>
        </div>
        <div class="fh-head-actions">
          <button class="fh-refresh" :disabled="fileHistoryLoading" @click="refreshFileHistory">
            {{ fileHistoryLoading ? '加载中…' : '刷新' }}
          </button>
          <button class="fh-close" title="关闭" @click="fileHistoryOpen = false">
            <X :size="16" :stroke-width="1.75" />
          </button>
        </div>
      </div>
      <div v-if="fileHistoryMessage" class="fh-message">{{ fileHistoryMessage }}</div>
      <div v-if="!convStore.currentId" class="fh-empty">发送首条消息创建会话后，这里会记录内置文件工具的修改。</div>
      <div v-else-if="fileHistoryChanges.length === 0 && !fileHistoryLoading" class="fh-empty">
        当前会话暂无文件修改。只有内置 file_write / file_edit 会生成可回滚记录；命令或 Python 脚本直接写文件不在此列表。
      </div>
      <div v-else class="fh-list">
        <article v-for="change in fileHistoryChanges" :key="change.id" class="fh-item" :class="{ reverted: change.reverted }">
          <div class="fh-item-head">
            <div class="fh-path-wrap">
              <span class="fh-op" :class="`op-${change.operation}`">{{ fileOperationLabel(change.operation) }}</span>
              <span class="fh-path" :title="change.path">{{ change.path }}</span>
            </div>
            <div class="fh-item-right">
              <span class="fh-stat add">+{{ change.addedLines }}</span>
              <span class="fh-stat del">-{{ change.removedLines }}</span>
              <span class="fh-time">{{ formatFileChangeTime(change.createdAt) }}</span>
              <button
                class="fh-revert"
                :disabled="change.reverted || fileHistoryRevertingId === change.id"
                @click="revertFileChange(change)"
              >
                <RotateCcw :size="13" :stroke-width="1.75" />
                <span>{{ change.reverted ? '已回滚' : fileHistoryRevertingId === change.id ? '回滚中…' : '回滚' }}</span>
              </button>
            </div>
          </div>
          <pre class="fh-diff">{{ change.diff }}</pre>
        </article>
      </div>
    </div>
  </div>

  <!-- 阶段 14D：任务产物工作台弹窗：列表 + 预览 + 定位/导出 -->
  <div v-if="artifactsOpen" class="fh-overlay" @mousedown.self="artifactsOpen = false">
    <div class="fh-modal ac-modal" role="dialog" aria-label="任务产物">
      <div class="fh-head">
        <div class="fh-title">
          <FolderOpen :size="17" :stroke-width="1.75" />
          <span>任务产物</span>
        </div>
        <div class="fh-head-actions">
          <button class="fh-refresh" :disabled="readOnlyArtifacts" @click="openArtifactWorkspace">打开工作区</button>
          <button class="fh-refresh" :disabled="artifactsLoading" @click="refreshArtifacts">
            {{ artifactsLoading ? '加载中…' : '刷新' }}
          </button>
          <button class="fh-close" title="关闭" @click="artifactsOpen = false">
            <X :size="16" :stroke-width="1.75" />
          </button>
        </div>
      </div>
      <div v-if="artifactsMessage" class="fh-message">{{ artifactsMessage }}</div>
      <div v-if="!convStore.currentId" class="fh-empty">发送首条消息创建会话后，智能体生成的文件会出现在这里。</div>
      <div v-else-if="artifactItems.length === 0 && !artifactsLoading" class="fh-empty">
        当前会话工作区还没有文件。可以让智能体生成报告、表格、脚本或图片后再来查看。
      </div>
      <div v-else class="ac-body">
        <div class="ac-list">
          <div class="ac-filter-row">
            <button class="ac-filter" :class="{ active: artifactFilter === 'all' }" @click="artifactFilter = 'all'">全部</button>
            <button class="ac-filter" :class="{ active: artifactFilter === 'output' }" @click="artifactFilter = 'output'">生成产物</button>
            <button class="ac-filter" :class="{ active: artifactFilter === 'upload' }" @click="artifactFilter = 'upload'">上传文件</button>
            <button class="ac-filter ac-batch-btn" :disabled="artifactChecked.length === 0 || checkedArtifactsHaveGenerating" :title="checkedArtifactsHaveGenerating ? '勾选项中包含仍在生成的产物，请等待任务完成后再导出' : '导出选中'" @click="exportSelectedArtifacts">导出选中（{{ artifactChecked.length }}）</button>
          </div>
          <button
            v-for="item in filteredArtifacts"
            :key="item.relativePath"
            type="button"
            class="ac-item"
            :class="{ active: selectedArtifact?.relativePath === item.relativePath, generating: isArtifactGenerating(item) }"
            @click="selectArtifact(item)"
          >
            <input
              type="checkbox"
              class="ac-check"
              :checked="artifactChecked.includes(item.relativePath)"
              @click.stop
              @change="toggleArtifactChecked(item.relativePath)"
            />
            <span class="ac-item-name">{{ item.name }}</span>
            <!-- 生成中产物明确标为「生成中…」，避免用户误以为任务已经结束 -->
            <span class="ac-item-meta">{{ artifactKindLabel(item.kind) }} · {{ formatArtifactSize(item.size) }} · {{ formatArtifactTime(item.modifiedAt) }} · {{ item.source === 'upload' ? '上传' : isArtifactGenerating(item) ? '生成中…' : '生成' }}</span>
          </button>
        </div>
        <div class="ac-preview">
          <template v-if="selectedArtifact">
            <div class="ac-preview-head">
              <span class="ac-preview-name" :title="selectedArtifact.relativePath">{{ selectedArtifact.relativePath }}</span>
              <div class="ac-preview-actions">
                <!-- 阶段 23：在右侧工作台打开当前产物（HTML/Markdown 真渲染预览） -->
                <button class="fh-refresh" @click="openSelectedArtifactInWorkbench">在侧边栏打开</button>
                <button class="fh-refresh" @click="revealArtifact(selectedArtifact)">在文件夹中显示</button>
                <!-- 生成中禁用导出，避免把过程版本当最终结果带走 -->
                <button
                  class="fh-refresh"
                  :disabled="selectedArtifactGenerating"
                  :title="selectedArtifactGenerating ? '任务仍在处理中，完成后可导出最终版本' : '导出'"
                  @click="exportArtifact(selectedArtifact)"
                >
                  导出
                </button>
              </div>
            </div>
            <!-- 过程版本提示条：任务结束后自动刷新为最终结果 -->
            <div v-if="selectedArtifactGenerating" class="ac-preview-draft">
              任务仍在处理中，当前为过程版本，完成后会自动刷新为最终结果
            </div>
            <!-- 阶段 23：统一使用产物预览组件，HTML/Markdown 默认渲染预览并支持源码切换 -->
            <div class="ac-preview-stage">
              <ArtifactPreviewBody
                :artifact="artifactPreview"
                :file-name="selectedArtifact.name"
                :loading="artifactPreviewLoading"
                :error="artifactPreviewError"
              />
            </div>
            <!-- 阶段 17E：版本历史与对比（来源内置文件工具修改记录） -->
            <div v-if="artifactVersions.length > 0" class="ac-versions">
              <div class="ac-versions-head">
                <span>版本历史（{{ artifactVersions.length }}）</span>
                <button class="fh-refresh" :disabled="artifactCompareIds.length !== 2" @click="compareSelectedVersions">对比选中版本</button>
              </div>
              <div v-for="version in artifactVersions" :key="version.id" class="ac-version-item">
                <input
                  type="checkbox"
                  class="ac-check"
                  :checked="artifactCompareIds.includes(version.id)"
                  @change="toggleVersionCompare(version.id)"
                />
                <div class="ac-version-body">
                  <div class="ac-version-title">{{ version.operation }} · {{ formatArtifactTime(version.createdAt) }} · +{{ version.addedLines }} -{{ version.removedLines }}</div>
                  <pre class="ac-version-diff">{{ version.diff }}</pre>
                </div>
              </div>
              <pre v-if="artifactCompareResult" class="ac-version-diff ac-compare-result">{{ artifactCompareResult }}</pre>
            </div>
          </template>
          <div v-else class="fh-empty">选择左侧文件查看预览</div>
        </div>
      </div>
    </div>
  </div>

  <!-- 阶段 14E：Agent 性能评测弹窗；阶段 21M：同样只对平台最高管理员渲染 -->
  <AgentEvalModal v-if="evalOpen && canViewEval" @close="evalOpen = false" />

  <!-- 创建 / 编辑项目弹窗：仿豆包「项目名称 + 工作目录」 -->
  <div v-if="projectModalOpen" class="pm-overlay" @mousedown.self="closeProjectModal">
    <div class="pm-modal" role="dialog" aria-label="项目">
      <div class="pm-modal-head">
        <h3>{{ projectModalMode === 'create' ? '创建项目' : '编辑项目' }}</h3>
        <button class="pm-modal-close" title="关闭" @click="closeProjectModal">
          <X :size="16" :stroke-width="1.75" />
        </button>
      </div>
      <label class="pm-field-label">项目名称</label>
      <div class="pm-input-wrap">
        <Folder :size="15" :stroke-width="1.75" class="pm-input-icon" />
        <input
          v-model="projectFormName"
          class="pm-input"
          placeholder="输入项目名称..."
          maxlength="40"
          @keydown.enter="submitProjectModal"
        />
      </div>
      <label class="pm-field-label">工作目录</label>
      <button class="pm-folder-btn" :title="projectFormPath || '选择本地文件夹'" @click="pickProjectFolder">
        <FolderPlus :size="15" :stroke-width="1.75" />
        <span class="pm-folder-text">{{ projectFormPath || '添加本地文件夹' }}</span>
      </button>
      <p class="pm-tip">项目下的会话将以该文件夹作为 Agent 工作区，文件读写与命令默认限制在目录内，越界需授权。</p>
      <p v-if="projectFormError" class="pm-error">{{ projectFormError }}</p>
      <div class="pm-modal-actions">
        <button class="pm-btn cancel" @click="closeProjectModal">取消</button>
        <button class="pm-btn primary" :disabled="projectSaving" @click="submitProjectModal">
          {{ projectSaving ? '保存中...' : projectModalMode === 'create' ? '创建' : '保存' }}
        </button>
      </div>
    </div>
  </div>

  <!-- 登录弹窗：未登录点用户区时弹出，可关闭 -->
  <LoginModal v-if="loginModalOpen" @close="loginModalOpen = false" />

  <!-- 设置弹窗：点齿轮、账号菜单或聊天页「管理模型」弹出 -->
  <SettingsModal
    v-if="settingsStore.open"
    :initial-tab="settingsStore.initialTab"
    @close="settingsStore.close()"
  />
</template>

<script setup lang="ts">
import { computed, KeepAlive, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
// 全局自定义确认弹窗
import { askConfirm } from '../composables/confirm'
import {
  MessageSquare,
  Bot,
  CalendarClock,
  Cloud,
  Puzzle,
  SquarePen,
  Settings,
  Search,
  LogOut,
  Pencil,
  GitBranch,
  Trash2,
  Folder,
  FolderPlus,
  Plus,
  MoreHorizontal,
  X,
  PanelLeft,
  // 阶段 23：右侧工作台切换按钮图标
  PanelRight,
  History,
  RotateCcw,
  FolderOpen,
  // 阶段 32：对话摘要入口图标
  ListTree,
  Gauge,
  Check,
  // 阶段 46：培训中心菜单图标
  GraduationCap,
  // 阶段 57：资料库与培训管理菜单图标
  BookOpen,
  ClipboardCheck,
  // 阶段 21N：侧栏运行中会话的旋转状态圈图标
  LoaderCircle,
  // 阶段 77：会话置顶/取消置顶图标
  Pin,
  PinOff
} from 'lucide-vue-next'
import { desktopApi } from '../api'
// 共享模型列表与当前选中模型（与聊天页模型选择器同一份数据源）
import { useModels } from '../composables/useModels'
import type {
  ConversationView,
  ArtifactItemView,
  ArtifactReadResult,
  ArtifactVersionView,
  FileChangeView,
  ProjectView,
  ProviderBalanceView,
  TenantMembershipView,
  // 阶段 61：主进程后台校准会话资料后推送的更新事件
  AuthSessionUpdatedEvent
} from '@shared/models'
import { useAuthStore } from '../stores/auth'
import { useConversationsStore } from '../stores/conversations'
// 阶段 21T：平台额度纯展示与模型归属判断工具（与模型选择器/管理员页共用同一套规则）
import { buildPlatformQuotaDisplay, isPlatformQuotaModel } from '@shared/quota-format'
// 顶栏标题展示截断工具：与新建会话标题长度上限共用同一份共享约定
import { truncateTitleForTopbar } from '@shared/conversation-title'
// 阶段 77：普通会话按置顶与本地自然日分组（共享纯函数，便于单测）
import { groupConversationsByTime } from '@shared/conversation-groups'
// 阶段 21T：平台额度仓库（单一数据源），侧栏与管理页、模型选择器共用
import { usePlatformQuotaStore } from '../stores/platformQuota'
// 阶段 21N：会话后台运行态仓库，侧栏据此给运行中的会话显示旋转状态圈
import { useChatRuntimeStore } from '../stores/chatRuntime'
// 项目仓库：侧栏项目分组与聊天页底部项目选择器共用同一份数据
import { useProjectsStore } from '../stores/projects'
import { useSettingsStore } from '../stores/settings'
// 阶段 21A：全局通知队列，租户切换结果走这里提示
import { useNoticesStore } from '../stores/notices'
// 阶段 21B：自定义智能体列表也按租户隔离，切换租户后要重载
import { useAgentsStore } from '../stores/agents'
import LoginModal from '../components/auth/LoginModal.vue'
import SettingsModal from '../components/settings/SettingsModal.vue'
// 阶段 27：顶栏信息中心铃铛
import NotificationBell from '../components/common/NotificationBell.vue'
// 阶段 14E：Agent 性能评测看板弹窗
import AgentEvalModal from '../components/common/AgentEvalModal.vue'
// 阶段 23：统一产物预览组件（HTML/Markdown 渲染预览 + 源码切换）
import ArtifactPreviewBody from '../components/common/ArtifactPreviewBody.vue'
// 「生成中」过程版本统一判定：与右侧工作台共用，避免弹窗与侧栏状态口径不一致
import { isArtifactInProgress } from '@shared/artifact-preview'
// 阶段 23：右侧工作台 UI 仓库与侧边工作台组件
import { useWorkbenchStore } from '../stores/workbench'
import WorkbenchSidePanel from '../components/workbench/WorkbenchSidePanel.vue'

const route = useRoute()
// 路由实例，退出登录后跳登录页
const router = useRouter()
// 认证状态仓库，侧栏底部展示登录用户名
const auth = useAuthStore()
// 阶段 21A：全局通知队列（错误/成功提示统一出口）
const notices = useNoticesStore()
// 阶段 21B：自定义智能体仓库，切换租户后重载
const agentsStore = useAgentsStore()
// 模型列表与当前选中模型：用于查询对应服务商账户余额
const { activeModel, loadModels } = useModels()
// 当前模型服务商的余额查询结果；null 表示未取到或当前厂商不支持
const providerBalance = ref<ProviderBalanceView | null>(null)
// 阶段 21T：平台额度仓库（与模型选择器、管理员页共用同一份 summary）
const platformQuotaStore = usePlatformQuotaStore()
// 阶段 21T：平台额度展示结果（加载/不可用/可用/已用尽）
const platformQuotaDisplay = computed(() => buildPlatformQuotaDisplay(platformQuotaStore.summary, platformQuotaStore.loading))
// 阶段 21T：当前模型是否走云端平台 Token 账本，决定侧栏查平台余额还是厂商现金余额
const activeModelUsesPlatformQuota = computed(() => isPlatformQuotaModel(activeModel.value))
// 阶段 21T：余额展示文案：云端模型显示平台 Token 剩余量；BYOK 厂商按原逻辑显示现金余额，两者不混用
const quotaText = computed(() => {
  // 云端目录模型走平台 Token 账本，即使查询中/失败也给出明确状态，不伪造金额
  if (activeModelUsesPlatformQuota.value) return platformQuotaDisplay.value.sidebarText
  // 取厂商余额查询结果
  const info = providerBalance.value
  // 不支持、查询失败或没有有效金额时不显示
  if (!info || !info.supported || !info.ok || typeof info.amount !== 'number') return ''
  // 币种符号：人民币用 ¥，美元用 $
  const symbol = info.currency === 'CNY' ? '¥' : info.currency === 'USD' ? '$' : `${info.currency ?? ''} `
  // 统一保留两位小数
  return `余额 ${symbol}${info.amount.toFixed(2)}`
})
// 阶段 21T：余额状态点样式：云端用尽标红，未知/查询中灰显，正常显示绿色
const quotaDotClass = computed(() => {
  // 云端模型按额度状态区分
  if (activeModelUsesPlatformQuota.value) {
    // 已用尽标红
    if (platformQuotaDisplay.value.exhausted) return 'bad'
    // 未拿到有效余额时灰显，不误报正常
    if (!platformQuotaDisplay.value.available) return 'off'
    // 有真实余额时显示正常绿点
    return 'ok'
  }
  // BYOK 厂商余额能显示时一律绿色（原有逻辑）
  return 'ok'
})
// 阶段 21T：余额悬停说明：云端明确是平台 Token 账本且当前账号独立，BYOK 明确来自服务商余额接口
const quotaTitle = computed(() => {
  // 云端模型使用平台额度明细
  if (activeModelUsesPlatformQuota.value) return platformQuotaDisplay.value.detail
  // 非云端模型沿用原提示
  return '来自当前模型服务商账户余额接口'
})
// 余额轮询定时器
let usageTimer: ReturnType<typeof setInterval> | null = null
// 会话仓库：左侧会话面板与右侧聊天页共用同一份数据
const convStore = useConversationsStore()
// 阶段 21N：会话运行态仓库（与聊天页共用，后台生成时侧栏显示旋转状态圈）
const chatRuntime = useChatRuntimeStore()
// 项目仓库：左侧栏「项目」分组数据源，主进程 projects:list 返回，与聊天页底部项目选择器同源
const projectStore = useProjectsStore()
// 当前账号的项目列表（直接引用仓库列表，保证新建/编辑/删除后侧栏与底部胶囊同步刷新）
const projects = computed<ProjectView[]>(() => projectStore.list)
// 项目行「更多操作」当前展开的项目 ID
const projectMenuId = ref('')
// 已折叠的项目 ID 映射（默认全部展开，点项目行折叠/展开）
const collapsedProjectIds = ref<Record<string, boolean>>({})
// 创建 / 编辑项目弹窗是否打开
const projectModalOpen = ref(false)
// 弹窗模式：新建项目 / 编辑已有项目
const projectModalMode = ref<'create' | 'edit'>('create')
// 正在编辑的项目 ID
const projectEditId = ref('')
// 项目名称表单值
const projectFormName = ref('')
// 项目工作目录表单值
const projectFormPath = ref('')
// 项目弹窗错误提示
const projectFormError = ref('')
// 项目表单是否正在提交
const projectSaving = ref(false)
// 会话搜索输入框引用
const searchInputRef = ref<HTMLInputElement | null>(null)
// 全局搜索弹层是否打开
const searchOpen = ref(false)
// 搜索弹层当前分类：全部 / 对话（当前只有会话数据，两者都展示会话列表）
const searchTab = ref<'all' | 'conv'>('all')
// 当前账号的所有项目（项目分组显示用，与创建/编辑弹窗同源）
const normalConversations = computed<ConversationView[]>(() =>
  convStore.list.filter((item) => !item.projectId)
)
// 阶段 77：普通会话按「置顶 / 今天 / 昨天 / 7 天内 / 30 天内 / 更早」分组，排序与标题统一由共享纯函数计算
const normalConversationGroups = computed(() => groupConversationsByTime(normalConversations.value))
// 当前高亮所属项目：优先取当前会话的 projectId，其次取项目新对话草稿的 projectId
const activeProjectId = computed(() => {
  // 已有会话按会话归属判断
  if (convStore.currentId) return convStore.current?.projectId ?? ''
  // 新对话草稿按草稿项目判断
  return convStore.draftProjectId
})
// 账号菜单是否展开
const accountMenuOpen = ref(false)
// 登录弹窗是否打开
const loginModalOpen = ref(false)
// 设置弹窗全局状态
const settingsStore = useSettingsStore()
// 阶段 23：右侧工作台 UI 仓库（浏览器 / 产物面板）
const workbenchStore = useWorkbenchStore()
// 文件修改记录弹窗是否打开
const fileHistoryOpen = ref(false)
// 文件修改记录是否正在加载
const fileHistoryLoading = ref(false)
// 文件修改记录列表
const fileHistoryChanges = ref<FileChangeView[]>([])
// 文件修改记录提示信息
const fileHistoryMessage = ref('')
// 当前正在回滚的变更记录 ID
const fileHistoryRevertingId = ref('')

// ===== 阶段 14D：任务产物工作台 =====
// 产物弹窗是否打开
const artifactsOpen = ref(false)
// 阶段 14E：性能评测弹窗是否打开
const evalOpen = ref(false)
// 阶段 21M：性能评测面板属于平台最高管理员（用于迭代产品），只有拥有平台审计/最高权限的账号可见
const canViewEval = computed(() => auth.hasPermission('platform.audit.view'))
// 产物列表是否正在加载
const artifactsLoading = ref(false)
// 产物提示信息
const artifactsMessage = ref('')
// 当前会话工作区文件列表
const artifactItems = ref<ArtifactItemView[]>([])
// 产物筛选：全部 / 智能体生成 / 用户上传
const artifactFilter = ref<'all' | 'output' | 'upload'>('all')
// 当前选中的产物
const selectedArtifact = ref<ArtifactItemView | null>(null)
// 当前产物预览加载中
const artifactPreviewLoading = ref(false)
// 当前产物预览错误
const artifactPreviewError = ref('')
// 当前产物预览结果
const artifactPreview = ref<ArtifactReadResult | null>(null)
// 阶段 17E：批量导出勾选的相对路径列表
const artifactChecked = ref<string[]>([])
// 阶段 17E：当前选中产物的版本历史
const artifactVersions = ref<ArtifactVersionView[]>([])
// 阶段 17E：用于对比的两条版本记录 ID
const artifactCompareIds = ref<string[]>([])
// 阶段 17E：最近一次版本对比结果文本
const artifactCompareResult = ref('')
// 无当前会话时禁用“打开工作区”
const readOnlyArtifacts = computed(() => !convStore.currentId)
// 按筛选条件过滤后的产物列表
const filteredArtifacts = computed(() => {
  // 按来源过滤
  if (artifactFilter.value === 'all') return artifactItems.value
  // 生成产物或上传文件
  return artifactItems.value.filter((item) => item.source === artifactFilter.value)
})
// 当前会话是否正在运行（用于区分产物是过程版本还是最终版本）
const artifactConversationRunning = computed(() => (convStore.currentId ? chatRuntime.isRunning(convStore.currentId) : false))
// 当前会话本轮运行开始时间戳（毫秒，未运行时为 0）
const artifactConversationStartedAt = computed(() => (convStore.currentId ? chatRuntime.runningSince(convStore.currentId) : 0))

/** 判断产物是否为本轮任务仍在写入的过程版本（与侧边工作台共用同一判定函数）。 */
function isArtifactGenerating(item: ArtifactItemView | null | undefined): boolean {
  // 运行中 + 本轮开始后修改的生成产物才算生成中
  return isArtifactInProgress(item, artifactConversationRunning.value, artifactConversationStartedAt.value)
}

// 当前选中的产物是否仍在生成中（生成中禁用导出并显示过程版本提示）
const selectedArtifactGenerating = computed(() => isArtifactGenerating(selectedArtifact.value))
// 勾选的产物中是否包含仍在生成的项（包含时禁用批量导出）
const checkedArtifactsHaveGenerating = computed(() =>
  artifactItems.value.some((item) => artifactChecked.value.includes(item.relativePath) && isArtifactGenerating(item))
)

// 打开任务产物弹窗并加载当前会话文件
async function openArtifacts(): Promise<void> {
  // 打开弹窗并清空提示
  artifactsOpen.value = true
  artifactsMessage.value = ''
  // 刷新列表
  await refreshArtifacts()
  // 重新打开时若保留选中项，按最新文件内容重载预览，避免展示任务结束前的旧版本
  if (selectedArtifact.value) await selectArtifact(selectedArtifact.value)
}

/** 阶段 23：把当前选中的产物移到右侧工作台，并关闭旧弹窗。 */
function openSelectedArtifactInWorkbench(): void {
  // 无选中项或会话直接返回
  if (!selectedArtifact.value || !convStore.currentId) return
  // 请求工作台切到产物页并选中当前文件
  workbenchStore.focusArtifact(convStore.currentId, selectedArtifact.value.relativePath)
  // 关闭旧弹窗
  artifactsOpen.value = false
}

// 刷新当前会话工作区产物列表
async function refreshArtifacts(): Promise<void> {
  // 无会话清空列表
  if (!convStore.currentId) {
    artifactItems.value = []
    selectedArtifact.value = null
    artifactPreview.value = null
    return
  }
  // 进入加载态
  artifactsLoading.value = true
  try {
    // 调主进程扫描工作区（内部校验登录与会话归属）
    const result = await window.api.artifacts.list(convStore.currentId)
    // 成功更新列表
    if (result.ok) {
      artifactItems.value = result.items || []
      artifactsMessage.value = ''
      // 尽量保持原选中项；已不存在则清空预览
      if (selectedArtifact.value) {
        const still = artifactItems.value.find((item) => item.relativePath === selectedArtifact.value?.relativePath)
        selectedArtifact.value = still || null
        if (!still) artifactPreview.value = null
      }
    } else {
      // 失败展示原因
      artifactsMessage.value = result.message || '读取任务产物失败'
    }
  } catch (error) {
    // 异常展示原因
    artifactsMessage.value = error instanceof Error ? error.message : '读取任务产物失败'
  } finally {
    // 结束加载态
    artifactsLoading.value = false
  }
}

// 选中产物并加载预览
async function selectArtifact(item: ArtifactItemView): Promise<void> {
  // 记录选中项并重置预览状态
  selectedArtifact.value = item
  artifactPreview.value = null
  artifactPreviewError.value = ''
  // 阶段 17E：重置版本历史与对比状态
  artifactVersions.value = []
  artifactCompareIds.value = []
  artifactCompareResult.value = ''
  // 非当前会话不读取
  if (!convStore.currentId) return
  // 进入加载态
  artifactPreviewLoading.value = true
  try {
    // 调主进程安全读取（限制在工作区内）
    const result = await window.api.artifacts.read(convStore.currentId, item.relativePath)
    // 选中项已切换时丢弃过期结果
    if (selectedArtifact.value?.relativePath !== item.relativePath) return
    // 成功保存预览结果
    if (result.ok) {
      artifactPreview.value = result
    } else {
      // 失败展示可读原因
      artifactPreviewError.value = result.message || '无法预览该文件'
    }
  } catch (error) {
    // 异常展示原因
    artifactPreviewError.value = error instanceof Error ? error.message : '读取预览失败'
  } finally {
    // 结束加载态
    artifactPreviewLoading.value = false
  }
  // 阶段 17E：异步加载该文件的版本历史（失败静默，不影响预览）
  await loadArtifactVersions(item.relativePath)
}

// 监听当前会话运行态变化：产物弹窗打开时，任务结束自动刷新为最终版本
watch(
  () => (convStore.currentId ? chatRuntime.isRunning(convStore.currentId) : false),
  async (running, wasRunning) => {
    // 状态未翻转或弹窗未打开时跳过（下次打开会重新加载）
    if (running === wasRunning || !artifactsOpen.value) return
    // 刷新产物列表（大小与修改时间更新）
    await refreshArtifacts()
    // 运行结束且当前有选中项时重新读取最终版预览
    if (!running && selectedArtifact.value) {
      // 取刷新后仍存在的同路径条目
      const latest = artifactItems.value.find((item) => item.relativePath === selectedArtifact.value?.relativePath)
      // 仍存在则重新加载预览
      if (latest) await selectArtifact(latest)
    }
  }
)

// 阶段 17E：加载指定产物的文件版本历史
async function loadArtifactVersions(relativePath: string): Promise<void> {
  // 无当前会话直接返回
  if (!convStore.currentId) return
  try {
    // 调主进程读取内置文件工具的修改记录
    const result = await window.api.artifacts.versions(convStore.currentId, relativePath)
    // 已切换选中项时丢弃过期结果
    if (selectedArtifact.value?.relativePath !== relativePath) return
    // 成功更新版本列表
    if (result.ok) artifactVersions.value = result.items || []
  } catch {
    // 版本历史读取失败不阻断预览
  }
}

// 阶段 17E：切换产物批量导出勾选状态
function toggleArtifactChecked(relativePath: string): void {
  // 已勾选则移除
  if (artifactChecked.value.includes(relativePath)) {
    artifactChecked.value = artifactChecked.value.filter((item) => item !== relativePath)
    return
  }
  // 未勾选则追加
  artifactChecked.value = [...artifactChecked.value, relativePath]
}

// 阶段 17E：批量导出勾选的产物
async function exportSelectedArtifacts(): Promise<void> {
  // 无会话或无勾选项直接返回
  if (!convStore.currentId || artifactChecked.value.length === 0) return
  try {
    // 调主进程选择目录并按相对路径复制
    const result = await window.api.artifacts.exportBatch(convStore.currentId, artifactChecked.value)
    // 用户取消不提示
    if (result.cancelled) return
    // 成功展示汇总
    if (result.ok) {
      artifactsMessage.value = `已批量导出 ${result.exportedCount ?? 0} 个文件到：${result.targetDir || ''}`
      // 清空勾选
      artifactChecked.value = []
    } else {
      // 失败展示原因
      artifactsMessage.value = result.message || '批量导出失败'
    }
  } catch (error) {
    // 异常展示原因
    artifactsMessage.value = error instanceof Error ? error.message : '批量导出失败'
  }
}

// 阶段 17E：选择或取消一条用于对比的版本（最多两条）
function toggleVersionCompare(changeId: string): void {
  // 已选中则取消
  if (artifactCompareIds.value.includes(changeId)) {
    artifactCompareIds.value = artifactCompareIds.value.filter((item) => item !== changeId)
    return
  }
  // 超过两条时保留后两条
  artifactCompareIds.value = [...artifactCompareIds.value, changeId].slice(-2)
  // 勾选变化后清空旧的对比结果
  artifactCompareResult.value = ''
}

// 阶段 17E：对比两条已选版本的最新正文
async function compareSelectedVersions(): Promise<void> {
  // 必须选中两条且存在会话
  if (!convStore.currentId || artifactCompareIds.value.length !== 2) return
  try {
    // 取两条记录的修改后正文生成 diff
    const result = await window.api.artifacts.compare(
      convStore.currentId,
      artifactCompareIds.value[0],
      'after',
      artifactCompareIds.value[1],
      'after'
    )
    // 成功展示 diff 与行数统计
    if (result.ok) artifactCompareResult.value = `对比结果（+${result.addedLines ?? 0} -${result.removedLines ?? 0}）\n${result.diff || ''}`
    // 失败展示原因
    else artifactsMessage.value = result.message || '版本对比失败'
  } catch (error) {
    // 异常展示原因
    artifactsMessage.value = error instanceof Error ? error.message : '版本对比失败'
  }
}

// 打开会话工作区目录
async function openArtifactWorkspace(): Promise<void> {
  // 无会话直接返回
  if (!convStore.currentId) return
  // 调主进程用系统文件管理器打开
  await window.api.artifacts.reveal(convStore.currentId)
}

// 在系统文件管理器中定位指定产物
async function revealArtifact(item: ArtifactItemView): Promise<void> {
  // 无会话直接返回
  if (!convStore.currentId) return
  // 调主进程定位文件
  const result = await window.api.artifacts.reveal(convStore.currentId, item.relativePath)
  // 失败展示原因
  if (!result?.ok) artifactsMessage.value = result?.message || '打开文件位置失败'
}

// 另存导出指定产物
async function exportArtifact(item: ArtifactItemView): Promise<void> {
  // 无会话直接返回
  if (!convStore.currentId) return
  // 调主进程弹出另存对话框并复制
  const result = await window.api.artifacts.export(convStore.currentId, item.relativePath)
  // 用户取消不提示
  if (result?.cancelled) return
  // 成功提示导出路径
  if (result?.ok) artifactsMessage.value = `已导出到：${result.filePath || ''}`
  // 失败展示原因
  else artifactsMessage.value = result?.message || '导出文件失败'
}

// 产物分类中文标签
function artifactKindLabel(kind: ArtifactItemView['kind']): string {
  // 映射表
  const labels: Record<ArtifactItemView['kind'], string> = {
    image: '图片',
    text: '文本',
    document: '文档',
    archive: '压缩包',
    other: '文件'
  }
  // 返回标签
  return labels[kind] || '文件'
}

// 格式化产物大小
function formatArtifactSize(size: number): string {
  // 非数字按 0
  const bytes = Number.isFinite(size) ? size : 0
  // 小于 1KB 直接字节
  if (bytes < 1024) return `${bytes} B`
  // KB
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  // MB
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

// 格式化产物修改时间
function formatArtifactTime(iso: string): string {
  // 解析失败返回原值
  const date = new Date(iso)
  // 非法日期
  if (Number.isNaN(date.getTime())) return iso
  // 补零函数
  const pad = (value: number): string => String(value).padStart(2, '0')
  // 月-日 时:分
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// 打开文件修改记录弹窗并加载当前会话记录
async function openFileHistory(): Promise<void> {
  // 打开弹窗并清空上次提示
  fileHistoryOpen.value = true
  fileHistoryMessage.value = ''
  // 拉取当前会话修改记录
  await refreshFileHistory()
}

// 刷新当前会话文件修改记录
async function refreshFileHistory(): Promise<void> {
  // 没有当前会话时清空列表并提示
  if (!convStore.currentId) {
    fileHistoryChanges.value = []
    return
  }
  // 进入加载状态
  fileHistoryLoading.value = true
  try {
    // 调主进程读取会话级历史（内部鉴权）
    const result = await window.api.fileHistory.list({ conversationId: convStore.currentId })
    // 读取成功更新列表
    if (result.ok) {
      fileHistoryChanges.value = result.changes || []
      // 非关键提示清空
      fileHistoryMessage.value = ''
    } else {
      // 失败展示可读原因
      fileHistoryMessage.value = result.message || '读取文件修改记录失败'
    }
  } catch (error) {
    // 异常展示可读原因
    fileHistoryMessage.value = error instanceof Error ? error.message : '读取文件修改记录失败'
  } finally {
    // 结束加载状态
    fileHistoryLoading.value = false
  }
}

// 回滚指定文件修改记录
async function revertFileChange(change: FileChangeView): Promise<void> {
  // 没有当前会话不执行操作
  if (!convStore.currentId) return
  // 二次确认，说明会恢复文件到修改前内容
  const confirmed = await askConfirm({
    title: '回滚文件修改',
    message: `确定把「${change.path}」恢复到这次修改前的内容吗？如果文件在此之后又被改动过，将拒绝回滚以免覆盖新内容。`,
    confirmText: '回滚'
  })
  // 用户取消直接返回
  if (!confirmed) return
  // 记录回滚中的记录 ID
  fileHistoryRevertingId.value = change.id
  try {
    // 调主进程回滚（校验工作区一致与当前内容匹配）
    const result = await window.api.fileHistory.revert({ conversationId: convStore.currentId, id: change.id })
    // 成功提示并刷新列表
    if (result.ok) {
      fileHistoryMessage.value = `已回滚：${result.path || change.path}`
      if (result.changes) fileHistoryChanges.value = result.changes
    } else {
      // 失败展示可读原因
      fileHistoryMessage.value = result.message || '回滚失败'
    }
  } catch (error) {
    // 异常展示可读原因
    fileHistoryMessage.value = error instanceof Error ? error.message : '回滚失败'
  } finally {
    // 清理回滚中状态
    fileHistoryRevertingId.value = ''
  }
}

// 文件修改类型中文标签
function fileOperationLabel(operation: FileChangeView['operation']): string {
  // 按类型映射展示文案
  const labels: Record<FileChangeView['operation'], string> = {
    create: '新建',
    overwrite: '覆盖',
    append: '追加',
    edit: '编辑',
    // 阶段 19B：apply_patch 删除文件
    delete: '删除',
    revert: '回滚'
  }
  // 返回对应标签
  return labels[operation] || operation
}

// 格式化文件修改记录时间
function formatFileChangeTime(value: string): string {
  // 解析时间
  const date = new Date(value)
  // 非法时间直接返回原值
  if (Number.isNaN(date.getTime())) return value
  // 统一 月-日 时:分 展示
  const pad = (num: number): string => String(num).padStart(2, '0')
  // 返回格式化结果
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// 打开设置弹窗并关闭账号菜单
function goSettings(): void {
  accountMenuOpen.value = false
  settingsStore.openAt('profile')
}

// 点左下角用户区：未登录弹登录框，已登录弹账号菜单
function onUserClick(): void {
  // 未登录时弹出登录框
  if (!auth.userId) {
    loginModalOpen.value = true
    return
  }
  // 已登录时切换账号菜单
  accountMenuOpen.value = !accountMenuOpen.value
}

// 退出登录：通知云端吊销令牌，清本地会话，回到主页面未登录态
async function doLogout(): Promise<void> {
  // 先收起菜单
  accountMenuOpen.value = false
  // 调主进程登出，清掉加密落盘的令牌
  await desktopApi.logout()
  // 清掉渲染层会话
  auth.clear()
  // 清空项目仓库，避免底部项目选择器残留上一个账号的项目
  projectStore.reset()
  // 阶段 21L：同步清空智能体仓库，避免登出后残留上一个账号的智能体配置
  agentsStore.reset()
  // 回到主页面，侧栏显示未登录，不强制跳登录页
  router.push('/chat')
}

// 阶段 21B：点租户切换器某一项——待接受邀请先接受，否则切换激活租户
async function switchTenant(m: TenantMembershipView): Promise<void> {
  // 当前租户不处理
  if (m.tenantId === auth.tenantId) return
  // 待接受邀请：先接受，接受后留在当前租户，由用户再点切换
  if (m.status === 'pending') {
    const errMsg = await auth.acceptInvitation(m.membershipId)
    // 失败提示
    if (errMsg) {
      notices.error(errMsg)
      return
    }
    // 成功提示
    notices.success(`已加入「${m.tenantName}」，可切换到该租户`)
    return
  }
  // 切换激活租户
  const errMsg = await auth.switchTenant(m.tenantId)
  // 失败提示
  if (errMsg) {
    notices.error(errMsg)
    return
  }
  // 成功：收起菜单并提示，业务数据由 tenantId watcher 重载
  accountMenuOpen.value = false
  notices.success(`已切换到「${auth.tenantName}」`)
}

// 侧栏最小宽度
const SIDEBAR_MIN = 200
// 侧栏最大宽度
const SIDEBAR_MAX = 480
// 侧栏默认宽度（未拖动过时的初始宽度；与样式里 .sidebar 的兜底宽度保持一致）
const SIDEBAR_DEFAULT_WIDTH = 280

// 从 localStorage 恢复上次拖动的宽度，非法值回退默认宽度
function readSidebarWidth(): number {
  // 读取保存值
  const saved = Number(localStorage.getItem('fang-sidebar-width'))
  // 在合法范围内才用，否则用默认
  return saved >= SIDEBAR_MIN && saved <= SIDEBAR_MAX ? saved : SIDEBAR_DEFAULT_WIDTH
}

// 当前侧栏宽度，初始从本地恢复
const sidebarWidth = ref(readSidebarWidth())
// 左侧栏是否正在拖拽调整宽度：用于给分隔条绑定局部高亮类，避免依赖全局后代选择器被 Vue 作用域编译吞掉（阶段 78）
const isResizingSidebar = ref(false)

// 侧栏收起状态持久化键
const SIDEBAR_COLLAPSED_KEY = 'fang-sidebar-collapsed'
// 侧栏是否收起（宽窗口下生效），初始从本地恢复
const sidebarCollapsed = ref(localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1')
// 窄窗口下侧栏抽屉是否展开
const mobileSidebarOpen = ref(false)
// 当前视口宽度（响应窗口缩放，供右侧工作台动态限宽使用）
const viewportWidth = ref(window.innerWidth)
// 当前是否为窄窗口（窗口缩放后宽度变小也按窄窗口处理）
const isNarrow = ref(window.innerWidth < 900)
// 侧栏当前是否可见：宽窗口看收起状态，窄窗口看抽屉状态
const sidebarVisible = computed(() => (isNarrow.value ? mobileSidebarOpen.value : !sidebarCollapsed.value))
// 顶栏侧栏按钮提示文案
const sidebarToggleTitle = computed(() =>
  sidebarVisible.value ? '收起侧栏 (Ctrl+B)' : '展开侧栏 (Ctrl+B)'
)
// 切换侧栏：窄窗口切换抽屉，宽窗口切换收起状态并持久化
function toggleSidebar(): void {
  // 窄窗口使用覆盖抽屉，避免挤压主内容
  if (isNarrow.value) {
    // 取反抽屉展开状态
    mobileSidebarOpen.value = !mobileSidebarOpen.value
    return
  }
  // 宽窗口取反收起状态
  sidebarCollapsed.value = !sidebarCollapsed.value
  // 写入本地存储，下次启动恢复
  localStorage.setItem(SIDEBAR_COLLAPSED_KEY, sidebarCollapsed.value ? '1' : '0')
}
// 关闭窄窗口侧栏抽屉
function closeNarrowSidebar(): void {
  // 收起抽屉
  mobileSidebarOpen.value = false
}
// 监听窗口尺寸变化：切换窄窗口模式并收起残留抽屉
function onViewportResize(): void {
  // 同步当前视口宽度，驱动工作台最大宽度重新计算
  viewportWidth.value = window.innerWidth
  // 小于 900px 时进入窄窗口布局
  isNarrow.value = window.innerWidth < 900
  // 回到宽窗口时清掉抽屉状态，避免下次进窄窗口自动弹出
  if (!isNarrow.value) mobileSidebarOpen.value = false
}

// 开始拖拽调整侧栏宽度
function onResizeStart(event: PointerEvent): void {
  // 阻止拖拽时选中文本
  event.preventDefault()
  // 记录起始鼠标 X 和起始宽度
  const startX = event.clientX
  const startWidth = sidebarWidth.value
  // 给 body 加标记，拖拽期间禁止选中文本
  document.body.classList.add('is-resizing-sidebar')
  // 标记侧栏分隔条进入拖拽高亮态（由元素自身类名控制 ::after 白线，不再依赖易出错的全局后代选择器）
  isResizingSidebar.value = true
  // 拖动中实时更新宽度
  const onMove = (ev: PointerEvent): void => {
    // 新宽度 = 起始宽度 + 鼠标位移
    const next = startWidth + (ev.clientX - startX)
    // 限制在最小和最大之间
    sidebarWidth.value = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, next))
  }
  // 松手结束拖拽
  const onUp = (): void => {
    // 退出侧栏分隔条拖拽高亮态
    isResizingSidebar.value = false
    // 移除拖拽标记
    document.body.classList.remove('is-resizing-sidebar')
    // 保存宽度，下次启动恢复
    localStorage.setItem('fang-sidebar-width', String(sidebarWidth.value))
    // 解绑全局监听
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    // 指针被系统取消时同样解绑，避免残留监听或拖拽态
    window.removeEventListener('pointercancel', onUp)
  }
  // 监听全局拖动和松手
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  // 监听指针取消，防止拖拽中断后状态残留
  window.addEventListener('pointercancel', onUp)
}

// 阶段 23：右侧工作台宽度配置（集中常量，避免散落魔法数字）
const WORKBENCH_MIN = 340
// 工作台最大宽度
const WORKBENCH_MAX = 820
// 工作台默认宽度
const WORKBENCH_DEFAULT_WIDTH = 460
// 工作台至少给聊天主区域保留的宽度：预留过大时工作台会在默认宽度就顶到上限、拖不动；480 可保证输入区控件不重叠
const WORKBENCH_CHAT_MIN = 480

/** 读取上次保存的工作台宽度，非法值回退默认宽度。 */
function readWorkbenchWidth(): number {
  // 读取本地保存值
  const saved = Number(localStorage.getItem('fang-workbench-width'))
  // 合法范围才采用
  return saved >= WORKBENCH_MIN && saved <= WORKBENCH_MAX ? saved : WORKBENCH_DEFAULT_WIDTH
}

// 当前工作台宽度（保存用户拖拽结果；实际渲染时再按窗口动态限宽）
const workbenchWidth = ref(readWorkbenchWidth())
// 右侧工作台拖拽中标记：拖拽期间关闭宽度过渡动画，宽度紧跟指针且避免每帧布局过渡造成闪烁
const isWorkbenchResizing = ref(false)

// 当前工作台动态最大宽度：窗口宽度减去左侧栏占用与聊天最小保留宽度
const workbenchMaxWidth = computed(() => {
  // 左侧栏可见时按当前侧栏宽度扣除，收起或窄窗口抽屉未展开时按 0 计
  const leftSidebarPx = sidebarVisible.value && !isNarrow.value ? sidebarWidth.value : 0
  // 至少保证工作台最小宽度，至多不超过最大宽度
  return Math.max(WORKBENCH_MIN, Math.min(WORKBENCH_MAX, viewportWidth.value - leftSidebarPx - WORKBENCH_CHAT_MIN))
})

// 工作台实际生效宽度：把保存宽度收敛到当前窗口允许范围，避免保存宽度把聊天区挤扁
const workbenchEffectiveWidth = computed(() => Math.min(workbenchMaxWidth.value, Math.max(WORKBENCH_MIN, workbenchWidth.value)))

// 工作台是否应在当前路由展示：右侧工作台（浏览器 + 会话产物）只在聊天页出现，切到其他页面自动收起
const workbenchShown = computed(() => route.path === '/chat' && workbenchStore.visible)

// 工作台容器实际宽度：非聊天页或收起为 0，全屏为 100%，否则为收敛后的拖拽宽度
const workbenchDockWidth = computed(() => {
  // 非聊天页或收起状态不占宽度
  if (!workbenchShown.value) return '0px'
  // 全屏铺满主内容区（不遮左侧会话栏）
  if (workbenchStore.maximized) return '100%'
  // 分栏模式使用当前生效宽度
  return `${workbenchEffectiveWidth.value}px`
})

// 开始拖拽调整工作台宽度（向左拖变宽，向右拖变窄）
function onWorkbenchResizeStart(event: PointerEvent): void {
  // 阻止拖拽选中文本
  event.preventDefault()
  // 当前拖拽手柄元素：用于指针捕获，避免鼠标划出窄手柄后丢失拖动事件
  const resizerEl = event.currentTarget as HTMLElement | null
  // 当前指针标识：指针捕获与事件过滤都基于它
  const pointerId = event.pointerId
  // 捕获指针：拖动期间即使指针移到聊天区或工作台上方也持续收到 pointermove/pointerup
  resizerEl?.setPointerCapture?.(pointerId)
  // 记录起始鼠标 X 与起始宽度
  const startX = event.clientX
  // 起始宽度取当前实际生效宽度，避免从被窗口压缩后的视觉宽度突然跳变
  const startWidth = workbenchEffectiveWidth.value
  // 进入拖拽态：关闭工作台宽度过渡动画
  isWorkbenchResizing.value = true
  // 拖拽中禁止选中文本并保持列宽调整光标
  document.body.classList.add('is-resizing-workbench')
  // 拖动过程按鼠标位移换算新宽度
  const onMove = (ev: PointerEvent): void => {
    // 忽略非当前指针的事件，避免多指针干扰
    if (ev.pointerId !== pointerId) return
    // 向左移动为正增量
    const delta = startX - ev.clientX
    // 直接使用包含左侧栏占用与聊天最小保留宽度的动态上限
    const dynamicMax = workbenchMaxWidth.value
    // 应用范围限制
    workbenchWidth.value = Math.min(dynamicMax, Math.max(WORKBENCH_MIN, startWidth + delta))
  }
  // 松手或拖拽被取消时结束拖拽并清理监听
  const onUp = (ev: PointerEvent): void => {
    // 忽略非当前指针的事件
    if (ev.pointerId !== pointerId) return
    // 退出拖拽态：恢复宽度过渡动画
    isWorkbenchResizing.value = false
    // 移除拖拽标记
    document.body.classList.remove('is-resizing-workbench')
    // 保存宽度
    localStorage.setItem('fang-workbench-width', String(workbenchWidth.value))
    // 释放指针捕获，避免后续鼠标事件被手柄持续占用
    if (resizerEl?.hasPointerCapture?.(pointerId)) resizerEl.releasePointerCapture(pointerId)
    // 解绑全局监听
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onUp)
  }
  // 监听全局拖动、松手与指针取消
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onUp)
}

/** 阶段 23：响应工作台新标签页“查看变更”入口，打开已有文件修改弹窗。 */
function onOpenFileHistoryRequest(): void {
  // 复用 AppLayout 已有文件修改记录弹窗
  void openFileHistory()
}

// 主导航菜单：普通用户只看到智能体/定时任务/插件与技能，管理员额外看到云端模型配置入口
const primaryMenus = computed(() => {
  // 所有登录用户可用的功能入口
  const menus = [
    { path: '/agents', label: '智能体', icon: Bot },
    // 阶段 57：资料库一级入口（所有登录用户可见，操作权限在页面与云端校验）
    { path: '/library', label: '资料库', icon: BookOpen },
    // 阶段 46：培训中心入口（学员端）
    { path: '/training', label: '培训中心', icon: GraduationCap },
    // 主页「定时任务」入口：替换原占位任务页，设置弹窗里不再重复出现
    { path: '/tasks', label: '定时任务', icon: CalendarClock },
    { path: '/market', label: '插件与技能', icon: Puzzle }
  ]
  // 阶段 57：培训管理仅对有培训管理/审核权限的管理员显示
  if (auth.hasPermission('training.manage') || auth.hasPermission('training.review')) {
    menus.splice(3, 0, { path: '/training-manage', label: '培训管理', icon: ClipboardCheck })
  }
  // 有模型管理权限的管理员显示云端模型配置页
  if (auth.hasPermission('model.manage') || auth.isAdmin) {
    menus.push({ path: '/admin', label: '云端模型', icon: Cloud })
  }
  // 返回当前账号可见菜单
  return menus
})

const currentTitle = computed(() => {
  // 聊天页用当前会话标题
  if (route.path === '/chat') return convStore.current?.title || '新对话'
  // 其他页面用路由元信息标题
  return String(route.meta.title ?? '新对话')
})

// 顶栏可见标题：超过展示上限时截断并加省略号，保证长短标题在顶栏都视觉居中、不挤压右侧按钮
const topbarTitle = computed(() => truncateTitleForTopbar(currentTitle.value))

/** 分支会话来源提示：优先显示父会话标题，原会话已删除时给出可读兜底。 */
function branchTooltip(conversation: ConversationView): string {
  // 空或非分支会话返回空串
  if (!conversation.sourceConversationId) return ''
  // 在会话列表中查找父会话
  const parent = convStore.list.find((item) => item.id === conversation.sourceConversationId)
  // 父会话仍存在时展示标题
  if (parent) return `分支自「${parent.title}」：独立继续对话，不影响原会话`
  // 父会话已删除时也给明确解释
  return '分支会话：原会话已删除，当前分支独立保留'
}

// 顶栏当前分支徽标的悬停说明
const currentBranchTitle = computed(() => {
  // 当前会话为空时返回空串
  const current = convStore.current
  // 非分支会话无需提示
  if (!current?.sourceConversationId) return ''
  // 复用统一的分支提示文本
  return branchTooltip(current)
})

// 新建普通会话：清空当前会话与草稿项目并跳到聊天页
async function startNewChat(): Promise<void> {
  // 窄窗口下操作后自动收起侧栏抽屉
  closeNarrowSidebar()
  // 重置会话状态并清空草稿项目（普通会话不属于任何项目）
  convStore.startNew('')
  // 不在聊天页就跳过去
  if (route.path !== '/chat') await router.push('/chat')
}

// 从侧栏打开会话：设为当前并跳到聊天页
async function openConversation(id: string): Promise<void> {
  // 窄窗口下选中会话后收起侧栏抽屉
  closeNarrowSidebar()
  // 设置当前会话
  convStore.open(id)
  // 不在聊天页就跳过去
  if (route.path !== '/chat') await router.push('/chat')
}

// 打开全局搜索弹层并聚焦输入框（与顶栏搜索图标、Ctrl+K 同一入口）
async function openSearch(): Promise<void> {
  // 打开弹层
  searchOpen.value = true
  // 等弹层渲染后聚焦输入框
  await nextTick()
  // 聚焦
  searchInputRef.value?.focus()
}

// 关闭搜索弹层：清空关键词并恢复完整会话列表，避免侧栏停在过滤结果
function closeSearch(): void {
  // 关闭弹层
  searchOpen.value = false
  // 清空搜索词
  convStore.query = ''
  // 重新拉完整列表
  void convStore.load('')
}

// 从搜索结果打开会话：跳聊天页、设为当前会话并收起弹层
async function openFromSearch(id: string): Promise<void> {
  // 设为当前会话
  convStore.open(id)
  // 不在聊天页就跳过去
  if (route.path !== '/chat') await router.push('/chat')
  // 收起弹层并恢复完整列表
  closeSearch()
}

// 回车打开搜索结果第一条；无结果时不动作
function openFirstSearchResult(): void {
  // 取第一条结果
  const first = convStore.list[0]
  // 有结果才打开
  if (first) void openFromSearch(first.id)
}

// 阶段 34：侧栏会话条目完整最近更新时间（悬停提示用，精确到分）
function formatConversationFullTime(iso: string): string {
  // 解析时间
  const date = new Date(iso)
  // 非法时间返回空串
  if (Number.isNaN(date.getTime())) return ''
  // 两位补零
  const pad = (n: number): string => String(n).padStart(2, '0')
  // 拼接完整年月日时分
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// 格式化搜索结果右侧时间：今天显示时:分，昨天显示「昨天 时:分」，更早显示月-日
function formatSearchTime(iso: string): string {
  // 解析时间，非法值返回空串
  const date = new Date(iso)
  // 非法时间直接返回
  if (Number.isNaN(date.getTime())) return ''
  // 当前时间
  const now = new Date()
  // 当天零点
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  // 目标时间戳
  const time = date.getTime()
  // 补零的时:分
  const hm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  // 今天
  if (time >= todayStart) return hm
  // 昨天
  if (time >= todayStart - 86400000) return `昨天 ${hm}`
  // 更早显示月-日
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

// 全局快捷键：Ctrl/Cmd+K 打开搜索，Ctrl/Cmd+B 收起/展开侧栏，Esc 关闭搜索
function onGlobalKeydown(event: KeyboardEvent): void {
  // Ctrl/Cmd + B 切换侧栏
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'b') {
    // 阻止浏览器默认行为
    event.preventDefault()
    // 切换侧栏状态
    toggleSidebar()
    return
  }
  // Ctrl/Cmd + K 打开搜索
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    // 阻止浏览器默认行为
    event.preventDefault()
    // 已打开就聚焦，否则打开
    if (searchOpen.value) void nextTick(() => searchInputRef.value?.focus())
    else void openSearch()
    return
  }
  // Esc 关闭搜索
  if (event.key === 'Escape' && searchOpen.value) {
    // 收起
    closeSearch()
  }
}

// 阶段 77：获取最近更新的一条会话用于登录/启动后自动打开；列表已改为置顶优先排序，不能直接取第一条
function pickMostRecentConversation(list: ConversationView[]): ConversationView | null {
  // 记录当前最近的一条与会话时间
  let latest: ConversationView | null = null
  // 初始时间设为负无穷，保证第一条一定被选中
  let latestTime = -Infinity
  // 逐条比较更新时间（缺失回退创建时间）
  for (const item of list) {
    // 解析会话时间，非法值按 0 处理
    const parsed = new Date(item.updatedAt || item.createdAt).getTime()
    // 非有限时间按 0 处理
    const time = Number.isFinite(parsed) ? parsed : 0
    // 只保留更新更晚的一条；时间相同保持先出现的一条
    if (time > latestTime) {
      // 更新最近会话
      latest = item
      // 更新比较基准
      latestTime = time
    }
  }
  // 返回最近更新的会话
  return latest
}

// 阶段 77：置顶/取消置顶会话，成功后刷新列表并给出轻提示
async function toggleConversationPin(c: ConversationView): Promise<void> {
  // 记录操作前的置顶状态，用于成功提示文案
  const willPin = !c.pinnedAt
  // 调会话仓库执行置顶切换（内部走 IPC 并刷新列表）
  const result = await convStore.togglePin(c)
  // 失败时提示可读原因
  if (!result.ok) {
    // 错误提示
    notices.error(result.message || '置顶操作失败')
    // 结束
    return
  }
  // 成功提示，避免用户疑惑会话为什么移动位置
  notices.success(willPin ? `已置顶「${c.title}」` : `已取消置顶「${c.title}」`)
}

// 取某个项目下的会话列表（主进程返回顺序已按置顶优先 + 更新时间倒序）
function conversationsOfProject(projectId: string): ConversationView[] {
  // 过滤所属项目匹配的会话
  return convStore.list.filter((item) => item.projectId === projectId)
}

// 在某个项目下新建会话（草稿态，发送首条消息时由主进程创建并绑定 project_id）
async function startNewChatInProject(projectId: string): Promise<void> {
  // 窄窗口下新建项目会话后收起侧栏抽屉
  closeNarrowSidebar()
  // 关闭项目更多操作菜单
  projectMenuId.value = ''
  // 展开该项目，确保草稿会话立即可见
  collapsedProjectIds.value = { ...collapsedProjectIds.value, [projectId]: false }
  // 重置会话状态并记录草稿所属项目
  convStore.startNew(projectId)
  // 不在聊天页就跳过去
  if (route.path !== '/chat') await router.push('/chat')
}

// 折叠/展开某个项目下的会话列表
function toggleProjectCollapse(projectId: string): void {
  // 取反当前折叠状态
  collapsedProjectIds.value = {
    ...collapsedProjectIds.value,
    [projectId]: !collapsedProjectIds.value[projectId]
  }
}

// 切换项目行「更多操作」菜单
function toggleProjectMenu(projectId: string): void {
  // 同一个项目再次点击就收起，否则切到新项目
  projectMenuId.value = projectMenuId.value === projectId ? '' : projectId
}

// 打开「创建项目」弹窗
function openCreateProjectModal(): void {
  // 未登录不能创建项目
  if (!auth.userId) {
    loginModalOpen.value = true
    return
  }
  // 切换到新建模式并重置表单
  projectModalMode.value = 'create'
  projectEditId.value = ''
  projectFormName.value = ''
  projectFormPath.value = ''
  projectFormError.value = ''
  projectMenuId.value = ''
  projectModalOpen.value = true
}

// 打开「编辑项目」弹窗并回填当前项目名称与工作目录
function openEditProjectModal(project: ProjectView): void {
  // 编辑模式并记录项目 ID
  projectModalMode.value = 'edit'
  projectEditId.value = project.id
  // 回填名称与当前工作目录
  projectFormName.value = project.name
  projectFormPath.value = project.workspacePath
  projectFormError.value = ''
  projectMenuId.value = ''
  projectModalOpen.value = true
}

// 关闭项目弹窗（提交中不允许误关）
function closeProjectModal(): void {
  // 保存中保持弹窗
  if (projectSaving.value) return
  projectModalOpen.value = false
}

// 在项目弹窗中选择本地文件夹作为工作目录
async function pickProjectFolder(): Promise<void> {
  // 调主进程弹系统目录选择框（不直接写库）
  const result = await window.api.projects.pickFolder()
  // 用户取消不提示错误
  if (!result?.ok) {
    if (result?.message && !result.cancelled) projectFormError.value = result.message
    return
  }
  // 写入选中的绝对路径并清掉旧错误
  if (result.path) {
    projectFormPath.value = result.path
    projectFormError.value = ''
  }
}

// 提交项目弹窗：新建项目或保存编辑
async function submitProjectModal(): Promise<void> {
  // 取名称与目录（去首尾空白）
  const name = projectFormName.value.trim()
  const workspacePath = projectFormPath.value.trim()
  // 前端先做必填校验，减少无效请求
  if (!name) {
    projectFormError.value = '请输入项目名称'
    return
  }
  if (!workspacePath) {
    projectFormError.value = '请选择项目工作目录'
    return
  }
  // 进入提交中状态
  projectSaving.value = true
  projectFormError.value = ''
  try {
    // 新建模式
    if (projectModalMode.value === 'create') {
      // 调主进程创建项目（主进程校验目录存在且为文件夹）
      const result = await window.api.projects.create({ name, workspacePath })
      // 失败展示原因
      if (!result?.ok) {
        projectFormError.value = result?.message ?? '创建项目失败'
        return
      }
      // 关闭弹窗并刷新项目列表（侧栏与聊天页底部项目选择器共用仓库）
      projectModalOpen.value = false
      await projectStore.load()
      // 创建成功后自动在该项目下开启新对话，贴近豆包创建项目后直接进入项目对话的体验
      if (result.project) await startNewChatInProject(result.project.id)
      return
    }
    // 编辑模式：更新名称与工作目录
    const result = await window.api.projects.update({
      id: projectEditId.value,
      name,
      workspacePath
    })
    // 失败展示原因
    if (!result?.ok) {
      projectFormError.value = result?.message ?? '更新项目失败'
      return
    }
    // 关闭弹窗并刷新项目列表（项目下会话的工作目录由主进程实时读取项目，无需迁移）
    projectModalOpen.value = false
    await projectStore.load()
  } finally {
    // 结束提交中状态
    projectSaving.value = false
  }
}

// 在系统文件管理器中打开项目工作目录
async function openProjectFolder(project: ProjectView): Promise<void> {
  // 收起菜单
  projectMenuId.value = ''
  // 调主进程打开目录
  await window.api.projects.openFolder({ id: project.id })
}

// 删除项目：项目内会话移回普通会话，不删除聊天记录
/** 阶段 17C：从侧栏创建独立分支副本（整段复制），成功后给出明确提示避免用户以为没反应。 */
async function forkConversationById(id: string): Promise<void> {
  // 调用会话仓库分叉
  const result = await convStore.fork(id)
  // 失败时用全局通知提示，避免只在控制台记录
  if (!result.ok) {
    // 展示可读失败原因
    notices.error(result.message || '创建分支会话失败')
    // 结束
    return
  }
  // 成功后提示已创建分支并说明分支独立演进
  notices.success(`已创建分支会话「${result.conversation?.title || '分支'}」，后续对话不会影响原会话`)
}

/** 删除项目：项目内会话移回普通会话，不删除聊天记录。 */
async function removeProject(project: ProjectView): Promise<void> {
  // 收起菜单
  projectMenuId.value = ''
  // 自定义确认弹窗防误删
  const confirmed = await askConfirm({
    title: '确定删除项目?',
    message: `删除项目「${project.name}」后，项目内的会话会移回普通会话，聊天记录不会删除。`,
    confirmText: '删除'
  })
  // 取消就返回
  if (!confirmed) return
  // 调主进程删除项目
  const result = await window.api.projects.remove({ id: project.id })
  // 失败不刷新
  if (!result?.ok) return
  // 刷新项目列表与会话列表（项目内会话现在出现在普通会话区，底部选择器同步更新）
  await Promise.all([projectStore.load(), convStore.load()])
  // 如果当前正停留在该项目的「新对话草稿」，清掉草稿避免指向已删除项目
  if (!convStore.currentId && convStore.draftProjectId === project.id) convStore.startNew('')
}

// 路由切换时收起窄窗口侧栏抽屉，避免新页面被侧栏遮住
watch(
  () => route.fullPath,
  () => {
    // 关闭抽屉
    closeNarrowSidebar()
  }
)

// 换账号时重置会话面板并加载新账号会话，避免串号
watch(
  () => auth.userId,
  async (userId) => {
    // 阶段 21M：换账号或登出时关闭性能评测弹窗，避免普通账号看到上一个账号打开的评测界面
    evalOpen.value = false
    // 阶段 21N：换账号/登出清空后台运行态，避免残留上一个账号的运行圈
    chatRuntime.reset()
    // 先清空状态
    convStore.reset()
    // 换账号时收起搜索弹层，避免残留上一个账号的搜索结果
    searchOpen.value = false
    // 清空项目仓库与项目弹窗状态，避免串号展示
    projectStore.reset()
    projectMenuId.value = ''
    projectModalOpen.value = false
    // 阶段 21L：同步清空智能体仓库，登出或换账号时不残留上一个账号的智能体
    agentsStore.reset()
    // 已登录才加载
    if (userId) {
      await Promise.all([convStore.load(), projectStore.load(), agentsStore.load(true)])
      // 自动打开最近更新的一条会话（置顶会话可能排在列表前面，不能直接取 list[0]）
      const first = pickMostRecentConversation(convStore.list)
      if (first) convStore.open(first.id)
      // 阶段 21P：登录后同步当前账号的可恢复任务标记
      void chatRuntime.refreshRecoverable()
    }
  }
)

// 阶段 21B：切换租户后重置并重载租户级数据（会话/项目/智能体），避免串租户
watch(
  () => auth.tenantId,
  async (next, prev) => {
    // 首次登录由 userId watcher 处理；未登录或租户没变不处理
    if (!auth.userId || !prev || next === prev) return
    // 阶段 21N：切换租户清空后台运行态
    chatRuntime.reset()
    // 清空旧租户的会话面板与搜索弹层
    convStore.reset()
    searchOpen.value = false
    // 清空旧租户的项目仓库与项目弹窗状态
    projectStore.reset()
    projectMenuId.value = ''
    projectModalOpen.value = false
    // 清空旧租户的智能体列表，随后重载当前租户的
    agentsStore.reset()
    // 加载新租户的数据
    await Promise.all([convStore.load(), projectStore.load(), agentsStore.load(true)])
    // 自动打开最近更新的一条会话，没有则回到新对话草稿
    const first = pickMostRecentConversation(convStore.list)
    if (first) convStore.open(first.id)
    else convStore.startNew('')
    // 阶段 21P：切换租户后按新租户账号同步可恢复任务标记
    void chatRuntime.refreshRecoverable()
  }
)

// 切换会话/项目草稿/新建草稿后收起项目菜单，并自动展开当前上下文所属项目，保证侧栏高亮可见
watch(
  () => [activeProjectId.value, convStore.newChatToken] as const,
  ([projectId]) => {
    // 关闭项目更多操作菜单
    projectMenuId.value = ''
    // 当前项目被折叠时自动展开（用户手动折叠项目行不会改变这两个值，不会被迫展开）
    if (projectId && collapsedProjectIds.value[projectId]) {
      collapsedProjectIds.value = { ...collapsedProjectIds.value, [projectId]: false }
    }
  }
)
// 切换会话后也收起项目更多操作菜单（普通会话没有项目 ID 时上面 watch 不会触发）
watch(
  () => convStore.currentId,
  () => {
    // 关闭项目菜单
    projectMenuId.value = ''
  }
)

// 聊天页底部项目选择器点「新建项目」：打开侧栏承载的创建项目弹窗
watch(
  () => projectStore.createRequestToken,
  () => {
    // 打开创建项目弹窗（未登录时弹窗函数内部会改为弹登录框）
    openCreateProjectModal()
  }
)

// 阶段 21T：刷新余额：云端模型刷新平台额度 Store，BYOK 模型查服务商余额；force 用于轮询/聊天结束/换账号时穿透缓存
async function refreshUsage(forcePlatformQuota = false): Promise<void> {
  // 未登录时清空两类余额，不展示上一个账号的数据
  if (!auth.userId) {
    // 清空 BYOK 厂商余额
    providerBalance.value = null
    // 清空平台额度仓库
    platformQuotaStore.reset()
    // 未登录结束
    return
  }
  // 阶段 21T：平台额度刷新与 BYOK 余额查询并行发起，避免一个接口慢拖住另一个展示（Store 内部去重 + 短缓存）
  const quotaTask = platformQuotaStore.refresh(forcePlatformQuota).catch(() => null)
  // 没有选中模型，或当前是云端模型（不走厂商余额接口）时跳过 BYOK 余额查询
  if (!activeModel.value || activeModelUsesPlatformQuota.value) {
    // 清空 BYOK 余额，避免残留上一个本地/自定义模型的金额
    providerBalance.value = null
    // 云端/无模型场景只等待平台额度刷新完成
    await quotaTask
    // 不需要查询厂商余额
    return
  }
  try {
    // 调主进程 models:balance（只查当前账号自己的配置）
    const result = await window.api.models.balance(activeModel.value.id)
    // 保存查询结果，由 quotaText 决定是否展示
    providerBalance.value = result ?? null
  } catch {
    // 查询失败直接隐藏，不展示错误数字
    providerBalance.value = null
  }
  // 平台额度任务已挂 catch，这里不阻塞 BYOK 余额展示
  void quotaTask
}

// 当前模型切换时重新查询余额，避免显示上一个模型的余额
watch(
  () => activeModel.value?.id,
  () => {
    // 先清空再查
    providerBalance.value = null
    // 模型切换不需要强制穿透平台额度缓存，走 Store 短 TTL 即可
    void refreshUsage(false)
  }
)

// 换账号时重新加载模型并查询余额，避免展示上一个账号的余额
watch(
  () => auth.userId,
  async (userId) => {
    // 先清空再查
    providerBalance.value = null
    // 已登录才加载模型配置
    if (userId) {
      try {
        // 强制刷新新账号的模型列表
        await loadModels(true)
      } catch {
        // 加载失败保持空状态
      }
      // 查询新账号当前模型的余额，并强制刷新新账号的平台额度
      await refreshUsage(true)
    } else {
      // 退出登录时清空两类余额
      await refreshUsage(false)
    }
  }
)

// 聊天发完一轮时由 ChatView 广播，收到就刷新额度
function onUsageChanged(): void {
  // 阶段 21T：聊天结束强制刷新平台额度，模型选择器、侧栏、管理员页同步拿到最新扣费结果
  void refreshUsage(true)
}

// 阶段 21L：响应子组件（如未登录的插件与技能页）派发的“打开登录弹窗”事件
function onOpenLogin(): void {
  // 打开统一登录弹窗
  loginModalOpen.value = true
}

// 阶段 32 修复：主进程广播会话失效（刷新令牌过期/账号停用）时，清渲染层登录态并原地弹出登录框
let disposeSessionExpired: (() => void) | null = null

// 处理主进程推送的会话失效事件
function onSessionExpired(payload: { message?: string }): void {
  // 清掉渲染层登录态，与主进程已删除的本地会话保持单一事实来源
  auth.clear()
  // 清空项目仓库，避免残留上一个账号的项目
  projectStore.reset()
  // 清空智能体仓库，避免残留上一个账号的智能体配置
  agentsStore.reset()
  // 弹出统一登录弹窗，让用户原地重新登录
  loginModalOpen.value = true
  // 提示具体失效原因（如登录已失效、账号停用）
  notices.error(payload?.message || '登录已失效，请重新登录')
}

// 阶段 61：主进程后台校准会话资料后推送最新值，用于取消订阅
let disposeSessionUpdated: (() => void) | null = null

// 处理主进程推送的会话资料更新事件（昵称、租户名、角色、权限等）
function onSessionUpdated(payload: AuthSessionUpdatedEvent): void {
  // 取最新脱敏会话
  const next = payload?.session
  // 渲染层未登录或载荷缺失时直接忽略
  if (!next || !auth.userId) return
  // 只接受同一账号同一租户的校准结果，避免切换账号/租户过程中串号覆盖
  if (next.userId !== auth.userId || next.tenantId !== auth.tenantId) return
  // 用最新字段覆盖渲染层会话仓库，侧栏/账号菜单/设置页/权限门控共用同一份数据
  auth.setSession({
    // 用户 ID
    userId: next.userId,
    // 租户 ID
    tenantId: next.tenantId,
    // 租户显示名
    tenantName: next.tenantName,
    // 用户显示名（会话字段名为 name，store 内叫 userName）
    userName: next.name,
    // 当前角色名
    role: next.role,
    // 当前权限点列表
    permissions: next.permissions,
    // 本地头像
    avatarDataUrl: next.avatarDataUrl,
    // 可访问租户列表
    memberships: next.memberships
  })
}

onMounted(async () => {
  // 监听聊天页发出的额度变更事件（同一份数据源，发完消息立即刷新）
  window.addEventListener('fang-usage-changed', onUsageChanged)
  // 阶段 21L：监听任意子页面请求打开登录弹窗的事件
  window.addEventListener('fang-open-login', onOpenLogin)
  // 阶段 32 修复：订阅主进程会话失效推送，刷新令牌过期/账号停用时自动回登录态
  disposeSessionExpired = desktopApi.onSessionExpired(onSessionExpired)
  // 阶段 61：订阅主进程会话资料更新推送，后台校准完成后同步刷新界面展示
  disposeSessionUpdated = desktopApi.onSessionUpdated(onSessionUpdated)
  // 阶段 23：监听侧边工作台“查看变更”入口事件
  window.addEventListener('fang:open-file-history', onOpenFileHistoryRequest)
  // 监听全局快捷键（搜索弹层与侧栏切换）
  window.addEventListener('keydown', onGlobalKeydown)
  // 监听窗口大小变化，驱动窄窗口自适应布局
  window.addEventListener('resize', onViewportResize)
  // 登录态已恢复时加载会话与项目列表并自动打开最近一条，同时加载模型配置
  if (auth.userId) {
    await Promise.all([convStore.load(), projectStore.load()])
    // 自动打开最近更新的一条会话（置顶优先排序下要按更新时间重新取）
    const first = pickMostRecentConversation(convStore.list)
    if (first) convStore.open(first.id)
    // 加载当前账号模型列表，用于查询服务商余额
    try {
      await loadModels()
    } catch {
      // 模型加载失败不影响主界面
    }
    // 阶段 21P：侧栏启动时同步可恢复任务标记，保证不在聊天页也能看到已暂停任务
    void chatRuntime.refreshRecoverable()
  }
  // 启动后强制查一次余额（平台额度 + 当前模型厂商余额）
  await refreshUsage(true)
  // 每 30 秒刷新一次，让余额反映刚发生的调用
  usageTimer = setInterval(() => {
    // 阶段 21T：轮询穿透短期缓存，确保聊天结束后即使事件丢失也能看到最新平台余额
    void refreshUsage(true)
  }, 30000)
})

onBeforeUnmount(() => {
  // 组件卸载时清理轮询定时器
  if (usageTimer) clearInterval(usageTimer)
  // 移除额度变更监听
  window.removeEventListener('fang-usage-changed', onUsageChanged)
  // 阶段 21L：移除登录弹窗请求监听
  window.removeEventListener('fang-open-login', onOpenLogin)
  // 阶段 32 修复：取消主进程会话失效事件订阅
  if (disposeSessionExpired) {
    // 释放 ipcRenderer 监听
    disposeSessionExpired()
    // 清空引用
    disposeSessionExpired = null
  }
  // 阶段 61：取消主进程会话资料更新事件订阅
  if (disposeSessionUpdated) {
    // 释放 ipcRenderer 监听
    disposeSessionUpdated()
    // 清空引用
    disposeSessionUpdated = null
  }
  // 阶段 23：移除工作台“查看变更”监听
  window.removeEventListener('fang:open-file-history', onOpenFileHistoryRequest)
  // 移除全局快捷键监听
  window.removeEventListener('keydown', onGlobalKeydown)
  // 移除窗口尺寸监听
  window.removeEventListener('resize', onViewportResize)
  // 清理会话搜索定时器
  convStore.dispose()
})
</script>

<style scoped>
.shell {
  display: flex;
  width: 100%;
  height: 100%;
  background: var(--chrome-bg);
}

/* 左侧栏：品牌 + 菜单 + 最近 + 底部账号/设置；宽度由拖拽手柄动态控制，这里 280 作兜底（与 SIDEBAR_DEFAULT_WIDTH 一致） */
.sidebar {
  width: 280px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  padding: 10px 12px 0;
  background: var(--chrome-bg);
}

/* 侧栏与主区域之间的拖拽手柄：平时透明，悬停/拖动时显示一条居中的白色细线 */
.sidebar-resizer {
  width: 5px;
  flex-shrink: 0;
  cursor: col-resize;
  position: relative;
  background: transparent;
}

/* 悬停或拖动时，在手柄中间画一条 1px 白色细线（拖拽态用元素自身类名，避免全局后代选择器在作用域样式下编译异常） */
.sidebar-resizer:hover::after,
.sidebar-resizer.is-resizing::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 2px;
  width: 1px;
  background: #ffffff;
}

/* 拖动侧栏期间禁止选中文本，避免拖出一片蓝色选区 */
:global(body.is-resizing-sidebar) {
  cursor: col-resize;
  user-select: none;
}

.sb-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 6px 10px;
}

.brand {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.brand-name {
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
  letter-spacing: -0.01em;
  white-space: nowrap;
}

.sb-head-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.sb-icon-btn {
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.sb-icon-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 新对话与功能导航保持同一种普通条目样式，不加外框 */
.sb-new-btn {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 7px 9px;
  margin-bottom: 2px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-primary);
  font-size: 13.5px;
  font-weight: 500;
  font-family: inherit;
  cursor: pointer;
  transition: background 0.12s ease;
}

.sb-new-btn:hover {
  background: var(--bg-hover);
}

.sb-nav {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 2px 0 8px;
}

.sb-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 9px;
  border-radius: 8px;
  font-size: 13.5px;
  color: var(--text-secondary);
  transition: background 0.12s ease, color 0.12s ease;
}

.sb-item:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.sb-item.router-link-active {
  background: var(--bg-active);
  color: var(--text-primary);
  font-weight: 500;
}

.sb-new {
  color: var(--text-primary);
  font-weight: 500;
  margin-bottom: 4px;
}

/* 功能下方的会话面板（项目分组 + 普通会话）：占据剩余高度，独立滚动 */
.sb-panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  border-top: 1px solid var(--border);
  padding-top: 6px;
  margin: 0 -4px;
}

/* 分组标题行：项目 / 会话 */
.sb-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px 4px;
  font-size: 12px;
  color: var(--text-muted);
}

/* 普通会话分组与项目分组之间的分隔线 */
.sb-section-head-convs {
  margin-top: 10px;
  border-top: 1px solid var(--border);
  padding-top: 12px;
}

/* 分组标题右侧的新建按钮 */
.sb-section-add {
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
}

.sb-section-add:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 项目列表容器 */
.sb-projects {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 0 4px;
}

.sb-project {
  position: relative;
}

/* 项目行：文件夹图标 + 项目名 + 悬浮操作（新建项目会话 / 更多操作） */
.sb-project-row {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 32px;
  padding: 0 8px;
  border-radius: 8px;
  color: var(--text-primary);
  font-size: 13px;
  cursor: pointer;
  transition: background 0.12s ease;
}

.sb-project-row:hover {
  background: var(--bg-hover);
}

.sb-project-folder {
  flex-shrink: 0;
  color: var(--text-muted);
}

.sb-project-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}

.sb-project-actions {
  display: flex;
  align-items: center;
  gap: 1px;
  flex-shrink: 0;
  opacity: 0;
}

.sb-project-row:hover .sb-project-actions {
  opacity: 1;
}

.sb-project-actions button {
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
}

.sb-project-actions button:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 项目下的会话列表 */
.sb-project-convs {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

/* 项目更多操作菜单 */
.sb-project-menu {
  position: absolute;
  right: 8px;
  top: 30px;
  z-index: 61;
  min-width: 132px;
  padding: 4px;
  border-radius: 10px;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.18);
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.sb-project-menu button {
  text-align: left;
  height: 28px;
  padding: 0 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-family: inherit;
  cursor: pointer;
}

.sb-project-menu button:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.sb-project-menu button.danger {
  color: #dc2626;
}

/* 项目菜单透明遮罩：点击空白处收起菜单 */
.pm-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
}

/* 全局搜索弹层：半透明遮罩 + 顶部居中面板 */
.search-overlay {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: 64px 20px 20px;
  background: rgba(0, 0, 0, 0.28);
  backdrop-filter: blur(2px);
}

:root[data-theme='dark'] .search-overlay {
  background: rgba(0, 0, 0, 0.5);
}

.search-modal {
  width: 100%;
  max-width: 640px;
  max-height: calc(100vh - 110px);
  display: flex;
  flex-direction: column;
  border-radius: 16px;
  border: 1px solid var(--border);
  background: var(--panel-bg);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.18);
  overflow: hidden;
}

.sm-head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 14px 16px 8px;
  padding: 0 10px 0 12px;
  height: 44px;
  border: 1px solid var(--border-strong);
  border-radius: 12px;
  background: var(--panel-bg);
  color: var(--text-muted);
}

.sm-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text-primary);
  font-size: 14.5px;
  font-family: inherit;
}

.sm-input::placeholder {
  color: var(--text-muted);
}

.sm-close {
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
}

.sm-close:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.sm-tabs {
  display: flex;
  gap: 6px;
  padding: 2px 16px 8px;
}

.sm-tab {
  height: 26px;
  padding: 0 11px;
  border: none;
  border-radius: 7px;
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: 12.5px;
  font-family: inherit;
  cursor: pointer;
}

.sm-tab.active {
  background: var(--bg-active);
  color: var(--text-primary);
  font-weight: 500;
}

.sm-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 2px 10px 8px;
}

.sm-label {
  padding: 4px 8px 6px;
  font-size: 12px;
  color: var(--text-muted);
}

.sm-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 8px;
  border: none;
  border-radius: 9px;
  background: transparent;
  color: var(--text-primary);
  font-size: 13.5px;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}

.sm-item:hover {
  background: var(--bg-hover);
}

.sm-item-icon {
  width: 26px;
  height: 26px;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--bg-surface);
  color: var(--text-secondary);
}

.sm-item-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sm-item-time {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--text-muted);
}

.sm-empty {
  padding: 18px 8px;
  font-size: 13px;
  color: var(--text-muted);
}

.sm-foot {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 9px 16px;
  border-top: 1px solid var(--border);
  font-size: 11.5px;
  color: var(--text-muted);
}

.sm-foot kbd {
  display: inline-block;
  min-width: 18px;
  padding: 1px 4px;
  margin-right: 3px;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  font-family: inherit;
  font-size: 11px;
  text-align: center;
}

.sb-conv-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 0 4px 8px;
}

/* 阶段 77：普通会话时间分组容器，组内行间距与列表一致 */
.sb-conv-group {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

/* 阶段 77：分组之间留出明显间距，让今天/昨天/更早更容易扫读 */
.sb-conv-group + .sb-conv-group {
  margin-top: 8px;
}

/* 阶段 77：时间分组标题，轻量小字不抢会话标题的视觉层级 */
.sb-conv-group-label {
  padding: 4px 8px 2px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-muted);
  user-select: none;
}

/* 阶段 77：置顶分组标题略微加强，突出置顶会话优先级 */
.sb-conv-group-label.is-pinned {
  color: var(--text-secondary);
  font-weight: 500;
}

.sb-empty {
  padding: 14px 8px;
  text-align: center;
  font-size: 12px;
  color: var(--text-muted);
}

/* 项目区里的空状态紧凑一些 */
.sb-empty-sm {
  padding: 8px 8px 6px;
  text-align: left;
}

/* 项目下的会话向右缩进，体现层级 */
.sb-conv.nested {
  padding-left: 26px;
}

/* 新对话草稿行：只做提示不可点击 */
.sb-conv.draft {
  cursor: default;
  color: var(--text-muted);
}

.sb-conv {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 32px;
  padding: 0 8px;
  border-radius: 8px;
  color: var(--text-secondary);
  font-size: 13px;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.sb-conv:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 当前选中会话：只用一张轻白卡片和淡蓝图标标出，不再整片灰底，避免和项目行一起变灰 */
.sb-conv.active {
  background: var(--panel-bg);
  color: var(--text-primary);
  font-weight: 500;
  box-shadow: 0 0 0 1px var(--border), 0 1px 2px rgba(0, 0, 0, 0.04);
}

/* 选中会话的图标用柔和主题蓝，参考主流 Agent 的轻量选中态 */
.sb-conv.active .sb-conv-icon {
  color: #4f7cff;
}

.sb-conv-icon {
  flex-shrink: 0;
}

.sb-conv-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 阶段 23 体验修复：侧栏分支会话的小徽标，帮助用户区分副本与原会话 */
.sb-conv-branch {
  display: inline-grid;
  place-items: center;
  flex-shrink: 0;
  color: var(--accent, #2563eb);
  opacity: 0.85;
}

/* 阶段 77：置顶会话标题右侧的小图钉，使用主题蓝与选中态图标保持一致 */
.sb-conv-pin {
  display: inline-grid;
  place-items: center;
  flex-shrink: 0;
  color: #4f7cff;
}

.sb-conv-actions {
  /* 阶段 34：默认不占位，悬停/聚焦时才显示操作按钮，未悬停时该位置显示最近更新时间 */
  display: none;
  align-items: center;
  gap: 1px;
  flex-shrink: 0;
}

/* 阶段 34：侧栏会话最近更新时间：常显小字，悬停或键盘聚焦时隐藏，把空间让给操作按钮 */
.sb-conv-time {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
}

/* 悬停/聚焦时隐藏时间 */
.sb-conv:hover .sb-conv-time,
.sb-conv:focus-within .sb-conv-time {
  display: none;
}

/* 阶段 21N：运行中会话右侧旋转状态圈，常驻显示不随悬浮隐藏 */
.sb-conv-spinner {
  flex-shrink: 0;
  display: grid;
  place-items: center;
  color: #4f7cff;
  animation: sb-spin 1s linear infinite;
}

/* 阶段 21P：已暂停/可恢复任务会话右侧静态回旋图标，与运行中旋转圈区分 */
.sb-conv-paused {
  flex-shrink: 0;
  display: grid;
  place-items: center;
  color: var(--accent);
  opacity: 0.85;
}

/* 阶段 65：后台完成但未查看的会话右侧未读红点，常驻显示不随悬浮隐藏，点开会话后消失 */
.sb-conv-unread {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #ff3b30;
  margin: 0 3px;
}

@keyframes sb-spin {
  to {
    transform: rotate(360deg);
  }
}

.sb-conv:hover .sb-conv-actions,
.sb-conv:focus-within .sb-conv-actions {
  /* 阶段 34：悬停/聚焦时显示操作按钮（与隐藏时间同步切换） */
  display: flex;
}

.sb-conv-actions button {
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
}

.sb-conv-actions button:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.sb-conv-input {
  flex: 1;
  min-width: 0;
  height: 24px;
  padding: 0 6px;
  border-radius: 6px;
  border: 1px solid var(--border-strong);
  background: var(--panel-bg);
  color: var(--text-primary);
  font-size: 12.5px;
  font-family: inherit;
  outline: none;
}

.sb-section-label {
  padding: 10px 9px 6px;
  font-size: 12px;
  color: var(--text-muted);
}

.sb-recents {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding-bottom: 8px;
}

.sb-recent {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  padding: 7px 9px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  text-align: left;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.sb-recent:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.sb-recent.active {
  background: var(--bg-active);
  color: var(--text-primary);
}

.sb-recent-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-footer {
  position: relative;
  border-top: 1px solid var(--border);
  padding: 8px 2px 10px;
  margin: 0 -4px;
}

.sb-status {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px 8px;
  font-size: 11.5px;
  color: var(--text-muted);
}

.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-muted);
  flex-shrink: 0;
}

.dot.ok {
  background: var(--ok);
}

.dot.off {
  background: var(--text-muted);
}

/* 阶段 21T：云端平台额度已用尽时侧栏状态点标红 */
.dot.bad {
  background: var(--danger, #dc2626);
}

.sb-user-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.sb-user {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 5px 8px;
  border-radius: 8px;
  min-width: 0;
  border: none;
  background: none;
  cursor: pointer;
  font-family: inherit;
  text-align: left;
  transition: background 0.12s ease;
}

.sb-user:hover {
  background: var(--bg-hover);
}

.sb-avatar {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  background: var(--bg-raised);
  border: 1px solid var(--border);
  color: var(--text-secondary);
  font-size: 12px;
  display: grid;
  place-items: center;
  flex-shrink: 0;
  /* 裁剪头像图片为圆形，避免溢出 */
  overflow: hidden;
}

/* 侧栏头像图片：铺满圆形区域并居中裁切 */
.sb-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.sb-user-name {
  font-size: 13px;
  color: var(--text-primary);
  font-weight: 500;
  white-space: nowrap;
}

.sb-gear {
  width: 30px;
  height: 30px;
  display: grid;
  place-items: center;
  /* 去掉浏览器默认按钮边框，避免出现黑边 */
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.sb-gear:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 账号菜单背景遮罩：点击菜单外关闭 */
.am-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
}

/* 账号菜单：从侧栏底部向上弹出 */
.account-menu {
  position: absolute;
  bottom: calc(100% + 8px);
  left: 8px;
  right: 8px;
  z-index: 50;
  padding: 6px;
  border-radius: 12px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.14);
}

/* 菜单头部：头像 + 用户名 + 租户 */
.am-header {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px;
}

.am-avatar {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  background: var(--bg-raised);
  border: 1px solid var(--border);
  color: var(--text-secondary);
  font-size: 14px;
  display: grid;
  place-items: center;
  flex-shrink: 0;
  /* 裁剪头像图片为圆形，避免溢出 */
  overflow: hidden;
}

/* 账号菜单头像图片：铺满圆形区域并居中裁切 */
.am-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.am-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.am-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.am-tenant {
  font-size: 11px;
  color: var(--text-muted);
}

/* 菜单分隔线 */
.am-divider {
  height: 1px;
  margin: 6px 4px;
  background: var(--border);
}

/* 阶段 21B：租户切换区 */
.am-tenants {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 2px 4px;
  /* 租户很多时菜单内滚动，避免顶出屏幕 */
  max-height: 180px;
  overflow-y: auto;
}

/* 切换区小标题 */
.am-tenants-label {
  padding: 2px 4px 4px;
  font-size: 11px;
  color: var(--text-secondary);
}

/* 单个租户行 */
.am-tenant {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 6px 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-primary);
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}

/* 悬停高亮 */
.am-tenant:hover:not(.disabled) {
  background: var(--bg-raised);
}

/* 当前激活租户加浅色底 */
.am-tenant.active {
  background: var(--bg-raised);
}

/* 切换进行中禁用态 */
.am-tenant.disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/* 租户名超出省略 */
.am-tenant-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 角色徽标 */
.am-tenant-badge {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  background: var(--bg-raised);
  border: 1px solid var(--border);
  color: var(--text-secondary);
}

/* 待接受邀请按钮 */
.am-accept {
  flex-shrink: 0;
  padding: 2px 8px;
  border: 1px solid var(--accent);
  border-radius: 999px;
  background: transparent;
  color: var(--accent);
  font-size: 11px;
  cursor: pointer;
}

/* 待接受按钮悬停 */
.am-accept:hover:not(:disabled) {
  background: var(--accent);
  /* 深色主题 --accent 为浅色，文字必须跟随 --accent-text */
  color: var(--accent-text);
}

/* 待接受按钮禁用态 */
.am-accept:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/* 菜单项 */
.am-item {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  padding: 8px;
  border: none;
  border-radius: 8px;
  background: none;
  color: var(--text-primary);
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
  transition: background 0.12s ease;
}

.am-item:hover {
  background: var(--bg-hover);
}

.am-item.danger {
  color: #e5484d;
}

.am-item.danger:hover {
  background: rgba(229, 72, 77, 0.08);
}

/* 窄窗口侧栏遮罩：固定铺满窗口，点击可收起抽屉 */
.sb-backdrop {
  position: fixed;
  inset: 0;
  z-index: 79;
  background: rgba(0, 0, 0, 0.28);
}

/* 窄窗口下的侧栏抽屉：浮在主内容上方，不挤压聊天区宽度 */
.sidebar.is-overlay {
  position: fixed;
  left: 0;
  top: 0;
  bottom: 0;
  z-index: 80;
  max-width: 86vw;
  box-shadow: 8px 0 32px rgba(0, 0, 0, 0.18);
}

/* 右侧主面板 */
.main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--panel-bg);
  border-left: 1px solid var(--border);
  border-top: 1px solid var(--border);
  border-top-left-radius: 12px;
  overflow: hidden;
}

/* 顶栏：三列网格，左操作 / 居中标题 / 右操作，仿豆包与 Codex */
.topbar {
  height: 58px;
  padding: 0 14px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, auto) minmax(0, 1fr);
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
  background: var(--panel-bg);
  border-bottom: 1px solid var(--border);
}

/* 顶栏左侧操作区 */
.topbar-left {
  display: flex;
  align-items: center;
  gap: 2px;
  justify-self: start;
  min-width: 0;
}

/* 顶栏右侧操作区 */
.topbar-right {
  display: flex;
  align-items: center;
  gap: 2px;
  justify-self: end;
  min-width: 0;
}

/* 顶栏居中标题区 */
.topbar-center {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-width: 0;
  max-width: 100%;
  text-align: center;
}

/* 顶栏图标按钮 */
.tb-icon-btn {
  width: 32px;
  height: 32px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  flex-shrink: 0;
  transition: background 0.12s ease, color 0.12s ease;
}

.tb-icon-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 顶栏文字胶囊按钮：用于需要显性入口的功能（如性能评测看板） */
.tb-pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  margin-right: 4px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--panel-bg);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  flex-shrink: 0;
  transition: background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}

.tb-pill-btn:hover {
  border-color: var(--border-strong);
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 顶栏标题行：标题与分支徽标共用一行，整体居中 */
.page-title-row {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}

/* 当前页面/会话标题：超长省略，避免挤压左右操作 */
.page-title {
  max-width: min(48vw, 620px);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--text-primary);
}

/* 顶栏分支徽标：明确提示当前查看的是分支会话副本 */
.page-branch-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 20px;
  padding: 0 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--accent, #2563eb) 12%, transparent);
  color: var(--accent, #2563eb);
  font-size: 10.5px;
  font-weight: 600;
  flex-shrink: 0;
  cursor: default;
}

/* 聊天页顶栏副标题：与豆包保持一致的轻提示 */
.page-subtitle {
  max-width: 100%;
  margin-top: 1px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10.5px;
  line-height: 1.25;
  color: var(--text-muted);
}

/* 阶段 23：主内容区与右侧工作台横向分栏 */
.content-row {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: row;
  overflow: hidden;
}

.content {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow: auto;
  background: var(--panel-bg);
}

/* 顶栏按钮激活态：右侧工作台展开时高亮 */
.tb-icon-btn-active {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 右侧工作台停靠容器：宽度由外壳根据拖拽/全屏状态控制，组件内部始终挂载 */
.workbench-dock {
  height: 100%;
  flex-shrink: 0;
  min-width: 0;
  overflow: hidden;
  background: var(--panel-bg);
  transition: width 0.16s ease;
}

.workbench-dock.open {
  border-left: 1px solid var(--border);
}

/* 拖拽过程中关闭宽度过渡，避免每帧目标变化叠加 160ms 过渡造成延迟、抖动和闪烁 */
.workbench-dock.resizing {
  transition: none;
}

/* 工作台拖拽手柄：透明加宽命中区，悬停/拖动显示主色细线 */
.workbench-resizer {
  width: 8px;
  margin: 0 -4px;
  cursor: col-resize;
  position: relative;
  z-index: 5;
  flex-shrink: 0;
  touch-action: none;
}

.workbench-resizer::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 3px;
  width: 2px;
  background: transparent;
  transition: background 0.12s ease;
}

.workbench-resizer:hover::after,
.workbench-resizer.is-resizing::after {
  background: var(--accent, #2563eb);
}

/* 拖拽工作台期间禁止选中文本并把列宽调整光标保持在整页 */
:global(body.is-resizing-workbench) {
  cursor: col-resize;
  user-select: none;
}

/* 窄窗口下顶栏更紧凑，标题让出空间 */
@media (max-width: 720px) {
  .topbar {
    padding: 0 8px;
    gap: 4px;
  }

  .page-title {
    max-width: 46vw;
    font-size: 13px;
  }

  .page-subtitle {
    font-size: 10px;
  }
}

/* 创建 / 编辑项目弹窗：仿豆包居中卡片 + 半透明遮罩 */
.pm-overlay {
  position: fixed;
  inset: 0;
  z-index: 95;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(0, 0, 0, 0.28);
  backdrop-filter: blur(2px);
}

/* 弹窗卡片 */
.pm-modal {
  width: 440px;
  max-width: 100%;
  padding: 20px 22px 18px;
  border-radius: 18px;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.22);
}

.pm-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 14px;
}

.pm-modal-head h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
}

.pm-modal-close {
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
}

.pm-modal-close:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 表单字段标题 */
.pm-field-label {
  display: block;
  margin: 12px 0 6px;
  font-size: 12.5px;
  color: var(--text-secondary);
}

/* 项目名称输入框外壳 */
.pm-input-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 42px;
  padding: 0 12px;
  border-radius: 12px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
}

.pm-input-wrap:focus-within {
  border-color: var(--accent);
}

.pm-input-icon {
  flex-shrink: 0;
  color: var(--text-muted);
}

.pm-input {
  flex: 1;
  min-width: 0;
  height: 100%;
  border: none;
  background: transparent;
  color: var(--text-primary);
  font-size: 13.5px;
  font-family: inherit;
  outline: none;
}

/* 添加本地文件夹按钮：未选择时显示占位文案，选择后显示路径 */
.pm-folder-btn {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 42px;
  padding: 8px 12px;
  border-radius: 12px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: 13px;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}

.pm-folder-btn:hover {
  border-color: var(--border-strong);
  color: var(--text-primary);
}

.pm-folder-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  word-break: break-all;
}

.pm-tip {
  margin: 10px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-muted);
}

.pm-error {
  margin: 10px 0 0;
  font-size: 12px;
  color: #dc2626;
}

.pm-modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 18px;
}

.pm-btn {
  height: 36px;
  padding: 0 20px;
  border-radius: 10px;
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
}

.pm-btn.cancel {
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-secondary);
}

.pm-btn.cancel:hover {
  color: var(--text-primary);
  border-color: var(--border-strong);
}

.pm-btn.primary {
  border: none;
  background: var(--accent);
  /* 深色主题 --accent 为浅色，文字必须跟随 --accent-text */
  color: var(--accent-text);
  font-weight: 500;
}

.pm-btn.primary:hover:not(:disabled) {
  opacity: 0.88;
}

.pm-btn.primary:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/* 文件修改记录弹窗：复用页面弹窗变量，宽屏上限用容器 token 派生 */
.fh-overlay {
  position: fixed;
  inset: 0;
  z-index: 160;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--page-padding-x);
  background: rgba(15, 23, 42, 0.38);
  backdrop-filter: blur(2px);
}

/* 阶段 14D：任务产物工作台布局，复用文件修改弹窗外壳 */
.ac-modal {
  width: min(1080px, 100%);
  height: min(80vh, 760px);
}

.ac-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(240px, 320px) minmax(0, 1fr);
}

.ac-list {
  min-height: 0;
  overflow: auto;
  border-right: 1px solid var(--border);
  padding: 10px;
}

.ac-filter-row {
  display: flex;
  gap: 6px;
  margin-bottom: 8px;
}

.ac-filter {
  flex: 1;
  padding: 5px 8px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
}

.ac-filter.active {
  border-color: var(--accent);
  background: var(--accent-soft, rgba(37, 99, 235, 0.1));
  color: var(--accent);
}

.ac-item {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  padding: 9px 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--text);
  text-align: left;
  cursor: pointer;
}

.ac-item:hover {
  background: var(--hover-bg, rgba(0, 0, 0, 0.04));
}

.ac-item.active {
  border-color: var(--border-strong);
  background: var(--hover-bg, rgba(0, 0, 0, 0.05));
}

.ac-item-name {
  width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 500;
}

.ac-item-meta {
  font-size: 11px;
  color: var(--text-secondary);
}

/* 生成中条目元信息高亮为品牌蓝，与已完成条目区分 */
.ac-item.generating .ac-item-meta {
  color: #2b5fd9;
}

/* 弹窗预览区过程版本提示条 */
.ac-preview-draft {
  padding: 6px 14px;
  font-size: 11.5px;
  line-height: 1.5;
  color: #2b5fd9;
  background: #eef4ff;
  border-bottom: 1px solid #d6e4ff;
  flex-shrink: 0;
}

.ac-preview {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.ac-preview-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
}

.ac-preview-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--text-secondary);
}

.ac-preview-actions {
  flex-shrink: 0;
  display: flex;
  gap: 6px;
}

/* 阶段 23：统一产物预览区域（HTML/Markdown/图片/PDF/文本都占满可用高度） */
.ac-preview-stage {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
  border-bottom: 1px solid var(--border);
}

.ac-preview-image {
  max-width: 100%;
  max-height: 100%;
  margin: auto;
  object-fit: contain;
  padding: 14px;
}

.ac-preview-text {
  flex: 1;
  min-height: 0;
  margin: 0;
  padding: 14px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.65;
  color: var(--text);
}

/* 阶段 17E：PDF 内嵌预览、批量导出勾选与版本对比样式 */
.ac-preview-pdf {
  flex: 1;
  width: 100%;
  min-height: 520px;
  border: 0;
  background: var(--panel-bg);
}

.ac-check {
  margin-right: 8px;
  flex-shrink: 0;
}

.ac-batch-btn {
  margin-left: auto;
}

.ac-versions {
  margin-top: 12px;
  padding: 12px;
  border-top: 1px solid var(--border);
  max-height: 260px;
  overflow: auto;
}

.ac-versions-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
  font-size: 12px;
  color: var(--text-secondary);
}

.ac-version-item {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin-bottom: 8px;
}

.ac-version-body {
  flex: 1;
  min-width: 0;
}

.ac-version-title {
  font-size: 12px;
  color: var(--text-secondary);
  margin-bottom: 4px;
}

.ac-version-diff {
  margin: 0;
  padding: 8px;
  border-radius: 6px;
  background: rgba(127, 127, 127, 0.08);
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 11px;
  line-height: 1.55;
  max-height: 140px;
  overflow: auto;
}

.ac-compare-result {
  margin-top: 10px;
  max-height: 220px;
}

.fh-modal {
  width: min(880px, 100%);
  max-height: min(78vh, 760px);
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--panel-bg);
  box-shadow: 0 18px 50px rgba(15, 23, 42, 0.22);
  overflow: hidden;
}

.fh-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border);
}

.fh-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
}

.fh-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.fh-refresh,
.fh-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
}

.fh-refresh {
  padding: 5px 10px;
}

.fh-close {
  width: 28px;
  height: 28px;
}

.fh-refresh:hover:not(:disabled),
.fh-close:hover {
  background: var(--hover-bg);
  color: var(--text);
}

.fh-message {
  margin: 10px 18px 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--panel-soft, rgba(148, 163, 184, 0.12));
  color: var(--text-secondary);
  font-size: 12px;
}

.fh-empty {
  padding: 36px 24px;
  color: var(--text-muted);
  font-size: 13px;
  line-height: 1.7;
  text-align: center;
}

.fh-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.fh-item {
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
  background: var(--panel-bg);
}

.fh-item.reverted {
  opacity: 0.65;
}

.fh-item-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  background: var(--panel-soft, rgba(148, 163, 184, 0.08));
  border-bottom: 1px solid var(--border);
}

.fh-path-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.fh-op {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 5px;
  font-size: 11px;
  background: rgba(59, 130, 246, 0.12);
  color: #2563eb;
}

.fh-op.op-create {
  background: rgba(34, 197, 94, 0.14);
  color: #15803d;
}

.fh-op.op-edit,
.fh-op.op-append {
  background: rgba(245, 158, 11, 0.16);
  color: #b45309;
}

.fh-op.op-delete {
  background: rgba(239, 68, 68, 0.14);
  color: #b91c1c;
}

.fh-path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text);
}

.fh-item-right {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-shrink: 0;
}

.fh-stat {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.fh-stat.add {
  color: #15803d;
}

.fh-stat.del {
  color: #dc2626;
}

.fh-time {
  font-size: 11px;
  color: var(--text-muted);
}

.fh-revert {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--panel-bg);
  color: var(--text-secondary);
  font-size: 11.5px;
  cursor: pointer;
}

.fh-revert:hover:not(:disabled) {
  color: var(--text);
  background: var(--hover-bg);
}

.fh-revert:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.fh-diff {
  margin: 0;
  padding: 10px 12px;
  max-height: 220px;
  overflow: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre;
  color: var(--text-secondary);
}

@media (max-width: 720px) {
  .fh-item-head {
    align-items: flex-start;
    flex-direction: column;
  }

  .fh-item-right {
    width: 100%;
    justify-content: flex-end;
  }
}
</style>