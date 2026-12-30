<template>
  <!-- 管理员云端模型配置页：手动设置单个账号试用额度 + 管理云端模型渠道 -->
  <PageContainer>
      <!-- 页头 -->
      <header class="admin-head">
        <div>
          <h1>云端模型</h1>
          <p>配置「云栖云端网关」可用的模型渠道，以及平台提供给每个账号独立使用的云端模型试用 Token 额度。</p>
        </div>
        <button class="ghost-btn" :disabled="loading" @click="refreshAll">
          <RefreshCw :size="14" :stroke-width="1.9" :class="{ spinning: loading }" />
          <span>{{ loading ? '刷新中…' : '刷新' }}</span>
        </button>
      </header>

      <!-- 普通用户访问时的无权限提示（侧栏入口已隐藏，接口端仍会拦截） -->
      <div v-if="!canManage" class="no-permission">
        <LockKeyhole :size="22" :stroke-width="1.7" />
        <div>
          <div class="no-permission-title">只有管理员可以配置云端模型</div>
          <div class="no-permission-desc">当前账号缺少 model.manage 权限，请切换管理员账号后再操作。</div>
        </div>
      </div>

      <template v-else>
        <!-- 页面级提示 -->
        <div v-if="pageMessage" class="page-message" :class="{ error: pageMessageError }">
          {{ pageMessage }}
        </div>

        <!-- 试用额度配置：与模型渠道在同一页手动填写保存 -->
        <section class="card quota-card">
          <div class="card-head">
            <div class="card-head-main">
              <h2>云端模型试用额度</h2>
              <p>手动填写本租户每个账号独立获得的试用 Token 数量；保存后立即同步当前租户已发放账号的试用流水，各账号已消耗部分保持不变。</p>
              <p v-if="isPlatformAccount" class="quota-scope-note">
                当前为平台账号：这里保存的是「云栖平台」本租户账号的每账号试用额度，不会修改其他客户租户的额度；如需给全平台、指定租户或单个用户追加发放试用 Token，请到「设置 → 平台运营」。
              </p>
            </div>
            <span class="source-tag" :class="{ custom: settings?.is_custom, loading: settingsLoading, error: !settingsLoading && settingsError && !settings }">
              {{ quotaSourceLabel }}
            </span>
          </div>

          <!-- 当前登录账号的试用账本：与租户配置分开，避免两种口径混在一张卡里 -->
          <div class="quota-block">
            <div class="block-title">当前账号账本</div>
            <div class="quota-stats">
              <div class="stat">
                <span class="stat-label">当前账号试用 Token 余额</span>
                <span class="stat-value" :class="{ negative: typeof usage?.balance === 'number' && usage.balance < 0 }">{{ formatNumber(usage?.balance) }}</span>
              </div>
              <div class="stat">
                <span class="stat-label">累计发放试用 Token</span>
                <span class="stat-value">{{ formatNumber(usage?.granted) }}</span>
              </div>
              <div class="stat">
                <span class="stat-label">云端网关消耗 Token</span>
                <span class="stat-value">{{ formatNumber(usage?.consumed) }}</span>
              </div>
            </div>
            <p class="quota-note">
              统计当前登录账号在平台「云栖云端网关」的试用 Token 账本（单位 tokens），不是模型服务商账户里的现金余额，也不与同租户其他账号共享。只有当前账号通过云端网关发起的模型调用才计入消耗；使用自己的 API Key 直连其他模型时由用户自己的服务商账户计费，不计入这里。当前余额 = 累计发放 − 云端网关消耗；累计发放包含本租户初始试用额度与平台运营发放的 Token。
            </p>
          </div>

          <!-- 本租户每账号额度配置：展示平台默认值与当前生效值，再提供修改入口 -->
          <div class="quota-block quota-config-block">
            <div class="block-title">本租户每账号试用额度配置</div>
            <div class="quota-config-summary">
              <div class="config-item">
                <span class="config-label">当前生效额度</span>
                <span class="config-value">{{ formatNumber(settings?.trial_token_quota) }}</span>
              </div>
              <div class="config-item">
                <span class="config-label">平台默认值（未自定义时生效）</span>
                <span class="config-value">{{ formatNumber(settings?.default_trial_token_quota) }}</span>
              </div>
            </div>
            <p class="quota-note">
              修改单账号试用额度只调整本租户账号的初始试用额度：已发放账号的试用流水会立即同步，各账号已消耗不变；平台运营另外发放的 Token 会继续累加，不会被覆盖。填入与平台默认值相同的数值并保存，同样会记为已自定义。
            </p>

            <div class="quota-editor">
              <label class="quota-input-wrap">
                <span class="input-label">试用额度（tokens）</span>
                <div class="quota-input-line">
                  <input
                    v-model="quotaInput"
                    class="input quota-input"
                    type="number"
                    min="1"
                    max="1000000000"
                    step="1"
                    placeholder="例如：100000"
                    :disabled="quotaSaving || loading || !settings"
                    @keydown.enter="saveQuota"
                  />
                  <span class="quota-unit">tokens</span>
                </div>
              </label>
              <button class="primary-btn" :disabled="quotaSaving || loading || !settings" @click="saveQuota">
                {{ quotaSaving ? '保存中…' : '保存试用额度' }}
              </button>
              <span v-if="quotaDirty" class="unsaved-hint">有未保存的修改</span>
            </div>

            <div class="quota-presets">
              <span class="preset-label">快捷填写</span>
              <button type="button" class="preset-btn" :disabled="quotaSaving || loading || !settings" @click="quotaInput = '100000'">100K</button>
              <button type="button" class="preset-btn" :disabled="quotaSaving || loading || !settings" @click="quotaInput = '500000'">500K</button>
              <button type="button" class="preset-btn" :disabled="quotaSaving || loading || !settings" @click="quotaInput = '1000000'">1M</button>
              <button type="button" class="preset-btn" :disabled="quotaSaving || loading || !settings" @click="quotaInput = '10000000'">10M</button>
            </div>
          </div>
        </section>

        <!-- 模型渠道管理 -->
        <section class="card channels-card">
          <div class="card-head">
            <div class="card-head-main">
              <h2>云端模型渠道</h2>
              <!-- 阶段 21H：平台账号建的是全平台官方渠道，普通租户管理员建的是本租户私有渠道 -->
              <p v-if="isPlatformAccount">你添加的是「云栖官方」渠道：所有客户租户的用户都会在输入区模型列表直接看到这些模型，选中即可使用（走平台额度）。</p>
              <p v-else>平台托管渠道只读；本租户渠道中的模型会自动出现在本租户所有用户的输入区模型列表，选中即可使用。</p>
            </div>
            <button class="primary-btn" @click="openCreate">
              <Plus :size="14" :stroke-width="2" />
              <span>添加渠道</span>
            </button>
          </div>

          <div v-if="channelsLoading" class="empty-box">正在加载模型渠道…</div>
          <div v-else-if="channels.length === 0" class="empty-box">
            <div class="empty-title">还没有云端模型渠道</div>
            <div class="empty-desc">点击「添加渠道」填写上游地址、API Key 与模型 ID，保存后云端网关即可使用。</div>
          </div>
          <div v-else class="channel-list">
            <div v-for="channel in channels" :key="channel.id" class="channel-row">
              <div class="channel-main">
                <div class="channel-title-line">
                  <span class="channel-name">{{ channel.name }}</span>
                  <span class="tag" :class="channel.scope === 'platform' ? 'tag-platform' : 'tag-tenant'">
                    {{ channel.scope === 'platform' ? '云栖官方' : '本租户私有' }}
                  </span>
                  <span class="tag" :class="channel.status === 'active' ? 'tag-active' : 'tag-disabled'">
                    {{ channel.status === 'active' ? '启用中' : '已停用' }}
                  </span>
                </div>
                <div class="channel-url">{{ channel.base_url }}</div>
                <div class="channel-models">
                  <span v-for="model in channel.models" :key="model" class="model-chip">{{ model }}</span>
                </div>
                <div class="channel-meta">
                  <span>供应商：{{ channel.provider || '未填写' }}</span>
                  <span>权重：{{ channel.weight }}</span>
                  <span>{{ channel.has_api_key ? '已保存 API Key' : '未配置 API Key' }}</span>
                </div>
              </div>
              <div class="channel-actions">
                <!-- 阶段 21H：本租户渠道可编辑；官方渠道仅平台租户管理员可编辑删除 -->
                <template v-if="channel.scope === 'tenant' || isPlatformAccount">
                  <button class="ghost-btn" type="button" @click="openEdit(channel)">
                    <Pencil :size="13" :stroke-width="1.9" />
                    <span>编辑</span>
                  </button>
                  <button class="ghost-btn danger" type="button" @click="removeChannel(channel)">
                    <Trash2 :size="13" :stroke-width="1.9" />
                    <span>删除</span>
                  </button>
                </template>
                <span v-else class="readonly-text">官方渠道只读</span>
              </div>
            </div>
          </div>
        </section>
      </template>

    <!-- 新增 / 编辑云端模型渠道弹窗 -->
    <div v-if="editorOpen" class="editor-mask" @mousedown.self="closeEditor">
      <div class="editor-modal" role="dialog" aria-modal="true" :aria-label="editingId ? '编辑云端模型渠道' : '添加云端模型渠道'">
        <div class="editor-head">
          <h3>{{ editingId ? '编辑云端模型渠道' : '添加云端模型渠道' }}</h3>
          <button class="icon-btn" :disabled="savingChannel" @click="closeEditor">
            <X :size="16" />
          </button>
        </div>
        <div class="editor-body">
          <label class="form-field">
            <span class="input-label">渠道名称 <em>*</em></span>
            <input v-model="form.name" class="input" type="text" maxlength="100" placeholder="例如：公司 DeepSeek 渠道" />
          </label>

          <div class="form-row">
            <label class="form-field">
              <span class="input-label">供应商类型</span>
              <input v-model="form.provider" class="input" type="text" maxlength="50" placeholder="例如：deepseek / openai-compatible" />
            </label>
            <label class="form-field narrow">
              <span class="input-label">权重</span>
              <input v-model="form.weight" class="input" type="number" min="0" max="10000" step="1" />
            </label>
            <label class="form-field narrow">
              <span class="input-label">状态</span>
              <select v-model="form.status" class="input">
                <option value="active">启用</option>
                <option value="disabled">停用</option>
              </select>
            </label>
          </div>

          <label class="form-field">
            <span class="input-label">Base URL <em>*</em></span>
            <input
              v-model="form.base_url"
              class="input"
              type="text"
              maxlength="500"
              placeholder="例如：https://api.deepseek.com/v1"
            />
            <span class="field-hint">填写 OpenAI 兼容根地址，云端会在后面拼接 /models 或 /chat/completions。</span>
          </label>

          <label class="form-field">
            <span class="input-label">API Key</span>
            <input
              v-model="form.api_key"
              class="input"
              type="password"
              maxlength="4000"
              autocomplete="new-password"
              :placeholder="editingId ? '留空表示不修改已保存的 API Key（自动拉取时复用已保存 Key）' : '上游模型服务商 API Key，本地模型可留空'"
            />
            <span class="field-hint">API Key 由云端加密保存，不会回显给桌面端。</span>
          </label>

          <label v-if="editingId && editingHasApiKey" class="clear-key-row">
            <input v-model="form.clear_api_key" type="checkbox" />
            <span>清空已保存的 API Key</span>
          </label>

          <div class="form-field">
            <div class="field-head">
              <span class="input-label">模型 ID 列表 <em>*</em></span>
              <button
                type="button"
                class="mini-btn"
                :disabled="discoveringModels || savingChannel"
                @click="discoverModels"
              >
                <RefreshCw :size="12" :stroke-width="2" :class="{ spinning: discoveringModels }" />
                <span>{{ discoveringModels ? '拉取中…' : '自动拉取模型' }}</span>
              </button>
            </div>
            <textarea
              v-model="form.modelsText"
              class="input textarea"
              rows="4"
              placeholder="点击右上角「自动拉取模型」从 /models 回填，或手动填写：&#10;deepseek-chat&#10;deepseek-reasoner"
            ></textarea>
            <span class="field-hint">支持自动拉取 OpenAI 兼容 /models 列表，也支持换行或英文/中文逗号分隔；至少保留一个模型 ID。</span>
            <div v-if="discoverNotice" class="discover-notice">{{ discoverNotice }}</div>
            <div v-if="formModels.length > 0" class="editor-models">
              <div class="editor-models-head">
                <span>已选 {{ formModels.length }} 个模型</span>
                <span>点击 × 可移除不需要的模型</span>
              </div>
              <div class="editor-model-chips">
                <button
                  v-for="model in formModels"
                  :key="model"
                  type="button"
                  class="editor-model-chip"
                  :title="`移除 ${model}`"
                  @click="removeModel(model)"
                >
                  <span>{{ model }}</span>
                  <X :size="11" :stroke-width="2.2" />
                </button>
              </div>
            </div>
          </div>

          <div v-if="formError" class="form-error">{{ formError }}</div>
        </div>
        <div class="editor-actions">
          <button class="ghost-btn" :disabled="savingChannel" @click="closeEditor">取消</button>
          <button class="primary-btn" :disabled="savingChannel" @click="saveChannel">
            {{ savingChannel ? '保存中…' : '保存渠道' }}
          </button>
        </div>
      </div>
    </div>
  </PageContainer>
