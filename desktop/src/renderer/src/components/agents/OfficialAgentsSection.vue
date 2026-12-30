<template>
  <!-- 阶段 27：官方智能体区（普通用户只读体验；平台管理员/开发者可发布管理） -->
  <section class="oa-section">
    <!-- 顶部工具栏：左侧说明文案，右侧平台管理员发布入口 -->
    <div class="oa-toolbar">
      <p class="oa-hint">平台官方发布的智能体，只读查看能力并直接开始对话；所需官方 MCP / Skill 需先在市场订阅安装。</p>
      <!-- 平台管理员/开发者发布入口 -->
      <button v-if="canManage" class="oa-btn primary" type="button" @click="openCreate">
        <Plus :size="14" :stroke-width="2" />
        <span>发布官方智能体</span>
      </button>
    </div>

    <!-- 阶段 27 修复：发布/编辑保存成功后的明确反馈，避免保存后看不出是否生效 -->
    <div v-if="noticeMessage" class="oa-notice" role="status">{{ noticeMessage }}</div>

    <!-- 普通用户只读列表加载中 -->
    <div v-if="loading && agents.length === 0" class="oa-empty">正在读取官方智能体…</div>
    <!-- 普通用户空状态 -->
    <div v-else-if="agents.length === 0" class="oa-empty">{{ loadError || '平台还没有发布官方智能体。' }}</div>
    <!-- 只读卡片列表 -->
    <div v-else class="oa-grid">
      <article v-for="agent in agents" :key="agent.id" class="oa-card">
        <!-- 卡片头：图标 + 名称/官方徽标 + 简介 -->
        <div class="oa-card-head">
          <div class="oa-avatar">{{ agent.icon || '🤖' }}</div>
          <div class="oa-title">
            <div class="oa-name-row">
              <h3>{{ agent.name }}</h3>
              <span class="oa-badge">官方</span>
            </div>
            <p class="oa-desc">{{ agent.description || '官方智能体' }}</p>
          </div>
        </div>
        <!-- 能力摘要：折叠态只展示模型与能力数量，不逐个拉出能力名称，避免所有卡片都被展开 -->
        <div class="oa-tags">
          <span class="oa-tag">
            <Cpu :size="12" :stroke-width="1.8" />
            {{ agent.modelName || '跟随当前模型' }}
          </span>
          <!-- 能力数量摘要：点「查看能力」后才展开当前卡片的完整能力清单 -->
          <span v-if="allCapabilities(agent).length > 0" class="oa-tag" :class="{ missing: !agent.ready }">
            <Wrench :size="12" :stroke-width="1.8" />
            MCP {{ (agent.mcpCapabilities || []).length }} · Skill {{ (agent.skillCapabilities || []).length }}
          </span>
        </div>
        <!-- 展开后的能力详情：只属于当前展开的这张卡片 -->
        <div v-if="isExpanded(agent)" class="oa-detail">
          <!-- 阶段 34：能力清单收进展开区，其他卡片保持折叠摘要 -->
          <div v-if="allCapabilities(agent).length > 0" class="oa-detail-block">
            <div class="oa-detail-label">已引用能力（{{ allCapabilities(agent).length }}）</div>
            <div class="oa-tags">
              <span
                v-for="cap in allCapabilities(agent)"
                :key="cap.itemType + cap.itemId"
                class="oa-tag"
                :class="{ missing: !cap.subscribed }"
              >
                <Wrench v-if="cap.itemType === 'mcp'" :size="12" :stroke-width="1.8" />
                <Sparkles v-else :size="12" :stroke-width="1.8" />
                {{ cap.itemType === 'mcp' ? 'MCP' : 'Skill' }} · {{ cap.name }} · {{ cap.subscribed ? '已订阅' : '未订阅' }}
              </span>
            </div>
          </div>
          <div v-if="agent.capabilityNotes" class="oa-detail-block">
            <div class="oa-detail-label">能力与使用说明</div>
            <div class="oa-detail-text">{{ agent.capabilityNotes }}</div>
          </div>
          <div class="oa-detail-block">
            <div class="oa-detail-label">角色定位摘要</div>
            <div class="oa-detail-text">{{ agent.promptPreview || '未提供摘要' }}</div>
          </div>
          <div class="oa-detail-block">
            <div class="oa-detail-label">发布信息</div>
            <div class="oa-detail-text">
              {{ agent.publisherName || '云栖官方' }} · 最近发布 {{ formatDate(agent.publishedAt || '') }}
              <template v-if="agent.updatedAt && agent.updatedAt !== agent.publishedAt">
                · 更新于 {{ formatDate(agent.updatedAt) }}
              </template>
            </div>
          </div>
        </div>
        <!-- 缺失订阅提示 -->
        <div v-if="!agent.ready" class="oa-missing">
          缺少订阅：{{ agent.missingCapabilities.join('、') }}，请到「插件与技能」市场订阅并安装后再开始对话。
        </div>
        <!-- 当前卡片操作提示 -->
        <div v-if="actionMessageId === agent.id && actionMessage" class="oa-action-msg">{{ actionMessage }}</div>
        <!-- 操作区 -->
        <div class="oa-actions">
          <button class="oa-btn primary small" type="button" :disabled="startingId === agent.id" @click="startAgent(agent)">
            <MessageSquarePlus :size="14" :stroke-width="1.9" />
            <span>{{ startingId === agent.id ? '准备中…' : '开始对话' }}</span>
          </button>
          <button class="oa-btn small" type="button" @click="toggleDetail(agent.id)">
            {{ isExpanded(agent) ? '收起能力' : '查看能力' }}
          </button>
        </div>
      </article>
    </div>

    <!-- 管理员/开发者：已发布官方智能体管理 -->
    <div v-if="canManage" class="oa-admin">
      <div class="oa-admin-title">官方智能体管理（{{ adminItems.length }}）</div>
      <div v-if="adminItems.length === 0" class="oa-empty">还没有官方智能体，点右上角「发布官方智能体」创建。</div>
      <div v-else class="oa-admin-list">
        <div v-for="item in adminItems" :key="item.id" class="oa-admin-item">
          <div class="oa-admin-main">
            <div class="oa-admin-name">
              <span>{{ item.icon || '🤖' }}</span>
              <span>{{ item.name }}</span>
              <span class="oa-status" :class="item.status">{{ item.status === 'published' ? '已发布' : '已下架' }}</span>
            </div>
            <div class="oa-admin-meta">
              <span>能力：MCP {{ item.mcpCapabilities.length }} / Skill {{ item.skillCapabilities.length }}</span>
              <!-- 失效引用提示：源头官方条目已删除但智能体还引用着，编辑时自动移除 -->
              <span v-if="missingRefCount(item) > 0" class="oa-admin-meta-warn">
                失效引用 {{ missingRefCount(item) }} 条（编辑保存时自动移除）
              </span>
              <span>模型：{{ item.modelName || '跟随当前模型' }}</span>
              <span>最近发布：{{ formatDate(item.publishedAt || '') }}</span>
              <span>更新：{{ formatDate(item.updatedAt || '') }}</span>
            </div>
          </div>
          <button class="oa-btn small" type="button" @click="openEdit(item)">编辑</button>
          <button class="oa-btn small danger" type="button" @click="removeAgent(item)">删除</button>
        </div>
      </div>
    </div>

    <!-- 发布/编辑官方智能体弹窗 -->
    <div v-if="modalOpen" class="oa-modal-mask" @mousedown.self="modalOpen = false">
      <div class="oa-modal" role="dialog" aria-modal="true" :aria-label="modalTitle">
        <div class="oa-modal-head">
          <h3>{{ modalTitle }}</h3>
          <button class="oa-icon-btn" type="button" title="关闭" @click="modalOpen = false">
            <X :size="16" :stroke-width="1.9" />
          </button>
        </div>
        <div class="oa-modal-body">
          <!-- 基本信息 -->
          <div class="oa-form-row">
            <label class="oa-field">
              <span>图标（Emoji）</span>
              <input v-model="form.icon" type="text" maxlength="8" placeholder="🤖" />
            </label>
            <label class="oa-field wide">
              <span>名称</span>
              <input v-model="form.name" type="text" maxlength="80" placeholder="例如：房产估价专家" />
            </label>
          </div>
          <label class="oa-field">
            <span>简介</span>
            <input v-model="form.description" type="text" maxlength="200" placeholder="一句话说明官方智能体定位" />
          </label>
          <label class="oa-field">
            <span>系统提示词（仅运行时按订阅门控下发，普通用户只看摘要）</span>
            <textarea v-model="form.systemPrompt" rows="5" maxlength="12000" placeholder="填写完整系统提示词" />
          </label>
          <!-- 模型与温度 -->
          <div class="oa-form-row">
            <label class="oa-field">
              <span>模型 ID（可空：跟随用户当前模型）</span>
              <input v-model="form.modelId" type="text" maxlength="120" placeholder="例如 deepseek-chat" />
            </label>
            <label class="oa-field">
              <span>模型显示名</span>
              <input v-model="form.modelName" type="text" maxlength="120" placeholder="例如 DeepSeek Chat" />
            </label>
            <label class="oa-field">
              <span>状态</span>
              <select v-model="form.status">
                <option value="published">直接发布</option>
                <option value="offline">暂存下架</option>
              </select>
            </label>
          </div>
          <label class="oa-field">
            <span>采样温度：{{ Number(form.temperature).toFixed(2) }}</span>
            <input v-model.number="form.temperature" type="range" min="0" max="1" step="0.05" />
          </label>
          <!-- 引用官方 MCP -->
          <div class="oa-field">
            <span>引用的官方 MCP（按方案 A：用户需自行订阅并安装后才能使用）</span>
            <div class="oa-pick-list">
              <div v-if="optionsLoading" class="oa-pick-empty">正在读取官方 MCP…</div>
              <div v-else-if="mcpOptions.length === 0" class="oa-pick-empty">暂无可引用的官方 MCP</div>
              <label v-for="item in mcpOptions" :key="item.itemId" class="oa-pick-item">
                <input type="checkbox" :checked="form.mcpItemIds.includes(item.itemId)" @change="toggleItem('mcp', item.itemId)" />
                <span>{{ item.name }}</span>
                <span class="oa-pick-meta">{{ item.publisher || '云栖官方' }}</span>
              </label>
            </div>
          </div>
          <!-- 引用官方 Skill -->
          <div class="oa-field">
            <span>引用的官方 Skill</span>
            <div class="oa-pick-list">
              <div v-if="optionsLoading" class="oa-pick-empty">正在读取官方 Skill…</div>
              <div v-else-if="skillOptions.length === 0" class="oa-pick-empty">暂无可引用的官方 Skill</div>
              <label v-for="item in skillOptions" :key="item.itemId" class="oa-pick-item">
                <input type="checkbox" :checked="form.skillItemIds.includes(item.itemId)" @change="toggleItem('skill', item.itemId)" />
                <span>{{ item.name }}</span>
                <span class="oa-pick-meta">{{ item.publisher || '云栖官方' }}</span>
              </label>
            </div>
          </div>
          <label class="oa-field">
            <span>能力与使用说明（用户只读可见）</span>
            <textarea v-model="form.capabilityNotes" rows="3" maxlength="3000" placeholder="说明这个智能体擅长什么、需要哪些能力" />
          </label>
          <!-- 失效引用提示：源条目被删除或下架时已自动移除，保存后云端同步清理 -->
          <div v-if="staleNotice" class="oa-stale-warn">{{ staleNotice }}</div>
          <!-- 保存提示 -->
          <div v-if="modalMessage" class="oa-action-msg">{{ modalMessage }}</div>
        </div>
        <div class="oa-modal-foot">
          <button class="oa-btn" type="button" @click="modalOpen = false">取消</button>
          <button class="oa-btn primary" type="button" :disabled="saving" @click="saveAgent">
            {{ saveLabel }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
// 阶段 27：官方智能体区组件逻辑
import { computed, onMounted, reactive, ref } from 'vue'
// 图标
import { Cpu, MessageSquarePlus, Plus, Sparkles, Wrench, X } from 'lucide-vue-next'
// 共享类型
import type {
  OfficialAgentAdminView,
  OfficialAgentCapability,
  OfficialAgentInput,
  OfficialAgentView
} from '@shared/models'
// 主进程接口
import { desktopApi } from '../../api'
// 全局确认弹窗
import { askConfirm } from '../../composables/confirm'
// 当前登录状态
import { useAuthStore } from '../../stores/auth'
// 智能体共享仓库：保存官方智能体后刷新本机只读副本，聊天页当前智能体条带同步最新名称/模型
import { useAgentsStore } from '../../stores/agents'

// 自定义事件：开始对话成功后通知父组件绑定只读智能体配置；列表刷新后回传数量给页签角标
const emit = defineEmits<{ (e: 'started', localAgentId: string): void; (e: 'count', total: number): void }>()

// 认证仓库
const auth = useAuthStore()
// 智能体共享仓库
const agentsStore = useAgentsStore()
// 是否有官方智能体发布管理权限（平台管理员与开发者都具备 platform.market.upload）
const canManage = computed(() => auth.hasPermission('platform.market.upload'))
// 普通用户只读列表
const agents = ref<OfficialAgentView[]>([])
// 管理端完整列表
const adminItems = ref<OfficialAgentAdminView[]>([])
// 加载中
const loading = ref(false)
// 读取错误
const loadError = ref('')
// 展开详情的卡片 ID
const expandedId = ref('')
// 正在开始的卡片 ID
const startingId = ref('')
// 当前操作消息所属卡片
const actionMessageId = ref('')
// 操作消息文本
const actionMessage = ref('')

// 发布/编辑弹窗
const modalOpen = ref(false)
// 正在保存
const saving = ref(false)
// 弹窗内提示
const modalMessage = ref('')
// 失效引用自动清理提示（例如引用的官方 MCP 已被删除）
const staleNotice = ref('')
// 阶段 27 修复：发布/编辑成功后的全局成功提示
const noticeMessage = ref('')
// 可引用官方 MCP 选项
const mcpOptions = ref<Array<{ itemId: string; name: string; publisher: string }>>([])
// 可引用官方 Skill 选项
const skillOptions = ref<Array<{ itemId: string; name: string; publisher: string }>>([])
// 选项加载中
const optionsLoading = ref(false)
// 编辑中的官方智能体 ID
const editingId = ref('')
// 表单
const form = reactive({
  name: '',
  icon: '🤖',
  description: '',
  systemPrompt: '',
  modelId: '',
  modelName: '',
  temperature: 0.7,
  mcpItemIds: [] as string[],
  skillItemIds: [] as string[],
  capabilityNotes: '',
  status: 'published' as 'published' | 'offline'
})

// 弹窗标题
const modalTitle = computed(() => (editingId.value ? '编辑官方智能体' : '发布官方智能体'))
// 弹窗底部主按钮文案：明确「保存即发布/下架」，避免用户以为只是存草稿
const saveLabel = computed(() => {
  // 保存中统一提示
  if (saving.value) return form.status === 'published' ? '发布中…' : '保存中…'
  // 编辑已发布官方智能体
  if (editingId.value) return form.status === 'published' ? '保存并发布更新' : '保存并下架'
  // 新建官方智能体
  return form.status === 'published' ? '立即发布' : '暂存下架'
})

/** 合并官方智能体的 MCP 与 Skill 能力列表。 */
function allCapabilities(agent: OfficialAgentView): OfficialAgentCapability[] {
  // 返回合并结果
  return [...(agent.mcpCapabilities || []), ...(agent.skillCapabilities || [])]
}

/** 格式化时间。 */
function formatDate(value: string): string {
  // 空值
  if (!value) return '-'
  // 转日期
  const date = new Date(value)
  // 非法值原样返回
  if (Number.isNaN(date.getTime())) return value
  // 本地时间
  return date.toLocaleString('zh-CN', { hour12: false })
}

/** 阶段 34：判断当前卡片是否处于展开状态；空 ID 不允许匹配，避免所有卡片同时展开。 */
function isExpanded(agent: OfficialAgentView): boolean {
  // 只有非空 ID 且与展开 ID 一致时才展开当前这张卡片
  return Boolean(agent.id) && expandedId.value === agent.id
}

/** 统计管理端视图里已失效的引用数量（MCP + Skill）。 */
function missingRefCount(agent: OfficialAgentAdminView): number {
  // 合并云端标记的失效引用 ID 数量
  return (agent.missingMcpItemIds || []).length + (agent.missingSkillItemIds || []).length
}

/** 从表单中移除指定的失效引用，并生成可见提示；返回实际移除数量。 */
function removeStaleRefs(staleMcp: string[], staleSkill: string[]): number {
  // 实际命中的失效 MCP 数量
  const hitMcp = form.mcpItemIds.filter((id) => staleMcp.includes(id))
  // 实际命中的失效 Skill 数量
  const hitSkill = form.skillItemIds.filter((id) => staleSkill.includes(id))
  // 总移除数量
  const total = hitMcp.length + hitSkill.length
  // 没有失效引用时直接返回
  if (total === 0) return 0
  // 过滤掉失效 MCP 引用
  if (hitMcp.length > 0) form.mcpItemIds = form.mcpItemIds.filter((id) => !staleMcp.includes(id))
  // 过滤掉失效 Skill 引用
  if (hitSkill.length > 0) form.skillItemIds = form.skillItemIds.filter((id) => !staleSkill.includes(id))
  // 拼出提示文案，说明是哪类条目已失效以及保存后生效
  const parts: string[] = []
  // MCP 部分
  if (hitMcp.length > 0) parts.push(`MCP ${hitMcp.length} 条`)
  // Skill 部分
  if (hitSkill.length > 0) parts.push(`Skill ${hitSkill.length} 条`)
  // 写入弹窗提示
  staleNotice.value = `已自动移除 ${parts.join('、')}失效引用（对应官方条目已被删除或下架），保存后生效。`
  // 返回移除数量
  return total
}

/** 展开或收起能力详情。 */
function toggleDetail(id: string): void {
  // 空 ID 无法定位单个卡片，直接忽略
  if (!id) return
  // 已展开则收起，否则展开当前
  expandedId.value = expandedId.value === id ? '' : id
}

/** 读取官方智能体列表（普通用户 + 管理端）。 */
async function loadAgents(): Promise<void> {
  // 未登录清空
  if (!auth.userId) {
    // 清空只读列表
    agents.value = []
    // 清空管理列表
    adminItems.value = []
    // 通知父组件数量归零
    emit('count', 0)
    return
  }
  // 标记加载中
  loading.value = true
  try {
    // 读取只读列表
    const result = await desktopApi.officialAgents.list()
    // 记录错误
    loadError.value = result.ok ? '' : result.message || '读取官方智能体失败'
    // 更新列表
    agents.value = result.items || []
    // 通知父组件页签角标数量
    emit('count', agents.value.length)
    // 有管理权限时读取管理端配置
    if (canManage.value) {
      // 调管理列表
      const adminResult = await desktopApi.officialAgents.adminList()
      // 成功才更新
      if (adminResult.ok) adminItems.value = adminResult.items || []
    }
  } finally {
    // 结束加载
    loading.value = false
  }
}

/** 开始官方智能体会话：走主进程订阅门控与本机安装检查。 */
async function startAgent(agent: OfficialAgentView): Promise<void> {
  // 记录当前卡片提示
  actionMessageId.value = agent.id
  // 清空旧提示
  actionMessage.value = ''
  // 标记准备中
  startingId.value = agent.id
  try {
    // 调主进程开始
    const result = await desktopApi.officialAgents.start(agent.id)
    // 失败展示缺失订阅/安装提示
    if (!result.ok || !result.localAgentId) {
      actionMessage.value = result.message || '无法开始官方智能体对话'
      return
    }
    // 通知父组件打开聊天页
    emit('started', result.localAgentId)
  } finally {
    // 清空准备中状态
    startingId.value = ''
  }
}

/** 读取可引用的官方 MCP 与 Skill 选项。 */
async function loadOptions(): Promise<void> {
  // 标记加载中
  optionsLoading.value = true
  try {
    // 查官方 MCP
    const mcpResult = await desktopApi.market.search({ source: 'official', query: '', type: 'mcp' })
    // 映射为选项，优先用云端原始 ID
    mcpOptions.value = (mcpResult.items || []).map((item) => ({
      itemId: item.cloudItemId || item.id,
      name: item.name,
      publisher: item.publisher || ''
    }))
    // 查官方 Skill
    const skillResult = await desktopApi.market.search({ source: 'official', query: '', type: 'skill' })
    // 映射为选项
    skillOptions.value = (skillResult.items || []).map((item) => ({
      itemId: item.cloudItemId || item.id,
      name: item.name,
      publisher: item.publisher || ''
    }))
    // 编辑场景兜底：云端未返回失效引用标记时，用当前在架选项反推并清理表单里的失效 ID
    if (editingId.value && mcpResult.ok && skillResult.ok) {
      // 当前有效选项 ID 集合
      const validMcp = new Set(mcpOptions.value.map((item) => item.itemId))
      // 当前有效 Skill 选项 ID 集合
      const validSkill = new Set(skillOptions.value.map((item) => item.itemId))
      // 移除不在选项中的失效引用
      removeStaleRefs(
        form.mcpItemIds.filter((id) => !validMcp.has(id)),
        form.skillItemIds.filter((id) => !validSkill.has(id))
      )
    }
  } finally {
    // 结束加载
    optionsLoading.value = false
  }
}

/** 重置表单。 */
function resetForm(): void {
  // 清空编辑 ID
  editingId.value = ''
  // 重置字段
  Object.assign(form, {
    name: '',
    icon: '🤖',
    description: '',
    systemPrompt: '',
    modelId: '',
    modelName: '',
    temperature: 0.7,
    mcpItemIds: [],
    skillItemIds: [],
    capabilityNotes: '',
    status: 'published'
  })
  // 清空提示
  modalMessage.value = ''
  // 清空失效引用提示
  staleNotice.value = ''
  // 清空上次发布成功提示，避免打开新弹窗时残留旧反馈
  noticeMessage.value = ''
}

/** 打开新建弹窗。 */
async function openCreate(): Promise<void> {
  // 重置表单
  resetForm()
  // 打开弹窗
  modalOpen.value = true
  // 读取可引用选项
  await loadOptions()
}

/** 打开编辑弹窗并回填配置。 */
async function openEdit(item: OfficialAgentAdminView): Promise<void> {
  // 重置
  resetForm()
  // 记录编辑 ID
  editingId.value = item.id
  // 回填字段
  Object.assign(form, {
    name: item.name,
    icon: item.icon || '🤖',
    description: item.description || '',
    systemPrompt: item.systemPrompt || '',
    modelId: item.modelId || '',
    modelName: item.modelName || '',
    temperature: Number(item.temperature ?? 0.7),
    mcpItemIds: [...(item.mcpItemIds || [])],
    skillItemIds: [...(item.skillItemIds || [])],
    capabilityNotes: item.capabilityNotes || '',
    status: item.status === 'offline' ? 'offline' : 'published'
  })
  // 打开弹窗前先按云端标记清理失效引用，保证直接点保存不会因历史失效 ID 报错
  removeStaleRefs(item.missingMcpItemIds || [], item.missingSkillItemIds || [])
  // 打开弹窗
  modalOpen.value = true
  // 读取可引用选项
  await loadOptions()
}

/** 勾选/取消引用项。 */
function toggleItem(kind: 'mcp' | 'skill', itemId: string): void {
  // 对应数组
  const list = kind === 'mcp' ? form.mcpItemIds : form.skillItemIds
  // 已存在则移除
  if (list.includes(itemId)) {
    // 过滤掉该项
    const next = list.filter((id) => id !== itemId)
    // 写回数组
    if (kind === 'mcp') form.mcpItemIds = next
    else form.skillItemIds = next
    return
  }
  // 不存在则加入
  list.push(itemId)
}

/** 保存官方智能体。 */
async function saveAgent(): Promise<void> {
  // 清空提示
  modalMessage.value = ''
  // 基础校验
  if (!form.name.trim() || !form.systemPrompt.trim()) {
    modalMessage.value = '请填写官方智能体名称和系统提示词'
    return
  }
  // 构造提交入参
  const payload: OfficialAgentInput = {
    id: editingId.value || undefined,
    name: form.name.trim(),
    icon: (form.icon || '🤖').trim(),
    description: form.description.trim(),
    systemPrompt: form.systemPrompt.trim(),
    modelId: form.modelId.trim(),
    modelName: form.modelName.trim(),
    temperature: Number(form.temperature),
    mcpItemIds: [...form.mcpItemIds],
    skillItemIds: [...form.skillItemIds],
    capabilityNotes: form.capabilityNotes.trim(),
    status: form.status
  }
  // 标记保存中
  saving.value = true
  try {
    // 调主进程保存
    const result = await desktopApi.officialAgents.save(payload)
    // 失败提示
    if (!result.ok) {
      modalMessage.value = result.message || '保存失败'
      return
    }
    // 关闭弹窗
    modalOpen.value = false
    // 展示明确的发布/下架成功反馈
    noticeMessage.value = result.message || (payload.status === 'published' ? '官方智能体已发布' : '官方智能体已下架')
    // 刷新用户端与管理端列表
    await loadAgents()
    // 刷新共享智能体仓库（主进程会把本机只读副本同步为云端最新版本）
    try {
      // 强刷自定义与官方只读列表
      await agentsStore.load(true)
    } catch {
      // 刷新失败不影响发布结果
    }
  } finally {
    // 结束保存状态
    saving.value = false
  }
}

/** 删除官方智能体。 */
async function removeAgent(item: OfficialAgentAdminView | OfficialAgentView): Promise<void> {
  // 二次确认
  const confirmed = await askConfirm({
    title: '删除官方智能体',
    message: `删除「${item.name}」后普通用户将不再看到该官方智能体，确认删除？`,
    confirmText: '删除'
  })
  // 用户取消
  if (!confirmed) return
  // 调主进程删除
  const result = await desktopApi.officialAgents.remove(item.id)
  // 失败提示
  if (!result.ok) {
    loadError.value = result.message || '删除官方智能体失败'
    return
  }
  // 刷新列表
  await loadAgents()
}

// 挂载后读取官方智能体列表
onMounted(async () => {
  // 调加载
  await loadAgents()
})
</script>

<style scoped>
/* 官方智能体区：统一使用全局设计变量，浅色/深色主题与页面其他卡片保持一致 */
.oa-section {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

/* 顶部工具栏：说明文案与发布按钮左右分布 */
.oa-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

/* 说明文案 */
.oa-hint {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--text-muted);
}

/* 网格：与我的智能体卡片同宽同间距，宽屏自动多列 */
.oa-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: 14px;
  /* 阶段 34：卡片按自身内容高度排列，展开一张卡片不把同排其他卡片一起拉高 */
  align-items: start;
}

