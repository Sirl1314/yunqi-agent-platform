/**
 * 主窗口底色与渲染层主题同步：
 * 1. Windows 上拖动窗口边框调整大小时，尚未完成重绘的区域会露出 BrowserWindow.backgroundColor，
 *    必须与渲染层 --chrome-bg 保持一致，避免深色模式拖动边框出现大片白屏。
 * 2. 阶段 79：渲染层切主题时同步 nativeTheme.themeSource，让 Windows 原生标题栏、右键菜单、滚动条
 *    跟随应用内主题一起变深/变浅，而不是只认系统主题。
 */
import type { BrowserWindow } from 'electron'
import { nativeTheme } from 'electron'

// 浅色主题窗口底色，必须与 renderer/styles/main.css 的浅色 --chrome-bg 一致
export const WINDOW_BACKGROUND_LIGHT = '#f4f4f2'
// 深色主题窗口底色，必须与 renderer/styles/main.css 的深色 --chrome-bg 一致
export const WINDOW_BACKGROUND_DARK = '#0d0d0d'

/** 渲染层主题模式，与 renderer composables/useTheme.ts 的 ThemeMode 保持一致 */
export type WindowThemeMode = 'light' | 'dark' | 'system'

/** 校验外部传入的主题模式：只接受约定的三种字符串，非法值返回 null 交由调用方按 dark 推断。 */
export function parseWindowThemeMode(value: unknown): WindowThemeMode | null {
  // 白名单判断，避免把任意字符串直接赋给 nativeTheme.themeSource
  return value === 'light' || value === 'dark' || value === 'system' ? value : null
}

/** 主窗口创建时的首帧背景色：先跟随系统深浅色，渲染层加载后会立即同步用户实际保存的主题。 */
export function initialWindowBackgroundColor(): string {
  // 系统深色时用深色底，避免深色系统启动时首帧闪白
  return nativeTheme.shouldUseDarkColors ? WINDOW_BACKGROUND_DARK : WINDOW_BACKGROUND_LIGHT
}

/** 根据渲染层当前主题同步窗口底色与原生主题（窗口已销毁时安全忽略窗口属性）。 */
export function applyWindowTheme(win: BrowserWindow | null, dark: boolean, mode?: WindowThemeMode | null): void {
  // 同步原生主题：影响 Windows 原生标题栏、右键菜单、滚动条；mode 缺省（旧调用方）时按 dark 推断，保证兼容
  nativeTheme.themeSource = mode ?? (dark ? 'dark' : 'light')
  // 窗口不存在或已销毁时只更新全局原生主题，不再操作窗口属性
  if (!win || win.isDestroyed()) return
  // setBackgroundColor 会同时更新窗口绘制底色，调整大小时未重绘区域即使用该颜色
  win.setBackgroundColor(dark ? WINDOW_BACKGROUND_DARK : WINDOW_BACKGROUND_LIGHT)
}