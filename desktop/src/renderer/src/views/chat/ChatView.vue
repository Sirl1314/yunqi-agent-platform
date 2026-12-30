<template>
  <div
    class="chat-page"
    @dragenter.prevent="onDragEnter"
    @dragover.prevent="onDragOver"
    @dragleave.prevent="onDragLeave"
    @drop.prevent="onDrop"
    @paste="onComposerPaste"
  >
    <!-- 拖拽上传浮层：拖入文件/图片/文件夹时显示 -->
    <Transition name="drop-fade">
      <div v-if="isDragging" class="drop-overlay">
        <div class="drop-box">
          <div class="drop-icon">
            <UploadCloud :size="26" :stroke-width="1.7" />
          </div>
          <div class="drop-title">松开即可上传</div>
          <div class="drop-desc">支持 Ctrl+V 粘贴截图、拖拽与选择图片/文件/文件夹，发送时复制到当前会话工作区</div>
        </div>
      </div>
    </Transition>
    <!-- 分支会话说明条：明确当前是独立副本及其来源，避免用户误以为在原会话继续 -->
    <div v-if="currentBranchInfo" class="branch-banner">
      <GitBranch :size="13" :stroke-width="1.85" />
      <span class="branch-banner-text">
        当前是分支会话<template v-if="currentBranchInfo.parent">，源自「{{ currentBranchInfo.parent.title }}」</template><template v-else>，原会话已删除</template>；后续对话只影响当前分支。
      </span>
      <!-- 原会话仍存在时提供一键跳回入口 -->
      <button
        v-if="currentBranchInfo.parent"
        type="button"
        class="branch-banner-btn"
        @click="convStore.open(currentBranchInfo.parent.id)"
      >
        打开原会话
      </button>
    </div>
    <!-- 消息滚动区与 Codex 风格提问定位栏容器：定位栏绝对定位在左侧，不随内容滚走 -->
    <div class="chat-scroll-wrap">
      <div ref="scrollRef" class="chat-scroll" @scroll.passive="onChatScroll">
      <!-- 空状态：中间是欢迎标题，底部是输入框 -->
      <div v-if="messages.length === 0" class="home">
        <!-- 欢迎页品牌图标：统一使用云栖品牌图标 -->
        <div class="home-mark">
          <BrandMark :size="48" />
        </div>
        <h1>今天要处理什么房产事务？</h1>
        <p class="home-sub">描述你的任务，直接说需求，或调用技能与 MCP。</p>
      </div>

      <!-- 有消息后：对话流；threadRef 用于内容高度变化时重新测量左侧提问定位刻度 -->
      <div v-else ref="threadRef" class="thread">
        <template v-for="(m, i) in messages" :key="m.id || i">
          <!-- 用户消息：正文与附件卡片右对齐展示，上方不显示「你」；data-locator-index 供左侧定位栏测量跳转 -->
          <div v-if="m.role === 'user'" class="msg user" :data-locator-index="i">
            <div class="user-stack">
              <!-- 图片附件放在正文上方，对齐主流对话产品（图在上、字在下），发送后立即可点开大图 -->
              <div v-if="thumbAttachments(m.attachments).length > 0" class="msg-images">
                <button
                  v-for="(a, ai) in thumbAttachments(m.attachments)"
                  :key="`${a.name}-thumb-${ai}`"
                  type="button"
                  class="msg-image-btn"
                  :title="`点击查看大图：${a.name}`"
                  @click="openMessageImages(m.attachments || [], a)"
                >
                  <img :src="imageUrlFor(a)" :alt="a.name" />
                </button>
              </div>
              <!-- 正文为空（纯附件消息）时不渲染空气泡 -->
              <div v-if="m.content" class="msg-body">{{ m.content }}</div>
              <!-- 非图片或暂无预览的附件卡片：发送时已复制到当前会话工作区的 uploads 目录 -->
              <div v-if="fileAttachments(m.attachments).length > 0" class="msg-attachments">
                <div
                  v-for="(a, ai) in fileAttachments(m.attachments)"
                  :key="`${a.name}-${ai}`"
                  class="msg-attachment"
                  :title="a.relativePath ? `已保存到工作区：${a.relativePath}` : '发送后保存到当前会话工作区 uploads 目录'"
                >
                  <!-- 按附件类型展示图标 -->
                  <ImageIcon v-if="a.kind === 'image'" :size="13" :stroke-width="1.75" />
                  <Folder v-else-if="a.kind === 'folder'" :size="13" :stroke-width="1.75" />
                  <FileText v-else :size="13" :stroke-width="1.75" />
                  <!-- 原始文件名 -->
                  <span class="msg-attachment-name">{{ a.name }}</span>
                  <!-- 文件大小 -->
                  <span v-if="a.size" class="msg-attachment-size">{{ formatAttachmentSize(a.size) }}</span>
                </div>
              </div>
              <!-- 用户消息操作：悬停显示复制、分支与发送时间 -->
              <div v-if="m.content" class="msg-actions user-actions">
                <button type="button" class="msg-action-btn" :title="copiedKey === `m-${i}` ? '已复制' : '复制'" @click="copyMessage(m, `m-${i}`)">
                  <Check v-if="copiedKey === `m-${i}`" :size="13" :stroke-width="1.9" />
                  <Copy v-else :size="13" :stroke-width="1.8" />
                </button>
                <!-- 阶段 17C：从这条消息创建分支副本，复制到此消息并独立继续对话 -->
                <button
                  v-if="m.id && !streaming"
                  type="button"
                  class="msg-action-btn"
                  title="从这条消息创建分支副本（复制到此消息，独立继续对话）"
                  @click="forkFromMessage(m)"
                >
                  <GitBranch :size="13" :stroke-width="1.8" />
                </button>
                <!-- 阶段 35：发送时间排在操作按钮后面，同样只在悬停消息时显示，悬停时间查看完整日期时间 -->
                <span v-if="m.createdAt" class="msg-user-time" :title="formatFullDateTime(m.createdAt)">
                  {{ formatMessageTime(m.createdAt) }}
                </span>
              </div>
            </div>
          </div>
          <!-- 助手消息：执行链在正文上方，正文按 Markdown 渲染，上方不显示角色名 -->
          <div v-else class="msg assistant">
            <!-- 阶段 21R：首条运行事件到达前的即时反馈，避免 MCP 冷启动期间界面看起来没反应 -->
            <div v-if="isPreparingAssistant(m, i)" class="msg-preparing">
              <LoaderCircle :size="14" :stroke-width="1.9" class="msg-preparing-spin" />
              <span>正在准备工具与上下文…</span>
            </div>
            <!-- 思考与执行链：耗时、阶段、推理摘要、工具状态与进度 -->
            <AgentRunTimeline
              v-if="m.runEvents && m.runEvents.length > 0"
              :events="m.runEvents"
              :status="m.runStatus || 'completed'"
              :started-at="m.runStartedAt"
              :duration-ms="m.runDurationMs"
            />
            <!-- 阶段 38：正文点击委托处理代码块/表格复制、Mermaid 视图切换与正文图片点击放大 -->
            <div class="msg-body markdown-body" v-html="renderMarkdown(m.content)" @click="onMessageBodyClick" />
            <!-- 阶段 19D：会话内产物卡片：图片缩略图 + 文件卡片，点击可预览或在文件夹中定位 -->
            <div v-if="messageArtifacts(m).length > 0" class="msg-artifacts">
              <!-- 图片产物：缩略图网格，点击放大 -->
              <div v-if="imageArtifacts(m).length > 0" class="msg-artifact-images">
                <button
                  v-for="(a, ai) in imageArtifacts(m)"
                  :key="`${a.relativePath}-img-${ai}`"
                  type="button"
                  class="msg-image-btn"
                  :title="`点击查看大图：${a.name}`"
                  @click="openArtifactImages(imageArtifacts(m), a)"
                >
                  <img :src="artifactImageUrl(a)" :alt="a.name" />
                </button>
              </div>
              <!-- 非图片产物：文件卡片，点击预览或定位 -->
              <div v-if="fileArtifacts(m).length > 0" class="msg-artifact-files">
                <button
                  v-for="(a, ai) in fileArtifacts(m)"
                  :key="`${a.relativePath}-file-${ai}`"
                  type="button"
                  class="msg-artifact-file"
                  :title="`${a.relativePath}（点击${a.kind === 'other' ? '在文件夹中定位' : '在右侧工作台预览'}）`"
                  @click="openArtifact(a)"
                >
                  <FileCode2 v-if="a.kind === 'text'" :size="14" :stroke-width="1.75" />
                  <FileText v-else :size="14" :stroke-width="1.75" />
                  <span class="msg-artifact-file-name">{{ a.name }}</span>
                  <Eye v-if="a.kind !== 'other'" :size="13" :stroke-width="1.75" class="msg-artifact-file-action" />
                  <ExternalLink v-else :size="13" :stroke-width="1.75" class="msg-artifact-file-action" />
                </button>
              </div>
            </div>
            <!-- 阶段 35：回答操作行：复制、分支按钮后紧跟用量信息与完成时间，整行与操作按钮一样仅在悬停消息时显示 -->
            <div v-if="m.content && m.runStatus !== 'running'" class="msg-actions">
              <button type="button" class="msg-action-btn" :title="copiedKey === `m-${i}` ? '已复制' : '复制'" @click="copyMessage(m, `m-${i}`)">
                <Check v-if="copiedKey === `m-${i}`" :size="13" :stroke-width="1.9" />
                <Copy v-else :size="13" :stroke-width="1.8" />
              </button>
              <!-- 阶段 38：重新生成回答：仅最后一条已落库的助手回答可用，主进程清理旧回答后按同一上下文重新调用模型 -->
              <button
                v-if="canRegenerateMessage(m, i)"
                type="button"
                class="msg-action-btn"
                title="重新生成回答（用相同上下文重新调用模型，替换当前回答）"
                @click="regenerateMessage(m, i)"
              >
                <RefreshCw :size="13" :stroke-width="1.8" />
              </button>
              <!-- 阶段 17C：从这条回答创建分支副本，复制到此消息并独立继续对话 -->
              <button
                v-if="m.id && !streaming"
                type="button"
                class="msg-action-btn"
                title="从这条消息创建分支副本（复制到此消息，独立继续对话）"
                @click="forkFromMessage(m)"
              >
                <GitBranch :size="13" :stroke-width="1.8" />
              </button>
              <!-- 阶段 40：回答质量反馈（👍 好评 / 👎 差评并展开原因选择），写入本地质量评估闭环 -->
              <button
                v-if="m.id"
                type="button"
                class="msg-action-btn"
                :class="{ 'feedback-active': feedbackOf(m.id)?.rating === 'up' }"
                title="回答有帮助（好评）"
                @click="giveFeedback(m, 'up')"
              >
                <ThumbsUp :size="13" :stroke-width="1.8" />
              </button>
              <button
                v-if="m.id"
                type="button"
                class="msg-action-btn"
                :class="{ 'feedback-active down': feedbackOf(m.id)?.rating === 'down' }"
                title="回答有问题（选择原因，帮助定位失败）"
                @click="toggleFeedbackPicker(m)"
              >
                <ThumbsDown :size="13" :stroke-width="1.8" />
              </button>
              <!-- 用量与完成信息：有真实费用显示金额，否则显示输入 / 输出 = 合计 token；悬停查看完整说明 -->
              <span v-if="runMetaOf(m).hasMeta" class="msg-meta" :title="runMetaOf(m).title">
                <template v-if="runMetaOf(m).costText">已消耗 {{ runMetaOf(m).costText }}</template>
                <template v-else-if="runMetaOf(m).tokenText">{{ runMetaOf(m).tokenText }}</template>
                <template v-if="runMetaOf(m).modelName">
                  <span v-if="runMetaOf(m).costText || runMetaOf(m).tokenText" class="msg-meta-sep">·</span>{{ runMetaOf(m).modelName }}
                </template>
                <template v-if="runMetaOf(m).timeText">
                  <span v-if="runMetaOf(m).costText || runMetaOf(m).tokenText || runMetaOf(m).modelName" class="msg-meta-sep">·</span>{{ runMetaOf(m).timeText }}
                </template>
              </span>
            </div>
            <!-- 阶段 40：差评原因选择面板（点选原因 + 可选备注，提交后进入质量诊断统计） -->
            <div v-if="m.id && feedbackPickerId === m.id" class="feedback-panel">
              <div class="feedback-reasons">
                <button
                  v-for="reason in feedbackReasons"
                  :key="reason.id"
                  type="button"
                  class="feedback-chip"
                  :class="{ active: feedbackDraft.reasons.includes(reason.id) }"
                  @click="toggleFeedbackReason(reason.id)"
                >
                  {{ reason.label }}
                </button>
              </div>
              <input
                v-model="feedbackDraft.note"
                class="feedback-note"
                type="text"
                maxlength="200"
                placeholder="补充说明（可选）"
                @keydown.enter.prevent="submitFeedback(m)"
              />
              <div class="feedback-actions">
                <button type="button" class="feedback-btn" @click="submitFeedback(m)">提交差评</button>
                <button type="button" class="feedback-btn ghost" @click="feedbackPickerId = ''">取消</button>
              </div>
            </div>
          </div>
        </template>
      </div>
      </div>

      <!-- Codex 风格提问定位栏：每个用户提问对应一条刻度，悬停预览摘要，点击跳转 -->
      <nav v-if="messages.length > 0 && locatorEntries.length > 0" class="chat-locator" aria-label="对话提问定位">
        <div class="chat-locator-track">
          <!-- 按滚动进度绝对定位的刻度项 -->
          <div
            v-for="point in locatorEntries"
            :key="point.key"
            class="chat-locator-item"
            :style="{ top: `${locatorPositions[point.key]?.top ?? 0}%` }"
          >
            <!-- 刻度按钮：当前阅读位置加深加长 -->
            <button
              type="button"
              class="chat-locator-tick"
              :class="{ active: point.messageIndex === activeLocatorIndex }"
              :aria-label="`跳转到第 ${point.round} 条提问`"
              @mouseenter="hoverLocatorKey = point.key"
              @mouseleave="clearLocatorHover(point.key)"
              @focus="hoverLocatorKey = point.key"
              @blur="clearLocatorHover(point.key)"
              @click="jumpToMessage(point.messageIndex)"
            >
              <span class="chat-locator-line" />
            </button>
            <!-- 悬停摘要卡片：提问标题 + 回答片段 + 相关产物/轮次 -->
            <div
              v-if="hoverLocatorKey === point.key"
              class="chat-locator-card"
              :class="{
                flip: (locatorPositions[point.key]?.top ?? 0) > 72,
                top: (locatorPositions[point.key]?.top ?? 0) < 18
              }"
              role="tooltip"
            >
              <!-- 提问标题：最多两行 -->
              <div class="chat-locator-card-title">{{ point.question || '（仅发送附件）' }}</div>
              <!-- 助手回答摘要：最多三行 -->
              <div v-if="point.answer" class="chat-locator-card-body">{{ point.answer }}</div>
              <!-- 底部来源标签：优先展示相关产物文件名，否则展示第几轮提问 -->
              <div class="chat-locator-card-foot">
                <FileText :size="12" :stroke-width="1.8" />
                <span>{{ point.chipLabel }}</span>
              </div>
            </div>
          </div>
        </div>
      </nav>

      <!-- 阶段 38：用户上滑阅读历史消息时显示的一键回到底部按钮，悬浮在输入区上方 -->
      <button
        v-if="showScrollToBottom"
        type="button"
        class="scroll-bottom-btn"
        title="回到底部"
        aria-label="回到底部"
        @click="scrollToBottomSmooth"
      >
        <ArrowDown :size="15" :stroke-width="1.9" />
        <span>回到底部</span>
      </button>
    </div>

    <!-- 工具权限确认弹窗：需要用户逐项确认的高风险 MCP / 本地工具 / 写子 Agent 改动合并 -->
    <div v-if="pendingPermission" class="perm-mask">
      <div class="perm-dialog" :class="{ wide: pendingPermission.kind === 'subagent_merge' }">
        <div class="perm-icon">
          <ShieldCheck :size="20" :stroke-width="1.8" />
        </div>
        <h3>
          {{
            pendingPermission.kind === 'subagent_merge'
              ? '允许合并写子 Agent 的改动吗？'
              : pendingPermission.kind === 'workspace'
                ? '允许访问工作区外的路径吗？'
                : '允许调用这个工具吗？'
          }}
        </h3>
        <p class="perm-tool">{{ pendingPermission.kind === 'subagent_merge' ? 'subagent_merge' : pendingPermission.toolName }}</p>
        <!-- 工作区越界授权：单独列出被请求访问的工作区外绝对路径 -->
        <p v-if="pendingPermission.targetPath" class="perm-target">{{ pendingPermission.targetPath }}</p>
        <p class="perm-summary">{{ pendingPermission.summary }}</p>
        <!-- 阶段 16D：写子 Agent 改动合并审批，展示变更文件清单与统一 diff 预览 -->
        <div v-if="pendingPermission.diff" class="perm-diff">
          <div class="perm-diff-files">
            <span
              v-for="file in pendingPermission.diff.files"
              :key="file.path"
              class="perm-diff-file"
              :class="file.kind"
            >
              {{ file.kind === 'added' ? 'A' : file.kind === 'deleted' ? 'D' : 'M' }} {{ file.path }}
              <em v-if="!file.binary">+{{ file.additions }} -{{ file.deletions }}</em>
              <em v-else>二进制</em>
            </span>
          </div>
          <pre v-if="pendingPermission.diff.patch" class="perm-diff-patch">{{ pendingPermission.diff.patch }}</pre>
          <p v-if="pendingPermission.diff.truncated" class="perm-diff-truncated">变更较多，这里只展示部分预览；合并时会应用全部已列出的文件改动。</p>
        </div>
        <div class="perm-actions">
          <button class="perm-btn deny" @click="respondPermission('deny')">
            {{ pendingPermission.kind === 'subagent_merge' ? '放弃改动' : '拒绝' }}
          </button>
          <button class="perm-btn allow" @click="respondPermission('allow_once')">
            {{ pendingPermission.kind === 'subagent_merge' ? '合并到主工作区' : '允许一次' }}
          </button>
          <!-- 普通工具「始终允许」写入工具级规则；工作区越界「始终允许」写入会话授权表（阶段 7）；合并审批不提供始终允许 -->
          <button
            v-if="pendingPermission.allowAlways"
            class="perm-btn always"
            @click="respondPermission('always')"
          >
            {{ pendingPermission.kind === 'workspace' ? '始终允许' : '始终允许此工具' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 底部输入区 -->
    <div class="composer-dock">
      <!-- 阶段 21P：本会话后台子 Agent 任务状态条（运行中/已完成结论摘要） -->
      <div v-if="backgroundRuns.length > 0" class="background-runs-bar">
        <LoaderCircle v-if="backgroundRunning > 0" :size="14" class="background-spin" />
        <span class="background-text">
          后台子 Agent：{{ backgroundRunning > 0 ? `${backgroundRunning} 个运行中` : '全部完成' }} ·
          {{ backgroundDone }} 个已出结果
        </span>
        <span v-if="backgroundLatest" class="background-latest" :title="backgroundLatest">
          {{ backgroundLatest }}
        </span>
      </div>
      <!-- 阶段 17C：规划阶段计划审批，批准后自动转入执行并校验完成度 -->
      <div v-if="planApprovalState" class="plan-approval-bar">
        <span class="plan-approval-text">计划已生成，还有 {{ planApprovalState.unfinished }} 项未完成</span>
        <button type="button" class="plan-approve-btn" :disabled="streaming" @click="sendPlanAction('approve')">批准计划并执行</button>
        <button type="button" class="plan-replan-btn" :disabled="streaming" @click="sendPlanAction('replan')">重新规划</button>
      </div>
      <!-- 阶段 14C：中断检查点提示，允许从上次完成的工具轮次继续执行 -->
      <div v-if="checkpointStep !== null" class="checkpoint-bar">
        <span class="checkpoint-text">上次任务累计已完成 {{ checkpointStep }} 轮，可以继续执行。</span>
        <!-- 阶段 21K：存在多份历史检查点时，可选择从第几轮恢复 -->
        <select
          v-if="checkpointVersions.length > 1"
          v-model.number="checkpointVersionId"
          class="checkpoint-version"
          :disabled="streaming"
          title="选择要从哪一轮继续执行"
        >
          <option v-for="(version, index) in checkpointVersions" :key="version.id" :value="version.id">
            第 {{ version.step }} 轮{{ index === 0 ? '（最新）' : '' }}
          </option>
        </select>
        <button
          type="button"
          class="checkpoint-resume"
          :disabled="streaming"
          title="用当前选中的模型继续执行；若因额度不足、单轮运行保护或其他中断而暂停，切换模型后点此即可"
          @click="resumeFromCheckpoint"
        >
          继续执行
        </button>
        <button type="button" class="checkpoint-dismiss" :disabled="streaming" @click="dismissCheckpoint">放弃</button>
      </div>
      <div class="composer">
        <!-- 当前会话绑定的自定义智能体（自动匹配显示徽标与纠错入口，手动/草稿可退出） -->
        <div v-if="activeAgent" class="active-agent-bar">
          <Bot :size="14" :stroke-width="1.8" />
          <span class="active-agent-label">{{ isAutoBound ? '自动匹配专家' : '当前智能体' }}</span>
          <span class="active-agent-name">{{ activeAgent.name }}</span>
          <span v-if="isAutoBound" class="agent-source-badge" :title="autoBindingReason || '根据本轮意图自动匹配'">自动</span>
          <span v-if="activeAgent.profileId" class="active-agent-model">{{ modelName(activeAgent.profileId) }}</span>
          <span class="flex-spacer" />
          <button
            v-if="isAutoBound"
            type="button"
            class="agent-exit-btn"
            title="不是这个专家？退出回通用助手，下一条消息重新识别"
            @click="correctAutoBinding"
          >
            不是这个
          </button>
          <button
            type="button"
            class="agent-exit-btn"
            :title="convStore.currentId ? '退出当前智能体，回到通用助手' : '退出智能体，回到默认助手'"
            @click="exitAgent"
          >
            退出
          </button>
        </div>
        <!-- 待发送附件预览：图片显示缩略图，发送时由主进程复制进当前会话工作区 uploads -->
        <div v-if="pendingAttachments.length > 0 || attachError" class="composer-attachments">
          <div
            v-for="(a, index) in pendingAttachments"
            :key="`${a.path}-${index}`"
            class="pending-chip"
            :class="{ 'has-thumb': a.kind === 'image' && pendingPreviews[a.path] }"
            :title="`${a.path}\n发送后复制到当前会话工作区 uploads 目录`"
          >
            <!-- 图片附件已出缩略图时只展示图片方块，不显示文件名和大小；非图片/无预览时才显示文字胶囊 -->
            <template v-if="a.kind === 'image' && pendingPreviews[a.path]">
              <button
                type="button"
                class="pending-thumb-btn"
                title="点击查看大图"
                @click="openPendingImage(a)"
              >
                <img class="pending-thumb" :src="pendingPreviews[a.path]" :alt="a.name" />
              </button>
            </template>
            <template v-else>
              <!-- 非图片附件按类型展示图标 -->
              <Folder v-if="a.kind === 'folder'" :size="13" :stroke-width="1.75" />
              <FileText v-else :size="13" :stroke-width="1.75" />
              <!-- 文件名 -->
              <span class="pending-chip-name">{{ a.name }}</span>
              <!-- 大小 -->
              <span v-if="a.size" class="pending-chip-size">{{ formatAttachmentSize(a.size) }}</span>
            </template>
            <!-- 移除按钮：图片方块里浮在右上角，悬停/聚焦时显示 -->
            <button type="button" class="pending-chip-remove" title="移除附件" @click="removePendingAttachment(index)">
              <X :size="12" :stroke-width="2" />
            </button>
          </div>
          <!-- 选择/校验失败提示 -->
          <div v-if="attachError" class="attach-error">{{ attachError }}</div>
        </div>

        <!-- 阶段 22：运行中引导队列（pendingSteers 等待下一步注入；deferredSteers 正在强行打断并发送） -->
        <div
          v-if="activeThread.pendingSteers.length > 0 || activeThread.deferredSteers.length > 0"
          class="steer-queue"
          aria-label="运行中引导消息"
        >
          <div
            v-for="item in activeThread.pendingSteers"
            :key="item.id"
            class="steer-chip"
            :title="item.text"
          >
            <span class="steer-chip-tag">引导</span>
            <span class="steer-chip-text">{{ item.text }}</span>
            <span class="steer-chip-hint">等待注入</span>
          </div>
          <!-- 阶段 22B：强行引导已提交，正在等待旧流中断后立即作为下一轮发送 -->
          <div
            v-for="(text, index) in activeThread.deferredSteers"
            :key="`steer-deferred-${index}`"
            class="steer-chip is-forcing"
            :title="text"
          >
            <span class="steer-chip-tag">引导</span>
            <span class="steer-chip-text">{{ text }}</span>
            <span class="steer-chip-hint">正在打断并发送</span>
          </div>
        </div>

        <!-- 阶段 21I：输入 / 唤起的技能面板（本地已启用技能，选中后插入 /技能名） -->
        <div v-if="slashOpen" class="slash-menu" role="listbox" aria-label="调用技能">
          <div class="slash-menu-head">调用技能</div>
          <!-- 过滤结果为空：区分「没有启用技能」与「无匹配」 -->
          <div v-if="slashSkills.length === 0" class="slash-empty">
            {{ slashQuery ? `没有匹配「${slashQuery}」的已启用技能` : '暂无已启用技能，可在「插件与技能」中导入或启用' }}
          </div>
          <button
            v-for="(skill, index) in slashSkills"
            :key="skill.id"
            type="button"
            class="slash-item"
            :class="{ active: index === slashActiveIndex }"
            role="option"
            :aria-selected="index === slashActiveIndex"
            @mouseenter="slashActiveIndex = index"
            @mousedown.prevent="selectSkill(skill)"
          >
            <Zap :size="14" :stroke-width="1.8" class="slash-item-icon" />
            <span class="slash-item-body">
              <span class="slash-item-name">/{{ skill.name }}</span>
              <span class="slash-item-desc">{{ skill.description }}</span>
            </span>
          </button>
        </div>

        <textarea
          ref="inputRef"
          v-model="input"
          rows="1"
          :placeholder="
            streaming
              ? '补充指令：Enter 排队等待注入 · Ctrl+Enter 或点 ↑ 立即打断并引导'
              : '尽管说，或输入 / 调用技能与指令'
          "
          @keydown.enter.exact.prevent="onEnterKey"
          @keydown.enter.ctrl.prevent="onCtrlEnterKey"
          @keydown="onSlashKeydown"
          @input="onComposerInput"
        />
        <div class="composer-bar">
          <div class="composer-left">
            <!-- 加号菜单：上传文件或图片、添加文件夹（调用系统选择框） -->
            <div class="plus-wrap">
              <button
                type="button"
                class="c-icon"
                :class="{ active: plusOpen }"
                title="添加附件"
                @click.stop="plusOpen = !plusOpen"
              >
                <Plus :size="18" :stroke-width="1.75" />
              </button>
              <!-- 点击空白关闭菜单 -->
              <div v-if="plusOpen" class="plus-backdrop" @click="plusOpen = false" />
              <!-- 附件菜单：所有项均有真实行为，不放死按钮 -->
              <div v-if="plusOpen" class="plus-menu" role="menu" aria-label="添加附件" @click.stop>
                <button type="button" class="plus-item" role="menuitem" @click="pickAttachments('files')">
                  <Paperclip :size="15" :stroke-width="1.75" class="plus-item-icon" />
                  <span class="plus-item-body">
                    <span class="plus-item-title">上传文件或图片</span>
                    <span class="plus-item-desc">发送时复制到当前会话工作区 uploads</span>
                  </span>
                </button>
                <button type="button" class="plus-item" role="menuitem" @click="pickAttachments('folder')">
                  <FolderUp :size="15" :stroke-width="1.75" class="plus-item-icon" />
                  <span class="plus-item-body">
                    <span class="plus-item-title">添加文件夹</span>
                    <span class="plus-item-desc">把整个文件夹复制到当前会话工作区</span>
                  </span>
                </button>
              </div>
            </div>
            <!-- 工作模式选择器：执行 / 规划 / 问答（阶段 7，按账号记住） -->
            <AgentModePicker v-model="agentMode" />
            <!-- 会话与项目选择胶囊：与侧栏共用会话和项目数据源，夹在工作模式与权限模式之间 -->
            <DockContextPickers />
            <!-- 权限模式选择器：始终询问 / 按需确认 / 全部允许，三档可选并按账号记住 -->
            <PermissionModePicker v-model="permissionMode" />
            <!-- 阶段 17D：项目规则来源入口（与主进程加载函数同一事实来源） -->
            <div v-if="ruleSources.length > 0" class="rule-source-wrap">
              <button
                type="button"
                class="rule-chip"
                :class="{ active: rulesOpen }"
                :title="ruleSources.map((item) => item.relativePath).join('、')"
                @click.stop="rulesOpen = !rulesOpen"
              >
                规则 {{ ruleSources.length }}
              </button>
              <div v-if="rulesOpen" class="rule-pop" role="dialog" aria-label="项目规则来源">
                <div class="rule-pop-title">已加载的 AGENTS.md 规则</div>
                <div v-for="source in ruleSources" :key="source.relativePath" class="rule-pop-item">
                  <span class="rule-pop-path">{{ source.relativePath }}</span>
                  <span class="rule-pop-meta">{{ source.scope === 'root' ? '根目录' : '子目录' }}{{ source.truncated ? ' · 已截断' : '' }}</span>
                </div>
              </div>
            </div>
          </div>
          <div class="composer-right">
            <!-- 模型与推理强度选择器：数据来自设置页添加的模型，不写死 -->
            <ModelEffortPicker />
            <!-- 阶段 22B：生成中 ↑ 为强行引导（立即打断当前输出并转向），X 为停止生成 -->
            <template v-if="streaming">
              <button
                class="c-send"
                :disabled="!input.trim() && activeThread.pendingSteers.length === 0"
                :title="
                  pendingAttachments.length > 0
                    ? '运行中仅支持文字引导，附件会保留在输入区等当前任务结束后发送'
                    : '引导，调整模型方向 (Ctrl+Enter)'
                "
                @click="forceSteerCurrent()"
              >
                <ArrowUp :size="16" :stroke-width="2.2" />
              </button>
              <button
                class="c-send stop"
                title="停止生成"
                @click="stopStream"
              >
                <Square :size="11" :stroke-width="0" fill="currentColor" />
              </button>
            </template>
            <!-- 发送按钮：有文字或有附件都可发送 -->
            <button
              v-else
              class="c-send"
              :disabled="!input.trim() && pendingAttachments.length === 0"
              title="发送"
              @click="submitComposer()"
            >
              <ArrowUp :size="16" :stroke-width="2.2" />
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- 图片大图预览（会话内图片与待发送图片共用） -->
    <ImageLightbox
      v-if="lightboxItems.length > 0"
      :items="lightboxItems"
      :index="lightboxIndex"
      @close="closeLightbox"
      @update:index="lightboxIndex = $event"
    />
    </div>
</template>

<script setup lang="ts">
// 阶段 50：显式声明组件名，供 AppLayout 的 KeepAlive include 精确匹配，切换页面时不卸载聊天页
defineOptions({ name: 'ChatView' })

// 阶段 65：补充 KeepAlive 激活/失活钩子，用于判断聊天页当前是否真正显示在屏幕上
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, reactive, ref, watch } from 'vue'
import {
  Plus,
  ShieldCheck,
  ArrowUp,
  FileText,
  Image as ImageIcon,
  Folder,
  FolderUp,
  Paperclip,
  X,
  Bot,
  UploadCloud,
  Square,
  Copy,
  Check,
  GitBranch,
  ExternalLink,
  Eye,
  FileCode2,
  LoaderCircle,
  Zap,
  // 阶段 38：重新生成回答按钮图标
  RefreshCw,
  // 阶段 38：回到底部悬浮按钮图标
  ArrowDown,
  // 阶段 40：回答质量反馈图标
  ThumbsUp,
  ThumbsDown
} from 'lucide-vue-next'
// 阶段 40：用户反馈原因选项与视图类型（单一事实来源）
import { AGENT_FEEDBACK_REASONS, type MessageFeedbackView } from '@shared/agent-quality'
// 引入模型与推理强度选择器
import ModelEffortPicker from '../../components/chat/ModelEffortPicker.vue'
// 引入输入框权限模式选择器（三档可选，按账号持久化）
import PermissionModePicker from '../../components/chat/PermissionModePicker.vue'
// 引入输入框工作模式选择器（阶段 7：执行 / 规划 / 问答，按账号持久化）
import AgentModePicker from '../../components/chat/AgentModePicker.vue'
// 引入思考与执行链时间线组件
import AgentRunTimeline from '../../components/chat/AgentRunTimeline.vue'
// 引入输入区上方会话选择器（与侧栏同步）
import DockContextPickers from '../../components/chat/DockContextPickers.vue'
// 引入图片大图预览组件
import ImageLightbox from '../../components/common/ImageLightbox.vue'
// 阶段 23 体验修复：点击聊天产物默认直接在右侧工作台打开
import { useWorkbenchStore } from '../../stores/workbench'
// 全局通知队列：分支创建等操作结果统一提示
import { useNoticesStore } from '../../stores/notices'
// 云栖统一品牌图标组件：欢迎页使用同一份图标资源
import BrandMark from '../../components/common/BrandMark.vue'
// 引入共享模型状态
import { useModels, setActiveModelId } from '../../composables/useModels'
// 引入智能体仓库，显示会话绑定的智能体
import { useAgentsStore } from '../../stores/agents'
// 引入按账号隔离的本地偏好读写
import { readAccountPref } from '../../composables/accountPrefs'
// 引入全局确认弹窗：工具或路径「始终允许」属于持久授权，执行前需要再次警告确认
import { askConfirm } from '../../composables/confirm'
import { ARTIFACT_EXISTENCE_QUERY_LIMIT, filterDisplayArtifacts } from '@shared/artifact-refs'
// 阶段 22B：强行引导合并文本（与主进程共用同一份纯函数，避免两边拼接规则不一致）
import { combineSteerTexts } from '@shared/steering'
// 引入会话仓库，侧栏与聊天页共用当前会话 ID 和会话列表
import { useConversationsStore } from '../../stores/conversations'
// 阶段 21N：会话运行态仓库，记录后台运行会话供侧栏旋转状态圈与聊天页共用
import { useChatRuntimeStore } from '../../stores/chatRuntime'
// 引入项目仓库，新对话绑定项目后同步刷新项目会话计数
import { useProjectsStore } from '../../stores/projects'
// 共享附件大小格式化函数，与主进程同一实现
import { formatAttachmentSize } from '@shared/models'
// 阶段 16D：写子 Agent 改动合并审批的 diff 视图
import type { EstimatedTokenCost, SubagentMergeDiffView } from '@shared/models'
// 流式事件、推理强度与附件类型
import type {
  // 阶段 21K：检查点历史版本摘要（恢复点选择器）
  AgentCheckpointVersion,
  AgentMode,
  AgentRunStatusKind,
  ChatAgentEvent,
  ChatAttachmentInput,
  ChatAttachmentKind,
  ChatAttachmentView,
  ConversationView,
  MessageArtifactView,
  PermissionMode,
  ReasoningEffort,
  SkillPackageView
} from '@shared/models'
// 助手消息 Markdown 渲染
import { renderMarkdown } from '../../utils/markdown'
// 阶段 38：Markdown 正文内的复制/切换按钮事件委托与图片收集
import { collectMarkdownImages, handleMarkdownActionClick, writeClipboardText } from '../../utils/markdownActions'
// 阶段 38：Mermaid 图表懒渲染（消息内容稳定后触发）
import { renderMermaidIn } from '../../utils/mermaidRender'
// 阶段 38：复制反馈时长与回到底部阈值统一来自共享配置
import { COPY_FEEDBACK_MS, SCROLL_TO_BOTTOM_THRESHOLD_PX } from '@shared/chat-render-config'

// 工具状态文案由执行链组件内部按事件流计算，这里不再维护独立状态

/** 界面上展示的附件信息：兼容乐观消息（尚未落盘时 relativePath 为空）与历史消息。 */
interface DisplayAttachment {
  // 原始文件名
  name: string
  // 相对会话工作区路径（发送成功后由主进程返回；乐观展示为空串）
  relativePath?: string
  // 附件类型
  kind: ChatAttachmentKind
  // 字节数
  size?: number
  // 仅用于乐观展示的本地缩略图 dataURL（不会落库，主进程返回工作区路径后由工作区图片缓存接管）
  localPreview?: string
}

/** 单次消息最多携带的附件数量，与主进程校验保持一致。 */
const MAX_PENDING_ATTACHMENTS = 10

interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
  // 持久化消息 ID（助手消息与运行记录对齐）
  id?: string
  // 阶段 34：消息创建/落库时间 ISO 字符串（用户消息为发送时间，助手消息为落库完成时间）
  createdAt?: string
  // 用户消息附带的附件列表
  attachments?: DisplayAttachment[]
  // 执行链结构化事件（实时累积或从数据库还原）
  runEvents?: ChatAgentEvent[]
  // 本轮运行状态
  runStatus?: AgentRunStatusKind
  // 本轮开始时间 ISO 字符串
  runStartedAt?: string
  // 本轮最终耗时毫秒
  runDurationMs?: number
}

