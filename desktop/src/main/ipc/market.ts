/**
 * 市场与在线导入 IPC（阶段 5G）：
 * 所有读写都先校验登录，再按 tenant_id + user_id 隔离；社区来源安装前必须确认权限预览。
 */
import { app, dialog, ipcMain } from 'electron'
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  MarketAuditRecord,
  MarketImportCommitInput,
  MarketImportPreviewInput,
  MarketInstallInput,
  MarketInstallResult,
  MarketItem,
  MarketSearchInput,
  MarketSearchResult,
  MarketSourceView,
  MarketSubscriptionActionResult,
  MarketSubscriptionListResult,
  MarketSubscriptionView,
  OfficialMarketDeleteResult,
  OfficialMarketUploadCandidateInput,
  OfficialMarketUploadPolicy,
  OfficialMarketUploadResult
} from '@shared/models'
import {
  OFFICIAL_MCP_TEMPLATE,
  OFFICIAL_MCP_TEMPLATE_FILE,
  OFFICIAL_SKILL_TEMPLATE_FILE,
  buildOfficialSkillTemplateZip,
  buildStoreZip,
  type OfficialTemplateSaveResult
} from '@shared/official-market-templates'
import { readSession, type Session } from '../auth/session-store'
import type {
  CloudClient,
  CloudMarketSubscriptionRecord,
  CloudOfficialMcpUpload
} from '../cloud-client/http'
// 阶段 32 修复：统一用会话型客户端（动态令牌 + 401 自动续期重试一次）
import { createSessionCloudClient } from '../cloud-client/session-client'
import { openDatabase } from '../local-db/client'
import { listMarketAudits, listMcpConfigs, listSkillPackages } from '../local-db/repositories'
import { OFFICIAL_SOURCE_VIEW, REMOTE_SOURCE_VIEW, createOfficialAdapter, createRemoteAdapter } from '../market/adapters'
import { cloudMcpToMarketItem, cloudSkillToMarketItem } from '../market/cloud-official'
import { getStagedImport, previewMarketImport, removeStagedImport } from '../market/importer'
import { isIgnoredSkillEntryName } from '../agent/skills/scanner'
import { commitStagedImport, installMarketItem, type MarketInstallRuntime } from '../market/installer'
import { ensureValidSession, syncSessionName } from './auth'

/** 阶段 25：把云端下划线订阅记录转成渲染层使用的 camelCase 结构。 */
function toMarketSubscriptionView(raw: CloudMarketSubscriptionRecord): MarketSubscriptionView {
  // 字段一一映射，不改语义
  return {
    id: raw.id,
    tenantId: raw.tenant_id,
    userId: raw.user_id,
    itemType: raw.item_type,
    itemId: raw.item_id,
    itemName: raw.item_name,
    itemPublisher: raw.item_publisher,
    subscriptionType: raw.subscription_type,
    durationDays: raw.duration_days ?? null,
    totalCalls: raw.total_calls ?? null,
    referencePrice: Number(raw.reference_price || 0),
    status: raw.status as MarketSubscriptionView['status'],
    usedCalls: raw.used_calls,
    reservedCalls: raw.reserved_calls,
    remainingCalls: raw.remaining_calls ?? null,
    expiresAt: raw.expires_at ?? null,
    reviewNote: raw.review_note || '',
    reviewedAt: raw.reviewed_at ?? null,
    createdAt: raw.created_at,
    applicantName: raw.applicant_name || '',
    applicantAccount: raw.applicant_account || '',
    tenantName: raw.tenant_name || ''
  }
}

/** 阶段 25：取当前登录账号的云端客户端；未登录抛出可读错误。 */
async function requireCloudClient(): Promise<CloudClient> {
  // 取有效会话
  const session = await ensureValidSession()
  // 未登录拒绝
  if (!session) throw new Error('请先登录后再操作市场订阅')
  // 返回会话型客户端（请求前动态取最新令牌，401 自动续期重试一次）
  return createSessionCloudClient()
}

