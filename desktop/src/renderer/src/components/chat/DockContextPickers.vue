<template>
  <div class="dock-pickers">
    <!-- 会话选择胶囊：输入区上方唯一上下文入口，显示当前会话标题，点开按项目/普通分组直接切换会话 -->
    <div class="dp-anchor">
      <button
        class="dp-btn"
        :class="{ active: open }"
        :disabled="!auth.userId"
        :title="auth.userId ? `当前账号：${auth.userName}${auth.tenantName ? `（${auth.tenantName}）` : ''}，点击切换会话` : '登录后选择会话'"
        @click.stop="toggleMenu"
      >
        <MessageSquare :size="13" :stroke-width="1.75" />
        <span class="dp-label">{{ sessionLabel }}</span>
        <ChevronDown :size="12" :stroke-width="1.75" class="dp-caret" :class="{ open }" />
      </button>

      <!-- 会话列表弹层：项目分组在前，普通会话在后；选中项目会话后自动在项目目录内操作 -->
      <div v-if="open" class="dp-menu" role="menu" @click.stop>
        <div class="dp-menu-head">
          <span>选择会话</span>
          <span class="dp-menu-sub">{{ convStore.list.length }} 个会话</span>
        </div>
        <div class="dp-menu-scroll">
          <!-- 项目分组：每个项目下列出所属会话 -->
          <template v-for="p in projectStore.list" :key="p.id">
            <div v-if="conversationsOfProject(p.id).length > 0" class="dp-group">
              <span class="dp-group-name" :title="`${p.name}\n工作目录：${p.workspacePath || '未设置'}`">
                <Folder :size="12" :stroke-width="1.75" />
                <span class="dp-group-text">{{ p.name }}</span>
              </span>
              <!-- 项目分组右侧快捷按钮：直接在该项目下新建会话 -->
              <button class="dp-group-add" title="在该项目中新建会话" @click="startNewInProject(p.id)">
                <Plus :size="12" :stroke-width="1.8" />
              </button>
            </div>
            <button
              v-for="c in conversationsOfProject(p.id)"
              :key="c.id"
              class="dp-item dp-nested"
              :class="{ active: c.id === convStore.currentId }"
              role="menuitem"
              @click="selectConversation(c.id)"
            >
              <MessageSquare :size="13" :stroke-width="1.75" class="dp-item-icon" />
              <span class="dp-item-title">{{ c.title }}</span>
              <Check v-if="c.id === convStore.currentId" :size="13" :stroke-width="2" class="dp-check" />
            </button>
          </template>

          <!-- 普通会话分组：不属于任何项目的会话 -->
          <div class="dp-group">
            <span class="dp-group-name">
              <MessageSquare :size="12" :stroke-width="1.75" />
              <span class="dp-group-text">普通会话</span>
            </span>
            <button class="dp-group-add" title="新建普通会话" @click="startNewNormal">
              <Plus :size="12" :stroke-width="1.8" />
            </button>
          </div>
          <button
            v-for="c in normalConversations"
            :key="c.id"
            class="dp-item"
            :class="{ active: c.id === convStore.currentId }"
            role="menuitem"
            @click="selectConversation(c.id)"
          >
            <MessageSquare :size="13" :stroke-width="1.75" class="dp-item-icon" />
            <span class="dp-item-title">{{ c.title }}</span>
            <Check v-if="c.id === convStore.currentId" :size="13" :stroke-width="2" class="dp-check" />
          </button>

          <!-- 没有任何真实会话时给出提示 -->
          <div v-if="convStore.list.length === 0" class="dp-empty">暂无会话，直接输入内容即可开始</div>
        </div>
        <div class="dp-menu-foot">
          <button class="dp-foot-btn" @click="startNewNormal">
            <SquarePen :size="13" :stroke-width="1.75" />
            <span>普通新对话</span>
          </button>
          <button class="dp-foot-btn" @click="openCreateProject">
            <FolderPlus :size="13" :stroke-width="1.75" />
            <span>新建项目</span>
          </button>
        </div>
      </div>
    </div>

    <!-- 透明遮罩：点空白处收起菜单 -->
    <div v-if="open" class="dp-backdrop" @click="open = false" />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  MessageSquare,
  Folder,
  FolderPlus,
  ChevronDown,
  Check,
  Plus,
  SquarePen
} from 'lucide-vue-next'
// 认证状态仓库：未登录禁用选择器，并在悬停提示展示当前账号
import { useAuthStore } from '../../stores/auth'
// 会话仓库：与侧栏共用同一份会话列表与当前会话
import { useConversationsStore } from '../../stores/conversations'
// 项目仓库：与侧栏项目分组共用同一份项目列表
import { useProjectsStore } from '../../stores/projects'
import type { ConversationView } from '@shared/models'