/** 工具权限确认请求视图：归属到某个会话线程，后台会话的请求不会弹到当前会话上。 */
interface PendingPermissionView {
  // 本次工具调用 ID
  callId: string
  // 工具名
  toolName: string
  // 操作摘要
  summary: string
  // 确认类型：普通工具 / 工作区越界 / 子 Agent 合并
  kind?: 'tool' | 'workspace' | 'subagent_merge'
  // 越界路径
  targetPath?: string
  // 是否允许始终允许
  allowAlways?: boolean
  // 子 Agent 改动 diff 预览
  diff?: SubagentMergeDiffView
}

/** 单个会话的聊天线程状态：消息、输入草稿、附件、运行态与权限请求都按会话独立保存。 */
interface ChatThread {
  // 线程 key：真实会话 ID，或新对话草稿固定 key
  key: string
  // 服务端会话 ID；新对话首轮发送返回后绑定，未绑定时为空串
  conversationId: string
  // 会话消息列表（含执行链事件）
  messages: ChatMessage[]
  // 输入框草稿文本，切换会话后回填，不再丢失
  input: string
  // 待发送附件草稿
  pendingAttachments: ChatAttachmentInput[]
  // 附件选择/校验错误提示
  attachError: string
  // 该会话是否正在生成（可后台继续）
  streaming: boolean
  // 该会话待确认的权限请求
  pendingPermission: PendingPermissionView | null
  // 阶段 22：运行中已提交、等待主循环注入模型的引导消息（输入框上方胶囊展示）
  pendingSteers: Array<{ id: string; text: string }>
  // 阶段 22：运行收尾时未注入的引导文本，按顺序自动作为下一轮普通消息发送
  deferredSteers: string[]
}

// 新对话草稿在线程表中的固定 key
const NEW_CHAT_KEY = '__new_chat__'
// 响应式线程表：Map 的 get/set 可被 Vue 追踪，保证切换会话后读到实时消息
const threadMap = reactive(new Map<string, ChatThread>())
// 当前正在查看的线程 key（真实会话 ID 或 NEW_CHAT_KEY）
const activeKey = ref(NEW_CHAT_KEY)

/** 创建一个空聊天线程对象。 */
function createThread(key: string, conversationId = ''): ChatThread {
  // 返回带独立消息数组与草稿字段的线程状态
  return {
    key,
    conversationId,
    messages: [],
    input: '',
    pendingAttachments: [],
    attachError: '',
    streaming: false,
    pendingPermission: null,
    // 阶段 22：初始没有待注入引导与顺延队列
    pendingSteers: [],
    deferredSteers: []
  }
}

/** 按 key 取线程，不存在时创建并写入响应式 Map。 */
function ensureThread(key: string, conversationId = ''): ChatThread {
  // 先查已有线程
  const existing = threadMap.get(key)
  // 已存在则补齐对话 ID 并返回
  if (existing) {
    if (conversationId && !existing.conversationId) existing.conversationId = conversationId
    return existing
  }
  // 新建线程并存入 Map
  const created = createThread(key, conversationId)
  threadMap.set(key, created)
  return threadMap.get(key) as ChatThread
}

// 初始放入新对话草稿线程，保证首屏 computed 都有值
threadMap.set(NEW_CHAT_KEY, createThread(NEW_CHAT_KEY))

// 当前展示的线程（响应式 Map 取出的对象，修改其消息数组会驱动模板刷新）
const activeThread = computed<ChatThread>(() => threadMap.get(activeKey.value) ?? ensureThread(activeKey.value))
// 输入框草稿（读写当前线程的 input，切换会话自动切到对应草稿）
const input = computed<string>({
  // 读取当前线程草稿
  get: () => activeThread.value.input,
  // 写入当前线程草稿
  set: (value: string) => {
    activeThread.value.input = value
  }
})
// 当前展示线程的消息列表（只读引用，push/splice 直接改响应式数组）
const messages = computed<ChatMessage[]>(() => activeThread.value.messages)
// 待发送附件草稿（按会话保存，切换回来仍保留）
const pendingAttachments = computed<ChatAttachmentInput[]>({
  // 读取当前线程附件
  get: () => activeThread.value.pendingAttachments,
  // 整体替换当前线程附件列表
  set: (value: ChatAttachmentInput[]) => {
    activeThread.value.pendingAttachments = value
  }
})
// 附件错误提示（按会话保存）
const attachError = computed<string>({
  // 读取当前线程提示
  get: () => activeThread.value.attachError,
  // 写入当前线程提示
  set: (value: string) => {
    activeThread.value.attachError = value
  }
})
// 当前线程待确认权限请求（后台线程的请求不会显示在当前界面）
const pendingPermission = computed<PendingPermissionView | null>({
  // 读取当前线程权限请求
  get: () => activeThread.value.pendingPermission,
  // 写入当前线程权限请求
  set: (value: PendingPermissionView | null) => {
    activeThread.value.pendingPermission = value
  }
})
// 当前线程是否正在生成（后台运行中的其他会话不会把当前输入区变成停止按钮）
const streaming = computed<boolean>(() => activeThread.value.streaming)
// textarea 引用：选完附件后把焦点放回输入框
const inputRef = ref<HTMLTextAreaElement | null>(null)
const scrollRef = ref<HTMLElement | null>(null)
// 阶段 38：是否显示「回到底部」悬浮按钮：消息滚动区距底部超过共享配置阈值时为 true
const showScrollToBottom = ref(false)
// 当前权限模式：与 PermissionModePicker 双向绑定，发送时随 payload 传给主进程
const permissionMode = ref<PermissionMode>('on_demand')
// 阶段 7：当前工作模式（执行 / 规划 / 问答），与 AgentModePicker 双向绑定并随 payload 传给主进程
const agentMode = ref<AgentMode>('craft')
// 加号附件菜单是否展开
const plusOpen = ref(false)
// 阶段 17D：当前会话工作区加载的 AGENTS.md 规则来源
const ruleSources = ref<Array<{ relativePath: string; scope: 'root' | 'subdirectory'; truncated: boolean }>>([])
// 阶段 17D：规则来源浮层是否展开
const rulesOpen = ref(false)

// 阶段 21I：斜杠「/调用技能」面板状态
// 面板是否展开
const slashOpen = ref(false)
// 当前斜杠后已输入的过滤词
const slashQuery = ref('')
// 键盘高亮项下标
const slashActiveIndex = ref(0)
// 当前账号全部已启用技能（与技能管理页同一个 skill:list 数据源）
const slashSkillsAll = ref<SkillPackageView[]>([])
// 按名称/描述过滤后的技能列表
const slashSkills = computed(() => {
  // 查询词转小写
  const q = slashQuery.value.trim().toLowerCase()
  // 空查询展示全部
  if (!q) return slashSkillsAll.value
  // 名称或描述命中即可
  return slashSkillsAll.value.filter(
    (item) => item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q)
  )
})

// 阶段 17D：查询当前会话工作区加载的规则来源（仅展示元信息）
async function loadProjectRuleSources(): Promise<void> {
  // 无当前会话清空并收起
  if (!convStore.currentId) {
    ruleSources.value = []
    rulesOpen.value = false
    return
  }
  try {
    // 调主进程只读接口（与运行时同一加载函数）
    const result = await window.api.agent.rules(convStore.currentId)
    // 成功更新来源列表
    if (result.ok) ruleSources.value = result.sources || []
  } catch {
    // 读取失败静默清空，不影响聊天
    ruleSources.value = []
  }
}
// 上下文存储与依赖链梳理：
// - activeAgent 依赖 convStore.current / pendingAgentId 与 agentsStore 同一份数据源
// - 图片预览采用 dataURL 缓存，按会话 ID + 工作区相对路径索引，避免重复读盘
// 会话仓库：当前会话与列表由侧栏统一维护
const convStore = useConversationsStore()
// 阶段 21N：后台运行态仓库（与侧栏共享同一份运行中会话集合）
const runtimeStore = useChatRuntimeStore()
// 阶段 65：聊天页当前是否处于 KeepAlive 激活态（切到其他路由页面时置 false，切回聊天页时置 true）
const chatPageActive = ref(true)
// 项目仓库：与侧栏项目分组共用同一份数据
const projectStore = useProjectsStore()
// 智能体仓库：与智能体页面共用同一份数据
const agentsStore = useAgentsStore()
// 模型列表与加载
const { models, loadModels } = useModels()
// 待发送图片的本地预览 dataURL：key 为本地绝对路径
const pendingPreviews = reactive<Record<string, string>>({})
// 会话内已落库图片的预览 dataURL：key 为 会话ID:相对路径
const imageUrls = reactive<Record<string, string>>({})
// 产物存在性修复：每个会话工作区中真实存在的产物相对路径集合（key 为会话 ID），未校验时不拦截旧展示
const existingArtifactsByConversation = reactive<Record<string, Record<string, true>>>({})
// 产物存在性修复：每个会话产物存在性校验的递增序号，旧请求晚返回时据此丢弃，避免覆盖新结果
const artifactExistenceSeq = new Map<string, number>()
// 大图预览图片列表与当前下标
const lightboxItems = ref<Array<{ src: string; name: string }>>([])
const lightboxIndex = ref(0)
// 阶段 23 体验修复：右侧工作台仓库（聊天产物点击后直接在侧栏产物页全高打开）
const workbenchStore = useWorkbenchStore()
// 全局通知队列：分支创建结果与失败原因统一提示
const notices = useNoticesStore()

// 当前分支来源信息：父会话仍存在时给出对象，原会话被删时 parent 为 null
const currentBranchInfo = computed<{ parent: ConversationView | null } | null>(() => {
  // 取当前会话摘要
  const current = convStore.current
  // 非分支会话不显示说明条
  if (!current?.sourceConversationId) return null
  // 在共享会话列表中查找父会话，避免维护第二份数据
  const parent = convStore.list.find((item) => item.id === current.sourceConversationId) ?? null
  // 返回统一结构供模板显示
  return { parent }
})

/** 提问定位卡片辅助：把 Markdown 正文压成适合摘要卡片的纯文本。 */
function stripLocatorText(text: string, maxLength: number): string {
  // 去掉代码块、行内代码、图片与链接语法，保留可读文字
  const plain = (text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_~|\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  // 超长时截断并加省略号
  return plain.length > maxLength ? `${plain.slice(0, maxLength)}…` : plain
}

/** 单条提问定位信息（Codex 风格侧栏时间线）。 */
interface LocatorEntry {
  // 稳定 key：优先持久化消息 ID
  key: string
  // 用户消息在 messages 数组中的下标，用于定位 DOM
  messageIndex: number
  // 第几轮提问，从 1 开始
  round: number
  // 提问摘要
  question: string
  // 助手回答摘要
  answer: string
  // 卡片底部来源标签（产物文件名或轮次）
  chipLabel: string
}

// 提问定位条目：每个用户消息对应一个刻度，并抓取紧接着的助手回答与产物
const locatorEntries = computed<LocatorEntry[]>(() => {
  // 当前消息列表
  const list = messages.value
  // 结果列表
  const entries: LocatorEntry[] = []
  // 提问轮次计数
  let round = 0
  // 顺序扫描用户消息
  for (let i = 0; i < list.length; i += 1) {
    // 只看用户消息作为锚点
    const message = list[i]
    if (message.role !== 'user') continue
    // 轮次自增
    round += 1
    // 默认空回答与空产物
    let answer = ''
    // 与本轮相关的首个产物文件名
    let artifactLabel = ''
    // 向后查找本轮助手回复，遇到下一条用户消息停止
    for (let j = i + 1; j < list.length; j += 1) {
      // 取后续消息
      const next = list[j]
      // 下一条用户消息表示本轮结束
      if (next.role === 'user') break
      // 只从助手消息取内容与产物
      if (next.role !== 'assistant') continue
      // 记录第一条非运行中的助手回答摘要
      if (!answer && next.content && next.runStatus !== 'running') answer = stripLocatorText(next.content, 170)
      // 提取助手消息产物名称作为底部来源标签
      if (!artifactLabel) {
        // 复用消息产物解析，保持与消息区卡片同一数据源
        const firstArtifact = messageArtifacts(next)[0]
        // 命中则记录文件名
        if (firstArtifact?.name) artifactLabel = firstArtifact.name
      }
    }
    // 写入定位条目
    entries.push({
      key: message.id || `locator-idx-${i}`,
      messageIndex: i,
      round,
      question: stripLocatorText(message.content, 120),
      answer,
      chipLabel: artifactLabel || `第 ${round} 轮提问`
    })
  }
  // 返回全部定位条目
  return entries
})

// 每个定位刻度在轨道上的位置（百分比）与对应滚动进度
const locatorPositions = ref<Record<string, { top: number; targetRatio: number }>>({})
// 当前阅读位置对应的消息下标
const activeLocatorIndex = ref(-1)
// 当前悬停/聚焦的定位刻度 key
const hoverLocatorKey = ref('')
// 内容高度观察器（thread 元素）
let threadResizeObserver: ResizeObserver | null = null
// 对话流 DOM 引用，用于监听消息高度变化后重测刻度
const threadRef = ref<HTMLElement | null>(null)
// 刻度测量定时器句柄（使用定时器而非 rAF，窗口被遮挡/最小化时也能完成测量）
let locatorMeasureTimer: ReturnType<typeof setTimeout> | null = null
// 滚动联动定时器句柄
let locatorScrollTimer: ReturnType<typeof setTimeout> | null = null

/** 合并短时间内的刻度重测请求（约一帧一次）。 */
function scheduleLocatorMeasure(): void {
  // 已有待执行定时器则复用
  if (locatorMeasureTimer) return
  // 约一帧后读取最新布局，避免窗口不可见时 rAF 挂起导致刻度永远不更新
  locatorMeasureTimer = setTimeout(() => {
    // 清空句柄
    locatorMeasureTimer = null
    // 执行测量
    measureLocator()
  }, 16)
}

/** 测量每个用户消息在滚动内容中的位置，映射到左侧定位轨道。 */
function measureLocator(): void {
  // 取滚动容器
  const scrollEl = scrollRef.value
  // 取定位条目
  const entries = locatorEntries.value
  // 无容器或无条目时清空刻度
  if (!scrollEl || entries.length === 0) {
    // 重置位置表
    locatorPositions.value = {}
    // 重置高亮
    activeLocatorIndex.value = -1
    // 结束
    return
  }
  // 最大可滚动距离
  const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight)
  // 滚动容器视口矩形
  const scrollRect = scrollEl.getBoundingClientRect()
  // 记录每条提问对应的滚动进度
  const rawRatios: number[] = []
  // 逐条读取对应消息 DOM
  for (const entry of entries) {
    // 查找带定位下标的消息元素
    const targetEl = scrollEl.querySelector<HTMLElement>(`[data-locator-index="${entry.messageIndex}"]`)
    // 找不到元素时按顺序兜底
    if (!targetEl) {
      // 顺序分布兜底比例
      rawRatios.push(entries.length > 1 ? entries.indexOf(entry) / (entries.length - 1) : 0)
      // 继续下一条
      continue
    }
    // 消息相对滚动内容顶部的绝对位置
    const rect = targetEl.getBoundingClientRect()
    const topAbs = rect.top - scrollRect.top + scrollEl.scrollTop
    // 把消息跳到视口上方约 22% 处所需的滚动距离换算成进度
    const targetTop = Math.max(0, topAbs - scrollEl.clientHeight * 0.22)
    // 可滚动距离有效时按比例归一，否则记为 0
    rawRatios.push(maxScroll > 4 ? Math.min(1, Math.max(0, targetTop / maxScroll)) : 0)
  }
  // 计算比例范围，用于检测刻度是否挤在一起
  const minRatio = Math.min(...rawRatios)
  const maxRatio = Math.max(...rawRatios)
  // 内容不足一屏或比例过于集中时改用均匀分布，避免刻度重叠
  const useEvenSpacing = maxScroll < 24 || (entries.length > 1 && maxRatio - minRatio < 0.02)
  // 新位置表
  const nextPositions: Record<string, { top: number; targetRatio: number }> = {}
  // 逐条写入位置
  entries.forEach((entry, index) => {
    // 均匀分布或真实滚动比例
    const ratio = useEvenSpacing && entries.length > 1 ? index / (entries.length - 1) : rawRatios[index] ?? 0
    // 轨道上下各留 4% 安全边距，防止卡片被裁切
    nextPositions[entry.key] = { top: 4 + ratio * 92, targetRatio: ratio }
  })
  // 更新位置表
  locatorPositions.value = nextPositions
  // 同步当前高亮项
  updateActiveLocator()
}

