/**
 * 阶段 28：桌面端统一邮箱格式规则（单一事实来源）。
 * 与云端 app/core/email.py 的 validate_email_format 保持一致（长度、本地部分字符集、
 * 域名标签、顶级域名），登录、找回密码、组织管理建号等界面统一从这里取校验函数与提示文案，
 * 禁止在页面里各写一份宽松正则。
 */

/** 邮箱地址最大总长度（RFC 5321 上限 254）。 */
export const EMAIL_MAX_LENGTH = 254

/** 邮箱 @ 前本地部分最大长度（RFC 5321 上限 64）。 */
export const EMAIL_LOCAL_PART_MAX_LENGTH = 64

/** 邮箱格式错误统一提示文案。 */
export const INVALID_EMAIL_MESSAGE = '请输入正确的邮箱地址'

/** 本地部分允许的字符（RFC 5322 dot-atom 常用字符集，禁止首尾点与连续点）。 */
const LOCAL_PART_PATTERN = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/

/** 域名单个标签：字母数字开头结尾，中间可含连字符，总长 1-63。 */
const DOMAIN_LABEL_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/

/** 顶级域名：至少 2 位纯字母，排除纯数字或 IP 写法。 */
const TLD_PATTERN = /^[A-Za-z]{2,63}$/

/** 邮箱规范化：去首尾空格并统一小写，与云端存储口径一致。 */
export function normalizeEmail(value: string): string {
  // 去空格并转小写后返回
  return value.trim().toLowerCase()
}

/** 判断是否为合法邮箱格式（与云端 validate_email_format 规则一一对应）。 */
export function isValidEmail(value: string): boolean {
  // 规范化后再校验
  const email = normalizeEmail(value)
  // 总长度不能超过 RFC 5321 上限
  if (email.length > EMAIL_MAX_LENGTH) return false
  // 必须恰好包含一个 @
  if (email.split('@').length !== 2) return false
  // 拆分本地部分与域名部分
  const [local, domain] = email.split('@')
  // 本地部分非空且不超过 64 位
  if (!local || local.length > EMAIL_LOCAL_PART_MAX_LENGTH) return false
  // 本地部分字符集与点号规则必须合法
  if (!LOCAL_PART_PATTERN.test(local)) return false
  // 域名非空且总长度不超过 253 位
  if (!domain || domain.length > 253) return false
  // 域名按点号拆成各级标签
  const labels = domain.split('.')
  // 至少要有「主域名 + 顶级域名」两级，且不能有空标签（排除连续点）
  if (labels.length < 2 || labels.some((label) => !DOMAIN_LABEL_PATTERN.test(label))) return false
  // 顶级域名必须为至少 2 位字母
  return TLD_PATTERN.test(labels[labels.length - 1])
}