/* 卡片：与自定义智能体卡片统一的圆角、边框与悬浮反馈 */
.oa-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border-radius: 14px;
  border: 1px solid var(--border);
  background: var(--panel-bg);
  transition: border-color 0.12s ease, box-shadow 0.12s ease;
}

.oa-card:hover {
  border-color: var(--border-strong);
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.05);
}

/* 卡片头 */
.oa-card-head {
  display: flex;
  align-items: flex-start;
  gap: 11px;
}

/* 头像：柔和底色承载官方 Emoji 图标 */
.oa-avatar {
  width: 36px;
  height: 36px;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  border-radius: 10px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  font-size: 19px;
}

/* 标题区 */
.oa-title {
  flex: 1;
  min-width: 0;
}

/* 名称行：名称 + 官方徽标 */
.oa-name-row {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

/* 卡片标题 */
.oa-title h3 {
  margin: 0;
  font-size: 14.5px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 官方徽标：一眼区分来源 */
.oa-badge {
  flex-shrink: 0;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--text-secondary);
  background: var(--bg-hover);
}

/* 卡片描述：最多两行 */
.oa-desc {
  margin: 3px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-muted);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* 能力标签行 */
.oa-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

/* 标签：与自定义卡片标签一致 */
.oa-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 7px;
  border-radius: 6px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  font-size: 11px;
  color: var(--text-secondary);
}