/** 根据滚动位置更新当前高亮的提问刻度。 */
function updateActiveLocator(): void {
  // 取滚动容器
  const scrollEl = scrollRef.value
  // 取定位条目
  const entries = locatorEntries.value
  // 没有容器或条目直接返回
  if (!scrollEl || entries.length === 0) return
  // 最大可滚动距离
  const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight)
  // 当前滚动进度
  const ratio = maxScroll > 4 ? scrollEl.scrollTop / maxScroll : 0
  // 默认高亮第一条
  let currentIndex = entries[0].messageIndex
  // 找到最后一个已经滚过（含容差）的提问
  for (const entry of entries) {
    // 读取刻度对应滚动进度
    const targetRatio = locatorPositions.value[entry.key]?.targetRatio
    // 已滚过则更新当前项
    if (targetRatio !== undefined && targetRatio <= ratio + 0.03) currentIndex = entry.messageIndex
  }
  // 写入高亮下标
  activeLocatorIndex.value = currentIndex
}

/** 滚动事件节流：约一帧只更新一次当前高亮。 */
function scheduleLocatorScroll(): void {
  // 已有待执行定时器则复用
  if (locatorScrollTimer) return
  // 约一帧后更新高亮
  locatorScrollTimer = setTimeout(() => {
    // 清空句柄
    locatorScrollTimer = null
    // 高亮当前提问
    updateActiveLocator()
  }, 16)
}

/** 阶段 38：按当前滚动位置更新「回到底部」悬浮按钮显隐：有消息且距底部超过阈值才显示。 */
function updateScrollToBottomVisible(): void {
  // 取滚动容器
  const el = scrollRef.value
  // 容器未挂载或当前无消息时隐藏按钮
  if (!el || messages.value.length === 0) {
    showScrollToBottom.value = false
    return
  }
  // 计算当前距底部像素数
  const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight
  // 超过阈值说明用户已经上滑较远，显示悬浮按钮
  showScrollToBottom.value = distanceToBottom > SCROLL_TO_BOTTOM_THRESHOLD_PX
}

/** 阶段 38：聊天滚动区滚动事件：节流更新提问定位高亮，并实时同步「回到底部」按钮显隐。 */
function onChatScroll(): void {
  // 保留原有的提问定位高亮节流更新
  scheduleLocatorScroll()
  // 同步回到底部按钮显隐
  updateScrollToBottomVisible()
}

/** 离开刻度时清除对应悬停卡片，避免误清其它刻度状态。 */
function clearLocatorHover(key: string): void {
  // 只有当前悬停项匹配时才清空
  if (hoverLocatorKey.value === key) hoverLocatorKey.value = ''
}

/** 点击定位刻度：平滑滚动到对应用户提问消息。 */
function jumpToMessage(messageIndex: number): void {
  // 取滚动容器
  const scrollEl = scrollRef.value
  // 无容器直接返回
  if (!scrollEl) return
  // 查找目标消息元素
  const targetEl = scrollEl.querySelector<HTMLElement>(`[data-locator-index="${messageIndex}"]`)
  // 找不到目标不滚动
  if (!targetEl) return
  // 计算目标滚动位置：让消息停在视口上方约 12% 处
  const scrollRect = scrollEl.getBoundingClientRect()
  const rect = targetEl.getBoundingClientRect()
  const top = scrollEl.scrollTop + rect.top - scrollRect.top - Math.round(scrollEl.clientHeight * 0.12)
  // 直接设置滚动位置：立即跳转，避免窗口被遮挡时平滑滚动动画被节流卡在半途
  scrollEl.scrollTop = Math.max(0, top)
  // 立即按新滚动位置更新高亮
  updateActiveLocator()
  // 兜底高亮点击的提问，防止布局尚未稳定时算到相邻项
  activeLocatorIndex.value = messageIndex
}

// 监听定位条目数量与锚点变化：新消息到达后下一帧重测刻度
watch(
  () => [locatorEntries.value.length, locatorEntries.value.map((entry) => entry.key).join('|')] as const,
  () => {
    // 清空悬停，避免指向已消失的条目
    hoverLocatorKey.value = ''
    // 等消息 DOM 更新后重测
    void nextTick(() => scheduleLocatorMeasure())
  }
)

// 切换会话时清空悬停与高亮，并等新消息渲染后重测
watch(activeKey, () => {
  // 清空悬停项
  hoverLocatorKey.value = ''
  // 重置高亮
  activeLocatorIndex.value = -1
  // 下一帧重测
  void nextTick(() => {
    // 重测提问定位刻度
    scheduleLocatorMeasure()
    // 阶段 38：切到正在流式生成的会话时，重新挂载的 DOM 需要补渲染 Mermaid 图表
    void renderMermaidIn(threadRef.value)
    // 同步「回到底部」按钮显隐（不同会话滚动位置不同）
    updateScrollToBottomVisible()
  })
  // 阶段 65：切到某个会话且用户此刻确实看得到它时，清除该会话的未读红点
  markViewedConversationRead()
})

// 监听绑定到对话流的重新挂载：高度变化时持续重测刻度
watch(threadRef, (el, oldEl) => {
  // 旧元素存在时断开旧观察器
  if (oldEl && threadResizeObserver) {
    // 断开观察
    threadResizeObserver.disconnect()
    // 清空引用
    threadResizeObserver = null
  }
  // 新元素不存在或环境不支持时结束
  if (!el || typeof ResizeObserver === 'undefined') return
  // 创建观察器，消息流式增长时重测刻度
  threadResizeObserver = new ResizeObserver(() => scheduleLocatorMeasure())
  // 观察对话流元素
  threadResizeObserver.observe(el)
  // 挂载后立即测一次
  scheduleLocatorMeasure()
})

onMounted(() => {
  // 窗口缩放时重测刻度位置
  window.addEventListener('resize', scheduleLocatorMeasure)
  // 首屏挂载完成后立即测量一次，保证已有历史消息直接显示刻度分布
  scheduleLocatorMeasure()
})

onBeforeUnmount(() => {
  // 移除窗口缩放监听
  window.removeEventListener('resize', scheduleLocatorMeasure)
  // 断开消息流高度观察器
  threadResizeObserver?.disconnect()
  // 清空观察器引用
  threadResizeObserver = null
  // 取消未执行的刻度测量定时器
  if (locatorMeasureTimer) clearTimeout(locatorMeasureTimer)
  // 取消未执行的滚动联动定时器
  if (locatorScrollTimer) clearTimeout(locatorScrollTimer)
})
// 最近复制的消息 key，用于短暂显示对勾
const copiedKey = ref('')
// 阶段 40：当前会话各消息的反馈映射（messageId → 反馈视图）
const messageFeedback = ref<Record<string, MessageFeedbackView>>({})
// 阶段 40：正在展开差评原因面板的消息 ID（空串表示未展开）
const feedbackPickerId = ref('')
// 阶段 40：差评草稿（原因 ID 列表 + 备注）
const feedbackDraft = ref<{ reasons: string[]; note: string }>({ reasons: [], note: '' })
// 阶段 40：差评原因选项（直接复用共享契约，避免两处维护）
const feedbackReasons = AGENT_FEEDBACK_REASONS
// 是否正在拖拽文件到窗口
const isDragging = ref(false)
// 拖拽进入/离开计数，避免子元素触发闪烁
let dragDepth = 0
// 当前会话绑定的智能体：已有会话看会话记录，新对话看草稿智能体
const activeAgent = computed(() => {
  // 已有会话：按会话绑定的 agentId 查找
  if (convStore.currentId) return agentsStore.byId.get(convStore.current?.agentId || '') ?? null
  // 新对话：按草稿智能体 ID 查找
  return agentsStore.byId.get(convStore.pendingAgentId) ?? null
})
// 阶段 33：当前会话是否由系统自动匹配专家接管（条带显示自动徽标与纠错入口）
const isAutoBound = computed(() => Boolean(convStore.currentId && convStore.current?.agentBindingSource === 'auto'))
// 阶段 33：自动匹配原因（悬停徽标展示，便于用户理解为什么选了这个专家）
const autoBindingReason = computed(() => convStore.current?.agentBindingReason || '')
// 阶段 21N：新对话首轮发送后、stream 返回会话 ID 之前的临时线程引用，保证 start 事件先到也能路由
let pendingDraftThread: ChatThread | null = null
// 流式事件订阅的清理函数
let offAgentEvent: (() => void) | null = null

/** 按服务端会话 ID 查找线程（支持新对话已绑定真实 ID 的草稿线程）。 */
function findThreadByConversationId(conversationId: string): ChatThread | undefined {
  // 先按 Map key 直接命中
  const direct = threadMap.get(conversationId)
  // 命中直接返回
  if (direct) return direct
  // 兼容尚未迁移 key 但已绑定 conversationId 的线程（例如新对话首轮 start 事件先于 send 返回）
  for (const thread of threadMap.values()) {
    // 找到匹配真实会话 ID 的线程
    if (thread.conversationId === conversationId) return thread
  }
  // 没找到返回 undefined
  return undefined
}

/** 把线程绑定到主进程返回的真实会话 ID，并登记映射与运行态。 */
function bindThreadConversation(thread: ChatThread, conversationId: string): void {
  // 空 ID 不处理
  if (!conversationId) return
  // 写入真实会话 ID
  thread.conversationId = conversationId
  // 真实 ID 直接映射到同一个响应式线程对象，事件和后续切换都命中它
  if (!threadMap.has(conversationId)) threadMap.set(conversationId, thread)
  // 若该线程正在生成，立即让侧栏对应会话显示旋转状态圈
  if (thread.streaming) runtimeStore.setRunning(conversationId, true)
}

/** 设置线程运行状态，并同步侧栏运行中集合（仅真实会话 ID 可显示侧栏状态圈）。 */
function markThreadStreaming(thread: ChatThread, running: boolean): void {
  // 更新线程自身运行标记（驱动当前会话输入区停止按钮）
  thread.streaming = running
  // 线程已绑定真实会话 ID 时同步侧栏运行态
  if (thread.conversationId) runtimeStore.setRunning(thread.conversationId, running)
}
// 阶段 14C：当前会话可续跑检查点的已完成步数；null 表示没有检查点
const checkpointStep = ref<number | null>(null)
// 阶段 21K：当前会话检查点的历史版本摘要列表（最新在前），用于选择从哪一轮恢复
const checkpointVersions = ref<AgentCheckpointVersion[]>([])
// 阶段 21K：当前选中的恢复点版本 ID；null 表示使用最新检查点
const checkpointVersionId = ref<number | null>(null)
// 阶段 21P：可恢复任务只通过侧栏会话标记提示，不再在当前输入区上方弹跨会话「继续执行」条
// 后台运行中的任务由后端 activeStreams + chatRuntime.runningMap 双重过滤，永远不会被标记为未完成任务
// 阶段 20B：本会话后台子 Agent 任务列表（状态条 + 结论摘要）
interface BackgroundRunView {
  runId: string
  agent: string
  task: string
  status: 'running' | 'completed' | 'failed' | 'interrupted'
  result: string
  createdAt: string
}
const backgroundRuns = ref<BackgroundRunView[]>([])
// 后台任务轮询定时器
let backgroundRunsTimer: ReturnType<typeof setInterval> | null = null
// 运行中的后台任务数
const backgroundRunning = computed(() => backgroundRuns.value.filter((item) => item.status === 'running').length)
// 已出终态的后台任务数
const backgroundDone = computed(
  () => backgroundRuns.value.filter((item) => item.status === 'completed' || item.status === 'failed').length
)
// 最新一条已完成结论摘要（截断展示）
const backgroundLatest = computed(() => {
  // 找最新完成的记录
  const done = backgroundRuns.value.find((item) => item.status === 'completed' && item.result)
  // 无结论返回空
  if (!done) return ''
  // 单行摘要
  const text = done.result.replace(/\s+/g, ' ').trim()
  return text.length > 80 ? `${text.slice(0, 80)}…` : text
})
/** 阶段 20B：刷新本会话后台子 Agent 任务列表。 */
async function refreshBackgroundRuns(): Promise<void> {
  // 无当前会话时清空
  if (!convStore.currentId) {
    backgroundRuns.value = []
    return
  }
  try {
    // 查询主进程状态
    const result = await window.api.agent.subagentBackgrounds(convStore.currentId)
    // 成功写入
    backgroundRuns.value = result?.ok ? result.runs : []
  } catch {
    // 查询失败保留旧状态
  }
}
// 阶段 17C：最近一次计划事件的规划审批状态（仅当计划处于 plan 阶段且有未完成项时显示审批栏）
const planApprovalState = computed<{ unfinished: number } | null>(() => {
  // 流式执行中不显示审批栏，避免与运行中事件冲突
  if (streaming.value) return null
  // 从最新消息往前找最近一条带执行链的助手消息
  for (let index = messages.value.length - 1; index >= 0; index -= 1) {
    // 取当前消息执行链
    const events = messages.value[index].runEvents
    // 无执行链跳过
    if (!events || events.length === 0) continue
    // 在该消息内从后往前找最近一次 plan 事件
    for (let eventIndex = events.length - 1; eventIndex >= 0; eventIndex -= 1) {
      // 取事件
      const event = events[eventIndex]
      // 非计划事件跳过
      if (event.type !== 'plan') continue
      // 统计未完成项
      const unfinished = event.items.filter((item) => item.status !== 'completed').length
      // 只有 plan 阶段且仍有未完成项时才需要用户审批
      return event.phase === 'plan' && unfinished > 0 ? { unfinished } : null
    }
    // 该消息只有普通工具调用、没有计划变更时，继续向前找最近一次计划事件
  }
  // 没有任何执行链
  return null
})
// 流式事件订阅的清理函数（旧声明保留说明，实际定义见上方 21N 线程辅助函数处）
// 阶段 21N：切换会话不再等待流结束，后台线程消息与草稿各自保存在线程表

/** 输入框随内容自动增高，最高 200px 后内部滚动（主流 Agent 输入区体验）。 */
function resizeInput(): void {
  // 取输入框元素
  const el = inputRef.value
  // 未挂载时忽略
  if (!el) return
  // 先重置高度以正确获取 scrollHeight
  el.style.height = 'auto'
  // 限制最大高度，避免挤占消息区
  el.style.height = `${Math.min(el.scrollHeight, 200)}px`
  // 超出最大高度时允许内部滚动
  el.style.overflowY = el.scrollHeight > 200 ? 'auto' : 'hidden'
}

/** 阶段 21I：拉取当前账号已启用技能，作为斜杠面板数据源。 */
async function loadSlashSkills(): Promise<void> {
  try {
    // 复用技能管理页 IPC，未登录或失败时返回空数组
    const list = await window.api.skill.list()
    // 斜杠面板只展示已启用技能
    slashSkillsAll.value = list.filter((item) => item.enabled)
  } catch {
    // 读取失败不影响普通聊天
    slashSkillsAll.value = []
  }
}

/** 判断光标前是否处于「/技能名」输入态；是则返回斜杠后的查询词，否则返回 null。 */
function detectSlashQuery(): string | null {
  // 取输入框元素
  const el = inputRef.value
  // 光标位置（未挂载时按文本末尾处理）
  const cursor = el?.selectionStart ?? input.value.length
  // 只分析光标所在行（斜杠指令不跨行）
  const lineBefore = input.value.slice(0, cursor).split('\n').pop() ?? ''
  // 行首或空白后的 /名称片段，名称允许字母数字下划线连字符
  const match = /(?:^|\s)\/([a-z0-9_-]*)$/i.exec(lineBefore)
  // 未命中表示不在斜杠输入态
  if (!match) return null
  // 返回斜杠后的过滤词
  return match[1]
}

/** 输入事件：自适应高度并刷新斜杠面板。 */
function onComposerInput(): void {
  // 原有高度自适应
  resizeInput()
  // 检测斜杠指令态
  const query = detectSlashQuery()
  // 不在指令态则关闭面板
  if (query === null) {
    slashOpen.value = false
    return
  }
  // 从关闭变为打开时静默刷新一次技能列表，覆盖在设置页刚启停技能的变化
  if (!slashOpen.value) void loadSlashSkills()
  // 更新过滤词并重置高亮
  slashQuery.value = query
  slashActiveIndex.value = 0
  slashOpen.value = true
}

/** 面板打开时拦截方向键、Tab 与 Esc；Enter 由 enter 修饰符统一处理。 */
function onSlashKeydown(event: KeyboardEvent): void {
  // 面板关闭时不干预任何按键
  if (!slashOpen.value) return
  // 中文输入法组词期间不拦截，避免影响选词
  if (event.isComposing) return
  // 下一项循环高亮
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    if (slashSkills.value.length === 0) return
    slashActiveIndex.value = (slashActiveIndex.value + 1) % slashSkills.value.length
  } else if (event.key === 'ArrowUp') {
    // 上一项循环高亮
    event.preventDefault()
    if (slashSkills.value.length === 0) return
    slashActiveIndex.value =
      (slashActiveIndex.value - 1 + slashSkills.value.length) % slashSkills.value.length
  } else if (event.key === 'Escape') {
    // Esc 仅关闭面板，不清空已输入文本
    event.preventDefault()
    slashOpen.value = false
  } else if (event.key === 'Tab' && slashSkills.value.length > 0) {
    // Tab 自动补全当前高亮技能
    event.preventDefault()
    const target = slashSkills.value[slashActiveIndex.value]
    if (target) selectSkill(target)
  }
}

/** Enter 处理：面板有高亮技能时补全技能名，否则按原逻辑发送。 */
function onEnterKey(): void {
  // 面板打开且存在高亮项时优先选中技能
  if (slashOpen.value) {
    const target = slashSkills.value[slashActiveIndex.value]
    if (target) {
      selectSkill(target)
      return
    }
    // 无匹配项不拦截发送，避免把用户卡在面板上
    slashOpen.value = false
  }
  // 正常提交（空闲发送普通消息；阶段 22 生成中 Enter 走排队等待下一步注入）
  void submitComposer()
}

/** 阶段 22B：Ctrl+Enter 强行引导——立即打断当前输出并把新指令作为下一轮发送（空闲时等同普通发送）。 */
function onCtrlEnterKey(): void {
  // 强行引导时收起技能面板，避免面板遮挡状态
  if (slashOpen.value) slashOpen.value = false
  // 执行强行引导（空闲时内部会走普通发送）
  void forceSteerCurrent()
}

/** 把当前正在输入的 /query 片段替换为完整技能名并补一个空格。 */
function selectSkill(skill: SkillPackageView): void {
  // 取输入框与光标
  const el = inputRef.value
  const cursor = el?.selectionStart ?? input.value.length
  // 光标前后文本
  const before = input.value.slice(0, cursor)
  const after = input.value.slice(cursor)
  // 定位光标前最后一个「空白?/query」片段
  const slashMatch = /(^|[\s])\/[a-z0-9_-]*$/i.exec(before)
  // 斜杠字符的位置（保留斜杠前的空白）
  const slashIndex = slashMatch ? slashMatch.index + (slashMatch[1] ? slashMatch[1].length : 0) : cursor
  // 替换为完整技能调用并补空格
  const inserted = `/${skill.name} `
  input.value = input.value.slice(0, slashIndex) + inserted + after
  // 关闭面板并清空过滤词
  slashOpen.value = false
  slashQuery.value = ''
  // 计算新光标位置
  const nextCursor = slashIndex + inserted.length
  nextTick(() => {
    // 聚焦并把光标移到补全文本之后，便于继续输入需求
    if (el) {
      el.focus()
      el.setSelectionRange(nextCursor, nextCursor)
    }
    // 文本变长后同步高度
    resizeInput()
  })
}

/** 关闭斜杠面板（发送完成、切换会话时调用）。 */
function closeSlashMenu(): void {
  slashOpen.value = false
  slashQuery.value = ''
}

/** 为待发送的图片附件读取本地预览缩略图（失败静默，仍保留文件 chip）。 */
async function loadPendingPreviews(files: ChatAttachmentInput[]): Promise<void> {
  // 只处理图片
  const images = files.filter((item) => item.kind === 'image' && !pendingPreviews[item.path])
  // 并行读取预览
  await Promise.all(
    images.map(async (item) => {
      try {
        // 登录后主进程读取图片并返回 dataURL
        const result = await window.api.attachments.previewLocal(item.path)
        // 成功写入缓存
        if (result?.ok && result.dataUrl) pendingPreviews[item.path] = result.dataUrl
      } catch {
        // 预览失败不阻塞上传
      }
    })
  )
}

/** 把一批附件加入待发送列表：去重、限制数量并加载图片预览。 */
function addPendingFiles(files: ChatAttachmentInput[], fromDrop = false): void {
  // 清掉旧的错误提示
  attachError.value = ''
  // 已存在的路径集合
  const existingPaths = new Set(pendingAttachments.value.map((item) => item.path))
  // 过滤重复路径
  const fresh = files.filter((item) => !existingPaths.has(item.path))
  // 剩余可添加数量
  const remaining = MAX_PENDING_ATTACHMENTS - pendingAttachments.value.length
  // 超出数量上限提示
  if (fresh.length > remaining) {
    attachError.value = `一次最多添加 ${MAX_PENDING_ATTACHMENTS} 个附件，已忽略超出部分`
  }
  // 实际加入的附件
  const accepted = fresh.slice(0, Math.max(0, remaining))
  // 追加到待发送列表
  pendingAttachments.value.push(...accepted)
  // 读取图片缩略图预览
  void loadPendingPreviews(accepted)
  // 拖拽或选择后把焦点放回输入框
  nextTick(() => {
    // 聚焦输入框
    inputRef.value?.focus()
    // 同步输入框高度
    resizeInput()
  })
  // 拖入但没有有效文件时提示
  if (fromDrop && accepted.length === 0 && files.length === 0) {
    attachError.value = '没有识别到可上传的文件'
  }
}

/** 拖拽进入窗口：只响应带文件的拖拽，用计数避免子元素闪烁。 */
function onDragEnter(event: DragEvent): void {
  // 判断是否拖入文件
  if (!event.dataTransfer?.types?.includes('Files')) return
  // 计数加一
  dragDepth += 1
  // 显示浮层
  isDragging.value = true
}

/** 拖拽悬停：设置复制光标。 */
function onDragOver(event: DragEvent): void {
  // 只处理文件拖拽
  if (!event.dataTransfer?.types?.includes('Files')) return
  // 显示可放置光标
  event.dataTransfer.dropEffect = 'copy'
  // 保持浮层显示
  isDragging.value = true
}

/** 拖拽离开：计数归零时隐藏浮层。 */
function onDragLeave(_event: DragEvent): void {
  // 计数减一（离开时 dataTransfer 可能读不到类型，直接计数更稳）
  dragDepth = Math.max(0, dragDepth - 1)
  // 归零时隐藏浮层
  if (dragDepth === 0) isDragging.value = false
}

/** 松开拖拽：把文件/文件夹的磁盘路径交给主进程识别为附件。 */
async function onDrop(event: DragEvent): Promise<void> {
  // 重置拖拽状态
  dragDepth = 0
  isDragging.value = false
  // 清掉旧错误
  attachError.value = ''
  // 取出拖入的文件对象
  const dropped = Array.from(event.dataTransfer?.files ?? [])
  // 没拖入实际文件（例如拖入纯文本）直接返回
  if (dropped.length === 0) return
  // 通过 preload 的 webUtils 取每个文件的绝对路径
  const paths = dropped.map((file) => window.api.attachments.getPathForFile(file)).filter((p) => p.length > 0)
  // 一个路径都拿不到时提示
  if (paths.length === 0) {
    attachError.value = '无法读取拖入文件的本地路径，请改用 + 号选择文件'
    return
  }
  try {
    // 主进程 stat 识别图片/文件/文件夹（入口校验登录）
    const result = await window.api.attachments.describePaths(paths)
    // 识别失败提示原因
    if (!result?.ok || !result.files) {
      attachError.value = result?.message || '没有可上传的文件'
      return
    }
    // 加入待发送列表
    addPendingFiles(result.files, true)
  } catch (err) {
    // 异常转可读提示
    attachError.value = err instanceof Error ? err.message : '拖拽上传失败'
  }
}

