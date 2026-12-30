<template>
  <!-- 输入框左下角权限模式选择器：三档可选，按账号持久化，发送对话时随请求传给主进程权限门控 -->
  <div class="perm-picker">
    <!-- 触发胶囊：显示当前权限模式名称，点击展开三项单选 -->
    <button
      type="button"
      class="c-chip perm-trigger"
      :class="{ active: open, danger: mode === 'allow_all' }"
      :title="`当前权限模式：${currentMeta.label}，点击切换`"
      @click.stop="toggleOpen"
    >
      <!-- 当前模式图标 -->
      <component :is="currentMeta.icon" :size="13" :stroke-width="1.75" />
      <!-- 当前模式名称 -->
      <span>{{ currentMeta.label }}</span>
      <!-- 展开箭头 -->
      <ChevronDown :size="12" :stroke-width="1.75" class="perm-caret" :class="{ open }" />
    </button>

    <!-- 透明遮罩：点击空白处收起 -->
    <div v-if="open" class="perm-backdrop" @click="open = false" />

    <!-- 三项权限模式弹层 -->
    <div v-if="open" class="perm-menu" role="menu" aria-label="选择权限模式" @click.stop>
      <!-- 逐个渲染权限模式 -->
      <button
        v-for="item in PERMISSION_OPTIONS"
        :key="item.value"
        type="button"
        class="perm-option"
        :class="{ active: mode === item.value, warn: item.value === 'allow_all' }"
        role="menuitemradio"
        :aria-checked="mode === item.value"
        @click="selectMode(item.value)"
      >
        <!-- 左侧图标 -->
        <component :is="item.icon" :size="16" :stroke-width="1.75" class="perm-option-icon" />
        <!-- 中间两行：名称 + 说明 -->
        <span class="perm-option-body">
          <span class="perm-option-label">{{ item.label }}</span>
          <span class="perm-option-desc">{{ item.description }}</span>
        </span>
        <!-- 选中对勾 -->
        <Check v-if="mode === item.value" :size="15" :stroke-width="2" class="perm-option-check" />
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  Check,
  ChevronDown,
  ShieldAlert,
  ShieldCheck,
  ShieldOff
} from 'lucide-vue-next'
// 权限模式共享类型
import type { PermissionMode } from '@shared/models'
// 账号级本地偏好读写：权限模式按登录账号隔离保存
import { readAccountPref, writeAccountPref } from '../../composables/accountPrefs'
// 全局自定义确认弹窗：切换到「全部允许」这类高风险权限前必须二次警告确认
import { askConfirm } from '../../composables/confirm'
// 认证仓库：换账号后重新读取新账号的权限模式偏好
import { useAuthStore } from '../../stores/auth'

/** 账号偏好存储键：当前选中的权限模式 */
const PERMISSION_PREF_KEY = 'permission-mode'

/** 单个权限模式选项的展示信息。 */
interface PermissionOption {
  // 模式值
  value: PermissionMode
  // 中文名
  label: string
  // 说明文案
  description: string
  // 图标组件
  icon: typeof ShieldCheck
}

/** 三档权限模式定义（对齐豆包权限下拉：始终询问 / 按需确认 / 全部允许）。 */
const PERMISSION_OPTIONS: PermissionOption[] = [
  {
    value: 'always_ask',
    label: '始终询问',
    description: '在本地电脑上编辑外部文件或访问互联网始终询问',
    icon: ShieldAlert
  },
  {
    value: 'on_demand',
    label: '按需确认',
    description: '只针对有风险的操作进行询问',
    icon: ShieldCheck
  },
  {
    value: 'allow_all',
    label: '全部允许',
    description: '不受限制的访问互联网和编辑你电脑上的任何文件',
    icon: ShieldOff
  }
]

// 当前权限模式，由父组件 ChatView 通过 v-model 绑定
const mode = defineModel<PermissionMode>({ default: 'on_demand' })
// 认证仓库：账号切换时重读偏好
const auth = useAuthStore()
// 弹层是否展开
const open = ref(false)

/** 判断字符串是否为合法权限模式。 */
function isPermissionMode(value: string | null): value is PermissionMode {
  // 三档之一才合法
  return value === 'always_ask' || value === 'on_demand' || value === 'allow_all'
}