// 路由实例：在其他功能页切换会话时跳回聊天页
const router = useRouter()
// 当前路由：判断是否需要跳转
const route = useRoute()
// 认证状态仓库
const auth = useAuthStore()
// 会话仓库
const convStore = useConversationsStore()
// 项目仓库
const projectStore = useProjectsStore()

// 会话列表弹层是否展开
const open = ref(false)

// 取某个项目下的会话（会话列表已按更新时间倒序）
function conversationsOfProject(projectId: string): ConversationView[] {
  // 按 projectId 过滤
  return convStore.list.filter((item) => item.projectId === projectId)
}

// 普通会话：不属于任何项目
const normalConversations = computed<ConversationView[]>(() =>
  convStore.list.filter((item) => !item.projectId)
)

// 当前会话或项目草稿所属的项目：胶囊在项目场景只展示项目名，不展示具体会话标题
const currentProject = computed(() => {
  // 已有会话按会话的 projectId 关联项目
  const projectId = convStore.currentId ? convStore.current?.projectId : convStore.draftProjectId
  // 没有项目归属时返回空
  if (!projectId) return null
  // 从共享项目仓库取项目对象，保证与侧栏项目名称同源
  return projectStore.list.find((item) => item.id === projectId) ?? null
})

// 当前上下文是否处于项目中：已有项目会话或项目新对话草稿
const inProjectContext = computed(() =>
  convStore.currentId ? Boolean(convStore.current?.projectId) : Boolean(convStore.draftProjectId)
)

// 会话胶囊显示文案：项目场景只显示项目名；普通会话保留会话标题，没有会话时显示新对话
const sessionLabel = computed(() => {
  // 未登录提示先登录
  if (!auth.userId) return '未登录'
  // 项目场景只显示项目名，不再精确到具体会话
  if (inProjectContext.value) return currentProject.value?.name || '项目会话'
  // 普通会话有当前会话时显示会话标题
  if (convStore.currentId) return convStore.current?.title || '会话'
  // 普通新对话草稿
  return '新对话'
})

// 切换弹层：点击胶囊展开或收起
function toggleMenu(): void {
  // 取反
  open.value = !open.value
}

// 跳回聊天页（已在聊天页则不重复跳转）
async function ensureChatRoute(): Promise<void> {
  // 只在非聊天页时跳转
  if (route.path !== '/chat') await router.push('/chat')
}

// 选择某个会话：同步更新侧栏高亮与聊天区消息
async function selectConversation(id: string): Promise<void> {
  // 先收起菜单
  open.value = false
  // 打开目标会话（ChatView 监听 currentId 加载消息）
  convStore.open(id)
  // 其他页面时回到聊天页
  await ensureChatRoute()
}

// 开始普通新对话
async function startNewNormal(): Promise<void> {
  // 收起菜单
  open.value = false
  // 清空当前会话与草稿项目
  convStore.startNew('')
  // 回到聊天页
  await ensureChatRoute()
}

// 在指定项目下新建会话草稿
async function startNewInProject(projectId: string): Promise<void> {
  // 收起菜单
  open.value = false
  // 记录草稿所属项目，发送首条消息时创建项目会话
  convStore.startNew(projectId)
  // 回到聊天页
  await ensureChatRoute()
}

// 请求打开全局创建项目弹窗（AppLayout 承载弹窗并刷新项目列表）
function openCreateProject(): void {
  // 收起菜单
  open.value = false
  // 通知 AppLayout 打开弹窗
  projectStore.requestCreate()
}

