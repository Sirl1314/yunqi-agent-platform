import { createApp } from 'vue'
import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import 'element-plus/dist/index.css'
import App from './App.vue'
import router from './router'
import './composables/useTheme'
import './styles/main.css'
import './styles/ui-kit.css'
import { useNoticesStore } from './stores/notices'

/** 阶段 70：渲染层异常上报入口——把界面错误经 preload 发给主进程，统一脱敏后写入本地日志文件。 */
function reportRendererError(message: string, extra: Record<string, unknown>): void {
  // 上报通道可能尚未注入（极早期或单测环境），整体兜底不抛错
  try {
    // 调用 preload 暴露的日志上报接口，主进程只写诊断日志，不影响任何业务数据
    void window.api?.logs?.report({ level: 'error', module: 'renderer', message, ...extra })
  } catch {
    // 上报失败时静默忽略，绝不能让日志通道影响界面本身
  }
}

// 阶段 70：捕获窗口级未处理脚本错误（资源加载、非 Vue 同步脚本异常等）
window.addEventListener('error', (event) => {
  // 拼装可读错误消息并附带定位信息
  reportRendererError(`界面脚本异常：${event.message || '未知错误'}`, {
    filename: event.filename,
    lineno: event.lineno,
    colno: event.colno
  })
})

// 阶段 70：捕获未处理的 Promise 拒绝（异步请求或定时器里漏 catch 的异常）
window.addEventListener('unhandledrejection', (event) => {
  // 取拒绝原因的可读文本
  const reason = event.reason
  // Error 取 message 与 stack，其他类型直接转字符串
  const message = reason instanceof Error ? reason.message : String(reason)
  // 报给主进程落盘，附带堆栈便于排查
  reportRendererError(`界面未处理的 Promise 拒绝：${message}`, {
    reason: reason instanceof Error ? reason.stack ?? reason.message : String(reason)
  })
})

const app = createApp(App)
app.use(createPinia())
app.use(router)
app.use(ElementPlus)
// 阶段 21A：Vue 全局错误兜底——组件渲染/生命周期未捕获异常进全局提示，不弹原生对话框
app.config.errorHandler = (err, _instance, info) => {
  // 阶段 70：Vue 组件异常同样上报主进程落盘，附带组件生命周期位置
  const message = err instanceof Error ? err.message : String(err)
  reportRendererError(`界面组件异常：${message}`, {
    stack: err instanceof Error ? err.stack ?? '' : '',
    source: typeof info === 'string' ? info : ''
  })
  // 保留原有全局提示行为
  useNoticesStore().error(err, '界面出现异常，请稍后重试')
}
app.mount('#app')