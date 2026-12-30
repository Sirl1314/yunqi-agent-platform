/**
 * 阶段 57：资料库（企业知识库 + 平台公共库）桌面端 IPC。
 * 所有入口先校验登录会话，权限与租户隔离由云端强校验。
 */
import { ipcMain } from 'electron'
import { ensureValidSession } from './auth'
import { createSessionCloudClient } from '../cloud-client/session-client'

/** 校验已登录并返回云端客户端。 */
async function requireClient() {
  // 读取有效会话
  const session = await ensureValidSession()
  // 未登录直接拒绝
  if (!session?.accessToken) throw new Error('请先登录后再使用资料库')
  // 返回会话客户端
  return createSessionCloudClient()
}

/** 阶段 57：把真实 IPC 入参中的 camelCase 字段统一转成云端 snake_case 文档字段。 */
function toDocumentPayload(payload: Record<string, unknown>): Record<string, unknown> {
  // 组装标准字段
  const body: Record<string, unknown> = {}
  // 逐项映射明确定义的字段
  if (payload.scope !== undefined) body.scope = payload.scope
  if (payload.space !== undefined) body.space = payload.space
  if (payload.docType !== undefined || payload.doc_type !== undefined) {
    body.doc_type = payload.docType ?? payload.doc_type
  }
  if (payload.title !== undefined) body.title = payload.title
  if (payload.docNo !== undefined || payload.doc_no !== undefined) body.doc_no = payload.docNo ?? payload.doc_no
  if (payload.issuer !== undefined) body.issuer = payload.issuer
  if (payload.jurisdiction !== undefined) body.jurisdiction = payload.jurisdiction
  if (payload.effectiveFrom !== undefined || payload.effective_from !== undefined) {
    body.effective_from = payload.effectiveFrom ?? payload.effective_from ?? null
  }
  if (payload.effectiveTo !== undefined || payload.effective_to !== undefined) {
    body.effective_to = payload.effectiveTo ?? payload.effective_to ?? null
  }
  if (payload.sourceKey !== undefined || payload.source_key !== undefined) {
    body.source_key = payload.sourceKey ?? payload.source_key
  }
  // 返回请求体
  return body
}

