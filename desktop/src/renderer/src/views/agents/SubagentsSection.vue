<template>
  <!-- 阶段 16D：自定义子 Agent 定义管理区，嵌入智能体页使用 -->
  <section class="subagents-section">
    <header class="subagents-head">
      <div>
        <h2>子 Agent 定义</h2>
        <p>为 subagent_run 配置可复用的子 Agent：独立提示词、模型、工具白名单与权限策略；可写子 Agent 只在隔离工作区修改文件，改动需你审批后才会合并。</p>
      </div>
      <button type="button" class="subagent-btn primary" @click="openCreate">
        <Plus :size="15" :stroke-width="2" />
        <span>新建子 Agent</span>
      </button>
    </header>

    <div v-if="loading && list.length === 0" class="subagent-empty">
      <Loader2 :size="16" class="spin" />
      <span>正在读取子 Agent 定义…</span>
    </div>
    <div v-else-if="list.length === 0" class="subagent-empty">
      <p>还没有自定义子 Agent。不创建也能使用默认只读调研子 Agent；创建后可让主 Agent 按名称调用。</p>
    </div>
    <div v-else class="subagent-grid">
      <article v-for="item in list" :key="item.id" class="subagent-card">
        <div class="subagent-card-head">
          <div class="subagent-icon">
            <Bot :size="17" :stroke-width="1.8" />
          </div>
          <div class="subagent-title">
            <h3>{{ item.name }}</h3>
            <p>{{ item.description || '未填写描述' }}</p>
          </div>
        </div>
        <div class="subagent-tags">
          <span class="tag" :class="item.mode">{{ item.mode === 'write' ? '可写（隔离工作区）' : '只读调研' }}</span>
          <span class="tag">{{ permissionLabel(item.permissionMode) }}</span>
          <span class="tag">{{ modelLabel(item.profileId) }}</span>
          <span class="tag">工具 {{ item.tools.length }} 个</span>
        </div>
        <div class="subagent-prompt">{{ item.systemPrompt || '未填写专用提示词，使用通用子 Agent 规则。' }}</div>
        <div class="subagent-actions">
          <span class="flex-spacer" />
          <button type="button" class="icon-btn" title="编辑子 Agent" @click="openEdit(item)">
            <Pencil :size="14" :stroke-width="1.8" />
          </button>
          <button type="button" class="icon-btn danger" title="删除子 Agent" @click="removeItem(item)">
            <Trash2 :size="14" :stroke-width="1.8" />
          </button>
        </div>
      </article>
    </div>

    <!-- 新建/编辑子 Agent 弹窗 -->
    <div v-if="modalOpen" class="subagent-modal-mask" @mousedown.self="closeModal">
      <div class="subagent-modal" role="dialog" aria-modal="true" :aria-label="modalTitle">
        <div class="subagent-modal-head">
          <h2>{{ modalTitle }}</h2>
          <button type="button" class="icon-btn" title="关闭" @click="closeModal">
            <X :size="16" :stroke-width="1.9" />
          </button>
        </div>
        <div class="subagent-modal-body">
          <div class="subagent-form-row two">
            <label class="subagent-field">
              <span class="subagent-label">名称（主 Agent 调用时引用）</span>
              <input v-model="form.name" type="text" maxlength="40" placeholder="例如：文档整理助手" @keydown.enter.prevent />
            </label>
            <label class="subagent-field">
              <span class="subagent-label">模型</span>
              <select v-model="form.profileId">
                <option value="">跟随主 Agent 当前模型</option>
                <option v-for="m in models" :key="m.id" :value="m.id">{{ m.name }} · {{ m.modelId }}</option>
              </select>
            </label>
          </div>

          <div class="subagent-form-row two">
            <label class="subagent-field">
              <span class="subagent-label">运行模式</span>
              <select v-model="form.mode" @change="onModeChange">
                <option value="readonly">只读调研（默认）</option>
                <option value="write">可写（独立隔离工作区 + 合并审批）</option>
              </select>
            </label>
            <label class="subagent-field">
              <span class="subagent-label">权限模式</span>
              <select v-model="form.permissionMode">
                <option value="inherit">继承父 Agent（只能更严格）</option>
                <option value="on_demand">按需确认</option>
                <option value="always_ask">每次调用都确认</option>
              </select>
            </label>
          </div>

          <label class="subagent-field">
            <span class="subagent-label">描述</span>
            <input v-model="form.description" type="text" maxlength="200" placeholder="一句话说明这个子 Agent 擅长什么" />
          </label>

          <label class="subagent-field">
            <span class="subagent-label">系统提示词</span>
            <textarea
              v-model="form.systemPrompt"
              rows="4"
              maxlength="8000"
              placeholder="例如：你负责把资料整理成结构化要点，输出前先核对文件名与数字。"
            />
            <span class="subagent-hint">
              {{ form.mode === 'write' ? '可写子 Agent 始终在隔离目录副本中工作，系统会额外注入隔离与合并审批规则。' : '只读子 Agent 不能写文件、执行命令或修改数据。' }}
            </span>
          </label>

          <label class="subagent-field">
            <span class="subagent-label">采样温度：{{ form.temperature.toFixed(2) }}</span>
            <input v-model.number="form.temperature" class="subagent-range" type="range" min="0" max="1" step="0.05" />
          </label>

          <div class="subagent-field">
            <span class="subagent-label">工具白名单</span>
            <span class="subagent-hint">留空/全不选会回退该模式默认工具；只读模式不能勾选写文件与命令执行工具。</span>
            <div class="subagent-tools">
              <label
                v-for="tool in toolCatalog"
                :key="tool.name"
                class="subagent-tool"
                :class="{ disabled: tool.writeTool && form.mode !== 'write' }"
              >
                <input
                  type="checkbox"
                  :checked="form.tools.includes(tool.name)"
                  :disabled="tool.writeTool && form.mode !== 'write'"
                  @change="toggleTool(tool.name)"
                />
                <span class="subagent-tool-name">{{ tool.label }} <code>{{ tool.name }}</code></span>
                <span class="subagent-tool-desc">{{ tool.description }}</span>
              </label>
            </div>
          </div>

          <p v-if="formError" class="subagent-error">{{ formError }}</p>
        </div>
        <div class="subagent-modal-foot">
          <button type="button" class="subagent-btn ghost" @click="closeModal">取消</button>
          <button type="button" class="subagent-btn primary" :disabled="saving" @click="submit">
            {{ saving ? '保存中…' : '保存子 Agent' }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { Bot, Loader2, Pencil, Plus, Trash2, X } from 'lucide-vue-next'
import type { SubagentConfigView } from '@shared/models'
import {
  SUBAGENT_DEFAULT_READONLY_TOOLS,
  SUBAGENT_DEFAULT_WRITE_TOOLS,
  SUBAGENT_TOOL_CATALOG,
  type SubagentMode,
  type SubagentPermissionMode
} from '@shared/subagent-config'
import { useModels } from '../../composables/useModels'
import { askConfirm } from '../../composables/confirm'

// 模型列表：用于选择子 Agent 绑定模型与卡片展示
const { models, loadModels } = useModels()
// 子 Agent 定义列表
const list = ref<SubagentConfigView[]>([])
// 是否加载中
const loading = ref(false)
// 弹窗是否打开
const modalOpen = ref(false)
// 是否正在保存
const saving = ref(false)
// 表单错误
const formError = ref('')
// 可选内置工具目录（与主进程共享）
const toolCatalog = SUBAGENT_TOOL_CATALOG

// 编辑表单
const form = reactive({
  id: '',
  name: '',
  description: '',
  systemPrompt: '',
  profileId: '',
  mode: 'readonly' as SubagentMode,
  permissionMode: 'inherit' as SubagentPermissionMode,
  temperature: 0.7,
  tools: [...SUBAGENT_DEFAULT_READONLY_TOOLS]
})

// 弹窗标题
const modalTitle = computed(() => (form.id ? '编辑子 Agent' : '新建子 Agent'))

// 权限模式中文展示
function permissionLabel(mode: SubagentPermissionMode): string {
  // 按模式映射
  if (mode === 'on_demand') return '按需确认'
  if (mode === 'always_ask') return '每次确认'
  return '继承父级权限'
}

// 模型展示名
function modelLabel(profileId: string): string {
  // 空值表示跟随主模型
  if (!profileId) return '跟随主 Agent 模型'
  // 查当前账号模型列表
  const found = models.value.find((item) => item.id === profileId)
  // 找到显示名称，找不到提示配置缺失
  return found ? `${found.name}` : '模型配置不可用'
}

// 加载子 Agent 定义列表
async function loadList(): Promise<void> {
  // 进入加载态
  loading.value = true
  try {
    // 调 preload 暴露的子 Agent 接口
    const result = await window.api.subagents.list()
    // 成功更新列表，失败保留旧列表
    if (result.ok) list.value = result.subagents
  } catch {
    // 读取异常保持现状
  } finally {
    // 退出加载态
    loading.value = false
  }
}

// 打开新建弹窗
function openCreate(): void {
  // 清空编辑 ID
  form.id = ''
  // 默认名称
  form.name = ''
  // 默认描述
  form.description = ''
  // 默认提示词
  form.systemPrompt = ''
  // 默认跟随主模型
  form.profileId = ''
  // 默认只读
  form.mode = 'readonly'
  // 默认继承父级权限
  form.permissionMode = 'inherit'
  // 默认温度
  form.temperature = 0.7
  // 默认只读工具
  form.tools = [...SUBAGENT_DEFAULT_READONLY_TOOLS]
  // 清空错误
  formError.value = ''
  // 打开弹窗
  modalOpen.value = true
}

// 打开编辑弹窗
function openEdit(item: SubagentConfigView): void {
  // 回填 ID
  form.id = item.id
  // 回填名称
  form.name = item.name
  // 回填描述
  form.description = item.description
  // 回填提示词
  form.systemPrompt = item.systemPrompt
  // 回填模型
  form.profileId = item.profileId
  // 回填模式
  form.mode = item.mode
  // 回填权限模式
  form.permissionMode = item.permissionMode
  // 回填温度
  form.temperature = item.temperature
  // 回填工具（只保留内置工具，MCP 白名单在运行时保留但界面不展示）
  form.tools = item.tools.filter((name) => SUBAGENT_TOOL_CATALOG.some((tool) => tool.name === name))
  // 清空错误
  formError.value = ''
  // 打开弹窗
  modalOpen.value = true
}

// 关闭弹窗
function closeModal(): void {
  // 关闭
  modalOpen.value = false
  // 清空错误
  formError.value = ''
}

// 模式切换时重置工具白名单为该模式默认集合，避免只读残留写工具
function onModeChange(): void {
  // 根据模式赋默认工具
  form.tools = form.mode === 'write' ? [...SUBAGENT_DEFAULT_WRITE_TOOLS] : [...SUBAGENT_DEFAULT_READONLY_TOOLS]
}

// 切换工具勾选
function toggleTool(name: string): void {
  // 已选则移除
  if (form.tools.includes(name)) form.tools = form.tools.filter((item) => item !== name)
  // 未选则加入
  else form.tools = [...form.tools, name]
}

// 保存子 Agent 定义
async function submit(): Promise<void> {
  // 先清空错误
  formError.value = ''
  // 名称必填校验
  if (!form.name.trim()) {
    formError.value = '请填写子 Agent 名称'
    return
  }
  // 进入保存态
  saving.value = true
  try {
    // 调保存接口
    const result = await window.api.subagents.save({
      ...(form.id ? { id: form.id } : {}),
      name: form.name,
      description: form.description,
      systemPrompt: form.systemPrompt,
      profileId: form.profileId,
      mode: form.mode,
      permissionMode: form.permissionMode,
      temperature: form.temperature,
      tools: form.tools
    })
    // 失败展示原因
    if (!result.ok) {
      formError.value = result.message || '保存失败'
      return
    }
    // 关闭弹窗并刷新列表
    modalOpen.value = false
    await loadList()
  } catch (error) {
    // 异常转可读错误
    formError.value = error instanceof Error ? error.message : '保存失败'
  } finally {
    // 退出保存态
    saving.value = false
  }
}

// 删除子 Agent 定义（自定义确认弹窗）
async function removeItem(item: SubagentConfigView): Promise<void> {
  // 先二次确认
  const confirmed = await askConfirm({
    title: `删除子 Agent「${item.name}」？`,
    message: '删除后主 Agent 将无法再按名称调用它，使用默认只读子 Agent 不受影响。',
    confirmText: '删除',
    cancelText: '取消',
    danger: true
  })
  // 用户取消直接返回
  if (!confirmed) return
  try {
    // 调删除接口
    const result = await window.api.subagents.remove(item.id)
    // 成功刷新列表
    if (result.ok) await loadList()
  } catch {
    // 删除异常不阻塞页面
  }
}

onMounted(() => {
  // 加载模型列表供选择器展示
  void loadModels()
  // 加载子 Agent 定义
  void loadList()
})
</script>

<style scoped>
.subagents-section {
  margin-top: 36px;
  padding-top: 24px;
  border-top: 1px solid var(--border);
}
.subagents-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
}
.subagents-head > div {
  flex: 1;
  min-width: 0;
}
.subagents-head h2 {
  margin: 0;
  font-size: 18px;
  color: var(--text-primary);
}
.subagents-head p {
  margin: 6px 0 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-secondary);
  max-width: 760px;
}
.subagent-empty {
  padding: 20px;
  border: 1px dashed var(--border);
  border-radius: 12px;
  color: var(--text-secondary);
  font-size: 13px;
  display: flex;
  align-items: center;
  gap: 8px;
}
.subagent-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 14px;
}
.subagent-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 16px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel-bg);
}
.subagent-card-head {
  display: flex;
  gap: 10px;
  align-items: flex-start;
}
.subagent-icon {
  width: 34px;
  height: 34px;
  border-radius: 9px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  display: grid;
  place-items: center;
  color: var(--text-secondary);
  flex-shrink: 0;
}
.subagent-title h3 {
  margin: 0;
  font-size: 14px;
  color: var(--text-primary);
}
.subagent-title p {
  margin: 3px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
}
.subagent-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.subagent-tags .tag {
  padding: 2px 7px;
  border-radius: 6px;
  font-size: 11px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  color: var(--text-secondary);
}
.subagent-tags .tag.write {
  color: #b45309;
}
.subagent-prompt {
  font-size: 12px;
  line-height: 1.55;
  color: var(--text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.subagent-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}
.flex-spacer {
  flex: 1;
}
.subagent-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 34px;
  padding: 0 13px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 13px;
  line-height: 1;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
}
.subagent-btn svg {
  flex-shrink: 0;
}
.subagent-btn.primary {
  background: var(--accent, #1f6feb);
  border-color: transparent;
  /* 深色主题 --accent 为浅色，文字必须跟随 --accent-text 才能保持对比度 */
  color: var(--accent-text, #fff);
}
.subagent-btn.ghost {
  background: transparent;
}
.subagent-btn:disabled {
  opacity: 0.6;
  cursor: default;
}
.icon-btn {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  display: grid;
  place-items: center;
  cursor: pointer;
}
.icon-btn:hover {
  background: var(--bg-surface);
  border-color: var(--border);
}
.icon-btn.danger:hover {
  color: #d64545;
}
.subagent-modal-mask {
  position: fixed;
  inset: 0;
  z-index: 80;
  background: rgba(0, 0, 0, 0.32);
  display: grid;
  place-items: center;
  padding: 24px;
}
.subagent-modal {
  width: 100%;
  max-width: 640px;
  max-height: calc(100vh - 48px);
  display: flex;
  flex-direction: column;
  border-radius: 16px;
  background: var(--panel-bg);
  border: 1px solid var(--border);
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.18);
}
.subagent-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 20px;
  border-bottom: 1px solid var(--border);
}
.subagent-modal-head h2 {
  margin: 0;
  font-size: 16px;
}
.subagent-modal-body {
  padding: 16px 20px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.subagent-modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 20px;
  border-top: 1px solid var(--border);
}
.subagent-form-row.two {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
.subagent-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.subagent-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
}
.subagent-field input[type='text'],
.subagent-field select,
.subagent-field textarea {
  width: 100%;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 13px;
  font-family: inherit;
}
.subagent-hint {
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-secondary);
}
.subagent-range {
  width: 100%;
}
.subagent-tools {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.subagent-tool {
  display: flex;
  align-items: baseline;
  gap: 7px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--text-primary);
}
.subagent-tool.disabled {
  opacity: 0.5;
}
.subagent-tool-name code {
  font-family: 'Cascadia Code', 'Consolas', monospace;
  font-size: 11px;
  color: var(--text-secondary);
}
.subagent-tool-desc {
  font-size: 11px;
  color: var(--text-secondary);
}
.subagent-error {
  margin: 0;
  font-size: 12px;
  color: #d64545;
}
.spin {
  animation: spin 1s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>