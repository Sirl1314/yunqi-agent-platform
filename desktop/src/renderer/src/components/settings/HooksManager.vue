<template>
  <!-- 生命周期 Hooks 管理（阶段 16C）：用户配置写入本地库，插件声明的 Hook 只读展示并标明信任门控结果 -->
  <div class="hk-panel">
    <!-- 能力说明与执行协议 -->
    <p class="hk-desc">
      在 Agent 生命周期的固定节点执行本机脚本：<code>PreToolUse</code> 可阻断调用或修改参数（修改后会重新走权限门控），
      <code>PostToolUse</code> 可回填反馈，<code>Stop</code> 可要求模型继续处理，<code>PreCompact</code> 可在上下文压缩前注入需要保留的内容，
      <code>SubagentStart</code> / <code>SubagentStop</code> 用于子 Agent 策略。
    </p>
    <p class="hk-desc">
      脚本从 stdin 读取 JSON 载荷；stdout 返回 JSON 指令：<code>{"decision":"block","reason":"..."}</code>、
      <code>{"decision":"modify","updatedArgs":{...}}</code>（仅 PreToolUse）或 <code>{"additionalContext":"..."}</code>；
      退出码 <code>2</code> 视为阻断，其他非零退出码只记审计不阻断。命令按「可执行程序 + 参数」直接启动，不经过 shell 拼接。
    </p>

    <!-- 新增 / 编辑表单 -->
    <div class="hk-form">
      <!-- 表单标题：区分新建与编辑 -->
      <div class="hk-form-head">
        <span class="hk-form-title">{{ editingId ? '编辑 Hook' : '新增 Hook' }}</span>
        <!-- 编辑时允许取消回到新建 -->
        <button v-if="editingId" class="hk-link" type="button" @click="resetDraft">取消编辑</button>
      </div>
      <!-- 第一行：名称、事件、匹配规则 -->
      <div class="hk-form-row">
        <input v-model="draftName" class="hk-input" type="text" placeholder="名称，如 禁止读取 .env" maxlength="80" />
        <select v-model="draftEvent" class="hk-select">
          <option v-for="item in eventOptions" :key="item.value" :value="item.value">{{ item.label }}</option>
        </select>
        <input v-model="draftMatcher" class="hk-input" type="text" placeholder="匹配：工具名/子 Agent 类型，支持 * 与逗号，空=全部" maxlength="200" />
      </div>
      <!-- 第二行：命令与参数 -->
      <div class="hk-form-row">
        <input v-model="draftCommand" class="hk-input" type="text" placeholder="可执行命令，如 node（不经 shell）" maxlength="500" />
        <input v-model="draftTimeout" class="hk-timeout" type="number" min="0.5" max="30" step="0.5" placeholder="超时(秒)" />
      </div>
      <!-- 第三行：参数列表（每行一个） -->
      <textarea
        v-model="draftArgsText"
        class="hk-textarea"
        rows="2"
        placeholder="命令参数，每行一个，例如：scripts/check-file.mjs"
        maxlength="2000"
      ></textarea>
      <!-- 第四行：说明 -->
      <input v-model="draftDescription" class="hk-input" type="text" placeholder="补充说明（可选）" maxlength="500" />
      <!-- 操作按钮 -->
      <div class="hk-form-actions">
        <button class="hk-primary" type="button" :disabled="saving || !draftCommand.trim()" @click="save()">
          {{ saving ? '保存中…' : editingId ? '保存修改' : '添加 Hook' }}
        </button>
        <span class="hk-tip">保存前会再次确认，因为 Hook 会在本机执行命令</span>
      </div>
    </div>

    <!-- 操作反馈 -->
    <div v-if="message" class="hk-message" :class="{ error: messageError }">{{ message }}</div>

    <!-- 列表标题 -->
    <div class="hk-list-head">当前 Hooks（{{ hooks.length }}）</div>

    <!-- 加载中 -->
    <div v-if="loading" class="hk-empty">正在读取生命周期 Hooks…</div>
    <!-- 空状态 -->
    <div v-else-if="hooks.length === 0" class="hk-empty">还没有配置 Hook。可以在上方新增，或启用带有 hooks 声明的官方 / 平台审核 Skill 插件。</div>
    <!-- Hook 列表 -->
    <div v-else class="hk-list">
      <div v-for="hook in hooks" :key="hook.id" class="hk-item" :class="{ disabled: !hook.enabled || !!hook.blockedReason }">
        <div class="hk-item-main">
          <!-- 标题行：名称 + 事件 + 来源徽标 + 状态 -->
          <div class="hk-item-title">
            <span class="hk-name">{{ hook.name }}</span>
            <span class="hk-event-badge">{{ eventLabel(hook.event) }}</span>
            <span v-if="hook.source === 'skill'" class="hk-source-badge">
              插件 · {{ hook.skillName }}{{ hook.trustLevel ? `（${trustLabel(hook.trustLevel)}）` : '' }}
            </span>
            <span v-else class="hk-source-badge user">用户配置</span>
            <span v-if="hook.blockedReason" class="hk-state blocked">未生效</span>
            <span v-else-if="!hook.enabled" class="hk-state off">已停用</span>
            <span v-else class="hk-state on">生效中</span>
          </div>
          <!-- 匹配与命令 -->
          <div class="hk-item-line">匹配：{{ hook.matcher || '全部' }} · 超时：{{ (hook.timeoutMs / 1000).toFixed(1) }}s</div>
          <div class="hk-item-cmd">{{ formatCommand(hook) }}</div>
          <!-- 未生效原因 -->
          <div v-if="hook.blockedReason" class="hk-item-blocked">{{ hook.blockedReason }}</div>
          <!-- 补充说明 -->
          <div v-if="hook.description" class="hk-item-desc">{{ hook.description }}</div>
        </div>
        <!-- 用户配置操作区；插件 Hook 只读 -->
        <div v-if="hook.source === 'user'" class="hk-item-actions">
          <button class="hk-action" type="button" @click="toggle(hook)">{{ hook.enabled ? '停用' : '启用' }}</button>
          <button class="hk-action" type="button" @click="edit(hook)">编辑</button>
          <button class="hk-delete" type="button" @click="remove(hook.id)">删除</button>
        </div>
        <div v-else class="hk-readonly">只读</div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
