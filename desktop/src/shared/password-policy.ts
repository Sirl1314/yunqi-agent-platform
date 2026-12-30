/**
 * 阶段 28：桌面端统一密码规则（单一事实来源）。
 * 与云端 app/core/config.py 的 password_min_length 保持一致（均为 8 位）；
 * 所有设置密码的界面（登录页找回密码、设置页修改密码、组织管理初始密码）统一从这里取长度与文案，
 * 禁止在各组件里写死「6 位」「8 位」等魔法数字。
 */

/** 密码最小长度：与云端 settings.password_min_length 保持一致。 */
export const PASSWORD_MIN_LENGTH = 8

/** 密码长度提示文案：例如「至少 8 位」，供输入框 placeholder 与校验提示复用。 */
export const PASSWORD_MIN_LENGTH_TEXT = `至少 ${PASSWORD_MIN_LENGTH} 位`

/** 判断密码长度是否达到最小长度要求。 */
export function isPasswordLongEnough(value: string): boolean {
  // 按字符数比较，达到最小值返回 true
  return value.length >= PASSWORD_MIN_LENGTH
}

/** 生成密码过短的统一中文提示，label 用于区分「密码」「新密码」「初始密码」等场景。 */
export function passwordTooShortMessage(label = '密码'): string {
  // 拼接统一格式的中文提示，避免每个页面各写一份文案
  return `${label}至少 ${PASSWORD_MIN_LENGTH} 位`
}