// 全局按键：Esc 收起弹层
function onKeydown(event: KeyboardEvent): void {
  // 只在弹层打开且按 Esc 时收起
  if (event.key === 'Escape' && open.value) open.value = false
}

// 挂载后兜底加载项目列表（页面刷新时父组件与子组件挂载顺序不固定）
onMounted(() => {
  // 已登录且尚未加载时拉一次
  if (auth.userId && !projectStore.loaded) void projectStore.load()
  // 监听 Esc 收起菜单
  window.addEventListener('keydown', onKeydown)
})

// 卸载时移除键盘监听
onBeforeUnmount(() => {
  // 清理全局监听
  window.removeEventListener('keydown', onKeydown)
})
</script>

<style scoped>
/* 胶囊选择器容器：作为输入区底栏的一个内联选择器，夹在工作模式与权限模式之间 */
.dock-pickers {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 0;
  /* 作为底栏弹性子项允许收窄到剩余宽度，避免窄聊天时盖住右侧按钮 */
  min-width: 0;
  max-width: 100%;
}

/* 单个胶囊的定位锚点：弹层相对它向上展开 */
.dp-anchor {
  position: relative;
  /* 窄聊天宽度下允许胶囊随底栏收窄，不撑出底栏盖住右侧发送按钮 */
  min-width: 0;
  max-width: 100%;
}

/* 胶囊按钮：外观与输入区上下文胶囊一致，可点击展开选择弹层 */
.dp-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  min-width: 0;
  height: 28px;
  padding: 0 10px;
  border-radius: 8px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  color: var(--text-secondary);
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
  font-family: inherit;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.dp-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  color: var(--text-primary);
}

.dp-btn.active {
  background: var(--bg-active);
  border-color: var(--border-strong);
  color: var(--text-primary);
}

.dp-btn:disabled {
  cursor: default;
  opacity: 0.6;
}

/* 胶囊文案：超长省略，避免撑破输入区底栏 */
.dp-label {
  max-width: 150px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 下拉箭头：展开时旋转 180 度 */
.dp-caret {
  transition: transform 0.15s ease;
  flex-shrink: 0;
}

.dp-caret.open {
  transform: rotate(180deg);
}

/* 点击空白关闭弹层的遮罩 */
.dp-backdrop {
  position: fixed;
  inset: 0;
  z-index: 70;
}

/* 弹层卡片：在胶囊上方展开 */
.dp-menu {
  position: absolute;
  left: 0;
  bottom: calc(100% + 8px);
  z-index: 71;
  width: 340px;
  max-width: calc(100vw - 48px);
  border-radius: 14px;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  box-shadow: 0 14px 40px rgba(0, 0, 0, 0.18);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* 弹层标题行 */
.dp-menu-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 11px 14px 8px;
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
  flex-shrink: 0;
}

.dp-menu-sub {
  font-weight: 400;
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 列表滚动区 */
.dp-menu-scroll {
  max-height: 320px;
  overflow-y: auto;
  padding: 0 6px 6px;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

/* 分组标题行 */
.dp-group {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 8px 8px 4px;
  color: var(--text-muted);
  font-size: 11.5px;
}

.dp-group-name {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.dp-group-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 分组右侧的新建按钮 */
.dp-group-add {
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

.dp-group-add:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 列表项 */
.dp-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 32px;
  padding: 6px 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}

.dp-item:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.dp-item.active {
  background: var(--bg-active);
  color: var(--text-primary);
}

/* 项目下会话缩进 */
.dp-item.dp-nested {
  padding-left: 22px;
}

.dp-item-icon {
  flex-shrink: 0;
}

.dp-item-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 选中对勾 */
.dp-check {
  flex-shrink: 0;
  color: var(--accent);
}

/* 空状态 */
.dp-empty {
  padding: 10px 8px 12px;
  font-size: 12px;
  color: var(--text-muted);
  text-align: center;
}

/* 弹层底部操作区 */
.dp-menu-foot {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-top: 1px solid var(--border);
  flex-shrink: 0;
}

.dp-foot-btn {
  flex: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 30px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
}

.dp-foot-btn:hover {
  border-color: var(--border-strong);
  color: var(--text-primary);
}
</style>