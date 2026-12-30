<template>
  <!-- 输入框右下角的模型与推理强度入口，点击后展开 Codex 风格卡片 -->
  <div ref="rootRef" class="model-picker">
    <!-- 触发按钮：显示当前模型和推理档位；没配置模型时显示添加入口 -->
    <button class="c-chip model-trigger" type="button" @click="toggleOpen">
      <!-- 有模型时展示闪电、模型名、档位 -->
      <template v-if="currentModel">
        <!-- 闪电图标 -->
        <Zap :size="13" :stroke-width="1.9" :class="{ 'purple-icon': effort === 'max' }" />
        <!-- 模型名称 -->
        <span class="trigger-model">{{ currentModel.name }}</span>
        <!-- 支持推理时显示当前档位 -->
        <span v-if="currentModel.supportsReasoning" class="trigger-effort" :class="{ max: effort === 'max' }">
          {{ effortLabel }}
        </span>
        <!-- 展开箭头 -->
        <ChevronDown :size="12" :stroke-width="1.75" class="trigger-chevron" :class="{ open }" />
      </template>
      <!-- 没有模型时提示添加 -->
      <template v-else>
        <!-- 加号图标 -->
        <Plus :size="13" :stroke-width="1.9" />
        <!-- 提示文字 -->
        <span>添加模型</span>
      </template>
    </button>

    <!-- 弹出卡片 -->
    <transition name="picker-pop">
      <!-- 打开时渲染 -->
      <div v-if="open" class="picker-popover" role="dialog" aria-label="模型与推理强度">
        <!-- 有模型时显示完整卡片 -->
        <template v-if="currentModel">
          <!-- 顶部：当前档位 + 恢复默认按钮 -->
          <div class="effort-head">
            <!-- 当前档位文字，最高档变紫 -->
            <span class="effort-title" :class="{ max: effort === 'max' }">
              <!-- 小闪电 -->
              <Zap :size="13" :stroke-width="2" />
              <!-- 档位名 -->
              {{ effortLabel }}
            </span>
            <!-- 恢复模型默认档位 -->
            <button
              type="button"
              class="reset-btn"
              title="恢复模型默认强度"
              :disabled="effort === currentModel.defaultReasoningEffort"
              @click="resetEffort"
            >
              <!-- 重置图标 -->
              <RotateCcw :size="14" :stroke-width="1.8" />
            </button>
          </div>

          <!-- 模型行：点击展开模型列表 -->
          <button type="button" class="model-row" @click="modelListOpen = !modelListOpen">
            <!-- 模型名称 -->
            <span class="model-row-name">{{ currentModel.name }}</span>
            <!-- 右箭头，展开后旋转 -->
            <ChevronRight :size="14" :stroke-width="1.8" class="model-row-arrow" :class="{ open: modelListOpen }" />
          </button>

          <!-- 模型下拉列表：按真实来源分组（云端模型/本地/各提供商/自定义），组内保持原顺序 -->
          <transition name="model-list">
            <!-- 展开时显示 -->
            <div v-if="modelListOpen" class="model-list">
              <!-- 逐组渲染 -->
              <template v-for="group in groupedModels" :key="group.key">
                <!-- 组头：组名 + 仅云端模型组展示真实平台剩余额度 -->
                <div class="model-group-head">
                  <!-- 组名 -->
                  <span class="model-group-label">{{ group.label }}</span>
                  <!-- 阶段 21T：只有云端模型扣平台额度，额度提示只在云端组展示，其余分组不重复提醒 -->
                  <span
                    v-if="group.key === 'cloud'"
                    class="model-group-hint"
                    :class="{ exhausted: quotaDisplay.exhausted, muted: !quotaDisplay.available && !quotaDisplay.exhausted }"
                    :title="quotaDisplay.detail"
                  >{{ quotaDisplay.pickerText }}</span>
                </div>
                <!-- 组内模型条目 -->
                <button
                  v-for="item in group.items"
                  :key="item.id"
                  type="button"
                  class="model-option"
                  :class="{ active: item.id === currentModel?.id }"
                  @click="selectModel(item)"
                >
                  <!-- 左侧信息：云端模型组只显示模型名，其余组附带真实模型 ID -->
                  <span class="model-option-body">
                    <!-- 模型显示名 -->
                    <span class="model-option-name">{{ item.name }}</span>
                    <!-- 非云端模型才显示真实模型 ID（分组头已经标明提供商） -->
                    <span v-if="group.key !== 'cloud'" class="model-option-meta">{{ modelPickerMetaLabel(item, group.key) }}</span>
                  </span>
                  <!-- 当前模型打勾 -->
                  <Check v-if="item.id === currentModel?.id" :size="15" :stroke-width="2" />
                </button>
              </template>
              <!-- 去设置页管理模型 -->
              <button type="button" class="manage-models" @click="goSettings">
                <!-- 设置图标 -->
                <Settings2 :size="13" :stroke-width="1.8" />
                <!-- 文字 -->
                <span>管理模型</span>
              </button>
            </div>
          </transition>

          <!-- 推理强度滑轨 -->
          <div class="slider-wrap">
            <!-- 复用通用滑轨组件，模型支持推理时才能拖动 -->
            <ReasoningEffortSlider
              :model-value="effort"
              :disabled="!currentModel.supportsReasoning"
              @update:model-value="setEffort"
            />
          </div>

          <!-- 底部提示：最高档提醒额度，不支持的模型给出说明 -->
          <div class="effort-foot">
            <!-- 支持推理时按档位显示提示 -->
            <template v-if="currentModel.supportsReasoning">
              <!-- 最高档显示紫色消耗提醒 -->
              <span v-if="effort === 'max'" class="foot-max">使用额度消耗更快</span>
              <!-- 其他档位显示说明 -->
              <span v-else>{{ currentEffortDescription }}</span>
            </template>
            <!-- 不支持推理时说明原因 -->
            <span v-else>当前模型未开启推理强度</span>
          </div>
        </template>

        <!-- 没有模型时的空状态 -->
        <div v-else class="empty-models">
          <!-- 提示标题 -->
          <div class="empty-title">还没有配置模型</div>
          <!-- 说明文字 -->
          <p class="empty-desc">去设置里添加 DeepSeek、OpenAI、Claude、通义、Kimi、Ollama 或任意 OpenAI 兼容接口。</p>
          <!-- 跳转设置页按钮 -->
          <button type="button" class="empty-btn" @click="goSettings">
            <!-- 加号 -->
            <Plus :size="14" :stroke-width="2" />
            <!-- 文字 -->
            <span>去设置添加模型</span>
          </button>
        </div>
      </div>
    </transition>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Check, ChevronDown, ChevronRight, Plus, RotateCcw, Settings2, Zap } from 'lucide-vue-next'
