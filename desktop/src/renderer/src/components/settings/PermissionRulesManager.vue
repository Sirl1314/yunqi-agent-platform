<template>
  <!-- 工具细粒度权限规则管理（阶段 7）：与主进程权限门控共用同一份本地规则数据 -->
  <div class="pr-panel">
    <!-- 说明 -->
    <p class="pr-desc">命中「始终拒绝」规则会直接拦截；命中「始终允许」规则会跳过确认弹窗。普通工具确认里点「始终允许此工具」会自动写入对应规则，也可以在这里手动维护。</p>

    <!-- 新增规则表单 -->
    <div class="pr-form">
      <div class="pr-form-row">
        <!-- 工具名 -->
        <input v-model="draftTool" class="pr-input" type="text" placeholder="工具名，如 bash_tool" maxlength="120" />
        <!-- 参数前缀 -->
        <input v-model="draftPattern" class="pr-input" type="text" placeholder="参数前缀（可空，空表示该工具全部调用）" maxlength="200" />
      </div>
      <div class="pr-form-row">
        <!-- 规则结论 -->
        <select v-model="draftDecision" class="pr-select">
          <option value="allow">始终允许</option>
          <option value="deny">始终拒绝</option>
        </select>
        <!-- 保存按钮 -->
        <button class="pr-primary" type="button" :disabled="saving || !draftTool.trim()" @click="save">
          {{ saving ? '保存中…' : '添加规则' }}
        </button>
      </div>
    </div>

    <!-- 操作反馈 -->
    <div v-if="message" class="pr-message" :class="{ error: messageError }">{{ message }}</div>

    <!-- 列表标题 -->
    <div class="pr-list-head">当前规则（{{ rules.length }}）</div>

    <!-- 加载中 -->
    <div v-if="loading" class="pr-empty">正在读取规则…</div>
    <!-- 空状态 -->
    <div v-else-if="rules.length === 0" class="pr-empty">还没有细粒度规则。聊天里点「始终允许此工具」会自动出现在这里。</div>
    <!-- 规则列表 -->
    <div v-else class="pr-list">
      <div v-for="rule in rules" :key="rule.id" class="pr-item">
        <div class="pr-item-main">
          <!-- 工具名与结论 -->
          <div class="pr-item-title">
            <span class="pr-tool">{{ rule.toolName }}</span>
            <span class="pr-decision" :class="rule.decision">{{ rule.decision === 'deny' ? '始终拒绝' : '始终允许' }}</span>
          </div>
          <!-- 参数前缀 -->
          <div class="pr-item-pattern">{{ rule.pattern ? `参数前缀：${rule.pattern}` : '匹配该工具全部调用' }}</div>
        </div>
        <!-- 删除按钮 -->
        <button class="pr-delete" type="button" @click="remove(rule.id)">删除</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
// 共享规则视图类型
import type { PermissionRuleView } from '@shared/models'
// 渲染层统一 API 封装
import { desktopApi } from '../../api'
// 全局确认弹窗：手动写入「始终允许」规则会永久跳过工具确认，保存前需二次警告
import { askConfirm } from '../../composables/confirm'

// 规则列表
const rules = ref<PermissionRuleView[]>([])
// 是否加载中
const loading = ref(false)
// 是否保存中
const saving = ref(false)
// 工具名草稿
const draftTool = ref('')
// 参数前缀草稿
const draftPattern = ref('')
// 规则结论草稿
const draftDecision = ref<'allow' | 'deny'>('allow')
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

/** 读取当前账号规则列表。 */
async function load(): Promise<void> {
  // 进入加载态
  loading.value = true
  try {
    // 调主进程读取
    const result = await desktopApi.listPermissionRules()
    // 成功更新列表
    if (result.ok) rules.value = result.rules ?? []
    // 失败提示
    else showMessage(result.message || '读取权限规则失败', true)
  } catch (error) {
    // 异常转可读提示
    showMessage(error instanceof Error ? error.message : '读取权限规则失败', true)
  } finally {
    // 退出加载态
    loading.value = false
  }
}