/** 阶段 25：本地预校验上传订阅策略，规则与云端一致，提前给出中文错误。 */
function normalizeUploadPolicy(input?: OfficialMarketUploadPolicy): {
  subscriptionType: 'free' | 'time' | 'per_task'
  durationDays: number | null
  totalCalls: number | null
  referencePrice: number
} {
  // 缺省按免费订阅
  const subscriptionType = input?.subscriptionType ?? 'free'
  // 参考价校验
  const referencePrice = Number(input?.referencePrice ?? 0)
  if (!Number.isFinite(referencePrice) || referencePrice < 0 || referencePrice > 99999999) {
    throw new Error('参考价必须在 0 到 99999999 之间')
  }
  // 免费：不带天数与次数
  if (subscriptionType === 'free') {
    return { subscriptionType, durationDays: null, totalCalls: null, referencePrice: 0 }
  }
  // 按时间：1~3650 天
  if (subscriptionType === 'time') {
    const days = Number(input?.durationDays)
    if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error('按时间订阅天数必须在 1 到 3650 之间')
    return { subscriptionType, durationDays: days, totalCalls: null, referencePrice }
  }
  // 按次：1~1000000 次
  if (subscriptionType === 'per_task') {
    const calls = Number(input?.totalCalls)
    if (!Number.isInteger(calls) || calls < 1 || calls > 1000000) throw new Error('按次订阅总次数必须在 1 到 1000000 之间')
    return { subscriptionType, durationDays: null, totalCalls: calls, referencePrice }
  }
  // 非法类型
  throw new Error('订阅方式只能是免费订阅、按时间订阅或按次订阅')
}

/** 阶段 25：安装前订阅权益拒绝原因码转中文提示。 */
function subscriptionDeniedMessage(reason: string | undefined): string {
  // 逐码给出可操作提示
  if (reason === 'SUBSCRIPTION_PENDING') return '订阅申请正在等待平台管理员审批，通过后即可安装'
  if (reason === 'SUBSCRIPTION_EXPIRED') return '按时间订阅已到期，请重新申请订阅后再安装'
  if (reason === 'SUBSCRIPTION_QUOTA_EXHAUSTED') return '按次订阅次数已用完，请重新申请订阅后再安装'
  if (reason === 'SUBSCRIPTION_QUOTA_BUSY') return '当前订阅额度正被其他任务占用，请稍后重试'
  // 默认未订阅
  return '请先订阅该官方条目并通过平台管理员审批后再安装'
}

/** 取当前登录账号作用域；未登录返回 null。 */
function currentScope(): { tenantId: string; userId: string } | null {
  // 读本地会话
  const session = readSession()
  // 未登录
  if (!session) return null
  // 返回作用域
  return { tenantId: session.tenantId, userId: session.userId }
}

/** 取当前登录租户数据库与作用域；未登录返回 null。 */
function currentContext(): {
  // 当前租户数据库
  db: ReturnType<typeof openDatabase>
  // 当前账号作用域
  scope: { tenantId: string; userId: string }
  // userData 目录
  userDataDir: string
} | null {
  // 取作用域
  const scope = currentScope()
  // 未登录
  if (!scope) return null
  // userData 目录
  const userDataDir = app.getPath('userData')
  // 打开租户库
  const db = openDatabase({ userDataDir, tenantId: scope.tenantId })
  // 返回上下文
  return { db, scope, userDataDir }
}

/** 组装市场安装运行时环境。 */
function buildRuntime(ctx: {
  // 当前租户数据库
  db: ReturnType<typeof openDatabase>
  // 当前账号作用域
  scope: { tenantId: string; userId: string }
  // userData 目录
  userDataDir: string
}): MarketInstallRuntime {
  // 返回运行时
  return {
    // 数据库
    db: ctx.db,
    // 账号作用域
    scope: ctx.scope,
    // 用户数据目录
    userDataDir: ctx.userDataDir,
    // 安装云端官方 Skill 时按条目 ID 下载 ZIP 包
    downloadCloudSkillPackage: async (cloudSkillId: string): Promise<Buffer> => {
      // 取有效会话，过期自动刷新
      const session = await ensureValidSession()
      // 未登录拒绝
      if (!session) throw new Error('请先登录后再安装云端官方 Skill')
      // 建客户端下载
      const client = createSessionCloudClient()
      // 返回 ZIP 二进制
      return client.downloadOfficialSkillPackage(cloudSkillId)
    }
  }
}

