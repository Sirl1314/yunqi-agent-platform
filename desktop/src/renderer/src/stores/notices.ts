/**
 * 阶段 21A：全局通知队列（单一事实来源）。
 * - 渲染层所有全局提示（错误/警告/信息/成功）统一进这里，NoticeHost 只负责渲染；
 * - 去重、自动过期、条数上限等参数集中定义，禁止散落硬编码；
 * - 页面局部错误（如表单内联错误）不经过这里，避免双提示。
 */
import { defineStore } from 'pinia'
import { normalizeError, type NormalizedError } from '@shared/error-messages'

/** 通知级别：错误/警告/信息/成功。 */
export type NoticeLevel = 'error' | 'warn' | 'info' | 'success'

/** 单条通知。 */
export interface NoticeItem {
  /** 唯一 ID，用于过期移除与手动关闭。 */
  id: number
  /** 通知级别。 */
  level: NoticeLevel
  /** 用户可读文案。 */
  message: string
  /** 可选技术详情（hover / 展开可见）。 */
  detail?: string
  /** 创建时间戳（去重窗口计算用）。 */
  createdAt: number
  /** 相同消息的合并计数。 */
  count: number
}

/** 全局通知参数集中定义。 */
export const NOTICE_CONFIG = {
  /** 单条通知自动消失毫秒数。 */
  autoDismissMs: 6000,
  /** 同时最多展示条数（超出丢弃最旧）。 */
  maxItems: 5,
  /** 相同文案的去重窗口毫秒数（窗口内重复仅计数合并）。 */
  dedupeWindowMs: 30000
} as const

/** 自增 ID 起始值。 */
let nextId = 1

/** 全局通知仓库。 */
export const useNoticesStore = defineStore('notices', {
  state: () => ({
    /** 当前展示的通知队列（按创建时间升序）。 */
    items: [] as NoticeItem[]
  }),
  actions: {
    /**
     * 追加一条通知；同文案在去重窗口内仅合并计数，不新增条目。
     * @param level 通知级别
     * @param message 用户文案
     * @param detail 技术详情
     */
    push(level: NoticeLevel, message: string, detail?: string) {
      const now = Date.now()
      const trimmed = message.trim() || '操作失败，请稍后重试'
      // 去重窗口内同级别同文案：合并计数并重置创建时间
      const duplicate = this.items.find(
        (item) => item.level === level && item.message === trimmed && now - item.createdAt < NOTICE_CONFIG.dedupeWindowMs
      )
      if (duplicate) {
        duplicate.count += 1
        duplicate.createdAt = now
        return
      }
      this.items.push({ id: nextId++, level, message: trimmed, detail, createdAt: now, count: 1 })
      // 超出条数上限丢最旧
      if (this.items.length > NOTICE_CONFIG.maxItems) {
        this.items.shift()
      }
    },
    /** 追加错误通知（异常对象自动归一化文案）。 */
    error(err: unknown, fallback?: string) {
      const normalized = normalizeError(err, fallback)
      this.push('error', normalized.message, normalized.detail)
    },
    /** 追加警告通知。 */
    warn(message: string) {
      this.push('warn', message)
    },
    /** 追加信息通知。 */
    info(message: string) {
      this.push('info', message)
    },
    /** 追加成功通知。 */
    success(message: string) {
      this.push('success', message)
    },
    /** 手动关闭某条通知。 */
    dismiss(id: number) {
      this.items = this.items.filter((item) => item.id !== id)
    },
    /** 按 ID 定时过期移除（NoticeHost 定时器调用）。 */
    expire(id: number) {
      const item = this.items.find((entry) => entry.id === id)
      if (item && Date.now() - item.createdAt >= NOTICE_CONFIG.autoDismissMs) {
        this.dismiss(id)
      }
    }
  }
})
