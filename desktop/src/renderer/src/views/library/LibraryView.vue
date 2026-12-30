<script setup lang="ts">
/**
 * 阶段 57：资料库前台（企业知识库 + 平台公共库）。
 * 普通员工只读检索查看；租户管理员可上传文件/网页链接、发布、归档、重建索引；
 * 平台管理员额外可维护平台公共库。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import PageContainer from '../../components/layout/PageContainer.vue'
import { desktopApi } from '../../api'
import { askConfirm } from '../../composables/confirm'
import { renderMarkdown } from '../../utils/markdown'
import { useAuthStore } from '../../stores/auth'

type Row = Record<string, unknown>
// 资料库左侧导航键
type ViewKey = 'recent' | 'tenant' | 'platform' | 'favorites'
// 上传来源方式：本地文件 / 网页链接 / 直接粘贴正文
type SourceMode = 'file' | 'url' | 'text'

const authStore = useAuthStore()
// 阶段 57：租户管理员可维护企业知识库
const canManage = computed(() => authStore.hasPermission('knowledge.manage'))
// 阶段 57：平台管理员额外可维护平台公共库
const canPlatform = computed(() => authStore.hasPermission('platform.knowledge.manage'))
// 当前租户内是否可写指定作用域文档
function canWriteScope(scope: string): boolean {
  // 平台库需要平台管理权限
  if (scope === 'platform') return canPlatform.value
  // 企业库需要知识管理权限
  return canManage.value
}

// 当前左侧导航
const activeView = ref<ViewKey>('recent')
const loading = ref(false)
const actionLoading = ref(false)
const errorText = ref('')
const noticeText = ref('')

// 云端下发的空间/文档类型选项（中文标签统一来源）
const options = ref<{
  spaces: Array<{ value: string; label: string }>
  doc_types: Array<{ value: string; label: string }>
  degraded_reasons: Record<string, string>
}>({ spaces: [], doc_types: [], degraded_reasons: {} })

// 全部可见文档
const documents = ref<Row[]>([])
// 现有文档筛选条件
const keyword = ref('')
const filterSpace = ref('')
const filterDocType = ref('')
const filterStatus = ref('')

// 最近打开与收藏的文档 ID（按账号隔离保存在本地）
const recentIds = ref<string[]>([])
const favoriteIds = ref<string[]>([])
// 当前选中文档详情/正文/入库任务
const activeDocId = ref('')
const activeDoc = ref<Row | null>(null)
const activeContent = ref<Row | null>(null)
const ingestJobs = ref<Row[]>([])
// 阶段 61：详情抽屉加载中状态，避免点击卡片后长时间无反馈
const detailLoading = ref(false)
// 选中的预览版本（为空时展示已发布版本或最新版本）
const previewVersionId = ref('')

// 上传/导入弹窗状态
const showUpload = ref(false)
const uploadMode = ref<SourceMode>('file')
const uploadForm = ref({
  scope: 'tenant',
  space: 'manual',
  docType: '',
  title: '',
  docNo: '',
  issuer: '',
  jurisdiction: '全国',
  effectiveFrom: '',
  sourceUrl: '',
  sourceName: '',
  publish: true
})
const uploadFile = ref<File | null>(null)
const uploadText = ref('')
const uploadUrl = ref('')

// 状态中文标签（与云端枚举一一对应）
const STATUS_LABELS: Record<string, string> = {
  draft: '草稿',
  published: '已发布',
  archived: '已归档',
  expired: '已过期'
}
// 作用域中文标签
const SCOPE_LABELS: Record<string, string> = { platform: '平台公共库', tenant: '企业知识库' }
// 版本发布状态中文标签
const VERSION_STATUS_LABELS: Record<string, string> = {
  draft: '未发布',
  ingesting: '入库中',
  published: '已发布',
  failed: '入库失败',
  archived: '已归档'
}
// 入库任务状态中文标签
const JOB_STATUS_LABELS: Record<string, string> = {
  pending: '排队中',
  running: '入库中',
  succeeded: '已完成',
  failed: '失败'
}

// 左侧导航配置
const navItems = computed<Array<{ key: ViewKey; label: string; hint: string }>>(() => [
  { key: 'recent', label: '最近', hint: '最近查看与更新的资料' },
  { key: 'tenant', label: '企业知识库', hint: '本企业上传并发布的内部资料' },
  { key: 'platform', label: '平台公共库', hint: '平台统一维护的法规与标准，只读引用' },
  { key: 'favorites', label: '我的收藏', hint: '我收藏的常用资料' }
])

// 当前导航标题
const activeNav = computed(() => navItems.value.find((item) => item.key === activeView.value) || navItems.value[0])

// 阶段 61：左侧分类各页签的资料数量（按当前已加载文档与本地收藏计算）
const navCounts = computed<Record<ViewKey, number>>(() => {
  // 已加载的全部可见文档
  const list = documents.value
  // 收藏集合便于 O(1) 判断
  const favSet = new Set(favoriteIds.value)
  // 逐分类统计数量
  return {
    recent: list.length,
    tenant: list.filter((doc) => String(doc.scope) === 'tenant').length,
    platform: list.filter((doc) => String(doc.scope) === 'platform').length,
    favorites: list.filter((doc) => favSet.has(String(doc.id))).length
  }
})

// 阶段 61：是否存在生效中的筛选条件，用于展示「清空筛选」入口
const hasActiveFilter = computed(() => Boolean(keyword.value.trim() || filterSpace.value || filterDocType.value || filterStatus.value))

/** 阶段 61：清空全部筛选条件，恢复完整列表。 */
function resetFilters(): void {
  // 逐项置空
  keyword.value = ''
  filterSpace.value = ''
  filterDocType.value = ''
  filterStatus.value = ''
}

/** 阶段 61：关闭详情抽屉并清理详情相关状态。 */
function closeDetail(): void {
  // 清空选中 ID
  activeDocId.value = ''
  // 清空详情
  activeDoc.value = null
  // 清空正文
  activeContent.value = null
  // 清空入库任务
  ingestJobs.value = []
  // 清空预览版本
  previewVersionId.value = ''
  // 重置加载态
  detailLoading.value = false
}

/** 阶段 61：空列表提示标题（区分筛选无结果与分类本身为空）。 */
const emptyTitle = computed(() => {
  // 有筛选条件时提示筛选无结果
  if (hasActiveFilter.value) return '没有符合筛选条件的资料'
  // 收藏分类无资料
  if (activeView.value === 'favorites') return '还没有收藏资料'
  // 其他分类为空
  return '这里还没有资料'
})