/** 移除一个待发送附件。 */
function removePendingAttachment(index: number): void {
  // 取出被移除附件
  const [removed] = pendingAttachments.value.splice(index, 1)
  // 清理对应的图片预览缓存，避免内存堆积
  if (removed?.kind === 'image') delete pendingPreviews[removed.path]
  // 清掉旧的错误提示
  attachError.value = ''
}

/**
 * 打开系统文件/文件夹选择框并把结果加入待发送列表。
 * @param mode files 多选文件或图片；folder 选择单个文件夹
 */
async function pickAttachments(mode: 'files' | 'folder'): Promise<void> {
  // 先收起加号菜单
  plusOpen.value = false
  // 清掉上一次错误提示
  attachError.value = ''
  // 调用主进程系统对话框（入口会校验登录态）
  const result =
    mode === 'folder' ? await window.api.attachments.pickFolder() : await window.api.attachments.pickFiles()
  // 失败时展示可读原因
  if (!result?.ok) {
    attachError.value = result?.message || '选择附件失败'
    return
  }
  // 用户取消或没有文件直接返回
  if (result.cancelled || !result.files || result.files.length === 0) return
  // 去重、限额、加载预览后加入待发送列表
  addPendingFiles(result.files)
}

/** 输入框粘贴：优先把剪贴板里的图片（截图/复制的图片）变成待发送图片附件，普通文本继续默认粘贴。 */
async function onComposerPaste(event: ClipboardEvent): Promise<void> {
  // 取剪贴板数据对象
  const clipboardData = event.clipboardData
  // 无剪贴板数据时直接放行
  if (!clipboardData) return
  // 剪贴板里的文件列表（截图通常是单个无名 PNG 文件）
  const clipboardFiles = Array.from(clipboardData.files ?? [])
  // 只筛选图片类型文件
  const imageFiles = clipboardFiles.filter((file) => file.type.startsWith('image/'))
  // 文件列表或 items 中只要出现图片就按图片粘贴处理
  const hasImage =
    imageFiles.length > 0 ||
    Array.from(clipboardData.items ?? []).some((item) => item.kind === 'file' && item.type.startsWith('image/'))
  // 纯文本等非图片内容不拦截，保持系统默认粘贴行为
  if (!hasImage) return
  // 阻止图片被插入 textarea 造成空白或异常字符
  event.preventDefault()
  // 清掉上一次附件错误提示
  attachError.value = ''
  try {
    // 复制本地图片文件时优先拿真实磁盘路径，与拖拽上传共用同一条主进程识别链路
    const localPaths = imageFiles
      .map((file) => window.api.attachments.getPathForFile(file))
      .filter((path) => path.length > 0)
    // 有真实路径时交给主进程按登录态识别
    if (localPaths.length > 0) {
      // 调主进程识别图片/文件/文件夹
      const result = await window.api.attachments.describePaths(localPaths)
      // 没有识别出有效文件时给出提示
      if (!result?.ok || !result.files || result.files.length === 0) {
        attachError.value = result?.message || '粘贴的图片无法识别'
        return
      }
      // 去重、限额并加载缩略图
      addPendingFiles(result.files)
      return
    }
    // 截图或网页图片没有磁盘路径，由主进程读取系统剪贴板并保存为临时 PNG
    const pasted = await window.api.attachments.pasteClipboardImage()
    // 主进程返回失败时展示可读原因
    if (!pasted?.ok) {
      attachError.value = pasted?.message || '粘贴图片失败'
      return
    }
    // 剪贴板没有位图时给出提示
    if (pasted.cancelled || !pasted.files || pasted.files.length === 0) {
      attachError.value = '剪贴板中没有可粘贴的图片'
      return
    }
    // 去重、限额并加载缩略图
    addPendingFiles(pasted.files)
  } catch (error) {
    // IPC 异常转可读提示
    attachError.value = error instanceof Error ? error.message : '粘贴图片失败'
  }
}

function scrollToBottom(): void {
  nextTick(() => {
    const el = scrollRef.value
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    // 阶段 38：主动滚到底部后立即隐藏「回到底部」按钮
    showScrollToBottom.value = false
  })
}

/** 阶段 38：点击「回到底部」悬浮按钮：平滑滚动到底部并立即隐藏按钮。 */
function scrollToBottomSmooth(): void {
  // 取滚动容器
  const el = scrollRef.value
  // 容器不存在直接返回
  if (!el) return
  // 平滑滚动到底部
  el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  // 立即隐藏按钮，避免动画期间按钮停留在内容上方
  showScrollToBottom.value = false
}

// 判断字符串是不是合法档位
function isEffort(value: string | null): value is ReasoningEffort {
  // 四档之一才合法
  return value === 'low' || value === 'medium' || value === 'high' || value === 'max'
}

// 读取某个模型当前的推理强度，没有记录就用模型默认，再不行用中档
function readEffort(profileId: string): ReasoningEffort {
  // 按当前账号作用域读 localStorage 记录，避免串到别的账号
  const saved = readAccountPref(`effort-${profileId}`)
  // 合法就直接用
  if (isEffort(saved)) return saved
  // 否则用模型配置的默认档位
  const model = models.value.find((item) => item.id === profileId)
  // 有默认档位就用，没有回退中档
  return model?.defaultReasoningEffort ?? 'medium'
}

// 用户响应权限确认弹窗：允许一次 / 始终允许 / 拒绝
async function respondPermission(decision: 'allow_once' | 'always' | 'deny'): Promise<void> {
  // 取当前请求
  const req = pendingPermission.value
  // 没有请求直接返回
  if (!req) return
  // 选择「始终允许」属于持久授权，先弹出风险说明并等待二次确认
  if (decision === 'always') {
    // 区分工作区越界授权与普通工具永久放行两种风险说明
    const isWorkspace = req.kind === 'workspace'
    // 弹出确认弹窗：默认焦点在取消，取消后保留权限弹窗让用户改选允许一次或拒绝
    const confirmed = await askConfirm({
      // 标题点明这是持久授权
      title: isWorkspace ? '始终允许访问工作区外路径？' : '始终允许此工具？',
      // 说明确认后的长期影响与目标对象
      message: isWorkspace
        ? `确认后，本次会话将不再询问访问「${req.targetPath || req.toolName}」的权限，智能体可以读写工作区外的文件或目录。`
        : `确认后会写入一条「始终允许」规则，之后调用「${req.toolName}」将跳过确认弹窗，直到你在设置页的权限规则中手动删除该规则。`,
      // 确认按钮文案明确表达后果
      confirmText: '仍要始终允许',
      // 取消按钮文案
      cancelText: '取消',
      // 使用红色危险按钮和橙色警示图标
      danger: true
    })
    // 用户取消或等待期间弹窗已被替换时直接返回，不发送授权结论
    if (!confirmed || pendingPermission.value?.callId !== req.callId) return
  }
  // 先关闭弹窗，避免重复点击；后续状态由 tool_result 事件更新
  pendingPermission.value = null
  // 回传主进程三态结论
  await window.api.agent.respondPermission({ callId: req.callId, decision })
}

/** 阶段 21P：刷新当前账号已暂停（非运行中）的可恢复任务，写入共享运行态仓库供侧栏标记。 */
async function loadRecoverableCheckpoints(): Promise<void> {
  // 复用与侧栏共享的仓库方法：后端已过滤运行中的任务，前端再按本地运行态兜底过滤
  await runtimeStore.refreshRecoverable()
}

/** 阶段 17C：从某条消息创建分支副本（复制截止该条的消息、附件与待办快照），并给出明确反馈。 */
async function forkFromMessage(message: ChatMessage): Promise<void> {
  // 流式中或没有当前会话或消息未落库时不允许分叉
  if (streaming.value || !convStore.currentId || !message.id) return
  try {
    // 调用会话仓库分叉（内部刷新列表并打开分支）
    const result = await convStore.fork(convStore.currentId, message.id)
    // 失败时用全局通知提示，避免把错误伪造成一条助手消息
    if (!result.ok) {
      // 展示可读失败原因
      notices.error(result.message || '创建分支会话失败，请稍后重试')
      // 结束
      return
    }
    // 成功后说明当前已切到独立分支副本
    notices.success('已从这条消息创建分支副本；当前分支与原会话独立继续，历史消息不会被改写')
    // 刷新可恢复任务列表
    void loadRecoverableCheckpoints()
  } catch (error) {
    // 异常转可读通知
    notices.error(error instanceof Error ? error.message : '创建分支会话失败，请稍后重试')
  }
}

/** 阶段 17C：计划审批或重新规划，自动发送指令并切换对应工作模式。 */
async function sendPlanAction(kind: 'approve' | 'replan'): Promise<void> {
  // 流式中或没有当前会话时不执行
  if (streaming.value || !convStore.currentId) return
  // 批准后切换为执行模式，重规划切回规划模式（主进程也会做同样强制）
  agentMode.value = kind === 'approve' ? 'craft' : 'plan'
  // 发送对应指令，由主进程完成待办阶段切换与完成度校验
  await send(
    kind === 'approve'
      ? {
          text: '已批准计划，请立即开始执行，并按要求更新每一步待办状态与完成说明。',
          approvePlan: true
        }
      : {
          text: '请基于当前进展和已有结果重新规划剩余步骤，把新的计划展示给我确认。',
          replan: true
        }
  )
}

/** 阶段 21N：按会话 ID 和所在线程的线程 key 判断当前是否仍在查看该会话。 */
function isActiveThread(thread: ChatThread): boolean {
  // 直接比较响应式线程对象引用
  return activeThread.value === thread
}

/** 阶段 65：判断窗口此刻是否可见且获得焦点（最小化、隐藏或切到其他应用时视为用户没在看）。 */
function isWindowVisiblyFocused(): boolean {
  // 非浏览器环境（测试 / SSR）不拦截，默认按可见处理
  if (typeof document === 'undefined') return true
  // 页面可见且窗口有焦点，才说明用户正看着屏幕
  return document.visibilityState === 'visible' && document.hasFocus()
}

/** 阶段 65：判断用户此刻是否真正看着某个会话线程（聊天页激活 + 窗口可见有焦点 + 当前选中该会话）。 */
function isViewingThread(thread: ChatThread): boolean {
  // 绑定的会话 ID（新对话首轮落库前为空串）
  const conversationId = thread.conversationId
  // 三个条件同时满足才算已看到，否则后台完成需要保留未读红点
  return chatPageActive.value && isWindowVisiblyFocused() && Boolean(conversationId) && convStore.currentId === conversationId
}

/** 阶段 65：用户正看着当前选中会话时清除它的未读红点（切换会话、切回聊天页、窗口重新聚焦时调用）。 */
function markViewedConversationRead(): void {
  // 聊天页未激活或窗口不可见 / 未聚焦时不算看到，保留红点
  if (!chatPageActive.value || !isWindowVisiblyFocused()) return
  // 当前选中的真实会话 ID（新对话草稿为空串，不会误清）
  const conversationId = convStore.currentId
  // 有会话 ID 才去清除未读红点
  if (conversationId) runtimeStore.markRead(conversationId)
}

/** 查询检查点并回填当前会话提示；只对当前正在查看且未在生成的会话生效。 */
async function loadCheckpoint(conversationId: string): Promise<void> {
  // 没有会话 ID 直接清空提示
  if (!conversationId) {
    checkpointStep.value = null
    // 阶段 21K：同步清空历史版本与选中项
    checkpointVersions.value = []
    checkpointVersionId.value = null
    return
  }
  try {
    // 调主进程查询（内部校验登录与会话归属）
    const result = await window.api.agent.checkpoint(conversationId)
    // 只处理当前仍在查看的会话，避免切换后串提示
    if ((activeThread.value.conversationId || convStore.currentId) !== conversationId) return
    // 阶段 21K：正在对该会话流式续跑时不再回填提示，避免生成期间闪现续跑条
    if (streaming.value) return
    // 有检查点记录步数，否则清空
    checkpointStep.value = result?.ok && result.exists ? Number(result.step ?? 0) : null
    // 阶段 21K：回填历史版本摘要（仅在有检查点时）
    checkpointVersions.value = result?.ok && result.exists ? (result.versions ?? []) : []
    // 选中版本仍存在则保留（续跑失败后重新加载不跳回最新），否则默认选中最新版本
    const keepSelected = checkpointVersions.value.some((item) => item.id === checkpointVersionId.value)
    checkpointVersionId.value = keepSelected ? checkpointVersionId.value : (checkpointVersions.value[0]?.id ?? null)
  } catch {
    // 查询失败不打扰聊天，按无检查点处理
    checkpointStep.value = null
    // 阶段 21K：异常时同步清空版本状态
    checkpointVersions.value = []
    checkpointVersionId.value = null
  }
}

/** 阶段 14C：放弃续跑并清除主进程检查点（阶段 21K：历史版本一并清除）。 */
async function dismissCheckpoint(): Promise<void> {
  // 当前会话 ID
  const conversationId = convStore.currentId
  // 无会话或正在生成不允许操作
  if (!conversationId || streaming.value) return
  try {
    // 调主进程清除
    await window.api.agent.clearCheckpoint(conversationId)
  } catch {
    // 清除失败保留提示，允许稍后重试
    return
  }
  // 清空界面提示
  checkpointStep.value = null
  // 阶段 21K：同步清空历史版本与选中项
  checkpointVersions.value = []
  checkpointVersionId.value = null
  // 阶段 17C：同步刷新可恢复任务列表
  void loadRecoverableCheckpoints()
}

/** 阶段 14C：从检查点继续执行上次中断的任务（阶段 21N：按当前会话线程操作，不影响后台其他会话）。 */
async function resumeFromCheckpoint(): Promise<void> {
  // 取当前展示的线程
  const thread = activeThread.value
  // 当前线程正在生成或没有真实会话 ID 时不允许续跑
  if (thread.streaming || !thread.conversationId) return
  // 取当前会话 ID
  const conversationId = thread.conversationId
  // 生效模型：智能体绑定模型优先，其次账号当前选择
  const profileId = activeAgent.value?.profileId || readAccountPref('active-model') || ''
  // 没有模型时提示
  if (!profileId) {
    // 阶段 34：提示消息也记录创建时间，保证消息底部能显示时间
    thread.messages.push({ role: 'assistant', content: '请先在输入框右下角选择一个模型。', createdAt: new Date().toISOString() })
    if (isActiveThread(thread)) scrollToBottom()
    return
  }
  // 读取推理强度
  const effort = readEffort(profileId)
  // 阶段 21K：把选中的历史恢复点版本 ID 传给主进程；未选或版本已失效时不传（主进程用最新检查点）
  const resumeCheckpointId =
    checkpointVersionId.value !== null && checkpointVersions.value.some((item) => item.id === checkpointVersionId.value)
      ? checkpointVersionId.value
      : undefined
  // 把已有文本历史传给主进程（主进程续跑时不会重复落库用户消息，真正上下文来自检查点）
  const history = thread.messages
    .filter((item) => item.role === 'user' || item.role === 'assistant')
    .map((item) => ({ role: item.role as 'user' | 'assistant', content: item.content }))
  // 追加一条空的助手消息承接续跑输出
  thread.messages.push({
    role: 'assistant',
    content: '',
    runEvents: [],
    runStatus: 'running',
    runStartedAt: new Date().toISOString()
  })
  // 标记该会话正在生成并同步侧栏运行态
  markThreadStreaming(thread, true)
  // 仅在当前正在查看该会话时滚动到底
  if (isActiveThread(thread)) scrollToBottom()
  try {
    // 发起续跑请求
    const result = await window.api.agent.stream({
      profileId,
      effort,
      messages: history,
      conversationId,
      permissionMode: permissionMode.value,
      mode: agentMode.value,
      resumeFromCheckpoint: true,
      // 阶段 21K：指定从哪个历史版本恢复；undefined 表示最新检查点
      resumeCheckpointId
    })
    // 成功受理后隐藏续跑提示（若再次中断会重新出现）
    if (result.ok) {
      checkpointStep.value = null
      // 阶段 21K：同步清空历史版本与选中项
      checkpointVersions.value = []
      checkpointVersionId.value = null
    } else {
      // 受理失败：在线程最后一条助手占位消息里展示原因
      const last = thread.messages[thread.messages.length - 1]
      if (last && last.role === 'assistant') {
        last.content = `[调用失败] ${result.message ?? '续跑失败'}`
        last.runStatus = 'error'
      }
      // 收尾该线程运行态
      finishThreadRun(thread)
    }
  } catch (error) {
    // 调用异常同样回退状态
    const last = thread.messages[thread.messages.length - 1]
    if (last && last.role === 'assistant') {
      last.content = `[调用失败] ${error instanceof Error ? error.message : '续跑失败'}`
      last.runStatus = 'error'
    }
    // 收尾该线程运行态
    finishThreadRun(thread)
  }
}

// 按会话 ID 加载消息与执行记录到指定线程；线程在后台加载时不再清空当前界面
async function loadConversationMessages(id: string, thread: ChatThread): Promise<void> {
  // 没有会话 ID 时清空该线程消息与检查点
  if (!id) {
    thread.messages.splice(0, thread.messages.length)
    // 仅当前查看该线程时清空检查点提示
    if (isActiveThread(thread)) {
      checkpointStep.value = null
      // 阶段 21K：同步清空历史版本与选中项
      checkpointVersions.value = []
      checkpointVersionId.value = null
    }
    return
  }
  // 读取该会话消息（主进程校验会话归属，并返回执行记录）
  const result = await window.api.localdb.getMessages({ conversationId: id })
  // 失败不覆盖视图
  if (!result?.ok) return
  // 加载期间该会话已经进入流式生成（例如用户已发新消息）时不覆盖实时消息
  if (thread.streaming) return
  // messageId -> 运行记录，用于把执行链挂到对应助手消息
  const runMap = new Map((result.runs ?? []).map((run) => [run.messageId, run]))
  // 回填历史消息与执行链到该线程（保留响应式数组引用，原地替换）
  const loadedMessages: ChatMessage[] = result.messages.map((item) => {
    // 取对应运行记录
    const run = runMap.get(item.id)
    // 统一带回附件列表（无附件为空数组，模板按长度判断）
    const base = {
      role: item.role,
      content: item.content,
      id: item.id,
      // 阶段 34：保留落库创建时间，用于用户消息时间与无执行链助手消息的完成时间展示
      createdAt: item.createdAt,
      attachments: item.attachments ?? []
    }
    // 无运行记录时保持普通消息
    if (!run) return base as ChatMessage
    // 异常退出遗留的 running 状态按已中止展示
    const status: AgentRunStatusKind = run.status === 'running' ? 'aborted' : run.status
    return {
      ...base,
      runEvents: run.events,
      runStatus: status,
      runStartedAt: run.startedAt,
      runDurationMs: run.durationMs
    } as ChatMessage
  })
  // 产物存在性修复：渲染历史消息前先校验产物文件是否仍存在，已删除的 env.txt 等临时文件不再闪出卡片
  await refreshExistingArtifacts(id, loadedMessages)
  // 校验期间该会话进入流式生成时不覆盖实时消息
  if (thread.streaming) return
  // 原地替换该线程消息，后台线程加载完成不会影响当前展示的另一个会话
  thread.messages.splice(0, thread.messages.length, ...loadedMessages)
  // 仅当前仍查看该线程时刷新检查点、滚动与图片预览
  if (!isActiveThread(thread)) return
  // 同步查询是否存在可续跑检查点
  void loadCheckpoint(id)
  // 滚动到底部
  scrollToBottom()
  // 读取当前会话内已落库图片的缩略图预览
  void loadMessageImages(id, thread.messages)
  // 阶段 38：等历史消息渲染进 DOM 后再懒渲染其中的 Mermaid 图表，并同步回到底部按钮
  void nextTick(() => {
    // 渲染正文中的 Mermaid 图表块（幂等，已渲染的不会重复）
    void renderMermaidIn(threadRef.value)
    // 重新计算回到底部按钮显隐
    updateScrollToBottomVisible()
  })
}

/** 当前用于图片预览键值的会话 ID（优先当前线程真实 ID，其次侧栏当前会话 ID）。 */
function previewConversationId(): string {
  // 优先当前打开会话的真实 ID，其次当前线程已绑定的会话 ID
  return activeThread.value.conversationId || convStore.currentId || ''
}

/** 取某个消息附件的缩略图 dataURL（未加载完成返回空串）。 */
function imageUrlFor(a: DisplayAttachment): string {
  // 乐观展示阶段优先使用本地缩略图，发送瞬间即可看到图片而不是文件名
  if (a.localPreview) return a.localPreview
  // 没有落盘路径且没有本地预览时无法读取
  if (!a.relativePath) return ''
  // 按 会话ID:相对路径 取缓存
  return imageUrls[`${previewConversationId()}:${a.relativePath}`] ?? ''
}

/** 返回可以显示缩略图网格的图片附件。 */
function thumbAttachments(list?: DisplayAttachment[]): DisplayAttachment[] {
  // 过滤图片且缩略图已加载完成的附件
  return (list ?? []).filter((item) => item.kind === 'image' && imageUrlFor(item) !== '')
}

/** 返回按文件卡片展示的附件（非图片，或暂时没有缩略图的图片）。 */
function fileAttachments(list?: DisplayAttachment[]): DisplayAttachment[] {
  // 排除已经用缩略图展示的图片
  return (list ?? []).filter((item) => !(item.kind === 'image' && imageUrlFor(item) !== ''))
}

/** 读取会话内全部图片附件的缩略图（登录由主进程校验，按工作区相对路径读取）。 */
async function loadMessageImages(conversationId: string, messageList: ChatMessage[]): Promise<void> {
  // 没有会话 ID 不加载
  if (!conversationId) return
  // 收集所有需要加载的图片附件
  const pending: DisplayAttachment[] = []
  // 阶段 19D：收集助手消息产物图片，用产物读取接口加载缩略图
  const artifactImages: MessageArtifactView[] = []
  // 遍历线程消息（不依赖全局当前 messages，后台线程也能安全加载）
  for (const message of messageList) {
    // 只看用户消息附件
    for (const attachment of message.attachments ?? []) {
      // 图片且有相对路径
      if (attachment.kind === 'image' && attachment.relativePath) {
        // 已缓存的不重复读取
        if (!imageUrls[`${conversationId}:${attachment.relativePath}`]) pending.push(attachment)
      }
    }
    // 助手消息产物图片（产物存在性修复：按所属会话的真实文件集合过滤，后台线程也不会误用当前会话缓存）
    for (const ref of messageArtifacts(message, conversationId)) {
      // 图片且未缓存
      if (ref.kind === 'image' && !imageUrls[`${conversationId}:${ref.relativePath}`]) {
        artifactImages.push(ref)
      }
    }
  }
  // 并行读取：用户附件图片走 previewMessage，产物图片走 artifacts.read
  await Promise.all([
    ...pending.map(async (attachment) => {
      try {
        // 主进程校验会话归属与工作区边界后返回 dataURL
        const result = await window.api.attachments.previewMessage({
          conversationId,
          relativePath: attachment.relativePath || ''
        })
        // 读取成功写入缓存
        if (result?.ok && result.dataUrl) {
          imageUrls[`${conversationId}:${attachment.relativePath}`] = result.dataUrl
        }
      } catch {
        // 单张加载失败保持文件卡片展示
      }
    }),
    // 产物图片用产物读取接口加载缩略图
    ...artifactImages.map((ref) => loadArtifactImage(conversationId, ref))
  ])
}

/** 点击会话内图片：打开大图预览并可左右切换同一条消息里的其他图片。 */
function openMessageImages(all: DisplayAttachment[], clicked: DisplayAttachment): void {
  // 只把已加载缩略图的图片纳入切换列表
  const items = all
    .filter((item) => item.kind === 'image' && imageUrlFor(item) !== '')
    .map((item) => ({ src: imageUrlFor(item), name: item.name }))
  // 找到点击图片的下标
  const index = items.findIndex((item) => item.src === imageUrlFor(clicked) && item.name === clicked.name)
  // 列表为空不打开
  if (items.length === 0) return
  // 写入列表与下标
  lightboxItems.value = items
  lightboxIndex.value = Math.max(0, index)
}

/** 点击待发送图片：打开大图预览并可切换本轮其他待发送图片。 */
function openPendingImage(clicked: ChatAttachmentInput): void {
  // 只纳入已有预览的待发送图片
  const list = pendingAttachments.value.filter((item) => item.kind === 'image' && pendingPreviews[item.path])
  // 构造预览项
  const items = list.map((item) => ({ src: pendingPreviews[item.path], name: item.name }))
  // 下标按路径匹配
  const index = list.findIndex((item) => item.path === clicked.path)
  // 为空不打开
  if (items.length === 0) return
  // 写入列表与下标
  lightboxItems.value = items
  lightboxIndex.value = Math.max(0, index)
}

/** 关闭大图预览。 */
function closeLightbox(): void {
  // 清空列表
  lightboxItems.value = []
  // 下标归零
  lightboxIndex.value = 0
}

/** 阶段 21R：判断助手消息是否处于「已发送但尚未收到任何运行事件」的准备阶段。 */
function isPreparingAssistant(message: ChatMessage, index: number): boolean {
  // 仅最后一条运行中的助手消息显示准备占位，避免历史消息误显示
  return (
    message.role === 'assistant' &&
    message.runStatus === 'running' &&
    index === messages.value.length - 1 &&
    !message.content &&
    (!message.runEvents || message.runEvents.length === 0)
  )
}

