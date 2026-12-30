import { defineStore } from 'pinia'
import { ref } from 'vue'

// 设置弹窗的全局开关：聊天页「管理模型」、侧栏齿轮、账号菜单都能打开它，且可指定初始分类
export const useSettingsStore = defineStore('settings', () => {
  // 弹窗是否打开
  const open = ref(false)
  // 打开时落在哪个分类，默认个人资料
  const initialTab = ref('profile')

  // 打开设置弹窗，tab 指定初始分类（例如模型、外观）
  function openAt(tab: string): void {
    initialTab.value = tab
    open.value = true
  }

  // 关闭弹窗
  function close(): void {
    open.value = false
  }

  return { open, initialTab, openAt, close }
})
