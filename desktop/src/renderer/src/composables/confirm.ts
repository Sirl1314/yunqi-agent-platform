/**
 * 全局自定义确认弹窗状态：替代会显示应用名且样式割裂的原生 window.confirm。
 * 任意组件/仓库调用 askConfirm(options) 返回 Promise<boolean>，由挂载在 App.vue 的 ConfirmDialog 统一渲染。
 */
import { reactive } from 'vue'

/** 确认弹窗配置项。 */
export interface ConfirmOptions {
  /** 标题，例如「确定删除对话?」 */
  title: string
  /** 补充说明文字 */
  message?: string
  /** 确认按钮文案，默认「删除」 */
  confirmText?: string
  /** 取消按钮文案，默认「取消」 */
  cancelText?: string
  /** 是否危险操作（红色确认按钮 + 橙色警示图标），默认 true */
  danger?: boolean
}

/** 当前弹窗状态。 */
export const confirmState = reactive({
  // 是否显示
  open: false,
  // 当前配置
  options: {
    title: '',
    message: '',
    confirmText: '删除',
    cancelText: '取消',
    danger: true
  } as ConfirmOptions,
  // 等待中的 Promise 决议函数
  resolver: null as ((value: boolean) => void) | null
})

/** 打开确认弹窗并等待用户选择。 */
export function askConfirm(options: ConfirmOptions): Promise<boolean> {
  // 已有未决弹窗时先按取消结束，避免 Promise 悬挂
  if (confirmState.resolver) {
    // 先取出旧决议函数
    const oldResolver = confirmState.resolver
    // 清空引用
    confirmState.resolver = null
    // 旧弹窗按取消处理
    oldResolver(false)
  }
  // 写入配置（补齐默认文案）
  confirmState.options = {
    title: options.title,
    message: options.message ?? '',
    confirmText: options.confirmText ?? '删除',
    cancelText: options.cancelText ?? '取消',
    danger: options.danger !== false
  }
  // 显示弹窗
  confirmState.open = true
  // 返回等待结果的 Promise
  return new Promise<boolean>((resolve) => {
    // 登记决议函数
    confirmState.resolver = resolve
  })
}

/** 结束当前弹窗并回传用户选择（确认/取消）。 */
export function resolveConfirm(value: boolean): void {
  // 取出决议函数
  const resolver = confirmState.resolver
  // 清空引用，避免重复决议
  confirmState.resolver = null
  // 关闭弹窗
  confirmState.open = false
  // 回传结果
  resolver?.(value)
}