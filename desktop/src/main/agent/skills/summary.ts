import type { LoadedSkill } from './loader'

/**
 * Skill 摘要，注入系统提示词。
 * 全文由 load_skill 工具按需读取。
 */
export function buildSkillSummary(skill: LoadedSkill): string {
  return `${skill.manifest.name}（${skill.manifest.slug}@${skill.manifest.version}）：${skill.manifest.description}`
}