/* 未订阅能力标签：危险色提示 */
.oa-tag.missing {
  color: var(--danger);
  border-color: rgba(220, 38, 38, 0.28);
  background: transparent;
}

/* 详情展开区 */
.oa-detail {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 11px 12px;
  border-radius: 10px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
}

/* 详情单块 */
.oa-detail-block {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

/* 详情标签 */
.oa-detail-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
}

/* 详情正文 */
.oa-detail-text {
  font-size: 12px;
  line-height: 1.65;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}

/* 缺失订阅提示 */
.oa-missing {
  padding: 9px 11px;
  border-radius: 9px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--warn);
  background: rgba(180, 83, 9, 0.08);
  border: 1px solid rgba(180, 83, 9, 0.18);
}

/* 操作提示 */
.oa-action-msg {
  padding: 9px 11px;
  border-radius: 9px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--danger);
  background: rgba(220, 38, 38, 0.08);
  border: 1px solid rgba(220, 38, 38, 0.18);
}

/* 发布/下架成功提示 */
.oa-notice {
  padding: 9px 12px;
  border-radius: 9px;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--ok);
  background: rgba(22, 163, 74, 0.08);
  border: 1px solid rgba(22, 163, 74, 0.22);
}

/* 操作区：与自定义卡片一致，主按钮在左 */
.oa-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: auto;
  padding-top: 2px;
}