</template>

<script setup lang="ts">
// 云端模型管理页：管理员配置单账号试用额度与租户私有模型渠道
import { computed, onMounted, reactive, ref, watch } from 'vue'
import {
  LockKeyhole,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  X
} from 'lucide-vue-next'
import type { CloudLlmChannelView } from '@shared/models'
// 统一页面容器：复用全局页面宽度与响应式留白规范
import PageContainer from '../../components/layout/PageContainer.vue'
import { askConfirm } from '../../composables/confirm'
import { useAuthStore } from '../../stores/auth'
// 阶段 21T：平台额度仓库（单一数据源），管理员页与模型选择器/侧栏共享余额与刷新入口
import { usePlatformQuotaStore } from '../../stores/platformQuota'

// 当前登录账号仓库，用于管理员权限门控
const auth = useAuthStore()
// 阶段 21T：平台额度仓库实例
const quotaStore = usePlatformQuotaStore()
// 阶段 21H：是否平台租户账号（拥有任一 platform.* 权限点），决定渠道创建为官方渠道还是本租户私有
const isPlatformAccount = computed(() =>
  (auth.permissions ?? []).some((item: string) => item.startsWith('platform.'))
)
// 是否有云端模型配置权限
const canManage = computed(() => auth.hasPermission('model.manage') || auth.isAdmin)

