import { ref, watch } from 'vue'

export type ThemeMode = 'light' | 'dark' | 'system'

const STORAGE_KEY = 'fang-agent-theme'

function readInitial(): ThemeMode {
  const saved = localStorage.getItem(STORAGE_KEY)
  if (saved === 'light' || saved === 'dark' || saved === 'system') return saved
  return 'light'
}

const mode = ref<ThemeMode>(readInitial())
const systemDark = ref(false)

function apply(): void {
  const dark = mode.value === 'dark' || (mode.value === 'system' && systemDark.value)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  // 阶段 79：把实际深浅色与完整主题模式同步给主进程，更新主窗口底色与原生主题（Windows 标题栏、右键菜单、滚动条跟随）
  try {
    // IPC 通道可能尚未注入（极早期或单测环境），用可选链兜底
    void window.api?.system?.setTheme({ dark, mode: mode.value })?.catch(() => {})
  } catch {
    // 同步失败不影响界面主题展示，仅影响拖动边框时的窗口底色与原生主题
  }
}

const mq = window.matchMedia('(prefers-color-scheme: dark)')
systemDark.value = mq.matches
mq.addEventListener('change', (e) => {
  systemDark.value = e.matches
  // 只有「跟随系统」模式才需要响应系统深浅色变化；显式浅色/深色时事件可能来自主进程同步 themeSource 后的回声，不重复应用
  if (mode.value === 'system') apply()
})

watch(mode, (value) => {
  localStorage.setItem(STORAGE_KEY, value)
  apply()
})

apply()

export function useTheme() {
  return {
    mode,
    isDark: () =>
      mode.value === 'dark' || (mode.value === 'system' && systemDark.value),
    setMode: (value: ThemeMode) => {
      mode.value = value
    }
  }
}