/* 通用按钮：与页面 .btn 视觉统一 */
.oa-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 34px;
  padding: 0 14px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--panel-bg);
  color: var(--text-primary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s ease, opacity 0.12s ease, border-color 0.12s ease;
}

.oa-btn:hover:not(:disabled) {
  background: var(--bg-hover);
}

/* 主按钮：使用全局强调色，浅深色主题自适配 */
.oa-btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-text);
}

.oa-btn.primary:hover:not(:disabled) {
  background: var(--accent);
  opacity: 0.86;
}

/* 小按钮 */
.oa-btn.small {
  height: 30px;
  padding: 0 11px;
  font-size: 12.5px;
}

/* 危险按钮 */
.oa-btn.danger {
  color: var(--danger);
}

.oa-btn.danger:hover:not(:disabled) {
  background: rgba(220, 38, 38, 0.08);
}

/* 禁用 */
.oa-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* 空状态：与页面空态一致的虚线框 */
.oa-empty {
  padding: 40px 20px;
  text-align: center;
  font-size: 13px;
  color: var(--text-muted);
  border: 1px dashed var(--border-strong);
  border-radius: 14px;
}

/* 管理区 */
.oa-admin {
  margin-top: 4px;
  padding: 14px;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--bg-surface);
}

/* 管理区标题 */
.oa-admin-title {
  margin-bottom: 10px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
}

