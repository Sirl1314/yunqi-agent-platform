<template>
  <!-- 长期记忆管理（阶段 7；阶段 17B 增加作用域、来源、强度、状态与写入审计）：与聊天页记忆召回、memory_* 工具共用同一份本地记忆数据 -->
  <div class="mem-panel">
    <!-- 说明 -->
    <p class="mem-desc">
      这里保存账号级与项目级长期记忆。聊天时按当前问题语义召回并叠加时间衰减、置信度、重要度与访问强化；模型也可通过
      memory_save / memory_search / memory_forget 读写，冲突内容会自动替代旧记忆并留存审计。
    </p>

    <!-- 新增记忆表单 -->
    <div class="mem-form">
      <!-- 记忆正文 -->
      <textarea
        v-model="draftContent"
        class="mem-textarea"
        rows="2"
        maxlength="1000"
        placeholder="输入要长期记住的内容，例如：回答房产问题时优先用表格对比"
      />
      <div class="mem-form-row">
        <!-- 标签输入 -->
        <input
          v-model="draftTags"
          class="mem-input"
          type="text"
          placeholder="可选标签，用逗号分隔（最多 8 个）"
          maxlength="200"
        />
        <!-- 置信度选择 -->
        <select v-model.number="draftConfidence" class="mem-select" title="置信度">
          <option :value="0.4">置信度低</option>
          <option :value="0.7">置信度中</option>
          <option :value="0.9">置信度高</option>
        </select>
        <!-- 重要度选择 -->
        <select v-model.number="draftImportance" class="mem-select" title="重要度">
          <option :value="0.3">重要度低</option>
          <option :value="0.6">重要度中</option>
          <option :value="0.9">重要度高</option>
        </select>
        <!-- 保存按钮 -->
        <button class="mem-primary" type="button" :disabled="saving || !draftContent.trim()" @click="save">
          {{ saving ? '保存中…' : '保存记忆' }}
        </button>
      </div>
    </div>

    <!-- 操作反馈 -->
    <div v-if="message" class="mem-message" :class="{ error: messageError }">{{ message }}</div>

    <!-- 筛选与统计行 -->
    <div class="mem-toolbar">
      <label class="mem-check">
        <input v-model="activeOnly" type="checkbox" @change="load" />
        <span>仅看生效中</span>
      </label>
      <span class="mem-count">已保存记忆（{{ items.length }}）</span>
      <div class="mem-toolbar-actions">
        <!-- 查看审计 -->
        <button class="mem-link" type="button" @click="toggleAudits">
          {{ showAudits ? '收起审计' : '写入审计' }}
        </button>
        <!-- 清空全部记忆 -->
        <button v-if="items.length > 0" class="mem-link danger" type="button" :disabled="clearing || loading" @click="clearAll">
          {{ clearing ? '清空中…' : '清空全部' }}
        </button>
      </div>
    </div>

    <!-- 写入审计列表 -->
    <div v-if="showAudits" class="mem-audits">
      <div v-if="auditLoading" class="mem-empty small">正在读取审计…</div>
      <div v-else-if="audits.length === 0" class="mem-empty small">暂无写入审计记录。</div>
      <div v-for="audit in audits" v-else :key="audit.id" class="mem-audit-item">
        <span class="mem-audit-action">{{ auditActionLabel(audit.action) }}</span>
        <span class="mem-audit-detail">{{ audit.detail || '—' }}</span>
        <span class="mem-time">{{ formatTime(audit.createdAt) }}</span>
      </div>
    </div>

    <!-- 加载中 -->
    <div v-if="loading" class="mem-empty">正在读取记忆…</div>
    <!-- 空状态 -->
    <div v-else-if="items.length === 0" class="mem-empty">还没有长期记忆。聊天时明确说「记住……」或在这里手动添加。</div>
    <!-- 记忆列表 -->
    <div v-else class="mem-list">
      <div v-for="item in items" :key="item.id" class="mem-item" :class="{ superseded: item.status === 'superseded' }">
        <div class="mem-item-main">
          <!-- 记忆正文 -->
          <div class="mem-item-content">{{ item.content }}</div>
          <!-- 范围、来源与状态 -->
          <div class="mem-item-meta">
            <span class="mem-tag scope">{{ item.projectId ? `项目：${item.projectName || item.projectId}` : '账号级' }}</span>
            <span class="mem-tag">{{ sourceKindLabel(item.sourceKind) }}</span>
            <span v-if="item.status === 'superseded'" class="mem-tag danger">已被替代</span>
            <span class="mem-tag">置信 {{ Math.round(item.confidence * 100) }}%</span>
            <span class="mem-tag">强度 {{ Math.round(item.strength * 100) }}%</span>
            <span class="mem-tag">使用 {{ item.useCount }} 次</span>
            <span v-for="tag in item.tags" :key="tag" class="mem-tag">{{ tag }}</span>
          </div>
          <!-- 来源会话与时间 -->
          <div class="mem-item-sub">
            <span v-if="item.sourceConversationTitle">来源会话：{{ item.sourceConversationTitle }}</span>
            <span>更新于 {{ formatTime(item.updatedAt) }}</span>
            <span v-if="item.lastUsedAt">最近使用 {{ formatTime(item.lastUsedAt) }}</span>
          </div>
        </div>
        <!-- 删除按钮 -->
        <button class="mem-delete" type="button" @click="remove(item.id)">删除</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