/** 读入 Skill 目录下所有允许上传的文件，按 ZIP 相对路径整理（供官方 Skill 从任意来源打包上传）。 */
async function collectSkillDirectoryZipFiles(
  rootDir: string,
  rootName: string
): Promise<Array<{ name: string; data: Uint8Array }>> {
  // 收集结果
  const files: Array<{ name: string; data: Uint8Array }> = []
  /**
   * 递归遍历目录。
   * @param currentDir 当前磁盘目录
   * @param relativePrefix 当前相对 Skill 根目录的路径前缀（空或使用 / 分隔）
   */
  async function walk(currentDir: string, relativePrefix: string): Promise<void> {
    // 读取当前目录项
    const entries = await readdir(currentDir)
    // 按稳定顺序遍历，保证生成的 ZIP 可复现
    for (const entry of entries.sort()) {
      // 与 Skill 扫描器一致地跳过隐藏项与系统垃圾文件/目录（.DS_Store、__MACOSX、Thumbs.db 等）
      if (isIgnoredSkillEntryName(entry)) continue
      // 当前完整路径
      const fullPath = join(currentDir, entry)
      // 不跟随符号链接读取 stat
      const stat = await lstat(fullPath)
      // 符号链接直接拒绝，避免把用户目录外文件打进包
      if (stat.isSymbolicLink()) throw new Error(`Skill 目录包含符号链接：${relativePrefix ? `${relativePrefix}/` : ''}${entry}`)
      // 当前相对路径
      const relativePath = relativePrefix ? `${relativePrefix}/${entry}` : entry
      // 子目录递归
      if (stat.isDirectory()) {
        await walk(fullPath, relativePath)
        continue
      }
      // 只打包普通文件
      if (!stat.isFile()) continue
      // 写入 ZIP 内顶层目录使用 Skill name，保证云端与本地安装结构一致
      files.push({ name: `${rootName}/${relativePath}`, data: await readFile(fullPath) })
    }
  }
  // 从 Skill 根目录开始遍历
  await walk(rootDir, '')
  // 至少包含 SKILL.md，避免把错误目录上传成空包
  if (!files.some((file) => file.name === `${rootName}/SKILL.md`)) {
    throw new Error('Skill 目录缺少 SKILL.md，无法上传官方市场')
  }
  // 返回文件列表
  return files
}

/** 取平台上传会话：要求已登录且拥有 platform.market.upload，旧会话缺少权限点时先向云端同步一次。 */
async function requireOfficialUploadSession(): Promise<Session> {
  // 取有效会话
  let session = await ensureValidSession()
  if (!session) throw new Error('请先登录后再操作')
  // 旧会话文件没有权限点（或权限点为空）时同步云端资料补齐，兼容升级前保存的会话
  if (!Array.isArray(session.permissions) || session.permissions.length === 0) {
    session = await syncSessionName(session)
  }
  // 阶段 21G-3：只认平台层权限点，不再用「管理员」角色兜底，避免客户租户管理员越权管理官方内容
  if (!(session.permissions || []).includes('platform.market.upload')) {
    throw new Error('只有平台管理员或平台开发者可以管理官方市场内容')
  }
  return session
}

/** 拉取云端管理员上传的官方 MCP / Skill 条目并转成统一市场条目。 */
async function loadCloudOfficialItems(): Promise<MarketItem[]> {
  try {
    // 云端请求需要有效令牌
    const session = await ensureValidSession()
    if (!session) return []
    const client = createSessionCloudClient()
    // 两个列表并行拉取，任一失败不影响另一个
    const [mcpResult, skillResult] = await Promise.allSettled([
      client.listOfficialMcp(),
      client.listOfficialSkills()
    ])
    const items: MarketItem[] = []
    if (mcpResult.status === 'fulfilled') {
      // 平台管理员拉列表会包含待审核/已驳回条目，官方市场只展示已上架条目，避免选到未上架条目
      items.push(
        ...mcpResult.value
          .filter((raw) => !raw.status || raw.status === 'approved')
          .map(cloudMcpToMarketItem)
      )
    } else {
      // 拉取失败只记录日志，不影响另一个列表加载
      console.warn('[market] 拉取云端官方 MCP 失败', mcpResult.reason)
    }
    if (skillResult.status === 'fulfilled') {
      // 云端 Skill 条目同样只保留已上架条目
      items.push(
        ...skillResult.value
          .filter((raw) => !raw.status || raw.status === 'approved')
          .map(cloudSkillToMarketItem)
      )
    } else {
      console.warn('[market] 拉取云端官方 Skill 失败', skillResult.reason)
    }
    return items
  } catch (error) {
    // 云端不可达时返回空列表，等待网络恢复后重试
    console.warn('[market] 拉取云端官方市场失败', error)
    return []
  }
}

/** 给市场条目补上当前账号的已安装标记。 */
function attachInstalled(
  items: MarketItem[],
  ctx: { db: ReturnType<typeof openDatabase>; scope: { tenantId: string; userId: string } }
): MarketItem[] {
  // 已安装 MCP 列表（用于按云端条目 ID 精确匹配，避免仅靠重名造成误判）
  const mcpConfigs = listMcpConfigs(ctx.db, ctx.scope)
  // 已安装 Skill 列表（用于按云端条目 ID 精确匹配）
  const skillConfigs = listSkillPackages(ctx.db, ctx.scope)
  /** 判断一条市场条目是否已安装：云端条目优先按 marketItemId 匹配，无 ID 的老副本/内置条目才回退按名称匹配。 */
  const isInstalled = (item: MarketItem, configs: Array<{ name: string; marketItemId?: string }>): boolean => {
    // 带云端条目 ID 时先做精确 ID 匹配
    if (item.cloudItemId) {
      // 任一配置绑定同一云端条目 ID 即视为已安装
      if (configs.some((config) => config.marketItemId === item.cloudItemId)) return true
      // 已绑定其他云端条目的副本（如旧条目被删除后重传的新 ID）不能仅凭重名判定为已安装
      return configs.some((config) => !config.marketItemId && config.name === item.name)
    }
    // 无云端 ID 的内置/本地条目按名称匹配未绑定云端 ID 的副本
    return configs.some((config) => !config.marketItemId && config.name === item.name)
  }
  // 按类型判断
  return items.map((item) => ({
    ...item,
    installed: item.type === 'mcp' ? isInstalled(item, mcpConfigs) : isInstalled(item, skillConfigs)
  }))
}