/** 阶段 61：空列表提示说明文案。 */
const emptyDesc = computed(() => {
  // 有筛选条件时引导清空
  if (hasActiveFilter.value) return '可以调整关键词或筛选条件后再试。'
  // 收藏为空时提示操作方式
  if (activeView.value === 'favorites') return '在资料卡片或详情里点击「☆ 收藏」，常用资料会出现在这里。'
  // 可维护资料库时引导上传
  if (canManage.value || canPlatform.value) return '上传 PDF、Word、Markdown 或导入网页链接，解析后即可检索引用。'
  // 普通员工引导查看其他分类
  return '可以到「平台公共库」看看平台统一维护的法规与标准。'
})

/** 阶段 61：空列表主操作按钮类型：有筛选条件时清空筛选，可管理时上传资料，否则无按钮。 */
const emptyAction = computed<'reset' | 'upload' | ''>(() => {
  // 有筛选条件优先提供清空
  if (hasActiveFilter.value) return 'reset'
  // 可管理资料的账号提供上传入口
  if (canManage.value || canPlatform.value) return 'upload'
  // 只读账号不展示操作按钮
  return ''
})

/** 阶段 61：空列表次操作：只读账号在非公共库分类时引导去平台公共库。 */
const showGoPlatform = computed(() => {
  // 没有筛选、没有上传权限、不在平台公共库且资料库本身为空时展示
  return !hasActiveFilter.value && !canManage.value && !canPlatform.value && activeView.value !== 'platform'
})

/** 阶段 61：切换到平台公共库分类。 */
function goPlatform(): void {
  // 复用分类切换逻辑
  switchView('platform')
}

/** 剥离 Electron IPC 包装前缀，提取云端可读错误文案。 */
function errorMessage(error: unknown): string {
  // 取原始文本
  const raw = error instanceof Error ? error.message : String(error)
  // 匹配云端业务错误
  const cloudMatch = raw.match(/CloudApiError:\s*(.+)$/)
  if (cloudMatch) return cloudMatch[1].trim()
  // 匹配 IPC 包装前缀
  const remoteMatch = raw.match(/^Error invoking remote method '[^']+':\s*(.+)$/)
  if (remoteMatch) return remoteMatch[1].trim()
  // 其他原样返回
  return raw
}

/** 统一执行异步操作并维护提示/加载状态。 */
async function runAction(task: () => Promise<void>, successText = ''): Promise<void> {
  // 清理旧提示
  errorText.value = ''
  noticeText.value = ''
  actionLoading.value = true
  try {
    await task()
    // 展示成功提示
    if (successText) noticeText.value = successText
  } catch (error) {
    // 展示可读错误
    errorText.value = errorMessage(error)
  } finally {
    actionLoading.value = false
  }
}

/** 空间 key 转中文标签。 */
function spaceLabel(value: unknown): string {
  // 从云端选项查标签，找不到时回退原值
  const key = String(value ?? '')
  return options.value.spaces.find((item) => item.value === key)?.label || key || '-'
}

/** 文档类型 key 转中文标签。 */
function docTypeLabel(value: unknown): string {
  // 从云端选项查标签
  const key = String(value ?? '')
  return options.value.doc_types.find((item) => item.value === key)?.label || key || '未分类'
}

/** 状态 key 转中文标签。 */
function statusLabel(value: unknown): string {
  // 查表回退原值
  const key = String(value ?? '')
  return STATUS_LABELS[key] || key || '-'
}

/** 作用域 key 转中文标签。 */
function scopeLabel(value: unknown): string {
  // 查表回退原值
  const key = String(value ?? '')
  return SCOPE_LABELS[key] || key || '-'
}

/** 时间格式化为本地可读文案。 */
function formatTime(value: unknown): string {
  // 空值直接横杠
  if (!value) return '-'
  // 构造日期并校验合法性
  const date = new Date(String(value))
  if (Number.isNaN(date.getTime())) return String(value)
  // 输出年月日时分
  return date.toLocaleString('zh-CN', { hour12: false })
}

/** 读取当前账号对应的本地存储键。 */
function storageKey(kind: 'recent' | 'favorites'): string {
  // 按租户 + 用户隔离收藏与最近记录
  const uid = authStore.userId || 'anonymous'
  const tid = authStore.tenantId || 'default'
  return `yunqi.library.${kind}.${tid}.${uid}`
}

/** 从本地存储加载最近/收藏列表。 */
function loadLocalState(): void {
  // 逐项读取并做 JSON 容错
  try {
    recentIds.value = JSON.parse(localStorage.getItem(storageKey('recent')) || '[]') as string[]
    favoriteIds.value = JSON.parse(localStorage.getItem(storageKey('favorites')) || '[]') as string[]
  } catch {
    // 损坏数据直接重置
    recentIds.value = []
    favoriteIds.value = []
  }
}

/** 记录最近查看的文档（最多保留 30 条）。 */
function rememberRecent(documentId: string): void {
  // 去重后置顶
  const next = [documentId, ...recentIds.value.filter((id) => id !== documentId)].slice(0, 30)
  recentIds.value = next
  // 写入本地存储
  localStorage.setItem(storageKey('recent'), JSON.stringify(next))
}

/** 切换收藏状态。 */
function toggleFavorite(documentId: string): void {
  // 已收藏则移除，否则加入
  const exists = favoriteIds.value.includes(documentId)
  const next = exists
    ? favoriteIds.value.filter((id) => id !== documentId)
    : [documentId, ...favoriteIds.value]
  favoriteIds.value = next
  // 写入本地存储
  localStorage.setItem(storageKey('favorites'), JSON.stringify(next))
  // 提示结果
  noticeText.value = exists ? '已取消收藏' : '已加入我的收藏'
}

/** 读取云端选项（空间/类型/降级原因中文标签）。 */
async function loadOptions(): Promise<void> {
  // 已加载则跳过
  if (options.value.spaces.length > 0) return
  // 拉取云端选项
  const res = await desktopApi.library.options()
  // 写入状态并做空值兜底
  options.value = {
    spaces: Array.isArray(res.spaces) ? (res.spaces as Array<{ value: string; label: string }>) : [],
    doc_types: Array.isArray(res.doc_types) ? (res.doc_types as Array<{ value: string; label: string }>) : [],
    degraded_reasons: (res.degraded_reasons as Record<string, string>) || {}
  }
  // 默认选中第一个知识空间
  if (!uploadForm.value.space && options.value.spaces.length > 0) {
    uploadForm.value.space = options.value.spaces[0].value
  }
}