import { REASONING_LEVELS } from '@shared/models'
import type { ModelProfileView, ReasoningEffort } from '@shared/models'
// 分组纯函数：按保存的提供商预设分组（云端/本地/各官方提供商/自定义），与离线测试共用同一套规则
import { groupModelsForPicker, modelPickerMetaLabel } from '@shared/model-groups'
// 阶段 21T：平台额度纯展示工具，和侧栏/管理员页共用同一套状态与数字格式
import { buildPlatformQuotaDisplay } from '@shared/quota-format'
import { useModels } from '../../composables/useModels'
import { useSettingsStore } from '../../stores/settings'
// 阶段 21T：平台额度仓库（单一数据源），云端组头部直接读取真实剩余 Token
import { usePlatformQuotaStore } from '../../stores/platformQuota'
import ReasoningEffortSlider from '../common/ReasoningEffortSlider.vue'
// 引入按账号隔离的本地偏好读写
import { readAccountPref, writeAccountPref } from '../../composables/accountPrefs'
// 引入认证仓库，账号切换时重新读取新账号的模型偏好
import { useAuthStore } from '../../stores/auth'

// 每个模型的推理强度分开记，前缀拼上模型 id，避免切换模型串档
const EFFORT_PREF_PREFIX = 'effort-'

// 设置弹窗全局状态，用来打开模型管理
const settingsStore = useSettingsStore()
// 认证仓库：账号切换时按新账号重读上次选的模型
const auth = useAuthStore()
// 模型列表与共享的当前选中模型（与侧栏余额展示同一份数据源）
const { models, activeModelId, syncActiveModelId, setActiveModelId, activeModel: currentModel, loadModels } = useModels()
// 阶段 21T：平台额度仓库，云端模型分组头读取这里的真实余额
const quotaStore = usePlatformQuotaStore()
// 阶段 21T：根据汇总生成统一展示文案（加载中/不可用/可用/已用尽）
const quotaDisplay = computed(() => buildPlatformQuotaDisplay(quotaStore.summary, quotaStore.loading))

// 卡片是否展开
const open = ref(false)
// 模型下拉列表是否展开
const modelListOpen = ref(false)
// 整个组件根节点，用来判断点击外部关闭
const rootRef = ref<HTMLElement | null>(null)
// 当前推理强度，默认中档
const effort = ref<ReasoningEffort>('medium')

// 判断字符串是不是合法档位
function isEffort(value: string | null): value is ReasoningEffort {
  // 四档之一才合法
  return value === 'low' || value === 'medium' || value === 'high' || value === 'max'
}