/** 读取当前账号保存的权限模式，没有或非法时回退“按需确认”。 */
function readSavedMode(): PermissionMode {
  // 按账号作用域读本地偏好
  const saved = readAccountPref(PERMISSION_PREF_KEY)
  // 合法就用保存值
  if (isPermissionMode(saved)) return saved
  // 默认按需确认
  return 'on_demand'
}

/** 当前选中模式的展示信息。 */
const currentMeta = computed<PermissionOption>(() => {
  // 按当前值查找，异常时回退按需确认
  return PERMISSION_OPTIONS.find((item) => item.value === mode.value) ?? PERMISSION_OPTIONS[1]
})

/** 展开或收起弹层。 */
function toggleOpen(): void {
  // 取反
  open.value = !open.value
}

/** 选择某个权限模式：高风险模式先二次警告确认，再更新 v-model、写入账号偏好并收起弹层。 */
async function selectMode(value: PermissionMode): Promise<void> {
  // 先收起弹层，避免确认弹窗叠在菜单上
  open.value = false
  // 点击当前已选模式直接结束，不重复弹确认
  if (value === mode.value) return
  // 切换到「全部允许」前必须弹出危险警告确认
  if (value === 'allow_all') {
    // 等待用户在全局确认弹窗里的选择：取消或点遮罩/Esc 都返回 false
    const confirmed = await askConfirm({
      // 标题直接点明风险动作
      title: '开启「全部允许」权限？',
      // 说明开启后将失去哪些保护
      message:
        '开启后，智能体将不再询问即可访问互联网、读取或编辑你电脑上的任意文件并执行命令，工作区边界和工具权限确认都会被跳过；若本机容器沙箱不可用，命令与脚本还会自动降级到宿主机执行（会写入审计）。仅建议在处理可信任务时临时使用。',
      // 确认按钮明确表达仍要开启，默认焦点落在取消
      confirmText: '仍要开启',
      // 取消文案
      cancelText: '取消',
      // 使用红色危险按钮和橙色警示图标
      danger: true
    })
    // 用户取消时保持原权限模式不变
    if (!confirmed) return
  }
  // 更新选中值
  mode.value = value
  // 按当前账号持久化，下次打开沿用
  writeAccountPref(PERMISSION_PREF_KEY, value)
}

// Esc 收起弹层
function onKeydown(event: KeyboardEvent): void {
  // 仅打开状态响应 Esc
  if (event.key === 'Escape' && open.value) open.value = false
}

// 账号切换时：收起弹层并读取新账号保存的权限模式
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
.perm-picker {
  position: relative;
}

/* 触发胶囊：沿用输入区 chip 风格，展开时高亮 */
.perm-trigger {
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

.perm-trigger:hover,
.perm-trigger.active {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 「全部允许」生效时胶囊用橙色警示，提醒当前处于高风险权限状态 */
.perm-trigger.danger {
  color: #d97706;
}

.perm-trigger.danger:hover,
.perm-trigger.danger.active {
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
}

/* 展开箭头旋转 */
.perm-caret {
  transition: transform 0.15s ease;
}

.perm-caret.open {
  transform: rotate(180deg);
}

/* 点击空白关闭弹层 */
.perm-backdrop {
  position: fixed;
  inset: 0;
  z-index: 72;
}

/* 弹层卡片：与豆包权限下拉一致，三行带说明与对勾 */
.perm-menu {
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
.perm-option {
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

.perm-option:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.perm-option.active {
  background: var(--bg-active);
  color: var(--text-primary);
}

/* 左侧图标：与第一行文字对齐 */
.perm-option-icon {
  flex-shrink: 0;
  margin-top: 2px;
  color: var(--text-muted);
}

.perm-option.active .perm-option-icon {
  color: var(--accent);
}

/* 「全部允许」选项图标用橙色提示风险，与普通选项区分 */
.perm-option.warn .perm-option-icon {
  color: #d97706;
}

/* 中间两行文字 */
.perm-option-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.perm-option-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
  line-height: 1.3;
}

.perm-option-desc {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-muted);
}

/* 右侧选中对勾 */
.perm-option-check {
  flex-shrink: 0;
  margin-top: 2px;
  color: var(--accent);
}
</style>