/** 加载可见的全部文档。 */
async function loadDocuments(): Promise<void> {
  loading.value = true
  try {
    // 一次性拉取平台公共库与本租户文档（云端按租户隔离并返回可读范围）
    const list = await desktopApi.library.documents({ limit: 300, offset: 0 })
    documents.value = Array.isArray(list) ? list : []
  } finally {
    loading.value = false
  }
}

/** 刷新选项与文档列表。 */
async function refreshAll(): Promise<void> {
  await runAction(async () => {
    await loadOptions()
    await loadDocuments()
  })
}

/** 当前导航 + 筛选条件下展示的文档列表。 */
const filteredDocuments = computed(() => {
  // 导航范围过滤
  let list = documents.value
  if (activeView.value === 'tenant') list = list.filter((doc) => String(doc.scope) === 'tenant')
  else if (activeView.value === 'platform') list = list.filter((doc) => String(doc.scope) === 'platform')
  else if (activeView.value === 'favorites') {
    list = list.filter((doc) => favoriteIds.value.includes(String(doc.id)))
  } else if (activeView.value === 'recent') {
    // 最近：按最近查看顺序优先，未查看过则按更新时间倒序
    const order = new Map(recentIds.value.map((id, index) => [id, index]))
    list = [...list].sort((a, b) => {
      const ai = order.has(String(a.id)) ? (order.get(String(a.id)) as number) : 9999
      const bi = order.has(String(b.id)) ? (order.get(String(b.id)) as number) : 9999
      if (ai !== bi) return ai - bi
      return String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
    })
  }
  // 空间/类型/状态/关键词过滤
  const kw = keyword.value.trim().toLowerCase()
  return list.filter((doc) => {
    if (filterSpace.value && String(doc.space) !== filterSpace.value) return false
    if (filterDocType.value && String(doc.doc_type) !== filterDocType.value) return false
    if (filterStatus.value && String(doc.status) !== filterStatus.value) return false
    if (kw) {
      const haystack = `${String(doc.title || '')} ${String(doc.doc_no || '')} ${String(doc.issuer || '')}`.toLowerCase()
      if (!haystack.includes(kw)) return false
    }
    return true
  })
})

/** 切换左侧导航并重置详情。 */
function switchView(view: ViewKey): void {
  activeView.value = view
  // 阶段 61：分类切换时统一关闭详情抽屉
  closeDetail()
}

/** 打开文档详情并加载正文/入库任务。 */
async function openDocument(documentId: string): Promise<void> {
  await runAction(async () => {
    activeDocId.value = documentId
    previewVersionId.value = ''
    // 记录最近查看
    rememberRecent(documentId)
    // 阶段 61：切换文档时先清空旧详情并展示加载态，避免看到上一篇内容
    detailLoading.value = true
    activeDoc.value = null
    activeContent.value = null
    ingestJobs.value = []
    try {
      // 并行读取详情、正文、入库任务
      const [detail, content, jobs] = await Promise.all([
        desktopApi.library.documentDetail(documentId),
        desktopApi.library.documentContent({ documentId }),
        desktopApi.library.ingestJobs({ documentId, limit: 10 })
      ])
      activeDoc.value = detail
      activeContent.value = content
      ingestJobs.value = Array.isArray(jobs) ? jobs : []
    } catch (error) {
      // 阶段 61：读取失败时关闭抽屉，由 runAction 展示可读错误，避免停在空白抽屉
      closeDetail()
      // 继续把错误抛给 runAction 统一提示
      throw error
    } finally {
      // 读取结束后关闭加载态
      detailLoading.value = false
    }
  })
}

/** 按指定版本加载正文预览。 */
async function previewVersion(versionId: string): Promise<void> {
  if (!activeDocId.value) return
  previewVersionId.value = versionId
  await runAction(async () => {
    activeContent.value = await desktopApi.library.documentContent({
      documentId: activeDocId.value,
      versionId
    })
  })
}

/** 阶段 67：在 Markdown 渲染结果上补充法规文档语义类名，用于条款号/条目/款项分层排版。 */
function renderLegalPreview(markdown: string): string {
  // 先走统一 Markdown 渲染（带缓存与原始 HTML 禁用防 XSS）
  const html = renderMarkdown(markdown)
  // 逐类补充语义包装：只匹配段落开头，不改动正文文字
  return (
    html
      // 第X条 开头的段落：突出条款号
      .replace(
        /<p>(\s*)(第[一二三四五六七八九十百千零〇两0-9]+条(?:之[一二三四五六七八九十]+)?)/g,
        '<p class="kb-article"><span class="kb-article-no">$2</span>'
      )
      // 「一、」开头的公告/通知条目标题段落
      .replace(/<p>(\s*)([一二三四五六七八九十百]+、)/g, '<p class="kb-item"><span class="kb-item-no">$2</span>')
      // 「（一）」开头的款项段落
      .replace(/<p>(\s*)(（[一二三四五六七八九十百]+）)/g, '<p class="kb-subitem"><span class="kb-subitem-no">$2</span>')
  )
}

/** 当前版本正文的法规样式 HTML（空内容返回空串，随版本预览切换自动更新）。 */
const previewHtml = computed(() => {
  // 取当前预览正文
  const content = activeContent.value?.content_md
  // 空内容不渲染
  return content ? renderLegalPreview(String(content)) : ''
})

/** 当前详情是否可编辑（按文档作用域判断）。 */
const canEditActiveDoc = computed(() => {
  if (!activeDoc.value) return false
  return canWriteScope(String(activeDoc.value.scope || 'tenant'))
})

/** 发布当前文档最新草稿版本。 */
async function publishActiveDoc(): Promise<void> {
  if (!activeDoc.value) return
  await runAction(async () => {
    await desktopApi.library.publishDocument({ documentId: String(activeDoc.value?.id) })
    // 发布后刷新详情与列表
    await openDocument(String(activeDoc.value?.id))
    await loadDocuments()
  }, '文档已发布并生效')
}

/** 归档当前文档。 */
async function archiveActiveDoc(): Promise<void> {
  if (!activeDoc.value) return
  await runAction(async () => {
    await desktopApi.library.archiveDocument(String(activeDoc.value?.id))
    await openDocument(String(activeDoc.value?.id))
    await loadDocuments()
  }, '文档已归档')
}