// 共享记忆视图与审计类型
import type { MemoryAuditView, MemoryItemView } from '@shared/models'
// 渲染层统一 API 封装
import { desktopApi } from '../../api'
// 全局自定义确认弹窗
import { askConfirm } from '../../composables/confirm'

// 记忆列表
const items = ref<MemoryItemView[]>([])
// 写入审计列表
const audits = ref<MemoryAuditView[]>([])
// 是否加载中
const loading = ref(false)
// 是否保存中
const saving = ref(false)
// 是否清空中
const clearing = ref(false)
// 是否加载审计中
const auditLoading = ref(false)
// 是否展开审计面板
const showAudits = ref(false)
// 是否仅看生效中记忆
const activeOnly = ref(true)
// 新记忆正文
const draftContent = ref('')
// 新记忆标签（逗号分隔）
const draftTags = ref('')
// 新记忆置信度
const draftConfidence = ref(0.7)
// 新记忆重要度
const draftImportance = ref(0.6)
// 操作反馈文案
const message = ref('')
// 反馈是否为错误
const messageError = ref(false)

/** 展示操作反馈。 */
function showMessage(text: string, error = false): void {
  // 写入反馈文案
  message.value = text
  // 标记是否错误
  messageError.value = error
}

/** 把 ISO 时间格式化成易读的本地时间。 */
function formatTime(iso: string): string {
  // 解析时间，非法值原样返回
  const date = new Date(iso)
  // 解析失败直接返回原串
  if (Number.isNaN(date.getTime())) return iso
  // 输出月-日 时:分
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** 把记忆来源枚举转成中文标签。 */
function sourceKindLabel(kind: string): string {
  // 手动 / 模型工具 / 自动维护 / 旧数据
  if (kind === 'manual') return '手动添加'
  if (kind === 'tool') return '模型工具'
  if (kind === 'auto') return '自动维护'
  return '来源未知'
}

/** 把审计动作枚举转成中文标签。 */
function auditActionLabel(action: string): string {
  // create 新增 / update 更新 / supersede 替代 / archive 归档 / forget 删除 / clear_all 清空
  if (action === 'create') return '新增'
  if (action === 'update') return '更新'
  if (action === 'supersede') return '替代'
  if (action === 'archive') return '归档'
  if (action === 'forget') return '删除'
  if (action === 'clear_all') return '清空'
  // 未知动作原样返回
  return action
}

/** 从主进程读取记忆列表。 */
async function load(): Promise<void> {
  // 进入加载态
  loading.value = true
  try {
    // 按筛选条件调用主进程接口
    const result = await desktopApi.listMemories({ activeOnly: activeOnly.value })
    // 成功则更新列表
    if (result.ok) items.value = result.items ?? []
    // 失败显示提示
    else showMessage(result.message || '读取记忆失败', true)
  } catch (error) {
    // 异常转可读提示
    showMessage(error instanceof Error ? error.message : '读取记忆失败', true)
  } finally {
    // 退出加载态
    loading.value = false
  }
}

/** 读取最近写入审计。 */
async function loadAudits(): Promise<void> {
  // 进入加载态
  auditLoading.value = true
  try {
    // 调主进程读取审计
    const result = await desktopApi.listMemoryAudits(40)
    // 成功则更新审计列表
    if (result.ok) audits.value = result.items ?? []
    // 失败显示提示
    else showMessage(result.message || '读取记忆审计失败', true)
  } catch (error) {
    // 异常转可读提示
    showMessage(error instanceof Error ? error.message : '读取记忆审计失败', true)
  } finally {
    // 退出加载态
    auditLoading.value = false
  }
}

/** 展开或收起写入审计面板。 */
async function toggleAudits(): Promise<void> {
  // 切换展开状态
  showAudits.value = !showAudits.value
  // 展开时刷新审计数据
  if (showAudits.value) await loadAudits()
}

/** 保存一条新记忆。 */
async function save(): Promise<void> {
  // 正文为空不提交
  if (!draftContent.value.trim() || saving.value) return
  // 进入保存态
  saving.value = true
  try {
    // 解析标签：按中英文逗号拆分并过滤空项
    const tags = draftTags.value
      .split(/[,，]/)
      .map((tag) => tag.trim())
      .filter(Boolean)
    // 调主进程保存（带置信度和重要度）
    const result = await desktopApi.saveMemory({
      content: draftContent.value,
      tags,
      confidence: draftConfidence.value,
      importance: draftImportance.value
    })
    // 成功则清空表单并刷新列表
    if (result.ok) {
      draftContent.value = ''
      draftTags.value = ''
      showMessage(result.message || '记忆已保存')
      await load()
      // 审计面板展开时同步刷新
      if (showAudits.value) await loadAudits()
    } else {
      // 失败显示原因
      showMessage(result.message || '保存记忆失败', true)
    }
  } catch (error) {
    // 异常转可读提示
    showMessage(error instanceof Error ? error.message : '保存记忆失败', true)
  } finally {
    // 退出保存态
    saving.value = false
  }
}

/** 删除一条记忆。 */
async function remove(id: string): Promise<void> {
  try {
    // 调主进程删除
    const result = await desktopApi.removeMemory(id)
    // 提示结果
    showMessage(result.message || (result.ok ? '记忆已删除' : '删除记忆失败'), !result.ok)
    // 成功后刷新列表
    if (result.ok) await load()
  } catch (error) {
    // 异常转可读提示
    showMessage(error instanceof Error ? error.message : '删除记忆失败', true)
  }
}

/** 清空当前账号全部记忆。 */
async function clearAll(): Promise<void> {
  // 二次确认，避免误删
  const confirmed = await askConfirm({
    title: '确定清空全部长期记忆?',
    message: '清空后全部长期记忆将不可恢复。',
    confirmText: '清空'
  })
  // 取消就返回
  if (!confirmed) return
  // 进入清空态
  clearing.value = true
  try {
    // 调主进程清空
    const result = await desktopApi.clearMemories()
    // 提示结果
    showMessage(result.message || (result.ok ? '记忆已清空' : '清空记忆失败'), !result.ok)
    // 刷新列表
    await load()
    // 审计面板展开时同步刷新
    if (showAudits.value) await loadAudits()
  } catch (error) {
    // 异常转可读提示
    showMessage(error instanceof Error ? error.message : '清空记忆失败', true)
  } finally {
    // 退出清空态
    clearing.value = false
  }
}

// 挂载时读取一次
onMounted(() => {
  // 读取记忆列表
  void load()
})
</script>

<style scoped>
/* 面板容器 */
.mem-panel {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

/* 说明文案 */
.mem-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--text-muted);
}

