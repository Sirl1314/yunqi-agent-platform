/**
 * 阶段 23：右侧停靠工作台 UI 仓库（浏览器 / 产物）。
 * 阶段 32：新增「对话摘要」页签（overview）。
 * - 全局唯一数据源：AppLayout 顶栏入口、ChatView 产物弹窗“在侧边栏打开”共用同一份状态；
 * - 只保存 UI 开关、当前页签与产物聚焦请求，不重复缓存业务数据。
 */
import { defineStore } from 'pinia'

/** 工作台页签类型（阶段 32 新增 'overview' 对话摘要页）。 */
export type WorkbenchTab = 'browser' | 'artifacts' | 'overview'

/** 产物聚焦请求：非空时工作台自动切到产物页并选中该文件。 */
export interface WorkbenchArtifactFocus {
  // 目标会话 ID
  conversationId: string
  // 目标产物相对路径
  relativePath: string
  // 请求序号，保证连续打开同一文件也能触发刷新
  nonce: number
}

/** 右侧工作台仓库。 */
export const useWorkbenchStore = defineStore('workbench', {
  state: () => ({
    // 面板是否展开
    visible: false,
    // 当前页签：浏览器 / 产物
    tab: 'browser' as WorkbenchTab,
    // 是否临时铺满主内容区（全屏查看，不遮住左侧会话栏）
    maximized: false,
    // 最近一次产物聚焦请求
    artifactFocus: null as WorkbenchArtifactFocus | null
  }),
  actions: {
    /** 打开工作台并切换到指定页签。 */
    open(tab: WorkbenchTab = 'browser'): void {
      // 记录页签
      this.tab = tab
      // 展开面板
      this.visible = true
    },
    /** 关闭工作台并退出全屏状态。 */
    close(): void {
      // 收起面板
      this.visible = false
      // 取消铺满，避免下次打开时意外全屏
      this.maximized = false
    },
    /** 切换工作台展开/收起；收起时保留当前页签。 */
    toggle(tab?: WorkbenchTab): void {
      // 指定页签时先切换过去
      if (tab) this.tab = tab
      // 已展开且未指定其他页签则收起
      if (this.visible && !tab) {
        // 收起并复位全屏
        this.close()
        return
      }
      // 已展开且指定了页签：只切页签不收起
      if (this.visible) {
        // 保持展开
        this.visible = true
        // 退出全屏回到分栏，方便看到新打开的产物
        this.maximized = false
        return
      }
      // 未展开则打开到当前/指定页签
      this.open(this.tab)
    },
    /** 在侧边栏中打开并选中某个会话产物。 */
    focusArtifact(conversationId: string, relativePath: string): void {
      // 切到产物页并展开
      this.tab = 'artifacts'
      // 展开面板
      this.visible = true
      // 退出全屏，保留聊天与产物对照
      this.maximized = false
      // 写入聚焦请求（nonce 递增触发监听）
      this.artifactFocus = {
        conversationId,
        relativePath,
        nonce: Date.now() + Math.random()
      }
    }
  }
})