/** 保存一条规则。 */
async function save(): Promise<void> {
  // 工具名为空不提交
  if (!draftTool.value.trim() || saving.value) return
  // 清洗用户输入的工具名与参数前缀，用于确认弹窗展示
  const toolName = draftTool.value.trim()
  // 清洗参数前缀
  const pattern = draftPattern.value.trim()
  // 新增「始终允许」规则会让该工具调用永久跳过确认弹窗，保存前必须警告确认
  if (draftDecision.value === 'allow') {
    // 等待用户在全局确认弹窗里的选择
    const confirmed = await askConfirm({
      // 标题点明这是持久放行规则
      title: '添加「始终允许」规则？',
      // 说明命中规则后工具调用会直接放行以及失效方式
      message: `保存后，调用工具「${toolName}」${pattern ? `且参数以「${pattern}」开头` : '的全部调用'}时将直接放行，不再弹出确认框。可在本页手动删除该规则。`,
      // 确认按钮文案
      confirmText: '仍要添加',
      // 取消按钮文案
      cancelText: '取消',
      // 使用红色危险按钮与橙色警示图标
      danger: true
    })
    // 取消时不清空表单，方便用户改选「始终拒绝」
    if (!confirmed) return
  }
  // 进入保存态
  saving.value = true
  try {
    // 调主进程保存或更新
    const result = await desktopApi.savePermissionRule({
      toolName: draftTool.value.trim(),
      pattern: draftPattern.value.trim(),
      decision: draftDecision.value
    })
    // 提示结果
    showMessage(result.message || (result.ok ? '规则已保存' : '保存规则失败'), !result.ok)
    // 成功后清空表单并刷新
    if (result.ok) {
      draftTool.value = ''
      draftPattern.value = ''
      draftDecision.value = 'allow'
      rules.value = result.rules ?? []
    }
  } catch (error) {
    // 异常转可读提示
    showMessage(error instanceof Error ? error.message : '保存规则失败', true)
  } finally {
    // 退出保存态
    saving.value = false
  }
}

/** 删除一条规则。 */
async function remove(id: string): Promise<void> {
  try {
    // 调主进程删除
    const result = await desktopApi.removePermissionRule(id)
    // 提示结果
    showMessage(result.message || (result.ok ? '规则已删除' : '删除规则失败'), !result.ok)
    // 成功后刷新列表
    if (result.ok) rules.value = result.rules ?? []
  } catch (error) {
    // 异常转可读提示
    showMessage(error instanceof Error ? error.message : '删除规则失败', true)
  }
}

// 挂载时读取一次
onMounted(() => {
  // 读取规则列表
  void load()
})
</script>

<style scoped>
/* 面板容器 */
.pr-panel {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

/* 说明文案 */
.pr-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--text-muted);
}

/* 新增表单卡片 */
.pr-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-secondary, transparent);
}

/* 表单行 */
.pr-form-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

/* 输入框与下拉框 */
.pr-input,
.pr-select {
  flex: 1;
  min-width: 0;
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--panel-bg);
  color: var(--text-primary);
  font-size: 12.5px;
  font-family: inherit;
  outline: none;
}

.pr-input:focus,
.pr-select:focus {
  border-color: var(--accent);
}

.pr-select {
  flex: 0 0 140px;
}

/* 主按钮 */
.pr-primary {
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

.pr-primary:disabled {
  opacity: 0.5;
  cursor: default;
}

/* 操作反馈 */
.pr-message {
  padding: 8px 10px;
  border-radius: 9px;
  background: var(--bg-hover);
  color: var(--text-secondary);
  font-size: 12px;
}

.pr-message.error {
  color: #d9534f;
}

/* 列表标题 */
.pr-list-head {
  font-size: 12.5px;
  color: var(--text-secondary);
}

/* 空状态 */
.pr-empty {
  padding: 22px 12px;
  border: 1px dashed var(--border);
  border-radius: 12px;
  text-align: center;
  font-size: 12.5px;
  color: var(--text-muted);
}

/* 规则列表 */
.pr-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* 单条规则 */
.pr-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 11px;
  background: var(--panel-bg);
}

.pr-item-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.pr-item-title {
  display: flex;
  align-items: center;
  gap: 8px;
}

.pr-tool {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
  word-break: break-all;
}

.pr-decision {
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
}

.pr-decision.allow {
  background: rgba(46, 160, 67, 0.12);
  color: #2ea043;
}

.pr-decision.deny {
  background: rgba(217, 83, 79, 0.12);
  color: #d9534f;
}

.pr-item-pattern {
  font-size: 12px;
  color: var(--text-muted);
  word-break: break-all;
}

.pr-delete {
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  flex-shrink: 0;
}

.pr-delete:hover {
  color: #d9534f;
}
</style>