// 页面加载中
const loading = ref(false)
// 渠道列表加载中
const channelsLoading = ref(false)
// 试用额度保存中
const quotaSaving = ref(false)
// 租户配置读取中（用于展示加载态，避免配置未返回时误显示“使用平台默认值”）
const settingsLoading = ref(false)
// 租户配置读取失败标记
const settingsError = ref(false)
// 渠道保存中
const savingChannel = ref(false)
// 自动拉取模型列表中
const discoveringModels = ref(false)

// 云端模型渠道列表
const channels = ref<CloudLlmChannelView[]>([])
// 租户级模型配置（试用额度）
const settings = ref<{
  tenant_id: string
  trial_token_quota: number
  default_trial_token_quota: number
  is_custom: boolean
} | null>(null)
// 阶段 21T：当前租户平台额度汇总直接读取共享 Store，不再维护独立 ref，避免与主界面数据不一致
const usage = computed(() => quotaStore.summary)
// 试用额度输入框（原始输入可能是字符串或数字，比较与校验时统一转字符串处理）
const quotaInput = ref('')
// 输入框是否有未保存的手动修改
const quotaDirty = ref(false)
// 配置来源标签文案：区分加载中 / 读取失败 / 已自定义 / 使用平台默认值
const quotaSourceLabel = computed(() => {
  // 配置正在读取
  if (settingsLoading.value) return '正在读取配置…'
  // 读取失败且没有旧数据
  if (settingsError.value && !settings.value) return '配置读取失败'
  // 已手动保存过本租户额度
  if (settings.value?.is_custom) return '本租户已自定义'
  // 未自定义时跟随平台默认值
  return '使用平台默认值'
})
// 页面提示信息
const pageMessage = ref('')
// 页面提示是否为错误
const pageMessageError = ref(false)

