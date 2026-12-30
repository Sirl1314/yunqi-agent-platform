/**
 * 阶段 21T：平台云端网关试用 Token 额度仓库（单一事实来源）。
 * 模型选择器云端组、侧栏余额、管理员页共用同一份 summary 与刷新入口，
 * 底层统一调用 usage:summary → 云端 /usage/balance，避免各处独立请求或显示过期数据。
 */
import { ref, watch } from 'vue'
import { defineStore } from 'pinia'
import type { PlatformUsageSummary } from '@shared/models'
import { useAuthStore } from './auth'

/** 额度缓存有效期（毫秒）：10 秒内重复读取直接复用，避免选择器反复展开打爆 IPC。 */
const QUOTA_CACHE_TTL_MS = 10_000

export const usePlatformQuotaStore = defineStore('platformQuota', () => {
  // 认证仓库：登录账号或租户切换时清空额度并重新拉取，避免串号展示上一个账号的余额
  const auth = useAuthStore()
  // 最近一次成功或失败的平台额度汇总；null 表示尚未拉取
  const summary = ref<PlatformUsageSummary | null>(null)
  // 是否正在查询额度（用于加载中文案）
  const loading = ref(false)
  // 最近一次查询错误提示（summary.ok=false 时也会写入）
  const error = ref('')
  // 最近一次拉取时间戳（毫秒），用于短 TTL 缓存
  const updatedAt = ref(0)
  // 请求序号：账号切换或 reset 时自增，旧账号晚到的响应不会覆盖新账号数据
  let requestSeq = 0
  // 当前进行中的请求，多个组件同时刷新时复用同一个 Promise
  let inflight: Promise<PlatformUsageSummary | null> | null = null

  /** 清空额度状态；账号切换或退出登录时调用，并让旧请求结果失效。 */
  function reset(): void {
    // 自增请求序号，让在途旧请求的结果被丢弃
    requestSeq += 1
    // 清空上次账号的汇总，不展示过期余额
    summary.value = null
    // 复位加载状态
    loading.value = false
    // 清空错误提示
    error.value = ''
    // 清空拉取时间
    updatedAt.value = 0
    // 丢弃在途请求引用（旧请求结束时也不会回写）
    inflight = null
  }

  /**
   * 刷新平台额度汇总。
   * force=false 时命中 10 秒缓存直接返回；force=true 强制请求云端（仍会合并并发请求）。
   */
  async function refresh(force = false): Promise<PlatformUsageSummary | null> {
    // 未登录不查询云端，清空旧数据并返回
    if (!auth.userId) {
      // 清理上一个登录态的数据
      reset()
      // 未登录没有可返回的额度
      return null
    }
    // 非强制刷新且缓存仍新鲜时直接复用
    if (!force && summary.value && Date.now() - updatedAt.value < QUOTA_CACHE_TTL_MS) {
      // 返回缓存汇总
      return summary.value
    }
    // 已有同账号请求在途时复用它，避免选择器/侧栏/管理页同时发起多次 IPC
    if (inflight) return inflight
    // 记录本次请求所属账号序号
    const seq = requestSeq
    // 标记加载中
    loading.value = true
    // 创建本次请求 Promise
    const task = (async (): Promise<PlatformUsageSummary | null> => {
      // 调用用量汇总 IPC（主进程鉴权后查询云端 /usage/balance）
      try {
        // 等待主进程返回汇总
        const result = await window.api.usage.summary()
        // 请求期间账号已切换或已 reset 时丢弃旧响应
        if (seq !== requestSeq) return null
        // 规整返回值，防止 undefined 破坏展示逻辑
        const normalized: PlatformUsageSummary = result && typeof result === 'object'
          ? result
          : { ok: false, message: '查询额度失败' }
        // 保存汇总，由各展示位置共用
        summary.value = normalized
        // 成功或失败都记录时间，失败后 10 秒内不反复重试打爆接口
        updatedAt.value = Date.now()
        // 记录错误提示，成功时清空
        error.value = normalized.ok ? '' : normalized.message || '查询额度失败'
        // 返回本次汇总
        return normalized
      } catch (err) {
        // 请求期间账号已切换时同样丢弃
        if (seq !== requestSeq) return null
        // 把异常转成可读错误
        const message = err instanceof Error ? err.message : '查询额度失败'
        // 构造失败汇总，让展示层统一降级为「暂不可用」
        const failed: PlatformUsageSummary = { ok: false, message }
        // 保存失败汇总
        summary.value = failed
        // 记录失败时间
        updatedAt.value = Date.now()
        // 保存错误提示
        error.value = message
        // 返回失败汇总
        return failed
      } finally {
        // 仅当前账号请求负责收尾，避免旧请求把新请求的 loading 提前关掉
        if (seq === requestSeq) {
          // 关闭加载状态
          loading.value = false
          // 清空在途引用
          inflight = null
        }
      }
    })()
    // 记录在途请求供后续并发调用复用
    inflight = task
    // 返回本次请求结果
    return task
  }

  // 监听账号与租户变化：换号/切租户时清空旧额度并立即拉取新账号的额度
  watch(
    () => `${auth.userId ?? ''}:${auth.tenantId ?? ''}`,
    (scopeKey, previousScopeKey) => {
      // 首次初始化或账号/租户未真正变化时不重复处理
      if (scopeKey === previousScopeKey) return
      // 清空旧账号状态
      reset()
      // 当前已登录时异步拉取，不阻塞界面
      if (auth.userId) void refresh(true)
    },
    { immediate: true }
  )

  return {
    summary,
    loading,
    error,
    updatedAt,
    refresh,
    reset
  }
})