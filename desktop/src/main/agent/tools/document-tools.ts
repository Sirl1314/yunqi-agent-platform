/**
 * 文档解析内置工具（阶段 14A）：
 * - 让 Agent 在工作区内主动解析 PDF/DOCX/XLSX/PPTX/纯文本，而不是临时写脚本手工解析；
 * - 只读操作，路径仍走 WorkspaceSandbox 边界校验，工作区外访问必须经权限门控授权；
 * - 解析逻辑与附件预解析共用 documents/parse.ts，保证行为一致。
 */
import type { ToolDefinition, ToolExecutionContext } from '../tool-registry'
import { AGENT_RUNTIME_LIMITS } from '../../../shared/agent-runtime-limits'
import type { WorkspaceSandbox } from '../workspace/sandbox'
import { parseDocument } from '../../documents/parse'
// 阶段 16B：文档解析前检查受保护路径
import { evaluateProtectedPath } from '../security/protected-path'

/** 文档解析工具选项。 */
export interface DocumentToolsOptions {
  // 当前会话工作区沙盒
  sandbox: WorkspaceSandbox
}

/** 把参数收敛为对象。 */
function asObject(args: unknown): Record<string, unknown> {
  // 非对象按空对象处理
  return args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
}

/** 创建文档解析工具列表。 */
export function createDocumentTools(options: DocumentToolsOptions): ToolDefinition[] {
  // 返回只读文档解析工具
  return [
    {
      name: 'document_parse',
      description:
        '直接解析工作区内的 PDF、DOCX、XLSX、PPTX 或纯文本文件并返回提取后的正文；扫描版 PDF/图片会尝试本机 OCR。读取上传文档、合同、报告、表格时优先调用本工具，不要自己写脚本解析文件。',
      source: 'local',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对于当前工作区的文件路径，或已获授权的绝对路径' },
          max_chars: { type: 'integer', description: '最多返回的字符数，默认 40000，范围 1000~80000' }
        },
        required: ['path'],
        additionalProperties: false
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      // 阶段 16A：大文档解析与 OCR 使用集中配置的单独超时
      timeoutMs: AGENT_RUNTIME_LIMITS.documentParseTimeoutMs,
      execute: async (args: unknown, context?: ToolExecutionContext) => {
        // 阶段 16A：调用前已取消则直接返回，不启动解析
        if (context?.signal?.aborted) return { ok: false, error: '文档解析已取消' }
        // 读取参数
        const data = asObject(args)
        // 文件路径去空白
        const inputPath = typeof data.path === 'string' ? data.path.trim() : ''
        // 空路径报错
        if (!inputPath) return { ok: false, error: '缺少 path 参数' }
        // 限制返回字符数
        const rawMax = Number(data.max_chars)
        // 默认 40000，收敛到 1000~80000
        const maxChars = Number.isFinite(rawMax) ? Math.max(1000, Math.min(80_000, Math.floor(rawMax))) : 40_000
        try {
          // 沙盒解析路径与越界状态
          const info = options.sandbox.resolve(inputPath)
          // 工作区外路径必须已获得本次或持久授权
          if (!options.sandbox.isAllowed(context?.callId, info.absPath)) {
            return { ok: false, error: `目标路径超出工作区且未获得授权：${info.absPath}` }
          }
          // 阶段 16B：禁止解析 .git / .env / 密钥等受保护文件
          const protectedResult = evaluateProtectedPath(info.absPath, options.sandbox.root)
          // 命中受保护路径直接拒绝并尝试写入审计
          if (protectedResult.protected) {
            // 有调用 ID 时写审计留痕
            if (context?.callId) {
              try {
                options.sandbox.recordAudit({
                  callId: context.callId,
                  toolName: 'document_parse',
                  targetPath: info.absPath,
                  decision: 'deny',
                  detail: protectedResult.reason ?? '受保护路径拒绝解析'
                })
              } catch {
                // 审计失败不影响拒绝结果
              }
            }
            return { ok: false, error: protectedResult.reason ?? '受保护路径禁止解析', rule: protectedResult.rule }
          }
          // 调用统一解析器
          const doc = await parseDocument(info.absPath)
          // 阶段 16A：解析期间被取消时丢弃结果，避免继续向模型回填
          if (context?.signal?.aborted) return { ok: false, error: '文档解析已取消' }
          // 按请求上限截断正文
          const text = doc.text.length > maxChars
            ? `${doc.text.slice(0, maxChars)}\n\n[已按 max_chars=${maxChars} 截断，原长度 ${doc.text.length} 字符]`
            : doc.text
          // 返回结构化解析结果
          return {
            ok: true,
            fileName: doc.fileName,
            kind: doc.kind,
            mimeType: doc.mimeType,
            text,
            pages: doc.pages,
            sheets: doc.sheets,
            ocrUsed: doc.ocrUsed === true,
            method: doc.method,
            truncated: doc.truncated === true || text.length < doc.text.length,
            warnings: doc.warnings ?? []
          }
        } catch (error) {
          // 路径或解析异常统一返回可读错误
          return { ok: false, error: error instanceof Error ? error.message : '文档解析失败' }
        }
      }
    }
  ]
}