// 渠道编辑器是否打开
const editorOpen = ref(false)
// 当前正在编辑的渠道 ID，空串表示新增
const editingId = ref('')
// 编辑的渠道是否已经保存过 API Key
const editingHasApiKey = ref(false)
// 表单错误提示
const formError = ref('')
// 自动拉取模型成功提示
const discoverNotice = ref('')
// 渠道表单数据
const form = reactive({
  name: '',
  provider: '',
  base_url: '',
  modelsText: '',
  api_key: '',
  clear_api_key: false,
  weight: 100,
  status: 'active' as 'active' | 'disabled'
})

// 当前模型 ID 列表（自动拉取填入与手动编辑共用同一份解析规则）
const formModels = computed(() =>
  [...new Set(form.modelsText.split(/[\n,，]+/).map((item) => item.trim()).filter(Boolean))]
)

/** 格式化数字，空值显示短横线。 */
function formatNumber(value: number | undefined | null): string {
  // 未取到数据显示短横线
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  // 千分位展示
  return value.toLocaleString('zh-CN')
}

/** 显示页面顶部提示。 */
function showPageMessage(message: string, isError = false): void {
  // 写入提示文字
  pageMessage.value = message
  // 记录是否错误
  pageMessageError.value = isError
}

/** 阶段 21T：管理页的额度加载统一委托给共享 Store，保证主界面/选择器/管理页同一份数据。 */
async function loadUsage(): Promise<void> {
  // 进入管理页强制刷新一次，拿最新平台 Token 余额
  await quotaStore.refresh(true)
}

/** 加载租户级试用额度配置。 */
async function loadSettings(): Promise<void> {
  // 标记配置读取中
  settingsLoading.value = true
  // 先清掉上一次的读取失败标记
  settingsError.value = false
  try {
    // 调主进程读取云端配置
    const result = await window.api.adminLlm.getSettings()
    // 失败展示错误
    if (!result.ok || !result.settings) {
      // 标记读取失败，供来源标签展示
      settingsError.value = true
      // 页面错误提示
      showPageMessage(result.message || '获取试用额度配置失败', true)
      return
    }
    // 保存配置对象
    settings.value = result.settings
    // 用户有未保存输入时刷新不覆盖，避免无声吞掉刚填的内容
    if (!quotaDirty.value) {
      // 同步输入框值
      quotaInput.value = String(result.settings.trial_token_quota)
    }
  } catch (error) {
    // 异常标记读取失败
    settingsError.value = true
    // 异常提示
    showPageMessage(error instanceof Error ? error.message : '获取试用额度配置失败', true)
  } finally {
    // 结束读取中状态
    settingsLoading.value = false
  }
}

/** 加载云端模型渠道列表。 */
async function loadChannels(): Promise<void> {
  // 标记加载中
  channelsLoading.value = true
  try {
    // 调主进程拉取渠道
    const result = await window.api.adminLlm.listChannels()
    // 失败展示错误
    if (!result.ok) {
      showPageMessage(result.message || '获取云端模型渠道失败', true)
      channels.value = []
      return
    }
    // 更新渠道列表
    channels.value = result.channels
  } catch (error) {
    // 异常提示
    showPageMessage(error instanceof Error ? error.message : '获取云端模型渠道失败', true)
  } finally {
    // 结束加载状态
    channelsLoading.value = false
  }
}

