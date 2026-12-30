<template>
  <!-- 输入框左下角工作模式选择器（阶段 7）：执行 / 规划 / 问答，按账号持久化并随请求传给主进程 -->
  <div class="mode-picker">
    <!-- 触发胶囊：显示当前模式名称，点击展开三项单选 -->
    <button
      type="button"
      class="c-chip mode-trigger"
      :class="{ active: open }"
      :title="`当前工作模式：${currentMeta.label}，点击切换`"
      @click.stop="toggleOpen"
    >
      <!-- 当前模式图标 -->
      <component :is="currentMeta.icon" :size="13" :stroke-width="1.75" />
      <!-- 当前模式名称 -->
      <span>{{ currentMeta.label }}</span>
      <!-- 展开箭头 -->
      <ChevronDown :size="12" :stroke-width="1.75" class="mode-caret" :class="{ open }" />
    </button>

    <!-- 透明遮罩：点击空白处收起 -->
    <div v-if="open" class="mode-backdrop" @click="open = false" />

    <!-- 三项工作模式弹层 -->
    <div v-if="open" class="mode-menu" role="menu" aria-label="选择工作模式" @click.stop>
      <!-- 逐个渲染工作模式 -->
      <button
        v-for="item in AGENT_MODE_OPTIONS"
        :key="item.value"
        type="button"
        class="mode-option"
        :class="{ active: mode === item.value }"
        role="menuitemradio"
        :aria-checked="mode === item.value"
        @click="selectMode(item.value)"
      >
        <!-- 左侧图标 -->
        <component :is="item.icon" :size="16" :stroke-width="1.75" class="mode-option-icon" />
        <!-- 中间两行：名称 + 说明 -->
        <span class="mode-option-body">
          <span class="mode-option-label">{{ item.label }}</span>
          <span class="mode-option-desc">{{ item.description }}</span>
        </span>
        <!-- 选中对勾 -->
        <Check v-if="mode === item.value" :size="15" :stroke-width="2" class="mode-option-check" />
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Check, ChevronDown, ListTodo, MessageSquare, Sparkles } from 'lucide-vue-next'
// 工作模式共享类型
import type { AgentMode } from '@shared/models'
// 账号级本地偏好读写：工作模式按登录账号隔离保存
import { readAccountPref, writeAccountPref } from '../../composables/accountPrefs'
// 认证仓库：换账号后重新读取新账号偏好
import { useAuthStore } from '../../stores/auth'

/** 账号偏好存储键：当前选中的工作模式 */
const AGENT_MODE_PREF_KEY = 'agent-mode'

/** 单个工作模式选项的展示信息。 */
interface AgentModeOption {
  // 模式值
  value: AgentMode
  // 中文名
  label: string
  // 说明文案
  description: string
  // 图标组件
  icon: typeof Sparkles
}

/** 三档工作模式定义（执行 / 规划 / 问答）。 */
const AGENT_MODE_OPTIONS: AgentModeOption[] = [
  {
    value: 'craft',
    label: '执行模式',
    description: '允许调用本地、Skill、MCP 与子 Agent 工具直接完成任务',
    icon: Sparkles
  },
  {
    value: 'plan',
    label: '规划模式',
    description: '只读调研并列出计划，不改文件、不执行命令、不调用有副作用的工具',
    icon: ListTodo
  },
  {
    value: 'ask',
    label: '问答模式',
    description: '不调用任何工具，直接基于上下文和已有知识回答',
    icon: MessageSquare
  }
]

// 当前工作模式，由父组件 ChatView 通过 v-model 绑定
const mode = defineModel<AgentMode>({ default: 'craft' })
// 认证仓库：账号切换时重读偏好
const auth = useAuthStore()
// 弹层是否展开
const open = ref(false)

/** 判断字符串是否为合法工作模式。 */
function isAgentMode(value: string | null): value is AgentMode {
  // 三档之一才合法
  return value === 'craft' || value === 'plan' || value === 'ask'
}

/** 读取当前账号保存的工作模式，没有或非法时回退执行模式。 */
function readSavedMode(): AgentMode {
  // 按账号作用域读本地偏好
  const saved = readAccountPref(AGENT_MODE_PREF_KEY)
  // 合法就用保存值
  if (isAgentMode(saved)) return saved
  // 默认执行模式
  return 'craft'
}

/** 当前选中模式的展示信息。 */
const currentMeta = computed<AgentModeOption>(() => {
  // 按当前值查找，异常时回退执行模式
  return AGENT_MODE_OPTIONS.find((item) => item.value === mode.value) ?? AGENT_MODE_OPTIONS[0]
})

/** 展开或收起弹层。 */
function toggleOpen(): void {
  // 取反
  open.value = !open.value
}

/** 选择某个工作模式：更新 v-model、写入账号偏好并收起弹层。 */
function selectMode(value: AgentMode): void {
  // 更新选中值
  mode.value = value
  // 按当前账号持久化，下次打开沿用
  writeAccountPref(AGENT_MODE_PREF_KEY, value)
  // 收起弹层
  open.value = false
}

// Esc 收起弹层
function onKeydown(event: KeyboardEvent): void {
  // 仅打开状态响应 Esc
  if (event.key === 'Escape' && open.value) open.value = false
}

// 账号切换时：收起弹层并读取新账号保存的工作模式
watch(
  () => auth.userId,
  () => {
    // 关闭弹层，避免跨账号残留
    open.value = false
    // 重新读取偏好
    mode.value = readSavedMode()
  }
)

// 挂载时读取一次当前账号偏好，并监听 Esc
onMounted(() => {
  // 回填上次选择
  mode.value = readSavedMode()
  // 注册键盘监听
  window.addEventListener('keydown', onKeydown)
})

// 卸载时移除监听
onBeforeUnmount(() => {
  // 清理全局监听
  window.removeEventListener('keydown', onKeydown)
})
</script>

<style scoped>
/* 定位锚点：弹层相对胶囊向上展开 */
.mode-picker {
  position: relative;
}

/* 触发胶囊：沿用输入区 chip 风格，展开时高亮 */
.mode-trigger {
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
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s ease, color 0.12s ease;
}

.mode-trigger:hover,
.mode-trigger.active {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 展开箭头旋转 */
.mode-caret {
  transition: transform 0.15s ease;
}

.mode-caret.open {
  transform: rotate(180deg);
}

/* 点击空白关闭弹层 */
.mode-backdrop {
  position: fixed;
  inset: 0;
  z-index: 72;
}

/* 弹层卡片：三行带说明与对勾 */
.mode-menu {
  position: absolute;
  left: 0;
  bottom: calc(100% + 8px);
  z-index: 73;
  width: 322px;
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

/* 单个模式选项：图标 + 两行文案 + 对勾 */
.mode-option {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  width: 100%;
  padding: 9px 10px;
  border: none;
  border-radius: 10px;
  background: transparent;
  color: var(--text-secondary);
  text-align: left;
  font-family: inherit;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.mode-option:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.mode-option.active {
  background: var(--bg-active);
  color: var(--text-primary);
}

/* 左侧图标：与第一行文字对齐 */
.mode-option-icon {
  flex-shrink: 0;
  margin-top: 2px;
  color: var(--text-muted);
}

.mode-option.active .mode-option-icon {
  color: var(--accent);
}

/* 中间两行文字 */
.mode-option-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.mode-option-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
  line-height: 1.3;
}

.mode-option-desc {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-muted);
}

/* 右侧选中对勾 */
.mode-option-check {
  flex-shrink: 0;
  margin-top: 2px;
  color: var(--accent);
}
</style>