/** 从一条助手消息的执行链里聚合产物引用：产物存在性修复 起只保留当前工作区真实存在的文件。 */
function messageArtifacts(message: ChatMessage, conversationId = previewConversationId()): MessageArtifactView[] {
  // 聚合结果
  const items: MessageArtifactView[] = []
  // 遍历执行链事件
  for (const event of message.runEvents ?? []) {
    // 只看 artifact 事件
    if (event.type !== 'artifact') continue
    // 逐项去重追加
    for (const ref of event.items) {
      // 已存在跳过
      if (items.some((it) => it.relativePath === ref.relativePath)) continue
      items.push(ref)
    }
  }
  // 阶段 21O：已有最终保存图片时隐藏 .browser/ 下重复的浏览器观察截图，避免同一张图展示两遍
  const displayItems = filterDisplayArtifacts(items)
  // 产物存在性修复：该会话已完成过存在性校验时，只展示当前仍在工作区里的文件
  const existing = existingArtifactsByConversation[conversationId]
  // 已校验但文件不存在（含被后续命令删除）的卡片直接隐藏；未校验过时保持原有展示
  return existing ? displayItems.filter((ref) => existing[ref.relativePath] === true) : displayItems
}

/** 产物存在性修复：从消息列表的执行链里收集全部去重后的产物相对路径，用于批量存在性校验。 */
function collectMessageArtifactPaths(messageList: ChatMessage[]): string[] {
  // 使用 Set 按出现顺序去重
  const paths = new Set<string>()
  // 遍历全部消息（含后台线程历史）
  for (const message of messageList) {
    // 遍历执行链事件
    for (const event of message.runEvents ?? []) {
      // 只看 artifact 事件
      if (event.type !== 'artifact') continue
      // 收集每个产物路径
      for (const ref of event.items) {
        // 空路径跳过
        if (ref.relativePath) paths.add(ref.relativePath)
      }
    }
  }
  // 返回去重后的路径数组
  return Array.from(paths)
}

/** 产物存在性修复：把流式阶段刚生成的产物立即登记为存在，避免新卡片在请求校验返回前不显示。 */
function markArtifactsExisting(conversationId: string, refs: Array<{ relativePath: string }>): void {
  // 无会话 ID 或无产物直接结束
  if (!conversationId || refs.length === 0) return
  // 取该会话当前已确认存在的路径集合，没有则新建
  const current = existingArtifactsByConversation[conversationId] ?? {}
  // 是否有新增路径，用于触发响应式更新
  let changed = false
  // 逐项确认存在（主进程已在生成该事件前成功写入文件）
  for (const ref of refs) {
    // 空路径或已登记跳过
    if (!ref.relativePath || current[ref.relativePath]) continue
    // 登记该路径存在
    current[ref.relativePath] = true
    // 标记集合发生变化
    changed = true
  }
  // 有变化时写回响应式映射，模板重新计算产物卡片
  if (changed) existingArtifactsByConversation[conversationId] = current
}

/** 产物存在性修复：批量向主进程校验产物文件是否仍存在，并用最新结果替换该会话的存在集合。 */
async function refreshExistingArtifacts(conversationId: string, messageList: ChatMessage[]): Promise<void> {
  // 无会话 ID 时没有工作区可查
  if (!conversationId) return
  // 生成本次校验序号，晚于后续请求返回时丢弃旧结果
  const requestSeq = (artifactExistenceSeq.get(conversationId) ?? 0) + 1
  // 登记最新请求序号
  artifactExistenceSeq.set(conversationId, requestSeq)
  // 收集消息里的全部候选产物路径
  const allPaths = collectMessageArtifactPaths(messageList)
  // 本次校验确认存在的路径集合
  const nextExisting: Record<string, true> = {}
  // 按共享上限分片请求，避免超过主进程单次查询上限
  try {
    // 逐片查询
    for (let offset = 0; offset < allPaths.length; offset += ARTIFACT_EXISTENCE_QUERY_LIMIT) {
      // 当前分片路径
      const chunk = allPaths.slice(offset, offset + ARTIFACT_EXISTENCE_QUERY_LIMIT)
      // 主进程校验登录态、会话归属与文件真实存在性
      const result = await window.api.artifacts.existing(conversationId, chunk)
      // 查询失败时保留旧集合，避免网络/IPC 抖动把有效产物误隐藏
      if (!result?.ok) return
      // 合并本片确认存在的路径
      for (const relativePath of result.paths ?? []) {
        // 空路径忽略
        if (relativePath) nextExisting[relativePath] = true
      }
      // 若等待期间已有更新的校验请求，本次结果作废
      if (artifactExistenceSeq.get(conversationId) !== requestSeq) return
    }
  } catch {
    // 异常时保留旧集合，不误隐藏全部产物
    return
  }
  // 请求期间已有更新的校验请求，放弃旧结果
  if (artifactExistenceSeq.get(conversationId) !== requestSeq) return
  // 用最新存在集替换，已删除文件对应的卡片会自动隐藏
  existingArtifactsByConversation[conversationId] = nextExisting
}

/** 图片类产物（已加载缩略图的才纳入缩略图网格）。 */
function imageArtifacts(message: ChatMessage): MessageArtifactView[] {
  // 过滤图片且缩略图已加载完成的产物
  return messageArtifacts(message).filter((ref) => ref.kind === 'image' && artifactImageUrl(ref) !== '')
}

/** 非图片产物（或暂无缩略图的图片），按文件卡片展示。 */
function fileArtifacts(message: ChatMessage): MessageArtifactView[] {
  // 排除已经用缩略图展示的图片产物
  return messageArtifacts(message).filter((ref) => !(ref.kind === 'image' && artifactImageUrl(ref) !== ''))
}

/** 取某个产物图片的缩略图 dataURL（未加载完成返回空串）。 */
function artifactImageUrl(ref: MessageArtifactView): string {
  // 按 会话ID:相对路径 取缓存
  return imageUrls[`${previewConversationId()}:${ref.relativePath}`] ?? ''
}

/** 加载单个产物图片的缩略图（复用产物读取接口，失败静默）。 */
async function loadArtifactImage(conversationId: string, ref: MessageArtifactView): Promise<void> {
  // 缓存 key
  const key = `${conversationId}:${ref.relativePath}`
  // 已缓存跳过
  if (imageUrls[key]) return
  try {
    // 复用产物工作台同一读取接口，返回图片 dataURL
    const result = await window.api.artifacts.read(conversationId, ref.relativePath)
    // 读取成功且为图片写入缓存
    if (result?.ok && result.previewKind === 'image' && result.dataUrl) {
      imageUrls[key] = result.dataUrl
    }
  } catch {
    // 加载失败保持文件卡片展示
  }
}

/** 点击产物图片：打开大图预览并可切换同一条消息里的其他图片产物。 */
function openArtifactImages(all: MessageArtifactView[], clicked: MessageArtifactView): void {
  // 只把已加载缩略图的图片纳入切换列表
  const items = all
    .filter((ref) => ref.kind === 'image' && artifactImageUrl(ref) !== '')
    .map((ref) => ({ src: artifactImageUrl(ref), name: ref.name }))
  // 找到点击图片下标
  const index = items.findIndex((item) => item.src === artifactImageUrl(clicked) && item.name === clicked.name)
  // 列表为空不打开
  if (items.length === 0) return
  // 写入列表与下标
  lightboxItems.value = items
  lightboxIndex.value = Math.max(0, index)
}

/** 阶段 23 体验修复：点击文本/HTML/PDF 等产物默认直接在右侧工作台全高打开，不再弹出矮窗口；其他类型在系统中定位。 */
async function openArtifact(ref: MessageArtifactView): Promise<void> {
  // 取当前会话 ID
  const conversationId = previewConversationId()
  // 无会话忽略
  if (!conversationId) return
  // 其他二进制直接在文件管理器中定位
  if (ref.kind === 'other') {
    // 调主进程定位文件
    await window.api.artifacts.reveal(conversationId, ref.relativePath)
    // 结束
    return
  }
  // 文本 / Markdown / HTML / Office / PDF 等可预览类型统一交给右侧工作台产物页
  workbenchStore.focusArtifact(conversationId, ref.relativePath)
}

/** 阶段 34：判断两个时间是否落在本地同一自然日（消息时间展示规则用）。 */
function isSameLocalDay(a: Date, b: Date): boolean {
  // 同时比较年、月、日
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

/** 阶段 34：数字两位补零。 */
function pad2(value: number): string {
  // 不足两位前补 0
  return String(value).padStart(2, '0')
}

/** 阶段 34：格式化消息时间——当天显示时分，同年跨天显示月日时分，跨年显示完整日期（对齐主流对话）。 */
function formatMessageTime(iso?: string): string {
  // 空值不展示
  if (!iso) return ''
  // 解析时间
  const date = new Date(iso)
  // 非法时间不展示
  if (Number.isNaN(date.getTime())) return ''
  // 当前时间用于判断是否同一天
  const now = new Date()
  // 时分文本
  const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  // 当天只显示时分
  if (isSameLocalDay(date, now)) return hm
  // 跨年显示完整年月日
  if (date.getFullYear() !== now.getFullYear()) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hm}`
  }
  // 同年跨天显示月日时分
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hm}`
}

/** 阶段 34：格式化完整日期时间（悬停提示用，精确到秒）。 */
function formatFullDateTime(iso?: string): string {
  // 空值不展示
  if (!iso) return ''
  // 解析时间
  const date = new Date(iso)
  // 非法时间不展示
  if (Number.isNaN(date.getTime())) return ''
  // 拼接完整年月日与时分秒
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

/** 阶段 35：格式化本轮真实费用金额（如 $0.0021、<$0.0001）。 */
function formatCostAmount(amount: number, currency: string): string {
  // 非法或非正数不展示
  if (!Number.isFinite(amount) || amount <= 0) return ''
  // 币种符号：人民币 / 美元 / 其他币种直接带代码
  const symbol = currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : `${currency} `
  // 极小金额给出下限提示，避免显示成 0
  if (amount < 0.0001) return `<${symbol}0.0001`
  // 不足 1 元按 4 位小数展示，否则按 2 位小数
  return `${symbol}${amount < 1 ? amount.toFixed(4) : amount.toFixed(2)}`
}

/** 阶段 34：把毫秒耗时格式化为可读文本（悬停提示用）。 */
function formatElapsedMs(ms: number): string {
  // 非法或非正数不展示
  if (!Number.isFinite(ms) || ms <= 0) return ''
  // 不足一秒按毫秒展示
  if (ms < 1000) return `${Math.round(ms)} 毫秒`
  // 换算为秒
  const seconds = ms / 1000
  // 一分钟内保留一位小数
  if (seconds < 60) return `${seconds.toFixed(1)} 秒`
  // 超过一分钟拆分为分与秒
  const minutes = Math.floor(seconds / 60)
  const rest = Math.round(seconds % 60)
  // 拼接分秒文本
  return `${minutes} 分 ${rest} 秒`
}

/** 阶段 41：把每百万 tokens 单价格式化为可读文本（悬停提示用）。 */
function formatPricePerMillion(value: number, currency: string): string {
  // 币种符号：人民币 / 美元 / 其他币种直接带代码
  const symbol = currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : `${currency} `
  // 整数直接展示，小数最多保留 4 位并去掉末尾 0
  const text = Number.isInteger(value) ? String(value) : String(Number(value.toFixed(4)))
  // 拼成「¥2/百万 tokens」格式
  return `${symbol}${text}/百万 tokens`
}

/**
 * 阶段 35：从助手消息的执行链终态事件提取操作行展示元信息。
 * 两种计费展示：能确定真实费用时显示金额；算不出费用时显示 `输入 / 输出 = 合计` token。
 * 实时 done 事件与历史 runEvents 使用同一份字段，避免实时与刷新后展示不一致。
 */
function runMetaOf(m: ChatMessage): {
  hasMeta: boolean
  costText: string
  tokenText: string
  modelName: string
  timeText: string
  title: string
} {
  // 真实费用文本（如 $0.0021）
  let costText = ''
  // 阶段 41：自有 Key / 中转站按模型单价估算的参考费用（只在悬停提示展示，不改主展示行）
  let estimatedCost: EstimatedTokenCost | null = null
  // token 明细文本（如 987 / 36 = 1023）
  let tokenText = ''
  // 模型名
  let modelName = ''
  // 计费来源：cloud-gateway 云栖官方网关 / byok 自有 Key 或本地模型
  let billingSource: 'cloud-gateway' | 'byok' | '' = ''
  // 完成时间：无执行链的普通助手消息回退到消息落库时间
  let finishedIso = m.createdAt || ''
  // 输入 token 明细
  let promptTokens = 0
  // 输出 token 明细
  let completionTokens = 0
  // 合计 token
  let totalTokens = 0
  // 事件列表
  const events = m.runEvents || []
  // 倒序找最近一次终态事件（done / error）
  for (let index = events.length - 1; index >= 0; index -= 1) {
    // 当前事件
    const evt = events[index]
    // 只关心终态事件
    if (evt.type !== 'done' && evt.type !== 'error') continue
    // 记录模型名
    if (evt.modelName) modelName = evt.modelName
    // 记录完成时刻
    if (evt.finishedAt) finishedIso = evt.finishedAt
    // done 事件携带 token 用量与计费信息
    if (evt.type === 'done') {
      // 计费来源
      if (evt.billing) billingSource = evt.billing.source
      // 用量明细
      if (evt.usage) {
        // 输入 token
        promptTokens = Math.max(0, Math.round(Number(evt.usage.promptTokens) || 0))
        // 输出 token
        completionTokens = Math.max(0, Math.round(Number(evt.usage.completionTokens) || 0))
        // 合计 token：优先 totalTokens，否则输入 + 输出
        totalTokens = Math.max(0, Math.round(Number(evt.usage.totalTokens ?? promptTokens + completionTokens) || 0))
      }
      // 金额优先：优先取主进程统一的 billing.cost，其次取 usage 里的真实费用（美元）
      const cost = evt.billing?.cost
      if (cost && Number.isFinite(cost.amount) && cost.amount > 0) {
        // 可算钱：显示实际花费
        costText = formatCostAmount(cost.amount, cost.currency || 'USD')
      } else if (typeof evt.usage?.costUsd === 'number' && evt.usage.costUsd > 0) {
        // 上游 usage 带真实费用（美元）
        costText = formatCostAmount(evt.usage.costUsd, 'USD')
      }
      // 算不出钱时展示 token 明细：输入 / 输出 = 合计
      if (!costText && totalTokens > 0) {
        tokenText = `${promptTokens} / ${completionTokens} = ${totalTokens}`
      }
      // 阶段 41：没有真实费用时取主进程按模型配置单价估算的参考费用（官方网关仍以真实费用为准）
      if (!costText && evt.billing?.estimated) {
        // 记录估算结果供悬停提示使用
        estimatedCost = evt.billing.estimated
      }
    }
    // 只取最新一条终态事件
    break
  }
  // 旧历史记录缺少 finishedAt 时用「开始时间 + 耗时」推导完成时刻
  if (!finishedIso && m.runStartedAt && typeof m.runDurationMs === 'number') {
    // 解析开始时间
    const startedMs = Date.parse(m.runStartedAt)
    // 合法则推导完成时刻
    if (Number.isFinite(startedMs)) finishedIso = new Date(startedMs + m.runDurationMs).toISOString()
  }
  // 展示用的完成时间文本
  const timeText = formatMessageTime(finishedIso)
  // 悬停详情的分段文本
  const detailParts: string[] = []
  // 有真实费用时先说明金额
  if (costText) detailParts.push(`本轮费用 ${costText}`)
  // token 明细固定用「输入tokens / 输出tokens = 总tokens」口径说明
  if (totalTokens > 0) detailParts.push(`输入tokens / 输出tokens = 总tokens：${promptTokens} / ${completionTokens} = ${totalTokens}`)
  // 阶段 41：自有 Key / 中转站没有官方金额，只在悬停提示里给出按配置单价估算的参考费用
  if (!costText && estimatedCost) {
    // 格式化估算金额
    const estimatedText = formatCostAmount(estimatedCost.amount, estimatedCost.currency)
    // 金额有效才追加说明
    if (estimatedText) {
      // 说明估算口径与单价来源，避免误以为是真实账单
      detailParts.push(
        `预估费用约 ${estimatedText}（按设置中的模型单价估算：输入 ${formatPricePerMillion(estimatedCost.inputPricePerMillion, estimatedCost.currency)}、输出 ${formatPricePerMillion(estimatedCost.outputPricePerMillion, estimatedCost.currency)}；实际以模型服务商账单为准）`
      )
    }
  }
  // 计费来源说明：避免用户误以为官方渠道与自有 Key 的扣费方式相同
  if (billingSource === 'cloud-gateway') detailParts.push('云栖官方云端网关，按平台 Token 额度扣减')
  else if (billingSource === 'byok') detailParts.push('使用自有模型 Key / 本地模型，费用由模型服务商结算')
  // 本轮耗时
  if (typeof m.runDurationMs === 'number' && m.runDurationMs > 0) detailParts.push(`耗时 ${formatElapsedMs(m.runDurationMs)}`)
  // 完整完成时间
  if (finishedIso) detailParts.push(`完成于 ${formatFullDateTime(finishedIso)}`)
  // 任意一项可展示就显示
  const hasMeta = Boolean(costText || tokenText || modelName || timeText)
  // 返回展示结构
  return { hasMeta, costText, tokenText, modelName, timeText, title: detailParts.join(' · ') }
}

// 复制提示定时器
let copyTimer: ReturnType<typeof setTimeout> | null = null

/** 复制消息正文到剪贴板，并短暂显示已复制对勾。 */
async function copyMessage(message: ChatMessage, key: string): Promise<void> {
  try {
    // 写入系统剪贴板（与代码块/表格复制共用同一入口）
    await writeClipboardText(message.content)
    // 记录已复制项
    copiedKey.value = key
    // 共享配置时长后恢复图标
    if (copyTimer) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      // 清空高亮
      copiedKey.value = ''
    }, COPY_FEEDBACK_MS)
  } catch {
    // 剪贴板不可用时忽略
  }
}

// 阶段 40：取某条消息当前反馈（界面高亮用）
function feedbackOf(messageId: string): MessageFeedbackView | undefined {
  // 直接读取内存映射
  return messageFeedback.value[messageId]
}

// 阶段 40：取当前会话 ID（已绑定线程优先，其次侧栏当前会话）
function currentFeedbackConversationId(): string {
  // 返回当前会话 ID，缺失时为空串
  return activeThread.value.conversationId || convStore.currentId || ''
}

// 阶段 40：切换会话时加载该会话已保存的用户反馈
async function loadFeedbackForConversation(conversationId: string | undefined): Promise<void> {
  // 先清空上一会话反馈与展开面板
  messageFeedback.value = {}
  feedbackPickerId.value = ''
  // 没有真实会话时不加载
  if (!conversationId) return
  try {
    // 调主进程按账号 + 会话查询反馈
    const result = await window.api.feedback.list(conversationId)
    // 成功时转成 messageId → 反馈映射
    if (result?.ok && Array.isArray(result.feedback)) {
      // 新映射
      const map: Record<string, MessageFeedbackView> = {}
      // 逐条写入
      for (const item of result.feedback) map[item.messageId] = item
      // 写回状态
      messageFeedback.value = map
    }
  } catch {
    // 读取失败按空映射处理，不影响聊天
  }
}

// 阶段 40：展开/收起某条消息的差评原因面板，并用已有差评预填草稿
function toggleFeedbackPicker(message: ChatMessage): void {
  // 缺少已落库消息 ID 或会话时忽略
  if (!message.id || !currentFeedbackConversationId()) return
  // 再次点击同一条则收起面板
  if (feedbackPickerId.value === message.id) {
    // 清空展开项
    feedbackPickerId.value = ''
    // 结束
    return
  }
  // 记录展开的消息
  feedbackPickerId.value = message.id
  // 读取已有反馈
  const existing = messageFeedback.value[message.id]
  // 已有差评则回填原因与备注，否则清空草稿
  feedbackDraft.value =
    existing?.rating === 'down'
      ? { reasons: [...existing.reasons], note: existing.note || '' }
      : { reasons: [], note: '' }
}

// 阶段 40：切换一个差评原因选中状态
function toggleFeedbackReason(reasonId: string): void {
  // 当前已选原因
  const current = feedbackDraft.value.reasons
  // 已选则移除，未选则追加
  const next = current.includes(reasonId) ? current.filter((item) => item !== reasonId) : [...current, reasonId]
  // 写回草稿
  feedbackDraft.value = { ...feedbackDraft.value, reasons: next }
}

// 阶段 40：点击 👍：未评价则记好评，已好评则撤销
async function giveFeedback(message: ChatMessage, rating: 'up'): Promise<void> {
  // 缺少消息 ID 或会话时不处理
  const conversationId = currentFeedbackConversationId()
  // 校验
  if (!message.id || !conversationId) return
  // 读取已有反馈
  const existing = messageFeedback.value[message.id]
  // 同评价再点一次表示撤销
  const nextRating = existing?.rating === rating ? 'none' : rating
  try {
    // 调主进程保存或撤销（入口强制登录 + 消息归属校验）
    const result = await window.api.feedback.set({
      messageId: message.id,
      conversationId,
      rating: nextRating
    })
    // 成功更新本地映射
    if (result?.ok) {
      // 撤销时删除记录
      if (nextRating === 'none') {
        // 复制映射后删除，触发响应式更新
        const map = { ...messageFeedback.value }
        // 删除该消息
        delete map[message.id]
        // 写回
        messageFeedback.value = map
        // 提示已撤销
        notices.push('info', '已撤销评价')
      } else {
        // 记录好评
        messageFeedback.value = { ...messageFeedback.value, [message.id]: { messageId: message.id, rating: 'up', reasons: [], note: '' } }
        // 提示成功
        notices.push('success', '感谢反馈，已记录为有帮助')
      }
    } else {
      // 失败提示原因
      notices.push('error', result?.message || '保存反馈失败')
    }
  } catch (error) {
    // 异常提示
    notices.push('error', error instanceof Error ? error.message : '保存反馈失败')
  }
}

// 阶段 40：提交差评（原因 + 备注）
async function submitFeedback(message: ChatMessage): Promise<void> {
  // 取当前会话
  const conversationId = currentFeedbackConversationId()
  // 校验
  if (!message.id || !conversationId) return
  try {
    // 阶段 51：传入 IPC 前转为普通数组与普通字符串，避免 Vue 响应式 Proxy 无法 structured clone 触发 An object could not be cloned
    const plainReasons = [...feedbackDraft.value.reasons]
    // 备注转为普通字符串并去首尾空白
    const plainNote = String(feedbackDraft.value.note ?? '').trim()
    // 调主进程保存差评
    const result = await window.api.feedback.set({
      messageId: String(message.id),
      conversationId: String(conversationId),
      rating: 'down',
      reasons: plainReasons,
      note: plainNote
    })
    // 成功更新映射并收起面板
    if (result?.ok) {
      // 记录差评（复用普通副本，保持与提交内容一致）
      messageFeedback.value = {
        ...messageFeedback.value,
        [message.id]: {
          messageId: String(message.id),
          rating: 'down',
          reasons: plainReasons,
          note: plainNote
        }
      }
      // 收起面板
      feedbackPickerId.value = ''
      // 提示成功
      notices.push('success', '已记录反馈，失败样本会出现在质量诊断中')
    } else {
      // 失败提示原因
      notices.push('error', result?.message || '保存反馈失败')
    }
  } catch (error) {
    // 异常提示
    notices.push('error', error instanceof Error ? error.message : '保存反馈失败')
  }
}

/** 阶段 38：助手消息正文点击委托——先处理代码块/表格复制与 Mermaid 视图切换，再处理正文图片点击放大。 */
async function onMessageBodyClick(event: MouseEvent): Promise<void> {
  // 复制/切换按钮统一由共享委托处理，命中后直接结束
  if (await handleMarkdownActionClick(event)) return
  // 取点击目标
  const target = event.target as HTMLElement | null
  // 只处理 img 元素
  if (!target || target.tagName !== 'IMG') return
  // 转成图片元素
  const img = target as HTMLImageElement
  // 找到所属的 Markdown 正文容器
  const body = img.closest('.markdown-body')
  // 不在正文容器内不处理
  if (!body) return
  // 收集同一正文里的全部图片作为预览序列
  const items = collectMarkdownImages(body)
  // 没有可用图片不打开
  if (items.length === 0) return
  // 找到当前点击图片在序列中的下标
  const clickedSrc = img.getAttribute('src') ?? img.src
  // 找不到时回退到第一张
  const index = Math.max(0, items.findIndex((item) => item.src === clickedSrc))
  // 复用现有大图预览组件状态
  lightboxItems.value = items
  // 设置当前预览下标
  lightboxIndex.value = index
}

/** 阶段 38：是否允许对这条助手消息重新生成：仅最后一条已落库、非运行中且线程空闲时可用。 */
function canRegenerateMessage(message: ChatMessage, index: number): boolean {
  // 必须是已落库 ID 的最后一条助手消息
  if (message.role !== 'assistant' || !message.id || message.runStatus === 'running') return false
  // 当前线程正在生成时不显示
  if (streaming.value) return false
  // 只允许重新生成最后一条消息，避免替换中间回答导致后续上下文错位
  if (index !== messages.value.length - 1) return false
  // 必须有真实会话（已绑定会话 ID 或侧栏当前会话 ID）
  return Boolean(activeThread.value.conversationId || convStore.currentId)
}