/** 重建当前文档索引。 */
async function reindexActiveDoc(): Promise<void> {
  if (!activeDoc.value) return
  await runAction(async () => {
    await desktopApi.library.reindexDocument(String(activeDoc.value?.id))
    await openDocument(String(activeDoc.value?.id))
  }, '已提交重建索引')
}

/** 删除文档（二次确认）。 */
async function deleteActiveDoc(): Promise<void> {
  if (!activeDoc.value) return
  // 删除不可恢复，弹窗确认
  if (!(await askConfirm({ title: '删除资料', message: `确定删除《${String(activeDoc.value.title)}》吗？删除后其向量索引一并移除。`, confirmText: '删除' }))) return
  await runAction(async () => {
    const id = String(activeDoc.value?.id)
    await desktopApi.library.deleteDocument(id)
    // 清理选中状态与收藏/最近记录
    favoriteIds.value = favoriteIds.value.filter((item) => item !== id)
    recentIds.value = recentIds.value.filter((item) => item !== id)
    localStorage.setItem(storageKey('favorites'), JSON.stringify(favoriteIds.value))
    localStorage.setItem(storageKey('recent'), JSON.stringify(recentIds.value))
    // 阶段 61：关闭详情抽屉
    closeDetail()
    await loadDocuments()
  }, '文档已删除')
}

/** 打开上传弹窗并重置表单。 */
function openUpload(): void {
  errorText.value = ''
  noticeText.value = ''
  uploadMode.value = 'file'
  uploadForm.value = {
    scope: 'tenant',
    space: options.value.spaces[0]?.value || 'manual',
    docType: options.value.doc_types[0]?.value || '',
    title: '',
    docNo: '',
    issuer: '',
    jurisdiction: '全国',
    effectiveFrom: '',
    sourceUrl: '',
    sourceName: '',
    publish: true
  }
  uploadFile.value = null
  uploadText.value = ''
  uploadUrl.value = ''
  showUpload.value = true
}

/** 选择本地文件并自动补全标题。 */
function onFileChange(event: Event): void {
  // 取文件对象
  const input = event.target as HTMLInputElement
  const file = input.files?.[0] || null
  uploadFile.value = file
  // 标题为空时用去掉扩展名的文件名作为默认标题
  if (file && !uploadForm.value.title.trim()) {
    uploadForm.value.title = file.name.replace(/\.[^.]+$/, '')
  }
}

/** 把本地文件读成 base64（去掉 data URL 前缀）。 */
function readFileAsBase64(file: File): Promise<string> {
  // 包裹为 Promise
  return new Promise((resolve, reject) => {
    // 建立读取器
    const reader = new FileReader()
    // 读取成功回调
    reader.onload = () => {
      // 取结果字符串并去掉前缀
      const result = String(reader.result || '')
      resolve(result.includes(',') ? result.slice(result.indexOf(',') + 1) : result)
    }
    // 读取失败回调
    reader.onerror = () => reject(new Error('读取本地文件失败'))
    // 以 DataURL 读取
    reader.readAsDataURL(file)
  })
}

/** 提交上传/导入。 */
async function submitUpload(): Promise<void> {
  await runAction(async () => {
    // 校验基础字段
    const form = uploadForm.value
    if (!form.title.trim()) throw new Error('请填写文档标题')
    if (!form.space) throw new Error('请选择知识空间')
    if (!canWriteScope(form.scope)) throw new Error('当前账号没有该资料库的维护权限')
    // 今天日期用于人工核对时间（严格空间发布校验需要）
    const today = new Date().toISOString().slice(0, 10)
    // 方式一：网页链接导入
    if (uploadMode.value === 'url') {
      if (!uploadUrl.value.trim()) throw new Error('请输入网页链接')
      const created = await desktopApi.library.importUrl({
        scope: form.scope,
        space: form.space,
        doc_type: form.docType,
        title: form.title.trim(),
        doc_no: form.docNo.trim(),
        issuer: form.issuer.trim(),
        jurisdiction: form.jurisdiction.trim() || '全国',
        effective_from: form.effectiveFrom || null,
        source_name: form.sourceName.trim(),
        url: uploadUrl.value.trim(),
        publish: form.publish
      })
      showUpload.value = false
      await loadDocuments()
      noticeText.value = form.publish ? '网页链接已抓取、解析并发布' : '网页链接已抓取并保存为待发布文档'
      await openDocument(String(created.id))
      return
    }
    // 方式二/三：先建文档元数据
    const created = await desktopApi.library.createDocument({
      scope: form.scope,
      space: form.space,
      doc_type: form.docType,
      title: form.title.trim(),
      doc_no: form.docNo.trim(),
      issuer: form.issuer.trim(),
      jurisdiction: form.jurisdiction.trim() || '全国',
      effective_from: form.effectiveFrom || null
    })
    const documentId = String(created.id)
    // 根据来源方式创建版本并入库
    let versionResult: Row
    if (uploadMode.value === 'file') {
      if (!uploadFile.value) throw new Error('请选择要上传的文件')
      const base64 = await readFileAsBase64(uploadFile.value)
      versionResult = await desktopApi.library.createVersion({
        documentId,
        contentBase64: base64,
        filename: uploadFile.value.name,
        sourceUrl: form.sourceUrl.trim(),
        sourceName: form.sourceName.trim(),
        verifiedAt: today
      })
    } else {
      if (!uploadText.value.trim()) throw new Error('请输入要保存的正文内容')
      versionResult = await desktopApi.library.createVersion({
        documentId,
        contentMd: uploadText.value,
        filename: 'document.md',
        sourceUrl: form.sourceUrl.trim(),
        sourceName: form.sourceName.trim(),
        verifiedAt: today
      })
    }
    // 需要发布时调用发布接口
    if (form.publish) {
      const version = (versionResult.version as Row | undefined) || {}
      await desktopApi.library.publishDocument({ documentId, versionId: String(version.id || '') })
    }
    // 关闭弹窗并刷新
    showUpload.value = false
    await loadDocuments()
    noticeText.value = form.publish ? '上传成功，已完成解析、向量入库并发布' : '已保存为待发布文档，可在详情中发布'
    await openDocument(documentId)
  })
}

/** 阶段 61：详情抽屉按 Esc 关闭。 */
function onKeydown(event: KeyboardEvent): void {
  // 仅在有详情打开且按下 Esc 时关闭
  if (event.key === 'Escape' && activeDocId.value) closeDetail()
}