/** 全量刷新配置、渠道和额度汇总。 */
async function refreshAll(): Promise<void> {
  // 没有权限不请求接口
  if (!canManage.value) return
  // 标记加载中
  loading.value = true
  // 清空旧提示
  pageMessage.value = ''
  try {
    // 并行加载配置、渠道与额度汇总
    await Promise.all([loadSettings(), loadChannels(), loadUsage()])
  } finally {
    // 结束加载状态
    loading.value = false
  }
}

/** 保存手动填写的试用额度。 */
async function saveQuota(): Promise<void> {
  // 防止重复点击
  if (quotaSaving.value) return
  // 解析为数字
  const quota = Number(quotaInput.value)
  // 校验正整数范围
  if (!Number.isInteger(quota) || quota < 1 || quota > 1_000_000_000) {
    showPageMessage('试用额度必须是 1 到 1000000000 之间的整数', true)
    return
  }
  // 标记保存中
  quotaSaving.value = true
  try {
    // 调主进程保存配置
    const result = await window.api.adminLlm.saveSettings({ trial_token_quota: quota })
    // 失败提示
    if (!result.ok || !result.settings) {
      showPageMessage(result.message || '保存试用额度失败', true)
      return
    }
    // 更新配置对象
    settings.value = result.settings
    // 输入框显示保存后的值
    quotaInput.value = String(result.settings.trial_token_quota)
    // 保存成功后清除未保存标记
    quotaDirty.value = false
    // 成功提示
    showPageMessage(result.message || '试用额度已保存')
    // 刷新额度汇总，让余额随新额度同步
    await loadUsage()
  } catch (error) {
    // 异常提示
    showPageMessage(error instanceof Error ? error.message : '保存试用额度失败', true)
  } finally {
    // 结束保存状态
    quotaSaving.value = false
  }
}

/** 重置渠道表单。 */
function resetForm(): void {
  // 逐项恢复默认值
  form.name = ''
  form.provider = ''
  form.base_url = ''
  form.modelsText = ''
  form.api_key = ''
  form.clear_api_key = false
  form.weight = 100
  form.status = 'active'
  // 清空错误提示
  formError.value = ''
  // 清空拉取提示
  discoverNotice.value = ''
}

/** 打开新增渠道弹窗。 */
function openCreate(): void {
  // 重置表单
  resetForm()
  // 清空编辑 ID
  editingId.value = ''
  // 新增时没有已保存 Key
  editingHasApiKey.value = false
  // 打开弹窗
  editorOpen.value = true
}

/** 打开编辑渠道弹窗并回填已有字段。 */
function openEdit(channel: CloudLlmChannelView): void {
  // 先重置
  resetForm()
  // 记录编辑 ID
  editingId.value = channel.id
  // 记录是否已有 API Key
  editingHasApiKey.value = channel.has_api_key
  // 回填渠道字段
  form.name = channel.name
  form.provider = channel.provider
  form.base_url = channel.base_url
  // 模型一行一个
  form.modelsText = channel.models.join('\n')
  // 权重与状态
  form.weight = channel.weight
  form.status = channel.status === 'disabled' ? 'disabled' : 'active'
  // 打开弹窗
  editorOpen.value = true
}

/** 关闭渠道编辑弹窗。 */
function closeEditor(): void {
  // 保存或拉取模型期间不允许关闭
  if (savingChannel.value || discoveringModels.value) return
  // 关闭弹窗
  editorOpen.value = false
}

/** 从上游 OpenAI 兼容 /models 自动拉取模型列表并回填。 */
async function discoverModels(): Promise<void> {
  // 拉取中防重复点击
  if (discoveringModels.value) return
  // 先校验 Base URL
  const baseUrl = form.base_url.trim()
  // 必须填写 http/https 地址
  if (!baseUrl.startsWith('http://') && !baseUrl.startsWith('https://')) {
    formError.value = '请先填写以 http:// 或 https:// 开头的 Base URL'
    return
  }
  // 清空旧错误与旧提示
  formError.value = ''
  discoverNotice.value = ''
  // 标记拉取中
  discoveringModels.value = true
  try {
    // 调主进程转发云端拉取；编辑时未填新 Key 且未勾选清空则复用已保存 Key
    const result = await window.api.adminLlm.discoverModels({
      base_url: baseUrl,
      api_key: form.api_key.trim() || undefined,
      channel_id: editingId.value && !form.clear_api_key ? editingId.value : undefined
    })
    // 失败在弹窗内提示，保留原模型列表方便手动填写
    if (!result.ok) {
      formError.value = result.message || '自动拉取模型列表失败'
      return
    }
    // 用拉取结果覆盖模型列表，用户可在下方点击 × 移除不想要的 ID
    form.modelsText = result.models.join('\n')
    // 展示拉取数量与实际请求地址
    discoverNotice.value = `已拉取 ${result.models.length} 个模型${result.endpoint ? `（${result.endpoint}）` : ''}，可点击下方 × 移除不需要的模型`
  } catch (error) {
    // 异常提示
    formError.value = error instanceof Error ? error.message : '自动拉取模型列表失败'
  } finally {
    // 结束拉取状态
    discoveringModels.value = false
  }
}