// 共享 Hook 视图与入参类型
import type { HookConfigInput, HookConfigView, LifecycleHookEvent, McpTrustLevel } from '@shared/models'
// 渲染层统一 API 封装
import { desktopApi } from '../../api'
// 全局确认弹窗：保存可执行命令前二次确认
import { askConfirm } from '../../composables/confirm'

// 事件选项：覆盖全部支持的六类生命周期节点
const eventOptions: Array<{ value: LifecycleHookEvent; label: string }> = [
  { value: 'PreToolUse', label: 'PreToolUse · 工具调用前' },
  { value: 'PostToolUse', label: 'PostToolUse · 工具调用后' },
  { value: 'Stop', label: 'Stop · 主 Agent 收尾前' },
  { value: 'PreCompact', label: 'PreCompact · 上下文压缩前' },
  { value: 'SubagentStart', label: 'SubagentStart · 子 Agent 启动前' },
  { value: 'SubagentStop', label: 'SubagentStop · 子 Agent 结束后' }
]

// 列表数据
const hooks = ref<HookConfigView[]>([])
// 是否加载中
const loading = ref(false)
// 是否保存中
const saving = ref(false)
// 正在编辑的 Hook ID
const editingId = ref('')
// 表单字段
const draftName = ref('')
const draftEvent = ref<LifecycleHookEvent>('PreToolUse')
const draftMatcher = ref('')
const draftCommand = ref('')
const draftArgsText = ref('')
const draftTimeout = ref<number | string>(5)
const draftDescription = ref('')
// 操作反馈
const message = ref('')
// 反馈是否错误
const messageError = ref(false)

/** 展示操作反馈。 */
function showMessage(text: string, error = false): void {
  // 写入反馈文案
  message.value = text
  // 标记是否错误
  messageError.value = error
}

/** 事件枚举转中文标签。 */
function eventLabel(event: LifecycleHookEvent): string {
  // 查表缺省回退原值
  return eventOptions.find((item) => item.value === event)?.label ?? event
}

/** 插件信任等级转中文标签。 */
function trustLabel(level: McpTrustLevel): string {
  // 官方 / 平台审核 / 社区
  if (level === 'official') return '官方'
  if (level === 'verified') return '平台审核'
  return '社区（Hooks 禁用）'
}

/** 拼接命令用于展示。 */
function formatCommand(hook: HookConfigView): string {
  // 把参数按常见带空格加引号展示，仅用于阅读，不参与执行
  return [hook.command, ...hook.args.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg))].join(' ')
}

/** 重置表单为新建状态。 */
function resetDraft(): void {
  // 清空编辑 ID
  editingId.value = ''
  // 清空全部字段
  draftName.value = ''
  draftEvent.value = 'PreToolUse'
  draftMatcher.value = ''
  draftCommand.value = ''
  draftArgsText.value = ''
  draftTimeout.value = 5
  draftDescription.value = ''
}

/** 读取当前账号的 Hook 列表。 */
async function load(): Promise<void> {
  // 进入加载态
  loading.value = true
  try {
    // 调主进程读取
    const result = await desktopApi.listHooks()
    // 成功更新列表
    if (result.ok) hooks.value = result.hooks
    // 失败提示
    else showMessage(result.message || '读取生命周期 Hooks 失败', true)
  } catch (error) {
    // 异常转可读提示
    showMessage(error instanceof Error ? error.message : '读取生命周期 Hooks 失败', true)
  } finally {
    // 退出加载态
    loading.value = false
  }
}