/** 阶段 38：重新生成指定助手回答：移除旧回答、按相同历史重新请求模型，主进程会清理旧回答且不重复落库用户消息。 */
async function regenerateMessage(message: ChatMessage, index: number): Promise<void> {
  // 取当前线程
  const thread = activeThread.value
  // 再次校验条件，防止界面状态变化期间误触发
  if (!canRegenerateMessage(message, index) || !message.id) return
  // 目标会话 ID
  const conversationId = thread.conversationId || convStore.currentId || ''
  // 被替换的旧回答消息 ID
  const oldMessageId = message.id
  // 生效模型：智能体绑定模型优先，其次账号当前选择
  const profileId = activeAgent.value?.profileId || readAccountPref('active-model') || ''
  // 没有可用模型时给出提示并返回
  if (!profileId) {
    notices.push('error', '请先在输入框右下角选择一个模型，再重新生成回答')
    return
  }
  // 读取该模型当前推理强度
  const effort = readEffort(profileId)
  // 重新生成使用的历史：截至被替换回答之前的全部消息（含对应提问与更早对话）
  const history = thread.messages
    .slice(0, index)
    .filter((item) => item.role === 'user' || item.role === 'assistant')
    .map((item) => ({
      role: item.role as 'user' | 'assistant',
      content: item.content,
      // 历史用户消息带回已落库附件，让主进程重新读取图片/文档上下文
      ...(item.role === 'user' && item.attachments && item.attachments.length > 0
        ? {
            attachments: item.attachments
              .filter((attachment) => Boolean(attachment.relativePath))
              .map((attachment) => ({
                name: attachment.name,
                relativePath: attachment.relativePath as string,
                kind: attachment.kind,
                size: attachment.size
              }))
          }
        : {})
    }))
  // 历史里必须有用户提问才允许重新生成
  if (!history.some((item) => item.role === 'user')) return
  // 移除旧回答，并在原位置追加新的占位助手消息承接流式输出
  thread.messages.splice(index, 1)
  // 新占位消息字段与正常发送时的助手消息一致
  thread.messages.push({
    role: 'assistant',
    content: '',
    runEvents: [],
    runStatus: 'running',
    runStartedAt: new Date().toISOString()
  })
  // 标记线程运行中并同步侧栏旋转状态圈
  markThreadStreaming(thread, true)
  // 仅在正在查看该线程时滚到底部
  if (isActiveThread(thread)) scrollToBottom()
  // 发起重新生成请求
  let result: Awaited<ReturnType<typeof window.api.agent.stream>>
  try {
    // 主进程会校验旧回答归属、清理旧回答、不重复落库用户消息，并沿用原附件上下文
    result = await window.api.agent.stream({
      profileId,
      effort,
      messages: history,
      conversationId,
      permissionMode: permissionMode.value,
      mode: agentMode.value,
      regenerateMessageId: oldMessageId
    })
  } catch (error) {
    // IPC 异常写成可读错误消息
    const last = thread.messages[thread.messages.length - 1]
    if (last && last.role === 'assistant') {
      last.content = `[重新生成失败] ${error instanceof Error ? error.message : '未知错误'}`
      last.runStatus = 'error'
    }
    // 收尾线程运行态
    finishThreadRun(thread)
    return
  }
  // 主进程拒绝受理：展示可读原因并收尾
  if (!result.ok) {
    const last = thread.messages[thread.messages.length - 1]
    if (last && last.role === 'assistant') {
      last.content = `[重新生成失败] ${result.message ?? '未知错误'}`
      last.runStatus = 'error'
    }
    // 收尾线程运行态
    finishThreadRun(thread)
    return
  }
  // 成功受理：同步会话绑定与已有图片预览缓存（会话 ID 一般不变）
  if (result.conversationId) {
    // 绑定会话 ID，保证后续事件能路由回该线程
    bindThreadConversation(thread, result.conversationId)
    // 补齐历史消息图片缩略图（重新生成不产生新附件）
    void loadMessageImages(result.conversationId, thread.messages)
  }
}

/** 停止当前会话的生成：通知主进程中断当前线程对应的流式请求（不影响后台其他会话）。 */
async function stopStream(): Promise<void> {
  // 阶段 22：用户主动停止时清空本线程尚未注入的引导与顺延队列，避免停止后又被自动发送
  activeThread.value.pendingSteers = []
  activeThread.value.deferredSteers = []
  try {
    // 目标会话：当前线程已绑定的真实会话 ID，其次侧栏当前会话 ID
    const target = activeThread.value.conversationId || convStore.currentId
    // 没有目标直接返回
    if (!target) return
    // 调主进程中断，主进程会推送 aborted 的 done 事件
    await window.api.agent.abort(target)
  } catch {
    // 中断失败时等待流自然结束
  }
}

/** 退出当前会话/草稿绑定的智能体，回到默认通用助手（已有会话持久化解绑并写纠错审计）。 */
async function exitAgent(): Promise<void> {
  // 新对话草稿：直接清空草稿智能体
  if (!convStore.currentId) {
    convStore.pendingAgentId = ''
    return
  }
  // 已有会话：调用主进程解绑并刷新会话列表（同一数据源更新条带）
  try {
    const result = await window.api.agent.unbind(convStore.currentId)
    if (!result.ok) return
    await convStore.load()
  } catch {
    // 解绑失败保持原状态
  }
}

/** 阶段 33：自动匹配纠错——退出当前自动匹配专家并提示下一条消息重新识别。 */
async function correctAutoBinding(): Promise<void> {
  // 没有当前会话直接返回
  if (!convStore.currentId) return
  // 记录被退出的专家名用于提示
  const previousName = activeAgent.value?.name || '该专家'
  try {
    // 调主进程解绑（自动绑定会写用户纠错审计）
    const result = await window.api.agent.unbind(convStore.currentId)
    if (!result.ok) return
    // 刷新侧栏会话数据，条带同步消失
    await convStore.load()
    // 在当前对话追加一条轻量说明，用户知道已回通用助手且后续会重新识别
    const thread = activeThread.value
    thread.messages.push({
      role: 'assistant',
      content: `已退出自动匹配的专家「${previousName}」，回到通用助手。下一条消息会重新识别更合适的专家。`,
      runStatus: 'completed',
      // 阶段 34：补充创建时间用于消息时间展示
      createdAt: new Date().toISOString()
    })
  } catch {
    // 异常保持原状态
  }
}

/** 按模型配置 ID 取展示名。 */
function modelName(profileId: string): string {
  // 在共享模型列表查找
  return models.value.find((item) => item.id === profileId)?.name ?? ''
}

/** 打开已有会话且绑定了智能体时，同步输入区选中模型为智能体模型。 */
function syncAgentModel(conversationId: string): void {
  // 找到目标会话
  const conversation = convStore.list.find((item) => item.id === conversationId)
  // 没绑定智能体不处理
  if (!conversation?.agentId) return
  // 取智能体配置
  const agent = agentsStore.byId.get(conversation.agentId)
  // 智能体绑定了模型才切换
  if (agent?.profileId) setActiveModelId(agent.profileId)
}

// 阶段 21N：某个会话线程运行结束后收尾（后台线程结束时只更新侧栏，不干扰当前查看的其他会话）
function finishThreadRun(thread: ChatThread, userAborted = false): void {
  // 结束该线程生成状态并通知侧栏移除旋转状态圈
  markThreadStreaming(thread, false)
  // 阶段 65：本轮结束后仍有待注入 / 顺延的引导消息，会立即续跑下一轮，不算最终完成
  const willContinue = thread.pendingSteers.length > 0 || thread.deferredSteers.length > 0
  // 阶段 65：非用户取消、不会立即续跑且用户此刻没在看该会话时，标记完成未读红点
  if (thread.conversationId && !userAborted && !willContinue && !isViewingThread(thread)) {
    // 写入运行态仓库，侧栏对应会话显示红点，点开会话后清除
    runtimeStore.markUnread(thread.conversationId)
  }
  // 关闭该线程残留的权限确认弹窗
  thread.pendingPermission = null
  // 若这是等待首轮返回的草稿线程，清掉临时引用
  if (pendingDraftThread === thread) pendingDraftThread = null
  // 刷新侧栏会话列表（标题、条数、排序）
  void convStore.load()
  // 同步刷新项目会话计数，保证底部项目选择器一致
  void projectStore.load()
  // 当前查看该线程时刷新检查点提示，后台线程结束时也刷新可恢复任务标记
  if (isActiveThread(thread)) {
    // 阶段 38：内容稳定后懒渲染正文中的 Mermaid 图表（运行中不渲染，避免流式重绘反复触发）
    void nextTick(() => {
      // 幂等渲染当前线程内待渲染的 Mermaid 图表块
      void renderMermaidIn(threadRef.value)
    })
    // 阶段 14C：流结束后刷新检查点提示（正常完成会清除，异常/中断会保留）
    const checkpointConversationId = thread.conversationId || convStore.currentId || ''
    if (userAborted) {
      // 阶段 21P：用户主动取消后不再显示续跑条（主进程同步清理检查点）
      checkpointStep.value = null
      // 清空历史恢复点版本与选中项
      checkpointVersions.value = []
      checkpointVersionId.value = null
    } else if (checkpointConversationId) {
      // 非用户取消：按主进程检查点状态刷新续跑条
      void loadCheckpoint(checkpointConversationId)
    }
    // 阶段 20B：刷新后台子 Agent 状态条
    void refreshBackgroundRuns()
  }
  // 阶段 21P：无论前后台线程结束都刷新侧栏可恢复标记（正常完成清除，失败/中断保留）
  void loadRecoverableCheckpoints()
  // 阶段 21Q：线程结束时补扫一次产物图片，兜底流式事件期间尚未加载缩略图的图片产物
  // 产物存在性修复：先按当前工作区重新校验文件是否仍存在，已被后续命令删除的产物卡片同步隐藏
  if (thread.conversationId) {
    // 记录本轮绑定的会话 ID，避免异步回调读取到切换后的线程
    const finishedConversationId = thread.conversationId
    // 校验完成后补读仍存在的产物图片缩略图
    void refreshExistingArtifacts(finishedConversationId, thread.messages).then(() => {
      // 刷新期间线程仍属于同一会话时再加载图片
      if (thread.conversationId === finishedConversationId) void loadMessageImages(finishedConversationId, thread.messages)
    })
  }
  // 阶段 21P：主进程在发出 done/error 事件后才清理 activeStreams，稍后补刷一次避免竞态漏标
  window.setTimeout(() => {
    // 只补刷一次可恢复标记，不触碰当前会话消息
    void loadRecoverableCheckpoints()
  }, 400)
  // 通知布局刷新额度
  window.dispatchEvent(new CustomEvent('fang-usage-changed'))
}

// 取指定线程承接流式输出的助手消息；没有就新建一条（后台线程独立更新自己的消息数组）
function ensureLiveAssistant(thread: ChatThread): ChatMessage {
  // 取该线程末尾消息
  let last = thread.messages[thread.messages.length - 1]
  // 末尾不是助手消息时补一条
  if (!last || last.role !== 'assistant') {
    thread.messages.push({
      role: 'assistant',
      content: '',
      runEvents: [],
      runStatus: 'running',
      runStartedAt: new Date().toISOString()
    })
    last = thread.messages[thread.messages.length - 1]
  }
  // 初始化执行链字段
  if (!last.runEvents) last.runEvents = []
  if (!last.runStartedAt) last.runStartedAt = new Date().toISOString()
  return last
}

// 阶段 22：处理运行中引导已注入事件——结束上一段助手消息、插入用户引导气泡、为续写段新建助手消息
function handleSteerInjected(
  thread: ChatThread,
  event: Extract<ChatAgentEvent, { type: 'steer_injected' }>
): void {
  // 移除输入框上方对应的“等待注入”胶囊
  const pendingIndex = thread.pendingSteers.findIndex((item) => item.id === event.steerId)
  // 找到就移除
  if (pendingIndex >= 0) thread.pendingSteers.splice(pendingIndex, 1)
  // 取当前线程末尾消息，正常情况下是正在输出的助手分段
  const previous = thread.messages[thread.messages.length - 1]
  // 结束上一段助手消息的运行态（保留已生成正文与执行链，刷新后与主进程分段落库一致）
  if (previous && previous.role === 'assistant' && previous.runStatus === 'running') {
    // 计算该分段耗时
    const previousStartedMs = previous.runStartedAt ? Date.parse(previous.runStartedAt) : Date.now()
    // 标记为正常完成
    previous.runStatus = 'completed'
    // 写入分段耗时
    previous.runDurationMs = Math.max(0, Date.now() - (Number.isFinite(previousStartedMs) ? previousStartedMs : Date.now()))
  }
  // 插入用户引导消息气泡（主进程已将其作为普通 user 消息落库，实时与刷新顺序一致）
  // 阶段 34：补充引导消息的发送时间
  thread.messages.push({ role: 'user', content: event.text, createdAt: new Date().toISOString() })
  // 为续写段创建新的助手消息，绑定主进程生成的新 messageId 与开始时间
  thread.messages.push({
    role: 'assistant',
    content: '',
    id: event.assistantMessageId,
    runEvents: [
      // 合成续写段的 start 事件，与主进程新分段运行记录保持一致
      {
        type: 'start',
        messageId: event.assistantMessageId || '',
        startedAt: event.startedAt,
        conversationId: event.conversationId
      },
      // 记录引导注入事件（执行链时间线按需展示）
      event
    ],
    runStatus: 'running',
    runStartedAt: event.startedAt || new Date().toISOString()
  })
}

// 阶段 22：运行结束后把尚未注入的引导按顺序自动作为下一轮普通消息发送（用户点停止时不会走到这里，已在 stopStream 清空）
function flushDeferredSteers(thread: ChatThread): void {
  // 线程仍在生成中不处理
  if (thread.streaming) return
  // 先把本轮残留的待注入胶囊转入顺延队列，保证按输入顺序发送
  if (thread.pendingSteers.length > 0) {
    // 逐条转入
    for (const item of thread.pendingSteers) thread.deferredSteers.push(item.text)
    // 清空待注入胶囊
    thread.pendingSteers = []
  }
  // 没有顺延消息直接返回
  if (thread.deferredSteers.length === 0) return
  // 取队首文本
  const nextText = thread.deferredSteers.shift()
  // 空文本跳过
  if (!nextText) return
  // 延迟到当前事件循环之后发送，确保本轮收尾状态先落地
  window.setTimeout(() => {
    // 若期间已开始新的运行，把文本放回队首等待下一次收尾
    if (thread.streaming) {
      thread.deferredSteers.unshift(nextText)
      return
    }
    // 作为下一轮普通消息发送（不改动当前输入框草稿）
    void send({ text: nextText }, thread)
  }, 0)
}

// 处理主进程推来的流式事件：按 conversationId 路由到对应会话线程，支持多会话后台并行生成
function handleAgentEvent(event: ChatAgentEvent): void {
  // 事件所属会话 ID（主进程已为所有事件统一补齐）
  const eventConversationId = event.conversationId || ''
  // 优先按事件里的会话 ID 找到目标线程
  let thread = eventConversationId ? findThreadByConversationId(eventConversationId) : undefined
  // 新对话首轮 start 事件可能先于 send() 返回：事件带会话 ID 时把待绑定草稿线程立刻绑定
  if (!thread && eventConversationId && pendingDraftThread && !pendingDraftThread.conversationId) {
    // 绑定真实会话 ID 并登记侧栏运行态
    bindThreadConversation(pendingDraftThread, eventConversationId)
    // 路由到该草稿线程
    thread = pendingDraftThread
  }
  // 无法定位线程时兜底使用当前查看线程（仅当事件没有 conversationId，兼容旧主进程）
  if (!thread && !eventConversationId) thread = activeThread.value
  // 仍找不到就忽略，避免把后台事件误写到当前会话
  if (!thread) return
  // 如果事件带有会话 ID 且线程尚未绑定（例如外部恢复的流），补绑定一次
  if (eventConversationId && thread.conversationId !== eventConversationId) {
    // 绑定真实会话 ID（不会覆盖线程已有消息）
    bindThreadConversation(thread, eventConversationId)
  }
  // 当前是否正在查看这个线程，决定要不要滚动与更新权限弹窗
  const isActive = isActiveThread(thread)
  // 阶段 22：运行中引导已注入——拆分当前助手分段并插入用户引导气泡，不能按普通助手事件处理
  if (event.type === 'steer_injected') {
    // 结束上一段、插入引导气泡、新建续写段助手消息
    handleSteerInjected(thread, event)
    // 仅当前查看时处理滚动与上一段已稳定内容的图表渲染
    if (isActive) {
      // 阶段 38：上一段回复已结束，补渲染其中可能出现的 Mermaid 图表
      void nextTick(() => void renderMermaidIn(threadRef.value))
      // 用户未上滑时自动跟随到底，已上滑时保持当前位置
      followStreamIfAtBottom()
    }
    return
  }
  // 取该线程承接输出的助手消息
  const assistant = ensureLiveAssistant(thread)
  // 正文 token：追加文本
  if (event.type === 'token') {
    assistant.content += event.text
    // 仅当前查看该会话且用户未上滑时自动跟随到底，后台会话静默累积
    if (isActive) followStreamIfAtBottom()
    return
  }
  // 开始事件：绑定消息 ID 与服务端开始时间
  if (event.type === 'start') {
    assistant.id = event.messageId
    // 记录服务端开始时间
    if (event.startedAt) assistant.runStartedAt = event.startedAt
    // 标记运行中
    assistant.runStatus = 'running'
    // 写入执行链
    assistant.runEvents?.push(event)
    return
  }
  // 当前耗时兜底计算
  const startedMs = assistant.runStartedAt ? Date.parse(assistant.runStartedAt) : Date.now()
  const elapsed = Math.max(0, Date.now() - (Number.isFinite(startedMs) ? startedMs : Date.now()))
  // 结束事件：落状态与总耗时
  if (event.type === 'done') {
    assistant.runEvents?.push(event)
    assistant.runStatus = event.aborted ? 'aborted' : 'completed'
    assistant.runDurationMs = event.durationMs ?? elapsed
    // 收尾该线程运行态；阶段 21P：用户主动取消时跳过续跑条刷新
    finishThreadRun(thread, event.aborted === true)
    // 阶段 22：非用户取消的正常结束，把尚未注入的引导按顺序自动作为下一轮发送
    // 阶段 22B：强行引导触发的 aborted 结束，若顺延队列非空（stopStream 会清空，所以这里只可能是强行引导）也立即发送
    if (!event.aborted || thread.deferredSteers.length > 0) flushDeferredSteers(thread)
    return
  }
  // 错误事件：落错误状态并追加错误提示
  if (event.type === 'error') {
    assistant.runEvents?.push(event)
    assistant.runStatus = 'error'
    assistant.runDurationMs = event.durationMs ?? elapsed
    assistant.content += assistant.content ? `\n\n[调用失败] ${event.message}` : `[调用失败] ${event.message}`
    // 收尾该线程运行态
    finishThreadRun(thread)
    // 阶段 22：异常结束同样把未注入引导按顺序顺延为下一轮发送，避免用户引导被静默吞掉
    flushDeferredSteers(thread)
    return
  }
  // 其余结构化事件：进度、推理摘要、工具调用/结果、权限请求、阶段 33 路由/专家协作
  assistant.runEvents?.push(event)
  // 阶段 33：收到接管事件时刷新会话列表，条带立刻切到自动匹配专家（单一数据源）
  if (event.type === 'handoff') {
    void convStore.load()
  }
  // 权限确认请求：挂到事件所属线程（后台会话切回来时再弹，不会串到当前会话）
  if (event.type === 'permission_request') {
    thread.pendingPermission = {
      callId: event.callId,
      toolName: event.toolName,
      summary: event.summary,
      kind: event.kind,
      targetPath: event.targetPath,
      allowAlways: event.allowAlways === true,
      diff: event.diff
    }
  }
  // 阶段 21Q：流式过程中产生图片产物时立即读取缩略图，避免运行中只显示文件卡片、切换会话后才显示图片
  if (event.type === 'artifact') {
    // 产物所属会话 ID（优先事件自带，其次线程绑定）
    const artifactConversationId = eventConversationId || thread.conversationId
    // 有会话 ID 才读取工作区文件
    if (artifactConversationId) {
      // 产物存在性修复：刚生成的产物先登记为存在，避免卡片在存在性校验前被过滤掉
      markArtifactsExisting(artifactConversationId, event.items)
      // 逐项处理本次新增产物
      for (const ref of event.items) {
        // 只预加载图片类产物，文档仍按文件卡片展示
        if (ref.kind !== 'image') continue
        // 读取为 dataURL 写入 imageUrls 缓存，模板随响应式缓存自动从文件卡片切换为缩略图
        void loadArtifactImage(artifactConversationId, ref)
      }
    }
  }
  // 阶段 38：执行链变化后仅在查看该会话且用户未上滑时跟随到底
  if (isActive) followStreamIfAtBottom()
}

/** 阶段 38：流式追加新内容后的滚动策略：未上滑时自动跟随到底，已上滑时保持阅读位置并显示「回到底部」按钮。 */
function followStreamIfAtBottom(): void {
  // 用户没有上滑阅读历史时保持自动跟随
  if (!showScrollToBottom.value) {
    // 平滑滚到底部并隐藏按钮
    scrollToBottom()
    return
  }
  // 用户已上滑时保持当前位置，按钮保持可见方便一键回到底部
  showScrollToBottom.value = true
}