/** 注册资料库 IPC（library:*）。 */
export function registerLibraryIpc(): void {
  // 可选空间/类型/降级原因标签
  ipcMain.handle('library:options', async () => {
    // 登录校验
    const client = await requireClient()
    // 读取选项
    return client.trainingGet('/knowledge/options')
  })
  // 文档列表
  ipcMain.handle(
    'library:documents',
    async (
      _event,
      payload?: { space?: string; status?: string; scope?: string; limit?: number; offset?: number }
    ) => {
      // 登录校验
      const client = await requireClient()
      // 查询文档列表
      return client.trainingGet('/knowledge/documents', {
        space: payload?.space,
        status: payload?.status,
        scope: payload?.scope,
        limit: payload?.limit ?? 300,
        offset: payload?.offset ?? 0
      })
    }
  )
  // 文档详情（含版本）
  ipcMain.handle('library:documentDetail', async (_event, payload: { documentId: string }) => {
    // 登录校验
    const client = await requireClient()
    // 查询详情
    return client.trainingGet(`/knowledge/documents/${encodeURIComponent(payload.documentId)}`)
  })
  // 文档正文预览
  ipcMain.handle(
    'library:documentContent',
    async (_event, payload: { documentId: string; versionId?: string }) => {
      // 登录校验
      const client = await requireClient()
      // 查询正文
      return client.trainingGet(`/knowledge/documents/${encodeURIComponent(payload.documentId)}/content`, {
        version_id: payload.versionId
      })
    }
  )
  // 新建文档元数据
  ipcMain.handle('library:createDocument', async (_event, payload: Record<string, unknown>) => {
    // 登录校验
    const client = await requireClient()
    // 创建草稿文档
    return client.trainingSend('/knowledge/documents', 'POST', toDocumentPayload(payload))
  })
  // 更新文档元数据
  ipcMain.handle(
    'library:updateDocument',
    async (_event, payload: { documentId: string } & Record<string, unknown>) => {
      // 登录校验
      const client = await requireClient()
      // 更新元数据
      return client.trainingSend(
        `/knowledge/documents/${encodeURIComponent(payload.documentId)}`,
        'PATCH',
        toDocumentPayload(payload)
      )
    }
  )
  // 删除文档
  ipcMain.handle('library:deleteDocument', async (_event, payload: { documentId: string }) => {
    // 登录校验
    const client = await requireClient()
    // 删除文档
    return client.trainingSend(`/knowledge/documents/${encodeURIComponent(payload.documentId)}`, 'DELETE')
  })
  // 新增版本（上传 base64 文件或粘贴 Markdown 正文）
  ipcMain.handle(
    'library:createVersion',
    async (
      _event,
      payload: {
        documentId: string
        contentMd?: string
        contentBase64?: string
        filename?: string
        sourceUrl?: string
        sourceName?: string
        verifiedAt?: string
      }
    ) => {
      // 登录校验
      const client = await requireClient()
      // 组装云端版本请求体
      const body: Record<string, unknown> = {
        filename: payload.filename || 'document.md',
        source_url: payload.sourceUrl ?? '',
        source_name: payload.sourceName ?? ''
      }
      // 有正文传 content_md
      if (payload.contentMd !== undefined) body.content_md = payload.contentMd
      // 有文件传 content_base64
      if (payload.contentBase64 !== undefined) body.content_base64 = payload.contentBase64
      // 有核对日期传 verified_at
      if (payload.verifiedAt) body.verified_at = payload.verifiedAt
      // 调版本入库接口
      return client.trainingSend(`/knowledge/documents/${encodeURIComponent(payload.documentId)}/versions`, 'POST', body)
    }
  )
  // 发布文档版本
  ipcMain.handle(
    'library:publishDocument',
    async (_event, payload: { documentId: string; versionId?: string }) => {
      // 登录校验
      const client = await requireClient()
      // 拼查询参数
      const query = payload.versionId ? `?version_id=${encodeURIComponent(payload.versionId)}` : ''
      // 发布
      return client.trainingSend(`/knowledge/documents/${encodeURIComponent(payload.documentId)}/publish${query}`, 'POST')
    }
  )
  // 归档文档
  ipcMain.handle('library:archiveDocument', async (_event, payload: { documentId: string }) => {
    // 登录校验
    const client = await requireClient()
    // 归档
    return client.trainingSend(`/knowledge/documents/${encodeURIComponent(payload.documentId)}/archive`, 'POST')
  })
  // 重建索引
  ipcMain.handle('library:reindexDocument', async (_event, payload: { documentId: string }) => {
    // 登录校验
    const client = await requireClient()
    // 重索引
    return client.trainingSend(`/knowledge/documents/${encodeURIComponent(payload.documentId)}/reindex`, 'POST')
  })
  // 入库任务列表
  ipcMain.handle('library:ingestJobs', async (_event, payload?: { documentId?: string; limit?: number }) => {
    // 登录校验
    const client = await requireClient()
    // 查询任务
    return client.trainingGet('/knowledge/ingest-jobs', {
      document_id: payload?.documentId,
      limit: payload?.limit ?? 30
    })
  })
  // 从公开网页链接导入
  ipcMain.handle('library:importUrl', async (_event, payload: Record<string, unknown>) => {
    // 登录校验
    const client = await requireClient()
    // 组装请求体
    const body = {
      ...toDocumentPayload(payload),
      url: String(payload.url ?? ''),
      source_name: String(payload.sourceName ?? payload.source_name ?? ''),
      publish: payload.publish !== false
    }
    // 调导入接口
    return client.trainingSend('/knowledge/documents/import-url', 'POST', body)
  })
}