onMounted(() => {
  // 加载本地最近/收藏状态
  loadLocalState()
  // 首次加载选项与文档列表
  void refreshAll()
  // 阶段 61：注册 Esc 关闭详情抽屉快捷键
  window.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  // 阶段 61：页面卸载时移除键盘监听，避免泄漏
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <PageContainer class="ui-scope">
    <header class="library-head">
      <div>
        <h1>资料库</h1>
        <p>企业知识库与平台公共库统一入口：检索、查看、上传与发布，文档解析后自动切分并写入向量索引，供对话、智能体与培训引用。</p>
      </div>
      <div class="head-actions">
        <button type="button" class="btn" :disabled="loading || actionLoading" @click="refreshAll">刷新</button>
        <button v-if="canManage || canPlatform" type="button" class="btn primary" @click="openUpload">上传 / 导入资料</button>
      </div>
    </header>

    <div v-if="errorText" class="library-alert error">{{ errorText }}</div>
    <div v-if="noticeText" class="library-alert ok">{{ noticeText }}</div>

    <div class="library-layout">
      <!-- 阶段 61：左侧分类改为紧凑页签列表，只保留标题与数量，去掉大卡片占位 -->
      <aside class="library-side" aria-label="资料库分类">
        <button
          v-for="item in navItems"
          :key="item.key"
          type="button"
          class="side-tab"
          :class="{ active: activeView === item.key }"
          :aria-current="activeView === item.key ? 'page' : undefined"
          @click="switchView(item.key)"
        >
          <span>{{ item.label }}</span>
          <em>{{ navCounts[item.key] }}</em>
        </button>
      </aside>

      <main class="library-main">
        <div class="library-toolbar">
          <input v-model="keyword" class="native-input search-input" placeholder="搜索标题、文号或发布机构" />
          <select v-model="filterSpace" class="native-select">
            <option value="">全部空间</option>
            <option v-for="opt in options.spaces" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
          <select v-model="filterDocType" class="native-select">
            <option value="">全部类型</option>
            <option v-for="opt in options.doc_types" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
          <select v-model="filterStatus" class="native-select">
            <option value="">全部状态</option>
            <option value="published">已发布</option>
            <option value="draft">草稿</option>
            <option value="archived">已归档</option>
            <option value="expired">已过期</option>
          </select>
          <button v-if="hasActiveFilter" type="button" class="btn" @click="resetFilters">清空筛选</button>
        </div>

        <div class="panel-title">
          <div class="panel-title-text">
            <h2>{{ activeNav.label }}</h2>
            <span class="muted">{{ activeNav.hint }}</span>
          </div>
          <span class="muted">共 {{ filteredDocuments.length }} 份资料</span>
        </div>

        <div v-if="loading" class="library-loading">加载中…</div>
        <div v-else-if="filteredDocuments.length === 0" class="empty-box">
          <p class="empty-title">{{ emptyTitle }}</p>
          <p class="empty-desc">{{ emptyDesc }}</p>
          <div class="empty-actions">
            <button v-if="emptyAction === 'reset'" type="button" class="btn" @click="resetFilters">清空筛选</button>
            <button v-else-if="emptyAction === 'upload'" type="button" class="btn primary" @click="openUpload">上传 / 导入资料</button>
            <button v-if="showGoPlatform" type="button" class="btn" @click="goPlatform">去平台公共库看看</button>
          </div>
        </div>
        <div v-else class="doc-list">
          <article
            v-for="doc in filteredDocuments"
            :key="String(doc.id)"
            class="doc-card"
            :class="{ active: activeDocId === String(doc.id) }"
            role="button"
            tabindex="0"
            @click="openDocument(String(doc.id))"
            @keydown.enter.prevent="openDocument(String(doc.id))"
          >
            <div class="doc-main">
              <h3>{{ String(doc.title) }}</h3>
              <p class="doc-meta">
                <span class="tag">{{ scopeLabel(doc.scope) }}</span>
                <span class="tag">{{ spaceLabel(doc.space) }}</span>
                <span class="tag">{{ docTypeLabel(doc.doc_type) }}</span>
                <span class="tag status" :class="String(doc.status)">{{ statusLabel(doc.status) }}</span>
                <span v-if="doc.doc_no" class="meta-text">文号：{{ String(doc.doc_no) }}</span>
                <span v-if="doc.issuer" class="meta-text">发布机构：{{ String(doc.issuer) }}</span>
              </p>
              <p class="doc-updated">更新于 {{ formatTime(doc.updated_at) }}</p>
            </div>
            <button
              type="button"
              class="fav-btn"
              :class="{ active: favoriteIds.includes(String(doc.id)) }"
              :title="favoriteIds.includes(String(doc.id)) ? '取消收藏' : '收藏'"
              @click.stop="toggleFavorite(String(doc.id))"
            >
              {{ favoriteIds.includes(String(doc.id)) ? '★ 已收藏' : '☆ 收藏' }}
            </button>
          </article>
        </div>

        <!-- 阶段 61：权限说明从导航栏移出，降级为主区域底部轻量提示 -->
        <p class="library-perm-note">
          <template v-if="canManage">你可以维护本企业知识库：上传 PDF / Word / Markdown / TXT / HTML、导入公开网页链接、发布与归档。</template>
          <template v-else>当前为只读权限，可检索和查看企业知识库与平台公共库；上传与发布请联系租户管理员。</template>
          <template v-if="canPlatform">你同时具备平台公共库维护权限。</template>
        </p>
      </main>
    </div>

    <!-- 阶段 61：文档详情改为右侧抽屉浮层，打开/切换/关闭不再推挤列表或让页面跳动 -->
    <div v-if="activeDocId" class="detail-mask" @click.self="closeDetail">
      <aside class="detail-drawer" role="dialog" aria-modal="true" aria-label="资料详情">
        <header class="detail-head">
          <div class="detail-title">
            <h2>{{ activeDoc ? String(activeDoc.title) : '正在读取资料…' }}</h2>
            <p v-if="activeDoc" class="doc-meta">
              <span class="tag">{{ scopeLabel(activeDoc.scope) }}</span>
              <span class="tag">{{ spaceLabel(activeDoc.space) }}</span>
              <span class="tag">{{ docTypeLabel(activeDoc.doc_type) }}</span>
              <span class="tag status" :class="String(activeDoc.status)">{{ statusLabel(activeDoc.status) }}</span>
            </p>
          </div>
          <button type="button" class="btn" @click="closeDetail">关闭</button>
        </header>

        <div v-if="detailLoading && !activeDoc" class="detail-loading">正在读取资料详情…</div>

        <div v-else-if="activeDoc" class="detail-scroll">
          <div class="detail-grid">
            <span>文号：{{ String(activeDoc.doc_no || '-') }}</span>
            <span>发布机构：{{ String(activeDoc.issuer || '-') }}</span>
            <span>适用地域：{{ String(activeDoc.jurisdiction || '-') }}</span>
            <span>生效日期：{{ String(activeDoc.effective_from || '-') }}</span>
            <span>失效日期：{{ String(activeDoc.effective_to || '-') }}</span>
            <span>更新时间：{{ formatTime(activeDoc.updated_at) }}</span>
          </div>

          <div class="detail-actions">
            <button type="button" class="btn" :disabled="actionLoading" @click="toggleFavorite(String(activeDoc.id))">
              {{ favoriteIds.includes(String(activeDoc.id)) ? '取消收藏' : '收藏' }}
            </button>
            <template v-if="canEditActiveDoc">
              <button
                v-if="String(activeDoc.status) !== 'published' && String(activeDoc.status) !== 'archived'"
                type="button"
                class="btn primary"
                :disabled="actionLoading"
                @click="publishActiveDoc"
              >
                发布当前版本
              </button>
              <button v-if="String(activeDoc.status) !== 'archived'" type="button" class="btn" :disabled="actionLoading" @click="archiveActiveDoc">归档</button>
              <button type="button" class="btn" :disabled="actionLoading" @click="reindexActiveDoc">重建索引</button>
              <button type="button" class="btn danger" :disabled="actionLoading" @click="deleteActiveDoc">删除</button>
            </template>
            <span v-else class="muted">当前资料对你只读</span>
          </div>

          <div v-if="Array.isArray(activeDoc.versions) && (activeDoc.versions as Row[]).length" class="sub-card">
            <h3>版本记录</h3>
            <div class="version-list">
              <button
                v-for="ver in (activeDoc.versions as Row[])"
                :key="String(ver.id)"
                type="button"
                class="version-item"
                :class="{ active: activeContent && String(activeContent.version_id) === String(ver.id) }"
                @click="previewVersion(String(ver.id))"
              >
                <span>v{{ String(ver.version_no) }} · {{ VERSION_STATUS_LABELS[String(ver.publish_status)] || String(ver.publish_status) }}</span>
                <em>{{ formatTime(ver.created_at) }}</em>
              </button>
            </div>
          </div>

          <div v-if="Array.isArray(ingestJobs) && ingestJobs.length" class="sub-card">
            <h3>最近入库任务</h3>
            <div v-for="job in ingestJobs" :key="String(job.id)" class="job-line">
              <span class="tag status" :class="String(job.status)">{{ JOB_STATUS_LABELS[String(job.status)] || String(job.status) }}</span>
              <span class="muted">{{ formatTime(job.created_at) }}</span>
              <span v-if="job.error" class="err-text">{{ String(job.error) }}</span>
            </div>
          </div>

          <div class="sub-card">
            <h3>
              正文预览
              <span v-if="activeContent" class="muted">版本 v{{ String(activeContent.version_no) }} · {{ VERSION_STATUS_LABELS[String(activeContent.publish_status)] || String(activeContent.publish_status) }}</span>
            </h3>
            <p v-if="activeContent && activeContent.source_url" class="muted">
              来源链接：<a :href="String(activeContent.source_url)" target="_blank" rel="noreferrer">{{ String(activeContent.source_url) }}</a>
            </p>
            <div
              v-if="activeContent && activeContent.content_md"
              class="content-markdown markdown-content"
              v-html="previewHtml"
            ></div>
            <p v-else class="muted">该文档暂无可用正文内容。</p>
          </div>
        </div>
      </aside>
    </div>

    <!-- 上传/导入弹窗 -->
    <div v-if="showUpload" class="modal-mask" @click.self="showUpload = false">
      <div class="modal-card">
        <div class="detail-head">
          <h2>上传 / 导入资料</h2>
          <button type="button" class="btn" @click="showUpload = false">取消</button>
        </div>

        <div class="mode-switch">
          <button type="button" class="mode-btn" :class="{ active: uploadMode === 'file' }" @click="uploadMode = 'file'">上传文件</button>
          <button type="button" class="mode-btn" :class="{ active: uploadMode === 'url' }" @click="uploadMode = 'url'">网页链接导入</button>
          <button type="button" class="mode-btn" :class="{ active: uploadMode === 'text' }" @click="uploadMode = 'text'">粘贴正文</button>
        </div>

        <div class="form-grid">
          <label>
            <span>所属资料库</span>
            <select v-model="uploadForm.scope" class="native-select">
              <option value="tenant">企业知识库（租户内部）</option>
              <option v-if="canPlatform" value="platform">平台公共库（全平台只读）</option>
            </select>
          </label>
          <label>
            <span>知识空间</span>
            <select v-model="uploadForm.space" class="native-select">
              <option v-for="opt in options.spaces" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
            </select>
          </label>
          <label>
            <span>文档类型</span>
            <select v-model="uploadForm.docType" class="native-select">
              <option value="">未分类</option>
              <option v-for="opt in options.doc_types" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
            </select>
          </label>
          <label>
            <span>适用地域</span>
            <input v-model="uploadForm.jurisdiction" class="native-input" placeholder="全国" />
          </label>
          <label class="span-2">
            <span>文档标题（必填）</span>
            <input v-model="uploadForm.title" class="native-input" placeholder="例如：房地产估价规范及内部操作指引" />
          </label>
          <label>
            <span>文号</span>
            <input v-model="uploadForm.docNo" class="native-input" placeholder="有正式文号时填写" />
          </label>
          <label>
            <span>发布机构</span>
            <input v-model="uploadForm.issuer" class="native-input" placeholder="例如：住房和城乡建设部" />
          </label>
          <label>
            <span>生效日期</span>
            <input v-model="uploadForm.effectiveFrom" type="date" class="native-input" />
          </label>
          <label>
            <span>来源名称</span>
            <input v-model="uploadForm.sourceName" class="native-input" placeholder="例如：公司内部制度 / 政府官网" />
          </label>

          <label v-if="uploadMode !== 'url'" class="span-2">
            <span>来源链接（可选）</span>
            <input v-model="uploadForm.sourceUrl" class="native-input" placeholder="https://..." />
          </label>

          <label v-if="uploadMode === 'file'" class="span-2">
            <span>选择文件（支持 PDF / Word / Markdown / TXT / HTML）</span>
            <input type="file" accept=".md,.markdown,.txt,.pdf,.docx,.html,.htm" @change="onFileChange" />
          </label>
          <label v-else-if="uploadMode === 'url'" class="span-2">
            <span>网页链接（仅支持公开 http/https 页面）</span>
            <input v-model="uploadUrl" class="native-input" placeholder="https://..." />
          </label>
          <label v-else class="span-2">
            <span>正文内容（Markdown 或纯文本）</span>
            <textarea v-model="uploadText" class="native-textarea" rows="8" placeholder="粘贴制度正文或操作指引"></textarea>
          </label>

          <label class="span-2 checkbox-line">
            <input v-model="uploadForm.publish" type="checkbox" />
            <span>保存后立即发布并生效（法规/标准空间要求文号、生效日期、来源链接与核对日期齐全）</span>
          </label>
        </div>

        <div class="modal-actions">
          <button type="button" class="btn" @click="showUpload = false">取消</button>
          <button type="button" class="btn primary" :disabled="actionLoading" @click="submitUpload">
            {{ actionLoading ? '处理中…' : '提交入库' }}
          </button>
        </div>
      </div>
    </div>
  </PageContainer>
</template>

<style scoped>
.library-head {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  align-items: flex-start;
  margin-bottom: 16px;
}
.library-head h1 {
  margin: 0 0 6px;
  font-size: 22px;
}
.library-head p {
  margin: 0;
  color: var(--text-secondary);
  font-size: 13px;
  line-height: 1.6;
}
.head-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}
.library-alert {
  padding: 10px 12px;
  border-radius: 8px;
  margin-bottom: 12px;
  font-size: 13px;
}
.library-alert.error {
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  color: var(--danger);
}
.library-alert.ok {
  background: color-mix(in srgb, var(--ok) 12%, transparent);
  color: var(--ok);
}
.library-layout {
  /* 阶段 61：左侧分类栏收窄为紧凑页签，主区域占满剩余宽度 */
  display: grid;
  grid-template-columns: 184px minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}
.library-side {
  /* 阶段 61：分类改成一组紧凑页签，滚动页面时固定跟随 */
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel-bg);
  position: sticky;
  top: 12px;
}
.side-tab {
  /* 阶段 61：单行页签，左侧标题右侧数量 */
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  border: none;
  background: transparent;
  border-radius: 8px;
  padding: 9px 10px;
  cursor: pointer;
  text-align: left;
  font-family: var(--font-ui);
  font-size: 13.5px;
  color: var(--text-primary);
  position: relative;
  transition: background 0.15s ease, color 0.15s ease;
}
.side-tab:hover {
  /* 悬浮态跟随全局悬浮色 */
  background: var(--bg-hover);
}
.side-tab em {
  /* 数量角标弱化显示 */
  font-style: normal;
  font-size: 12px;
  line-height: 18px;
  padding: 0 7px;
  border-radius: 999px;
  background: var(--bg-surface);
  color: var(--text-secondary);
}
.side-tab.active {
  /* 选中态用底色加粗 + 左侧强调条，取代原先整块黑描边大卡片 */
  background: var(--bg-surface);
  font-weight: 600;
}
.side-tab.active::before {
  /* 选中指示条 */
  content: '';
  position: absolute;
  left: 0;
  top: 8px;
  bottom: 8px;
  width: 3px;
  border-radius: 2px;
  background: var(--accent);
}
.library-main {
  min-width: 0;
}
.library-toolbar {
  /* 阶段 61：搜索框 + 三个筛选 + 清空按钮排成单行工具栏，取消下拉框通栏堆叠 */
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 14px;
}
.library-toolbar .native-input {
  /* 搜索框占满剩余宽度但可收缩 */
  flex: 1 1 auto;
  width: auto;
  min-width: 160px;
}
.library-toolbar .native-select {
  /* 覆盖全局 width: 100%，让三个筛选保持紧凑一行 */
  flex: 0 0 auto;
  width: auto;
  min-width: 116px;
}
.library-toolbar .btn {
  /* 清空筛选按钮不收缩 */
  flex: 0 0 auto;
}
.panel-title {
  /* 阶段 61：分类标题 + 说明 + 数量一行展示 */
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 12px;
  margin-bottom: 10px;
}
.panel-title-text {
  /* 标题和说明横向排列 */
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
}
.panel-title h2 {
  margin: 0;
  font-size: 16px;
}
.library-loading {
  /* 加载态占位 */
  padding: 24px 0;
  text-align: center;
  color: var(--text-secondary);
  font-size: 13px;
}
.library-perm-note {
  /* 阶段 61：权限说明降级为主区域底部一行弱化提示 */
  margin: 18px 0 0;
  padding-top: 12px;
  border-top: 1px solid var(--bg-surface);
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1.7;
}
.doc-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.doc-card {
  /* 阶段 61：列表卡片统一内边距、悬浮反馈与键盘焦点环，整卡可点 */
  display: flex;
  justify-content: space-between;
  gap: 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 14px 16px;
  cursor: pointer;
  background: var(--panel-bg);
  transition: border-color 0.15s ease, box-shadow 0.15s ease, background 0.15s ease;
}
.doc-card:hover {
  /* 悬浮时加深描边并加轻微阴影，强化可点击感 */
  border-color: var(--border-strong);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.05);
}
.doc-card:focus-visible {
  /* 键盘聚焦可见 */
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.doc-card.active {
  /* 当前正在查看的文档保持高亮 */
  border-color: var(--accent);
  background: var(--bg-surface);
}
.doc-main {
  min-width: 0;
}
.doc-main h3 {
  margin: 0 0 8px;
  font-size: 15px;
  line-height: 1.4;
}
.doc-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  margin: 0 0 6px;
  font-size: 12px;
}
.meta-text {
  /* 文号、发布机构等次要元信息 */
  color: var(--text-secondary);
}
.doc-updated {
  /* 更新时间等最弱层级信息 */
  margin: 0;
  font-size: 12px;
  color: var(--text-muted);
}
.tag {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: 12px;
}
.tag.status.published {
  background: color-mix(in srgb, var(--ok) 12%, transparent);
  color: var(--ok);
}
.tag.status.draft {
  /* 阶段 61：修复非法颜色值，草稿态使用浅警告底色 */
  background: color-mix(in srgb, var(--warn) 14%, transparent);
  color: var(--warn);
}
.tag.status.archived,
.tag.status.expired,
.tag.status.failed {
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  color: var(--danger);
}
.fav-btn {
  /* 阶段 61：收藏按钮做成轻量胶囊按钮，已收藏时高亮 */
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--warn);
  cursor: pointer;
  font-size: 12.5px;
  padding: 4px 10px;
  flex-shrink: 0;
  height: fit-content;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.fav-btn:hover {
  /* 悬浮显示描边 */
  border-color: color-mix(in srgb, var(--warn) 40%, transparent);
  background: color-mix(in srgb, var(--warn) 8%, transparent);
}
.fav-btn.active {
  /* 已收藏态加强提示 */
  background: color-mix(in srgb, var(--warn) 12%, transparent);
}
.empty-box {
  /* 阶段 61：空状态居中展示标题、说明与引导操作 */
  border: 1px dashed var(--border-strong);
  border-radius: 12px;
  padding: 44px 28px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}