// 阶段 22：运行中发送引导消息（不打断当前输出；入队失败时按原因回滚或回退为下一轮普通消息）
async function steerCurrent(): Promise<void> {
  // 当前展示线程
  const thread = activeThread.value
  // 已不在运行则回退普通发送
  if (!thread.streaming) {
    await send()
    return
  }
  // 取输入文本（运行中引导仅支持纯文本；附件草稿保留在输入区等当前任务结束后发送）
  const text = input.value.trim()
  // 空文本不处理
  if (!text) return
  // 解析当前会话 ID（会话尚未创建完成时无法入队）
  const conversationId = thread.conversationId || convStore.currentId || ''
  // 新会话首轮请求尚未返回时，引导入队会找不到活跃流，保留文本并提示
  if (!conversationId) {
    thread.attachError = '会话正在创建，请稍候再发送引导消息'
    return
  }
  // 生成渲染层引导 ID，用于主进程 steer_injected 事件精确匹配待注入胶囊
  const steerId = `steer-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  // 先放入待注入胶囊，立即给用户反馈
  thread.pendingSteers.push({ id: steerId, text })
  // 清空输入框文本（附件草稿不动）
  thread.input = ''
  // 关闭斜杠技能面板
  closeSlashMenu()
  // 输入框恢复单行高度
  nextTick(() => resizeInput())
  try {
    // 请求主进程把引导放入当前活跃流的等待注入队列
    const result = await window.api.agent.steer({ conversationId, text, steerId })
    // 入队失败：按是否仍在运行分别回退
    if (!result.ok || !result.accepted) {
      // 撤回待注入胶囊
      const idx = thread.pendingSteers.findIndex((item) => item.id === steerId)
      // 找到就移除
      if (idx >= 0) thread.pendingSteers.splice(idx, 1)
      // 运行刚好结束：直接作为下一轮普通消息发送（保留用户后续输入的新草稿）
      if (!thread.streaming) {
        await send({ text }, thread)
        return
      }
      // 仍在运行但队列满/超长/超限：把文本回填到输入框开头并给出可读提示
      thread.input = thread.input ? `${text}\n${thread.input}` : text
      thread.attachError = result.message || '引导消息发送失败'
      // 恢复输入框高度
      nextTick(() => resizeInput())
    }
  } catch (error) {
    // IPC 异常同样撤回胶囊并把文本还给输入框
    const idx = thread.pendingSteers.findIndex((item) => item.id === steerId)
    // 找到就移除
    if (idx >= 0) thread.pendingSteers.splice(idx, 1)
    // 输入框为空时回填文本
    if (!thread.input) thread.input = text
    // 展示可读错误
    thread.attachError = error instanceof Error ? error.message : '引导消息发送失败'
    // 恢复输入框高度
    nextTick(() => resizeInput())
  }
}

// 阶段 22B：强行引导——立即打断当前运行（保留已生成内容），把待注入引导与当前草稿按顺序合并后作为下一轮发送
async function forceSteerCurrent(): Promise<void> {
  // 当前展示线程
  const thread = activeThread.value
  // 当前输入草稿
  const draft = thread.input.trim()
  // 合并顺序：先已排队等待注入的引导，后当前草稿（与主进程共用同一合并函数）
  const combined = combineSteerTexts(
    thread.pendingSteers.map((item) => item.text),
    draft
  )
  // 没有任何要发送的文本直接返回
  if (!combined) return
  // 空闲状态（或任务刚好已结束）：直接作为一条普通新消息发送
  if (!thread.streaming) {
    // 清空待注入胶囊（文本已并入本次发送）
    thread.pendingSteers = []
    // 清掉输入框草稿并恢复高度
    if (draft) {
      thread.input = ''
      closeSlashMenu()
      nextTick(() => resizeInput())
    }
    // 以合并文本发起新一轮
    await send({ text: combined }, thread)
    return
  }
  // 解析当前会话 ID；新会话首轮请求尚未返回时无法中断
  const conversationId = thread.conversationId || convStore.currentId || ''
  // 会话还没创建完成时保留文本并提示，不打断
  if (!conversationId) {
    thread.attachError = '会话正在创建，请稍候再发送引导消息'
    return
  }
  // 清空待注入胶囊与输入草稿（附件草稿保留，运行中暂不支持附件引导）
  thread.pendingSteers = []
  if (draft) thread.input = ''
  // 收起技能面板并恢复输入框高度
  closeSlashMenu()
  nextTick(() => resizeInput())
  // 放入顺延队列：等中断 done 事件到达后自动作为下一轮普通消息发送
  thread.deferredSteers.push(combined)
  try {
    // 请求主进程立即中断当前流（保留半截回复，收尾后触发 done(aborted)）
    const result = await window.api.agent.interruptSteer(conversationId)
    // 运行刚好已结束（NO_ACTIVE_RUN）且渲染层已收到收尾：立即把顺延引导发出去
    if (!result.ok && !thread.streaming) flushDeferredSteers(thread)
  } catch (error) {
    // IPC 异常：当前流仍会在结束后触发 done 并顺延发送；若已经不在生成则立即发送
    if (!thread.streaming) flushDeferredSteers(thread)
    else thread.attachError = error instanceof Error ? error.message : '强行引导失败'
  }
}

// 阶段 22：输入区统一提交入口——生成中发送引导消息，空闲时发送普通新消息
async function submitComposer(): Promise<void> {
  // 当前线程生成中走引导路径
  if (activeThread.value.streaming) {
    await steerCurrent()
    return
  }
  // 空闲时按原逻辑发送
  await send()
}

// 发送消息并触发流式对话（override 用于计划审批/重新规划等系统指令，不动输入框与附件；targetThread 用于阶段 22 顺延引导发往指定线程）
async function send(override?: { text: string; approvePlan?: boolean; replan?: boolean }, targetThread?: ChatThread): Promise<void> {
  // 取目标会话线程（默认当前展示线程），后续所有读写都绑定到这个线程对象，切换会话也不会写错地方
  const thread = targetThread ?? activeThread.value
  // 当前线程生成中不允许再次发送（其他会话后台生成不影响本会话）
  if (thread.streaming) return
  // 发送时收起加号菜单
  plusOpen.value = false
  // 取输入内容（系统指令直接使用传入文本）
  const text = override ? override.text.trim() : input.value.trim()
  // 复制一份待发送附件（系统指令不带附件；发送后立刻清空输入区预览）
  const outgoingAttachments = override ? [] : pendingAttachments.value.map((item) => ({ ...item }))
  // 发送前快照待发送图片的本地缩略图，清空输入区后仍用于乐观展示与首屏无缝切换
  const sentPreviewsByPath = new Map<string, string>()
  // 逐项记录已有缩略图的图片附件
  for (const item of outgoingAttachments) {
    // 只记录图片且已有预览的附件
    if (item.kind === 'image' && pendingPreviews[item.path]) sentPreviewsByPath.set(item.path, pendingPreviews[item.path])
  }
  // 纯文本空且没有附件时直接返回
  if (!text && outgoingAttachments.length === 0) return
  // 生效模型：智能体绑定了模型优先用智能体模型，否则取当前账号上次选中的模型配置 id
  const profileId = activeAgent.value?.profileId || readAccountPref('active-model') || ''
  // 没选模型时提示，但保留已输入内容和附件方便用户选完模型再发
  if (!profileId) {
    // 用助手消息提示到当前线程
    // 阶段 34：提示消息也记录创建时间，保证消息底部能显示时间
    thread.messages.push({ role: 'assistant', content: '请先在输入框右下角选择一个模型。', createdAt: new Date().toISOString() })
    // 滚动到底
    scrollToBottom()
    // 返回
    return
  }
  // 读取当前推理强度
  const effort = readEffort(profileId)
  // 记录发送时的真实会话 ID（空串表示新对话首轮，稍后由主进程创建）
  const existingConversationId = thread.conversationId || convStore.currentId || ''
  // 记录新对话草稿的项目与智能体上下文，避免 await 期间用户切换会话导致取到别的值
  const draftProjectId = existingConversationId ? '' : convStore.draftProjectId || ''
  // 记录新对话草稿绑定的自定义智能体 ID
  const draftAgentId = existingConversationId ? '' : convStore.pendingAgentId || ''
  // 先把用户消息放进当前线程（附件用乐观信息展示，落盘路径由主进程保存）
  thread.messages.push({
    role: 'user',
    content: text,
    // 阶段 34：记录本地发送时间，消息下方显示时间
    createdAt: new Date().toISOString(),
    attachments: outgoingAttachments.map((item) => ({
      name: item.name,
      // 乐观展示阶段还没有落盘相对路径，悬停提示会说明发送后保存位置
      relativePath: '',
      kind: item.kind,
      size: item.size,
      // 图片附带本地缩略图 dataURL，主进程保存完成前也能直接显示缩略图并可点击放大
      localPreview: item.kind === 'image' ? sentPreviewsByPath.get(item.path) : undefined
    }))
  })
  // 清空输入框草稿（系统指令不触碰用户草稿）
  if (!override) {
    // 清空当前会话输入内容（其他会话草稿不受影响）
    input.value = ''
    // 清空当前会话待发送附件预览与错误提示
    pendingAttachments.value = []
    // 清空待发送图片的本地预览缓存
    for (const key of Object.keys(pendingPreviews)) delete pendingPreviews[key]
    // 清空附件错误提示
    attachError.value = ''
    // 阶段 21I：发送后关闭斜杠技能面板
    closeSlashMenu()
    // 输入框恢复单行高度
    nextTick(() => resizeInput())
  }
  // 加一条空的助手消息，用于流式正文与执行链事件
  thread.messages.push({
    role: 'assistant',
    content: '',
    runEvents: [],
    runStatus: 'running',
    runStartedAt: new Date().toISOString()
  })
  // 标记当前线程正在生成并同步侧栏运行态（已有会话立即显示旋转状态圈）
  markThreadStreaming(thread, true)
  // 新对话首轮先登记为待绑定草稿线程，保证 start 事件早于 stream 返回时也能路由
  if (!existingConversationId) pendingDraftThread = thread
  // 滚动到底
  scrollToBottom()
  // 组装历史消息（只带 user / assistant，工具卡片不参与上下文；用户消息带上附件信息，让历史图片继续作为视觉输入）
  const history = thread.messages
    .slice(0, -1)
    .filter((item) => item.role === 'user' || item.role === 'assistant')
    .map((item) => ({
      // 说话方
      role: item.role as 'user' | 'assistant',
      // 消息正文
      content: item.content,
      // 仅用户消息有附件时携带（历史消息来自落库附件，本轮消息由主进程按刚落盘附件重新读取）
      ...(item.role === 'user' && item.attachments && item.attachments.length > 0
        ? {
            attachments: item.attachments.map((attachment) => ({
              // 原始文件名
              name: attachment.name,
              // 相对工作区路径（本轮乐观展示为空串，由主进程替换为落盘结果）
              relativePath: attachment.relativePath || '',
              // 附件类型
              kind: attachment.kind,
              // 字节数
              size: attachment.size
            }))
          }
        : {})
    }))
  // 发起流式请求：已有会话带上 conversationId；新对话由主进程创建并落库，项目下新对话额外带 projectId
  let result: Awaited<ReturnType<typeof window.api.agent.stream>>
  try {
    // 真正发起流式请求，异常时也要回退线程运行态避免卡在停止按钮
    result = await window.api.agent.stream({
      profileId,
      effort,
      messages: history,
      conversationId: existingConversationId || undefined,
      // 仅在普通新对话或项目下新对话尚未创建会话时传草稿项目 ID
      projectId: existingConversationId ? undefined : draftProjectId || undefined,
      // 本轮权限模式：主进程用它创建对应策略的权限门控
      permissionMode: permissionMode.value,
      // 阶段 7：本轮工作模式（craft / plan / ask），主进程据此过滤工具并注入模式提示；阶段 17C 审批/重规划时强制对应模式
      mode: override?.approvePlan ? 'craft' : override?.replan ? 'plan' : agentMode.value,
      // 阶段 17C：计划审批标记，主进程先把待办阶段切到 execute
      approvePlan: override?.approvePlan === true ? true : undefined,
      // 阶段 17C：重新规划标记，主进程先把待办阶段切回 plan
      replan: override?.replan === true ? true : undefined,
      // 本轮附件（主进程复制到当前会话工作区 uploads 并落库；无附件不传）
      attachments: outgoingAttachments.length > 0 ? outgoingAttachments : undefined,
      // 新对话首次绑定的自定义智能体（已有会话以会话绑定为准，主进程会忽略）
      agentId: existingConversationId ? undefined : draftAgentId || undefined
    })
  } catch (error) {
    // IPC 异常转成可读错误写入该线程最后一条助手消息
    const failed = thread.messages[thread.messages.length - 1]
    // 存在助手占位消息时写错误状态
    if (failed && failed.role === 'assistant') {
      failed.content = `[调用失败] ${error instanceof Error ? error.message : '未知错误'}`
      failed.runStatus = 'error'
    }
    // 收尾该线程运行态
    finishThreadRun(thread)
    return
  }
  // 请求成功后会拿到会话 ID（新对话就是刚创建的 ID）
  if (result.ok && result.conversationId) {
    // 请求成功，清掉待绑定草稿引用
    if (pendingDraftThread === thread) pendingDraftThread = null
    // 把线程绑定到真实会话 ID，并登记侧栏运行态（该线程仍在生成）
    bindThreadConversation(thread, result.conversationId)
    // 把主进程实际落盘的附件相对路径回填到刚加入的用户消息，后续追问时历史图片仍能作为视觉输入
    if (result.attachments && result.attachments.length > 0) {
      // 从后往前找本线程刚才推送的用户消息
      const liveUser = [...thread.messages].reverse().find((item) => item.role === 'user')
      // 找到就替换为落盘后的附件视图（含相对工作区路径）
      if (liveUser) {
        // 按发送顺序把本地缩略图预写入新路径的图片缓存，避免替换附件瞬间闪回文件名卡片
        for (let index = 0; index < result.attachments.length; index += 1) {
          // 对应的发送前附件（可能为空，越界时跳过）
          const sent = outgoingAttachments[index]
          // 主进程返回的已落盘附件（显式标注类型，避免 TS 对闭包内变量推断成 any）
          const saved: ChatAttachmentView | undefined = result.attachments[index]
          // 取发送前缓存的缩略图
          const preview = sent ? sentPreviewsByPath.get(sent.path) : undefined
          // 仅在缩略图与落盘路径都存在且缓存为空时写入
          if (preview && saved?.relativePath) {
            // 与 previewMessage 加载后的缓存键保持一致
            const cacheKey = `${result.conversationId}:${saved.relativePath}`
            // 不覆盖已存在的缓存
            if (!imageUrls[cacheKey]) imageUrls[cacheKey] = preview
          }
        }
        // 替换为落盘后的附件视图（不含仅展示用的本地预览字段）
        liveUser.attachments = result.attachments
      }
    }
    // 如果用户仍停留在刚发送的线程（新对话此时还挂在草稿 key 上），同步侧栏当前会话 ID
    if (!existingConversationId && isActiveThread(thread)) {
      // 触发 watcher 把 activeKey 切到真实会话 ID（同一线程对象，无需重新加载）
      convStore.currentId = result.conversationId
      // 会话已创建并绑定项目与智能体，清掉新对话草稿上下文
      convStore.draftProjectId = ''
      // 清掉新对话草稿智能体
      convStore.pendingAgentId = ''
    }
    // 读取已落盘图片的缩略图（工作区相对路径）
    void loadMessageImages(result.conversationId, thread.messages)
    // 刷新侧栏列表与项目会话计数：底部会话选择器同步更新
    void Promise.all([convStore.load(), projectStore.load()])
  }
  // 发起失败时展示错误
  if (!result.ok) {
    // 找该线程最后一条助手消息
    const last = thread.messages[thread.messages.length - 1]
    // 替换成错误提示并标记执行链失败
    if (last && last.role === 'assistant') {
      // 写入错误信息
      last.content = `[调用失败] ${result.message ?? '未知错误'}`
      // 标记执行链为失败状态
      last.runStatus = 'error'
    }
    // 收尾该线程运行态
    finishThreadRun(thread)
  }
}

// 阶段 21N：记录上次看到的新对话计数，仅在新对话按钮触发自增时重置草稿线程
let lastNewChatToken = convStore.newChatToken

// 监听侧栏当前会话变化：阶段 21N 起切换立即生效，后台运行中的会话继续更新自己的线程，不再阻塞切换
watch(
  () => [convStore.currentId, convStore.newChatToken] as const,
  ([id, token]) => {
    // 目标线程 key：真实会话 ID 或新对话草稿 key
    const targetKey = id || NEW_CHAT_KEY
    // 用户点击「新对话」或登出重置（计数自增）时创建全新的草稿线程，清掉上一份新对话输入与消息
    if (!id && token !== lastNewChatToken) {
      // 记录最新计数
      lastNewChatToken = token
      // 旧草稿线程若已绑定真实会话 ID 仍保留在真实 ID key 下，不受影响
      const oldDraft = threadMap.get(NEW_CHAT_KEY)
      // 旧草稿未绑定真实会话时直接丢弃，重新开始新对话
      if (!oldDraft?.streaming || oldDraft.conversationId) threadMap.delete(NEW_CHAT_KEY)
      // 放入全新的空草稿线程
      if (!threadMap.has(NEW_CHAT_KEY) || threadMap.get(NEW_CHAT_KEY) === oldDraft) {
        threadMap.set(NEW_CHAT_KEY, createThread(NEW_CHAT_KEY))
      }
    }
    // 仅重置当前界面的临时浮层状态，不再清空各会话自己的输入草稿与附件
    plusOpen.value = false
    rulesOpen.value = false
    // 阶段 21I：切换会话时收起斜杠技能面板
    closeSlashMenu()
    // 切换会话时关闭可能打开的大图预览
    closeLightbox()
    // 清空复制高亮，避免把上一个会话的复制状态带到新会话
    copiedKey.value = ''
    // 阶段 40：切换会话时加载该会话已保存的回答反馈
    void loadFeedbackForConversation(id)
    // 取或创建目标线程（真实会话会把 conversationId 写进线程）
    const thread = ensureThread(targetKey, id)
    // 绑定当前展示线程，界面立即切换到目标会话（含其独立输入草稿与附件）
    activeKey.value = targetKey
    // 清空上一会话的检查点提示与后台子 Agent 状态条，稍后按目标会话刷新
    checkpointStep.value = null
    // 阶段 21K：清空历史恢复点版本与选中项
    checkpointVersions.value = []
    // 清空恢复点选中项
    checkpointVersionId.value = null
    // 清空后台子 Agent 状态条
    backgroundRuns.value = []
    // 切换会话时刷新项目规则来源
    void loadProjectRuleSources()
    // 切换会话时同步刷新全局可恢复任务入口（例如在其他会话删除/完成后）
    void loadRecoverableCheckpoints()
    // 阶段 20B：切换会话时刷新后台子 Agent 状态条
    void refreshBackgroundRuns()
    // 空 ID 表示新对话：不需要查库，按设置同步新对话默认模型
    if (!id) {
      // 没绑定智能体时使用当前账号的默认模型
      if (!convStore.pendingAgentId) {
        // 优先主进程标记的默认模型，其次列表第一条
        const defaultProfile = models.value.find((item) => item.isDefault) ?? models.value[0]
        // 找到就同步到输入区模型选择器
        if (defaultProfile) setActiveModelId(defaultProfile.id)
      }
      // 阶段 38：切回空的新对话时隐藏回到底部按钮
      showScrollToBottom.value = false
      // 回填草稿输入后恢复输入框高度
      nextTick(() => resizeInput())
      return
    }
    // 加载目标会话消息前同步会话绑定智能体的默认模型
    syncAgentModel(id)
    // 目标线程正在后台生成：直接展示内存中实时消息（含工具卡片），不查库避免覆盖未落盘内容
    if (thread.streaming) {
      // 滚动到该线程底部
      scrollToBottom()
      // 阶段 38：切回正在生成的会话时，补渲染已经稳定的 Mermaid 图表块
      void nextTick(() => void renderMermaidIn(threadRef.value))
    } else {
      // 空闲会话：从本地库加载最新消息与执行记录（加载完成后原地更新线程数组）
      void loadConversationMessages(id, thread)
    }
    // 回填该会话输入草稿后恢复输入框高度
    nextTick(() => resizeInput())
  },
  { immediate: true }
)

// 智能体列表加载完成后，补做一次当前会话的模型同步（解决首屏时机差）
watch(
  () => agentsStore.loaded,
  (loaded) => {
    // 已加载且有当前会话时同步
    if (loaded && convStore.currentId) syncAgentModel(convStore.currentId)
  }
)

// 全局按键：Esc 收起加号菜单
function onWindowKeydown(event: KeyboardEvent): void {
  // 仅加号菜单打开时响应
  if (event.key === 'Escape' && plusOpen.value) plusOpen.value = false
  // 阶段 17D：Esc 收起规则来源浮层
  if (event.key === 'Escape' && rulesOpen.value) rulesOpen.value = false
}

// 阶段 65：从其他路由页面切回聊天页时标记页面激活，并清除当前展示会话的未读红点
onActivated(() => {
  // 页面已进入可见激活态
  chatPageActive.value = true
  // 当前选中的会话视为用户已看到
  markViewedConversationRead()
})

// 阶段 65：从聊天页切到其他路由页面时标记页面隐藏，期间后台完成的会话需要显示未读红点
onDeactivated(() => {
  // 页面已离开可见态，不再把当前会话视为正在查看
  chatPageActive.value = false
})

// 组件挂载后加载模型并订阅流式事件
onMounted(async () => {
  // 监听 Esc 关闭附件菜单
  window.addEventListener('keydown', onWindowKeydown)
  // 阶段 65：窗口重新获得焦点时，当前正看着的会话立即清掉未读红点
  window.addEventListener('focus', markViewedConversationRead)
  // 阶段 65：页面从隐藏恢复可见时（如从最小化还原）同样按已看到清除当前会话红点
  document.addEventListener('visibilitychange', markViewedConversationRead)
  // 阶段 21I：预加载已启用技能，首次敲 / 时面板无需等待 IPC
  void loadSlashSkills()
  // 加载模型列表，失败不打断聊天页
  try {
    // 首次加载
    await loadModels()
    // 初始就是普通新对话时，应用设置里的新对话默认模型
    if (!convStore.currentId && !convStore.pendingAgentId) {
      // 优先主进程标记的默认模型，其次列表第一条
      const defaultProfile = models.value.find((item) => item.isDefault) ?? models.value[0]
      // 找到就同步到模型选择器
      if (defaultProfile) setActiveModelId(defaultProfile.id)
    }
  } catch {
    // 加载失败保持空列表，选择器会显示空状态
  }
  // 加载智能体列表（失败不打断聊天页，仅影响绑定徽标展示）
  try {
    await agentsStore.load()
  } catch {
    // 忽略加载异常
  }
  // 订阅流式事件
  offAgentEvent = window.api.agent.onEvent(handleAgentEvent)
  // 阶段 17C：应用启动后检测上次未完成的可恢复任务
  void loadRecoverableCheckpoints()
  // 阶段 20B：启动后台子 Agent 状态轮询（30 秒一次，运行中任务自动刷新）
  void refreshBackgroundRuns()
  backgroundRunsTimer = setInterval(() => {
    // 有运行中任务或刚有终态时持续轮询；无记录时也轻量查询一次保持状态
    void refreshBackgroundRuns()
  }, 30_000)
})

// 组件卸载时取消订阅
onBeforeUnmount(() => {
  // 移除键盘监听
  window.removeEventListener('keydown', onWindowKeydown)
  // 阶段 65：移除窗口聚焦监听，避免组件销毁后仍回调
  window.removeEventListener('focus', markViewedConversationRead)
  // 阶段 65：移除页面可见性监听，避免组件销毁后仍回调
  document.removeEventListener('visibilitychange', markViewedConversationRead)
  // 有订阅就清理
  if (offAgentEvent) offAgentEvent()
  // 清理复制提示定时器
  if (copyTimer) clearTimeout(copyTimer)
  // 阶段 20B：清理后台任务轮询
  if (backgroundRunsTimer) clearInterval(backgroundRunsTimer)
  backgroundRunsTimer = null
  // 阶段 21N：离开聊天页后不再接收流式事件，清空侧栏运行态避免残留旋转圈
  runtimeStore.reset()
})
</script>

<style scoped>
.chat-page {
  height: 100%;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--panel-bg);
}

/* 分支会话说明条：贴在对话顶部，明确当前会话来源与独立演进语义 */
.branch-banner {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 7px var(--page-padding-x);
  border-bottom: 1px solid color-mix(in srgb, var(--accent, #2563eb) 22%, var(--border));
  background: color-mix(in srgb, var(--accent, #2563eb) 7%, var(--panel-bg));
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1.5;
  flex-shrink: 0;
}

/* 说明文字占满剩余宽度，窄窗口可换行 */
.branch-banner-text {
  flex: 1;
  min-width: 0;
}

/* 打开原会话按钮 */
.branch-banner-btn {
  height: 24px;
  padding: 0 9px;
  border: 1px solid color-mix(in srgb, var(--accent, #2563eb) 35%, var(--border));
  border-radius: 6px;
  background: var(--panel-bg);
  color: var(--accent, #2563eb);
  font-size: 11.5px;
  cursor: pointer;
  flex-shrink: 0;
}

.branch-banner-btn:hover {
  background: var(--bg-hover);
}

/* 消息滚动区与定位栏的定位容器：定位栏固定在左侧不随消息滚动 */
.chat-scroll-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

/* 消息滚动区：左右留白随窗口宽度自适应，禁止整页横向溢出 */
.chat-scroll {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  overflow-x: hidden;
  display: flex;
  flex-direction: column;
  padding: 0 var(--page-padding-x);
}

/* 阶段 38：回到底部悬浮按钮：固定在滚动区底部居中、输入区上方，胶囊样式不遮挡正文 */
.scroll-bottom-btn {
  position: absolute;
  left: 50%;
  bottom: 16px;
  transform: translateX(-50%);
  z-index: 7;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 12px;
  border-radius: 999px;
  border: 1px solid var(--border-strong);
  background: var(--panel-bg);
  color: var(--text-secondary);
  font-size: 12.5px;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.12);
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}

/* 悬停时加深文字与边框，明确可点击 */
.scroll-bottom-btn:hover {
  background: var(--bg-surface);
  color: var(--text-primary);
  border-color: var(--text-muted);
}

/* Codex 风格提问定位轨道：贴近对话左侧，仅刻度可交互 */
.chat-locator {
  position: absolute;
  left: max(2px, calc((var(--page-padding-x) - 16px) / 2));
  top: 16px;
  bottom: 16px;
  width: 16px;
  z-index: 6;
  pointer-events: none;
}

/* 轨道本体：刻度用绝对定位百分比排布 */
.chat-locator-track {
  position: relative;
  width: 100%;
  height: 100%;
}

/* 单条提问刻度容器 */
.chat-locator-item {
  position: absolute;
  left: 0;
  width: 16px;
  height: 14px;
  margin-top: -7px;
  pointer-events: auto;
}

/* 刻度按钮：透明点击热区比刻度线更大，方便命中 */
.chat-locator-tick {
  width: 16px;
  height: 14px;
  padding: 0;
  border: none;
  background: transparent;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  cursor: pointer;
}

/* 刻度线：默认统一短灰线不占位置，当前项只加深为黑色，悬停或聚焦时才加长 */
.chat-locator-line {
  display: block;
  width: 8px;
  height: 2px;
  border-radius: 2px;
  background: color-mix(in srgb, var(--text-muted) 70%, transparent);
  transition: width 0.12s ease, background 0.12s ease;
}

/* 当前阅读位置：保持与其它刻度相同长度与粗细，只把颜色加深为黑色 */
.chat-locator-tick.active .chat-locator-line {
  width: 8px;
  height: 2px;
  background: var(--text-primary);
}

/* 鼠标悬停或键盘聚焦时才加长刻度并加深颜色 */
.chat-locator-tick:hover .chat-locator-line,
.chat-locator-tick:focus-visible .chat-locator-line {
  width: 14px;
  background: var(--text-primary);
}

/* 悬停摘要卡片：仿 Codex，显示提问标题、回答片段与产物来源 */
.chat-locator-card {
  position: absolute;
  left: 24px;
  top: 50%;
  width: 286px;
  max-width: min(320px, calc(100vw - 96px));
  padding: 11px 13px 9px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel-bg);
  box-shadow: 0 10px 28px rgba(15, 23, 42, 0.16);
  transform: translateY(-50%);
  pointer-events: none;
  text-align: left;
  z-index: 8;
}

/* 靠近顶部时卡片下移，避免被裁切 */
.chat-locator-card.top {
  transform: translateY(-10%);
}

/* 靠近底部时卡片上移，避免超出底部 */
.chat-locator-card.flip {
  transform: translateY(-90%);
}

.chat-locator-card-title {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.45;
  color: var(--text-primary);
}

.chat-locator-card-body {
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  margin-top: 5px;
  font-size: 12px;
  line-height: 1.55;
  color: var(--text-secondary);
}

.chat-locator-card-foot {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 8px;
  font-size: 11.5px;
  color: var(--text-muted);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

/* 空状态欢迎区：宽屏时同步拉伸到与对话列一致，不再固定 840px */
.home {
  margin: auto;
  width: 100%;
  max-width: var(--page-content-max-width);
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  padding: 24px 0 20px;
}

.home-mark {
  /* 欢迎页品牌图标固定 48px 正方形，与标题间距保持一致 */
  width: 48px;
  height: 48px;
  /* 圆角与图标自带圆角比例一致，避免裁剪出方形外沿 */
  border-radius: 12px;
  /* 裁掉容器外多余透明区域 */
  overflow: hidden;
  /* 内部图标居中展示 */
  display: grid;
  place-items: center;
  /* 与下方欢迎标题保持 20px 间距 */
  margin-bottom: 20px;
}

.home h1 {
  margin: 0;
  font-size: clamp(22px, 2.4vw, 30px);
  font-weight: 500;
  letter-spacing: -0.02em;
  line-height: 1.35;
  color: var(--text-primary);
  max-width: 100%;
}

.home-sub {
  margin: 9px 0 0;
  max-width: 100%;
  font-size: 13.5px;
  color: var(--text-muted);
}

/* 对话流：随主区域宽度一起拉伸，只保留大屏可读上限，不再固定 840px */
.thread {
  width: 100%;
  max-width: var(--page-content-max-width);
  min-width: 0;
  margin: 0 auto;
  padding: 20px 0 12px;
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.msg {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.msg-role {
  font-size: 11.5px;
  color: var(--text-muted);
}

.msg.user {
  align-items: flex-end;
}

/* 用户消息纵向栈：正文气泡与附件卡片整体右对齐、最大宽度一致 */
.msg.user .user-stack {
  max-width: min(80%, 680px);
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
}

.msg.user .msg-body {
  max-width: 100%;
  min-width: 0;
  padding: 10px 14px;
  border-radius: 14px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  font-size: 14px;
  line-height: 1.65;
  white-space: pre-wrap;
  text-align: left;
}

/* 用户消息附件卡片列表：贴着气泡下方换行排列 */
.msg-attachments {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
}

.msg-attachment {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 240px;
  height: 26px;
  padding: 0 9px;
  border-radius: 8px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  color: var(--text-secondary);
  font-size: 11.5px;
}

.msg-attachment-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.msg-attachment-size {
  flex-shrink: 0;
  color: var(--text-muted);
  font-size: 10.5px;
}

.msg.assistant .msg-body {
  font-size: 14px;
  line-height: 1.8;
  color: var(--text-primary);
}

/* 阶段 21R：首条事件到达前的准备提示，说明正在连接 MCP 与整理上下文 */
.msg-preparing {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 5px 0;
  color: var(--text-secondary);
  font-size: 13px;
}

/* 准备状态旋转图标复用全局 spin 动画 */
.msg-preparing-spin {
  animation: spin 1s linear infinite;
  color: var(--accent);
}

/* 助手消息 Markdown 排版：容器不撑破消息流，长内容自动换行 */
.markdown-body {
  min-width: 0;
  max-width: 100%;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.markdown-body :deep(p) {
  margin: 0 0 10px;
}

.markdown-body :deep(p:last-child) {
  margin-bottom: 0;
}

.markdown-body :deep(h1),
.markdown-body :deep(h2),
.markdown-body :deep(h3),
.markdown-body :deep(h4) {
  margin: 14px 0 8px;
  line-height: 1.4;
}

.markdown-body :deep(h1) {
  font-size: 19px;
}

.markdown-body :deep(h2) {
  font-size: 17px;
}

.markdown-body :deep(h3) {
  font-size: 15px;
}

.markdown-body :deep(ul),
.markdown-body :deep(ol) {
  margin: 6px 0 10px;
  padding-left: 22px;
}

.markdown-body :deep(li) {
  margin: 2px 0;
}

.markdown-body :deep(blockquote) {
  margin: 8px 0;
  padding: 4px 12px;
  border-left: 3px solid var(--border-strong);
  color: var(--text-secondary);
  background: var(--bg-surface);
  border-radius: 0 6px 6px 0;
}

.markdown-body :deep(code) {
  font-family: 'Cascadia Code', 'Consolas', 'Courier New', monospace;
  font-size: 12.5px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
}

.markdown-body :deep(pre) {
  max-width: 100%;
  margin: 8px 0 10px;
  padding: 12px 14px;
  border-radius: 10px;
  overflow-x: auto;
  background: #1f2329;
  border: 1px solid var(--border);
}

/* 代码块自动折行，窗口放大或变窄时不出现整块内容截断 */
.markdown-body :deep(pre code) {
  padding: 0;
  border: none;
  background: transparent;
  color: #e6e6e6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* 表格在消息宽度内横向滚动，避免把整个聊天区撑宽 */
.markdown-body :deep(table) {
  display: block;
  max-width: 100%;
  overflow-x: auto;
  border-collapse: collapse;
  margin: 8px 0;
  font-size: 13px;
}

/* 消息内图片/图表不超出内容宽度 */
.markdown-body :deep(img),
.markdown-body :deep(svg),
.markdown-body :deep(video),
.markdown-body :deep(canvas) {
  max-width: 100%;
  height: auto;
}

/* 阶段 38：正文 Markdown 图片支持点击放大，悬停显示可点击手势 */
.msg-body.markdown-body :deep(img) {
  cursor: zoom-in;
}

.markdown-body :deep(th),
.markdown-body :deep(td) {
  border: 1px solid var(--border);
  padding: 6px 10px;
  text-align: left;
}

.markdown-body :deep(th) {
  background: var(--bg-surface);
  font-weight: 600;
}

.markdown-body :deep(a) {
  color: var(--accent);
  text-decoration: underline;
}

.markdown-body :deep(hr) {
  border: none;
  border-top: 1px solid var(--border);
  margin: 12px 0;
}

/* 底部输入区：内层宽度与对话列对齐，外层多留两侧 padding 的空间，窗口放大时一起拉伸 */
.composer-dock {
  flex-shrink: 0;
  width: 100%;
  max-width: var(--page-container-max-width);
  min-width: 0;
  margin: 0 auto;
  padding: 8px var(--page-padding-x) 16px;
}

/* 阶段 14C：检查点续跑提示条，位于输入框上方并与输入框同宽 */
.checkpoint-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 8px;
  padding: 8px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--panel-bg);
  font-size: 13px;
  color: var(--text-secondary);
}

.checkpoint-text {
  flex: 1;
  min-width: 0;
}

/* 阶段 21K：检查点历史版本下拉选择器 */
.checkpoint-version {
  flex-shrink: 0;
  padding: 4px 8px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-md);
  background: var(--panel-bg);
  color: var(--text-primary);
  font-size: 12px;
  cursor: pointer;
}

.checkpoint-resume,
.checkpoint-dismiss {
  flex-shrink: 0;
  padding: 4px 10px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-md);
  background: var(--panel-bg);
  color: var(--text-primary);
  font-size: 12px;
  cursor: pointer;
}

.checkpoint-resume {
  border-color: var(--accent);
  background: var(--accent);
  /* 深色主题 --accent 为浅色，文字必须跟随 --accent-text */
  color: var(--accent-text);
}

.checkpoint-resume:disabled,
.checkpoint-dismiss:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}


/* 阶段 20B：后台子 Agent 状态条 */
.background-runs-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
  padding: 7px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--panel-bg);
  font-size: 12.5px;
  color: var(--text-secondary);
  overflow: hidden;
}

.background-spin {
  flex-shrink: 0;
  color: var(--accent);
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.background-text {
  flex-shrink: 0;
  color: var(--text-muted);
}

.background-latest {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
}

/* 阶段 17C：计划审批条 */
.plan-approval-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 8px;
  padding: 8px 12px;
  border: 1px solid var(--accent);
  border-radius: var(--radius-lg);
  background: var(--panel-bg);
  font-size: 13px;
  color: var(--text-secondary);
}

.plan-approval-text {
  flex: 1;
  min-width: 0;
}

.plan-approve-btn,
.plan-replan-btn {
  flex-shrink: 0;
  padding: 4px 12px;
  border-radius: var(--radius-md);
  font-size: 12px;
  cursor: pointer;
}

.plan-approve-btn {
  border: 1px solid var(--accent);
  background: var(--accent);
  /* 深色主题 --accent 为浅色，文字必须跟随 --accent-text */
  color: var(--accent-text);
}

.plan-replan-btn {
  border: 1px solid var(--border-strong);
  background: var(--panel-bg);
  color: var(--text-primary);
}

.plan-approve-btn:disabled,
.plan-replan-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.composer {
  position: relative;
  min-width: 0;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-xl);
  background: var(--panel-bg);
  padding: 12px 14px 8px;
  box-shadow: 0 2px 14px rgba(0, 0, 0, 0.04);
  transition: border-color 0.12s ease;
}

:root[data-theme='dark'] .composer {
  box-shadow: none;
}

.composer:focus-within {
  border-color: rgba(0, 0, 0, 0.3);
}

:root[data-theme='dark'] .composer:focus-within {
  border-color: rgba(255, 255, 255, 0.3);
}

/* 输入框上方待发送附件预览条 */
.composer-attachments {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
}

/* 单个待发送附件胶囊 */
.pending-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 260px;
  height: 28px;
  padding: 0 4px 0 9px;
  border-radius: 9px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  color: var(--text-secondary);
  font-size: 12px;
}

.pending-chip-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pending-chip-size {
  flex-shrink: 0;
  font-size: 10.5px;
  color: var(--text-muted);
}

/* 移除附件按钮 */
.pending-chip-remove {
  width: 20px;
  height: 20px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  flex-shrink: 0;
}

.pending-chip-remove:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 附件选择错误提示 */
.attach-error {
  width: 100%;
  font-size: 11.5px;
  color: #d24b4b;
}

/* 阶段 22：运行中待注入引导消息队列（输入框上方胶囊） */
.steer-queue {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-bottom: 8px;
}

/* 单条待注入引导胶囊 */
.steer-chip {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  height: 28px;
  padding: 0 9px;
  border-radius: 9px;
  border: 1px dashed var(--border);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: 12px;
}

/* 「引导」小标签 */
.steer-chip-tag {
  flex-shrink: 0;
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--accent);
  color: var(--accent-text);
  font-size: 10.5px;
  line-height: 1.4;
}

/* 引导正文（单行省略，悬停 title 看全文） */
.steer-chip-text {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 等待注入状态提示 */
.steer-chip-hint {
  flex-shrink: 0;
  font-size: 10.5px;
  color: var(--text-muted);
}

/* 阶段 22B：强行引导进行中的胶囊高亮（等待旧流中断后立即发送） */
.steer-chip.is-forcing {
  border-style: solid;
  border-color: var(--accent);
}

.steer-chip.is-forcing .steer-chip-hint {
  color: var(--accent);
}

/* 加号菜单锚点 */
.plus-wrap {
  position: relative;
}

/* 加号按钮展开态高亮 */
.c-icon.active {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 点击空白关闭加号菜单的遮罩 */
.plus-backdrop {
  position: fixed;
  inset: 0;
  z-index: 72;
}

/* 加号附件菜单：在按钮上方展开 */
.plus-menu {
  position: absolute;
  left: 0;
  bottom: calc(100% + 8px);
  z-index: 73;
  width: 264px;
  max-width: calc(100vw - 48px);
  padding: 6px;
  border-radius: 14px;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  box-shadow: 0 14px 40px rgba(0, 0, 0, 0.18);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

/* 菜单项：图标 + 两行说明 */
.plus-item {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  width: 100%;
  padding: 8px 9px;
  border: none;
  border-radius: 10px;
  background: transparent;
  color: var(--text-secondary);
  text-align: left;
  font-family: inherit;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.plus-item:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.plus-item-icon {
  flex-shrink: 0;
  margin-top: 2px;
  color: var(--text-muted);
}

.plus-item-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.plus-item-title {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-primary);
}

.plus-item-desc {
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.4;
}

.composer textarea {
  width: 100%;
  min-height: 40px;
  resize: none;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text-primary);
  font-family: inherit;
  font-size: 14px;
  line-height: 1.6;
}

.composer textarea::placeholder {
  color: var(--text-muted);
}

.composer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 6px;
  min-width: 0;
}

.composer-left,
.composer-right {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

/* 窄窗口下底栏允许折行，操作按钮不被挤出输入框 */
.composer-left {
  /* 占满右侧模型/发送按钮之外的全部可用宽度，窄聊天下在自身内部换行而不是盖住右侧按钮 */
  flex: 1 1 0;
  flex-wrap: wrap;
}

.composer-right {
  flex-shrink: 0;
}

/* 阶段 17D：项目规则来源徽标与浮层 */
.rule-source-wrap {
  position: relative;
}

.rule-chip {
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
}

.rule-chip:hover,
.rule-chip.active {
  color: var(--text);
  border-color: var(--accent, #4f7cff);
}

.rule-pop {
  position: absolute;
  left: 0;
  bottom: 36px;
  z-index: 30;
  min-width: 240px;
  max-width: 360px;
  max-height: 240px;
  overflow: auto;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--panel-bg);
  box-shadow: 0 10px 28px rgba(15, 23, 42, 0.18);
}

.rule-pop-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
  margin-bottom: 8px;
}

.rule-pop-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 4px 0;
  font-size: 12px;
}

.rule-pop-path {
  color: var(--text);
  word-break: break-all;
}

.rule-pop-meta {
  flex-shrink: 0;
  color: var(--text-secondary);
}

/* 阶段 21I：斜杠技能面板（浮在输入框上方，与规则浮层同一视觉语言） */
.slash-menu {
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: calc(100% - 4px);
  z-index: 40;
  max-height: 280px;
  overflow-y: auto;
  padding: 6px;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg, 12px);
  background: var(--panel-bg);
  box-shadow: 0 12px 32px rgba(15, 23, 42, 0.18);
}

.slash-menu-head {
  padding: 6px 10px 4px;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-secondary);
}

.slash-empty {
  padding: 10px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.slash-item {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  width: 100%;
  padding: 8px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  text-align: left;
  cursor: pointer;
}

.slash-item.active {
  background: var(--hover-bg, rgba(59, 130, 246, 0.08));
}

.slash-item-icon {
  flex-shrink: 0;
  margin-top: 2px;
  color: var(--primary, #3b82f6);
}

.slash-item-body {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
}

.slash-item-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}

.slash-item-desc {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

/* 窄窗口 / 高缩放比例下的自适应规则 */
@media (max-width: 720px) {
  .msg.user .user-stack {
    max-width: 92%;
  }

  .home h1 {
    font-size: 22px;
  }

  .composer-bar {
    flex-wrap: wrap;
  }
}

.c-icon {
  width: 30px;
  height: 30px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.c-icon:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.c-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s ease, color 0.12s ease;
}

.c-chip:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.model-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #4d6bfe;
  flex-shrink: 0;
}

.c-send {
  width: 30px;
  height: 30px;
  margin-left: 4px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 50%;
  background: var(--accent);
  color: var(--accent-text);
  cursor: pointer;
  transition: opacity 0.12s ease;
}

.c-send:hover:not(:disabled) {
  opacity: 0.82;
}

.c-send:disabled {
  opacity: 0.28;
  cursor: not-allowed;
}

/* 工具调用卡片 */
.tool-row {
  align-self: flex-start;
  max-width: 100%;
  min-width: 240px;
  padding: 8px 12px;
  border-radius: 12px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  font-size: 12.5px;
  color: var(--text-secondary);
}

.tool-head {
  display: flex;
  align-items: center;
  gap: 7px;
}

.tool-name {
  font-family: 'Cascadia Code', 'Consolas', 'Courier New', monospace;
  font-size: 12px;
  color: var(--text-primary);
  word-break: break-all;
}

.tool-status {
  margin-left: auto;
  font-size: 11.5px;
  color: var(--text-muted);
  white-space: nowrap;
}

.tool-row.success .tool-status {
  color: #2f9e5b;
}

.tool-row.error .tool-status {
  color: #d24b4b;
}

.tool-row.pending-permission .tool-status {
  color: #c58221;
}

.tool-details {
  margin-top: 6px;
}

.tool-details summary {
  cursor: pointer;
  font-size: 11.5px;
  color: var(--text-muted);
  user-select: none;
}

.tool-details pre {
  margin: 6px 0 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  font-size: 11.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 180px;
  overflow: auto;
}

/* 权限确认弹窗 */
.perm-mask {
  position: fixed;
  inset: 0;
  z-index: 90;
  background: rgba(0, 0, 0, 0.32);
  display: grid;
  place-items: center;
  padding: 24px;
}

.perm-dialog {
  width: 100%;
  max-width: 420px;
  max-height: calc(100vh - 48px);
  overflow-y: auto;
  padding: 22px 22px 18px;
  border-radius: var(--radius-xl);
  background: var(--panel-bg);
  border: 1px solid var(--border);
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.18);
}

/* 阶段 16D：子 Agent 合并审批需要展示 diff，弹窗加宽 */
.perm-dialog.wide {
  max-width: 720px;
}

/* 阶段 16D：diff 预览区域 */
.perm-diff {
  margin-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.perm-diff-files {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.perm-diff-file {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 7px;
  border-radius: 6px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  font-size: 11px;
  color: var(--text-secondary);
  word-break: break-all;
}

.perm-diff-file em {
  font-style: normal;
  opacity: 0.75;
}

.perm-diff-file.added em {
  color: #1f9d55;
}

.perm-diff-file.deleted em {
  color: #d64545;
}

.perm-diff-patch {
  margin: 0;
  max-height: 260px;
  overflow: auto;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  font-family: 'Cascadia Code', 'Consolas', 'Courier New', monospace;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-secondary);
  white-space: pre;
}

.perm-diff-truncated {
  margin: 0;
  font-size: 11px;
  color: var(--text-tertiary, var(--text-secondary));
}

.perm-icon {
  width: 36px;
  height: 36px;
  border-radius: 10px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  display: grid;
  place-items: center;
  color: var(--text-secondary);
}

.perm-dialog h3 {
  margin: 14px 0 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
}

.perm-tool {
  margin: 8px 0 0;
  font-family: 'Cascadia Code', 'Consolas', 'Courier New', monospace;
  font-size: 12px;
  color: var(--text-secondary);
  word-break: break-all;
}

.perm-summary {
  margin: 8px 0 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-secondary);
}

/* 工作区越界授权：目标绝对路径单独高亮展示 */
.perm-target {
  margin: 8px 0 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  font-family: 'Cascadia Code', 'Consolas', 'Courier New', monospace;
  font-size: 12px;
  line-height: 1.55;
  color: var(--text-primary);
  word-break: break-all;
}

.perm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 18px;
}

.perm-btn {
  height: 32px;
  padding: 0 14px;
  border-radius: 9px;
  font-size: 13px;
  cursor: pointer;
  border: 1px solid var(--border);
  transition: opacity 0.12s ease, background 0.12s ease;
}

.perm-btn.deny {
  background: transparent;
  color: var(--text-primary);
}

.perm-btn.deny:hover {
  background: var(--bg-hover);
}

.perm-btn.allow {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-text);
}

.perm-btn.allow:hover {
  opacity: 0.85;
}

/* 始终允许按钮：次要强调色，和允许一次区分开 */
.perm-btn.always {
  background: var(--bg-surface);
  border-color: var(--accent);
  color: var(--accent);
}

.perm-btn.always:hover {
  background: var(--bg-hover);
}

/* 拖拽上传浮层：覆盖聊天页，虚线框提示松开上传 */
.chat-page {
  position: relative;
}

.drop-overlay {
  position: absolute;
  inset: 10px;
  z-index: 40;
  display: grid;
  place-items: center;
  border: 2px dashed var(--border-strong);
  border-radius: 20px;
  background: color-mix(in srgb, var(--panel-bg) 84%, transparent);
  backdrop-filter: blur(3px);
  pointer-events: none;
}

.drop-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  text-align: center;
}

.drop-icon {
  width: 56px;
  height: 56px;
  display: grid;
  place-items: center;
  border-radius: 16px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  color: var(--text-secondary);
  margin-bottom: 2px;
}

.drop-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.drop-desc {
  font-size: 12.5px;
  color: var(--text-muted);
}

.drop-fade-enter-active,
.drop-fade-leave-active {
  transition: opacity 0.14s ease;
}

.drop-fade-enter-from,
.drop-fade-leave-to {
  opacity: 0;
}

/* 输入区顶部：当前绑定智能体提示条 */
.active-agent-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
  padding: 5px 8px;
  border-radius: 9px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  color: var(--text-secondary);
  font-size: 12px;
  min-width: 0;
}

.active-agent-label {
  color: var(--text-muted);
  flex-shrink: 0;
}

.active-agent-name {
  color: var(--text-primary);
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 阶段 33：自动匹配专家徽标 */
.agent-source-badge {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--accent, #2563eb);
  background: color-mix(in srgb, var(--accent, #2563eb) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--accent, #2563eb) 30%, var(--border));
}

.active-agent-model {
  color: var(--text-muted);
  font-size: 11.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.flex-spacer {
  flex: 1;
}

.agent-exit-btn {
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11.5px;
  padding: 2px 6px;
  border-radius: 6px;
  cursor: pointer;
  flex-shrink: 0;
}

.agent-exit-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 待发送图片：只保留方形缩略图，不显示文件名与大小文字 */
.pending-chip.has-thumb {
  position: relative;
  width: 46px;
  height: 46px;
  max-width: none;
  padding: 0;
  gap: 0;
  border-radius: 10px;
  overflow: visible;
}

.pending-thumb-btn {
  width: 46px;
  height: 46px;
  padding: 0;
  border: none;
  border-radius: 10px;
  overflow: hidden;
  background: var(--bg-raised);
  cursor: zoom-in;
  flex-shrink: 0;
}

.pending-thumb {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

/* 图片方块右上角的移除按钮：默认隐藏，悬停/聚焦显示 */
.pending-chip.has-thumb .pending-chip-remove {
  position: absolute;
  top: -6px;
  right: -6px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: rgba(17, 24, 39, 0.78);
  color: #fff;
  opacity: 0;
  transition: opacity 0.12s ease, background 0.12s ease;
}

.pending-chip.has-thumb:hover .pending-chip-remove,
.pending-chip.has-thumb:focus-within .pending-chip-remove {
  opacity: 1;
}

.pending-chip.has-thumb .pending-chip-remove:hover {
  background: rgba(17, 24, 39, 0.95);
  color: #fff;
}

/* 消息内图片缩略图网格 */
.msg-images {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  max-width: 100%;
}

.msg-image-btn {
  width: 132px;
  height: 132px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 12px;
  overflow: hidden;
  background: var(--bg-surface);
  cursor: zoom-in;
  transition: transform 0.14s ease, box-shadow 0.14s ease;
}

.msg-images .msg-image-btn:only-child {
  width: 176px;
  height: 176px;
}

.msg-image-btn img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.msg-image-btn:hover {
  transform: translateY(-1px);
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.14);
}

/* 阶段 19D：会话内产物卡片（图片缩略图 + 文件卡片） */
.msg-artifacts {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 8px;
}

.msg-artifact-images {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.msg-artifact-images .msg-image-btn {
  width: 120px;
  height: 120px;
}

.msg-artifact-images .msg-image-btn:only-child {
  width: 160px;
  height: 160px;
}

.msg-artifact-files {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.msg-artifact-file {
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: 360px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-surface);
  color: var(--text-primary);
  cursor: pointer;
  text-align: left;
  transition: background 0.12s ease, border-color 0.12s ease;
}

.msg-artifact-file:hover {
  background: var(--bg-hover);
  border-color: var(--text-muted);
}

.msg-artifact-file-name {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.msg-artifact-file-action {
  flex-shrink: 0;
  color: var(--text-muted);
}

/* 产物文件预览弹窗 */
.artifact-preview-mask {
  position: fixed;
  inset: 0;
  z-index: 200;
  display: grid;
  place-items: center;
  background: rgba(0, 0, 0, 0.5);
}

.artifact-preview-dialog {
  display: flex;
  flex-direction: column;
  width: min(900px, calc(100vw - 48px));
  max-height: calc(100vh - 72px);
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--panel-bg);
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.28);
  overflow: hidden;
}

.artifact-preview-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--border);
}

.artifact-preview-head-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.artifact-preview-side-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--panel-bg);
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
}

.artifact-preview-side-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.artifact-preview-title {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.artifact-preview-body {
  flex: 1;
  min-height: 0;
  height: min(74vh, 720px);
  overflow: hidden;
  display: flex;
}

.artifact-preview-iframe {
  width: 100%;
  height: 60vh;
  border: none;
  background: #fff;
}

.artifact-preview-text {
  margin: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

.artifact-preview-truncated {
  margin: 0;
  padding: 8px 16px 12px;
  font-size: 12px;
  color: var(--text-muted);
  border-top: 1px solid var(--border);
}

/* 消息操作按钮：默认隐藏，悬停消息或聚焦时浮现 */
.msg-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-top: 4px;
  opacity: 0;
  transition: opacity 0.12s ease;
}

/* 阶段 35：操作行内的用量与完成信息：紧跟复制 / 分支按钮之后，随操作行一起悬停显示 */
.msg-meta {
  display: inline-flex;
  align-items: center;
  min-width: 0;
  margin-left: 4px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 信息项分隔点 */
.msg-meta-sep {
  margin: 0 5px;
}

/* 阶段 35：用户消息发送时间：排在操作按钮后面，随操作行悬停显示 */
.msg-user-time {
  margin-left: 4px;
  font-size: 11px;
  line-height: 1.4;
  color: var(--text-muted);
  white-space: nowrap;
}

.msg:hover .msg-actions,
.msg-actions:focus-within {
  opacity: 1;
}

/* 阶段 40：已选中的反馈按钮高亮 */
.msg-action-btn.feedback-active {
  color: #16a34a;
  background: rgba(22, 163, 74, 0.1);
}

.msg-action-btn.feedback-active.down {
  color: #dc2626;
  background: rgba(220, 38, 38, 0.1);
}

/* 阶段 40：差评原因选择面板 */
.feedback-panel {
  margin-top: 8px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-subtle, var(--bg-hover));
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-width: 560px;
}

.feedback-reasons {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.feedback-chip {
  padding: 3px 9px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--panel-bg);
  color: var(--text-secondary);
  font-size: 11.5px;
  cursor: pointer;
}

.feedback-chip.active {
  border-color: rgba(220, 38, 38, 0.45);
  background: rgba(220, 38, 38, 0.1);
  color: #dc2626;
}

.feedback-note {
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--panel-bg);
  color: var(--text);
  font-size: 12px;
  outline: none;
}

.feedback-actions {
  display: flex;
  gap: 8px;
}

.feedback-btn {
  height: 28px;
  padding: 0 12px;
  border: none;
  border-radius: 8px;
  background: #dc2626;
  color: #fff;
  font-size: 12px;
  cursor: pointer;
}

.feedback-btn.ghost {
  background: transparent;
  color: var(--text-secondary);
  border: 1px solid var(--border);
}

.msg.user .msg-actions {
  margin-top: 0;
  justify-content: flex-end;
}

.msg-action-btn {
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.msg-action-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 流式生成中的停止按钮 */
.c-send.stop {
  background: var(--text-primary);
  color: var(--panel-bg);
}

.c-send.stop:hover {
  opacity: 0.82;
}

.c-send.stop:active {
  transform: scale(0.94);
}
</style>