/** 从模型列表中移除单个模型 ID。 */
function removeModel(model: string): void {
  // 过滤掉目标模型并写回文本框，标签与输入框保持同步
  form.modelsText = formModels.value.filter((item) => item !== model).join('\n')
}

/** 保存新增或编辑的云端模型渠道。 */
async function saveChannel(): Promise<void> {
  // 防止重复提交
  if (savingChannel.value) return
  // 基础前端校验
  const name = form.name.trim()
  // 渠道名称必填
  if (!name) {
    formError.value = '请填写渠道名称'
    return
  }
  // 地址必填且协议正确
  const baseUrl = form.base_url.trim()
  // 校验 http/https
  if (!baseUrl.startsWith('http://') && !baseUrl.startsWith('https://')) {
    formError.value = 'Base URL 需要以 http:// 或 https:// 开头'
    return
  }
  // 直接使用共享的模型解析结果（自动拉取与手动编辑一致）
  const models = formModels.value
  // 至少一个模型
  if (models.length === 0) {
    formError.value = '请至少填写一个模型 ID'
    return
  }
  // 清空错误
  formError.value = ''
  // 标记保存中
  savingChannel.value = true
  try {
    // 调主进程保存渠道，编辑时把 ID 一起传过去
    const result = await window.api.adminLlm.saveChannel({
      id: editingId.value || undefined,
      name,
      provider: form.provider.trim(),
      base_url: baseUrl,
      api_key: form.api_key.trim(),
      clear_api_key: Boolean(form.clear_api_key),
      models,
      weight: Number(form.weight) || 0,
      status: form.status
    })
    // 失败在弹窗内提示
    if (!result.ok) {
      formError.value = result.message || '保存云端模型渠道失败'
      return
    }
    // 关闭弹窗
    editorOpen.value = false
    // 页面成功提示
    showPageMessage(result.message || '云端模型渠道已保存')
    // 重新加载渠道列表
    await loadChannels()
  } catch (error) {
    // 异常在弹窗内提示
    formError.value = error instanceof Error ? error.message : '保存云端模型渠道失败'
  } finally {
    // 结束保存状态
    savingChannel.value = false
  }
}

/** 删除租户私有渠道（先弹应用内确认）。 */
async function removeChannel(channel: CloudLlmChannelView): Promise<void> {
  // 二次确认，避免误删
  const confirmed = await askConfirm({
    title: `删除云端模型渠道「${channel.name}」？`,
    message: '删除后，用户通过「云栖云端网关」将不能再获取该渠道下的模型。',
    confirmText: '删除',
    danger: true
  })
  // 用户取消直接返回
  if (!confirmed) return
  try {
    // 调主进程删除
    const result = await window.api.adminLlm.deleteChannel(channel.id)
    // 失败提示
    if (!result.ok) {
      showPageMessage(result.message || '删除云端模型渠道失败', true)
      return
    }
    // 成功提示
    showPageMessage(result.message || '云端模型渠道已删除')
    // 刷新渠道列表
    await loadChannels()
  } catch (error) {
    // 异常提示
    showPageMessage(error instanceof Error ? error.message : '删除云端模型渠道失败', true)
  }
}

// 输入框内容变化时刷新未保存标记：与当前已保存额度不一致即视为有未保存修改
watch(quotaInput, (value) => {
  // 还没有配置时无法比较，直接视为未修改
  if (!settings.value) {
    quotaDirty.value = false
    return
  }
  // type="number" 的 v-model 会把输入转成数字，统一转回字符串再比较，避免手动输入时调用 trim 报错
  const inputText = String(value ?? '').trim()
  quotaDirty.value = inputText !== String(settings.value.trial_token_quota)
})

// 登录状态变化后如果是管理员自动拉取数据
watch(canManage, (allowed) => {
  // 有权限就刷新
  if (allowed) void refreshAll()
})

onMounted(() => {
  // 页面首次打开时有权限则加载数据
  if (canManage.value) void refreshAll()
})
</script>

<style scoped>
/* 云端模型页的页面容器与响应式留白统一由 PageContainer 和全局设计变量负责 */

/* 页头：标题说明与刷新按钮左右分布 */
.admin-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 18px;
}

.admin-head h1 {
  margin: 0;
  font-size: 22px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--text-primary);
}

.admin-head p {
  margin: 6px 0 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-muted);
}

/* 无权限提示卡片 */
.no-permission {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 18px 20px;
  border-radius: 14px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-secondary);
}

.no-permission-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}

.no-permission-desc {
  margin-top: 4px;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--text-muted);
}

/* 页面级提示条 */
.page-message {
  margin-bottom: 14px;
  padding: 10px 14px;
  border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--ok) 30%, transparent);
  background: color-mix(in srgb, var(--ok) 8%, transparent);
  font-size: 12.5px;
  color: var(--ok);
}