// 当前档位对应的选项对象
const currentEffort = computed(() => {
  // 查找失败时回退中档
  return REASONING_LEVELS.find((item) => item.value === effort.value) ?? REASONING_LEVELS[1]
})

// 当前档位中文名
const effortLabel = computed(() => currentEffort.value.label)

// 当前档位说明
const currentEffortDescription = computed(() => currentEffort.value.description)

// 分组后的模型列表：按真实来源分组，只保留非空组，组内保持原顺序
const groupedModels = computed(() => groupModelsForPicker(models.value))

// 从 localStorage 读取某个模型上次用的档位
function readEffortFor(model: ModelProfileView): ReasoningEffort {
  // 按当前账号作用域拼出该模型的存储键并读取
  const saved = readAccountPref(`${EFFORT_PREF_PREFIX}${model.id}`)
  // 存过合法值就用存的值
  if (isEffort(saved)) return saved
  // 否则用模型配置里的默认档位
  return model.defaultReasoningEffort
}

// 监听当前模型变化：切换模型或首次加载时同步选中 ID 与档位
watch(
  () => currentModel.value?.id,
  () => {
    // 没有模型时不处理
    const model = currentModel.value
    // 没模型直接返回
    if (!model) return
    // 同步共享选中 ID（写入账号偏好，侧栏余额监听后刷新）
    if (activeModelId.value !== model.id) setActiveModelId(model.id)
    // 读取该模型的档位
    effort.value = readEffortFor(model)
  },
  { immediate: true }
)

// 换账号时按新账号作用域重读「上次选的模型」，避免沿用上一个账号的选择
watch(
  () => auth.userId,
  () => {
    // 从新账号命名空间读取，没有记录就等 currentModel 回退默认模型再写入
    syncActiveModelId()
  }
)

// 打开或关闭卡片
function toggleOpen(): void {
  // 取反
  open.value = !open.value
  // 关闭时顺便收起模型列表
  if (!open.value) {
    // 收起模型列表
    modelListOpen.value = false
    // 关闭后不发起请求
    return
  }
  // 阶段 21T：展开选择器时强制刷新一次平台额度，保证看到的是最新余额
  void quotaStore.refresh(true)
}

// 选择模型
function selectModel(model: ModelProfileView): void {
  // 更新共享选中模型（写入账号偏好，侧栏余额会同步刷新）
  setActiveModelId(model.id)
  // 读取该模型档位
  effort.value = readEffortFor(model)
  // 收起模型列表，保留卡片方便继续调档位
  modelListOpen.value = false
}

// 切换推理强度
function setEffort(value: ReasoningEffort): void {
  // 当前模型必须支持推理
  if (!currentModel.value?.supportsReasoning) return
  // 更新内存状态
  effort.value = value
  // 按当前账号 + 模型持久化到本地
  writeAccountPref(`${EFFORT_PREF_PREFIX}${currentModel.value.id}`, value)
}

// 恢复模型默认强度
function resetEffort(): void {
  // 没模型时不处理
  const model = currentModel.value
  // 没模型直接返回
  if (!model) return
  // 用模型配置的默认档位
  effort.value = model.defaultReasoningEffort
  // 按当前账号 + 模型写入本地
  writeAccountPref(`${EFFORT_PREF_PREFIX}${model.id}`, model.defaultReasoningEffort)
}

// 打开设置弹窗并定位到模型分类
function goSettings(): void {
  // 关闭弹层
  open.value = false
  // 打开设置弹窗的模型面板
  settingsStore.openAt('models')
}

// 点击外部关闭卡片
function handleOutside(event: MouseEvent): void {
  // 没打开就不用管
  if (!open.value) return
  // 拿到点击目标
  const target = event.target as Node | null
  // 点击在组件外部时关闭
  if (rootRef.value && target && !rootRef.value.contains(target)) {
    // 关闭卡片
    open.value = false
    // 收起模型列表
    modelListOpen.value = false
  }
}

// 按 Esc 关闭卡片
function handleKeydown(event: KeyboardEvent): void {
  // 只有打开且按了 Esc 才处理
  if (open.value && event.key === 'Escape') {
    // 关闭卡片
    open.value = false
    // 收起模型列表
    modelListOpen.value = false
  }
}

onMounted(async () => {
  // 页面挂载后加载模型列表，失败时保持空状态
  try {
    // 首次加载不强制刷新
    await loadModels()
  } catch {
    // 加载失败时卡片会显示空状态，这里不打断聊天页
  }
  // 阶段 21T：挂载后触发一次平台额度查询（Store 内部会走短缓存与并发去重）
  void quotaStore.refresh()
  // 监听点击外部
  document.addEventListener('mousedown', handleOutside)
  // 监听键盘
  document.addEventListener('keydown', handleKeydown)
})