/* 新增表单卡片 */
.mem-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-secondary, transparent);
}

/* 记忆正文输入框 */
.mem-textarea {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  min-height: 58px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--panel-bg);
  color: var(--text-primary);
  font-size: 13px;
  line-height: 1.5;
  font-family: inherit;
  outline: none;
}

.mem-textarea:focus,
.mem-input:focus,
.mem-select:focus {
  border-color: var(--accent);
}

/* 表单第二行 */
.mem-form-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* 标签输入框 */
.mem-input {
  flex: 1;
  min-width: 160px;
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

/* 下拉选择框 */
.mem-select {
  height: 32px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--panel-bg);
  color: var(--text-primary);
  font-size: 12px;
  font-family: inherit;
  outline: none;
}

/* 主按钮 */
.mem-primary {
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

.mem-primary:disabled {
  opacity: 0.5;
  cursor: default;
}

/* 操作反馈 */
.mem-message {
  padding: 8px 10px;
  border-radius: 9px;
  background: var(--bg-hover);
  color: var(--text-secondary);
  font-size: 12px;
}

.mem-message.error {
  color: #d9534f;
}

/* 筛选与统计行 */
.mem-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12.5px;
  color: var(--text-secondary);
}

/* 仅看生效中开关 */
.mem-check {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}

/* 数量文案 */
.mem-count {
  flex: 1;
}

/* 工具栏右侧动作 */
.mem-toolbar-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

/* 文字按钮 */
.mem-link {
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  padding: 0;
}

.mem-link:hover {
  color: var(--accent);
}

.mem-link.danger:hover {
  color: #d9534f;
}

/* 写入审计面板 */
.mem-audits {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--bg-secondary, transparent);
}

/* 单条审计 */
.mem-audit-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 12px;
  color: var(--text-secondary);
}

/* 审计动作标签 */
.mem-audit-action {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg-hover);
  color: var(--text-secondary);
  font-size: 11px;
}

/* 审计详情 */
.mem-audit-detail {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 空状态与加载 */
.mem-empty {
  padding: 22px 12px;
  border: 1px dashed var(--border);
  border-radius: 12px;
  text-align: center;
  font-size: 12.5px;
  color: var(--text-muted);
}

.mem-empty.small {
  padding: 10px;
}

/* 记忆列表 */
.mem-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* 单条记忆 */
.mem-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 11px;
  background: var(--panel-bg);
}

/* 已被替代的记忆降低视觉权重 */
.mem-item.superseded {
  opacity: 0.65;
}

.mem-item-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.mem-item-content {
  font-size: 13px;
  line-height: 1.55;
  color: var(--text-primary);
  word-break: break-word;
}

.mem-item-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

/* 来源会话与时间行 */
.mem-item-sub {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 11px;
  color: var(--text-muted);
}

/* 标签与元数据胶囊 */
.mem-tag {
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--bg-hover);
  color: var(--text-secondary);
  font-size: 11px;
}

/* 项目作用域标签 */
.mem-tag.scope {
  color: var(--accent);
}

/* 危险状态标签 */
.mem-tag.danger {
  color: #d9534f;
}

.mem-time {
  font-size: 11px;
  color: var(--text-muted);
}

.mem-delete {
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  flex-shrink: 0;
}

.mem-delete:hover {
  color: #d9534f;
}
</style>