.page-message.error {
  border-color: color-mix(in srgb, var(--danger) 30%, transparent);
  background: color-mix(in srgb, var(--danger) 8%, transparent);
  color: var(--danger);
}

/* 配置卡片 */
.card {
  padding: 20px 22px;
  border-radius: 16px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
}

.card + .card {
  margin-top: 16px;
}

.card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

/* 卡片头部左侧文字区：允许收缩换行，把剩余宽度让给右侧按钮 */
.card-head-main {
  flex: 1;
  min-width: 0;
}

/* 卡片头部右侧主按钮：不参与收缩、文案不换行，避免被说明文字挤压成两行 */
.card-head > .primary-btn,
.card-head > .source-tag {
  flex-shrink: 0;
  white-space: nowrap;
}

.card-head h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.card-head p {
  margin: 5px 0 0;
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--text-muted);
}

/* 平台账号作用范围提示：与普通说明区分开，避免误以为修改的是全平台默认值 */
.card-head p.quota-scope-note {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-secondary);
}

/* 来源标签：使用默认或手动覆盖 */
.source-tag {
  flex-shrink: 0;
  padding: 4px 9px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-elevated, var(--bg-surface));
  font-size: 11.5px;
  color: var(--text-muted);
}

.source-tag.custom {
  border-color: color-mix(in srgb, var(--accent) 30%, transparent);
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  color: var(--accent);
}

.source-tag.loading {
  opacity: 0.75;
}

.source-tag.error {
  border-color: color-mix(in srgb, var(--danger) 30%, transparent);
  background: color-mix(in srgb, var(--danger) 8%, transparent);
  color: var(--danger);
}

/* 试用额度卡片内部的两块信息：账号账本与租户配置分开呈现 */
.quota-block + .quota-block {
  margin-top: 18px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
}

.block-title {
  margin-top: 14px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}

/* 额度统计小卡片：仅展示当前账号的三个账本数字 */
.quota-stats {
  margin-top: 10px;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}

.stat {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--panel-bg);
}

.stat-label {
  font-size: 11.5px;
  color: var(--text-muted);
}

.stat-value {
  font-size: 16px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--text-primary);
}

/* 负余额用红色提示，但并不代表数据异常，而是真实超额消耗 */
.stat-value.negative {
  color: var(--danger);
}

/* 额度统计来源说明 */
.quota-note {
  margin: 10px 0 0;
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--text-muted);
}

/* 本租户额度配置汇总：当前生效值与平台默认值 */
.quota-config-summary {
  margin-top: 10px;
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.config-item {
  flex: 1 1 200px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
}

.config-label {
  font-size: 11.5px;
  color: var(--text-muted);
}

.config-value {
  font-size: 16px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--text-primary);
}

/* 试用额度输入与保存按钮 */
.quota-editor {
  margin-top: 16px;
  display: flex;
  align-items: flex-end;
  flex-wrap: wrap;
  gap: 12px;
}

/* 未保存修改提示：贴近保存按钮，不占用输入框标题行 */
.unsaved-hint {
  align-self: center;
  font-size: 11.5px;
  color: var(--warn);
  white-space: nowrap;
}

.quota-input-wrap {
  flex: 1;
  max-width: 360px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.input-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
}

.input-label em {
  color: var(--danger);
  font-style: normal;
}

.quota-input-line {
  display: flex;
  align-items: center;
  gap: 8px;
}

.input {
  width: 100%;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: var(--panel-bg);
  color: var(--text-primary);
  font-size: 13px;
  outline: none;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 14%, transparent);
}

/* 输入框禁用或保存中时降低透明度，避免误操作 */
.input:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.quota-input {
  font-variant-numeric: tabular-nums;
}

.quota-unit {
  font-size: 12px;
  color: var(--text-muted);
  flex-shrink: 0;
}

/* 快捷额度按钮 */
.quota-presets {
  margin-top: 10px;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.preset-label {
  font-size: 12px;
  color: var(--text-muted);
}

.preset-btn {
  padding: 4px 9px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: transparent;
  font-size: 11.5px;
  color: var(--text-secondary);
  cursor: pointer;
}

.preset-btn:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--accent);
}

/* 快捷填写按钮禁用态 */
.preset-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/* 通用按钮 */
.primary-btn,
.ghost-btn,
.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-radius: 9px;
  font-size: 12.5px;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.primary-btn {
  padding: 8px 14px;
  border: 1px solid var(--accent);
  background: var(--accent);
  color: var(--accent-text);
  font-weight: 500;
  /* 按钮不参与收缩、文案不换行，宽度随文字自然拉长 */
  flex-shrink: 0;
  white-space: nowrap;
}

.primary-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--accent) 86%, var(--text-secondary));
  border-color: color-mix(in srgb, var(--accent) 86%, var(--text-secondary));
}

.ghost-btn {
  padding: 7px 11px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-secondary);
}

.ghost-btn:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--accent);
}

.ghost-btn.danger:hover:not(:disabled) {
  border-color: var(--danger);
  color: var(--danger);
}