onBeforeUnmount(() => {
  // 卸载时移除点击监听
  document.removeEventListener('mousedown', handleOutside)
  // 卸载时移除键盘监听
  document.removeEventListener('keydown', handleKeydown)
})
</script>

<style scoped>
.model-picker {
  position: relative;
}

.model-trigger {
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

.model-trigger:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.trigger-model {
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.trigger-effort {
  color: #2563eb;
  font-weight: 500;
}

.trigger-effort.max {
  color: #9b5cff;
}

.purple-icon {
  color: #9b5cff;
}

.trigger-chevron {
  color: var(--text-muted);
  transition: transform 0.15s ease;
}

.trigger-chevron.open {
  transform: rotate(180deg);
}

/* Codex 风格弹出卡片 */
.picker-popover {
  position: absolute;
  right: 0;
  bottom: calc(100% + 10px);
  z-index: 40;
  width: 304px;
  padding: 14px 14px 12px;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  border-radius: 18px;
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.14), 0 2px 8px rgba(0, 0, 0, 0.06);
}

:root[data-theme='dark'] .picker-popover {
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.55);
}

.effort-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 24px;
  margin-bottom: 2px;
}

.effort-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 13px;
  font-weight: 600;
  color: #1a6fe0;
  transition: color 0.18s ease;
}

.effort-title.max {
  color: #9b5cff;
}

.reset-btn {
  width: 24px;
  height: 24px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.reset-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.reset-btn:disabled {
  opacity: 0.35;
  cursor: default;
}

.model-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 4px 2px 8px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12.5px;
  cursor: pointer;
}

.model-row:hover {
  color: var(--text-primary);
}

.model-row-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-row-arrow {
  color: var(--text-muted);
  transition: transform 0.15s ease;
}

.model-row-arrow.open {
  transform: rotate(90deg);
}

.model-list {
  margin: 0 0 10px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-surface);
  max-height: 196px;
  overflow-y: auto;
}

/* 分组头：来源组名 + 额度提示 */
.model-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 7px 8px 3px;
}

.model-group-head:first-child {
  padding-top: 3px;
}

.model-group-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
}

.model-group-hint {
  font-size: 10.5px;
  color: var(--text-muted);
  cursor: default;
}

/* 阶段 21T：平台额度已用尽时红字警示 */
.model-group-hint.exhausted {
  color: var(--danger, #dc2626);
  font-weight: 600;
}

/* 阶段 21T：额度加载中或查询失败时弱化显示，不伪造数字 */
.model-group-hint.muted {
  opacity: 0.65;
}

.model-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 7px 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-primary);
  text-align: left;
  cursor: pointer;
}

.model-option:hover {
  background: var(--bg-hover);
}

.model-option.active {
  background: var(--bg-active);
}

.model-option-body {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.model-option-name {
  font-size: 12.5px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-option-meta {
  font-size: 11px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.manage-models {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  margin-top: 4px;
  padding: 7px 8px;
  border: none;
  border-top: 1px solid var(--border);
  border-radius: 0 0 8px 8px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
}

.manage-models:hover {
  color: var(--text-primary);
}

.slider-wrap {
  padding: 2px 0 0;
}

.effort-foot {
  margin-top: 8px;
  min-height: 17px;
  font-size: 11.5px;
  color: var(--text-muted);
  text-align: left;
}

.foot-max {
  color: #9b5cff;
  font-weight: 500;
}

.empty-models {
  padding: 6px 2px 2px;
}

.empty-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.empty-desc {
  margin: 5px 0 12px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-muted);
}

.empty-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 32px;
  padding: 0 12px;
  border: none;
  border-radius: 9px;
  background: var(--accent);
  color: var(--accent-text);
  font-size: 12.5px;
  cursor: pointer;
}

.empty-btn:hover {
  opacity: 0.84;
}

.picker-pop-enter-active,
.picker-pop-leave-active {
  transition: opacity 0.14s ease, transform 0.14s ease;
}

.picker-pop-enter-from,
.picker-pop-leave-to {
  opacity: 0;
  transform: translateY(6px) scale(0.98);
}

.model-list-enter-active,
.model-list-leave-active {
  transition: opacity 0.12s ease;
}

.model-list-enter-from,
.model-list-leave-to {
  opacity: 0;
}

/* 小屏时卡片不要超出窗口左右 */
@media (max-width: 1180px) {
  .picker-popover {
    width: 286px;
  }
}
</style>