/* 管理列表 */
.oa-admin-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* 管理项 */
.oa-admin-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--panel-bg);
}

/* 管理项主内容 */
.oa-admin-main {
  flex: 1;
  min-width: 0;
}

/* 管理项名称 */
.oa-admin-name {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
}

/* 状态徽标 */
.oa-status {
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 400;
  background: var(--bg-hover);
  color: var(--text-muted);
}

/* 已发布 */
.oa-status.published {
  background: rgba(22, 163, 74, 0.12);
  color: var(--ok);
}

/* 管理元信息 */
.oa-admin-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 4px;
  font-size: 12px;
  color: var(--text-muted);
}

/* 管理端卡片中的失效引用告警文字 */
.oa-admin-meta-warn {
  color: var(--danger);
  font-weight: 500;
}

/* 编辑弹窗中的失效引用自动移除提示 */
.oa-stale-warn {
  padding: 9px 11px;
  border-radius: 9px;
  font-size: 12px;
  line-height: 1.6;
  color: #b45309;
  background: rgba(245, 158, 11, 0.1);
  border: 1px solid rgba(245, 158, 11, 0.28);
}

/* 弹窗遮罩 */
.oa-modal-mask {
  position: fixed;
  inset: 0;
  z-index: 400;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(15, 23, 42, 0.45);
  backdrop-filter: blur(2px);
}