.icon-btn {
  width: 28px;
  height: 28px;
  border: none;
  background: transparent;
  color: var(--text-muted);
}

.icon-btn:hover {
  background: var(--panel-bg);
  color: var(--text-primary);
}

.primary-btn:disabled,
.ghost-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.spinning {
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

/* 渠道空态 */
.empty-box {
  margin-top: 16px;
  padding: 26px 18px;
  border-radius: 12px;
  border: 1px dashed var(--border);
  text-align: center;
  font-size: 12.5px;
  color: var(--text-muted);
}

.empty-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.empty-desc {
  margin-top: 5px;
  line-height: 1.6;
}

/* 渠道列表 */
.channel-list {
  margin-top: 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.channel-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid var(--border);
  background: var(--panel-bg);
}

.channel-main {
  min-width: 0;
  flex: 1;
}

.channel-title-line {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.channel-name {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.tag {
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  border: 1px solid var(--border);
  color: var(--text-muted);
}

.tag-platform {
  border-color: color-mix(in srgb, #8e6edd 32%, transparent);
  background: color-mix(in srgb, #8e6edd 10%, transparent);
  color: #8e6edd;
}

.tag-tenant {
  border-color: color-mix(in srgb, var(--accent) 30%, transparent);
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  color: var(--accent);
}

.tag-active {
  border-color: color-mix(in srgb, var(--ok) 32%, transparent);
  background: color-mix(in srgb, var(--ok) 10%, transparent);
  color: var(--ok);
}

.tag-disabled {
  border-color: color-mix(in srgb, var(--text-muted) 30%, transparent);
  background: color-mix(in srgb, var(--text-muted) 8%, transparent);
}

.channel-url {
  margin-top: 5px;
  font-size: 12px;
  color: var(--text-muted);
  word-break: break-all;
}

.channel-models {
  margin-top: 8px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.model-chip {
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  font-family: 'Cascadia Code', 'Consolas', 'Courier New', monospace;
  font-size: 11.5px;
  color: var(--text-secondary);
}

.channel-meta {
  margin-top: 8px;
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 11.5px;
  color: var(--text-muted);
}

.channel-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.readonly-text {
  font-size: 11.5px;
  color: var(--text-muted);
}

/* 渠道编辑弹窗 */
.editor-mask {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(15, 23, 42, 0.38);
}

.editor-modal {
  width: min(620px, 100%);
  max-height: 88vh;
  overflow-y: auto;
  border-radius: 16px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.18);
}

.editor-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 18px 10px;
}

.editor-head h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.editor-body {
  padding: 6px 18px 8px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.form-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

/* 字段标题行：左侧标签，右侧自动拉取等小按钮 */
.field-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

/* 小号描边按钮（自动拉取模型等） */
.mini-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 7px;
  border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
  background: color-mix(in srgb, var(--accent) 6%, transparent);
  color: var(--accent);
  font-size: 11.5px;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.mini-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  border-color: var(--accent);
}

.mini-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/* 自动拉取结果提示 */
.discover-notice {
  padding: 6px 9px;
  border-radius: 7px;
  border: 1px solid color-mix(in srgb, var(--ok) 28%, transparent);
  background: color-mix(in srgb, var(--ok) 8%, transparent);
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--ok);
  word-break: break-all;
}

/* 已选模型标签区域 */
.editor-models {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 10px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: var(--panel-bg);
}

.editor-models-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 11.5px;
  color: var(--text-muted);
}

.editor-model-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-height: 150px;
  overflow-y: auto;
}

/* 可移除的模型 ID 标签 */
.editor-model-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  padding: 3px 7px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  font-family: 'Cascadia Code', 'Consolas', 'Courier New', monospace;
  font-size: 11.5px;
  color: var(--text-secondary);
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease, background 0.15s ease;
}

.editor-model-chip span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.editor-model-chip:hover {
  border-color: var(--danger);
  background: color-mix(in srgb, var(--danger) 8%, transparent);
  color: var(--danger);
}

.form-row {
  display: flex;
  gap: 10px;
}

.form-row .form-field {
  flex: 1;
}

.form-row .form-field.narrow {
  flex: 0 0 110px;
}

.textarea {
  resize: vertical;
  min-height: 90px;
  line-height: 1.55;
  font-family: 'Cascadia Code', 'Consolas', 'Courier New', monospace;
}

.field-hint {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-muted);
}

.clear-key-row {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--text-secondary);
}

.form-error {
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--danger) 28%, transparent);
  background: color-mix(in srgb, var(--danger) 8%, transparent);
  font-size: 12px;
  color: var(--danger);
}

.editor-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 18px 16px;
}

/* 窄窗口自适应 */
@media (max-width: 820px) {
  /* 窄窗口下三张账号账本卡片改为纵向堆叠，避免数字与标签挤压 */
  .quota-stats {
    grid-template-columns: 1fr;
  }

  .channel-row {
    flex-direction: column;
  }

  .form-row {
    flex-wrap: wrap;
  }
}
</style>