/** 组装保存入参。 */
function buildInput(overrides?: Partial<HookConfigInput>): HookConfigInput {
  // 参数按行拆分，去掉空行与首尾空白
  const args = draftArgsText.value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  // 超时秒数转毫秒并限制范围
  const timeoutSeconds = Number(draftTimeout.value)
  const timeoutMs = Number.isFinite(timeoutSeconds) ? Math.round(timeoutSeconds * 1000) : 5000
  // 返回完整入参
  return {
    ...(editingId.value ? { id: editingId.value } : {}),
    name: draftName.value.trim(),
    event: draftEvent.value,
    matcher: draftMatcher.value.trim(),
    command: draftCommand.value.trim(),
    args,
    timeoutMs,
    description: draftDescription.value.trim(),
    ...overrides
  }
}

/** 保存新增或编辑的 Hook。 */
async function save(overrides?: Partial<HookConfigInput>): Promise<void> {
  // 命令为空不提交
  if (!draftCommand.value.trim() || saving.value) return
  // 组装入参
  const input = buildInput(overrides)
  // 启用态保存前二次确认，明确告知会在本机执行命令
  const enabling = overrides?.enabled !== false
  if (enabling) {
    // 展示命令与触发时机
    const confirmed = await askConfirm({
      title: editingId.value ? '保存生命周期 Hook 修改？' : '添加生命周期 Hook？',
      message: `保存后，在触发「${eventLabel(input.event)}」且匹配「${input.matcher || '全部'}」时，将直接在本机执行命令：\n${input.command} ${(input.args ?? []).join(' ')}\n\nHook 子进程只继承最小系统环境变量，但不能保证阻止脚本访问你本机可读的文件。`,
      confirmText: '仍要保存',
      cancelText: '取消',
      danger: true
    })
    // 用户取消保持表单
    if (!confirmed) return
  }
  // 进入保存态
  saving.value = true
  try {
    // 调主进程保存
    const result = await desktopApi.saveHook(input)
    // 提示结果
    showMessage(result.message || (result.ok ? 'Hook 已保存' : '保存 Hook 失败'), !result.ok)
    // 成功后刷新列表并重置表单
    if (result.ok) {
      hooks.value = result.hooks
      resetDraft()
    }
  } catch (error) {
    // 异常转可读提示
    showMessage(error instanceof Error ? error.message : '保存 Hook 失败', true)
  } finally {
    // 退出保存态
    saving.value = false
  }
}

/** 进入编辑态，把已有配置填回表单。 */
function edit(hook: HookConfigView): void {
  // 记录编辑 ID
  editingId.value = hook.id
  // 回填各字段
  draftName.value = hook.name
  draftEvent.value = hook.event
  draftMatcher.value = hook.matcher
  draftCommand.value = hook.command
  draftArgsText.value = hook.args.join('\n')
  draftTimeout.value = hook.timeoutMs / 1000
  draftDescription.value = hook.description ?? ''
  // 清空旧提示
  message.value = ''
}

/** 启用或停用用户 Hook。 */
async function toggle(hook: HookConfigView): Promise<void> {
  // 启用前需要二次确认，停用直接执行
  const enabling = !hook.enabled
  if (enabling) {
    // 确认启用
    const confirmed = await askConfirm({
      title: `启用 Hook「${hook.name}」？`,
      message: `启用后将在「${eventLabel(hook.event)}」匹配时执行：\n${formatCommand(hook)}`,
      confirmText: '仍要启用',
      cancelText: '取消',
      danger: true
    })
    // 取消返回
    if (!confirmed) return
  }
  try {
    // 复用保存接口，仅切换 enabled 字段
    const result = await desktopApi.saveHook({
      id: hook.id,
      name: hook.name,
      event: hook.event,
      matcher: hook.matcher,
      command: hook.command,
      args: hook.args,
      timeoutMs: hook.timeoutMs,
      enabled: enabling,
      description: hook.description
    })
    // 提示结果
    showMessage(result.message || (result.ok ? 'Hook 状态已更新' : '更新 Hook 失败'), !result.ok)
    // 成功后刷新列表
    if (result.ok) hooks.value = result.hooks
  } catch (error) {
    // 异常转可读提示
    showMessage(error instanceof Error ? error.message : '更新 Hook 失败', true)
  }
}