/** 注册市场与在线导入 IPC。 */
export function registerMarketIpc(): void {
  // 列出可用市场源（官方内置 + 可填 URL 的第三方适配器说明）
  ipcMain.handle('market:sources', (): MarketSourceView[] => {
    // 未登录不暴露任何内容
    if (!currentScope()) return []
    // 返回官方与第三方源描述
    return [OFFICIAL_SOURCE_VIEW, REMOTE_SOURCE_VIEW]
  })

  // 搜索市场条目
  ipcMain.handle('market:search', async (_event, payload: MarketSearchInput): Promise<MarketSearchResult> => {
    // 鉴权
    const ctx = currentContext()
    // 未登录
    if (!ctx) return { ok: false, message: '请先登录后再浏览市场', items: [] }
    try {
      // 来源 ID，默认官方
      const sourceId = payload?.source?.trim() || 'official'
      // 选择适配器：官方源仅承载云端管理员上传条目
      let adapter
      if (sourceId === 'remote') {
        adapter = createRemoteAdapter(payload?.sourceUrl ?? '')
      } else {
        // 读取云端官方市场条目
        const cloudItems = await loadCloudOfficialItems()
        // 官方适配器不再读取本地示例目录
        adapter = createOfficialAdapter(cloudItems)
      }
      // 执行搜索
      const items = await adapter.search(payload?.query ?? '', payload?.type ?? '')
      // 附上已安装状态
      const withInstalled = attachInstalled(items, ctx)
      // 返回结果
      return { ok: true, source: adapter.info, items: withInstalled }
    } catch (error) {
      // 错误转可读提示
      return {
        ok: false,
        message: error instanceof Error ? error.message : '市场搜索失败',
        items: []
      }
    }
  })

  // 安装市场目录条目
  ipcMain.handle('market:install', async (_event, payload: MarketInstallInput): Promise<MarketInstallResult> => {
    // 鉴权
    const ctx = currentContext()
    // 未登录
    if (!ctx) return { ok: false, message: '请先登录后再安装市场条目' }
    try {
      // 来源 ID
      const sourceId = payload?.source?.trim() || 'official'
      // 选择适配器：官方源仅解析云端管理员上传条目
      let adapter
      if (sourceId === 'remote') {
        adapter = createRemoteAdapter(payload?.sourceUrl ?? '')
      } else {
        // 读取云端官方市场条目
        const cloudItems = await loadCloudOfficialItems()
        // 官方适配器不再读取本地示例目录
        adapter = createOfficialAdapter(cloudItems)
      }
      // 解析条目
      const item = await adapter.resolveInstallSpec(payload?.itemId ?? '')
      // 条目不存在
      if (!item) return { ok: false, message: '市场条目不存在或来源已变化' }
      // 阶段 25：云端官方条目安装前校验当前用户的订阅权益（直接安装本地目录的导入不走此校验）
      if (item.source === 'official' && item.cloudItemId) {
        const client = await requireCloudClient()
        const access = await client.checkMarketAccess(item.type, item.cloudItemId)
        if (!access.allowed) return { ok: false, message: subscriptionDeniedMessage(access.reason) }
      }
      // 安装并写审计
      return await installMarketItem(item, buildRuntime(ctx), payload?.confirmed === true)
    } catch (error) {
      // 返回失败
      return { ok: false, message: error instanceof Error ? error.message : '安装市场条目失败' }
    }
  })

  // 在线导入预览：链接 / Git / 本地文件夹 / 本地 ZIP / 粘贴 mcpServers JSON
  ipcMain.handle('market:previewImport', async (_event, payload: MarketImportPreviewInput) => {
    // 鉴权
    const ctx = currentContext()
    // 未登录
    if (!ctx) return { ok: false, message: '请先登录后再导入', candidates: [] }
    try {
      // 导入方式
      const kind = payload?.kind
      // 目标条目类型（可缺省兼容在线导入旧调用；MCP / Skill 专用入口传入后强过滤）
      const target = payload?.target === 'mcp' || payload?.target === 'skill' ? payload.target : undefined
      // 文件夹/ZIP 由主进程弹系统选择框，避免渲染层伪造任意路径
      let value = payload?.value ?? ''
      // 本地文件夹选择
      if (kind === 'folder') {
        // 打开目录选择框，标题按目标类型提示
        const picked = await dialog.showOpenDialog({
          properties: ['openDirectory'],
          title: target === 'mcp' ? '选择包含 MCP 配置的本地文件夹' : target === 'skill' ? '选择 Skill 文件夹' : '选择要导入的 Skill / MCP 文件夹'
        })
        // 用户取消
        if (picked.canceled || picked.filePaths.length === 0) return { ok: false, message: '已取消选择文件夹', kind, candidates: [] }
        // 取选中路径
        value = picked.filePaths[0]
      }
      // 本地 ZIP 选择
      if (kind === 'zip') {
        // 打开文件选择框，只允许 zip
        const picked = await dialog.showOpenDialog({
          properties: ['openFile'],
          title: target === 'mcp' ? '选择包含 MCP 配置的 ZIP 包' : target === 'skill' ? '选择 Skill ZIP 压缩包' : '选择要导入的 ZIP 包',
          filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }]
        })
        // 用户取消
        if (picked.canceled || picked.filePaths.length === 0) return { ok: false, message: '已取消选择 ZIP 文件', kind, candidates: [] }
        // 取选中路径
        value = picked.filePaths[0]
      }
      // 暂存根目录按租户 + 用户隔离
      const stagingRoot = join(ctx.userDataDir, 'tenants', ctx.scope.tenantId, 'users', ctx.scope.userId, 'market-staging')
      // 调用预览器
      const result = await previewMarketImport({ kind, value }, { stagingRoot, scope: ctx.scope })
      // 解析失败或未指定目标类型时直接返回（兼容旧调用）
      if (!result.ok || !target) return result
      // 只保留符合目标类型且可处理的候选，避免在 MCP 入口误安装 Skill 或在 Skill 入口误安装 MCP
      const matched = result.candidates.filter((candidate) => candidate.type === target)
      const rejected = result.candidates.filter((candidate) => candidate.type !== target)
      // 清理被过滤候选的暂存与临时目录，避免残留占用磁盘
      for (const candidate of rejected) await removeStagedImport(candidate.token, ctx.scope)
      // 一个目标类型都没解析出来时给可操作错误
      if (matched.length === 0) {
        return {
          ok: false,
          message:
            target === 'mcp'
              ? '没有解析到 MCP 配置：请确认链接/Git/文件夹/ZIP 内包含 mcpServers JSON 或 mcp.json'
              : '没有解析到 Skill：请确认内容包含 SKILL.md（或唯一子目录包含 SKILL.md）',
          kind: result.kind,
          candidates: []
        }
      }
      // 返回过滤后的候选
      return { ...result, candidates: matched, message: `已解析 ${matched.length} 个${target === 'mcp' ? ' MCP' : ' Skill'}候选` }
    } catch (error) {
      // 返回失败
      return { ok: false, message: error instanceof Error ? error.message : '解析导入内容失败', candidates: [] }
    }
  })

  // 确认安装一次暂存的在线导入候选
  ipcMain.handle('market:commitImport', async (_event, payload: MarketImportCommitInput): Promise<MarketInstallResult> => {
    // 鉴权
    const ctx = currentContext()
    // 未登录
    if (!ctx) return { ok: false, message: '请先登录后再安装' }
    // 校验 token
    const token = payload?.token?.trim() ?? ''
    // 缺少 token
    if (!token) return { ok: false, message: '缺少导入令牌，请重新解析' }
    // 提交安装并写审计
    return await commitStagedImport(token, payload?.confirmed === true, buildRuntime(ctx))
  })

  // 列出最近市场安装审计
  ipcMain.handle('market:audit', (): MarketAuditRecord[] => {
    // 鉴权
    const ctx = currentContext()
    // 未登录返回空
    if (!ctx) return []
    // 读取最近 50 条
    return listMarketAudits(ctx.db, ctx.scope, 50)
  })

  // 管理员保存官方上传模板：MCP JSON 模板或 Skill ZIP 模板，界面展示与下载共用同一份内容
  ipcMain.handle(
    'market:saveOfficialTemplate',
    async (_event, payload?: { kind?: unknown }): Promise<OfficialTemplateSaveResult> => {
      try {
        // 只接受 mcp / skill 两种模板类型
        const kind = payload?.kind === 'skill' ? 'skill' : payload?.kind === 'mcp' ? 'mcp' : null
        // 未知类型直接拒绝
        if (!kind) return { ok: false, message: '未知的模板类型' }
        // 本地按平台官方上传权限校验，云端上传接口仍会强校验
        await requireOfficialUploadSession()
        // 默认保存文件名
        const fileName = kind === 'mcp' ? OFFICIAL_MCP_TEMPLATE_FILE : OFFICIAL_SKILL_TEMPLATE_FILE
        // 系统保存对话框，默认落到“文档”目录
        const picked = await dialog.showSaveDialog({
          title: kind === 'mcp' ? '保存官方 MCP JSON 模板' : '保存官方 Skill ZIP 模板',
          defaultPath: join(app.getPath('documents'), fileName),
          filters:
            kind === 'mcp'
              ? [{ name: 'JSON 模板', extensions: ['json'] }]
              : [{ name: 'Skill 模板压缩包', extensions: ['zip'] }]
        })
        // 用户取消
        if (picked.canceled || !picked.filePath) return { ok: false, canceled: true, message: '已取消保存模板' }
        // MCP 写 JSON 文本，Skill 写由共享模板生成的 ZIP 二进制
        if (kind === 'mcp') {
          // UTF-8 写入 MCP 模板
          await writeFile(picked.filePath, OFFICIAL_MCP_TEMPLATE, 'utf8')
        } else {
          // 无压缩 ZIP 模板二进制写入磁盘
          await writeFile(picked.filePath, Buffer.from(buildOfficialSkillTemplateZip()))
        }
        // 返回保存位置
        return { ok: true, message: `模板已保存：${picked.filePath}`, path: picked.filePath }
      } catch (error) {
        // 统一错误信息
        return { ok: false, message: error instanceof Error ? error.message : '保存模板失败' }
      }
    }
  )

  // 管理员上传官方条目：复用在线导入预览阶段暂存的候选，MCP 与 Skill 走同一入口与同一套校验/策略
  ipcMain.handle(
    'market:uploadOfficialCandidate',
    async (_event, payload?: OfficialMarketUploadCandidateInput): Promise<OfficialMarketUploadResult> => {
      try {
        // 本地先校验平台官方上传权限，后端上传接口还会再校验
        const session = await requireOfficialUploadSession()
        // 当前登录作用域上下文
        const ctx = currentContext()
        // 未登录直接拒绝
        if (!ctx) return { ok: false, message: '请先登录后再上传官方市场内容' }
        // 校验期望条目类型，避免把 MCP 误传到 Skill 市场
        const expectedType =
          payload?.expectedType === 'mcp' || payload?.expectedType === 'skill' ? payload.expectedType : null
        // 缺少类型拒绝
        if (!expectedType) return { ok: false, message: '缺少上传条目类型' }
        // 取一次性预览令牌
        const token = typeof payload?.token === 'string' ? payload.token.trim() : ''
        // 缺少令牌拒绝
        if (!token) return { ok: false, message: '缺少导入令牌，请重新解析预览' }
        // 阶段 25：校验订阅策略（MCP / Skill 共用）
        const normalizedPolicy = normalizeUploadPolicy(payload?.policy)
        // 读取当前账号自己的暂存候选，校验归属与有效期
        const entry = getStagedImport(token, ctx.scope)
        // 暂存不存在或过期
        if (!entry) return { ok: false, message: '导入预览已过期或不存在，请重新解析' }
        // 候选摘要
        const candidate = entry.candidate
        // 类型不匹配拒绝
        if (candidate.type !== expectedType) {
          return {
            ok: false,
            message: expectedType === 'mcp' ? '当前候选不是 MCP，无法上传到官方 MCP 市场' : '当前候选不是 Skill，无法上传到官方 Skill 市场'
          }
        }
        // 存在静态检查问题（缺命令 / 地址非法 / 安全扫描未通过）时禁止上传
        if (!candidate.installable) {
          return { ok: false, message: `候选存在检查问题：${candidate.issues.join('；')}` }
        }
        // 建云端客户端
        const client = createSessionCloudClient()
        // MCP 分支：直接使用预览阶段解析并校验过的配置与元信息
        if (entry.payload.type === 'mcp') {
          // 解析后的 MCP 配置
          const input = entry.payload.input
          // 原始展示元信息（描述、发布者、版本、工具名）
          const meta = entry.payload.meta
          // 环境变量只上传键名，不上传密钥值
          const envKeys = Object.keys(input.env ?? {})
          // 请求头只上传键名，不上传密钥值
          const headerKeys = Object.keys(input.headers ?? {})
          // 配置声明的工具清单
          const tools = meta.tools ?? []
          // 组装云端上传载荷
          const uploadPayload: CloudOfficialMcpUpload = {
            name: input.name,
            description: meta.description ?? '',
            version: meta.version || input.version || '1.0.0',
            publisher: meta.publisher || '云栖官方',
            transport: input.transport,
            command: input.command ?? '',
            args: input.args ?? [],
            url: input.url ?? '',
            env_keys: envKeys,
            header_keys: headerKeys,
            tools,
            permissions: {
              network: input.url ? [input.url] : [],
              commands: input.transport === 'stdio' && input.command ? [input.command] : [],
              files: [],
              envKeys,
              headerKeys,
              tools,
              summary: ['管理员上传的官方 MCP 条目']
            },
            // 阶段 25：订阅策略写进上传条目
            subscription_type: normalizedPolicy.subscriptionType,
            duration_days: normalizedPolicy.durationDays,
            total_calls: normalizedPolicy.totalCalls,
            reference_price: normalizedPolicy.referencePrice
          }
          // 调云端上传接口；失败时保留暂存，方便修改后重试
          await client.uploadOfficialMcp(uploadPayload)
          // 上传成功后清理暂存与临时目录
          await removeStagedImport(token, ctx.scope)
          // 返回成功结果
          return { ok: true, message: `已上传官方 MCP「${input.name}」到云栖官方市场`, uploadedCount: 1 }
        }
        // Skill 分支：把预览阶段校验过的 Skill 目录打回标准 ZIP 再上传
        const files = await collectSkillDirectoryZipFiles(entry.payload.sourceDir, candidate.name)
        // 生成 store ZIP（无第三方依赖，结构符合云端校验）
        const zipBytes = buildStoreZip(files)
        // 调云端上传接口，失败时保留暂存，方便重试
        const item = await client.uploadOfficialSkill({
          name: candidate.name,
          description: candidate.description || '',
          version: candidate.version || '1.0.0',
          publisher: '云栖官方',
          fileName: `${candidate.name}.zip`,
          data: Buffer.from(zipBytes),
          // 阶段 25：订阅策略随 ZIP 一起上传
          subscriptionType: normalizedPolicy.subscriptionType,
          durationDays: normalizedPolicy.durationDays,
          totalCalls: normalizedPolicy.totalCalls,
          referencePrice: normalizedPolicy.referencePrice
        })
        // 上传成功后清理暂存与临时目录
        await removeStagedImport(token, ctx.scope)
        // 返回成功结果
        return { ok: true, message: `已上传官方 Skill「${item.name}」到云栖官方市场`, uploadedCount: 1 }
      } catch (error) {
        // 统一错误信息
        return { ok: false, message: error instanceof Error ? error.message : '上传官方条目失败' }
      }
    }
  )

  // 平台管理员/开发者删除官方市场条目（MCP / Skill 共用入口）
  ipcMain.handle(
    'market:deleteOfficial',
    async (_event, payload: { type?: unknown; itemId?: unknown }): Promise<OfficialMarketDeleteResult> => {
      // 登录校验
      if (!currentScope()) return { ok: false, message: '请先登录后再操作' }
      try {
        // 校验并规范化条目类型与云端条目 ID
        const itemType = payload?.type === 'skill' ? 'skill' : payload?.type === 'mcp' ? 'mcp' : null
        const itemId = typeof payload?.itemId === 'string' ? payload.itemId.trim() : ''
        // 参数不完整直接拒绝
        if (!itemType || !itemId) return { ok: false, message: '缺少要删除的官方条目信息' }
        // 校验平台市场管理权限（云端接口仍会强校验）
        const session = await requireOfficialUploadSession()
        // 建云端客户端执行删除
        const client = createSessionCloudClient()
        // 按类型调用对应云端删除接口
        const deleted =
          itemType === 'mcp' ? await client.deleteOfficialMcp(itemId) : await client.deleteOfficialSkill(itemId)
        // 组装给渲染层的提示，说明同步清空的订阅数量
        const suffix = deleted.cancelled_subscriptions > 0 ? `，并同步清空 ${deleted.cancelled_subscriptions} 条用户订阅` : ''
        // 返回成功结果
        return {
          ok: true,
          message: `已从官方市场删除「${deleted.name}」${suffix}`,
          itemId: deleted.item_id,
          name: deleted.name,
          cancelledSubscriptions: deleted.cancelled_subscriptions
        }
      } catch (error) {
        // 统一转可读错误
        return { ok: false, message: error instanceof Error ? error.message : '删除官方市场条目失败' }
      }
    }
  )

  // 阶段 25：列出当前登录用户自己的市场订阅（含待审批与历史记录）
  ipcMain.handle('market:mySubscriptions', async (): Promise<MarketSubscriptionListResult> => {
    // 登录校验
    if (!currentScope()) return { ok: false, message: '请先登录后再查看订阅', subscriptions: [] }
    try {
      // 调云端我的订阅接口
      const client = await requireCloudClient()
      const rows = await client.myMarketSubscriptions()
      // 转 camelCase 返回
      return { ok: true, message: '', subscriptions: rows.map(toMarketSubscriptionView) }
    } catch (error) {
      // 可读错误
      return { ok: false, message: error instanceof Error ? error.message : '读取订阅失败', subscriptions: [] }
    }
  })

  // 阶段 25：申请订阅官方条目（免费直接生效，按时间/按次待平台管理员审批）
  ipcMain.handle(
    'market:requestSubscription',
    async (_event, payload: { itemType?: unknown; itemId?: unknown }): Promise<MarketSubscriptionActionResult> => {
      // 登录校验
      if (!currentScope()) return { ok: false, message: '请先登录后再订阅' }
      try {
        // 校验参数
        const itemType = payload?.itemType === 'skill' ? 'skill' : payload?.itemType === 'mcp' ? 'mcp' : null
        const itemId = typeof payload?.itemId === 'string' ? payload.itemId.trim() : ''
        if (!itemType || !itemId) return { ok: false, message: '订阅参数不完整' }
        // 调云端申请订阅
        const client = await requireCloudClient()
        const row = await client.requestMarketSubscription(itemType, itemId)
        const view = toMarketSubscriptionView(row)
        // 免费直接生效 / 其他进入待审批
        return {
          ok: true,
          message: view.status === 'active' ? '已订阅，可直接使用' : '订阅申请已提交，等待平台管理员审批',
          subscription: view
        }
      } catch (error) {
        // 可读错误
        return { ok: false, message: error instanceof Error ? error.message : '申请订阅失败' }
      }
    }
  )

  // 阶段 25：用户取消本人待审批的订阅申请
  ipcMain.handle(
    'market:cancelSubscription',
    async (_event, payload: { id?: unknown }): Promise<MarketSubscriptionActionResult> => {
      // 登录校验
      if (!currentScope()) return { ok: false, message: '请先登录后再操作' }
      try {
        // 校验 ID
        const id = typeof payload?.id === 'string' ? payload.id.trim() : ''
        if (!id) return { ok: false, message: '缺少订阅记录 ID' }
        // 调云端取消
        const client = await requireCloudClient()
        const row = await client.cancelMarketSubscription(id)
        return { ok: true, message: '已取消订阅申请', subscription: toMarketSubscriptionView(row) }
      } catch (error) {
        // 可读错误
        return { ok: false, message: error instanceof Error ? error.message : '取消订阅失败' }
      }
    }
  )

  // 阶段 25：平台管理员列出全部待审批订阅
  ipcMain.handle('market:pendingSubscriptions', async (): Promise<MarketSubscriptionListResult> => {
    // 登录校验
    if (!currentScope()) return { ok: false, message: '请先登录后再操作', subscriptions: [] }
    try {
      // 本地先检查平台审批权限点，云端接口仍会强校验
      const session = await ensureValidSession()
      if (!session || !(session.permissions || []).includes('platform.market.approve')) {
        return { ok: false, message: '只有平台管理员可以审批市场订阅', subscriptions: [] }
      }
      // 拉取待审批列表
      const client = await requireCloudClient()
      const rows = await client.listPendingMarketSubscriptions()
      return { ok: true, message: '', subscriptions: rows.map(toMarketSubscriptionView) }
    } catch (error) {
      // 可读错误
      return { ok: false, message: error instanceof Error ? error.message : '读取待审批订阅失败', subscriptions: [] }
    }
  })

  // 阶段 25：平台管理员审批订阅申请（通过 / 驳回）
  ipcMain.handle(
    'market:reviewSubscription',
    async (
      _event,
      payload: { id?: unknown; action?: unknown; note?: unknown }
    ): Promise<MarketSubscriptionActionResult> => {
      // 登录校验
      if (!currentScope()) return { ok: false, message: '请先登录后再操作' }
      try {
        // 本地平台审批权限校验
        const session = await ensureValidSession()
        if (!session || !(session.permissions || []).includes('platform.market.approve')) {
          return { ok: false, message: '只有平台管理员可以审批市场订阅' }
        }
        // 参数校验
        const id = typeof payload?.id === 'string' ? payload.id.trim() : ''
        const action = payload?.action === 'approve' || payload?.action === 'reject' ? payload.action : null
        const note = typeof payload?.note === 'string' ? payload.note : ''
        if (!id || !action) return { ok: false, message: '审批参数不完整' }
        if (action === 'reject' && !note.trim()) return { ok: false, message: '驳回必须填写原因' }
        // 调云端审批
        const client = await requireCloudClient()
        const row = await client.reviewMarketSubscription(id, action, note)
        return {
          ok: true,
          message: action === 'approve' ? '已通过订阅申请' : '已驳回订阅申请',
          subscription: toMarketSubscriptionView(row)
        }
      } catch (error) {
        // 可读错误
        return { ok: false, message: error instanceof Error ? error.message : '审批订阅失败' }
      }
    }
  )
}