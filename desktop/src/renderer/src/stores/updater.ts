/**
 * 阶段 30：桌面端更新状态仓库（渲染层单一事实来源）。
 * 主进程通过 updater:state 推送状态快照，设置-关于页与全局通知共用这一份数据，
 * 禁止在界面里自己再发检查请求或写死版本号。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { UpdaterInstallResult, UpdaterState } from '@shared/updater'
import { desktopApi } from '../api'
import { useNoticesStore } from './notices'

/** 桌面端更新状态仓库。 */
export const useUpdaterStore = defineStore('updater', () => {
  // 当前更新状态快照，null 表示尚未从主进程读取
  const state = ref<UpdaterState | null>(null)
  // 是否正在等待手动检查请求返回（防止按钮连点）
  const checking = ref(false)
  // 是否正在执行「立即重启更新」（防止重复触发）
  const installing = ref(false)
  // 已经通过全局通知提醒过的新版本号，同一版本只提醒一次
  let notifiedVersion = ''
  // 主进程状态推送的取消订阅函数，避免重复注册监听
  let disposeListener: (() => void) | null = null

  /** 接收一份状态快照并写入仓库，必要时弹出全局通知。 */
  function apply(next: UpdaterState): void {
    // 更新仓库状态
    state.value = next
    // 后台静默下载完成时提醒用户一次（设置页之外也能看到）
    if (next.phase === 'downloaded' && next.latestVersion && next.latestVersion !== notifiedVersion) {
      // 记录已提醒版本
      notifiedVersion = next.latestVersion
      // 推送全局信息通知
      useNoticesStore().info(
        `新版本 v${next.latestVersion} 已下载，退出应用时自动安装，也可在「设置 → 关于」中立即重启更新`
      )
    }
  }

  /** 启动时调用：先订阅推送，再拉取一次当前快照（幂等）。 */
  async function init(): Promise<void> {
    // 只订阅一次主进程推送
    if (!disposeListener) {
      disposeListener = desktopApi.updater.onState((next) => apply(next))
    }
    try {
      // 拉取当前状态快照作为初始值
      apply(await desktopApi.updater.getState())
    } catch {
      // 拉取失败保留空状态，界面按「正在读取更新状态」展示
    }
  }

  /** 手动检查更新：调用主进程检查接口并把最新状态写入仓库。 */
  async function check(): Promise<void> {
    // 上一次检查还没返回时忽略连点
    if (checking.value) return
    // 标记请求进行中
    checking.value = true
    try {
      // 调主进程检查更新（发现新版本会自动下载）
      apply(await desktopApi.updater.check())
    } catch (error) {
      // 异常统一走全局错误提示
      useNoticesStore().error(error, '检查更新失败')
    } finally {
      // 无论成功失败都恢复按钮可用
      checking.value = false
    }
  }

  /** 打开或关闭后台自动检查更新。 */
  async function setAutoCheck(enabled: boolean): Promise<void> {
    try {
      // 调主进程写入偏好并返回最新状态
      apply(await desktopApi.updater.setAutoCheck(enabled))
    } catch (error) {
      // 异常统一走全局错误提示
      useNoticesStore().error(error, '保存自动检查设置失败')
    }
  }

  /** 立即重启并安装已下载的新版本，返回主进程的执行结果。 */
  async function quitAndInstall(): Promise<UpdaterInstallResult> {
    // 正在重启时忽略重复点击
    if (installing.value) return { ok: false, reason: 'not-ready', message: '正在准备重启，请稍候' }
    // 标记重启流程进行中
    installing.value = true
    try {
      // 调主进程执行重启安装（有任务在跑时会返回 busy）
      return await desktopApi.updater.quitAndInstall()
    } finally {
      // 重启未发生时恢复按钮可用
      installing.value = false
    }
  }

  /** 根组件卸载时取消主进程状态订阅。 */
  function dispose(): void {
    // 释放监听
    if (disposeListener) disposeListener()
    // 清空引用
    disposeListener = null
  }

  // 暴露给组件与页面使用
  return { state, checking, installing, init, check, setAutoCheck, quitAndInstall, dispose }
})