.empty-title {
  /* 空状态主提示 */
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}
.empty-desc {
  /* 空状态说明 */
  margin: 0;
  max-width: 420px;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-secondary);
}
.empty-actions {
  /* 空状态操作按钮组 */
  display: flex;
  gap: 8px;
  margin-top: 10px;
}
.detail-mask {
  /* 阶段 61：详情抽屉遮罩，从右侧滑出，不推挤底层列表 */
  position: fixed;
  inset: 0;
  z-index: 55;
  display: flex;
  justify-content: flex-end;
  background: rgba(17, 24, 39, 0.32);
}
.detail-drawer {
  /* 抽屉宽度随窗口自适应，内部独立滚动 */
  width: min(720px, 92vw);
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--panel-bg);
  box-shadow: -12px 0 32px rgba(0, 0, 0, 0.16);
}
.detail-head {
  /* 抽屉头部固定不随正文滚动 */
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  padding: 16px 20px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.detail-title {
  /* 标题区域允许收缩换行 */
  min-width: 0;
}
.detail-head h2 {
  margin: 0 0 8px;
  font-size: 17px;
  line-height: 1.4;
}
.detail-loading {
  /* 详情加载态 */
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary);
  font-size: 13px;
}
.detail-scroll {
  /* 抽屉正文独立滚动 */
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 20px 24px;
}
.detail-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 6px 12px;
  font-size: 13px;
  color: var(--text-secondary);
  margin-bottom: 12px;
}
.detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  margin-bottom: 12px;
}
.sub-card {
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 12px 14px;
  margin-bottom: 12px;
}
.sub-card h3 {
  margin: 0 0 8px;
  font-size: 14px;
  display: flex;
  gap: 8px;
  align-items: baseline;
}
.version-list {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.version-item {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 6px 10px;
  background: var(--panel-bg);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
  text-align: left;
}
.version-item em {
  font-style: normal;
  color: var(--text-secondary);
}
.version-item.active {
  border-color: var(--text-primary);
  background: var(--bg-surface);
}
.job-line {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 12px;
  padding: 4px 0;
}
.content-markdown {
  /* 阶段 61：抽屉正文区统一滚动，去掉内部二次滚动条 */
  border-top: 1px solid var(--bg-surface);
  padding-top: 10px;
  line-height: 1.75;
  font-size: 14px;
  color: var(--text-primary);
  overflow-wrap: anywhere;
}
/* 阶段 67：法规文档正文排版（标题/条款/条目/款项分层） */
.content-markdown :deep(h1) {
  /* 文档大标题 */
  margin: 6px 0 10px;
  font-size: 20px;
  font-weight: 700;
  line-height: 1.4;
}
.content-markdown :deep(h2) {
  /* 章节标题 */
  margin: 16px 0 8px;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.5;
}
.content-markdown :deep(h3) {
  /* 通过/修订说明等小标题弱化为辅助说明 */
  margin: 0 0 14px;
  font-size: 13px;
  font-weight: 400;
  color: var(--text-secondary);
}
.content-markdown :deep(p) {
  /* 普通段落统一行高与段距 */
  margin: 0 0 8px;
  line-height: 1.9;
}
.content-markdown :deep(.kb-article) {
  /* 每个「第X条」单独成块，条与条之间留出明显间隔 */
  margin: 16px 0 6px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--bg-surface);
  line-height: 1.9;
}
.content-markdown :deep(.kb-article-no) {
  /* 条款号加粗并略微拉开与正文的距离 */
  margin-right: 0.35em;
  font-weight: 700;
}
.content-markdown :deep(.kb-item) {
  /* 「一、」条目标题 */
  margin: 14px 0 6px;
  font-weight: 600;
  line-height: 1.8;
}
.content-markdown :deep(.kb-item-no) {
  /* 条目号强调 */
  margin-right: 0.2em;
  font-weight: 700;
}
.content-markdown :deep(.kb-subitem) {
  /* 「（一）」款与正文错位缩进，体现层级 */
  padding-left: 1.2em;
  color: var(--text-secondary);
  line-height: 1.85;
}
.content-markdown :deep(.kb-subitem-no) {
  /* 款号沿用次级文字色 */
  margin-right: 0.2em;
}
.modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(17, 24, 39, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 60;
  padding: 20px;
}
.modal-card {
  width: min(760px, 100%);
  max-height: 88vh;
  overflow: auto;
  background: var(--panel-bg);
  border-radius: 12px;
  padding: 16px 18px;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.2);
}
.mode-switch {
  display: flex;
  gap: 8px;
  margin-bottom: 12px;
}
.mode-btn {
  border: 1px solid var(--border);
  background: var(--panel-bg);
  border-radius: 8px;
  padding: 6px 12px;
  cursor: pointer;
  font-size: 13px;
}
.mode-btn.active {
  border-color: var(--text-primary);
  background: var(--bg-surface);
  color: var(--text-primary);
}
.form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 12px;
}
.form-grid label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--text-secondary);
}
.form-grid .span-2 {
  grid-column: 1 / -1;
}
.form-grid .checkbox-line {
  flex-direction: row;
  align-items: flex-start;
  gap: 8px;
}
.form-grid input[type='file'] {
  font-size: 12px;
}
.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
}
.btn.danger {
  border-color: color-mix(in srgb, var(--danger) 40%, var(--border));
  color: var(--danger);
}
@media (max-width: 900px) {
  .library-layout {
    /* 窄窗口下分类栏置顶 */
    grid-template-columns: 1fr;
  }
  .library-side {
    /* 窄窗口取消吸顶 */
    position: static;
    /* 窄窗口分类横向排布 */
    flex-direction: row;
    flex-wrap: wrap;
  }
  .library-toolbar {
    /* 窄窗口工具栏允许换行 */
    flex-wrap: wrap;
  }
  .form-grid {
    grid-template-columns: 1fr;
  }
}
</style>