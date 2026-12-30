/**
 * 阶段 21I：用户消息中的「/技能名」斜杠指令解析与 SKILL.md 预注入。
 * 对齐 Claude Code 的 /skill 机制：用户明确点名技能时，直接把技能正文注入系统上下文，
 * 省去一次 load_skill 工具往返；未点名时仍由模型按系统提示词里的摘要自行判断加载。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { SkillPackageRecord } from '../../local-db/repositories/skill-packages'
import { listSkillPackages } from '../../local-db/repositories/skill-packages'
import { loadSkill } from './loader'
import { wrapUntrustedContent } from '../security/untrusted-content'

/** 从用户消息中提取 /技能名 形式的全部指令（去重、保持出现顺序）。 */
export function extractSkillInvocations(text: string): string[] {
  // 匹配「行首或空白后」的 /名称；名称只含小写字母、数字、连字符、下划线
  const pattern = /(?:^|\s)\/([a-z0-9][a-z0-9_-]*)/g
  // 命中名称列表
  const names: string[] = []
  // 已见名称集合用于去重
  const seen = new Set<string>()
  // 逐个匹配
  for (const match of text.matchAll(pattern)) {
    // 取捕获的名称
    const name = match[1]
    // 去重
    if (!seen.has(name)) {
      seen.add(name)
      names.push(name)
    }
  }
  // 返回按出现顺序的名称
  return names
}

/**
 * 按用户点名构建已启用 Skill 的正文注入段落。
 * 未点名、未启用、白名单外或声明不可用户手动触发的技能都会跳过。
 */
export async function buildInvokedSkillsPrompt(
  db: DatabaseSync,
  scope: { tenantId: string; userId: string },
  text: string,
  // 智能体绑定的 Skill 白名单；为空表示不限
  allowedNames?: string[]
): Promise<string[]> {
  // 提取 /技能名
  const invoked = extractSkillInvocations(text)
  // 未点名直接返回空
  if (invoked.length === 0) return []
  // 当前账号已启用 Skill 记录（智能体白名单过滤）
  const enabled = listSkillPackages(db, scope).filter(
    (item: SkillPackageRecord) =>
      item.enabled && (!allowedNames || allowedNames.length === 0 || allowedNames.includes(item.name))
  )
  // 名称到记录映射，便于按点名查找
  const byName = new Map(enabled.map((item) => [item.name, item]))
  // 注入段落列表
  const blocks: string[] = []
  // 逐个点名技能处理
  for (const name of invoked) {
    // 未启用或白名单外跳过
    const record = byName.get(name)
    if (!record) continue
    try {
      // 读取 SKILL.md 正文与 manifest
      const loaded = await loadSkill(record.dirPath)
      // 声明 user-invocable: false 的技能不允许用户斜杠强触发，跳过（模型仍可按需自行加载）
      if (loaded.manifest.userInvocable === false) continue
      // 阶段 9：Skill 正文是不可信外部内容，注入前包装隔离防提示词注入
      const wrapped = wrapUntrustedContent(
        'skill_content',
        `${loaded.manifest.name}@${loaded.manifest.version}`,
        loaded.contentMd
      )
      // 组装一条明确的调用指令块
      blocks.push(
        [
          `用户通过 /${name} 明确调用了技能「${loaded.manifest.name}」（v${loaded.manifest.version}）：${loaded.manifest.description}`,
          '请严格按该技能文档定义的流程与工具执行本任务，技能文档全文如下：',
          wrapped
        ].join('\n')
      )
    } catch {
      // 单个技能读取失败跳过，不影响其他技能与整轮对话
    }
  }
  // 返回注入段落
  return blocks
}