/** 删除一条用户 Hook。 */
async function remove(id: string): Promise<void> {
  // 删除前二次确认
  const confirmed = await askConfirm({
    title: '删除生命周期 Hook？',
    message: '删除后该 Hook 将不再参与后续 Agent 运行，历史审计记录不受影响。',
    confirmText: '删除',
    cancelText: '取消',
    danger: true
  })
  // 取消返回
  if (!confirmed) return
  try {
    // 调主进程删除
    const result = await desktopApi.removeHook(id)
    // 提示结果
    showMessage(result.message || (result.ok ? 'Hook 已删除' : '删除 Hook 失败'), !result.ok)
    // 成功后刷新列表；若正在编辑同一条则重置表单
    if (result.ok) {
      hooks.value = result.hooks
      if (editingId.value === id) resetDraft()
    }
  } catch (error) {
    // 异常转可读提示
    showMessage(error instanceof Error ? error.message : '删除 Hook 失败', true)
  }
}

// 挂载时读取一次
onMounted(() => {
  // 读取列表
  void load()
})
</script>

<style scoped>
/* 面板容器 */
.hk-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

/* 说明文案 */
.hk-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--text-muted);
}

.hk-desc code {
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--bg-secondary, rgba(127, 127, 127, 0.1));
  color: var(--text-primary);
  font-size: 11.5px;
}

/* 表单卡片 */
.hk-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-secondary, transparent);
}

.hk-form-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.hk-form-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.hk-link {
  border: none;
  background: transparent;
  color: var(--accent);
  font-size: 12px;
  cursor: pointer;
}

.hk-form-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.hk-input,
.hk-select,
.hk-textarea,
.hk-timeout {
  min-width: 0;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--panel-bg);
  color: var(--text-primary);
  font-size: 12.5px;
  font-family: inherit;
  outline: none;
}

.hk-input,
.hk-select,
.hk-timeout {
  height: 32px;
}

.hk-input {
  flex: 1 1 180px;
}

.hk-select {
  flex: 0 1 200px;
}

.hk-timeout {
  flex: 0 0 104px;
}

.hk-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  line-height: 1.5;
  resize: vertical;
}

.hk-input:focus,
.hk-select:focus,
.hk-textarea:focus,
.hk-timeout:focus {
  border-color: var(--accent);
}

.hk-form-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.hk-primary {
  height: 32px;
  padding: 0 14px;
  border: none;
  border-radius: 9px;
  background: var(--accent);
  /* 深色主题 --accent 为浅色，文字必须跟随 --accent-text 才能保持对比度 */
  color: var(--accent-text);
  font-size: 12.5px;
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
}

.hk-primary:disabled {
  opacity: 0.5;
  cursor: default;
}

.hk-tip {
  font-size: 11.5px;
  color: var(--text-muted);
}

/* 反馈 */
.hk-message {
  padding: 8px 10px;
  border-radius: 9px;
  background: rgba(16, 185, 129, 0.1);
  color: #059669;
  font-size: 12px;
}

.hk-message.error {
  background: rgba(239, 68, 68, 0.1);
  color: #dc2626;
}

/* 列表标题与空态 */
.hk-list-head {
  margin-top: 2px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-muted);
}

.hk-empty {
  padding: 18px 12px;
  border: 1px dashed var(--border);
  border-radius: 12px;
  text-align: center;
  font-size: 12.5px;
  color: var(--text-muted);
}

/* 列表 */
.hk-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.hk-item {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 12px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel-bg);
}

.hk-item.disabled {
  opacity: 0.72;
}

.hk-item-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1;
}

.hk-item-title {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.hk-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
}

.hk-event-badge,
.hk-source-badge,
.hk-state {
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  white-space: nowrap;
}

.hk-event-badge {
  background: rgba(99, 102, 241, 0.12);
  color: #6366f1;
}

.hk-source-badge {
  background: rgba(245, 158, 11, 0.14);
  color: #d97706;
}

.hk-source-badge.user {
  background: rgba(59, 130, 246, 0.12);
  color: #3b82f6;
}

.hk-state.on {
  background: rgba(16, 185, 129, 0.14);
  color: #059669;
}

.hk-state.off {
  background: rgba(127, 127, 127, 0.14);
  color: var(--text-muted);
}

.hk-state.blocked {
  background: rgba(239, 68, 68, 0.12);
  color: #dc2626;
}

.hk-item-line {
  font-size: 11.5px;
  color: var(--text-muted);
}

.hk-item-cmd {
  font-size: 11.5px;
  color: var(--text-primary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  word-break: break-all;
}

.hk-item-blocked {
  font-size: 11.5px;
  color: #dc2626;
}

.hk-item-desc {
  font-size: 11.5px;
  color: var(--text-muted);
}

.hk-item-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.hk-action,
.hk-delete {
  height: 28px;
  padding: 0 10px;
  border-radius: 8px;
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
}

.hk-action {
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-primary);
}

.hk-delete {
  border: 1px solid rgba(239, 68, 68, 0.3);
  background: transparent;
  color: #dc2626;
}

.hk-readonly {
  flex-shrink: 0;
  font-size: 11.5px;
  color: var(--text-muted);
}
</style>