/* 弹窗主体：与新建智能体弹窗尺寸圆角一致 */
.oa-modal {
  width: 680px;
  max-width: calc(100vw - 40px);
  max-height: calc(100vh - 48px);
  display: flex;
  flex-direction: column;
  border-radius: 18px;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  color: var(--text-primary);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.22);
  overflow: hidden;
}

/* 弹窗头 */
.oa-modal-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 18px 20px 14px;
  border-bottom: 1px solid var(--border);
}

/* 弹窗标题 */
.oa-modal-head h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

/* 关闭按钮 */
.oa-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.oa-icon-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 弹窗滚动区 */
.oa-modal-body {
  padding: 16px 20px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

/* 表单行 */
.oa-form-row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}

/* 字段 */
.oa-field {
  flex: 1 1 180px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary);
}

/* 宽字段 */
.oa-field.wide {
  flex: 2 1 260px;
}

/* 输入框/下拉框/文本域 */
.oa-field input[type='text'],
.oa-field select,
.oa-field textarea {
  border: 1px solid var(--border-strong);
  border-radius: 9px;
  padding: 8px 10px;
  font-size: 13px;
  color: var(--text-primary);
  background: var(--panel-bg);
  outline: none;
  font-family: inherit;
  transition: border-color 0.12s ease;
}

.oa-field input[type='text']:focus,
.oa-field select:focus,
.oa-field textarea:focus {
  border-color: var(--text-secondary);
}

/* 文本域可纵向拉伸 */
.oa-field textarea {
  resize: vertical;
  line-height: 1.6;
}

/* 引用项列表 */
.oa-pick-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 150px;
  overflow-y: auto;
  padding: 8px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-surface);
}

/* 引用项 */
.oa-pick-item {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-primary);
  cursor: pointer;
}

/* 引用项元信息 */
.oa-pick-meta {
  font-size: 11px;
  color: var(--text-muted);
}

/* 引用空状态 */
.oa-pick-empty {
  font-size: 12px;
  color: var(--text-muted);
}

/* 弹窗底部 */
.oa-modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 20px 16px;
  border-top: 1px solid var(--border);
}

/* 窄屏：工具栏纵向排布 */
@media (max-width: 720px) {
  .oa-toolbar {
    flex-direction: column;
    align-items: flex-start;
  }
}
</style>